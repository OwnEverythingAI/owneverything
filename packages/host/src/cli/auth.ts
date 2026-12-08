import { createAuth, readAuthConfig } from "@owneverything/core/auth";
import {
  bindOidcIdentity,
  listUsers,
  resetLocalPassword,
  setMembership,
  WorkspaceRole,
} from "@owneverything/core/auth/admin";
import { createPlatform } from "../server/platform.ts";
import type { ServerHost } from "../server/host.ts";

const usage =
  "Usage: pnpm auth migrate | users | create-user <email> <name> | grant <user-id> <owner|editor|viewer> | revoke <user-id> | reset-password <user-id> | bind-oidc <user-id> <verified-provider-subject> (passwords via stdin)";
async function password() {
  if (process.stdin.isTTY)
    throw new Error(
      "Provide the password through stdin, not command arguments",
    );
  let value = "";
  for await (const chunk of process.stdin) {
    value += chunk.toString();
    if (value.length > 1024) throw new Error("Password input too long");
  }
  return value.replace(/\r?\n$/, "");
}
async function main(host: ServerHost, args: readonly string[]) {
  const config = readAuthConfig(process.env);
  if (!config || !process.env["DATABASE_URL"])
    throw new Error("Configure auth and DATABASE_URL first");
  const platform = createPlatform(process.env["DATABASE_URL"], host.plugins);
  const [command, first, second] = args;
  try {
    if (command === "migrate") {
      await platform.migrate();
      console.log("Migrations applied");
    } else if (command === "users")
      console.log(JSON.stringify(await listUsers(platform.db), null, 2));
    else if (command === "create-user" && first && second) {
      if (config.mode === "oidc")
        throw new Error("Local accounts are disabled by company policy");
      const auth = createAuth(platform.db, config, { provisioning: true });
      const result = await auth.api.signUpEmail({
        body: { email: first, name: second, password: await password() },
      });
      // No membership is granted implicitly. Any provisioning session is revoked.
      await setMembership(
        platform.db,
        config.organizationId,
        result.user.id,
        null,
      );
      console.log(
        JSON.stringify({
          userId: result.user.id,
          next: "Grant a workspace role using this user ID",
        }),
      );
    } else if (command === "grant" && first && second) {
      await setMembership(
        platform.db,
        config.organizationId,
        first,
        WorkspaceRole.parse(second),
      );
      console.log("Membership updated; existing sessions revoked");
    } else if (command === "revoke" && first) {
      await setMembership(platform.db, config.organizationId, first, null);
      console.log("Access and sessions revoked");
    } else if (command === "bind-oidc" && first && second) {
      await bindOidcIdentity(platform.db, config, first, second);
      console.log("OIDC identity bound; existing sessions revoked");
    } else if (command === "reset-password" && first) {
      if (config.mode === "oidc")
        throw new Error(
          "Reset passwords through your company identity provider",
        );
      await resetLocalPassword(platform.db, first, await password());
      console.log("Password updated; sessions revoked");
    } else throw new Error(usage);
  } finally {
    await platform.close();
  }
}
/** Operator CLI for accounts and workspace roles: `pnpm auth <command>`. */
export async function runAuthCli(
  host: ServerHost,
  args: readonly string[] = process.argv.slice(2),
) {
  try {
    await main(host, args);
  } catch (error) {
    console.error(
      error instanceof Error
        ? error.message
        : "Authentication administration failed",
    );
    process.exitCode = 1;
  }
}
