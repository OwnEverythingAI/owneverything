import { fileURLToPath } from "node:url";
import { and, eq, inArray, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { InboxProviderPort } from "@owneverything/contracts";
import {
  coreSchema,
  hasEmailOutboundPort,
  isSendBarrierActive,
  type ServerPlugin,
} from "@owneverything/core";
import { manifest } from "./index.ts";
import { migrateInbox } from "./migrate.ts";
import { installMailboxes, type InboxConfig } from "./mailboxes.ts";
import { installInboundEmail } from "./inbound-email.ts";
import { installThreads } from "./threads.ts";
import { installReplies } from "./replies.ts";
import { installWorkerActions } from "./worker-actions.ts";
import { resendEmailOutbound } from "./resend.ts";
import { mailboxes, replies } from "./schema.ts";
import { runInboxOnce } from "./worker.ts";
export { events } from "./index.ts";
export function createInboxServerPlugin(
  config: InboxConfig = {},
): ServerPlugin {
  return {
    manifest,
    migrate: migrateInbox,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install(ctx) {
      installMailboxes(ctx, config);
      installInboundEmail(ctx);
      installThreads(ctx);
      installReplies(ctx);
      const rolePermissions = config.rolePermissions ?? {
        owner: [],
        editor: [],
        viewer: [],
      };
      const runnableRoles = (["owner", "editor"] as const).filter((role) =>
        ["inbox:read", "inbox:manage"].every((p) =>
          rolePermissions[role].includes(p),
        ),
      );
      installWorkerActions(
        ctx,
        rolePermissions,
        {
          ...(config.gmailIdleSyncIntervalMs !== undefined
            ? { gmailIdleSyncIntervalMs: config.gmailIdleSyncIntervalMs }
            : {}),
          ...(config.gmailWatchReconcileIntervalMs !== undefined
            ? { gmailWatchReconcileIntervalMs: config.gmailWatchReconcileIntervalMs }
            : {}),
          ...(config.gmailWatchRenewBeforeMs !== undefined
            ? { gmailWatchRenewBeforeMs: config.gmailWatchRenewBeforeMs }
            : {}),
          ...(config.gmailErrorBackoffBaseMs !== undefined
            ? { gmailErrorBackoffBaseMs: config.gmailErrorBackoffBaseMs }
            : {}),
          ...(config.gmailErrorBackoffMaxMs !== undefined
            ? { gmailErrorBackoffMaxMs: config.gmailErrorBackoffMaxMs }
            : {}),
          ...(config.gmailPubSubTopic !== undefined
            ? { gmailPubSubTopic: config.gmailPubSubTopic }
            : {}),
        },
      );
      const encryptionKey = config.encryptionKey?.trim();
      const resendOutbound = config.resendOutbound ?? resendEmailOutbound;
      ctx.workers?.register(manifest.name, {
        id: "mailbox-sync",
        description:
          "Synchronize connected mailboxes and send approved replies across configured email providers.",
        idleIntervalMs: 2000,
        busyIntervalMs: 250,
        wakeActions: [
          "workspace.suppression.reconcile",
          "workspace.email.barrier.clear",
        ],
        readiness({ ports }) {
          if (!encryptionKey) {
            return {
              ready: false,
              reason: "OWNEVERYTHING_INBOX_ENCRYPTION_KEY is not configured",
            };
          }
          const hasTransport =
            Boolean(ports.get(InboxProviderPort)) ||
            hasEmailOutboundPort(ports) ||
            Boolean(resendOutbound);
          if (!hasTransport) {
            return {
              ready: false,
              reason: "No Inbox email transport is configured",
            };
          }
          return { ready: true };
        },
        async nextWakeAt({ db, organizationId, ports }) {
          if (!encryptionKey) return null;
          const hasGmail = Boolean(ports.get(InboxProviderPort));

          if (runnableRoles.length > 0) {
            if (hasGmail) {
              const [immediateMailbox] = await db
                .select({ id: mailboxes.id })
                .from(mailboxes)
                .innerJoin(
                  coreSchema.memberships,
                  and(
                    eq(
                      coreSchema.memberships.organizationId,
                      mailboxes.organizationId,
                    ),
                    eq(coreSchema.memberships.userId, mailboxes.ownerId),
                    inArray(coreSchema.memberships.role, runnableRoles),
                  ),
                )
                .where(
                  and(
                    eq(mailboxes.organizationId, organizationId),
                    eq(mailboxes.provider, "gmail"),
                    eq(mailboxes.enabled, true),
                    isNotNull(mailboxes.credential),
                    isNotNull(mailboxes.email),
                    isNull(mailboxes.leaseToken),
                    eq(mailboxes.syncRequested, true),
                  ),
                )
                .limit(1);
              if (immediateMailbox) return new Date(0);
            }

            if (!(await isSendBarrierActive(db, organizationId))) {
              const [queuedReply] = await db
                .select({ id: replies.id })
                .from(replies)
                .innerJoin(
                  mailboxes,
                  and(
                    eq(mailboxes.organizationId, replies.organizationId),
                    eq(mailboxes.id, replies.mailboxId),
                  ),
                )
                .innerJoin(
                  coreSchema.memberships,
                  and(
                    eq(
                      coreSchema.memberships.organizationId,
                      mailboxes.organizationId,
                    ),
                    eq(coreSchema.memberships.userId, mailboxes.ownerId),
                    inArray(coreSchema.memberships.role, runnableRoles),
                  ),
                )
                .where(
                  and(
                    eq(replies.organizationId, organizationId),
                    eq(replies.status, "queued"),
                    eq(mailboxes.enabled, true),
                    isNotNull(mailboxes.email),
                    isNull(mailboxes.leaseToken),
                    or(
                      and(
                        eq(mailboxes.provider, "gmail"),
                        isNotNull(mailboxes.credential),
                      ),
                      and(
                        ne(mailboxes.provider, "gmail"),
                        or(
                          isNotNull(mailboxes.apiKeyEncrypted),
                          isNotNull(mailboxes.emailConnectionId),
                        ),
                      ),
                    ),
                  ),
                )
                .limit(1);
              if (queuedReply) return new Date(0);
            }
          }

          const [leaseRow] = await db
            .select({
              nextLease: sql<string | null>`min(${mailboxes.leaseExpiresAt}) filter (where ${mailboxes.leaseToken} is not null and ${mailboxes.leaseExpiresAt} is not null)`,
            })
            .from(mailboxes)
            .where(eq(mailboxes.organizationId, organizationId));

          let nextSync: string | null = null;
          if (hasGmail && runnableRoles.length > 0) {
            const [syncRow] = await db
              .select({
                nextSync: sql<string | null>`min(${mailboxes.nextSyncAt})`,
              })
              .from(mailboxes)
              .innerJoin(
                coreSchema.memberships,
                and(
                  eq(
                    coreSchema.memberships.organizationId,
                    mailboxes.organizationId,
                  ),
                  eq(coreSchema.memberships.userId, mailboxes.ownerId),
                  inArray(coreSchema.memberships.role, runnableRoles),
                ),
              )
              .where(
                and(
                  eq(mailboxes.organizationId, organizationId),
                  eq(mailboxes.provider, "gmail"),
                  eq(mailboxes.enabled, true),
                  isNotNull(mailboxes.credential),
                  isNotNull(mailboxes.email),
                  isNull(mailboxes.leaseToken),
                ),
              );
            nextSync = syncRow?.nextSync ?? null;
          }

          const candidates = [leaseRow?.nextLease, nextSync]
            .map((v) => (v ? Date.parse(v) : Number.NaN))
            .filter((ms) => !Number.isNaN(ms));
          return candidates.length ? new Date(Math.min(...candidates)) : null;
        },
        runOnce({ runtime, db, ports, organizationId, signal }) {
          if (!encryptionKey) return Promise.resolve(false);
          return runInboxOnce(
            { runtime, db, ports },
            organizationId,
            encryptionKey,
            {
              resendOutbound,
              signal,
              ...(config.gmailPubSubTopic !== undefined
                ? { gmailPubSubTopic: config.gmailPubSubTopic }
                : {}),
              ...(config.gmailWatchRenewBeforeMs !== undefined
                ? { gmailWatchRenewBeforeMs: config.gmailWatchRenewBeforeMs }
                : {}),
            },
          );
        },
      });
    },
  };
}
