import { createHash } from "node:crypto";

const REGISTRATION_TIMEOUT_MS = 10_000;
const DISCOVERY_TIMEOUT_MS = 5_000;
const TOKEN_TIMEOUT_MS = 10_000;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_LOGIN_HTML_BYTES = 512 * 1024;
const DEFAULT_CLIENT_NAME = "OwnEverything Desktop";
const DEFAULT_MANAGED_CONSOLE_ORIGIN = "https://cloud.owneverything.ai";

export interface PrepareOAuthPairingParams {
  readonly baseUrl: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly fetchFn?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface PrepareOAuthPairingResult {
  readonly clientId: string;
  readonly clientName: string;
  readonly codeChallenge: string;
  readonly consoleOrigin: string | null;
  readonly oidcOrigin: string | null;
  readonly suggestedName: string | null;
  readonly supportsDesktopSession: boolean;
}

export interface ExchangeOAuthCodeParams {
  readonly baseUrl: string;
  readonly clientId: string;
  readonly code: string;
  readonly redirectUri: string;
  readonly codeVerifier: string;
  readonly webviewVerifier?: string | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface ExchangeOAuthCodeResult {
  readonly accessToken: string;
  readonly tokenType: string;
  readonly scope: string;
  readonly desktopHandoffToken?: string | undefined;
  readonly desktopHandoffExchangeUrl?: string | undefined;
}

export interface CustomModuleNavEntry {
  readonly slug: string;
  readonly title: string;
}

export interface FetchDesktopEnabledAppsParams {
  readonly baseUrl: string;
  readonly token: string;
  readonly fetchFn?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface FetchDesktopEnabledAppsResult {
  readonly supported: boolean;
  readonly enabledApps: readonly string[] | null;
  readonly customModules: readonly CustomModuleNavEntry[];
}

function isLoopbackHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "[::1]" ||
    normalized === "::1"
  );
}

export function normalizeOAuthBaseUrl(rawUrl: string): string {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    throw new Error("Workspace URL is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid workspace URL: "${rawUrl}"`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Workspace URL must not contain embedded credentials");
  }
  const isLoopbackHttp =
    parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
  if (parsed.protocol !== "https:" && !isLoopbackHttp) {
    throw new Error(
      "Workspace URL must use https:// (or http:// loopback for local development)",
    );
  }
  return parsed.origin;
}

function normalizeRedirectUri(rawUri: string): string {
  if (typeof rawUri !== "string" || !rawUri.trim()) {
    throw new Error("OAuth redirectUri is required");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUri.trim());
  } catch {
    throw new Error("Invalid OAuth redirectUri");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.hash !== "") {
    throw new Error(
      "OAuth redirectUri must not contain credentials or URL fragments",
    );
  }
  const isLoopbackHttp =
    parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
  if (parsed.protocol !== "https:" && !isLoopbackHttp) {
    throw new Error(
      "OAuth redirectUri must use https:// or loopback http://",
    );
  }
  return parsed.toString();
}

function requireNonEmptyString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${fieldName} is required`);
  }
  return value.trim();
}

export function computePkceCodeChallenge(codeVerifier: string): string {
  const verifier = requireNonEmptyString(codeVerifier, "codeVerifier");
  return createHash("sha256").update(verifier, "utf8").digest("base64url");
}

function combinedSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal,
): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return callerSignal ? AbortSignal.any([callerSignal, timeout]) : timeout;
}

async function readBoundedText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) {
    const text = await response.text();
    return text.slice(0, maxBytes);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > maxBytes) {
        const excess = total - maxBytes;
        if (value.length > excess) {
          chunks.push(value.subarray(0, value.length - excess));
        }
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks).toString("utf8");
  } finally {
    reader.releaseLock();
  }
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  if (!text.trim()) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function extractOAuthErrorMessage(
  payload: Record<string, unknown> | null,
  fallback: string,
): string {
  if (payload) {
    if (
      typeof payload["error_description"] === "string" &&
      payload["error_description"].trim()
    ) {
      return payload["error_description"].trim();
    }
    if (typeof payload["error"] === "string" && payload["error"].trim()) {
      return payload["error"].trim();
    }
    if (typeof payload["message"] === "string" && payload["message"].trim()) {
      return payload["message"].trim();
    }
  }
  return fallback;
}

function isRedirectResponse(response: Response): boolean {
  return (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  );
}

async function fetchStrictNoRedirect(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const response = await fetchFn(url, {
    ...init,
    redirect: "manual",
  });
  if (isRedirectResponse(response)) {
    throw new Error(
      `Refusing HTTP ${response.status || 302} redirect for ${new URL(url).pathname}`,
    );
  }
  return response;
}

function validateHttpsOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl.trim());
    if (
      parsed.protocol !== "https:" ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      return null;
    }
    return parsed.origin;
  } catch {
    return null;
  }
}

function decodeHtmlEntities(input: string): string {
  return input
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#34;", '"')
    .replaceAll("&#x22;", '"')
    .replaceAll("&#39;", "'")
    .replaceAll("&#x27;", "'")
    .replaceAll("&middot;", "·")
    .replaceAll("&nbsp;", " ");
}

function extractConsoleOriginFromLoginHtml(html: string): string | null {
  const normalizedHtml = decodeHtmlEntities(html).replaceAll("\\/", "/");

  // 1. Direct hosting-console sign-in link: https://<host>/open?workspace=...
  for (const match of normalizedHtml.matchAll(
    /https:\/\/[^\s"'<>\\]+\/open\?workspace=[^\s"'<>\\]*/gi,
  )) {
    const origin = validateHttpsOrigin(decodeHtmlEntities(match[0]));
    if (origin) return origin;
  }

  // 2. Dehydrated SSR console object: "console":{"url":"https://..."
  const consoleJsonPatterns = [
    /"console"\s*:\s*\{[^}]*"url"\s*:\s*"(https:\/\/[^"\\]+)"/gi,
    /\\"console\\"\s*:\s*\{[^}]*\\"url\\"\s*:\s*\\"(https:\/\/[^"\\]+)\\"/gi,
  ];
  for (const pattern of consoleJsonPatterns) {
    for (const match of normalizedHtml.matchAll(pattern)) {
      if (match[1]) {
        const origin = validateHttpsOrigin(decodeHtmlEntities(match[1]));
        if (origin) return origin;
      }
    }
  }

  return null;
}

function cleanSuggestedName(raw: string): string | null {
  const decoded = decodeHtmlEntities(raw).replace(/\s+/g, " ").trim();
  if (!decoded) return null;

  let candidate = decoded
    .replace(/^sign\s+in\s*[·|:\-–—]\s*/i, "")
    .replace(/\s*[·|:\-–—]\s*sign\s+in$/i, "")
    .replace(/\s*[·|:\-–—]\s*owneverything$/i, "")
    .replace(/^owneverything\s*[·|:\-–—]\s*/i, "")
    .trim();

  if (!candidate) return null;
  const lower = candidate.toLowerCase();
  if (
    lower === "sign in" ||
    lower === "login" ||
    lower === "log in" ||
    lower === "owneverything"
  ) {
    return null;
  }
  return candidate.slice(0, 120);
}

function extractSuggestedNameFromLoginHtml(
  html: string,
  fallbackHost: string,
): string {
  const decodedHtml = decodeHtmlEntities(html);
  const ssrNamePatterns = [
    /"workspaceName"\s*:\s*"([^"\\]{1,120})"/,
    /"organizationName"\s*:\s*"([^"\\]{1,120})"/,
    /\\"workspaceName\\"\s*:\s*\\"([^"\\]{1,120})\\"/,
    /\\"organizationName\\"\s*:\s*\\"([^"\\]{1,120})\\"/,
  ];
  for (const pattern of ssrNamePatterns) {
    const match = decodedHtml.match(pattern);
    if (match?.[1]) {
      const cleaned = cleanSuggestedName(match[1]);
      if (cleaned) return cleaned;
    }
  }

  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (titleMatch?.[1]) {
    const cleaned = cleanSuggestedName(titleMatch[1]);
    if (cleaned) return cleaned;
  }

  return fallbackHost;
}

function hasCompanySsoConfigured(html: string): boolean {
  const normalizedHtml = decodeHtmlEntities(html).replaceAll("\\/", "/");
  return (
    /continue with company sso/i.test(normalizedHtml) ||
    /sign-in\/social/i.test(normalizedHtml) ||
    /"mode"\s*:\s*"oidc"/i.test(normalizedHtml) ||
    /\\"mode\\"\s*:\s*\\"oidc\\"/i.test(normalizedHtml)
  );
}

async function discoverLoginMetadata(params: {
  readonly origin: string;
  readonly fetchFn: typeof fetch;
  readonly callerSignal?: AbortSignal | undefined;
}): Promise<{
  readonly consoleOrigin: string | null;
  readonly oidcOrigin: string | null;
  readonly suggestedName: string | null;
}> {
  const parsedOrigin = new URL(params.origin);
  const isLoopback = isLoopbackHostname(parsedOrigin.hostname);
  const fallbackConsoleOrigin =
    !isLoopback && parsedOrigin.protocol === "https:"
      ? DEFAULT_MANAGED_CONSOLE_ORIGIN
      : null;
  const fallbackName = parsedOrigin.hostname;

  let consoleOrigin = fallbackConsoleOrigin;
  let oidcOrigin: string | null = null;
  let suggestedName: string | null = fallbackName;

  try {
    const loginRes = await params.fetchFn(`${params.origin}/login`, {
      method: "GET",
      headers: { Accept: "text/html,application/xhtml+xml" },
      redirect: "manual",
      signal: combinedSignal(DISCOVERY_TIMEOUT_MS, params.callerSignal),
    });
    if (isRedirectResponse(loginRes) || !loginRes.ok) {
      return { consoleOrigin, oidcOrigin, suggestedName };
    }

    const html = await readBoundedText(loginRes, MAX_LOGIN_HTML_BYTES);
    const discoveredConsole = extractConsoleOriginFromLoginHtml(html);
    if (discoveredConsole) {
      consoleOrigin = discoveredConsole;
    }
    suggestedName = extractSuggestedNameFromLoginHtml(html, fallbackName);

    if (hasCompanySsoConfigured(html)) {
      const ssoRes = await params.fetchFn(
        `${params.origin}/api/auth/sign-in/social`,
        {
          method: "POST",
          headers: {
            Origin: params.origin,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify({ provider: "company", callbackURL: "/" }),
          redirect: "manual",
          signal: combinedSignal(DISCOVERY_TIMEOUT_MS, params.callerSignal),
        },
      );

      if (ssoRes.status >= 300 && ssoRes.status < 400) {
        const location = ssoRes.headers.get("location");
        if (location) {
          const candidateOrigin = validateHttpsOrigin(location);
          if (candidateOrigin && candidateOrigin !== params.origin) {
            oidcOrigin = candidateOrigin;
          }
        }
      } else if (ssoRes.ok) {
        const jsonText = await readBoundedText(ssoRes, MAX_JSON_BYTES);
        const payload = parseJsonObject(jsonText);
        if (payload && typeof payload["url"] === "string") {
          const candidateOrigin = validateHttpsOrigin(payload["url"]);
          if (candidateOrigin && candidateOrigin !== params.origin) {
            oidcOrigin = candidateOrigin;
          }
        }
      }
    }
  } catch {
    // Best-effort discovery must never fail OAuth pairing
  }

  return { consoleOrigin, oidcOrigin, suggestedName };
}

async function discoverOAuthServerCapabilities(params: {
  readonly origin: string;
  readonly fetchFn: typeof fetch;
  readonly callerSignal?: AbortSignal | undefined;
}): Promise<{ readonly supportsDesktopSession: boolean }> {
  try {
    const res = await params.fetchFn(
      `${params.origin}/.well-known/oauth-authorization-server`,
      {
        method: "GET",
        headers: { Accept: "application/json" },
        redirect: "manual",
        signal: combinedSignal(DISCOVERY_TIMEOUT_MS, params.callerSignal),
      },
    );
    if (isRedirectResponse(res) || !res.ok) {
      return { supportsDesktopSession: false };
    }
    const text = await readBoundedText(res, MAX_JSON_BYTES);
    const json = parseJsonObject(text);
    const scopes = json?.["scopes_supported"];
    const supportsDesktopSession =
      Array.isArray(scopes) &&
      scopes.some((scope) => scope === "desktop_session");
    return { supportsDesktopSession };
  } catch {
    return { supportsDesktopSession: false };
  }
}

export async function prepareOAuthPairing(
  params: PrepareOAuthPairingParams,
): Promise<PrepareOAuthPairingResult> {
  const origin = normalizeOAuthBaseUrl(params.baseUrl);
  const redirectUri = normalizeRedirectUri(params.redirectUri);
  const codeChallenge = computePkceCodeChallenge(params.codeVerifier);
  const fetchFn = params.fetchFn ?? globalThis.fetch;

  const registerRes = await fetchStrictNoRedirect(
    fetchFn,
    `${origin}/api/mcp/oauth/register`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        client_name: DEFAULT_CLIENT_NAME,
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
      signal: combinedSignal(REGISTRATION_TIMEOUT_MS, params.signal),
    },
  );

  const registerText = await readBoundedText(registerRes, MAX_JSON_BYTES);
  const registerJson = parseJsonObject(registerText);

  if (!registerRes.ok) {
    throw new Error(
      extractOAuthErrorMessage(
        registerJson,
        `OAuth client registration failed with HTTP ${registerRes.status}`,
      ),
    );
  }

  const clientId =
    registerJson && typeof registerJson["client_id"] === "string"
      ? registerJson["client_id"].trim()
      : "";
  if (!clientId) {
    throw new Error(
      "OAuth client registration response did not contain a valid client_id",
    );
  }

  const clientName =
    registerJson &&
    typeof registerJson["client_name"] === "string" &&
    registerJson["client_name"].trim()
      ? registerJson["client_name"].trim()
      : DEFAULT_CLIENT_NAME;

  const [discovery, capabilities] = await Promise.all([
    discoverLoginMetadata({
      origin,
      fetchFn,
      callerSignal: params.signal,
    }),
    discoverOAuthServerCapabilities({
      origin,
      fetchFn,
      callerSignal: params.signal,
    }),
  ]);

  return {
    clientId,
    clientName,
    codeChallenge,
    consoleOrigin: discovery.consoleOrigin,
    oidcOrigin: discovery.oidcOrigin,
    suggestedName: discovery.suggestedName,
    supportsDesktopSession: capabilities.supportsDesktopSession,
  };
}

export async function exchangeOAuthCode(
  params: ExchangeOAuthCodeParams,
): Promise<ExchangeOAuthCodeResult> {
  const origin = normalizeOAuthBaseUrl(params.baseUrl);
  const clientId = requireNonEmptyString(params.clientId, "clientId");
  const code = requireNonEmptyString(params.code, "code");
  const redirectUri = normalizeRedirectUri(params.redirectUri);
  const codeVerifier = requireNonEmptyString(
    params.codeVerifier,
    "codeVerifier",
  );
  const fetchFn = params.fetchFn ?? globalThis.fetch;

  const formFields: Record<string, string> = {
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  };
  if (typeof params.webviewVerifier === "string" && params.webviewVerifier.trim()) {
    formFields["desktop_handoff_challenge"] = computePkceCodeChallenge(
      params.webviewVerifier.trim(),
    );
  }
  const formBody = new URLSearchParams(formFields).toString();

  const tokenRes = await fetchStrictNoRedirect(
    fetchFn,
    `${origin}/api/mcp/oauth/token`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: formBody,
      signal: combinedSignal(TOKEN_TIMEOUT_MS, params.signal),
    },
  );

  const tokenText = await readBoundedText(tokenRes, MAX_JSON_BYTES);
  const tokenJson = parseJsonObject(tokenText);

  if (!tokenRes.ok) {
    throw new Error(
      extractOAuthErrorMessage(
        tokenJson,
        `OAuth token exchange failed with HTTP ${tokenRes.status}`,
      ),
    );
  }

  const accessToken =
    tokenJson && typeof tokenJson["access_token"] === "string"
      ? tokenJson["access_token"].trim()
      : "";
  if (!accessToken) {
    throw new Error("OAuth token endpoint did not return an access_token");
  }
  if (!accessToken.startsWith("oe_user_")) {
    throw new Error(
      "OAuth token endpoint did not return an oe_user_ personal access token",
    );
  }

  const tokenType =
    tokenJson &&
    typeof tokenJson["token_type"] === "string" &&
    tokenJson["token_type"].trim()
      ? tokenJson["token_type"].trim()
      : "Bearer";

  const scope =
    tokenJson &&
    typeof tokenJson["scope"] === "string" &&
    tokenJson["scope"].trim()
      ? tokenJson["scope"].trim()
      : "mcp";

  let desktopHandoffToken: string | undefined;
  let desktopHandoffExchangeUrl: string | undefined;
  const rawHandoffToken =
    tokenJson && typeof tokenJson["desktop_handoff_token"] === "string"
      ? tokenJson["desktop_handoff_token"].trim()
      : "";
  const rawExchangeUrl =
    tokenJson && typeof tokenJson["desktop_handoff_exchange_url"] === "string"
      ? tokenJson["desktop_handoff_exchange_url"].trim()
      : "";
  if (rawHandoffToken && rawExchangeUrl) {
    try {
      const parsedExchange = new URL(rawExchangeUrl);
      if (
        parsedExchange.origin === origin &&
        parsedExchange.pathname === "/api/auth/desktop/handoff" &&
        parsedExchange.username === "" &&
        parsedExchange.password === ""
      ) {
        desktopHandoffToken = rawHandoffToken;
        desktopHandoffExchangeUrl = `${parsedExchange.origin}${parsedExchange.pathname}`;
      }
    } catch {
      // Ignore malformed optional handoff metadata; OAuth token itself remains valid.
    }
  }

  return {
    accessToken,
    tokenType,
    scope,
    ...(desktopHandoffToken && desktopHandoffExchangeUrl
      ? { desktopHandoffToken, desktopHandoffExchangeUrl }
      : {}),
  };
}

const VALID_APP_SLUG_RE = /^[a-z][a-z0-9-]{0,79}$/;

function parseEnabledApps(raw: unknown): readonly string[] | null {
  if (!Array.isArray(raw)) return null;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (!VALID_APP_SLUG_RE.test(trimmed) || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseCustomModules(raw: unknown): readonly CustomModuleNavEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: CustomModuleNavEntry[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const slug = typeof obj["slug"] === "string" ? obj["slug"].trim() : "";
    const title = typeof obj["title"] === "string" ? obj["title"].trim() : "";
    if (!VALID_APP_SLUG_RE.test(slug) || !title || seen.has(slug)) continue;
    seen.add(slug);
    out.push({ slug, title: title.slice(0, 80) });
  }
  return out;
}

export async function fetchDesktopEnabledApps(
  params: FetchDesktopEnabledAppsParams,
): Promise<FetchDesktopEnabledAppsResult> {
  const origin = normalizeOAuthBaseUrl(params.baseUrl);
  const token = requireNonEmptyString(params.token, "token");
  const fetchFn = params.fetchFn ?? globalThis.fetch;

  const res = await fetchStrictNoRedirect(
    fetchFn,
    `${origin}/api/auth/desktop/apps`,
    {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
      },
      signal: combinedSignal(DISCOVERY_TIMEOUT_MS, params.signal),
    },
  );

  if (res.status === 404 || res.status === 405) {
    return { supported: false, enabledApps: null, customModules: [] };
  }

  const text = await readBoundedText(res, MAX_JSON_BYTES);
  const json = parseJsonObject(text);
  if (!res.ok) {
    throw new Error(
      extractOAuthErrorMessage(
        json,
        `Desktop apps lookup failed with HTTP ${res.status}`,
      ),
    );
  }

  return {
    supported: true,
    enabledApps: parseEnabledApps(json?.["enabledApps"]),
    customModules: parseCustomModules(json?.["customModules"]),
  };
}
