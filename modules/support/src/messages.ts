import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ExecutionAuthorizationPort,
  IngestSupportEmail,
  IngestSupportEmailResult,
  ListTicketMessages,
  ReconcileTicketReply,
  SaveTicketReply,
  SUPPORT_EMAIL_SETTINGS,
  SupportEmailStatus,
  TicketMessage,
  TicketMessagePage,
  TicketRecord,
  TicketReplyChange,
  TicketReplyResult,
  getAppCatalogEntry,
} from "@owneverything/contracts";
import {
  ActionError,
  contacts,
  getEmailOutboundProvider,
  requireManagedAgent,
  requireWorkspaceMember,
  workspaceRole,
  type ActionContext,
  type AgentPresentation,
  type ServerPlugin,
} from "@owneverything/core";
import { lockDesk } from "./desk.ts";
import {
  emailConfiguration,
  isInternetMessageId,
  loadMessage,
  now,
  presentMessage,
  replyConflict,
  replyResult,
  replySubject,
  replyTouches,
  setMessage,
  SUPPORT_EMAIL_INBOUND,
  type MessageRow,
  type SupportEmailConfig,
} from "./email.ts";
import { messages, tickets } from "./schema.ts";
import {
  eventPublisher,
  inWorkspace,
  loadTicket,
  notifyAssignee,
  type TicketRow,
} from "./store.ts";

type Page = z.infer<typeof TicketMessagePage>;

/** A concise message keeps this much of its text; `detail: "detailed"` returns all of it. */
const CONCISE_BODY = 800;
/** How much of a reply the Approvals Inbox quotes; the ticket holds the rest. */
const SUMMARY_EXCERPT = 1500;
const CONCISE = [
  "id",
  "version",
  "direction",
  "status",
  "from",
  "to",
  "subject",
  "createdAt",
  "sentAt",
  "error",
] as const satisfies readonly (keyof Page["rows"][number])[];
const AgentMessagePage = TicketMessagePage.extend({
  rows: TicketMessage.partial()
    .required({ id: true, version: true, direction: true, status: true })
    .extend({ bodyCut: z.boolean().optional() })
    .array(),
});
/** A conversation as an AI client reads it over MCP (ADR 0076). */
export const messagesForAgents: AgentPresentation<
  z.infer<typeof ListTicketMessages>,
  Page
> = {
  defaults: { limit: 10 },
  output: AgentMessagePage,
  present(page, { detail }) {
    if (detail === "detailed") return page;
    return {
      ...page,
      rows: page.rows.map((row) => ({
        ...Object.fromEntries(
          CONCISE.map((key) => [key, row[key]] as const).filter(
            ([, value]) => value !== null,
          ),
        ),
        body: row.body.slice(0, CONCISE_BODY),
        ...(row.body.length > CONCISE_BODY || row.truncated
          ? { bodyCut: true }
          : {}),
        ...(row.senderMismatch ? { senderMismatch: true } : {}),
      })),
    };
  },
};

const settingLabel = (key: string) =>
  getAppCatalogEntry("support")?.fields.find((field) => field.key === key)
    ?.label ?? key;

/**
 * The email conversation on a ticket (ADR 0080): reply drafts, the send that
 * only queues, cancellation, reconciliation, the conversation read and the
 * trusted inbound intake. No handler here calls a mail provider (ADR 0036).
 */
export function installMessages(
  { actions, bus, ports }: Parameters<ServerPlugin["install"]>[0],
  config: SupportEmailConfig,
) {
  const publish = eventPublisher(bus);

  async function replyOnTicket(ctx: ActionContext, id: string) {
    const found = await loadMessage(ctx, id);
    // Lock order everywhere: the ticket, then the message.
    const ticket = await loadTicket(ctx, found.ticketId, true);
    const reply = await loadMessage(ctx, id, true);
    if (reply.direction !== "outbound") throw replyConflict();
    return { ticket, reply };
  }
  const notMerged = (ticket: TicketRow) => {
    if (ticket.mergedIntoId)
      throw new ActionError(
        "INVALID_INPUT",
        "This ticket is merged; reply on the ticket it was merged into",
      );
  };
  /**
   * The member a send is attributed to: the member themself, the member who
   * approved an agent's request, or the responsible member of an agent whose
   * autonomy policy lets it send without approval.
   */
  async function approver(ctx: ActionContext): Promise<string> {
    const writer = (role: string | null) => {
      if (role !== "owner" && role !== "editor")
        throw new ActionError("FORBIDDEN", "An owner or editor is required");
    };
    if (ctx.actor.kind === "user") {
      writer(await requireWorkspaceMember(ctx));
      if (ctx.approvedBy && ctx.approvedBy !== ctx.actor.id) {
        writer(await workspaceRole(ctx.tx, ctx.organizationId, ctx.approvedBy));
        return ctx.approvedBy;
      }
      return ctx.actor.id;
    }
    if (ctx.actor.kind === "agent") {
      const identity = await requireManagedAgent(ctx);
      const userId = ctx.approvedBy ?? identity.ownerUserId;
      writer(await workspaceRole(ctx.tx, ctx.organizationId, userId));
      return userId;
    }
    throw new ActionError(
      "FORBIDDEN",
      "A member or an approved agent sends replies",
    );
  }
  /**
   * The newest message that carries the IDs a reply threads on. A message
   * from someone other than the requester is never the one a reply answers.
   */
  async function threadTail(ctx: ActionContext, ticketId: string) {
    const [tail] = await ctx.tx
      .select()
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, ctx.organizationId),
          eq(messages.ticketId, ticketId),
          inArray(messages.status, ["received", "sent"]),
          isNotNull(messages.providerMessageId),
          eq(messages.senderMismatch, false),
        ),
      )
      .orderBy(desc(messages.createdAt), desc(messages.id))
      .limit(1);
    return tail;
  }
  /**
   * Support's own ticket actions, called for a principal that was already
   * authorized for the email action it is running.
   */
  const asDesk = (ctx: ActionContext): ActionContext => ({
    ...ctx,
    permissions: [...new Set([...ctx.permissions, "support:write"])],
  });
  /**
   * An agent changes only the replies it drafted itself. A member's draft,
   * and any reply a member has decided to send, is a member's to change.
   */
  function ownReply(ctx: ActionContext, reply: MessageRow) {
    if (
      ctx.actor.kind === "agent" &&
      !(
        reply.createdBy.kind === "agent" &&
        reply.createdBy.id === ctx.actor.id &&
        // A member's edit takes the draft out of the agent's hands.
        reply.editedBy === null
      )
    )
      throw new ActionError(
        "FORBIDDEN",
        "An agent changes only the replies it drafted, and not after a member edited them",
      );
  }
  /**
   * Why this reply cannot be sent as it stands, whoever asks: the channel is
   * not set up, the worker has no role map, the ticket is merged, or the
   * draft was saved for a mail provider that is not the one composed now.
   * Checked before a request is held for approval, again when it runs, and
   * shown to the reviewer in between.
   */
  async function sendBlocker(
    ctx: ActionContext,
    reply: MessageRow,
    ticket: TicketRow,
  ): Promise<string | null> {
    if (ticket.mergedIntoId)
      return "This ticket is merged; reply on the ticket it was merged into";
    const provider = getEmailOutboundProvider(ports);
    const settings = await emailConfiguration(ctx.tx, ctx.organizationId);
    if (!provider || !settings.inbox || !settings.hasApiKey)
      return "Set up the email channel in the Support app settings before sending";
    if (!config.rolePermissions)
      return "This installation has not given Support its role map, so replies cannot be sent";
    if (reply.provider !== provider)
      return "This reply was saved for a different mail provider; save it again before sending";
    return null;
  }
  /**
   * What a reply will say on the wire beyond its text: the subject and the
   * message it answers. Fixed when the draft is saved, so the version a member
   * sends or approves covers them and later mail cannot move them.
   */
  async function threading(ctx: ActionContext, ticket: TicketRow) {
    const tail = await threadTail(ctx, ticket.id);
    const provider = getEmailOutboundProvider(ports);
    // The provider's own IDs mean something only to the provider that issued them.
    const held = tail && tail.provider === provider ? tail : null;
    return {
      provider,
      subject: replySubject(tail?.subject || ticket.subject),
      inReplyTo: tail?.internetMessageId ?? null,
      references: tail?.internetMessageId
        ? [...tail.references, tail.internetMessageId].slice(-50)
        : [],
      replyToProviderMessageId: held?.providerMessageId ?? null,
      providerThreadId: held?.providerThreadId ?? null,
    };
  }
  async function stampFirstResponse(ctx: ActionContext, ticket: TicketRow) {
    if (ticket.mergedIntoId || ticket.firstRespondedAt) return;
    // The same rule as a recorded reply: one place owns the SLA semantics.
    await actions.invoke(
      "support.ticket.recordReply",
      { id: ticket.id, expectedVersion: ticket.version, direction: "agent" },
      asDesk(ctx),
    );
  }

  actions.register("support", {
    name: "support.reply.save",
    description:
      "Save a plain-text email reply to the customer as a draft on a ticket: recipient (default: the ticket's requester email) and body. Sends nothing; support.reply.send sends it.",
    permission: "support:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    editableApprovalFields: ["to", "body"],
    input: SaveTicketReply,
    output: TicketReplyResult,
    touches: replyTouches,
    handler: async (input, ctx) => {
      const ticket = await loadTicket(ctx, input.ticketId, true);
      notMerged(ticket);
      const to = input.to ?? ticket.requesterEmail;
      if (!to)
        throw new ActionError(
          "INVALID_INPUT",
          "Name a recipient: this ticket has no requester email",
        );
      const draft = {
        to,
        body: input.body,
        ...(await threading(ctx, ticket)),
        status: "draft" as const,
        from: "",
        approvedBy: null,
        approvedAt: null,
        executionAuthorizationId: null,
        error: null,
      };
      if (input.id) {
        const reply = await loadMessage(ctx, input.id, true);
        ownReply(ctx, reply);
        if (
          reply.ticketId !== ticket.id ||
          reply.direction !== "outbound" ||
          reply.version !== input.expectedVersion ||
          !["draft", "cancelled"].includes(reply.status)
        )
          throw replyConflict();
        return replyResult(
          await setMessage(publish, ctx, reply, {
            ...draft,
            ...(ctx.actor.kind === "user" ? { editedBy: ctx.actor.id } : {}),
          }),
        );
      }
      const at = now();
      const [row] = await ctx.tx
        .insert(messages)
        .values({
          ...draft,
          organizationId: ctx.organizationId,
          id: randomUUID(),
          ticketId: ticket.id,
          direction: "outbound",
          createdBy: ctx.actor,
          createdAt: at,
          updatedAt: at,
        })
        .returning();
      await publish(
        "support.message.changed",
        ticket.id,
        { id: row!.id, ticketId: ticket.id, status: "draft", version: 1 },
        ctx,
      );
      return replyResult(row!);
    },
  });

  actions.register("support", {
    name: "support.reply.send",
    description:
      "Send the exact saved reply version to the customer by email. It is queued and a worker delivers it; an agent's send waits in the Approvals Inbox first.",
    permission: "support:send",
    mutation: true,
    riskTier: "external_effect",
    externalSend: true,
    allowPolicyGrant: true,
    agentInvocable: true,
    input: TicketReplyChange,
    output: TicketReplyResult,
    touches: replyTouches,
    // Runs before an agent's request is held for approval, so a held request
    // names a draft that can be sent as it stands.
    authorize: async (input, ctx) => {
      const reply = await loadMessage(ctx, input.id);
      if (
        reply.direction !== "outbound" ||
        reply.status !== "draft" ||
        reply.version !== input.expectedVersion
      )
        throw replyConflict();
      ownReply(ctx, reply);
      const blocker = await sendBlocker(
        ctx,
        reply,
        await loadTicket(ctx, reply.ticketId),
      );
      if (blocker) throw new ActionError("INVALID_INPUT", blocker);
    },
    approvalPolicyFacts: async (input, ctx) => {
      const { reply } = await replyOnTicket(ctx, input.id);
      const settings = await emailConfiguration(ctx.tx, ctx.organizationId);
      return {
        externalSend: true,
        recipientCount: 1,
        recipientEmail: reply.to.trim().toLowerCase(),
        ...(settings.inbox ? { senderId: settings.inbox } : {}),
        ticketId: reply.ticketId,
        targetRecordRef: {
          module: "support",
          type: "message",
          id: reply.id,
        },
      };
    },
    // What a reviewer sees in the Approvals Inbox: the saved version, read now.
    approvalSummary: async (input, ctx) => {
      const reply = await loadMessage(ctx, input.id);
      const ticket = await loadTicket(ctx, reply.ticketId);
      const settings = await emailConfiguration(ctx.tx, ctx.organizationId);
      const text = reply.body.slice(0, SUMMARY_EXCERPT);
      // A threaded reply goes through the provider's reply endpoint, which
      // takes no subject: the provider derives it from the message answered.
      const [answered] = reply.replyToProviderMessageId
        ? await ctx.tx
            .select({ subject: messages.subject })
            .from(messages)
            .where(
              and(
                eq(messages.organizationId, ctx.organizationId),
                eq(messages.providerMessageId, reply.replyToProviderMessageId),
              ),
            )
        : [];
      const blocker =
        reply.status !== "draft" || reply.version !== input.expectedVersion
          ? "This reply was changed after the request was made. The agent has to ask again."
          : await sendBlocker(ctx, reply, ticket);
      return {
        record: { module: "support", type: "ticket", id: ticket.id },
        fields: [
          { label: "Ticket", value: ticket.subject.slice(0, 500) },
          { label: "To", value: reply.to.slice(0, 500) },
          { label: "From", value: settings.inbox ?? "No inbox is configured" },
          ...(reply.replyToProviderMessageId
            ? [
                {
                  label: "Answers",
                  value: (answered?.subject || "An earlier message").slice(0, 500),
                },
                {
                  label: "Subject",
                  value:
                    "Set by the mail provider from the message this answers",
                },
              ]
            : [{ label: "Subject", value: reply.subject.slice(0, 500) }]),
        ],
        excerpt: text,
        excerptCut: reply.body.length > text.length,
        warning: blocker ? `Approving will fail. ${blocker}`.slice(0, 300) : null,
      };
    },
    approvalPreview: async (input, ctx) => {
      const reply = await loadMessage(ctx, input.id);
      const ticket = await loadTicket(ctx, reply.ticketId);
      const settings = await emailConfiguration(ctx.tx, ctx.organizationId);
      let subject = reply.subject || replySubject(ticket.subject);
      if (reply.replyToProviderMessageId) {
        const [answered] = await ctx.tx
          .select({ subject: messages.subject })
          .from(messages)
          .where(
            and(
              eq(messages.organizationId, ctx.organizationId),
              eq(messages.providerMessageId, reply.replyToProviderMessageId),
            ),
          );
        if (answered?.subject) {
          subject = replySubject(answered.subject);
        }
      }
      return {
        sender: (settings.inbox ?? "Unconfigured inbox").slice(0, 320),
        recipient: reply.to.slice(0, 320),
        subject: subject.slice(0, 998),
        body: reply.body.slice(0, 20000),
        bodyFormat: "text" as const,
        mailLane: "transactional" as const,
      };
    },
    handler: async (input, ctx) => {
      const approvedBy = await approver(ctx);
      const { ticket, reply } = await replyOnTicket(ctx, input.id);
      if (reply.version !== input.expectedVersion || reply.status !== "draft")
        throw replyConflict();
      // The subject and the message this answers were fixed when the draft
      // was saved, so they are part of the version being sent or approved.
      // Checked again under the row locks.
      const blocker = await sendBlocker(ctx, reply, ticket);
      if (blocker) throw new ActionError("INVALID_INPUT", blocker);
      const settings = await emailConfiguration(ctx.tx, ctx.organizationId);
      if (ctx.executionAuthorizationId) {
        const authPort = ports.get(ExecutionAuthorizationPort);
        if (!authPort) {
          throw new ActionError(
            "CONFLICT",
            "Execution authorization service unavailable",
          );
        }
        const authRes = await authPort.verifyInTx(ctx.tx, {
          organizationId: ctx.organizationId,
          executionAuthorizationId: ctx.executionAuthorizationId,
          action: "support.reply.send",
          expectedTargetRecordRef: {
            module: "support",
            type: "message",
            id: reply.id,
          },
          ...(ctx.actor.kind === "user" && !ctx.approvedBy
            ? { expectedResponsibleMemberId: ctx.actor.id }
            : {}),
          requireUnpausedGrant: true,
        });
        if (!authRes.ok) {
          throw new ActionError("CONFLICT", authRes.reason);
        }
        if (authRes.factsJson != null) {
          const authRecipient = authRes.factsJson["recipientEmail"];
          if (
            authRecipient != null &&
            reply.to.trim().toLowerCase() !==
              String(authRecipient).trim().toLowerCase()
          ) {
            throw new ActionError(
              "CONFLICT",
              "Support reply recipient changed after authorization",
            );
          }
          const authSender = authRes.factsJson["senderId"];
          if (
            authSender != null &&
            (settings.inbox ?? null) !== String(authSender)
          ) {
            throw new ActionError(
              "CONFLICT",
              "Support inbox changed after authorization",
            );
          }
          const authTicket = authRes.factsJson["ticketId"];
          if (authTicket != null && reply.ticketId !== String(authTicket)) {
            throw new ActionError(
              "CONFLICT",
              "Support ticket changed after authorization",
            );
          }
        }
      }
      const queued = await setMessage(publish, ctx, reply, {
        status: "queued",
        from: settings.inbox!,
        approvedBy,
        approvedAt: now(),
        executionAuthorizationId: ctx.executionAuthorizationId ?? null,
        error: null,
      });
      return replyResult(queued);
    },
  });

  actions.register("support", {
    name: "support.reply.cancel",
    description:
      "Cancel an email reply to the customer that is still a draft or queued. A reply the worker has claimed cannot be recalled.",
    permission: "support:write",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    input: TicketReplyChange,
    output: TicketReplyResult,
    touches: replyTouches,
    handler: async (input, ctx) => {
      const { reply } = await replyOnTicket(ctx, input.id);
      if (
        reply.version !== input.expectedVersion ||
        !["draft", "queued"].includes(reply.status)
      )
        throw replyConflict();
      ownReply(ctx, reply);
      // A queued reply is a member's decision to send. Only someone who could
      // have made that decision takes it back, and never an agent.
      if (
        reply.status === "queued" &&
        (ctx.actor.kind === "agent" ||
          !ctx.permissions.includes("support:send"))
      )
        throw new ActionError(
          "FORBIDDEN",
          "Cancelling a queued send needs a member who may send replies",
        );
      return replyResult(
        await setMessage(publish, ctx, reply, {
          status: "cancelled",
          error: null,
        }),
      );
    },
  });

  actions.register("support", {
    name: "support.reply.reconcile",
    description:
      "After checking the mail provider, record whether an uncertain reply was sent. An uncertain send is never retried automatically.",
    permission: "support:manage",
    mutation: true,
    riskTier: "admin",
    input: ReconcileTicketReply,
    output: TicketReplyResult,
    touches: replyTouches,
    authorize: async (_, ctx) => {
      if ((await requireWorkspaceMember(ctx)) === "viewer")
        throw new ActionError("FORBIDDEN", "An owner or editor is required");
    },
    handler: async (input, ctx) => {
      await lockDesk(ctx, "shared");
      const { ticket, reply } = await replyOnTicket(ctx, input.id);
      if (
        reply.version !== input.expectedVersion ||
        reply.status !== "uncertain" ||
        reply.leaseToken
      )
        throw replyConflict();
      if (!input.sent)
        return replyResult(
          await setMessage(publish, ctx, reply, {
            status: "cancelled",
            error:
              "Confirmed not sent. Edit and send it again if it is still needed.",
          }),
        );
      const providerMessageId = input.providerMessageId;
      if (!providerMessageId)
        throw new ActionError(
          "INVALID_INPUT",
          "Record the provider's message ID for a confirmed send",
        );
      const [taken] = await ctx.tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, ctx.organizationId),
            eq(messages.providerMessageId, providerMessageId),
          ),
        );
      if (taken)
        throw new ActionError(
          "INVALID_INPUT",
          "That provider message ID already belongs to another message",
        );
      const sent = await setMessage(publish, ctx, reply, {
        status: "sent",
        providerMessageId,
        internetMessageId: isInternetMessageId(providerMessageId)
          ? providerMessageId
          : null,
        sentAt: now(),
        error: null,
      });
      await stampFirstResponse(ctx, ticket);
      return replyResult(sent);
    },
  });

  actions.register("support", {
    name: "support.message.list",
    description:
      "Read a ticket's email conversation: the customer's messages and each reply with its send status, oldest first. Returns the newest page, the total and nextOffset for older messages. Internal notes are in support.note.list.",
    permission: "support:read",
    mutation: false,
    riskTier: "read",
    agent: messagesForAgents,
    input: ListTicketMessages,
    output: TicketMessagePage,
    handler: async (input, ctx) => {
      await loadTicket(ctx, input.ticketId);
      const where = and(
        eq(messages.organizationId, ctx.organizationId),
        eq(messages.ticketId, input.ticketId),
      );
      const [counted] = await ctx.tx
        .select({ total: sql<number>`count(*)`.mapWith(Number) })
        .from(messages)
        .where(where);
      const total = counted?.total ?? 0;
      const rows = await ctx.tx
        .select()
        .from(messages)
        .where(where)
        .orderBy(desc(messages.createdAt), desc(messages.id))
        .limit(input.limit)
        .offset(input.offset);
      const end = input.offset + rows.length;
      return {
        rows: rows.reverse().map(presentMessage),
        total,
        nextOffset: end < total ? end : null,
      };
    },
  });

  actions.register("support", {
    name: "support.email.status",
    description:
      "Whether this workspace's Support email channel can send and receive, and which settings are still missing. Never returns a secret.",
    permission: "support:read",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: z.strictObject({}),
    output: SupportEmailStatus,
    handler: async (_, ctx) => {
      const provider = getEmailOutboundProvider(ports);
      const settings = await emailConfiguration(ctx.tx, ctx.organizationId);
      const missing = [
        settings.inbox ? null : SUPPORT_EMAIL_SETTINGS.inbox,
        settings.hasApiKey ? null : SUPPORT_EMAIL_SETTINGS.apiKey,
        settings.hasWebhookSecret ? null : SUPPORT_EMAIL_SETTINGS.webhookSecret,
      ]
        .filter((key): key is NonNullable<typeof key> => key !== null)
        .map(settingLabel);
      const sendAuthority = Boolean(config.rolePermissions);
      // A verified delivery is the only way a message is recorded, so this is
      // also the evidence that the webhook and its signing secret work.
      const [inbound] = await ctx.tx
        .select({ at: sql<string | null>`max(${messages.createdAt})` })
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, ctx.organizationId),
            eq(messages.direction, "inbound"),
          ),
        );
      return {
        provider,
        inbox: settings.inbox,
        lastInboundAt: inbound?.at ?? null,
        missing,
        sendAuthority,
        ready: Boolean(provider) && !missing.length && sendAuthority,
      };
    },
  });

  /** A ticket that is not merged away: a customer's answer follows the merge. */
  async function liveTicket(ctx: ActionContext, id: string) {
    let ticket = await loadTicket(ctx, id, true);
    for (let hop = 0; ticket.mergedIntoId && hop < 5; hop++)
      ticket = await loadTicket(ctx, ticket.mergedIntoId, true);
    return ticket;
  }
  /**
   * Whether an inbound sender is who the desk is talking to on this ticket:
   * its requester, or, on a ticket without one, an address the desk itself
   * wrote to.
   */
  async function fromRequester(
    ctx: ActionContext,
    ticket: TicketRow,
    address: string | null,
  ) {
    if (!address) return false;
    if (ticket.requesterEmail) return ticket.requesterEmail === address;
    const written = await ctx.tx
      .select({ to: messages.to })
      .from(messages)
      .where(
        and(
          eq(messages.organizationId, ctx.organizationId),
          eq(messages.ticketId, ticket.id),
          eq(messages.direction, "outbound"),
          inArray(messages.status, ["queued", "sending", "sent", "uncertain"]),
        ),
      );
    return written.some((row) => row.to.toLowerCase() === address);
  }
  async function matchTicket(
    ctx: ActionContext,
    mail: z.infer<typeof IngestSupportEmail>["message"],
  ): Promise<string | null> {
    const named = [
      ...new Set(
        [mail.inReplyTo, ...mail.references].filter(
          (id): id is string => Boolean(id),
        ),
      ),
    ];
    const newest = (condition: ReturnType<typeof and>) =>
      ctx.tx
        .select({ ticketId: messages.ticketId })
        .from(messages)
        .where(and(eq(messages.organizationId, ctx.organizationId), condition))
        .orderBy(desc(messages.createdAt), desc(messages.id))
        .limit(1);
    // First what the mail itself says it answers, then the provider's own thread.
    if (named.length) {
      const [byHeader] = await newest(
        inArray(messages.internetMessageId, named),
      );
      if (byHeader) return byHeader.ticketId;
    }
    if (mail.providerThreadId) {
      const [byThread] = await newest(
        and(
          eq(messages.provider, mail.provider),
          eq(messages.providerThreadId, mail.providerThreadId),
        ),
      );
      if (byThread) return byThread.ticketId;
    }
    return null;
  }

  actions.register("support", {
    name: "support.email.ingest",
    description:
      "Record one verified inbound email: a reply joins the ticket its headers or provider thread name and applies the customer-reply rule; anything else opens a ticket. A redelivered message is recorded once.",
    permission: "support:mail",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: IngestSupportEmail,
    output: IngestSupportEmailResult,
    touches: (_, result) => [
      result.ticketId
        ? { module: "support", type: "ticket", id: result.ticketId }
        : null,
    ],
    authorize: async (_, ctx) => {
      if (ctx.actor.kind !== "service" || ctx.actor.id !== SUPPORT_EMAIL_INBOUND)
        throw new ActionError("FORBIDDEN", "Support inbound email required");
    },
    handler: async ({ message: mail }, ctx) => {
      const settings = await emailConfiguration(ctx.tx, ctx.organizationId);
      const inbox = settings.inbox?.toLowerCase();
      // The webhook drops mail for another inbox and the desk's own mail
      // before calling this. Failing here, rather than returning a result,
      // leaves no receipt, so a delivery refused while the inbox setting was
      // wrong is accepted when it is redelivered.
      if (
        !inbox ||
        inbox !== mail.inbox.toLowerCase() ||
        mail.fromAddress?.toLowerCase() === inbox
      )
        throw new ActionError(
          "CONFLICT",
          "This message is not for the configured Support inbox",
        );
      // Before any ticket lock, like every action that applies the reply rule.
      await lockDesk(ctx, "shared");
      // One message, and one new conversation, at a time.
      for (const key of [
        mail.providerMessageId,
        mail.providerThreadId ?? mail.providerMessageId,
      ])
        await ctx.tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["support.email", ctx.organizationId, mail.provider, key])}, 0))`,
        );
      const [seen] = await ctx.tx
        .select({ id: messages.id, ticketId: messages.ticketId })
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, ctx.organizationId),
            eq(messages.providerMessageId, mail.providerMessageId),
          ),
        );
      if (seen)
        return {
          outcome: "duplicate" as const,
          ticketId: seen.ticketId,
          messageId: seen.id,
        };
      const requesterEmail = mail.fromAddress?.toLowerCase() ?? null;
      const matched = await matchTicket(ctx, mail);
      let ticket: TicketRow;
      // Mail headers are the sender's own claim. A message that joins a ticket
      // from another address is kept, because a colleague or an alias may be
      // answering, but it is marked and never changes who replies go to.
      let senderMismatch = false;
      if (matched) {
        // The ticket the mail answers, then the one it was merged into.
        const answered = await loadTicket(ctx, matched);
        ticket = await liveTicket(ctx, matched);
        senderMismatch = !(
          (await fromRequester(ctx, answered, requesterEmail)) ||
          (await fromRequester(ctx, ticket, requesterEmail))
        );
      } else {
        // Link the customer only when exactly one contact has this address.
        const known = requesterEmail
          ? await ctx.tx
              .select({ id: contacts.id, companyId: contacts.companyId })
              .from(contacts)
              .where(
                and(
                  eq(contacts.organizationId, ctx.organizationId),
                  sql`lower(${contacts.email}) = ${requesterEmail}`,
                ),
              )
              .limit(2)
          : [];
        const contact = known.length === 1 ? known[0]! : null;
        const created = TicketRecord.parse(
          await actions.invoke(
            "support.ticket.create",
            {
              subject:
                mail.subject.replace(/\s+/g, " ").trim().slice(0, 200) ||
                "(no subject)",
              description: mail.text.slice(0, 10000),
              companyId: contact?.companyId ?? null,
              requesterEmail,
              channel: "email",
            },
            asDesk(ctx),
          ),
        );
        if (contact)
          await ctx.tx
            .update(tickets)
            .set({ requesterContactId: contact.id })
            .where(and(inWorkspace(ctx), eq(tickets.id, created.id)));
        ticket = await loadTicket(ctx, created.id, true);
      }
      const at = now();
      const [row] = await ctx.tx
        .insert(messages)
        .values({
          organizationId: ctx.organizationId,
          id: randomUUID(),
          ticketId: ticket.id,
          direction: "inbound",
          status: "received",
          from: mail.from,
          fromAddress: requesterEmail,
          senderMismatch,
          to: mail.to.join(", ").slice(0, 4000),
          subject: mail.subject,
          body: mail.text,
          truncated: mail.truncated,
          hasAttachments: mail.hasAttachments,
          provider: mail.provider,
          providerMessageId: mail.providerMessageId,
          internetMessageId: mail.internetMessageId,
          inReplyTo: mail.inReplyTo,
          references: mail.references,
          providerThreadId: mail.providerThreadId,
          createdBy: ctx.actor,
          sentAt: mail.sentAt,
          createdAt: at,
          updatedAt: at,
        })
        .returning();
      if (matched) {
        if (!ticket.mergedIntoId)
          // Reopens a pending or resolved ticket and resumes its SLA clocks.
          await actions.invoke(
            "support.ticket.recordReply",
            {
              id: ticket.id,
              expectedVersion: ticket.version,
              direction: "customer",
            },
            asDesk(ctx),
          );
        // The ticket surfaces among recent changes; its version guards field edits only.
        await ctx.tx
          .update(tickets)
          .set({ updatedAt: at })
          .where(and(inWorkspace(ctx), eq(tickets.id, ticket.id)));
        await notifyAssignee(
          actions,
          ctx,
          ticket,
          "customer-reply",
          senderMismatch
            ? "Someone other than the requester replied on your ticket"
            : "A customer replied to your ticket",
          `customer-reply:${row!.id}`,
        );
      }
      await publish(
        "support.message.received",
        ticket.id,
        { id: row!.id, ticketId: ticket.id, opened: !matched, senderMismatch },
        ctx,
      );
      return {
        outcome: matched ? ("appended" as const) : ("created" as const),
        ticketId: ticket.id,
        messageId: row!.id,
      };
    },
  });

  return { publish, stampFirstResponse };
}

export type { MessageRow };
