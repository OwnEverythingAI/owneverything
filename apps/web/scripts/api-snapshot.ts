import { runApiSnapshotCli } from "@owneverything/host/cli";
import { snapshotOptions } from "../src/api-surface/reference.ts";
import { serverHost } from "../src/server/workspace.ts";

// pnpm api:snapshot [write | check]. No database needed.
await runApiSnapshotCli(serverHost, snapshotOptions);
