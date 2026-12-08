import { runWorkerCli } from "@owneverything/host/cli";
import { serverHost } from "../src/composition/server.ts";

// pnpm worker [run | once | status | retry <event-id>]
await runWorkerCli(serverHost);
