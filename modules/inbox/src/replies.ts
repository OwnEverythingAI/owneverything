import { randomUUID } from "node:crypto";
import { and, eq, desc } from "drizzle-orm";
import { z } from "zod";
import { ActionError, type ServerPlugin } from "@owneverything/core";
import {
  ComposeInboxMessage,
  ExecutionAuthorizationPort,
  InboxChange,
  InboxComposeResult,
  InboxResult,
  ReplyContent,
} from "@owneverything/contracts";
import {
  accessForActor,
  active,
  actorMailboxUserId,
  canSendFromMailbox,
  mailboxConnectionUsable,
  changed,
  conflict,
  now,
  reply,
  replyForActor,
  threadForActor,
} from "./access.ts";
import { isMailboxOwnedAddress } from "./routing.ts";
import { messages, replies, threads } from "./schema.ts";
export function installReplies({
  actions,
  bus,
  ports,
}: Parameters<ServerPlugin["install"]>[0]) {
  actions.register("inbox", {
    name: "inbox.reply.save",
    description:
      "Save exact recipient and plain-text reply for separate human approval; does not send email.",
    permission: "inbox:send",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    editableApprovalFields: ["to", "fromAddress", "body"],
    input: ReplyContent.extend({
      threadId: z.uuid(),
      id: z.uuid().optional(),
      expectedVersion: z.number().int().positive().optional(),
    }),
    output: InboxResult,
    authorize: async (i, c) => {
      await threadForActor(i.threadId, c, true);
      if (i.id) {
        const { r } = await replyForActor(i.id, c);
        if (r.threadId !== i.threadId || r.kind !== "reply") throw conflict();
      }
    },
    handler: async (i, c) => {
      const { t, m } = await threadForActor(i.threadId, c, true, true);
      let validatedFromAddress: string | null | undefined;
      if (i.fromAddress !== undefined) {
        if (i.fromAddress === null) {
          validatedFromAddress = null;
        } else {
          const normalized = i.fromAddress.trim().toLowerCase();
          if (
            !isMailboxOwnedAddress(
              m.email,
              m.aliasesJson ?? [],
              normalized,
            )
          ) {
            throw new ActionError(
              "INVALID_INPUT",
              "Choose the mailbox address or an active alias on this mailbox",
            );
          }
          validatedFromAddress = normalized;
        }
      }

      let id = i.id,
        version = 1;
      if (id) {
        const { r } = await replyForActor(id, c);
        if (
          r.version !== i.expectedVersion ||
          r.kind !== "reply" ||
          !["draft", "cancelled"].includes(r.status)
        )
          throw conflict();
        version = r.version + 1;
        await c.tx
          .update(replies)
          .set({
            to: i.to,
            ...(validatedFromAddress !== undefined
              ? { fromAddress: validatedFromAddress }
              : {}),
            body: i.body,
            status: "draft",
            approvedAt: null,
            approvedBy: null,
            executionAuthorizationId: null,
            error: null,
            version,
          })
          .where(
            and(
              eq(replies.organizationId, c.organizationId),
              eq(replies.id, id),
            ),
          );
      } else {
        id = randomUUID();
        const [last] = await c.tx
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.organizationId, c.organizationId),
              eq(messages.threadId, t.id),
              eq(messages.deleted, false),
              eq(messages.direction, "inbound"),
            ),
          )
          .orderBy(desc(messages.sentAt))
          .limit(1);
        if (!last)
          throw new ActionError(
            "INVALID_INPUT",
            "No retained incoming message to reply to",
          );
        const defaultFrom =
          validatedFromAddress !== undefined
            ? validatedFromAddress
            : t.matchedAlias &&
                isMailboxOwnedAddress(
                  m.email,
                  m.aliasesJson ?? [],
                  t.matchedAlias,
                )
              ? t.matchedAlias.toLowerCase()
              : null;
        await c.tx.insert(replies).values({
          organizationId: c.organizationId,
          id,
          mailboxId: t.mailboxId,
          threadId: t.id,
          to: i.to,
          fromAddress: defaultFrom,
          body: i.body,
          subject: last.subject,
          inReplyTo: last.internetMessageId,
          createdAt: now(),
        });
      }
      return changed(bus, c, id, "reply-draft", version);
    },
  });
  actions.register("inbox", {
    name: "inbox.message.compose",
    description:
      "Save a new outbound message draft on a new thread for separate human approval; does not send email.",
    permission: "inbox:send",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: true,
    editableApprovalFields: ["to", "fromAddress", "subject", "body"],
    input: ComposeInboxMessage,
    output: InboxComposeResult,
    touches: (_, out) => [{ module: "inbox", type: "thread", id: out.threadId }],
    authorize: async (i, c) => {
      await accessForActor(i.mailboxId, c, true);
      if (i.id) {
        const { r } = await replyForActor(i.id, c);
        if (r.mailboxId !== i.mailboxId || r.kind !== "compose") {
          throw conflict();
        }
      }
    },
    handler: async (i, c) => {
      const m = await accessForActor(i.mailboxId, c, true, true);
      let validatedFrom: string | null | undefined;
      if (i.fromAddress !== undefined) {
        if (i.fromAddress === null) {
          validatedFrom = null;
        } else {
          const normalized = i.fromAddress.trim().toLowerCase();
          if (
            !isMailboxOwnedAddress(
              m.email,
              m.aliasesJson ?? [],
              normalized,
            )
          ) {
            throw new ActionError(
              "INVALID_INPUT",
              "Choose the mailbox address or an active alias on this mailbox",
            );
          }
          validatedFrom = normalized;
        }
      }

      const timestamp = now();
      if (i.id) {
        const { r, t } = await replyForActor(i.id, c, true);
        if (
          r.mailboxId !== m.id ||
          r.kind !== "compose" ||
          r.version !== i.expectedVersion ||
          !["draft", "cancelled"].includes(r.status)
        ) {
          throw conflict();
        }
        const nextVersion = r.version + 1;
        await c.tx
          .update(replies)
          .set({
            to: i.to,
            ...(validatedFrom !== undefined
              ? { fromAddress: validatedFrom }
              : {}),
            subject: i.subject,
            body: i.body,
            status: "draft",
            approvedAt: null,
            approvedBy: null,
            executionAuthorizationId: null,
            error: null,
            version: nextVersion,
          })
          .where(
            and(
              eq(replies.organizationId, c.organizationId),
              eq(replies.id, r.id),
            ),
          );
        const [existingMsg] = await c.tx
          .select({ id: messages.id })
          .from(messages)
          .where(
            and(
              eq(messages.organizationId, c.organizationId),
              eq(messages.threadId, t.id),
            ),
          )
          .limit(1);
        if (!existingMsg) {
          await c.tx
            .update(threads)
            .set({
              subject: i.subject,
              snippet: i.body.slice(0, 200),
              updatedAt: timestamp,
              version: t.version + 1,
            })
            .where(
              and(
                eq(threads.organizationId, c.organizationId),
                eq(threads.id, t.id),
              ),
            );
        }
        await changed(bus, c, r.id, "compose-draft", nextVersion);
        return { id: r.id, threadId: t.id, version: nextVersion };
      }

      const threadId = randomUUID();
      const replyId = randomUUID();
      await c.tx.insert(threads).values({
        organizationId: c.organizationId,
        id: threadId,
        mailboxId: m.id,
        providerId: `compose:${threadId}`,
        subject: i.subject,
        snippet: i.body.slice(0, 200),
        status: "open",
        version: 1,
        updatedAt: timestamp,
      });
      await c.tx.insert(replies).values({
        organizationId: c.organizationId,
        id: replyId,
        mailboxId: m.id,
        threadId,
        kind: "compose",
        to: i.to,
        fromAddress: validatedFrom ?? null,
        subject: i.subject,
        body: i.body,
        inReplyTo: null,
        createdAt: timestamp,
      });
      await changed(bus, c, replyId, "compose-draft", 1);
      return { id: replyId, threadId, version: 1 };
    },
  });
  actions.register("inbox", {
    name: "inbox.reply.approve",
    description:
      "Approve the exact saved reply version for one external send. Recipient and body are immutable after approval.",
    permission: "inbox:send",
    mutation: true,
    riskTier: "external_effect",
    externalSend: true,
    allowPolicyGrant: true,
    agentInvocable: true,
    input: InboxChange,
    output: InboxResult,
    authorize: async (i, c) => {
      await replyForActor(i.id, c);
    },
    approvalPolicyFacts: async (i, c) => {
      const { r, m } = await replyForActor(i.id, c, true);
      return {
        externalSend: true,
        recipientCount: 1,
        recipientEmail: r.to.trim().toLowerCase(),
        senderId: m.id,
        mailboxId: m.id,
        replyKind: r.kind,
        targetRecordRef: {
          module: "inbox",
          type: "reply",
          id: r.id,
        },
      };
    },
    approvalPreview: async (i, c) => {
      const { r, t, m } = await replyForActor(i.id, c);
      const rawSubject = (r.subject || t.subject || "Your message")
        .replace(/[\r\n]+/g, " ")
        .trim();
      const subject = (
        r.kind === "compose"
          ? rawSubject || "Your message"
          : /^re:/i.test(rawSubject)
            ? rawSubject
            : `Re: ${rawSubject}`
      ).slice(0, 998);
      return {
        sender: (r.fromAddress ?? m.email ?? "Unconfigured mailbox").slice(0, 320),
        recipient: r.to.slice(0, 320),
        subject,
        body: r.body.slice(0, 20000),
        bodyFormat: "text" as const,
        mailLane: "transactional" as const,
      };
    },
    handler: async (i, c) => {
      const { r, m } = await replyForActor(i.id, c, true);
      if (r.version !== i.expectedVersion || r.status !== "draft")
        throw conflict();
      if (
        !(await active(m, c)) ||
        !canSendFromMailbox(m) ||
        !(await mailboxConnectionUsable(m, c))
      )
        throw new ActionError(
          "INVALID_INPUT",
          "Connect and enable the mailbox before sending",
        );
      if (
        r.fromAddress &&
        !isMailboxOwnedAddress(
          m.email,
          m.aliasesJson ?? [],
          r.fromAddress,
        )
      ) {
        throw new ActionError(
          "INVALID_INPUT",
          "The reply sender address is not active on this mailbox",
        );
      }
      let persistedExecutionAuthorizationId: string | null = null;
      if (c.executionAuthorizationId) {
        const authPort = ports.get(ExecutionAuthorizationPort);
        if (!authPort) {
          if (actions.plugins.get("workspace")) {
            throw new ActionError(
              "CONFLICT",
              "Execution authorization service unavailable",
            );
          }
        } else {
          persistedExecutionAuthorizationId = c.executionAuthorizationId;
          const authRes = await authPort.verifyInTx(c.tx, {
            organizationId: c.organizationId,
            executionAuthorizationId: c.executionAuthorizationId,
            action: "inbox.reply.approve",
            expectedTargetRecordRef: {
              module: "inbox",
              type: "reply",
              id: r.id,
            },
            ...(c.actor.kind === "user" && !c.approvedBy
              ? { expectedResponsibleMemberId: c.actor.id }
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
              r.to.trim().toLowerCase() !==
                String(authRecipient).trim().toLowerCase()
            ) {
              throw new ActionError(
                "CONFLICT",
                "Reply recipient changed after authorization",
              );
            }
            const authSender = authRes.factsJson["senderId"];
            if (authSender != null && m.id !== String(authSender)) {
              throw new ActionError(
                "CONFLICT",
                "Reply mailbox changed after authorization",
              );
            }
          }
        }
      }
      const approverId = await actorMailboxUserId(c, true);
      await c.tx
        .update(replies)
        .set({
          status: "queued",
          approvedBy: approverId,
          approvedAt: now(),
          executionAuthorizationId: persistedExecutionAuthorizationId,
          credentialVersion: m.credentialVersion,
          version: r.version + 1,
        })
        .where(
          and(
            eq(replies.organizationId, c.organizationId),
            eq(replies.id, r.id),
          ),
        );
      return changed(bus, c, r.id, "reply-approved", r.version + 1);
    },
  });
  actions.register("inbox", {
    name: "inbox.reply.cancel",
    description:
      "Cancel an unsent draft or queued reply. A submitted send cannot be recalled.",
    permission: "inbox:send",
    mutation: true,
    riskTier: "internal_write",
    input: InboxChange,
    output: InboxResult,
    authorize: async (i, c) => {
      await reply(i.id, c);
    },
    handler: async (i, c) => {
      const { r } = await reply(i.id, c, true);
      if (
        r.version !== i.expectedVersion ||
        !["draft", "queued"].includes(r.status)
      )
        throw conflict();
      await c.tx
        .update(replies)
        .set({ status: "cancelled", version: r.version + 1 })
        .where(
          and(
            eq(replies.organizationId, c.organizationId),
            eq(replies.id, r.id),
          ),
        );
      return changed(bus, c, r.id, "reply-cancelled", r.version + 1);
    },
  });
  actions.register("inbox", {
    name: "inbox.reply.reconcile",
    description:
      "After checking the provider, record whether an uncertain reply was sent. Never retries an uncertain external send automatically.",
    permission: "inbox:manage",
    mutation: true,
    riskTier: "admin",
    input: InboxChange.extend({
      sent: z.boolean(),
      providerId: z.string().min(1).max(200).nullable(),
      confirmed: z.literal(true),
    }),
    output: InboxResult,
    authorize: async (i, c) => {
      const { m } = await reply(i.id, c);
      if (m.ownerId !== c.actor.id)
        throw new ActionError("FORBIDDEN", "Mailbox owner required");
    },
    handler: async (i, c) => {
      const { r, m } = await reply(i.id, c, true);
      if (
        r.version !== i.expectedVersion ||
        r.status !== "uncertain" ||
        m.leaseToken
      )
        throw conflict();
      if (i.sent && !i.providerId)
        throw new ActionError(
          "INVALID_INPUT",
          "Record the provider message ID for a confirmed send",
        );
      await c.tx
        .update(replies)
        .set({
          status: i.sent ? "sent" : "cancelled",
          providerId: i.sent ? i.providerId : null,
          error: null,
          version: r.version + 1,
        })
        .where(
          and(
            eq(replies.organizationId, c.organizationId),
            eq(replies.id, r.id),
          ),
        );
      return changed(bus, c, r.id, "reply-reconciled", r.version + 1);
    },
  });
}
