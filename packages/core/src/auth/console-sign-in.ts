import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import {
  APIError,
  createAuthEndpoint,
  sensitiveSessionMiddleware,
} from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { and, eq, like, lt, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/index.ts";
import type { AuthConfig } from "./config.ts";
import {
  account,
  memberships,
  user,
  verification,
  workspaceSetup,
} from "./schema.ts";
import { workspaceSetupAvailable } from "./setup.ts";
import {
  OAUTH_RETURN_COOKIE_NAME,
  verifyOAuthReturnCookie,
} from "./desktop-handoff.ts";

/**
 * Hosting-console sign-in (ADR 0088). A hosting console that already holds this
 * installation's auth secret may hand its signed-in owner to the workspace with
 * a short-lived, single-use token instead of a second password. Nothing here is
 * active unless the operator sets `OWNEVERYTHING_CLOUD_CONSOLE_URL` and
 * `OWNEVERYTHING_CLOUD_CONSOLE_SSO=1`.
 */
export const CONSOLE_SIGN_IN_CONTEXT = "owneverything:console-sign-in:v1";
/** A token valid for longer than this is refused, whoever signed it. */
export const CONSOLE_SIGN_IN_MAX_TTL_SECONDS = 300;
/** `auth_account.provider_id` of the link between a member and a console user. */
export const CONSOLE_ACCOUNT_PROVIDER = "console";

const CLOCK_SKEW_SECONDS = 60;
const USED_TOKEN_PREFIX = "console-sign-in:";

const claimsSchema = z.strictObject({
  v: z.literal(1),
  /** The workspace origin the token was minted for. */
  aud: z.string().min(1).max(300),
  /** The console's stable ID for the person signing in. */
  sub: z.string().min(1).max(200),
  email: z.email().max(254).transform((value) => value.toLowerCase()),
  name: z.string().trim().min(1).max(100),
  /** Unique per token; a token is accepted once. */
  jti: z.string().min(16).max(100),
  /** Unix seconds. */
  iat: z.number().int(),
  /** Unix seconds. */
  exp: z.number().int(),
});
export type ConsoleSignInClaims = z.infer<typeof claimsSchema>;

type SigningConfig = Pick<AuthConfig, "secret" | "organizationId">;

function signingKey(config: SigningConfig): Buffer {
  return createHmac("sha256", config.secret)
    .update(JSON.stringify([CONSOLE_SIGN_IN_CONTEXT, config.organizationId]))
    .digest();
}

function sign(config: SigningConfig, payload: string): Buffer {
  return createHmac("sha256", signingKey(config)).update(payload).digest();
}

/**
 * The format a console signs: `base64url(JSON claims) "." base64url(HMAC-SHA-256)`.
 * The key is derived from the auth secret and organization ID, so a token for
 * one installation is never valid on another.
 */
export function signConsoleSignInToken(
  config: SigningConfig,
  claims: Omit<ConsoleSignInClaims, "v">,
): string {
  const payload = Buffer.from(
    JSON.stringify({ v: 1, ...claims }),
    "utf8",
  ).toString("base64url");
  return `${payload}.${sign(config, payload).toString("base64url")}`;
}

export function verifyConsoleSignInToken(
  config: Pick<AuthConfig, "secret" | "organizationId" | "baseURL">,
  token: string,
  nowMs: number = Date.now(),
): ConsoleSignInClaims | null {
  if (token.length > 4096) return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = sign(config, payload);
  const provided = Buffer.from(signature, "base64url");
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected))
    return null;
  let claims: ConsoleSignInClaims;
  try {
    claims = claimsSchema.parse(
      JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
    );
  } catch {
    return null;
  }
  const now = Math.floor(nowMs / 1000);
  if (claims.aud !== config.baseURL) return null;
  if (claims.exp <= now) return null;
  if (claims.iat > now + CLOCK_SKEW_SECONDS) return null;
  // The lifetime is the token's own, from issue to expiry: an old token with a
  // far-off expiry is refused even in its last valid minute.
  if (claims.exp <= claims.iat) return null;
  if (claims.exp - claims.iat > CONSOLE_SIGN_IN_MAX_TTL_SECONDS) return null;
  return claims;
}

export type ConsoleSignInFailure =
  | "link_expired"
  | "no_matching_account"
  | "account_conflict";

/**
 * `auth_account.account_id` for a console user. Namespaced by the console's
 * origin, as company OIDC subjects are by their authority: pointing an
 * installation at a different console must not let a reused subject there
 * inherit a member linked under the old one.
 */
export function consoleAccountId(consoleUrl: string, subject: string): string {
  return JSON.stringify([consoleUrl, subject]);
}

export class ConsoleSignInError extends Error {
  readonly code: ConsoleSignInFailure;
  constructor(code: ConsoleSignInFailure, message: string) {
    super(message);
    this.code = code;
  }
}

/**
 * Spends the token and resolves the member it signs in. On an unclaimed
 * workspace it creates the first owner, with no password, in the same
 * transaction and under the same lock as browser setup and team administration.
 */
export async function redeemConsoleSignIn(
  db: Db,
  config: AuthConfig,
  claims: ConsoleSignInClaims,
): Promise<{ userId: string; created: boolean }> {
  if (!config.console?.signIn)
    throw new Error("Console sign-in is not enabled for this installation");
  const accountId = consoleAccountId(config.console.url, claims.sub);
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`team:${config.organizationId}`}, 0))`,
    );
    const now = new Date();
    await tx
      .delete(verification)
      .where(
        and(
          like(verification.identifier, `${USED_TOKEN_PREFIX}%`),
          lt(verification.expiresAt, now),
        ),
      );
    const usedKey = `${USED_TOKEN_PREFIX}${claims.jti}`;
    const [used] = await tx
      .select({ id: verification.id })
      .from(verification)
      .where(eq(verification.identifier, usedKey))
      .limit(1);
    if (used)
      throw new ConsoleSignInError(
        "link_expired",
        "This sign-in link was already used.",
      );
    await tx.insert(verification).values({
      id: randomUUID(),
      identifier: usedKey,
      value: "used",
      // Kept until the token could no longer verify, then swept above.
      expiresAt: new Date((claims.exp + CLOCK_SKEW_SECONDS) * 1000),
      createdAt: now,
      updatedAt: now,
    });

    const memberOf = async (userId: string) => {
      const [member] = await tx
        .select({ userId: memberships.userId })
        .from(memberships)
        .where(
          and(
            eq(memberships.organizationId, config.organizationId),
            eq(memberships.userId, userId),
          ),
        )
        .limit(1);
      return Boolean(member);
    };
    const link = (userId: string) =>
      tx.insert(account).values({
        id: randomUUID(),
        userId,
        providerId: CONSOLE_ACCOUNT_PROVIDER,
        accountId,
        createdAt: now,
        updatedAt: now,
      });

    const [linked] = await tx
      .select({ userId: account.userId })
      .from(account)
      .where(
        and(
          eq(account.providerId, CONSOLE_ACCOUNT_PROVIDER),
          eq(account.accountId, accountId),
        ),
      )
      .limit(1);
    if (linked) {
      if (!(await memberOf(linked.userId)))
        throw new ConsoleSignInError(
          "no_matching_account",
          "This account no longer has access to the workspace.",
        );
      return { userId: linked.userId, created: false };
    }

    const [existing] = await tx
      .select({ id: user.id })
      .from(user)
      .where(sql`lower(${user.email}) = ${claims.email}`)
      .limit(1);

    if (await workspaceSetupAvailable(tx, config)) {
      if (existing)
        throw new ConsoleSignInError(
          "account_conflict",
          "That account already exists. Ask the operator to grant it access.",
        );
      const id = randomUUID();
      await tx.insert(user).values({
        id,
        name: claims.name,
        email: claims.email,
        // The console vouches for the address; it verified it before signing.
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      });
      await link(id);
      await tx
        .insert(memberships)
        .values({ organizationId: config.organizationId, userId: id, role: "owner" });
      await tx
        .insert(workspaceSetup)
        .values({ organizationId: config.organizationId });
      return { userId: id, created: true };
    }

    // An owner who set a password before console sign-in existed: the same
    // verified address is the same person, at whatever role they hold today.
    if (existing && (await memberOf(existing.id))) {
      await link(existing.id);
      return { userId: existing.id, created: false };
    }
    throw new ConsoleSignInError(
      "no_matching_account",
      "No workspace member matches this account. Sign in with your workspace email and password.",
    );
  });
}

const FAILURE_STATUS = {
  link_expired: "UNAUTHORIZED",
  no_matching_account: "FORBIDDEN",
  account_conflict: "CONFLICT",
} as const;

/**
 * Better Auth plugin, registered only when console sign-in is enabled. Both
 * endpoints are served under the existing `/api/auth/*` route.
 */
export function consoleSignIn(options: {
  db: Db;
  config: AuthConfig;
  /** Sessions issued under another sign-in policy may not add a credential. */
  policyVersion: string;
}) {
  const { db, config, policyVersion } = options;
  return {
    id: "console-sign-in",
    endpoints: {
      /** `POST /console/sign-in`: exchanges a console token for a session. */
      consoleSignIn: createAuthEndpoint(
        "/console/sign-in",
        {
          method: "POST",
          body: z.object({ token: z.string().min(1).max(4096) }),
        },
        async (ctx) => {
          // The token is posted by a page on this workspace's own address.
          // Better Auth checks the origin only for requests that carry
          // cookies, and a first sign-in carries none, so check it here.
          if (ctx.request?.headers.get("origin") !== config.baseURL)
            throw new APIError("FORBIDDEN", {
              code: "untrusted_origin",
              message: "Untrusted request origin",
            });
          const claims = verifyConsoleSignInToken(config, ctx.body.token);
          if (!claims)
            throw new APIError("UNAUTHORIZED", {
              code: "link_expired",
              message: "This sign-in link has expired. Open your workspace again from the console.",
            });
          let redeemed: { userId: string; created: boolean };
          try {
            redeemed = await redeemConsoleSignIn(db, config, claims);
          } catch (error) {
            if (error instanceof ConsoleSignInError)
              throw new APIError(FAILURE_STATUS[error.code], {
                code: error.code,
                message: error.message,
              });
            throw error;
          }
          const member = await ctx.context.internalAdapter.findUserById(
            redeemed.userId,
          );
          if (!member)
            throw new APIError("INTERNAL_SERVER_ERROR", {
              message: "Unable to sign in",
            });
          const session = await ctx.context.internalAdapter.createSession(
            member.id,
          );
          await setSessionCookie(ctx, { session, user: member });
          let redirectTarget = "/";
          const cookieHeader = ctx.request?.headers.get("cookie") ?? "";
          const rawOAuthReturn = cookieHeader
            .split(";")
            .map((part) => part.trim())
            .find((part) => part.startsWith(`${OAUTH_RETURN_COOKIE_NAME}=`))
            ?.slice(`${OAUTH_RETURN_COOKIE_NAME}=`.length);
          const verifiedOAuthReturn = verifyOAuthReturnCookie(
            config,
            rawOAuthReturn ? decodeURIComponent(rawOAuthReturn) : null,
          );
          if (verifiedOAuthReturn) {
            redirectTarget = verifiedOAuthReturn;
            ctx.setCookie(OAUTH_RETURN_COOKIE_NAME, "", {
              httpOnly: true,
              sameSite: "lax",
              path: "/api/auth/console/sign-in",
              maxAge: 0,
              secure: config.baseURL.startsWith("https://"),
            });
          }
          return ctx.json({ redirect: redirectTarget, created: redeemed.created });
        },
      ),
      /**
       * `POST /console/set-password`: lets a member who has only ever signed in
       * through the console add a local password, so the workspace stays usable
       * without the console (for example after moving to self-hosting).
       */
      consoleSetPassword: createAuthEndpoint(
        "/console/set-password",
        {
          method: "POST",
          body: z.object({ newPassword: z.string() }),
          use: [sensitiveSessionMiddleware],
        },
        async (ctx) => {
          const { newPassword } = ctx.body;
          const { minPasswordLength, maxPasswordLength } =
            ctx.context.password.config;
          if (
            newPassword.length < minPasswordLength ||
            newPassword.length > maxPasswordLength
          )
            throw new APIError("BAD_REQUEST", {
              code: "invalid_password",
              message: `Use ${minPasswordLength} to ${maxPasswordLength} characters.`,
            });
          const userId = ctx.context.session.user.id;
          // A permanent credential is only for a current member, on a session
          // issued under today's sign-in policy: the same bar as every action.
          const [member] = await db
            .select({ userId: memberships.userId })
            .from(memberships)
            .where(
              and(
                eq(memberships.organizationId, config.organizationId),
                eq(memberships.userId, userId),
              ),
            )
            .limit(1);
          const sessionPolicy = (
            ctx.context.session.session as { policyVersion?: string }
          ).policyVersion;
          if (!member || sessionPolicy !== policyVersion)
            throw new APIError("UNAUTHORIZED", {
              code: "sign_in_again",
              message: "Sign in again to set a password.",
            });
          const accounts = await ctx.context.internalAdapter.findAccounts(userId);
          const credential = accounts.find(
            (entry) => entry.providerId === "credential",
          );
          if (credential?.password)
            throw new APIError("BAD_REQUEST", {
              code: "password_already_set",
              message: "This account already has a password.",
            });
          const password = await ctx.context.password.hash(newPassword);
          if (credential)
            await ctx.context.internalAdapter.updateAccount(credential.id, {
              password,
            });
          else
            try {
              await ctx.context.internalAdapter.linkAccount({
                userId,
                providerId: "credential",
                accountId: userId,
                password,
              });
            } catch (error) {
              // Two requests at once: the unique credential index let one win.
              if (await memberLacksPassword(db, userId)) throw error;
              throw new APIError("BAD_REQUEST", {
                code: "password_already_set",
                message: "This account already has a password.",
              });
            }
          return ctx.json({ status: true });
        },
      ),
    },
    rateLimit: [
      {
        pathMatcher: (path: string) => path.startsWith("/console/"),
        window: 60,
        max: 10,
      },
    ],
  } satisfies BetterAuthPlugin;
}

/** Whether this member could add a local password: they have none yet. */
export async function memberLacksPassword(db: Db, userId: string) {
  const [credential] = await db
    .select({ password: account.password })
    .from(account)
    .where(and(eq(account.userId, userId), eq(account.providerId, "credential")))
    .limit(1);
  return !credential?.password;
}
