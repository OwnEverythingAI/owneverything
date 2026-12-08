import { betterAuth } from "better-auth/minimal";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { and, eq } from "drizzle-orm";
import { filterPermissionsByEnabledApps } from "@owneverything/contracts";
import type { Db } from "../db/index.ts";
import { listEnabledAppIds } from "../workspace/apps.ts";
import { authSchema, memberships } from "./schema.ts";
import { AuthConfig } from "./config.ts";
import type { Principal } from "../actions/registry.ts";
import { createHash } from "node:crypto";

export { AuthConfig, readAuthConfig } from "./config.ts";
export { memberships, user, session, account } from "./schema.ts";

export function createAuth(
  db: Db,
  input: AuthConfig,
  options: { provisioning?: boolean } = {},
) {
  const config = AuthConfig.parse(input);
  const policyVersion = createHash("sha256")
    .update(
      JSON.stringify([
        config.mode,
        config.organizationId,
        config.oidc?.discoveryUrl,
        config.oidc?.clientId,
      ]),
    )
    .digest("hex");
  const auth = betterAuth({
    appName: "OwnEverything",
    baseURL: config.baseURL,
    secret: config.secret,
    database: drizzleAdapter(db, {
      provider: "pg",
      schema: authSchema,
      transaction: true,
    }),
    trustedOrigins: [config.baseURL],
    emailAndPassword: {
      enabled: config.mode !== "oidc",
      disableSignUp: !options.provisioning,
      minPasswordLength: 12,
      revokeSessionsOnPasswordReset: true,
    },
    account: {
      accountLinking: { enabled: false },
      encryptOAuthTokens: true,
      storeStateStrategy: "database",
    },
    session: {
      expiresIn: 60 * 60 * 24,
      updateAge: 60 * 60,
      cookieCache: { enabled: false },
      additionalFields: {
        policyVersion: {
          type: "string",
          required: true,
          input: false,
          defaultValue: policyVersion,
        },
      },
    },
    rateLimit: { enabled: true, storage: "database", window: 60, max: 100 },
    // The reverse proxy must strip and set this header; never trust arbitrary forwarded headers.
    advanced: {
      ipAddress: { ipAddressHeaders: ["x-real-ip"] },
      useSecureCookies: config.baseURL.startsWith("https:"),
    },
    plugins:
      config.mode !== "local" && config.oidc
        ? [
            genericOAuth({
              config: [
                {
                  providerId: "company",
                  ...config.oidc,
                  scopes: ["openid", "profile", "email"],
                  pkce: true,
                  requireIdTokenVerification: true,
                  // Namespace subjects by the configured authority; changing IdPs must not
                  // let a reused subject claim an existing company's account.
                  accountSubject: ({ profile, tokens }) =>
                    tokens.idToken &&
                    typeof profile.sub === "string" &&
                    profile.sub.length > 0
                      ? JSON.stringify([config.oidc!.discoveryUrl, profile.sub])
                      : "",
                },
              ],
            }),
          ]
        : [],
  });
  return Object.assign(auth, { policyVersion });
}
export type WorkspaceAuth = ReturnType<typeof createAuth>;
export type Role = "owner" | "editor" | "viewer";
export class AccessError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Explicit role map is composed by the host, including any customer plugin permissions. */
export type RolePermissions = Readonly<Record<Role, readonly string[]>>;
export async function requirePrincipal(
  db: Db,
  auth: WorkspaceAuth,
  organizationId: string,
  headers: Headers,
  roles: RolePermissions,
): Promise<Principal> {
  const current = await auth.api.getSession({ headers });
  if (!current) throw new AccessError(401, "Sign in to continue");
  if (current.session.policyVersion !== auth.policyVersion)
    throw new AccessError(401, "Sign in again: company sign-in policy changed");
  const [membership] = await db
    .select()
    .from(memberships)
    .where(
      and(
        eq(memberships.organizationId, organizationId),
        eq(memberships.userId, current.user.id),
      ),
    );
  if (!membership || !Object.hasOwn(roles, membership.role))
    throw new AccessError(403, "Ask your administrator for workspace access");
  const enabledApps = await listEnabledAppIds(db, organizationId);
  return {
    organizationId,
    actor: { kind: "user", id: current.user.id },
    permissions: filterPermissionsByEnabledApps(
      roles[membership.role],
      enabledApps,
    ),
  };
}
