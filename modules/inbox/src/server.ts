import { fileURLToPath } from "node:url";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { InboxProviderPort } from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";
import { manifest } from "./index.ts";
import { migrateInbox } from "./migrate.ts";
import { installMailboxes, type InboxConfig } from "./mailboxes.ts";
import { installThreads } from "./threads.ts";
import { installReplies } from "./replies.ts";
import { installWorkerActions } from "./worker-actions.ts";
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
      installThreads(ctx);
      installReplies(ctx);
      installWorkerActions(
        ctx,
        config.rolePermissions ?? { owner: [], editor: [], viewer: [] },
      );
      const encryptionKey = config.encryptionKey?.trim();
      ctx.workers?.register(manifest.name, {
        id: "mailbox-sync",
        description:
          "Synchronize connected Gmail mailboxes and send approved replies.",
        idleIntervalMs: 2000,
        busyIntervalMs: 250,
        readiness({ ports }) {
          if (!encryptionKey) {
            return {
              ready: false,
              reason: "OWNEVERYTHING_INBOX_ENCRYPTION_KEY is not configured",
            };
          }
          if (!ports.get(InboxProviderPort)) {
            return {
              ready: false,
              reason: "Inbox Gmail provider is not configured",
            };
          }
          return { ready: true };
        },
        async nextWakeAt({ db, organizationId, ports }) {
          if (!encryptionKey || !ports.get(InboxProviderPort)) return null;
          const [immediateMailbox] = await db
            .select({ id: mailboxes.id })
            .from(mailboxes)
            .where(
              and(
                eq(mailboxes.organizationId, organizationId),
                eq(mailboxes.enabled, true),
                isNotNull(mailboxes.credential),
                isNotNull(mailboxes.email),
                isNull(mailboxes.leaseToken),
                eq(mailboxes.syncRequested, true),
              ),
            )
            .limit(1);
          if (immediateMailbox) return new Date(0);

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
            .where(
              and(
                eq(replies.organizationId, organizationId),
                eq(replies.status, "queued"),
                eq(mailboxes.enabled, true),
                isNotNull(mailboxes.credential),
                isNotNull(mailboxes.email),
                isNull(mailboxes.leaseToken),
              ),
            )
            .limit(1);
          if (queuedReply) return new Date(0);

          const [row] = await db
            .select({
              nextLease: sql<string | null>`min(${mailboxes.leaseExpiresAt}) filter (where ${mailboxes.leaseToken} is not null and ${mailboxes.leaseExpiresAt} is not null)`,
              nextSync: sql<string | null>`min(${mailboxes.nextSyncAt}) filter (where ${mailboxes.enabled} = true and ${mailboxes.credential} is not null and ${mailboxes.email} is not null and ${mailboxes.leaseToken} is null)`,
            })
            .from(mailboxes)
            .where(eq(mailboxes.organizationId, organizationId));

          const candidates = [row?.nextLease, row?.nextSync]
            .map((v) => (v ? Date.parse(v) : Number.NaN))
            .filter((ms) => !Number.isNaN(ms));
          return candidates.length ? new Date(Math.min(...candidates)) : null;
        },
        runOnce({ runtime, db, ports, organizationId }) {
          if (!encryptionKey) return Promise.resolve(false);
          return runInboxOnce(
            { runtime, db, ports },
            organizationId,
            encryptionKey,
          );
        },
      });
    },
  };
}
