import { fileURLToPath } from "node:url";
import type { ServerPlugin } from "@owneverything/core";
import { manifest } from "./index.ts";
import { migrateMessaging } from "./migrate.ts";
import { installChannels } from "./channels.ts";
import { installMessages } from "./messages.ts";
import { installWorkspaceSearch } from "./workspace-search.ts";
import { installServices } from "./services.ts";
import { installInteractions } from "./interactions.ts";
import { installMessageStats } from "./stats.ts";
export const serverPlugin: ServerPlugin = {
  manifest,
  migrate: migrateMessaging,
  migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
  install(context) {
    installChannels(context);
    installMessages(context);
    installInteractions(context);
    installWorkspaceSearch(context);
    installServices(context);
    installMessageStats(context);
  },
};
