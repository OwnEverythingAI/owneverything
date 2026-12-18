import {
  createHash,
  createHmac,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import { z } from "zod";
import {
  consumeMcpOAuthCode,
  createMcpOAuthCode,
  getMcpOAuthClient,
  issuePersonalTokenForOAuth,
  registerMcpOAuthClient,
  safeOutboundFetch,
  type OutboundUrlOptions,
} from "@owneverything/core";
import {
  AccessError,
  DESKTOP_HANDOFF_TTL_SECONDS,
  OAUTH_RETURN_COOKIE_NAME,
  signDesktopHandoffToken,
  signOAuthReturnCookie,
} from "@owneverything/core/auth";
import type { McpWorkspace } from "./http.ts";
import { lookupOidcUser, signOidcIdToken } from "./oidc.ts";

const OAUTH_MAX_BODY_BYTES = 16 * 1024;
const CIMD_MAX_BYTES = 64 * 1024;
const AUTH_CODE_TTL_MS = 5 * 60_000;
const OIDC_CODE_CONTEXT_MAX_ENTRIES = 10_000;
const CSRF_COOKIE_NAME = "oe_mcp_oauth_csrf";
const PKCE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43,128}$/;
const PKCE_VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;
const DESKTOP_HANDOFF_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
const SUPPORTED_OAUTH_SCOPES = new Set([
  "mcp",
  "desktop_session",
  "openid",
  "profile",
  "email",
]);

function isLoopbackRedirectUri(rawUri: string): boolean {
  try {
    const parsed = new URL(rawUri);
    const host = parsed.hostname.toLowerCase();
    return (
      parsed.protocol === "http:" &&
      (host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1")
    );
  } catch {
    return false;
  }
}

const noStore = { "Cache-Control": "no-store" };

export interface McpOAuthStoreOverrides {
  getClient?: typeof getMcpOAuthClient;
  createCode?: typeof createMcpOAuthCode;
  consumeCode?: typeof consumeMcpOAuthCode;
  issueToken?: typeof issuePersonalTokenForOAuth;
  lookupUser?: typeof lookupOidcUser;
}

export interface McpOAuthOptions {
  /** Override outbound validation/fetcher for deterministic CIMD testing. */
  outbound?: OutboundUrlOptions & { fetcher?: typeof fetch };
  /** Override persistence/user lookup for deterministic unit testing. */
  store?: McpOAuthStoreOverrides;
}

interface OidcAuthCodeContext {
  scopes: string[];
  nonce?: string;
  authTime: number;
  expiresAtMs: number;
}

const oidcCodeContexts = new Map<string, OidcAuthCodeContext>();

function pruneExpiredOidcCodeContexts(nowMs: number): void {
  for (const [key, entry] of oidcCodeContexts) {
    if (entry.expiresAtMs <= nowMs) {
      oidcCodeContexts.delete(key);
    }
  }
}

function storeOidcCodeContext(
  codeHash: string,
  entry: OidcAuthCodeContext,
): void {
  const nowMs = Date.now();
  pruneExpiredOidcCodeContexts(nowMs);
  while (oidcCodeContexts.size >= OIDC_CODE_CONTEXT_MAX_ENTRIES) {
    const oldestKey = oidcCodeContexts.keys().next().value;
    if (oldestKey === undefined) break;
    oidcCodeContexts.delete(oldestKey);
  }
  oidcCodeContexts.set(codeHash, entry);
}

function consumeOidcCodeContext(codeHash: string): OidcAuthCodeContext | null {
  const entry = oidcCodeContexts.get(codeHash);
  oidcCodeContexts.delete(codeHash);
  if (!entry || entry.expiresAtMs <= Date.now()) {
    return null;
  }
  return entry;
}

const AUTH_CODE_PREFIX = "oeac1";
const AUTH_CODE_KEY_CONTEXT = "owneverything:mcp-oauth-code:v1";

function deriveAuthCodeKey(secret: string): Buffer {
  return createHmac("sha256", secret).update(AUTH_CODE_KEY_CONTEXT).digest();
}

function createSignedAuthCode(
  secret: string,
  organizationId: string,
  context: { scopes: string[]; nonce?: string; authTime: number },
): string {
  const randomPart = randomBytes(32).toString("base64url");
  const payloadObj: Record<string, unknown> = {
    scopes: context.scopes,
    authTime: context.authTime,
    ...(context.nonce ? { nonce: context.nonce } : {}),
  };
  const payloadB64 = Buffer.from(JSON.stringify(payloadObj), "utf8").toString(
    "base64url",
  );
  const sig = createHmac("sha256", deriveAuthCodeKey(secret))
    .update(`${organizationId}\0${randomPart}\0${payloadB64}`)
    .digest("base64url");
  return `${AUTH_CODE_PREFIX}.${randomPart}.${payloadB64}.${sig}`;
}

function verifySignedAuthCodeContext(
  secret: string,
  organizationId: string,
  code: string,
): { scopes: string[]; nonce?: string; authTime: number } | null {
  const parts = code.split(".");
  if (parts.length !== 4 || parts[0] !== AUTH_CODE_PREFIX) return null;
  const [, randomPart, payloadB64, providedSig] = parts;
  if (!randomPart || !payloadB64 || !providedSig) return null;
  const expectedSig = createHmac("sha256", deriveAuthCodeKey(secret))
    .update(`${organizationId}\0${randomPart}\0${payloadB64}`)
    .digest("base64url");
  if (!safeEqual(expectedSig, providedSig)) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    ) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object") return null;
    const rawScopes = parsed["scopes"];
    if (
      !Array.isArray(rawScopes) ||
      rawScopes.length === 0 ||
      !rawScopes.every(
        (s): s is string => typeof s === "string" && SUPPORTED_OAUTH_SCOPES.has(s),
      )
    ) {
      return null;
    }
    const authTime =
      typeof parsed["authTime"] === "number" && Number.isFinite(parsed["authTime"])
        ? Math.floor(parsed["authTime"])
        : Math.floor(Date.now() / 1000);
    const nonce =
      typeof parsed["nonce"] === "string" && parsed["nonce"].length > 0
        ? parsed["nonce"]
        : undefined;
    return {
      scopes: rawScopes,
      authTime,
      ...(nonce ? { nonce } : {}),
    };
  } catch {
    return null;
  }
}

function parseRequestedScopes(raw: string | undefined): string[] | null {
  if (raw === undefined || raw.trim() === "") {
    return ["mcp"];
  }
  const tokens = raw.trim().split(/\s+/);
  const seen = new Set<string>();
  const scopes: string[] = [];
  for (const token of tokens) {
    if (!SUPPORTED_OAUTH_SCOPES.has(token)) {
      return null;
    }
    if (!seen.has(token)) {
      seen.add(token);
      scopes.push(token);
    }
  }
  return scopes.length > 0 ? scopes : null;
}

interface ResolvedOAuthClient {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

function baseUrlOf(workspace: NonNullable<McpWorkspace>): string {
  return workspace.config.baseURL.replace(/\/+$/, "");
}

function oauthJsonError(
  status: number,
  error: string,
  errorDescription: string,
): Response {
  return Response.json(
    { error, error_description: errorDescription },
    { status, headers: noStore },
  );
}

function plainError(status: number, message: string): Response {
  return new Response(message, {
    status,
    headers: {
      "Content-Type": "text/plain; charset=utf-8",
      ...noStore,
    },
  });
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function pkceChallengeOf(verifier: string): string {
  return createHash("sha256").update(verifier).digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function parseCookie(headers: Headers, name: string): string | null {
  const cookieHeader = headers.get("cookie") ?? "";
  for (const part of cookieHeader.split(";")) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (key === name) {
      return trimmed.slice(eq + 1).trim();
    }
  }
  return null;
}

export function isAllowedRedirectUri(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash !== "" || url.username !== "" || url.password !== "") {
    return false;
  }
  if (url.protocol === "https:") return true;
  if (url.protocol === "http:") {
    return (
      url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]" ||
      url.hostname === "::1"
    );
  }
  return false;
}

function isLoopbackHttpUrl(url: URL): boolean {
  return (
    url.protocol === "http:" &&
    (url.hostname === "localhost" ||
      url.hostname === "127.0.0.1" ||
      url.hostname === "[::1]" ||
      url.hostname === "::1")
  );
}

/**
 * Whether `requested` is covered by a client's registered redirect URIs.
 *
 * Non-loopback URIs must match a registered URI exactly. Loopback `http` URIs
 * may differ from the registered URI in port only (RFC 8252 section 7.3):
 * native clients listen on an ephemeral port chosen at request time, so the
 * port cannot be known when the client is registered.
 */
export function isApprovedRedirectUri(
  registered: readonly string[],
  requested: string,
): boolean {
  if (registered.includes(requested)) return true;
  if (!isAllowedRedirectUri(requested)) return false;
  const requestedUrl = new URL(requested);
  if (!isLoopbackHttpUrl(requestedUrl)) return false;
  return registered.some((candidate) => {
    if (!isAllowedRedirectUri(candidate)) return false;
    const candidateUrl = new URL(candidate);
    return (
      isLoopbackHttpUrl(candidateUrl) &&
      candidateUrl.hostname === requestedUrl.hostname &&
      candidateUrl.pathname === requestedUrl.pathname &&
      candidateUrl.search === requestedUrl.search
    );
  });
}

function isAllowedResource(raw: string, baseURL: string): boolean {
  const trimmed = raw.replace(/\/+$/, "");
  return trimmed === baseURL || trimmed === `${baseURL}/api/mcp`;
}

async function readBoundedText(
  message: Request | Response,
  maxBytes: number,
): Promise<string> {
  const reader = message.body?.getReader();
  if (!reader) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("REQUEST_TOO_LARGE");
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    reader.releaseLock();
  }
}

const DynamicRegistrationBody = z.object({
  client_name: z.string().trim().min(1).max(120).optional(),
  redirect_uris: z.array(z.string().min(1).max(1000)).min(1).max(20),
  token_endpoint_auth_method: z.literal("none").optional(),
});

const CimdMetadataDocument = z.object({
  client_id: z.string().min(1).max(1000),
  client_name: z.string().trim().min(1).max(120).optional(),
  redirect_uris: z.array(z.string().min(1).max(1000)).min(1).max(20),
  token_endpoint_auth_method: z.literal("none").optional(),
});

async function resolveOAuthClient(
  workspace: NonNullable<McpWorkspace>,
  clientId: string,
  options: McpOAuthOptions,
): Promise<ResolvedOAuthClient | null> {
  const getClient = options.store?.getClient ?? getMcpOAuthClient;
  const registered = await getClient(
    workspace.platform.db,
    workspace.config.organizationId,
    clientId,
  );
  if (registered) {
    return registered;
  }
  if (!clientId.startsWith("https://")) {
    return null;
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(clientId);
  } catch {
    return null;
  }
  if (
    parsedUrl.protocol !== "https:" ||
    parsedUrl.username !== "" ||
    parsedUrl.password !== "" ||
    parsedUrl.hash !== ""
  ) {
    return null;
  }
  let response: Response;
  try {
    response = await safeOutboundFetch(
      parsedUrl.toString(),
      {
        method: "GET",
        headers: { accept: "application/json" },
        signal: AbortSignal.timeout(5000),
      },
      options.outbound,
    );
  } catch {
    return null;
  }
  if (!response.ok) return null;
  let text: string;
  try {
    text = await readBoundedText(response, CIMD_MAX_BYTES);
  } catch {
    return null;
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(text);
  } catch {
    return null;
  }
  const parsed = CimdMetadataDocument.safeParse(rawJson);
  if (!parsed.success) return null;
  if (parsed.data.client_id !== clientId) return null;
  if (!parsed.data.redirect_uris.every(isAllowedRedirectUri)) return null;
  return {
    clientId,
    clientName: parsed.data.client_name ?? parsedUrl.hostname,
    redirectUris: parsed.data.redirect_uris,
  };
}

const AuthorizeParams = z.object({
  response_type: z.literal("code"),
  client_id: z.string().min(1).max(1000),
  redirect_uri: z.string().min(1).max(1000),
  code_challenge: z.string().regex(PKCE_CHALLENGE_RE),
  code_challenge_method: z.literal("S256"),
  state: z.string().max(512).optional(),
  resource: z.string().max(512).optional(),
  scope: z.string().max(256).optional(),
  nonce: z.string().max(512).optional(),
});

function authorizeParamsFromRecord(
  record: Record<string, string | null | undefined>,
) {
  return AuthorizeParams.safeParse({
    response_type: record["response_type"],
    client_id: record["client_id"],
    redirect_uri: record["redirect_uri"],
    code_challenge: record["code_challenge"],
    code_challenge_method: record["code_challenge_method"],
    ...(record["state"] !== undefined && record["state"] !== null && record["state"] !== ""
      ? { state: record["state"] }
      : {}),
    ...(record["resource"] !== undefined && record["resource"] !== null && record["resource"] !== ""
      ? { resource: record["resource"] }
      : {}),
    ...(record["scope"] !== undefined && record["scope"] !== null && record["scope"] !== ""
      ? { scope: record["scope"] }
      : {}),
    ...(record["nonce"] !== undefined && record["nonce"] !== null && record["nonce"] !== ""
      ? { nonce: record["nonce"] }
      : {}),
  });
}

function redirectWithParams(
  redirectUri: string,
  params: Record<string, string | undefined>,
  headers: HeadersInit = {},
): Response {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return new Response(null, {
    status: 302,
    headers: {
      Location: url.toString(),
      ...noStore,
      ...headers,
    },
  });
}

function renderConsentHtml(input: {
  client: ResolvedOAuthClient;
  params: z.infer<typeof AuthorizeParams>;
  userId: string;
  csrf: string;
}): string {
  const { client, params, userId, csrf } = input;
  const hidden = (name: string, value: string | undefined) =>
    value === undefined
      ? ""
      : `<input type="hidden" name="${escapeHtml(name)}" value="${escapeHtml(value)}">`;
  const redirectOrigin = new URL(params.redirect_uri).origin;
  const requestedScopes = parseRequestedScopes(params.scope) ?? ["mcp"];
  const requestsDesktopSession = requestedScopes.includes("desktop_session");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${requestsDesktopSession ? "Authorize Desktop Sign-In" : "Authorize Personal AI Connection"} · OwnEverything</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 2rem 1rem; background: #f6f7f9; color: #111827; }
    main { max-width: 34rem; margin: 0 auto; background: #ffffff; border: 1px solid #e5e7eb; border-radius: 12px; padding: 1.75rem; box-shadow: 0 1px 2px rgba(0,0,0,0.04); }
    h1 { font-size: 1.25rem; margin: 0 0 0.75rem; }
    p, li { line-height: 1.5; font-size: 0.95rem; color: #374151; }
    ul { padding-left: 1.25rem; }
    .meta { background: #f9fafb; border: 1px solid #e5e7eb; border-radius: 8px; padding: 0.75rem 1rem; margin: 1rem 0; font-size: 0.875rem; }
    .actions { display: flex; gap: 0.75rem; margin-top: 1.25rem; }
    button { cursor: pointer; font-size: 0.95rem; font-weight: 600; padding: 0.625rem 1rem; border-radius: 8px; border: 1px solid #d1d5db; background: #ffffff; color: #111827; }
    button.primary { background: #111827; border-color: #111827; color: #ffffff; }
    code { font-size: 0.85em; }
  </style>
</head>
<body>
  <main>
    <h1>${requestsDesktopSession ? "Authorize Desktop Sign-In" : "Authorize Personal AI Connection"}</h1>
    <p><strong>${escapeHtml(client.clientName)}</strong> is requesting ${requestsDesktopSession ? "MCP access and a one-time Desktop app browser session" : "MCP access"} for your OwnEverything workspace with your live member role.</p>
    <div class="meta">
      <div><strong>Client ID:</strong> <code>${escapeHtml(client.clientId)}</code></div>
      <div><strong>Redirect origin:</strong> <code>${escapeHtml(redirectOrigin)}</code></div>
      <div><strong>Member ID:</strong> <code>${escapeHtml(userId)}</code></div>
      ${params.scope ? `<div><strong>Requested scopes:</strong> <code>${escapeHtml(params.scope)}</code></div>` : ""}
    </div>
    <ul>
      <li>Grants operational reads, writes, external actions, agent triggers, and approval management allowed by your current role.</li>
      ${
        requestsDesktopSession
          ? "<li><strong>Desktop WebView session:</strong> Also signs the embedded OwnEverything Desktop app in as your member account (with full browser workspace access, including workspace administration if you are an owner).</li>"
          : "<li>Workspace security administration (team roles, vault secrets, credentials, budgets, and app installs) remains browser- or CLI-only.</li>"
      }
      <li>Every MCP call is audited as your member account via this Personal AI Connection, which you can revoke any time in Agents → Connect your AI.</li>
    </ul>
    <form method="post" action="/api/mcp/oauth/authorize">
      ${hidden("csrf", csrf)}
      ${hidden("response_type", params.response_type)}
      ${hidden("client_id", params.client_id)}
      ${hidden("redirect_uri", params.redirect_uri)}
      ${hidden("code_challenge", params.code_challenge)}
      ${hidden("code_challenge_method", params.code_challenge_method)}
      ${hidden("state", params.state)}
      ${hidden("resource", params.resource)}
      ${hidden("scope", params.scope)}
      ${hidden("nonce", params.nonce)}
      <div class="actions">
        <button class="primary" type="submit" name="decision" value="approve">Authorize connection</button>
        <button type="submit" name="decision" value="deny">Cancel</button>
      </div>
    </form>
  </main>
</body>
</html>`;
}

/** OAuth 2.1 Protected Resource Metadata (`/.well-known/oauth-protected-resource`). */
export function mcpOAuthProtectedResourceHandlers(
  workspace: () => McpWorkspace | null,
): { GET: () => Promise<Response> } {
  return {
    GET: async () => {
      const ws = workspace();
      if (!ws) {
        return Response.json(
          { error: "Remote MCP clients require a configured workspace" },
          { status: 404, headers: noStore },
        );
      }
      const baseURL = baseUrlOf(ws);
      return Response.json(
        {
          resource: `${baseURL}/api/mcp`,
          authorization_servers: [baseURL],
          bearer_methods_supported: ["header"],
          scopes_supported: ["mcp"],
        },
        { headers: noStore },
      );
    },
  };
}

/** OAuth 2.1 Authorization Server Metadata (`/.well-known/oauth-authorization-server`). */
export function mcpOAuthAuthorizationServerHandlers(
  workspace: () => McpWorkspace | null,
): { GET: () => Promise<Response> } {
  return {
    GET: async () => {
      const ws = workspace();
      if (!ws) {
        return Response.json(
          { error: "Remote MCP clients require a configured workspace" },
          { status: 404, headers: noStore },
        );
      }
      const baseURL = baseUrlOf(ws);
      return Response.json(
        {
          issuer: baseURL,
          authorization_endpoint: `${baseURL}/api/mcp/oauth/authorize`,
          token_endpoint: `${baseURL}/api/mcp/oauth/token`,
          registration_endpoint: `${baseURL}/api/mcp/oauth/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          scopes_supported: ["mcp", "desktop_session"],
          client_id_metadata_document_supported: true,
        },
        { headers: noStore },
      );
    },
  };
}

/** RFC 7591 Dynamic Client Registration (`POST /api/mcp/oauth/register`). */
export function mcpOAuthRegisterHandlers(
  workspace: () => McpWorkspace | null,
): { POST: (context: { request: Request }) => Promise<Response> } {
  return {
    POST: async ({ request }) => {
      const ws = workspace();
      if (!ws) {
        return oauthJsonError(
          404,
          "server_error",
          "Remote MCP clients require a configured workspace",
        );
      }
      if (!request.headers.get("content-type")?.includes("application/json")) {
        return oauthJsonError(
          415,
          "invalid_client_metadata",
          "application/json request body is required",
        );
      }
      let rawText: string;
      try {
        rawText = await readBoundedText(request, OAUTH_MAX_BODY_BYTES);
      } catch {
        return oauthJsonError(
          413,
          "invalid_client_metadata",
          "Registration payload is too large",
        );
      }
      let jsonBody: unknown;
      try {
        jsonBody = JSON.parse(rawText);
      } catch {
        return oauthJsonError(
          400,
          "invalid_client_metadata",
          "Invalid JSON registration payload",
        );
      }
      const parsed = DynamicRegistrationBody.safeParse(jsonBody);
      if (!parsed.success) {
        return oauthJsonError(
          400,
          "invalid_client_metadata",
          "Invalid OAuth client registration metadata",
        );
      }
      if (!parsed.data.redirect_uris.every(isAllowedRedirectUri)) {
        return oauthJsonError(
          400,
          "invalid_redirect_uri",
          "Redirect URIs must use https or loopback http without fragments or credentials",
        );
      }
      const client = await registerMcpOAuthClient(ws.platform.db, {
        organizationId: ws.config.organizationId,
        clientName: parsed.data.client_name ?? "MCP Client",
        redirectUris: parsed.data.redirect_uris,
      });
      return Response.json(
        {
          client_id: client.clientId,
          client_name: client.clientName,
          redirect_uris: client.redirectUris,
          token_endpoint_auth_method: "none",
        },
        { status: 201, headers: noStore },
      );
    },
  };
}

/** OAuth 2.1 Authorization Endpoint (`GET` / `POST /api/mcp/oauth/authorize`). */
export function mcpOAuthAuthorizeHandlers(
  workspace: () => McpWorkspace | null,
  options: McpOAuthOptions = {},
): {
  GET: (context: { request: Request }) => Promise<Response>;
  POST: (context: { request: Request }) => Promise<Response>;
} {
  return {
    GET: async ({ request }) => {
      const ws = workspace();
      if (!ws || !ws.principal) {
        return plainError(404, "Remote MCP OAuth requires a configured workspace");
      }
      const baseURL = baseUrlOf(ws);
      const url = new URL(request.url);
      const record = Object.fromEntries(url.searchParams.entries());
      const parsed = authorizeParamsFromRecord(record);
      if (!parsed.success) {
        return plainError(400, "Invalid OAuth authorization parameters");
      }
      if (parsed.data.resource && !isAllowedResource(parsed.data.resource, baseURL)) {
        return plainError(400, "Unsupported OAuth resource target");
      }
      const requestedScopes = parseRequestedScopes(parsed.data.scope);
      if (!requestedScopes) {
        return plainError(400, "Unsupported OAuth scope");
      }
      if (
        requestedScopes.includes("desktop_session") &&
        !isLoopbackRedirectUri(parsed.data.redirect_uri)
      ) {
        return plainError(
          400,
          "desktop_session scope requires a loopback redirect_uri",
        );
      }
      const client = await resolveOAuthClient(ws, parsed.data.client_id, options);
      if (!client || !isApprovedRedirectUri(client.redirectUris, parsed.data.redirect_uri)) {
        return plainError(400, "Unknown OAuth client or unapproved redirect_uri");
      }

      let principal;
      try {
        principal = await ws.principal(request.headers);
      } catch (error) {
        if (error instanceof AccessError && error.status === 401) {
          const returnTo = `${url.pathname}${url.search}`;
          const headers: Record<string, string> = {
            Location: `${baseURL}/login?returnTo=${encodeURIComponent(returnTo)}`,
            ...noStore,
          };
          if (ws.config.secret) {
            const signedCookie = signOAuthReturnCookie(
              {
                secret: ws.config.secret,
                organizationId: ws.config.organizationId,
                baseURL,
              },
              returnTo,
            );
            if (signedCookie) {
              const secureFlag = baseURL.startsWith("https://") ? "; Secure" : "";
              headers["Set-Cookie"] =
                `${OAUTH_RETURN_COOKIE_NAME}=${encodeURIComponent(signedCookie)}; HttpOnly; SameSite=Lax; Path=/api/auth/console/sign-in; Max-Age=600${secureFlag}`;
            }
          }
          return new Response(null, {
            status: 302,
            headers,
          });
        }
        return plainError(
          error instanceof AccessError ? error.status : 403,
          error instanceof Error ? error.message : "Workspace access is required",
        );
      }

      const csrf = randomBytes(24).toString("base64url");
      const secureFlag = baseURL.startsWith("https://") ? "; Secure" : "";
      const html = renderConsentHtml({
        client,
        params: parsed.data,
        userId: principal.actor.id,
        csrf,
      });
      return new Response(html, {
        status: 200,
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "X-Frame-Options": "DENY",
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
          "Referrer-Policy": "no-referrer",
          "Set-Cookie": `${CSRF_COOKIE_NAME}=${csrf}; HttpOnly; SameSite=Lax; Path=/api/mcp/oauth/authorize; Max-Age=600${secureFlag}`,
          ...noStore,
        },
      });
    },
    POST: async ({ request }) => {
      const ws = workspace();
      if (!ws || !ws.principal) {
        return plainError(404, "Remote MCP OAuth requires a configured workspace");
      }
      const baseURL = baseUrlOf(ws);
      if (request.headers.get("origin") !== baseURL) {
        return plainError(403, "Untrusted request origin");
      }
      let principal;
      try {
        principal = await ws.principal(request.headers);
      } catch (error) {
        return plainError(
          error instanceof AccessError ? error.status : 401,
          error instanceof Error ? error.message : "Sign in to authorize",
        );
      }
      let formText: string;
      try {
        formText = await readBoundedText(request, OAUTH_MAX_BODY_BYTES);
      } catch {
        return plainError(413, "Request is too large");
      }
      const form = new URLSearchParams(formText);
      const csrfCookie = parseCookie(request.headers, CSRF_COOKIE_NAME);
      const csrfInput = form.get("csrf") ?? "";
      if (!csrfCookie || !csrfInput || !safeEqual(csrfCookie, csrfInput)) {
        return plainError(403, "Invalid authorization session token");
      }

      const parsed = authorizeParamsFromRecord(
        Object.fromEntries(form.entries()),
      );
      if (!parsed.success) {
        return plainError(400, "Invalid OAuth authorization parameters");
      }
      if (parsed.data.resource && !isAllowedResource(parsed.data.resource, baseURL)) {
        return plainError(400, "Unsupported OAuth resource target");
      }
      const scopes = parseRequestedScopes(parsed.data.scope);
      if (!scopes) {
        return plainError(400, "Unsupported OAuth scope");
      }
      if (
        scopes.includes("desktop_session") &&
        !isLoopbackRedirectUri(parsed.data.redirect_uri)
      ) {
        return plainError(
          400,
          "desktop_session scope requires a loopback redirect_uri",
        );
      }
      const client = await resolveOAuthClient(ws, parsed.data.client_id, options);
      if (!client || !isApprovedRedirectUri(client.redirectUris, parsed.data.redirect_uri)) {
        return plainError(400, "Unknown OAuth client or unapproved redirect_uri");
      }

      const secureFlag = baseURL.startsWith("https://") ? "; Secure" : "";
      const clearCookie = {
        "Set-Cookie": `${CSRF_COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/api/mcp/oauth/authorize; Max-Age=0${secureFlag}`,
      };
      if (form.get("decision") !== "approve") {
        return redirectWithParams(
          parsed.data.redirect_uri,
          { error: "access_denied", state: parsed.data.state },
          clearCookie,
        );
      }

      const nowMs = Date.now();
      const authTime = Math.floor(nowMs / 1000);
      const code = ws.config.secret
        ? createSignedAuthCode(ws.config.secret, ws.config.organizationId, {
            scopes,
            ...(parsed.data.nonce ? { nonce: parsed.data.nonce } : {}),
            authTime,
          })
        : randomBytes(32).toString("base64url");
      const codeHash = sha256Hex(code);
      const createCode = options.store?.createCode ?? createMcpOAuthCode;
      await createCode(ws.platform.db, {
        organizationId: ws.config.organizationId,
        codeHash,
        clientId: client.clientId,
        clientName: client.clientName,
        userId: principal.actor.id,
        redirectUri: parsed.data.redirect_uri,
        codeChallenge: parsed.data.code_challenge,
        resource: parsed.data.resource ?? null,
        expiresAt: new Date(nowMs + AUTH_CODE_TTL_MS),
      });
      if (!ws.config.secret) {
        storeOidcCodeContext(codeHash, {
          scopes,
          ...(parsed.data.nonce ? { nonce: parsed.data.nonce } : {}),
          authTime,
          expiresAtMs: nowMs + AUTH_CODE_TTL_MS,
        });
      }
      return redirectWithParams(
        parsed.data.redirect_uri,
        { code, state: parsed.data.state },
        clearCookie,
      );
    },
  };
}

/** OAuth 2.1 PKCE Token Endpoint (`POST /api/mcp/oauth/token`). */
export function mcpOAuthTokenHandlers(
  workspace: () => McpWorkspace | null,
  options: McpOAuthOptions = {},
): { POST: (context: { request: Request }) => Promise<Response> } {
  return {
    POST: async ({ request }) => {
      const ws = workspace();
      if (!ws) {
        return oauthJsonError(
          404,
          "server_error",
          "Remote MCP clients require a configured workspace",
        );
      }
      let rawText: string;
      try {
        rawText = await readBoundedText(request, OAUTH_MAX_BODY_BYTES);
      } catch {
        return oauthJsonError(413, "invalid_request", "Token request is too large");
      }
      const contentType = request.headers.get("content-type") ?? "";
      let fields: Record<string, unknown>;
      if (contentType.includes("application/json")) {
        try {
          const parsedJson = JSON.parse(rawText);
          if (!parsedJson || typeof parsedJson !== "object" || Array.isArray(parsedJson)) {
            return oauthJsonError(400, "invalid_request", "Invalid JSON token request");
          }
          fields = parsedJson as Record<string, unknown>;
        } catch {
          return oauthJsonError(400, "invalid_request", "Invalid JSON token request");
        }
      } else {
        fields = Object.fromEntries(new URLSearchParams(rawText).entries());
      }

      const grantType = fields["grant_type"];
      if (grantType !== "authorization_code") {
        return oauthJsonError(
          400,
          "unsupported_grant_type",
          "Only authorization_code with PKCE S256 is supported",
        );
      }

      const code = typeof fields["code"] === "string" ? fields["code"] : "";
      const clientId =
        typeof fields["client_id"] === "string" ? fields["client_id"] : "";
      const redirectUri =
        typeof fields["redirect_uri"] === "string" ? fields["redirect_uri"] : "";
      const codeVerifier =
        typeof fields["code_verifier"] === "string" ? fields["code_verifier"] : "";
      if (!code || !clientId || !redirectUri || !codeVerifier) {
        return oauthJsonError(
          400,
          "invalid_request",
          "code, client_id, redirect_uri, and code_verifier are required",
        );
      }
      if (!PKCE_VERIFIER_RE.test(codeVerifier)) {
        return oauthJsonError(400, "invalid_grant", "Malformed code_verifier");
      }

      const codeHash = sha256Hex(code);
      const consumeCode = options.store?.consumeCode ?? consumeMcpOAuthCode;
      const consumed = await consumeCode(
        ws.platform.db,
        ws.config.organizationId,
        codeHash,
      );
      const signedContext =
        code.startsWith(`${AUTH_CODE_PREFIX}.`) && ws.config.secret
          ? verifySignedAuthCodeContext(
              ws.config.secret,
              ws.config.organizationId,
              code,
            )
          : null;
      const oidcContext = signedContext ?? consumeOidcCodeContext(codeHash);
      if (!consumed || (code.startsWith(`${AUTH_CODE_PREFIX}.`) && !signedContext)) {
        return oauthJsonError(
          400,
          "invalid_grant",
          "Authorization code is invalid, expired, or already used",
        );
      }
      if (consumed.clientId !== clientId || consumed.redirectUri !== redirectUri) {
        return oauthJsonError(
          400,
          "invalid_grant",
          "Authorization code does not match client_id or redirect_uri",
        );
      }
      if (!safeEqual(pkceChallengeOf(codeVerifier), consumed.codeChallenge)) {
        return oauthJsonError(400, "invalid_grant", "PKCE verification failed");
      }

      const scopes = oidcContext?.scopes ?? ["mcp"];
      const includeOpenId = scopes.includes("openid");
      let idToken: string | undefined;
      if (includeOpenId) {
        const lookupUser = options.store?.lookupUser ?? lookupOidcUser;
        const userProfile = await lookupUser(ws.platform.db, consumed.userId);
        if (!userProfile) {
          return oauthJsonError(
            400,
            "invalid_grant",
            "Unable to resolve user identity for OIDC token",
          );
        }
        idToken = signOidcIdToken({
          issuer: baseUrlOf(ws),
          subject: userProfile.id,
          audience: consumed.clientId,
          ...(scopes.includes("email") ? { email: userProfile.email } : {}),
          ...(scopes.includes("profile") ? { name: userProfile.name } : {}),
          ...(oidcContext?.nonce ? { nonce: oidcContext.nonce } : {}),
          ...(oidcContext?.authTime !== undefined
            ? { authTime: oidcContext.authTime }
            : {}),
        });
      }

      const issueToken = options.store?.issueToken ?? issuePersonalTokenForOAuth;
      const issued = await issueToken(ws.platform.db, {
        organizationId: ws.config.organizationId,
        userId: consumed.userId,
        name: consumed.clientName,
        clientId: consumed.clientId,
      });

      const rawDesktopChallenge =
        typeof fields["desktop_handoff_challenge"] === "string"
          ? fields["desktop_handoff_challenge"].trim()
          : "";
      let desktopHandoffToken: string | undefined;
      let desktopHandoffExchangeUrl: string | undefined;
      if (
        scopes.includes("desktop_session") &&
        isLoopbackRedirectUri(consumed.redirectUri) &&
        DESKTOP_HANDOFF_CHALLENGE_RE.test(rawDesktopChallenge) &&
        ws.config.secret
      ) {
        const baseURL = baseUrlOf(ws);
        const iat = Math.floor(Date.now() / 1000);
        desktopHandoffToken = signDesktopHandoffToken(
          {
            secret: ws.config.secret,
            organizationId: ws.config.organizationId,
          },
          {
            aud: baseURL,
            sub: consumed.userId,
            tid: issued.token.id,
            ch: rawDesktopChallenge,
            jti: randomUUID(),
            iat,
            exp: iat + DESKTOP_HANDOFF_TTL_SECONDS,
          },
        );
        desktopHandoffExchangeUrl = `${baseURL}/api/auth/desktop/handoff`;
      }

      return Response.json(
        {
          access_token: issued.secret,
          token_type: "Bearer",
          scope: scopes.join(" "),
          ...(idToken ? { id_token: idToken } : {}),
          ...(desktopHandoffToken && desktopHandoffExchangeUrl
            ? {
                desktop_handoff_token: desktopHandoffToken,
                desktop_handoff_exchange_url: desktopHandoffExchangeUrl,
              }
            : {}),
        },
        { status: 200, headers: noStore },
      );
    },
  };
}
