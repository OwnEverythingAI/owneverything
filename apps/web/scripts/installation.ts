import { runInstallationCli } from "@owneverything/host/cli";
import { serverHost } from "../src/server/workspace.ts";
import { installationOptions } from "../src/server/installation.ts";
await runInstallationCli(serverHost, installationOptions);
