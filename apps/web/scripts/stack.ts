import { runStackCli } from "@owneverything/host/cli";
import { serverHost } from "../src/server/workspace.ts";
await runStackCli(serverHost);
