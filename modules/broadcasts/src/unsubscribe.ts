import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  ActionError,
  UnsubscribeTokenClaims,
  isAppEnabled,
  normalizeSuppressionTarget,
  parseUnsubscribeSecrets,
  signUnsubscribeToken,
  verifyUnsubscribeToken,
  type ActionRuntime,
  type Db,
  type DbExecutor,
  type VerifyUnsubscribeTokenResult,
} from "@owneverything/core";
import { BROADCASTS_UNSUBSCRIBE_SERVICE } from "./index.ts";
import { readBroadcastsSettings } from "./store.ts";

export const MAX_UNSUBSCRIBE_BODY_BYTES = 16 * 1024;

const TOKEN_PART_PATTERN = /^[A-Za-z0-9_-]+$/;
const WORKSPACE_TOKEN_VERSION = "v1";

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildSecurityHeaders(): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; script-src 'none'",
    "X-Frame-Options": "DENY",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
  };
}

function htmlResponse(
  status: number,
  title: string,
  bodyHtml: string,
): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 2rem auto; max-width: 34rem; padding: 0 1rem; color: #111827; background: #f9fafb; }
  main { background: #ffffff; border: 1px solid #e5e7eb; border-radius: 0.75rem; padding: 1.5rem; }
  h1 { margin-top: 0; font-size: 1.25rem; }
  button { background: #111827; color: #ffffff; border: 0; border-radius: 0.375rem; padding: 0.625rem 1rem; font: inherit; font-weight: 600; cursor: pointer; }
  .muted { color: #4b5563; font-size: 0.875rem; }
</style>
</head>
<body>
<main>${bodyHtml}</main>
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      ...buildSecurityHeaders(),
    },
  });
}

function jsonResponse(status: number, body: object): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function wantsJson(request: Request): boolean {
  const ct = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (ct.includes("application/json")) return true;
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  return accept.includes("application/json") && !accept.includes("text/html");
}

function computeWorkspaceSignature(
  secret: string,
  payloadB64Url: string,
): Buffer {
  return createHmac("sha256", Buffer.from(secret, "utf8"))
    .update(`owneverything:broadcasts:unsubscribe:v1.${payloadB64Url}`)
    .digest();
}

export function normalizePublicUrl(
  publicUrl: string | undefined,
): string | null {
  const raw = publicUrl?.trim();
  if (!raw) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username || parsed.password) {
    return null;
  }
  return parsed.toString();
}

export function buildUnsubscribeUrl(
  publicUrl: string | undefined,
  token: string,
): string | null {
  const normalizedBase = normalizePublicUrl(publicUrl);
  if (!normalizedBase) return null;
  const url = new URL("/api/broadcasts/unsubscribe", normalizedBase);
  url.searchParams.set("token", token);
  return url.toString();
}

export function buildPublicUnsubscribeUrl(
  publicUrl: string | undefined,
  token: string,
): string | null {
  const normalizedBase = normalizePublicUrl(publicUrl);
  if (!normalizedBase) return null;
  const url = new URL(`/p/u/${encodeURIComponent(token)}`, normalizedBase);
  return url.toString();
}

export interface SignCampaignUnsubscribeTokenInput {
  organizationId: string;
  email: string;
  campaignId?: string;
  issuedAtSeconds?: number;
}

export async function signCampaignUnsubscribeToken(
  db: DbExecutor,
  input: SignCampaignUnsubscribeTokenInput,
  secretEnv: string | undefined = process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"],
): Promise<string> {
  const settings = await readBroadcastsSettings(db, input.organizationId);
  if (settings.unsubscribeSigningSecret) {
    if (parseUnsubscribeSecrets(settings.unsubscribeSigningSecret)) {
      return signUnsubscribeToken(
        {
          organizationId: input.organizationId,
          subject: input.email,
          kind: "address",
          scope: "broadcast",
          ...(input.campaignId ? { campaignId: input.campaignId } : {}),
          ...(input.issuedAtSeconds !== undefined
            ? { issuedAtSeconds: input.issuedAtSeconds }
            : {}),
        },
        settings.unsubscribeSigningSecret,
      );
    }
    const normalized = normalizeSuppressionTarget(input.email, "address");
    if (!normalized) {
      throw new ActionError("INVALID_INPUT", "Invalid unsubscribe email");
    }
    const claims = UnsubscribeTokenClaims.parse({
      v: 1,
      org: input.organizationId,
      sub: normalized,
      kind: "address",
      scope: "broadcast",
      ...(input.campaignId ? { cid: input.campaignId } : {}),
      iat: input.issuedAtSeconds ?? Math.floor(Date.now() / 1000),
    });
    const payloadB64Url = Buffer.from(JSON.stringify(claims), "utf8").toString(
      "base64url",
    );
    const sigB64Url = computeWorkspaceSignature(
      settings.unsubscribeSigningSecret,
      payloadB64Url,
    ).toString("base64url");
    return `${WORKSPACE_TOKEN_VERSION}.${payloadB64Url}.${sigB64Url}`;
  }

  try {
    return signUnsubscribeToken(
      {
        organizationId: input.organizationId,
        subject: input.email,
        kind: "address",
        scope: "broadcast",
        ...(input.campaignId ? { campaignId: input.campaignId } : {}),
        ...(input.issuedAtSeconds !== undefined
          ? { issuedAtSeconds: input.issuedAtSeconds }
          : {}),
      },
      secretEnv,
    );
  } catch {
    throw new ActionError(
      "INVALID_INPUT",
      "Unsubscribe signing secret is not configured",
    );
  }
}

function validateVerifiedClaims(
  verified: VerifyUnsubscribeTokenResult,
): VerifyUnsubscribeTokenResult {
  if (!verified.ok) return verified;
  if (verified.claims.kind !== "address") {
    return { ok: false, reason: "Invalid unsubscribe token kind" };
  }
  if (
    verified.claims.scope !== "broadcast" &&
    verified.claims.scope !== "marketing_all"
  ) {
    return { ok: false, reason: "Invalid unsubscribe token scope" };
  }
  return verified;
}

function verifyWithRawWorkspaceSecret(
  workspaceSecret: string,
  organizationId: string,
  token: string,
): VerifyUnsubscribeTokenResult {
  const parts = token.trim().split(".");
  if (parts.length !== 3) {
    return { ok: false, reason: "Malformed unsubscribe token" };
  }
  const [version, payloadB64Url, sigB64Url] = parts;
  if (
    version !== WORKSPACE_TOKEN_VERSION ||
    !payloadB64Url ||
    !sigB64Url ||
    !TOKEN_PART_PATTERN.test(payloadB64Url) ||
    !TOKEN_PART_PATTERN.test(sigB64Url)
  ) {
    return { ok: false, reason: "Malformed unsubscribe token" };
  }

  const actualSig = Buffer.from(sigB64Url, "base64url");
  if (actualSig.toString("base64url") !== sigB64Url) {
    return { ok: false, reason: "Malformed unsubscribe token" };
  }
  const expectedSig = computeWorkspaceSignature(workspaceSecret, payloadB64Url);
  if (
    actualSig.length !== expectedSig.length ||
    !timingSafeEqual(actualSig, expectedSig)
  ) {
    return { ok: false, reason: "Invalid unsubscribe token signature" };
  }

  const payloadBytes = Buffer.from(payloadB64Url, "base64url");
  if (payloadBytes.toString("base64url") !== payloadB64Url) {
    return { ok: false, reason: "Malformed unsubscribe token" };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(payloadBytes.toString("utf8"));
  } catch {
    return { ok: false, reason: "Invalid unsubscribe token payload" };
  }

  const parsed = UnsubscribeTokenClaims.safeParse(rawJson);
  if (!parsed.success) {
    return { ok: false, reason: "Invalid unsubscribe token claims" };
  }
  if (parsed.data.org !== organizationId) {
    return { ok: false, reason: "Unsubscribe token tenant mismatch" };
  }
  return validateVerifiedClaims({
    ok: true,
    version: WORKSPACE_TOKEN_VERSION,
    claims: parsed.data,
  });
}

export async function verifyCampaignUnsubscribeToken(
  db: DbExecutor,
  organizationId: string,
  token: string,
  secretEnv: string | undefined = process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"],
): Promise<VerifyUnsubscribeTokenResult> {
  let workspaceSecret: string | null = null;
  let workspaceSecretError = false;
  try {
    const settings = await readBroadcastsSettings(db, organizationId);
    workspaceSecret = settings.unsubscribeSigningSecret;
  } catch {
    workspaceSecretError = true;
  }

  let lastFailure: VerifyUnsubscribeTokenResult | null = null;
  if (workspaceSecret) {
    if (parseUnsubscribeSecrets(workspaceSecret)) {
      const ringVerified = validateVerifiedClaims(
        verifyUnsubscribeToken(token, {
          expectedOrganizationId: organizationId,
          secretEnv: workspaceSecret,
        }),
      );
      if (ringVerified.ok) return ringVerified;
      lastFailure = ringVerified;
    } else {
      const rawVerified = verifyWithRawWorkspaceSecret(
        workspaceSecret,
        organizationId,
        token,
      );
      if (rawVerified.ok) return rawVerified;
      lastFailure = rawVerified;
    }
  }

  // Rotation-safe fallback to environment ring when workspace secret is absent,
  // unreadable, or rotated after previously emailed links were issued.
  const effectiveEnvSecret =
    secretEnv ?? process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];
  if (parseUnsubscribeSecrets(effectiveEnvSecret)) {
    const envVerified = validateVerifiedClaims(
      verifyUnsubscribeToken(token, {
        expectedOrganizationId: organizationId,
        secretEnv: effectiveEnvSecret,
      }),
    );
    if (envVerified.ok) return envVerified;
    return lastFailure ?? envVerified;
  }

  if (workspaceSecretError) {
    return { ok: false, reason: "Unsubscribe signing secret is unavailable" };
  }
  return lastFailure ?? { ok: false, reason: "Unsubscribe secret is not configured" };
}

async function readBoundedBody(
  request: Request,
): Promise<
  { ok: true; raw: Buffer } | { ok: false; status: 400 | 413; error: string }
> {
  const declaredRaw = request.headers.get("content-length");
  if (declaredRaw !== null) {
    const declared = Number(declaredRaw);
    if (!Number.isFinite(declared) || declared < 0) {
      return { ok: false, status: 400, error: "Invalid content-length" };
    }
    if (declared > MAX_UNSUBSCRIBE_BODY_BYTES) {
      return { ok: false, status: 413, error: "Request body too large" };
    }
  }
  const reader = request.body?.getReader();
  if (!reader) return { ok: true, raw: Buffer.alloc(0) };

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      total += part.value.length;
      if (total > MAX_UNSUBSCRIBE_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { ok: false, status: 413, error: "Request body too large" };
      }
      chunks.push(part.value);
    }
  } catch {
    return { ok: false, status: 400, error: "Unable to read request body" };
  } finally {
    reader.releaseLock();
  }
  return { ok: true, raw: Buffer.concat(chunks) };
}

function extractPostToken(
  request: Request,
  rawBody: Buffer,
  url: URL,
): string | null {
  const ct = (request.headers.get("content-type") ?? "").toLowerCase();
  if (rawBody.length > 0) {
    if (ct.includes("application/json")) {
      try {
        const parsed = z
          .object({ token: z.string().min(1).max(4000) })
          .safeParse(JSON.parse(rawBody.toString("utf8")));
        if (parsed.success) return parsed.data.token.trim();
      } catch {
        return null;
      }
    } else if (ct.includes("application/x-www-form-urlencoded")) {
      const params = new URLSearchParams(rawBody.toString("utf8"));
      const formToken = params.get("token")?.trim();
      if (formToken) return formToken;
    }
  }
  const queryToken = url.searchParams.get("token")?.trim();
  return queryToken || null;
}

const UnsubscribePublicResult = z.object({
  ok: z.literal(true),
  email: z.string(),
  alreadySuppressed: z.boolean(),
});

export interface BroadcastUnsubscribeHandlerConfig {
  organizationId: string;
  secretEnv?: string;
}

export function createBroadcastUnsubscribeHandler(
  platform: {
    runtime: Pick<ActionRuntime, "execute">;
    db: Db;
  },
  config: BroadcastUnsubscribeHandlerConfig,
) {
  return async (request: Request): Promise<Response> => {
    const method = request.method.toUpperCase();
    const url = new URL(request.url);

    if (method === "GET") {
      const enabled = await isAppEnabled(
        platform.db,
        config.organizationId,
        "broadcasts",
      );
      if (!enabled) {
        return htmlResponse(
          404,
          "Unsubscribe unavailable",
          "<h1>Unsubscribe unavailable</h1><p class=\"muted\">Broadcasts are not enabled for this workspace.</p>",
        );
      }
      const token = url.searchParams.get("token")?.trim();
      if (!token) {
        return htmlResponse(
          400,
          "Invalid unsubscribe link",
          "<h1>Invalid unsubscribe link</h1><p class=\"muted\">This unsubscribe link is missing or malformed.</p>",
        );
      }
      const verified = await verifyCampaignUnsubscribeToken(
        platform.db,
        config.organizationId,
        token,
        config.secretEnv,
      );
      if (!verified.ok) {
        return htmlResponse(
          400,
          "Invalid unsubscribe link",
          "<h1>Invalid unsubscribe link</h1><p class=\"muted\">This unsubscribe link could not be verified.</p>",
        );
      }
      return htmlResponse(
        200,
        "Confirm unsubscribe",
        `<h1>Confirm unsubscribe</h1>
<p>Click below to unsubscribe <strong>${escapeHtml(verified.claims.sub)}</strong> from future broadcast emails.</p>
<form method="POST">
  <input type="hidden" name="token" value="${escapeHtml(token)}" />
  <button type="submit">Unsubscribe</button>
</form>`,
      );
    }

    if (method === "POST") {
      const bounded = await readBoundedBody(request);
      if (!bounded.ok) {
        return wantsJson(request)
          ? jsonResponse(bounded.status, { error: bounded.error })
          : htmlResponse(
              bounded.status,
              "Request error",
              `<h1>Request rejected</h1><p class="muted">${escapeHtml(bounded.error)}</p>`,
            );
      }

      const enabled = await isAppEnabled(
        platform.db,
        config.organizationId,
        "broadcasts",
      );
      if (!enabled) {
        return wantsJson(request)
          ? jsonResponse(404, { error: "Broadcasts app is not enabled" })
          : htmlResponse(
              404,
              "Unsubscribe unavailable",
              "<h1>Unsubscribe unavailable</h1><p class=\"muted\">Broadcasts are not enabled for this workspace.</p>",
            );
      }

      const token = extractPostToken(request, bounded.raw, url);
      if (!token) {
        return wantsJson(request)
          ? jsonResponse(400, { error: "Invalid or missing unsubscribe token" })
          : htmlResponse(
              400,
              "Invalid unsubscribe request",
              "<h1>Invalid unsubscribe request</h1><p class=\"muted\">Missing or malformed unsubscribe token.</p>",
            );
      }

      const verified = await verifyCampaignUnsubscribeToken(
        platform.db,
        config.organizationId,
        token,
        config.secretEnv,
      );
      if (!verified.ok) {
        return wantsJson(request)
          ? jsonResponse(400, { error: "Invalid unsubscribe token" })
          : htmlResponse(
              400,
              "Invalid unsubscribe request",
              "<h1>Invalid unsubscribe request</h1><p class=\"muted\">This unsubscribe link could not be verified.</p>",
            );
      }

      try {
        const idempotencyKey = `unsub:${createHash("sha256").update(JSON.stringify([config.organizationId, verified.claims.cid ?? "global", verified.claims.sub])).digest("hex")}`;
        const result = UnsubscribePublicResult.parse(
          await platform.runtime.execute(
            "broadcasts.suppression.unsubscribePublic",
            { token },
            {
              organizationId: config.organizationId,
              actor: { kind: "service", id: BROADCASTS_UNSUBSCRIBE_SERVICE },
              permissions: ["broadcasts:mail"],
            },
            idempotencyKey,
          ),
        );
        return wantsJson(request)
          ? jsonResponse(200, {
              ok: true,
              suppressed: true,
              email: result.email,
              alreadySuppressed: result.alreadySuppressed,
            })
          : htmlResponse(
              200,
              "Unsubscribed",
              `<h1>Unsubscribed</h1><p><strong>${escapeHtml(result.email)}</strong> has been unsubscribed from future broadcast emails.</p>`,
            );
      } catch (error) {
        if (error instanceof ActionError) {
          const status = error.code === "NOT_FOUND" ? 404 : 400;
          return wantsJson(request)
            ? jsonResponse(status, { error: "Unsubscribe failed" })
            : htmlResponse(
                status,
                "Unsubscribe failed",
                "<h1>Unable to unsubscribe</h1><p class=\"muted\">Please check the link and try again.</p>",
              );
        }
        return wantsJson(request)
          ? jsonResponse(503, { error: "Temporary failure; please retry" })
          : htmlResponse(
              503,
              "Temporary error",
              "<h1>Temporary error</h1><p class=\"muted\">Please retry in a moment.</p>",
            );
      }
    }

    return new Response("Method Not Allowed", {
      status: 405,
      headers: {
        Allow: "GET, POST",
        ...buildSecurityHeaders(),
      },
    });
  };
}
