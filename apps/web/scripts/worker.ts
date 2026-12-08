import { runWorkerCli } from "@owneverything/host/cli";
import { serverHost } from "../src/server/workspace.ts";

await runWorkerCli(serverHost);
