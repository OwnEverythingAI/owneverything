import { fileURLToPath } from "node:url";
import { InboxProviderPort } from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";
import { manifest } from "./index.ts";
import { migrateInbox } from "./migrate.ts";
import { installMailboxes, type InboxConfig } from "./mailboxes.ts";
import { installThreads } from "./threads.ts";
import { installReplies } from "./replies.ts";
import { installWorkerActions } from "./worker-actions.ts";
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
