import { runBackupCli } from "@owneverything/host/cli";
import { serverHost } from "../src/composition/server.ts";
import { installationOptions } from "../src/composition/installation.ts";
await runBackupCli(serverHost, installationOptions);
