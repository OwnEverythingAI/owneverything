import { runActionsCli } from "@owneverything/host/cli";
import { serverHost } from "../src/composition/server.ts";

// pnpm actions migrate | describe | execute <action> (JSON via stdin)
await runActionsCli(serverHost);
