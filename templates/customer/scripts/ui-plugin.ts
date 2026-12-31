import { runUiPluginCli } from "@owneverything/host/cli";

// pnpm ui-plugin <init|validate|dev|push> [dir] [options]
await runUiPluginCli(process.argv.slice(2));
