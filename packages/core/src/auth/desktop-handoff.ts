import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { and, eq, gt, isNull, like, lt, or, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../db/index.ts";
import { listEnabledAppIds } from "../workspace/apps.ts";
import { authenticatePersonalToken } from "../workspace/personal-tokens.ts";
import { personalMcpTokens } from "../workspace/personal-token-schema.ts";
import type { AuthConfig } from "./config.ts";
import { memberships, verification } from "./schema.ts";

/**
 * Desktop WebView session handoff (ADR 0093).
 *
 * Allows OwnEverything Desktop — which already holds a live member-scoped
 * Personal AI token (`oe_user_...`) obtained via system-browser OAuth 2.1 + PKCE
 * — to exchange that token for a single-use, 60-second HMAC-signed handoff token
 * that establishes a real Better Auth browser session cookie inside Desktop's
 * zero-capability inline workspace WebView.
 *
 * Security invariants:
 * - Only active, unrevoked, unexpired `oe_user_` Personal AI tokens belonging to
 *   a live workspace member can mint a handoff token (never `oe_agent_` or `oe_run_`).
 * - Handoff tokens expire in <= 60 seconds, are bound to `(organizationId, baseURL)`,
 *   and are spent atomically once via the `verification` table under an advisory lock.
 * - Exchange re-verifies BOTH live workspace membership AND that the backing
 *   Personal AI token is still active (unrevoked and unexpired).
 * - The handoff token is carried strictly in the URL fragment (`#token=...`),
 *   cleared before POSTing to `/api/auth/desktop/exchange`, and never logged.
 */
export const DESKTOP_HANDOFF_CONTEXT = "owneverything:desktop-handoff:v1";
export const DESKTOP_HANDOFF_TTL_SECONDS = 60;
export const DESKTOP_HANDOFF_MAX_TTL_SECONDS = 60;

const CLOCK_SKEW_SECONDS = 15;
const USED_TOKEN_PREFIX = "desktop-handoff:";

const claimsSchema = z.strictObject({
  v: z.literal(1),
  /** The workspace origin this handoff token was minted for. */
  aud: z.string().min(1).max(300),
  /** Acting workspace member's user ID. */
  sub: z.string().min(1).max(200),
  /** Backing Personal AI token ID (re-checked as active on exchange). */
  tid: z.string().min(1).max(200),
  /** Unique per token; spent once atomically. */
  jti: z.string().min(16).max(100),
  /** Unix seconds. */
  iat: z.number().int(),
  /** Unix seconds. */
  exp: z.number().int(),
});
export type DesktopHandoffClaims = z.infer<typeof claimsSchema>;

type SigningConfig = Pick<AuthConfig, "secret" | "organizationId">;

function signingKey(config: SigningConfig): Buffer {
  return createHmac("sha256", config.secret)
    .update(JSON.stringify([DESKTOP_HANDOFF_CONTEXT, config.organizationId]))
    .digest();
}

function sign(config: SigningConfig, payload: string): Buffer {
  return createHmac("sha256", signingKey(config)).update(payload).digest();
}

export function signDesktopHandoffToken(
  config: SigningConfig,
  claims: Omit<DesktopHandoffClaims, "v">,
): string {
  const payload = Buffer.from(
    JSON.stringify({ v: 1, ...claims }),
    "utf8",
  ).toString("base64url");
  return `${payload}.${sign(config, payload).toString("base64url")}`;
}

export function verifyDesktopHandoffToken(
  config: Pick<AuthConfig, "secret" | "organizationId" | "baseURL">,
  token: string,
  nowMs: number = Date.now(),
): DesktopHandoffClaims | null {
  if (token.length > 4096) return null;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return null;
  const expected = sign(config, payload);
  const provided = Buffer.from(signature, "base64url");
  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  ) {
    return null;
  }
  let claims: DesktopHandoffClaims;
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
  if (claims.exp <= claims.iat) return null;
  if (claims.exp - claims.iat > DESKTOP_HANDOFF_MAX_TTL_SECONDS) return null;
  return claims;
}

/**
 * Validates an optional post-exchange redirect path strictly as a same-origin
 * relative path (never protocol-relative, external URL, backslash, or auth loop).
 */
export function sanitizeDesktopRedirectPath(
  raw: string | null | undefined,
): string {
  if (!raw || typeof raw !== "string") return "/";
  const trimmed = raw.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//")) return "/";
  if (
    trimmed.includes("\\") ||
    trimmed.includes("://") ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    return "/";
  }
  if (
    trimmed === "/api/auth" ||
    trimmed.startsWith("/api/auth/") ||
    trimmed === "/login" ||
    trimmed.startsWith("/login?")
  ) {
    return "/";
  }
  return trimmed;
}

export type DesktopHandoffFailure =
  | "token_expired"
  | "token_revoked"
  | "not_a_member";

export class DesktopHandoffError extends Error {
  readonly code: DesktopHandoffFailure;
  constructor(code: DesktopHandoffFailure, message: string) {
    super(message);
    this.code = code;
  }
}

function extractBearerPersonalToken(headers: Headers | undefined): string | null {
  const raw = headers?.get("authorization");
  if (!raw || !raw.trim()) return null;
  const match = /^Bearer\s+([^\s]+)$/i.exec(raw.trim());
  if (!match) return null;
  const token = match[1]!;
  return token.startsWith("oe_user_") ? token : null;
}

function jtiHash(jti: string): string {
  return createHash("sha256").update(jti, "utf8").digest("hex");
}

export async function redeemDesktopHandoff(
  db: Db,
  config: AuthConfig,
  claims: DesktopHandoffClaims,
): Promise<{ userId: string }> {
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`desktop-handoff:${config.organizationId}`}, 0))`,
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
    const usedKey = `${USED_TOKEN_PREFIX}${jtiHash(claims.jti)}`;
    const [used] = await tx
      .select({ id: verification.id })
      .from(verification)
      .where(eq(verification.identifier, usedKey))
      .limit(1);
    if (used) {
      throw new DesktopHandoffError(
        "token_expired",
        "This desktop sign-in handoff token was already used.",
      );
    }
    await tx.insert(verification).values({
      id: randomUUID(),
      identifier: usedKey,
      value: "used",
      expiresAt: new Date((claims.exp + CLOCK_SKEW_SECONDS) * 1000),
      createdAt: now,
      updatedAt: now,
    });

    const [member] = await tx
      .select({ userId: memberships.userId })
      .from(memberships)
      .where(
        and(
          eq(memberships.organizationId, config.organizationId),
          eq(memberships.userId, claims.sub),
        ),
      )
      .limit(1);
    if (!member) {
      throw new DesktopHandoffError(
        "not_a_member",
        "This account no longer has workspace access.",
      );
    }

    const [activeToken] = await tx
      .select({ id: personalMcpTokens.id })
      .from(personalMcpTokens)
      .where(
        and(
          eq(personalMcpTokens.organizationId, config.organizationId),
          eq(personalMcpTokens.id, claims.tid),
          eq(personalMcpTokens.userId, claims.sub),
          isNull(personalMcpTokens.revokedAt),
          or(
            isNull(personalMcpTokens.expiresAt),
            gt(personalMcpTokens.expiresAt, now),
          ),
        ),
      )
      .limit(1);
    if (!activeToken) {
      throw new DesktopHandoffError(
        "token_revoked",
        "The Personal AI token backing this handoff is no longer active.",
      );
    }

    return { userId: claims.sub };
  });
}

function buildDesktopHandoffHtml(nonce: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="referrer" content="no-referrer" />
  <title>Signing in to OwnEverything…</title>
  <style nonce="${nonce}">
    body {
      margin: 0;
      min-height: 100vh;
      display: grid;
      place-items: center;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      background: #fafafa;
      color: #3f3f46;
      font-size: 14px;
    }
    @media (prefers-color-scheme: dark) {
      body { background: #141416; color: #d4d4d8; }
    }
  </style>
</head>
<body>
  <div id="status">Signing in to workspace…</div>
  <script nonce="${nonce}">
    (function () {
      var hash = window.location.hash ? window.location.hash.slice(1) : "";
      try {
        window.history.replaceState(null, "", window.location.pathname);
      } catch (_) {}
      var params = new URLSearchParams(hash);
      var token = params.get("token") || "";
      var next = params.get("next") || "/";
      if (!token) {
        window.location.replace("/login");
        return;
      }
      fetch("/api/auth/desktop/exchange", {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: token, next: next })
      })
        .then(function (res) {
          if (!res.ok) throw new Error("exchange_failed");
          return res.json();
        })
        .then(function (data) {
          var dest = (data && typeof data.redirect === "string" && data.redirect.startsWith("/") && !data.redirect.startsWith("//"))
            ? data.redirect
            : "/";
          window.location.replace(dest);
        })
        .catch(function () {
          window.location.replace("/login");
        });
    })();
  </script>
</body>
</html>`;
}

const FAILURE_STATUS = {
  token_expired: "UNAUTHORIZED",
  token_revoked: "UNAUTHORIZED",
  not_a_member: "FORBIDDEN",
} as const;

/**
 * Better Auth plugin serving `/api/auth/desktop/apps` (GET),
 * `/api/auth/desktop/handoff` (POST + GET), and `/api/auth/desktop/exchange` (POST).
 */
export function desktopHandoff(options: { db: Db; config: AuthConfig }) {
  const { db, config } = options;
  return {
    id: "desktop-handoff",
    endpoints: {
      /**
       * `GET /desktop/apps`: called by Desktop sidecar with
       * `Authorization: Bearer oe_user_...` to read the workspace's enabled app
       * list for any live member role (`owner`, `editor`, or `viewer`) without
       * minting a session handoff token.
       */
      desktopEnabledApps: createAuthEndpoint(
        "/desktop/apps",
        {
          method: "GET",
        },
        async (ctx) => {
          const originHeader = ctx.request?.headers.get("origin");
          if (originHeader && originHeader !== config.baseURL) {
            throw new APIError("FORBIDDEN", {
              code: "untrusted_origin",
              message: "Untrusted request origin",
            });
          }
          const bearer = extractBearerPersonalToken(ctx.request?.headers);
          if (!bearer) {
            throw new APIError("UNAUTHORIZED", {
              code: "personal_token_required",
              message: "A valid Personal AI token is required",
            });
          }
          const personal = await authenticatePersonalToken(
            db,
            config.organizationId,
            bearer,
          );
          if (!personal) {
            throw new APIError("UNAUTHORIZED", {
              code: "invalid_personal_token",
              message: "Personal AI token is invalid, expired, or revoked",
            });
          }
          const enabledApps = await listEnabledAppIds(
            db,
            config.organizationId,
          );
          ctx.setHeader("cache-control", "no-store");
          return ctx.json({
            enabledApps,
          });
        },
      ),
      /**
       * `POST /desktop/handoff`: called server-to-server by Desktop sidecar with
       * `Authorization: Bearer oe_user_...` to mint a 60s single-use WebView
       * session handoff token plus the workspace's enabled app list.
       */
      desktopHandoffMint: createAuthEndpoint(
        "/desktop/handoff",
        {
          method: "POST",
        },
        async (ctx) => {
          const originHeader = ctx.request?.headers.get("origin");
          if (originHeader && originHeader !== config.baseURL) {
            throw new APIError("FORBIDDEN", {
              code: "untrusted_origin",
              message: "Untrusted request origin",
            });
          }
          const bearer = extractBearerPersonalToken(ctx.request?.headers);
          if (!bearer) {
            throw new APIError("UNAUTHORIZED", {
              code: "personal_token_required",
              message: "A valid Personal AI token is required",
            });
          }
          const personal = await authenticatePersonalToken(
            db,
            config.organizationId,
            bearer,
          );
          if (!personal) {
            throw new APIError("UNAUTHORIZED", {
              code: "invalid_personal_token",
              message: "Personal AI token is invalid, expired, or revoked",
            });
          }
          const iat = Math.floor(Date.now() / 1000);
          const exp = iat + DESKTOP_HANDOFF_TTL_SECONDS;
          const token = signDesktopHandoffToken(config, {
            aud: config.baseURL,
            sub: personal.userId,
            tid: personal.tokenId,
            jti: randomUUID(),
            iat,
            exp,
          });
          const enabledApps = await listEnabledAppIds(
            db,
            config.organizationId,
          );
          ctx.setHeader("cache-control", "no-store");
          return ctx.json({
            token,
            exchangeUrl: `${config.baseURL}/api/auth/desktop/handoff`,
            expiresInSeconds: DESKTOP_HANDOFF_TTL_SECONDS,
            enabledApps,
          });
        },
      ),
      /**
       * `GET /desktop/handoff`: serves a minimal same-origin HTML trampoline
       * that reads `#token=...&next=...` from the URL fragment, clears the hash,
       * and exchanges it for a Better Auth session cookie via POST.
       */
      desktopHandoffPage: createAuthEndpoint(
        "/desktop/handoff",
        {
          method: "GET",
        },
        async () => {
          const nonce = randomBytes(16).toString("base64");
          const html = buildDesktopHandoffHtml(nonce);
          return new Response(html, {
            status: 200,
            headers: {
              "content-type": "text/html; charset=utf-8",
              "cache-control": "no-store",
              "referrer-policy": "no-referrer",
              "x-frame-options": "DENY",
              "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
            },
          });
        },
      ),
      /**
       * `POST /desktop/exchange`: consumes a 60s single-use handoff token from
       * the workspace's own origin and sets a real Better Auth session cookie.
       */
      desktopHandoffExchange: createAuthEndpoint(
        "/desktop/exchange",
        {
          method: "POST",
          body: z.object({
            token: z.string().min(1).max(4096),
            next: z.string().max(500).optional(),
          }),
        },
        async (ctx) => {
          if (ctx.request?.headers.get("origin") !== config.baseURL) {
            throw new APIError("FORBIDDEN", {
              code: "untrusted_origin",
              message: "Untrusted request origin",
            });
          }
          const claims = verifyDesktopHandoffToken(config, ctx.body.token);
          if (!claims) {
            throw new APIError("UNAUTHORIZED", {
              code: "token_expired",
              message: "This desktop sign-in handoff token is invalid or expired.",
            });
          }
          let redeemed: { userId: string };
          try {
            redeemed = await redeemDesktopHandoff(db, config, claims);
          } catch (error) {
            if (error instanceof DesktopHandoffError) {
              throw new APIError(FAILURE_STATUS[error.code], {
                code: error.code,
                message: error.message,
              });
            }
            throw error;
          }
          const member = await ctx.context.internalAdapter.findUserById(
            redeemed.userId,
          );
          if (!member) {
            throw new APIError("INTERNAL_SERVER_ERROR", {
              message: "Unable to sign in",
            });
          }
          const session = await ctx.context.internalAdapter.createSession(
            member.id,
          );
          await setSessionCookie(ctx, { session, user: member });
          ctx.setHeader("cache-control", "no-store");
          return ctx.json({
            redirect: sanitizeDesktopRedirectPath(ctx.body.next),
          });
        },
      ),
    },
    rateLimit: [
      {
        pathMatcher: (path: string) => path.startsWith("/desktop/"),
        window: 60,
        max: 20,
      },
    ],
  } satisfies BetterAuthPlugin;
}
