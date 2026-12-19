import { randomUUID } from "node:crypto";
import { and, asc, eq, lt } from "drizzle-orm";
import { z } from "zod";
import {
  EmailSendReceipt,
  ExecutionAuthorizationPort,
  OutboundEmail,
} from "@owneverything/contracts";
import {
  ActionError,
  isSendBarrierActive,
  touchRecord,
  workspaceRole,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { lockDesk } from "./desk.ts";
import {
  emailConfiguration,
  later,
  LEASE_MARGIN_MS,
  LEASE_MS,
  loadMessage,
  now,
  replyConflict,
  setMessage,
  SUPPORT_EMAIL_WORKER,
  type MessageRow,
  type Publish,
  type SupportEmailConfig,
} from "./email.ts";
import { messages, tickets } from "./schema.ts";
import { inWorkspace, loadTicket, type TicketRow } from "./store.ts";

export const ReplyClaim = z.strictObject({
  id: z.uuid(),
  leaseToken: z.uuid(),
  version: z.number().int().positive(),
});
/** Short, safe adapter codes only; anything else is recorded generically. */
const ProviderCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const FinishReply = ReplyClaim.extend({
  /**
   * `sent`: the provider accepted it. `blocked`: stopped before the provider
   * call. `deferred`: transient pre-submission check failure; release claim
   * back to `queued`. `rejected`: the provider refused the request, so nothing
   * was sent. `failed`: the call started and its result is unknown.
   */
  outcome: z.enum(["sent", "blocked", "deferred", "rejected", "failed"]),
  deferred: z.boolean().optional(),
  receipt: EmailSendReceipt.optional(),
  code: z.string().max(200).optional(),
  reason: z.string().max(500).optional(),
});

/**
 * The reply worker's actions (ADR 0080, applying ADR 0036): claim one queued
 * reply with a durable lease, recheck authority immediately before the
 * provider call, and record what happened. The provider call itself happens
 * in `runSupportEmailOnce`, between these actions and outside any transaction.
 */
export function installEmailWorkerActions(
  {
    actions,
    ports,
  }: Pick<Parameters<ServerPlugin["install"]>[0], "actions" | "ports">,
  config: SupportEmailConfig,
  desk: {
    publish: Publish;
    stampFirstResponse(ctx: ActionContext, ticket: TicketRow): Promise<void>;
  },
) {
  const { publish, stampFirstResponse } = desk;
  const rolePermissions = config.rolePermissions;
  async function worker(_: unknown, ctx: ActionContext) {
    if (ctx.actor.kind !== "service" || ctx.actor.id !== SUPPORT_EMAIL_WORKER)
      throw new ActionError("FORBIDDEN", "Support email worker required");
  }
  /** Live authority for one queued or claimed reply. */
  async function sendable(
    reply: MessageRow,
    ticket: TicketRow,
    ctx: ActionContext,
    options?: { readOnly?: boolean },
  ) {
    if (!rolePermissions || !reply.approvedBy || ticket.mergedIntoId)
      return false;
    const role = await workspaceRole(
      ctx.tx,
      ctx.organizationId,
      reply.approvedBy,
    );
    if (
      (role !== "owner" && role !== "editor") ||
      !["support:read", "support:send"].every((permission) =>
        rolePermissions[role].includes(permission),
      )
    )
      return false;
    // The inbox the member approved sending from is still the configured one.
    const settings = await emailConfiguration(ctx.tx, ctx.organizationId);
    if (!settings.hasApiKey || settings.inbox !== reply.from) {
      return false;
    }
    if (reply.executionAuthorizationId && !options?.readOnly) {
      const authPort = ports.get(ExecutionAuthorizationPort);
      if (!authPort) return false;
      const authRes = await authPort.verifyInTx(ctx.tx, {
        organizationId: ctx.organizationId,
        executionAuthorizationId: reply.executionAuthorizationId,
        action: "support.reply.send",
        expectedTargetRecordRef: {
          module: "support",
          type: "message",
          id: reply.id,
        },
        requireUnpausedGrant: true,
      });
      if (!authRes.ok) return false;
      if (authRes.factsJson != null) {
        const authRecipient = authRes.factsJson["recipientEmail"];
        if (
          authRecipient != null &&
          reply.to.trim().toLowerCase() !==
            String(authRecipient).trim().toLowerCase()
        ) {
          return false;
        }
        const authSender = authRes.factsJson["senderId"];
        if (
          authSender != null &&
          (settings.inbox ?? null) !== String(authSender)
        ) {
          return false;
        }
        const authTicket = authRes.factsJson["ticketId"];
        if (authTicket != null && reply.ticketId !== String(authTicket)) {
          return false;
        }
      }
    }
    return true;
  }
  /** The ticket, then the reply, both locked: the order every reply action uses. */
  async function locked(candidate: MessageRow, ctx: ActionContext) {
    const ticket = await loadTicket(ctx, candidate.ticketId, true);
    const reply = await loadMessage(ctx, candidate.id, true);
    // Open ticket views refresh when the worker moves a reply (ADR 0060 reference).
    touchRecord(ctx, { module: "support", type: "ticket", id: ticket.id });
    return { ticket, reply };
  }

  actions.register("support", {
    name: "support.email.pending",
    description:
      "Check for queued replies or expired send leases without creating idle receipts.",
    permission: "support:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: z.strictObject({}),
    output: z.boolean(),
    authorize: worker,
    handler: async (_, ctx) => {
      if (!(await isSendBarrierActive(ctx.tx, ctx.organizationId))) {
        const [queued] = await ctx.tx
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.organizationId, ctx.organizationId),
              eq(messages.status, "queued"),
            ),
          )
          .limit(1);
        if (queued) return true;
      }
      const [expired] = await ctx.tx
        .select({ id: messages.id })
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, ctx.organizationId),
            eq(messages.status, "sending"),
            lt(messages.leaseExpiresAt, now()),
          ),
        )
        .limit(1);
      return Boolean(expired);
    },
  });

  actions.register("support", {
    name: "support.email.claim",
    description:
      "Claim one queued reply with a durable lease after rechecking live authority. A reply whose lease expired becomes uncertain and is never retried automatically.",
    permission: "support:mail",
    mutation: true,
    riskTier: "admin",
    input: z.strictObject({}),
    output: z.strictObject({ claim: ReplyClaim.nullable() }),
    authorize: worker,
    handler: async (_, ctx) => {
      const expired = await ctx.tx
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, ctx.organizationId),
            eq(messages.status, "sending"),
            lt(messages.leaseExpiresAt, now()),
          ),
        )
        .limit(20);
      for (const candidate of expired) {
        const { reply } = await locked(candidate, ctx);
        if (
          reply.status !== "sending" ||
          !reply.leaseExpiresAt ||
          reply.leaseExpiresAt >= now()
        )
          continue;
        await setMessage(publish, ctx, reply, {
          status: "uncertain",
          leaseToken: null,
          leaseExpiresAt: null,
          error:
            "The worker stopped before recording a result. Check the mail provider, then reconcile.",
        });
      }
      if (await isSendBarrierActive(ctx.tx, ctx.organizationId)) {
        return { claim: null };
      }
      const queued = await ctx.tx
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, ctx.organizationId),
            eq(messages.status, "queued"),
          ),
        )
        .orderBy(asc(messages.approvedAt), asc(messages.id))
        .limit(20);
      for (const candidate of queued) {
        const { ticket, reply } = await locked(candidate, ctx);
        if (reply.status !== "queued") continue;
        if (!(await sendable(reply, ticket, ctx))) {
          await setMessage(publish, ctx, reply, {
            status: "cancelled",
            error:
              "Stopped before sending: the ticket, the email channel or the sender's access changed. Review and send it again.",
          });
          continue;
        }
        const leaseToken = randomUUID();
        const claimed = await setMessage(publish, ctx, reply, {
          status: "sending",
          leaseToken,
          leaseExpiresAt: later(LEASE_MS),
        });
        return {
          claim: { id: reply.id, leaseToken, version: claimed.version },
        };
      }
      return { claim: null };
    },
  });

  actions.register("support", {
    name: "support.email.authorize",
    description:
      "Recheck the live lease, the ticket, the email channel and the sending member's access immediately before the provider call, and return the exact message to send.",
    permission: "support:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: ReplyClaim,
    output: OutboundEmail.nullable(),
    authorize: worker,
    handler: async (input, ctx) => {
      const [reply] = await ctx.tx
        .select()
        .from(messages)
        .where(
          and(
            eq(messages.organizationId, ctx.organizationId),
            eq(messages.id, input.id),
          ),
        );
      if (
        !reply ||
        reply.status !== "sending" ||
        reply.leaseToken !== input.leaseToken ||
        reply.version !== input.version ||
        !reply.leaseExpiresAt ||
        reply.leaseExpiresAt < later(LEASE_MARGIN_MS)
      )
        return null;
      const [ticket] = await ctx.tx
        .select()
        .from(tickets)
        .where(and(inWorkspace(ctx), eq(tickets.id, reply.ticketId)));
      if (!ticket || !(await sendable(reply, ticket, ctx, { readOnly: true }))) return null;
      const message = OutboundEmail.safeParse({
        from: reply.from,
        to: reply.to,
        subject: reply.subject,
        text: reply.body,
        inReplyTo: reply.inReplyTo,
        references: reply.references,
        replyToProviderMessageId: reply.replyToProviderMessageId,
        idempotencyKey: `reply:${reply.id}:v${reply.version}`,
      });
      return message.success ? message.data : null;
    },
  });

  actions.register("support", {
    name: "support.email.finish",
    description:
      "Record one claimed reply's outcome: sent with the provider's IDs, stopped or refused before anything was sent, or uncertain after a provider failure.",
    permission: "support:mail",
    mutation: true,
    riskTier: "admin",
    input: FinishReply,
    output: z.strictObject({ recorded: z.boolean() }),
    authorize: worker,
    handler: async (input, ctx) => {
      await lockDesk(ctx, "shared");
      const { ticket, reply } = await locked(
        await loadMessage(ctx, input.id),
        ctx,
      );
      if (
        reply.status !== "sending" ||
        reply.leaseToken !== input.leaseToken ||
        reply.version !== input.version
      )
        throw replyConflict();
      const lease = { leaseToken: null, leaseExpiresAt: null };
      const code = ProviderCode.safeParse(input.code);
      const detail = code.success ? ` (${code.data})` : "";
      if (input.outcome === "sent") {
        if (!input.receipt)
          throw new ActionError("INVALID_INPUT", "Provider receipt required");
        const at = now();
        await setMessage(publish, ctx, reply, {
          ...lease,
          status: "sent",
          providerMessageId: input.receipt.providerMessageId,
          internetMessageId: input.receipt.internetMessageId,
          providerThreadId:
            input.receipt.providerThreadId ?? reply.providerThreadId,
          sentAt: at,
          error: null,
        });
        await stampFirstResponse(ctx, ticket);
        await ctx.tx
          .update(tickets)
          .set({ updatedAt: at })
          .where(and(inWorkspace(ctx), eq(tickets.id, ticket.id)));
      } else if (
        input.outcome === "deferred" ||
        (input.outcome === "blocked" && input.deferred)
      ) {
        await setMessage(publish, ctx, reply, {
          ...lease,
          status: "queued",
          error:
            input.outcome === "deferred"
              ? (input.reason ??
                "Pre-send check deferred before submission; retrying automatically.")
              : null,
        });
      } else if (input.outcome === "blocked") {
        await setMessage(publish, ctx, reply, {
          ...lease,
          status: "cancelled",
          error:
            input.reason ??
            "Stopped before sending: the ticket, the email channel or the sender's access changed. Review and send it again.",
        });
      } else if (input.outcome === "rejected") {
        await setMessage(publish, ctx, reply, {
          ...lease,
          status: "cancelled",
          error: `The mail provider refused this reply${detail}, so nothing was sent. Check the email settings, then edit and send it again.`,
        });
      } else {
        await setMessage(publish, ctx, reply, {
          ...lease,
          status: "uncertain",
          error: `Send outcome uncertain${detail}. Check the mail provider before reconciling; there is no automatic retry.`,
        });
      }
      return { recorded: true };
    },
  });
}
