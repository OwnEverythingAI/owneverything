import { installedEvents } from "../src/composition/plugins.server.ts";
import { runApiSnapshotCli } from "@owneverything/host/cli";
import { events as crmEvents } from "@owneverything/mod-crm";
import { events as automationsEvents } from "@owneverything/mod-automations";
import { serverHost } from "../src/composition/server.ts";

// pnpm api:snapshot [write | check]. Records the plugin API your composition
// exposes; `check` after a platform upgrade lists what changed. No database.
await runApiSnapshotCli(serverHost, {
  file: new URL("../plugin-api.json", import.meta.url),
  // Add the `events` export of every module you install.
  events: [...crmEvents, ...installedEvents, ...automationsEvents],
});
