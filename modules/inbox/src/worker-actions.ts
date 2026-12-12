import type { InboxRolePermissions } from "./access.ts";
import { randomUUID } from "node:crypto";
import { and, eq, desc, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  workspaceRole,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { InboxSyncPage } from "@owneverything/contracts";
import {
  active,
  canSendFromMailbox,
  changed,
  conflict,
  mailbox,
  now,
  worker,
} from "./access.ts";
import { isMailboxOwnedAddress } from "./routing.ts";
import { mailboxes, messages, replies, threads, tombstones } from "./schema.ts";
export const Claim = z.object({
  id: z.uuid(),
  leaseToken: z.uuid(),
  credentialVersion: z.number().int(),
  replyId: z.uuid().nullable(),
});
const finishInput = Claim.extend({
  ok: z.boolean(),
  blocked: z.boolean().default(false),
  providerId: z.string().min(1).max(200).optional(),
  error: z.string().max(500).optional(),
});
export function installWorkerActions(
  { actions, bus }: Parameters<ServerPlugin["install"]>[0],
  rolePermissions: InboxRolePermissions,
) {
  async function runnable(m: typeof mailboxes.$inferSelect, c: ActionContext) {
    const role = await workspaceRole(c.tx, c.organizationId, m.ownerId);
    return (
      !!role &&
      (await active(m, c)) &&
      ["inbox:read", "inbox:manage"].every((p) =>
        rolePermissions[role].includes(p),
      )
    );
  }
  async function lease(i: z.infer<typeof Claim>, c: ActionContext) {
    const m = await mailbox(i.id, c, true);
    if (m.leaseToken !== i.leaseToken) throw conflict();
    return m;
  }
  async function canSend(
    m: typeof mailboxes.$inferSelect,
    r: typeof replies.$inferSelect,
    c: ActionContext,
  ) {
    const role = r.approvedBy
      ? await workspaceRole(c.tx, c.organizationId, r.approvedBy)
      : null;
    return (
      (await runnable(m, c)) &&
      canSendFromMailbox(m) &&
      r.credentialVersion === m.credentialVersion &&
      !!r.approvedBy &&
      (m.ownerId === r.approvedBy || m.memberIds.includes(r.approvedBy)) &&
      (role === "owner" || role === "editor") &&
      ["inbox:send", "inbox:read"].every((p) =>
        rolePermissions[role].includes(p),
      ) &&
      (!r.fromAddress ||
        isMailboxOwnedAddress(m.email, m.aliasesJson ?? [], r.fromAddress))
    );
  }
  actions.register("inbox", {
    name: "inbox.worker.pending",
    description: "Check for due mailbox work without creating idle receipts.",
    permission: "inbox:run",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({}),
    output: z.boolean(),
    authorize: worker,
    handler: async (_, c) => {
      const rows = await c.tx
        .select()
        .from(mailboxes)
        .where(eq(mailboxes.organizationId, c.organizationId));
      for (const m of rows) {
        if (m.leaseToken) {
          if (m.leaseExpiresAt! < now()) return true;
          continue;
        }
        if (!(await runnable(m, c))) continue;
        if (m.provider === "gmail" && (m.syncRequested || m.nextSyncAt <= now()))
          return true;
        if (!canSendFromMailbox(m)) continue;
        const [q] = await c.tx
          .select({ id: replies.id })
          .from(replies)
          .where(
            and(
              eq(replies.organizationId, c.organizationId),
              eq(replies.mailboxId, m.id),
              eq(replies.status, "queued"),
            ),
          )
          .limit(1);
        if (q) return true;
      }
      return false;
    },
  });
  actions.register("inbox", {
    name: "inbox.worker.claim",
    description:
      "Claim one serialized mailbox operation. Expired sends become uncertain and are never automatically retried.",
    permission: "inbox:run",
    mutation: true,
    riskTier: "admin",
    input: z.strictObject({}),
    output: z.object({ claim: Claim.nullable() }),
    authorize: worker,
    handler: async (_, c) => {
      const rows = await c.tx
        .select()
        .from(mailboxes)
        .where(eq(mailboxes.organizationId, c.organizationId))
        .orderBy(mailboxes.id)
        .for("update", { skipLocked: true });
      for (const m of rows) {
        if (m.leaseToken && m.leaseExpiresAt! > now()) continue;
        if (m.leaseToken) {
          const expired = await c.tx
            .update(replies)
            .set({
              status: "uncertain",
              error:
                "Worker interrupted; inspect Sent mail before reconciling",
              version: sql`${replies.version}+1`,
            })
            .where(
              and(
                eq(replies.organizationId, c.organizationId),
                eq(replies.mailboxId, m.id),
                eq(replies.status, "sending"),
              ),
            )
            .returning();
          for (const r of expired)
            await changed(bus, c, r.id, "reply-uncertain", r.version);
          await c.tx
            .update(mailboxes)
            .set({ leaseToken: null, leaseExpiresAt: null })
            .where(
              and(
                eq(mailboxes.organizationId, c.organizationId),
                eq(mailboxes.id, m.id),
              ),
            );
        }
        if (!(await runnable(m, c))) continue;
        const queued = await c.tx
          .select()
          .from(replies)
          .where(
            and(
              eq(replies.organizationId, c.organizationId),
              eq(replies.mailboxId, m.id),
              eq(replies.status, "queued"),
            ),
          )
          .orderBy(replies.createdAt);
        let send: typeof replies.$inferSelect | undefined;
        for (const r of queued) {
          if (await canSend(m, r, c)) {
            send = r;
            break;
          }
          await c.tx
            .update(replies)
            .set({
              status: "cancelled",
              error:
                "Approval authority or mailbox connection changed; review a new draft",
              version: r.version + 1,
            })
            .where(
              and(
                eq(replies.organizationId, c.organizationId),
                eq(replies.id, r.id),
              ),
            );
          await changed(bus, c, r.id, "reply-cancelled", r.version + 1);
        }
        if (
          !send &&
          (m.provider !== "gmail" ||
            (!m.syncRequested && m.nextSyncAt > now()))
        )
          continue;
        const token = randomUUID();
        await c.tx
          .update(mailboxes)
          .set({
            leaseToken: token,
            leaseExpiresAt: new Date(Date.now() + 180000).toISOString(),
            version: m.version + 1,
          })
          .where(
            and(
              eq(mailboxes.organizationId, c.organizationId),
              eq(mailboxes.id, m.id),
            ),
          );
        if (send) {
          await c.tx
            .update(replies)
            .set({ status: "sending", version: send.version + 1 })
            .where(
              and(
                eq(replies.organizationId, c.organizationId),
                eq(replies.id, send.id),
              ),
            );
          await changed(bus, c, send.id, "reply-sending", send.version + 1);
        }
        return {
          claim: {
            id: m.id,
            leaseToken: token,
            credentialVersion: m.credentialVersion,
            replyId: send?.id ?? null,
          },
        };
      }
      return { claim: null };
    },
  });
  actions.register("inbox", {
    name: "inbox.worker.authorize",
    description:
      "Recheck the live lease, mailbox owner and approving member immediately before a provider call.",
    permission: "inbox:run",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: Claim,
    output: z.boolean(),
    authorize: worker,
    handler: async (i, c) => {
      const m = await mailbox(i.id, c);
      if (
        m.leaseToken !== i.leaseToken ||
        m.leaseExpiresAt! < now() ||
        m.credentialVersion !== i.credentialVersion ||
        !(await runnable(m, c))
      )
        return false;
      if (!i.replyId) return true;
      const [r] = await c.tx
        .select()
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, c.organizationId),
            eq(replies.id, i.replyId),
            eq(replies.mailboxId, m.id),
          ),
        );
      return !!r && r.status === "sending" && (await canSend(m, r, c));
    },
  });
  actions.register("inbox", {
    name: "inbox.worker.sync",
    description:
      "Apply one bounded provider page atomically with its cursor; deletion tombstones prevent resurrection on replay.",
    permission: "inbox:run",
    mutation: true,
    riskTier: "admin",
    input: Claim.extend({ page: InboxSyncPage }),
    output: z.object({ applied: z.boolean() }),
    authorize: worker,
    handler: async (i, c) => {
      const m = await lease(i, c);
      if (m.leaseExpiresAt! < now()) throw conflict();
      if (
        i.replyId ||
        m.provider !== "gmail" ||
        m.credentialVersion !== i.credentialVersion ||
        !(await runnable(m, c))
      )
        return { applied: false };
      const page = i.page;
      const affected = new Set<string>();
      if (page.reset) {
        await c.tx
          .update(messages)
          .set({
            text: "",
            from: "",
            to: "",
            subject: "",
            deleted: true,
            internetMessageId: null,
          })
          .where(
            and(
              eq(messages.organizationId, c.organizationId),
              eq(messages.mailboxId, m.id),
            ),
          );
        await c.tx
          .update(threads)
          .set({
            subject: "Refreshing conversation",
            snippet: "",
            version: sql`${threads.version}+1`,
          })
          .where(
            and(
              eq(threads.organizationId, c.organizationId),
              eq(threads.mailboxId, m.id),
            ),
          );
      }
      for (const providerId of page.deletedIds) {
        await c.tx
          .insert(tombstones)
          .values({
            organizationId: c.organizationId,
            mailboxId: m.id,
            providerId,
          })
          .onConflictDoNothing();
        const removed = await c.tx
          .update(messages)
          .set({
            text: "",
            from: "",
            to: "",
            subject: "",
            deleted: true,
            internetMessageId: null,
          })
          .where(
            and(
              eq(messages.organizationId, c.organizationId),
              eq(messages.mailboxId, m.id),
              eq(messages.providerId, providerId),
            ),
          )
          .returning();
        for (const old of removed) {
          affected.add(old.threadId);
          await c.tx
            .update(threads)
            .set({ snippet: "", version: sql`${threads.version}+1` })
            .where(
              and(
                eq(threads.organizationId, c.organizationId),
                eq(threads.id, old.threadId),
              ),
            );
        }
      }
      for (const msg of page.messages) {
        const [deleted] = await c.tx
          .select()
          .from(tombstones)
          .where(
            and(
              eq(tombstones.organizationId, c.organizationId),
              eq(tombstones.mailboxId, m.id),
              eq(tombstones.providerId, msg.id),
            ),
          );
        if (deleted) continue;
        let [t] = await c.tx
          .select()
          .from(threads)
          .where(
            and(
              eq(threads.organizationId, c.organizationId),
              eq(threads.mailboxId, m.id),
              eq(threads.providerId, msg.threadId),
            ),
          );
        if (!t) {
          [t] = await c.tx
            .insert(threads)
            .values({
              organizationId: c.organizationId,
              id: randomUUID(),
              mailboxId: m.id,
              providerId: msg.threadId,
              subject: msg.subject,
              snippet: msg.text.slice(0, 200),
              updatedAt: msg.sentAt,
            })
            .returning();
        }
        const [old] = await c.tx
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.organizationId, c.organizationId),
              eq(messages.mailboxId, m.id),
              eq(messages.providerId, msg.id),
            ),
          );
        const data = {
          from: msg.from,
          to: msg.to,
          subject: msg.subject,
          text: msg.text,
          sentAt: msg.sentAt,
          direction: msg.outbound
            ? ("outbound" as const)
            : ("inbound" as const),
          internetMessageId: msg.internetMessageId,
          hasAttachments: msg.hasAttachments,
          deleted: false,
        };
        if (old) {
          await c.tx
            .update(messages)
            .set(data)
            .where(
              and(
                eq(messages.organizationId, c.organizationId),
                eq(messages.id, old.id),
              ),
            );
        } else
          await c.tx.insert(messages).values({
            ...data,
            organizationId: c.organizationId,
            id: randomUUID(),
            mailboxId: m.id,
            threadId: t!.id,
            providerId: msg.id,
          });
        affected.add(t!.id);
        if (!old || old.deleted) {
          await c.tx
            .update(threads)
            .set({
              ...(msg.sentAt >= t!.updatedAt
                ? {
                    subject: msg.subject,
                    snippet: msg.text.slice(0, 200),
                    updatedAt: msg.sentAt,
                  }
                : {}),
              ...(!msg.outbound ? { status: "open" as const } : {}),
              version: t!.version + 1,
            })
            .where(
              and(
                eq(threads.organizationId, c.organizationId),
                eq(threads.id, t!.id),
              ),
            );
        }
      }
      for (const id of affected) {
        const [last] = await c.tx
          .select()
          .from(messages)
          .where(
            and(
              eq(messages.organizationId, c.organizationId),
              eq(messages.threadId, id),
              eq(messages.deleted, false),
            ),
          )
          .orderBy(desc(messages.sentAt), desc(messages.id))
          .limit(1);
        await c.tx
          .update(threads)
          .set({
            subject: last?.subject ?? "Conversation removed",
            snippet: last?.text.slice(0, 200) ?? "",
          })
          .where(
            and(
              eq(threads.organizationId, c.organizationId),
              eq(threads.id, id),
            ),
          );
      }
      await c.tx
        .update(mailboxes)
        .set({
          cursor: page.cursor,
          syncRequested: !page.complete,
          lastSyncedAt: page.complete ? now() : m.lastSyncedAt,
          nextSyncAt: page.complete
            ? new Date(Date.now() + 60000).toISOString()
            : now(),
          error: null,
          leaseToken: null,
          leaseExpiresAt: null,
          version: m.version + 1,
        })
        .where(
          and(
            eq(mailboxes.organizationId, c.organizationId),
            eq(mailboxes.id, m.id),
          ),
        );
      await changed(bus, c, m.id, "synced", m.version + 1);
      return { applied: true };
    },
  });
  actions.register("inbox", {
    name: "inbox.worker.finish",
    description:
      "Record a send result or sync failure. Failed/ambiguous sends require owner reconciliation.",
    permission: "inbox:run",
    mutation: true,
    riskTier: "admin",
    input: finishInput,
    output: z.object({ recorded: z.boolean() }),
    authorize: worker,
    handler: async (i, c) => {
      const m = await lease(i, c);
      if (i.replyId) {
        const [r] = await c.tx
          .select()
          .from(replies)
          .where(
            and(
              eq(replies.organizationId, c.organizationId),
              eq(replies.id, i.replyId),
              eq(replies.mailboxId, m.id),
            ),
          );
        if (!r || r.status !== "sending") throw conflict();
        if (i.ok && !i.providerId)
          throw new ActionError(
            "INVALID_INPUT",
            "Provider message ID required",
          );
        await c.tx
          .update(replies)
          .set({
            status: i.ok ? "sent" : i.blocked ? "cancelled" : "uncertain",
            providerId: i.providerId ?? null,
            error: i.ok
              ? null
              : i.error ??
                (i.blocked
                  ? "Send stopped before provider submission because authority changed."
                  : "Send outcome uncertain. Check your mail provider before reconciling; no automatic retry."),
            version: r.version + 1,
          })
          .where(
            and(
              eq(replies.organizationId, c.organizationId),
              eq(replies.id, r.id),
            ),
          );
        await changed(
          bus,
          c,
          r.id,
          i.ok ? "reply-sent" : i.blocked ? "reply-cancelled" : "reply-uncertain",
          r.version + 1,
        );
      }
      await c.tx
        .update(mailboxes)
        .set({
          leaseToken: null,
          leaseExpiresAt: null,
          nextSyncAt: new Date(Date.now() + 60000).toISOString(),
          syncRequested: i.ok && !!i.replyId && m.provider === "gmail",
          error: i.ok
            ? null
            : "Provider operation failed. Check the connection or reconcile the reply.",
          version: m.version + 1,
        })
        .where(
          and(
            eq(mailboxes.organizationId, c.organizationId),
            eq(mailboxes.id, m.id),
          ),
        );
      await changed(bus, c, m.id, "worker-finished", m.version + 1);
      return { recorded: true };
    },
  });
}
