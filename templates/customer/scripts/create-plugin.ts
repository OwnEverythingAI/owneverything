import { runCreatePluginCli } from "@owneverything/host/cli";

// pnpm create-plugin <name> [--dir <directory>]
// Writes src/plugins/<name>/ with a plugin skeleton, a contract test and a README.
await runCreatePluginCli({
  pluginsFile: "src/composition/server.ts",
  rolePermissionsFile: "src/composition/server.ts",
});
