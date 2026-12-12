import { fileURLToPath } from "node:url";
import { and, eq, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import { EmailOutboundPort, InboxProviderPort } from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";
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
      installWorkerActions(
        ctx,
        config.rolePermissions ?? { owner: [], editor: [], viewer: [] },
      );
      const encryptionKey = config.encryptionKey?.trim();
      const resendOutbound = config.resendOutbound ?? resendEmailOutbound;
      ctx.workers?.register(manifest.name, {
        id: "mailbox-sync",
        description:
          "Synchronize connected mailboxes and send approved replies across configured email providers.",
        idleIntervalMs: 2000,
        busyIntervalMs: 250,
        readiness({ ports }) {
          if (!encryptionKey) {
            return {
              ready: false,
              reason: "OWNEVERYTHING_INBOX_ENCRYPTION_KEY is not configured",
            };
          }
          const hasTransport =
            Boolean(ports.get(InboxProviderPort)) ||
            Boolean(ports.get(EmailOutboundPort)) ||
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

          if (hasGmail) {
            const [immediateMailbox] = await db
              .select({ id: mailboxes.id })
              .from(mailboxes)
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
                isNotNull(mailboxes.email),
                isNull(mailboxes.leaseToken),
                or(
                  and(
                    eq(mailboxes.provider, "gmail"),
                    isNotNull(mailboxes.credential),
                  ),
                  and(
                    ne(mailboxes.provider, "gmail"),
                    isNotNull(mailboxes.apiKeyEncrypted),
                  ),
                ),
              ),
            )
            .limit(1);
          if (queuedReply) return new Date(0);

          const [row] = await db
            .select({
              nextLease: sql<string | null>`min(${mailboxes.leaseExpiresAt}) filter (where ${mailboxes.leaseToken} is not null and ${mailboxes.leaseExpiresAt} is not null)`,
              nextSync: hasGmail
                ? sql<string | null>`min(${mailboxes.nextSyncAt}) filter (where ${mailboxes.provider} = 'gmail' and ${mailboxes.enabled} = true and ${mailboxes.credential} is not null and ${mailboxes.email} is not null and ${mailboxes.leaseToken} is null)`
                : sql<string | null>`null`,
            })
            .from(mailboxes)
            .where(eq(mailboxes.organizationId, organizationId));

          const candidates = [row?.nextLease, row?.nextSync]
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
            { resendOutbound, signal },
          );
        },
      });
    },
  };
}
