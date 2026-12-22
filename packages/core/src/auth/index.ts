import { betterAuth } from "better-auth/minimal";
import { genericOAuth } from "better-auth/plugins/generic-oauth";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { and, eq } from "drizzle-orm";
import { filterPermissionsByEnabledApps } from "@owneverything/contracts";
import type { Db } from "../db/index.ts";
import { listEnabledAppIds } from "../workspace/apps.ts";
import { authSchema, memberships } from "./schema.ts";
import { AuthConfig, resolveSessionConfig } from "./config.ts";
import type { Principal } from "../actions/registry.ts";
import { createHash } from "node:crypto";
import { authenticatePersonalToken } from "../workspace/personal-tokens.ts";
import { consoleSignIn } from "./console-sign-in.ts";
import { desktopHandoff } from "./desktop-handoff.ts";

export {
  AuthConfig,
  DEFAULT_SESSION_TTL_SECONDS,
  DEFAULT_SESSION_UPDATE_AGE_SECONDS,
  MAX_SESSION_TTL_SECONDS,
  MIN_SESSION_TTL_SECONDS,
  readAuthConfig,
  resolveSessionConfig,
} from "./config.ts";
export { memberships, user, session, account } from "./schema.ts";
export {
  DESKTOP_HANDOFF_TTL_SECONDS,
  OAUTH_RETURN_COOKIE_NAME,
  computeDesktopHandoffChallenge,
  signDesktopHandoffToken,
  signOAuthReturnCookie,
  verifyOAuthReturnCookie,
} from "./desktop-handoff.ts";

export function createAuth(
  db: Db,
  input: AuthConfig,
  options: { provisioning?: boolean } = {},
) {
  const config = AuthConfig.parse(input);
  const sessionConfig = resolveSessionConfig(config);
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
      expiresIn: sessionConfig.expiresIn,
      updateAge: sessionConfig.updateAge,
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
    plugins: [
      ...(config.mode !== "local" && config.oidc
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
        : []),
      // Off unless the operator names a hosting console and enables its sign-in.
      ...(config.console?.signIn
        ? [consoleSignIn({ db, config, policyVersion })]
        : []),
      // Desktop WebView session handoff (ADR 0093): strictly gated on live oe_user_ tokens.
      desktopHandoff({ db, config }),
    ],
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

function extractBearerToken(headers: Headers): string | null {
  const raw = headers.get("authorization");
  if (!raw || !raw.trim()) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(raw.trim());
  return match ? match[1]! : "";
}

async function resolveSessionPrincipal(
  db: Db,
  auth: WorkspaceAuth,
  organizationId: string,
  headers: Headers,
  roles: RolePermissions,
): Promise<Principal | null> {
  const current = await auth.api.getSession({ headers });
  if (!current) return null;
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

export async function requirePrincipal(
  db: Db,
  auth: WorkspaceAuth,
  organizationId: string,
  headers: Headers,
  roles: RolePermissions,
): Promise<Principal> {
  const sessionPrincipal = await resolveSessionPrincipal(
    db,
    auth,
    organizationId,
    headers,
    roles,
  );
  if (!sessionPrincipal) throw new AccessError(401, "Sign in to continue");
  return sessionPrincipal;
}

export async function requirePrincipalOrPersonalToken(
  db: Db,
  auth: WorkspaceAuth,
  organizationId: string,
  headers: Headers,
  roles: RolePermissions,
): Promise<Principal> {
  const sessionPrincipal = await resolveSessionPrincipal(
    db,
    auth,
    organizationId,
    headers,
    roles,
  );
  if (sessionPrincipal) return sessionPrincipal;

  const bearer = extractBearerToken(headers);
  if (bearer === null) throw new AccessError(401, "Sign in to continue");
  if (!bearer.startsWith("oe_user_")) {
    throw new AccessError(401, "A valid personal access token is required");
  }
  const personal = await authenticatePersonalToken(db, organizationId, bearer);
  if (!personal || !Object.hasOwn(roles, personal.role)) {
    throw new AccessError(401, "A valid personal access token is required");
  }
  const enabledApps = await listEnabledAppIds(db, organizationId);
  return {
    organizationId,
    actor: {
      kind: "user",
      id: personal.userId,
      personalAi: {
        tokenId: personal.tokenId,
        name: personal.name,
        authMethod: personal.authMethod,
      },
    },
    permissions: filterPermissionsByEnabledApps(
      roles[personal.role],
      enabledApps,
    ),
  };
}
