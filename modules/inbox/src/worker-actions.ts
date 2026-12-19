import type { InboxRolePermissions } from "./access.ts";
import { randomUUID } from "node:crypto";
import { and, eq, desc, isNotNull, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  isSendBarrierActive,
  workspaceRole,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import {
  ExecutionAuthorizationPort,
  InboxMessageReceivedPayload,
  InboxSyncPage,
  MailAddress,
} from "@owneverything/contracts";
import {
  active,
  canSendFromMailbox,
  mailboxConnectionUsable,
  changed,
  conflict,
  mailbox,
  now,
  worker,
} from "./access.ts";
import {
  addressDomain,
  isMailboxOwnedAddress,
  senderAddress,
} from "./routing.ts";
import { mailboxes, messages, replies, threads, tombstones } from "./schema.ts";

export const DEFAULT_GMAIL_IDLE_SYNC_INTERVAL_MS = 15 * 60 * 1000;
export const DEFAULT_GMAIL_WATCH_RECONCILE_INTERVAL_MS = 60 * 60 * 1000;
export const DEFAULT_GMAIL_WATCH_RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_GMAIL_ERROR_BACKOFF_BASE_MS = 60_000;
export const DEFAULT_GMAIL_ERROR_BACKOFF_MAX_MS = 60 * 60 * 1000;
const SYNC_LEASE_TTL_MS = 180_000;

function hasFreshPushDuringLease(m: typeof mailboxes.$inferSelect): boolean {
  if (!m.lastPushAt || !m.leaseExpiresAt || !m.pushedHistoryId) return false;
  const leaseStartMs = Date.parse(m.leaseExpiresAt) - SYNC_LEASE_TTL_MS;
  const lastPushMs = Date.parse(m.lastPushAt);
  if (Number.isNaN(leaseStartMs) || Number.isNaN(lastPushMs)) return false;
  if (lastPushMs <= leaseStartMs) return false;
  const currentHistoryId = m.cursor?.historyId
    ? BigInt(m.cursor.historyId)
    : null;
  return (
    currentHistoryId === null || BigInt(m.pushedHistoryId) > currentHistoryId
  );
}

export interface GmailSyncScheduleConfig {
  gmailIdleSyncIntervalMs?: number;
  gmailWatchReconcileIntervalMs?: number;
  gmailWatchRenewBeforeMs?: number;
  gmailErrorBackoffBaseMs?: number;
  gmailErrorBackoffMaxMs?: number;
  gmailPubSubTopic?: string;
}

export interface ComputeNextGmailSyncInput {
  nowMs?: number;
  ok: boolean;
  blocked?: boolean;
  isReplySend?: boolean;
  consecutiveErrors: number;
  nextSyncAt?: string | null;
  syncRequested?: boolean;
  watchExpiration?: string | null;
  watchTopicName?: string | null;
  config?: GmailSyncScheduleConfig;
}

export interface ComputedGmailSyncSchedule {
  nextSyncAt: string;
  consecutiveErrors: number;
  syncRequested: boolean;
  hasActiveWatch: boolean;
}

export function computeNextGmailSyncAt(
  input: ComputeNextGmailSyncInput,
): ComputedGmailSyncSchedule {
  const nowMs = input.nowMs ?? Date.now();
  const cfg = input.config ?? {};
  const idleIntervalMs =
    cfg.gmailIdleSyncIntervalMs ?? DEFAULT_GMAIL_IDLE_SYNC_INTERVAL_MS;
  const watchReconcileMs =
    cfg.gmailWatchReconcileIntervalMs ??
    DEFAULT_GMAIL_WATCH_RECONCILE_INTERVAL_MS;
  const backoffBaseMs =
    cfg.gmailErrorBackoffBaseMs ?? DEFAULT_GMAIL_ERROR_BACKOFF_BASE_MS;
  const backoffMaxMs =
    cfg.gmailErrorBackoffMaxMs ?? DEFAULT_GMAIL_ERROR_BACKOFF_MAX_MS;
  const configuredTopic = cfg.gmailPubSubTopic?.trim() || undefined;

  const watchExpMs = input.watchExpiration
    ? Date.parse(input.watchExpiration)
    : Number.NaN;
  const hasActiveWatch = Boolean(
    configuredTopic &&
      input.watchTopicName === configuredTopic &&
      !Number.isNaN(watchExpMs) &&
      watchExpMs > nowMs + 60_000,
  );
  const activeIdleIntervalMs = hasActiveWatch
    ? watchReconcileMs
    : idleIntervalMs;

  if (input.ok) {
    return {
      nextSyncAt: new Date(nowMs + activeIdleIntervalMs).toISOString(),
      consecutiveErrors: 0,
      syncRequested: Boolean(input.isReplySend),
      hasActiveWatch,
    };
  }

  if (input.blocked) {
    const existingNextMs = input.nextSyncAt
      ? Date.parse(input.nextSyncAt)
      : Number.NaN;
    const nextSyncAt =
      !Number.isNaN(existingNextMs) && existingNextMs > nowMs
        ? input.nextSyncAt!
        : new Date(nowMs + activeIdleIntervalMs).toISOString();
    return {
      nextSyncAt,
      consecutiveErrors: input.consecutiveErrors,
      syncRequested: input.isReplySend ? Boolean(input.syncRequested) : false,
      hasActiveWatch,
    };
  }

  const nextErrors = input.consecutiveErrors + 1;
  const delay = Math.min(
    backoffMaxMs,
    backoffBaseMs * 2 ** Math.min(nextErrors - 1, 10),
  );
  return {
    nextSyncAt: new Date(nowMs + delay).toISOString(),
    consecutiveErrors: nextErrors,
    syncRequested: input.isReplySend ? Boolean(input.syncRequested) : false,
    hasActiveWatch,
  };
}

function formatSentSubject(
  subject: string,
  kind: "reply" | "compose",
  provider: string,
): string {
  const clean =
    subject.replace(/[\r\n]+/g, " ").trim().slice(0, 998) || "Your message";
  if (kind === "compose" || provider === "gmail") {
    return clean;
  }
  return (/^re:/i.test(clean) ? clean : `Re: ${clean}`).slice(0, 998);
}

export const Claim = z.object({
  id: z.uuid(),
  leaseToken: z.uuid(),
  credentialVersion: z.number().int(),
  replyId: z.uuid().nullable(),
});
const finishInput = Claim.extend({
  ok: z.boolean(),
  blocked: z.boolean().default(false),
  deferred: z.boolean().default(false),
  providerId: z.string().min(1).max(200).optional(),
  internetMessageId: z.string().max(998).nullable().optional(),
  providerThreadId: z.string().min(1).max(998).nullable().optional(),
  error: z.string().max(500).optional(),
});
export function installWorkerActions(
  { actions, bus, ports }: Parameters<ServerPlugin["install"]>[0],
  rolePermissions: InboxRolePermissions,
  scheduleConfig: GmailSyncScheduleConfig = {},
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
    options?: { readOnly?: boolean },
  ) {
    if (r.executionAuthorizationId && !options?.readOnly) {
      const authPort = ports.get(ExecutionAuthorizationPort);
      if (!authPort) return false;
      const authRes = await authPort.verifyInTx(c.tx, {
        organizationId: c.organizationId,
        executionAuthorizationId: r.executionAuthorizationId,
        action: "inbox.reply.approve",
        expectedTargetRecordRef: {
          module: "inbox",
          type: "reply",
          id: r.id,
        },
        requireUnpausedGrant: true,
      });
      if (!authRes.ok) return false;
      if (authRes.factsJson != null) {
        const authRecipient = authRes.factsJson["recipientEmail"];
        if (
          authRecipient != null &&
          r.to.trim().toLowerCase() !==
            String(authRecipient).trim().toLowerCase()
        ) {
          return false;
        }
        const authSender = authRes.factsJson["senderId"];
        if (authSender != null && m.id !== String(authSender)) {
          return false;
        }
      }
    }
    const role = r.approvedBy
      ? await workspaceRole(c.tx, c.organizationId, r.approvedBy)
      : null;
    return (
      (await runnable(m, c)) &&
      canSendFromMailbox(m) &&
      // The final check before the provider call: a linked mailbox's
      // connection must still have its key.
      (await mailboxConnectionUsable(m, c)) &&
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
      const barrierActive = await isSendBarrierActive(c.tx, c.organizationId);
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
        if (barrierActive || !canSendFromMailbox(m)) continue;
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
      const barrierActive = await isSendBarrierActive(c.tx, c.organizationId);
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
          if (expired.length === 0 && m.provider === "gmail") {
            const preservePush = hasFreshPushDuringLease(m);
            const schedule = computeNextGmailSyncAt({
              nowMs: Date.now(),
              ok: false,
              blocked: false,
              isReplySend: false,
              consecutiveErrors: m.consecutiveErrors,
              nextSyncAt: m.nextSyncAt,
              syncRequested: m.syncRequested,
              watchExpiration: m.watchExpiration,
              watchTopicName: m.watchTopicName,
              config: scheduleConfig,
            });
            await c.tx
              .update(mailboxes)
              .set({
                leaseToken: null,
                leaseExpiresAt: null,
                consecutiveErrors: schedule.consecutiveErrors,
                nextSyncAt: schedule.nextSyncAt,
                syncRequested: preservePush,
                error: "Previous sync lease expired; backing off",
                version: m.version + 1,
              })
              .where(
                and(
                  eq(mailboxes.organizationId, c.organizationId),
                  eq(mailboxes.id, m.id),
                ),
              );
            continue;
          } else {
            await c.tx
              .update(mailboxes)
              .set({ leaseToken: null, leaseExpiresAt: null })
              .where(
                and(
                  eq(mailboxes.organizationId, c.organizationId),
                  eq(mailboxes.id, m.id),
                ),
              );
            m.leaseToken = null;
            m.leaseExpiresAt = null;
          }
        }
        if (!(await runnable(m, c))) {
          if (
            m.syncRequested ||
            (m.provider === "gmail" && m.nextSyncAt <= now())
          ) {
            const idleIntervalMs =
              scheduleConfig.gmailIdleSyncIntervalMs ??
              DEFAULT_GMAIL_IDLE_SYNC_INTERVAL_MS;
            await c.tx
              .update(mailboxes)
              .set({
                syncRequested: false,
                nextSyncAt: new Date(Date.now() + idleIntervalMs).toISOString(),
                version: m.version + 1,
              })
              .where(
                and(
                  eq(mailboxes.organizationId, c.organizationId),
                  eq(mailboxes.id, m.id),
                ),
              );
          }
          continue;
        }
        if (!(await runnable(m, c))) continue;
        let send: typeof replies.$inferSelect | undefined;
        if (!barrierActive) {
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
      return !!r && r.status === "sending" && (await canSend(m, r, c, { readOnly: true }));
    },
  });
  actions.register("inbox", {
    name: "inbox.worker.sync",
    description:
      "Apply one bounded provider page atomically with its cursor; deletion tombstones prevent resurrection on replay.",
    permission: "inbox:run",
    mutation: true,
    riskTier: "admin",
    input: Claim.extend({
      page: InboxSyncPage,
      watch: z
        .object({
          topicName: z.string().min(1).max(500),
          expiration: z.iso.datetime(),
        })
        .optional(),
    }),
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
      const isIncrementalSync =
        m.cursor.phase === "history" &&
        Boolean(m.cursor.historyId) &&
        !page.reset &&
        page.cursor.phase === "history";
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
      const seenInPage = new Set<string>();
      for (const msg of page.messages) {
        if (seenInPage.has(msg.id)) continue;
        seenInPage.add(msg.id);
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
          const [createdThread] = await c.tx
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
            .onConflictDoNothing({
              target: [
                threads.organizationId,
                threads.mailboxId,
                threads.providerId,
              ],
            })
            .returning();
          if (createdThread) {
            t = createdThread;
          } else {
            [t] = await c.tx
              .select()
              .from(threads)
              .where(
                and(
                  eq(threads.organizationId, c.organizationId),
                  eq(threads.mailboxId, m.id),
                  eq(threads.providerId, msg.threadId),
                ),
              );
          }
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
        } else {
          const [inserted] = await c.tx
            .insert(messages)
            .values({
              ...data,
              organizationId: c.organizationId,
              id: randomUUID(),
              mailboxId: m.id,
              threadId: t!.id,
              providerId: msg.id,
            })
            .onConflictDoNothing({
              target: [
                messages.organizationId,
                messages.mailboxId,
                messages.providerId,
              ],
            })
            .returning({ id: messages.id });
          const fromAddress = senderAddress(msg.from);
          if (
            isIncrementalSync &&
            inserted &&
            !msg.outbound &&
            !isMailboxOwnedAddress(m.email, m.aliasesJson ?? [], fromAddress)
          ) {
            await bus.publish(
              {
                id: randomUUID(),
                type: "inbox.message.received",
                aggregateId: t!.id,
                organizationId: c.organizationId,
                occurredAt: now(),
                actor: c.actor,
                payload: InboxMessageReceivedPayload.parse({
                  mailboxId: m.id,
                  threadId: t!.id,
                  messageId: inserted.id,
                  from: msg.from,
                  fromAddress,
                  fromDomain: addressDomain(fromAddress),
                  to: msg.to,
                  subject: msg.subject,
                  inReplyTo: msg.inReplyTo ?? null,
                  references: msg.references ?? [],
                  providerThreadId: msg.threadId,
                  matchedAlias: t!.matchedAlias ?? null,
                  routeTag: t!.routeTag ?? null,
                }),
              },
              { tx: c.tx },
            );
          }
        }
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
      const effectiveWatchTopic = i.watch ? i.watch.topicName : m.watchTopicName;
      const effectiveWatchExpiration = i.watch
        ? i.watch.expiration
        : m.watchExpiration;
      const schedule = computeNextGmailSyncAt({
        nowMs: Date.now(),
        ok: true,
        isReplySend: false,
        consecutiveErrors: m.consecutiveErrors,
        nextSyncAt: m.nextSyncAt,
        syncRequested: m.syncRequested,
        watchExpiration: effectiveWatchExpiration,
        watchTopicName: effectiveWatchTopic,
        config: scheduleConfig,
      });
      const hasPendingPush = Boolean(
        m.pushedHistoryId &&
          (!page.cursor.historyId ||
            BigInt(m.pushedHistoryId) > BigInt(page.cursor.historyId)),
      );
      const nextSyncRequested = !page.complete || hasPendingPush;
      await c.tx
        .update(mailboxes)
        .set({
          cursor: page.cursor,
          syncRequested: nextSyncRequested,
          pushedHistoryId: hasPendingPush ? m.pushedHistoryId : null,
          lastSyncedAt: page.complete ? now() : m.lastSyncedAt,
          nextSyncAt: nextSyncRequested ? now() : schedule.nextSyncAt,
          consecutiveErrors: 0,
          ...(i.watch
            ? {
                watchTopicName: i.watch.topicName,
                watchExpiration: i.watch.expiration,
              }
            : {}),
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
        const deferred = !i.ok && i.deferred === true;
        await c.tx
          .update(replies)
          .set({
            status: i.ok
              ? "sent"
              : deferred
                ? "queued"
                : i.blocked
                  ? "cancelled"
                  : "uncertain",
            providerId: i.providerId ?? null,
            error: i.ok || deferred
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
          i.ok
            ? "reply-sent"
            : deferred
              ? "reply-deferred"
              : i.blocked
                ? "reply-cancelled"
                : "reply-uncertain",
          r.version + 1,
        );
        if (i.ok && i.providerId) {
          const [t] = await c.tx
            .select()
            .from(threads)
            .where(
              and(
                eq(threads.organizationId, c.organizationId),
                eq(threads.id, r.threadId),
              ),
            )
            .for("update");
          if (t && i.providerThreadId && t.providerId.startsWith("compose:")) {
            const [collision] = await c.tx
              .select({ id: threads.id })
              .from(threads)
              .where(
                and(
                  eq(threads.organizationId, c.organizationId),
                  eq(threads.mailboxId, m.id),
                  eq(threads.providerId, i.providerThreadId),
                ),
              )
              .limit(1);
            if (!collision) {
              await c.tx
                .update(threads)
                .set({
                  providerId: i.providerThreadId,
                  version: t.version + 1,
                })
                .where(
                  and(
                    eq(threads.organizationId, c.organizationId),
                    eq(threads.id, t.id),
                  ),
                );
            }
          }
          if (r.kind === "compose") {
            const sentSubject = formatSentSubject(
              r.subject,
              r.kind,
              m.provider,
            );
            const sentTimestamp = now();
            await c.tx
              .insert(messages)
              .values({
                organizationId: c.organizationId,
                id: randomUUID(),
                mailboxId: m.id,
                threadId: r.threadId,
                providerId: i.providerId,
                from: r.fromAddress ?? m.email ?? "",
                to: r.to,
                subject: sentSubject,
                text: r.body,
                sentAt: sentTimestamp,
                direction: "outbound",
                deleted: false,
                internetMessageId: i.internetMessageId ?? null,
                hasAttachments: false,
              })
              .onConflictDoNothing({
                target: [
                  messages.organizationId,
                  messages.mailboxId,
                  messages.providerId,
                ],
              });
          }
        }
      }
      const schedule =
        m.provider === "gmail"
          ? computeNextGmailSyncAt({
              nowMs: Date.now(),
              ok: i.ok,
              blocked: i.blocked || i.deferred,
              isReplySend: Boolean(i.replyId),
              consecutiveErrors: m.consecutiveErrors,
              nextSyncAt: m.nextSyncAt,
              syncRequested: m.syncRequested,
              watchExpiration: m.watchExpiration,
              watchTopicName: m.watchTopicName,
              config: scheduleConfig,
            })
          : {
              nextSyncAt: m.nextSyncAt,
              consecutiveErrors:
                i.ok || i.blocked || i.deferred ? 0 : m.consecutiveErrors + 1,
              syncRequested: false,
              hasActiveWatch: false,
            };
      const preservePush =
        m.provider === "gmail" &&
        !i.ok &&
        !i.blocked &&
        !i.deferred &&
        !i.replyId &&
        hasFreshPushDuringLease(m);
      await c.tx
        .update(mailboxes)
        .set({
          leaseToken: null,
          leaseExpiresAt: null,
          nextSyncAt: schedule.nextSyncAt,
          consecutiveErrors: schedule.consecutiveErrors,
          syncRequested: preservePush || schedule.syncRequested,
          error:
            i.ok || (!i.ok && i.deferred)
              ? null
              : i.blocked && i.replyId
                ? m.error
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
  actions.register("inbox", {
    name: "inbox.gmail.notifyPush",
    description:
      "Trigger prompt synchronization on connected Gmail mailboxes whose stored historyId is behind a verified push notification.",
    permission: "inbox:run",
    mutation: true,
    riskTier: "internal_write",
    agentInvocable: false,
    personalAiCallable: false,
    input: z.strictObject({
      emailAddress: MailAddress,
      historyId: z.string().regex(/^\d{1,40}$/),
    }),
    output: z.object({
      matched: z.number().int().nonnegative(),
      triggered: z.number().int().nonnegative(),
    }),
    authorize: async (_, c) => {
      if (c.actor.kind !== "service" || c.actor.id !== "inbox.push") {
        throw new ActionError("FORBIDDEN", "Inbox push service required");
      }
    },
    handler: async (i, c) => {
      const normalizedEmail = i.emailAddress.trim().toLowerCase();
      const pushHistoryId = BigInt(i.historyId);
      const timestamp = now();
      const rows = await c.tx
        .select()
        .from(mailboxes)
        .where(
          and(
            eq(mailboxes.organizationId, c.organizationId),
            eq(mailboxes.provider, "gmail"),
            eq(mailboxes.enabled, true),
            isNotNull(mailboxes.credential),
            sql`lower(${mailboxes.email}) = ${normalizedEmail}`,
          ),
        )
        .orderBy(mailboxes.id)
        .for("update");
      let matched = 0;
      let triggered = 0;
      for (const m of rows) {
        matched += 1;
        const currentHistoryId = m.cursor?.historyId
          ? BigInt(m.cursor.historyId)
          : null;
        const pushedHistoryId = m.pushedHistoryId
          ? BigInt(m.pushedHistoryId)
          : null;
        const effectiveKnown =
          currentHistoryId !== null && pushedHistoryId !== null
            ? currentHistoryId > pushedHistoryId
              ? currentHistoryId
              : pushedHistoryId
            : (currentHistoryId ?? pushedHistoryId);
        const shouldTrigger =
          effectiveKnown === null
            ? true
            : pushHistoryId > effectiveKnown ||
              (!m.syncRequested &&
                (currentHistoryId === null ||
                  pushHistoryId > currentHistoryId));
        if (shouldTrigger) {
          const nextVersion = m.version + 1;
          const nextPushedHistoryId =
            pushedHistoryId !== null && pushedHistoryId > pushHistoryId
              ? m.pushedHistoryId
              : i.historyId;
          await c.tx
            .update(mailboxes)
            .set({
              syncRequested: true,
              lastPushAt: timestamp,
              pushedHistoryId: nextPushedHistoryId,
              version: nextVersion,
            })
            .where(
              and(
                eq(mailboxes.organizationId, c.organizationId),
                eq(mailboxes.id, m.id),
              ),
            );
          await changed(bus, c, m.id, "push-notified", nextVersion);
          triggered += 1;
        }
      }
      return { matched, triggered };
    },
  });
}
