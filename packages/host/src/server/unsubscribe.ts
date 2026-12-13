import { randomUUID } from "node:crypto";
import {
  ActionError,
  EMAIL_MANAGE,
  parseUnsubscribeSecrets,
  verifyUnsubscribeToken,
} from "@owneverything/core";
import { PayloadTooLargeError, readBoundedBytes } from "./hooks.ts";
import type { Workspace } from "./workspace.ts";

export const MAX_UNSUBSCRIBE_BODY_BYTES = 16 * 1024;
export const PUBLIC_UNSUBSCRIBE_SERVICE = "public.unsubscribe";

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
  method = "GET",
): Response {
  const headers = {
    "Content-Type": "text/html; charset=utf-8",
    ...buildSecurityHeaders(),
  };
  if (method === "HEAD") {
    return new Response(null, { status, headers });
  }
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
  return new Response(html, { status, headers });
}

function jsonResponse(status: number, body: object): Response {
  return Response.json(body, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
    },
  });
}

function wantsJson(request: Request): boolean {
  const accept = request.headers.get("accept")?.toLowerCase() ?? "";
  return accept.includes("application/json") && !accept.includes("text/html");
}

export function resolveUnsubscribeSecret(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const raw = env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"]?.trim();
  return raw || undefined;
}

export interface PublicUnsubscribeOptions {
  readonly secretEnv?: string | undefined;
}

/**
 * Canonical RFC 8058 public one-click and confirmation unsubscribe handler
 * (`/p/u/:token`).
 *
 * - `GET` / `HEAD`: strictly non-mutating, zero PII in HTML, security headers.
 * - `POST`: bounded 16 KiB body, idempotently writes `marketing_all` via
 *   `workspace.suppression.add` using a restricted `service` principal (works
 *   even when `modules/broadcasts` is disabled), without `sourceEventId` and
 *   with a per-request `ActionRuntime` idempotency key so re-unsubscribing after
 *   admin revocation always succeeds.
 */
export async function handlePublicUnsubscribe(
  request: Request,
  workspace: Workspace,
  tokenParam?: string,
  options: PublicUnsubscribeOptions = {},
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD" && method !== "POST") {
    return new Response("Method Not Allowed", {
      status: 405,
      headers: {
        Allow: "GET, HEAD, POST",
        ...buildSecurityHeaders(),
      },
    });
  }

  if (!workspace) {
    return wantsJson(request)
      ? jsonResponse(503, { error: "Workspace is not configured" })
      : htmlResponse(
          503,
          "Unsubscribe unavailable",
          '<h1>Unsubscribe unavailable</h1><p class="muted">Workspace is not configured.</p>',
          method,
        );
  }

  const secretEnv = options.secretEnv ?? resolveUnsubscribeSecret();
  if (!parseUnsubscribeSecrets(secretEnv)) {
    return wantsJson(request)
      ? jsonResponse(503, { error: "Unsubscribe secret is not configured" })
      : htmlResponse(
          503,
          "Unsubscribe unavailable",
          '<h1>Unsubscribe unavailable</h1><p class="muted">Unsubscribe handling is not configured.</p>',
          method,
        );
  }

  let token: string | undefined;
  if (tokenParam !== undefined) {
    token = tokenParam.trim();
  } else {
    try {
      token = new URL(request.url).searchParams.get("token")?.trim();
    } catch {
      token = undefined;
    }
  }
  if (!token || token.length > 4000) {
    return wantsJson(request)
      ? jsonResponse(400, { error: "Invalid or missing unsubscribe token" })
      : htmlResponse(
          400,
          "Invalid unsubscribe link",
          '<h1>Invalid unsubscribe link</h1><p class="muted">This unsubscribe link is missing or malformed.</p>',
          method,
        );
  }

  if (method === "GET" || method === "HEAD") {
    const contentLengthRaw = request.headers.get("content-length");
    if (contentLengthRaw !== null) {
      const len = Number(contentLengthRaw.trim());
      if (!Number.isFinite(len) || len !== 0) {
        return htmlResponse(
          400,
          "Invalid request",
          '<h1>Invalid request</h1><p class="muted">GET and HEAD requests must not include a request body.</p>',
          method,
        );
      }
    }
    if (request.body) {
      try {
        const bodyBytes = await readBoundedBytes(request, 1);
        if (bodyBytes.length > 0) {
          return htmlResponse(
            400,
            "Invalid request",
            '<h1>Invalid request</h1><p class="muted">GET and HEAD requests must not include a request body.</p>',
            method,
          );
        }
      } catch (error) {
        if (error instanceof PayloadTooLargeError) {
          return htmlResponse(
            400,
            "Invalid request",
            '<h1>Invalid request</h1><p class="muted">GET and HEAD requests must not include a request body.</p>',
            method,
          );
        }
        return htmlResponse(
          400,
          "Invalid request",
          '<h1>Invalid request</h1><p class="muted">Unable to inspect request.</p>',
          method,
        );
      }
    }
  }

  const verified = verifyUnsubscribeToken(token, {
    expectedOrganizationId: workspace.config.organizationId,
    secretEnv,
  });
  if (!verified.ok) {
    return wantsJson(request)
      ? jsonResponse(400, { error: "Invalid unsubscribe token" })
      : htmlResponse(
          400,
          "Invalid unsubscribe link",
          '<h1>Invalid unsubscribe link</h1><p class="muted">This unsubscribe link could not be verified.</p>',
          method,
        );
  }

  if (method === "GET" || method === "HEAD") {
    const encodedToken = encodeURIComponent(token);
    return htmlResponse(
      200,
      "Confirm unsubscribe",
      `<h1>Confirm unsubscribe</h1>
<p>Click below to unsubscribe from future marketing emails from this workspace.</p>
<form method="POST" action="/p/u/${escapeHtml(encodedToken)}">
  <input type="hidden" name="List-Unsubscribe" value="One-Click" />
  <button type="submit">Confirm Unsubscribe</button>
</form>`,
      method,
    );
  }

  // POST: bounded body read (<= 16 KiB)
  let rawBody: Buffer;
  try {
    rawBody = await readBoundedBytes(request, MAX_UNSUBSCRIBE_BODY_BYTES);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return wantsJson(request)
        ? jsonResponse(413, { error: "Payload too large" })
        : htmlResponse(
            413,
            "Request too large",
            '<h1>Request rejected</h1><p class="muted">Request body too large.</p>',
          );
    }
    return wantsJson(request)
      ? jsonResponse(400, { error: "Unable to read request body" })
      : htmlResponse(
          400,
          "Invalid request",
          '<h1>Invalid request</h1><p class="muted">Unable to read request body.</p>',
        );
  }

  const ct = (request.headers.get("content-type") ?? "").toLowerCase();
  if (rawBody.length > 0) {
    if (ct.includes("application/json")) {
      try {
        const parsed = JSON.parse(rawBody.toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          return wantsJson(request)
            ? jsonResponse(400, { error: "Invalid JSON payload" })
            : htmlResponse(
                400,
                "Invalid request",
                '<h1>Invalid request</h1><p class="muted">Invalid request payload.</p>',
              );
        }
      } catch {
        return wantsJson(request)
          ? jsonResponse(400, { error: "Invalid JSON payload" })
          : htmlResponse(
              400,
              "Invalid request",
              '<h1>Invalid request</h1><p class="muted">Invalid JSON payload.</p>',
            );
      }
    } else if (ct.includes("application/x-www-form-urlencoded")) {
      const params = new URLSearchParams(rawBody.toString("utf8"));
      const oneClick = params.get("List-Unsubscribe");
      if (oneClick !== null && oneClick !== "One-Click") {
        return wantsJson(request)
          ? jsonResponse(400, { error: "Invalid List-Unsubscribe parameter" })
          : htmlResponse(
              400,
              "Invalid request",
              '<h1>Invalid request</h1><p class="muted">Invalid unsubscribe form submission.</p>',
            );
      }
    }
  }

  const consentSource = (
    verified.claims.cid
      ? `campaign:${verified.claims.cid}`
      : "rfc8058:one_click"
  ).slice(0, 200);

  try {
    await workspace.platform.runtime.execute(
      "workspace.suppression.add",
      {
        matchKind: verified.claims.kind,
        target: verified.claims.sub,
        scope: "marketing_all",
        reason: "unsubscribe",
        consentSource,
      },
      {
        organizationId: workspace.config.organizationId,
        actor: { kind: "service", id: PUBLIC_UNSUBSCRIBE_SERVICE },
        permissions: [EMAIL_MANAGE],
        allowedActions: ["workspace.suppression.add"],
      },
      `unsub:${randomUUID()}`,
    );

    return wantsJson(request)
      ? jsonResponse(200, { ok: true, unsubscribed: true })
      : htmlResponse(
          200,
          "Unsubscribed",
          "<h1>Unsubscribed</h1><p>You have been unsubscribed from future marketing emails from this workspace.</p>",
        );
  } catch (error) {
    if (error instanceof ActionError) {
      const status = error.code === "NOT_FOUND" ? 404 : 400;
      return wantsJson(request)
        ? jsonResponse(status, { error: "Unsubscribe failed" })
        : htmlResponse(
            status,
            "Unsubscribe failed",
            '<h1>Unable to unsubscribe</h1><p class="muted">Please check the link and try again.</p>',
          );
    }
    return wantsJson(request)
      ? jsonResponse(503, { error: "Temporary failure; please retry" })
      : htmlResponse(
          503,
          "Temporary error",
          '<h1>Temporary error</h1><p class="muted">Please retry in a moment.</p>',
        );
  }
}
