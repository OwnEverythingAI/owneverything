import { runAuthCli } from "@owneverything/host/cli";
import { serverHost } from "../src/composition/server.ts";

// pnpm auth migrate | users | create-user | grant | revoke | reset-password | bind-oidc
await runAuthCli(serverHost);
