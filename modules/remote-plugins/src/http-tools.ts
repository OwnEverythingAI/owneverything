import {
  safeOutboundFetch,
  scrubSecrets,
  type OutboundUrlOptions,
} from "@owneverything/core";
import type {
  ExternalAppAuthInjection,
  ExternalHttpToolDefinition,
  ExternalToolLinkSpec,
  OpenIntegrationPackV2,
  WorkspaceAppConfigValue,
} from "@owneverything/contracts";
import type {
  ExternalToolExecutionContext,
  ExternalToolExecutionOutcome,
  ExternalToolExternalLinkPayload,
} from "./external-tools.ts";

/** Default timeout for outbound external HTTP and MCP tool requests (15s). */
export const DEFAULT_HTTP_TOOL_TIMEOUT_MS = 15_000;
/** Hard upper bound for outbound external HTTP and MCP tool requests (30s). */
export const MAX_HTTP_TOOL_TIMEOUT_MS = 30_000;
/** Hard upper bound for outbound external HTTP and MCP response payloads (64 KiB). */
export const MAX_EXTERNAL_RESPONSE_BYTES = 65_536;
/** Maximum bytes read from an error response body to build diagnostic messages. */
const MAX_ERROR_SNIPPET_BYTES = 2_048;

const FORBIDDEN_PATH_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DISALLOWED_TEMPLATE_HEADERS = new Set([
  "host",
  "content-length",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "upgrade",
]);

const PLACEHOLDER_GLOBAL_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const SINGLE_PLACEHOLDER_RE = /^\{\{\s*([^{}]+?)\s*\}\}$/;

export class ResponseSizeLimitError extends Error {
  readonly maxBytes: number;

  constructor(maxBytes: number) {
    super(`External response exceeded maximum size of ${maxBytes} bytes`);
    this.name = "ResponseSizeLimitError";
    this.maxBytes = maxBytes;
  }
}

export type ExternalOutboundFetchOptions = OutboundUrlOptions & {
  fetcher?: typeof fetch;
};

export interface ExecuteHttpToolOptions {
  readonly context: ExternalToolExecutionContext;
  readonly tool?: ExternalHttpToolDefinition;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly outboundOptions?: ExternalOutboundFetchOptions;
  readonly extraSecrets?: readonly (string | null | undefined)[];
}

/** Recursively scrubs secret strings from a tool result or nested JSON payload. */
export function scrubSecretsFromValue(
  value: unknown,
  extraSecrets: readonly (string | null | undefined)[] = [],
): unknown {
  if (typeof value === "string") {
    return scrubSecrets(value, extraSecrets);
  }
  if (Array.isArray(value)) {
    return value.map((item) => scrubSecretsFromValue(item, extraSecrets));
  }
  if (value !== null && typeof value === "object") {
    const cleaned: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_PATH_KEYS.has(key)) continue;
      cleaned[key] = scrubSecretsFromValue(entry, extraSecrets);
    }
    return cleaned;
  }
  return value;
}

type PathSegment = string | number;

/**
 * Parses a safe dot/index path such as `"data.items[0].id"` or `"[0].name"`.
 * Rejects `__proto__`, `constructor`, and `prototype` segments.
 */
export function parseSafePath(pathExpr: string): PathSegment[] {
  const trimmed = pathExpr.trim();
  if (!trimmed) {
    throw new Error("Path expression must not be empty");
  }

  const segments: PathSegment[] = [];
  let i = 0;

  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (ch === ".") {
      i += 1;
      if (i >= trimmed.length || trimmed[i] === "." || trimmed[i] === "[") {
        throw new Error(`Invalid path syntax in "${pathExpr}"`);
      }
      continue;
    }

    if (ch === "[") {
      const closeIdx = trimmed.indexOf("]", i + 1);
      if (closeIdx === -1) {
        throw new Error(`Unclosed bracket in path "${pathExpr}"`);
      }
      const rawIndex = trimmed.slice(i + 1, closeIdx).trim();
      if (!/^\d+$/.test(rawIndex)) {
        throw new Error(`Invalid array index "${rawIndex}" in path "${pathExpr}"`);
      }
      segments.push(Number(rawIndex));
      i = closeIdx + 1;
      if (i < trimmed.length && trimmed[i] !== "." && trimmed[i] !== "[") {
        throw new Error(`Invalid path syntax in "${pathExpr}"`);
      }
      continue;
    }

    let end = i;
    while (end < trimmed.length && trimmed[end] !== "." && trimmed[end] !== "[") {
      end += 1;
    }
    const key = trimmed.slice(i, end);
    if (!key) {
      throw new Error(`Invalid empty segment in path "${pathExpr}"`);
    }
    if (FORBIDDEN_PATH_KEYS.has(key)) {
      throw new Error(`Forbidden path segment "${key}"`);
    }
    segments.push(key);
    i = end;
  }

  if (segments.length === 0) {
    throw new Error(`Invalid path syntax in "${pathExpr}"`);
  }
  return segments;
}

/**
 * Safely traverses an object/array using a parsed dot/index path.
 * Never traverses prototype properties and rejects `__proto__`/`constructor`/`prototype`.
 */
export function extractSafePath(root: unknown, pathExpr: string): unknown {
  const segments = parseSafePath(pathExpr);
  let current: unknown = root;

  for (const segment of segments) {
    if (current === null || current === undefined) {
      return undefined;
    }
    if (typeof segment === "number") {
      if (!Array.isArray(current)) return undefined;
      if (segment < 0 || segment >= current.length) return undefined;
      current = current[segment];
      continue;
    }
    if (FORBIDDEN_PATH_KEYS.has(segment)) {
      throw new Error(`Forbidden path segment "${segment}"`);
    }
    if (Array.isArray(current)) {
      if (!/^\d+$/.test(segment)) return undefined;
      const idx = Number(segment);
      if (idx < 0 || idx >= current.length) return undefined;
      current = current[idx];
      continue;
    }
    if (typeof current !== "object") {
      return undefined;
    }
    const record = current as Record<string, unknown>;
    if (!Object.prototype.hasOwnProperty.call(record, segment)) {
      return undefined;
    }
    current = record[segment];
  }

  return current;
}

function ownRecordValue(
  record: Record<string, unknown>,
  key: string,
): unknown {
  if (FORBIDDEN_PATH_KEYS.has(key)) {
    throw new Error(`Forbidden key "${key}"`);
  }
  return Object.prototype.hasOwnProperty.call(record, key)
    ? record[key]
    : undefined;
}

function ownString(
  record: Record<string, string>,
  key: string,
): string | undefined {
  if (FORBIDDEN_PATH_KEYS.has(key)) {
    throw new Error(`Forbidden key "${key}"`);
  }
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    return undefined;
  }
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function toPrimitiveString(value: unknown, label: string): string {
  if (
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return String(value);
  }
  throw new Error(`Template placeholder "${label}" must resolve to a primitive value`);
}

interface TemplateScope {
  readonly input: Record<string, unknown>;
  readonly config: Record<string, WorkspaceAppConfigValue>;
  readonly secrets?: Record<string, string>;
  readonly response?: unknown;
  readonly baseUrl?: string | null;
  readonly allowSecrets?: boolean;
}

function resolveTemplateExpr(expr: string, scope: TemplateScope): unknown {
  const key = expr.trim();
  if (!key) {
    throw new Error("Empty template placeholder");
  }
  if (key === "baseUrl" && scope.baseUrl !== undefined) {
    return scope.baseUrl ?? undefined;
  }
  if (key.startsWith("config.")) {
    return extractSafePath(scope.config, key.slice("config.".length));
  }
  if (key.startsWith("input.")) {
    return extractSafePath(scope.input, key.slice("input.".length));
  }
  if (key.startsWith("response.")) {
    if (scope.response === undefined) return undefined;
    return extractSafePath(scope.response, key.slice("response.".length));
  }
  if (key.startsWith("secrets.")) {
    if (!scope.allowSecrets || !scope.secrets) {
      throw new Error(`Secret placeholder "${key}" is not allowed in this field`);
    }
    const secretName = key.slice("secrets.".length);
    return ownString(scope.secrets, secretName);
  }

  const fromInput = extractSafePath(scope.input, key);
  if (fromInput !== undefined) {
    return fromInput;
  }
  if (scope.response !== undefined) {
    return extractSafePath(scope.response, key);
  }
  return undefined;
}

function assertNoPathTraversalSegment(rawValue: string, label: string): void {
  if (
    rawValue === "." ||
    rawValue === ".." ||
    rawValue.includes("..") ||
    rawValue.includes("\\") ||
    rawValue.includes("\0")
  ) {
    throw new Error(`Path traversal rejected in ${label}`);
  }
  let decoded = rawValue;
  try {
    decoded = decodeURIComponent(rawValue);
  } catch {
    // Keep rawValue if not valid percent-encoding; still check below.
  }
  if (
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("..") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    throw new Error(`Path traversal rejected in ${label}`);
  }
}

function assertSafeRenderedPath(renderedPath: string): void {
  if (!renderedPath.startsWith("/") || renderedPath.startsWith("//")) {
    throw new Error("Rendered request path must start with a single '/'");
  }
  if (/[\s?#\\\u0000-\u001f\u007f]/.test(renderedPath)) {
    throw new Error(
      "Rendered request path contains disallowed characters (whitespace, query, fragment, backslash, or control chars)",
    );
  }
  const segments = renderedPath.split("/");
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new Error("Path traversal ('..') is not allowed in request path");
    }
    let decoded = segment;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      throw new Error("Invalid percent-encoding in request path");
    }
    if (
      decoded === "." ||
      decoded === ".." ||
      /(^|[\\/])\.\.($|[\\/])/.test(decoded) ||
      decoded.includes("\\") ||
      decoded.includes("\0")
    ) {
      throw new Error("Path traversal ('..') is not allowed in request path");
    }
  }
}

/**
 * Resolves a relative path against `baseUrl` with strict origin locking and
 * path-traversal rejection. Preserves any non-root base path prefix on `baseUrl`.
 */
export function resolveSafeOriginUrl(baseUrl: string, relativePath: string): URL {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    throw new Error("External application baseUrl is invalid");
  }
  if (base.protocol !== "http:" && base.protocol !== "https:") {
    throw new Error(`Disallowed external application protocol: ${base.protocol}`);
  }

  // First check origin lock directly against the raw relativePath to reject
  // scheme-relative (`//evil.test`) or absolute URLs (`https://evil.test`).
  let directResolved: URL;
  try {
    directResolved = new URL(relativePath, base);
  } catch {
    throw new Error("Rendered request path is invalid");
  }
  if (directResolved.origin !== base.origin) {
    throw new Error("Request path violates baseUrl origin lock");
  }

  assertSafeRenderedPath(relativePath);

  const basePathPrefix = base.pathname.replace(/\/+$/, "");
  const combinedPath =
    basePathPrefix.length > 0 ? `${basePathPrefix}${relativePath}` : relativePath;

  let resolved: URL;
  try {
    resolved = new URL(combinedPath, base.origin);
  } catch {
    throw new Error("Failed to construct target URL");
  }

  if (resolved.origin !== base.origin) {
    throw new Error("Resolved URL violates baseUrl origin lock");
  }
  if (resolved.search !== "" || resolved.hash !== "") {
    throw new Error("Request path must not inject query or fragment components");
  }
  if (
    basePathPrefix.length > 0 &&
    resolved.pathname !== basePathPrefix &&
    !resolved.pathname.startsWith(`${basePathPrefix}/`)
  ) {
    throw new Error("Resolved URL escaped configured baseUrl path prefix");
  }
  return resolved;
}

/**
 * Interpolates a declarative `request.path` template using `encodeURIComponent`
 * on every placeholder value, rejecting missing values, path traversal, and
 * origin escapes.
 */
export function renderRequestPath(
  pathTemplate: string,
  baseUrl: string,
  scope: Pick<TemplateScope, "input" | "config">,
): URL {
  // Reject static `..` segments in the template itself before interpolation.
  for (const segment of pathTemplate.split("/")) {
    if (segment === "." || segment === "..") {
      throw new Error("Path traversal ('..') is not allowed in request path");
    }
  }

  const renderedPath = pathTemplate.replace(
    PLACEHOLDER_GLOBAL_RE,
    (_match, rawExpr: string) => {
      const expr = rawExpr.trim();
      const value = resolveTemplateExpr(expr, {
        input: scope.input,
        config: scope.config,
        allowSecrets: false,
      });
      if (value === undefined || value === null) {
        throw new Error(`Missing required path parameter "${expr}"`);
      }
      const str = toPrimitiveString(value, expr);
      if (str.length === 0) {
        throw new Error(`Path parameter "${expr}" must not be empty`);
      }
      assertNoPathTraversalSegment(str, `path parameter "${expr}"`);
      return encodeURIComponent(str);
    },
  );

  return resolveSafeOriginUrl(baseUrl, renderedPath);
}

/**
 * Interpolates header values from `input`, `config`, and (optionally) `secrets`.
 * Rejects CRLF injection and hop-by-hop headers.
 */
export function applyTemplateHeaders(
  headers: Headers,
  templateHeaders: Record<string, string> | undefined,
  scope: Pick<TemplateScope, "input" | "config" | "secrets"> & {
    allowSecrets?: boolean;
  },
): void {
  if (!templateHeaders) return;

  for (const [name, template] of Object.entries(templateHeaders)) {
    const trimmedName = name.trim();
    if (!trimmedName || DISALLOWED_TEMPLATE_HEADERS.has(trimmedName.toLowerCase())) {
      continue;
    }

    const singleMatch = SINGLE_PLACEHOLDER_RE.exec(template);
    if (singleMatch) {
      const resolved = resolveTemplateExpr(singleMatch[1]!, {
        ...scope,
        allowSecrets: scope.allowSecrets ?? true,
      });
      if (resolved === undefined || resolved === null) {
        continue;
      }
      const value = toPrimitiveString(resolved, singleMatch[1]!);
      if (/[\r\n]/.test(value)) {
        throw new Error(`Header "${trimmedName}" value contains invalid newline characters`);
      }
      headers.set(trimmedName, value);
      continue;
    }

    const rendered = template.replace(
      PLACEHOLDER_GLOBAL_RE,
      (_match, rawExpr: string) => {
        const expr = rawExpr.trim();
        const resolved = resolveTemplateExpr(expr, {
          ...scope,
          allowSecrets: scope.allowSecrets ?? true,
        });
        if (resolved === undefined || resolved === null) {
          throw new Error(`Missing required header parameter "${expr}"`);
        }
        return toPrimitiveString(resolved, expr);
      },
    );
    if (/[\r\n]/.test(rendered)) {
      throw new Error(`Header "${trimmedName}" value contains invalid newline characters`);
    }
    headers.set(trimmedName, rendered);
  }
}

function applyTemplateQuery(
  url: URL,
  queryTemplates: Record<string, string> | undefined,
  scope: Pick<TemplateScope, "input" | "config">,
): void {
  if (!queryTemplates) return;

  for (const [paramName, template] of Object.entries(queryTemplates)) {
    const singleMatch = SINGLE_PLACEHOLDER_RE.exec(template);
    if (singleMatch) {
      const resolved = resolveTemplateExpr(singleMatch[1]!, {
        input: scope.input,
        config: scope.config,
        allowSecrets: false,
      });
      if (resolved === undefined || resolved === null) {
        continue;
      }
      url.searchParams.set(paramName, toPrimitiveString(resolved, singleMatch[1]!));
      continue;
    }

    let missingPlaceholder = false;
    const rendered = template.replace(
      PLACEHOLDER_GLOBAL_RE,
      (_match, rawExpr: string) => {
        const expr = rawExpr.trim();
        const resolved = resolveTemplateExpr(expr, {
          input: scope.input,
          config: scope.config,
          allowSecrets: false,
        });
        if (resolved === undefined || resolved === null) {
          missingPlaceholder = true;
          return "";
        }
        return toPrimitiveString(resolved, expr);
      },
    );
    if (!missingPlaceholder) {
      url.searchParams.set(paramName, rendered);
    }
  }
}

function renderTemplateValue(
  value: unknown,
  scope: Pick<TemplateScope, "input" | "config">,
): unknown {
  if (typeof value === "string") {
    const singleMatch = SINGLE_PLACEHOLDER_RE.exec(value);
    if (singleMatch) {
      return resolveTemplateExpr(singleMatch[1]!, {
        input: scope.input,
        config: scope.config,
        allowSecrets: false,
      });
    }
    return value.replace(PLACEHOLDER_GLOBAL_RE, (_match, rawExpr: string) => {
      const expr = rawExpr.trim();
      const resolved = resolveTemplateExpr(expr, {
        input: scope.input,
        config: scope.config,
        allowSecrets: false,
      });
      if (resolved === undefined || resolved === null) {
        return "";
      }
      if (
        typeof resolved === "string" ||
        typeof resolved === "number" ||
        typeof resolved === "boolean"
      ) {
        return String(resolved);
      }
      return JSON.stringify(resolved);
    });
  }

  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const rendered = renderTemplateValue(item, scope);
      if (rendered !== undefined) {
        out.push(rendered);
      }
    }
    return out;
  }

  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_PATH_KEYS.has(k)) {
        throw new Error(`Forbidden property "${k}" in request body template`);
      }
      const rendered = renderTemplateValue(entry, scope);
      if (rendered !== undefined) {
        out[k] = rendered;
      }
    }
    return out;
  }

  return value;
}

/**
 * Injects authentication credentials from decrypted app secrets and config
 * according to `manifest.connection.authInjection`. Appends any derived
 * encoded secrets (e.g. Base64 Basic token, URL-encoded query secret) into
 * `scrubList` so they are always redacted from outputs and errors.
 */
export function injectAuth(params: {
  readonly authInjection: ExternalAppAuthInjection | undefined;
  readonly headers: Headers;
  readonly url: URL;
  readonly secrets: Record<string, string>;
  readonly config: Record<string, WorkspaceAppConfigValue>;
  readonly scrubList: string[];
}): void {
  const { authInjection, headers, url, secrets, config, scrubList } = params;
  if (!authInjection) return;

  if (authInjection.kind === "header") {
    const secret = ownString(secrets, authInjection.secretKey);
    if (!secret) {
      throw new Error(
        `Missing required secret "${authInjection.secretKey}" for header authentication`,
      );
    }
    const headerValue = `${authInjection.prefix ?? ""}${secret}`;
    if (/[\r\n]/.test(headerValue)) {
      throw new Error("Auth header value contains invalid newline characters");
    }
    scrubList.push(secret, headerValue);
    headers.set(authInjection.headerName, headerValue);
    return;
  }

  if (authInjection.kind === "basic") {
    const secretUser = ownString(secrets, authInjection.usernameKey);
    const configUser = ownRecordValue(config, authInjection.usernameKey);
    const username =
      secretUser ??
      (typeof configUser === "string" || typeof configUser === "number"
        ? String(configUser)
        : undefined);
    const password = ownString(secrets, authInjection.passwordKey);
    if (!username || !password) {
      throw new Error(
        `Missing required credentials ("${authInjection.usernameKey}" / "${authInjection.passwordKey}") for basic authentication`,
      );
    }
    const encoded = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    scrubList.push(password, encoded);
    headers.set("Authorization", `Basic ${encoded}`);
    return;
  }

  if (authInjection.kind === "query") {
    const secret = ownString(secrets, authInjection.secretKey);
    if (!secret) {
      throw new Error(
        `Missing required secret "${authInjection.secretKey}" for query authentication`,
      );
    }
    scrubList.push(secret, encodeURIComponent(secret));
    url.searchParams.set(authInjection.paramName, secret);
  }
}

/**
 * Attaches ADR 0072 loop-suppression headers on outbound requests unless
 * explicitly set already.
 */
export function attachLoopSuppressionHeaders(
  headers: Headers,
  organizationId?: string,
  correlationId?: string,
): void {
  if (organizationId && !headers.has("X-OwnEverything-Origin-Workspace")) {
    headers.set("X-OwnEverything-Origin-Workspace", organizationId);
  }
  if (correlationId && !headers.has("X-OwnEverything-Correlation-Id")) {
    headers.set("X-OwnEverything-Correlation-Id", correlationId);
  }
}

/**
 * Reads an HTTP response stream strictly capped at `maxBytes`.
 * Cancels the stream immediately and throws `ResponseSizeLimitError` if the
 * limit is exceeded.
 */
export async function readBoundedResponseBody(
  response: Response,
  maxBytes: number,
): Promise<Buffer> {
  const effectiveMax = Math.max(
    1,
    Math.min(Math.floor(maxBytes), MAX_EXTERNAL_RESPONSE_BYTES),
  );

  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > effectiveMax) {
      await response.body?.cancel().catch(() => {});
      throw new ResponseSizeLimitError(effectiveMax);
    }
  }

  if (!response.body) {
    return Buffer.alloc(0);
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > effectiveMax) {
        await reader.cancel().catch(() => {});
        throw new ResponseSizeLimitError(effectiveMax);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  return Buffer.concat(chunks, totalBytes);
}

/** Reads a small bounded snippet from an error response body for diagnostics. */
export async function readErrorSnippet(
  response: Response,
  maxBytes: number = MAX_ERROR_SNIPPET_BYTES,
): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      const remaining = maxBytes - totalBytes;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        totalBytes += remaining;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch {
    // Ignore stream errors when extracting an error snippet.
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, totalBytes).toString("utf8").trim();
}

/** Creates an AbortSignal combining an optional caller signal and a bounded timeout. */
export function buildBoundedSignal(
  timeoutMs: number | undefined,
  callerSignal?: AbortSignal,
): AbortSignal {
  const effectiveTimeout = Math.max(
    1,
    Math.min(
      timeoutMs ?? DEFAULT_HTTP_TOOL_TIMEOUT_MS,
      MAX_HTTP_TOOL_TIMEOUT_MS,
    ),
  );
  const timeoutSignal = AbortSignal.timeout(effectiveTimeout);
  return callerSignal
    ? AbortSignal.any([callerSignal, timeoutSignal])
    : timeoutSignal;
}

/**
 * Classifies whether a `safeOutboundFetch` error is guaranteed pre-send
 * (SSRF/URL syntax/DNS resolution/redirect block) vs an ambiguous transport
 * or timeout error.
 */
export function isPreSendOrPolicyFetchError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message;
  if (
    msg.includes("Outbound URL") ||
    msg.includes("Disallowed outbound") ||
    msg.includes("Blocked outbound") ||
    msg.includes("Blocked loopback") ||
    msg.includes("HTTPS is required for outbound URLs") ||
    msg.includes("Unable to resolve outbound host") ||
    msg.includes("No DNS records found for outbound host") ||
    msg.includes("Outbound request redirect blocked") ||
    msg.includes("redirect")
  ) {
    return true;
  }
  return false;
}

function renderLinkString(
  template: string | undefined,
  scope: TemplateScope,
): string | undefined {
  if (template === undefined) return undefined;
  const trimmed = template.trim();
  if (!trimmed) return undefined;

  // Support both `{{response.id}}` templates and direct `response.id` / `input.targetId` paths.
  if (PLACEHOLDER_GLOBAL_RE.test(trimmed)) {
    PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
    const singleMatch = SINGLE_PLACEHOLDER_RE.exec(trimmed);
    if (singleMatch) {
      const resolved = resolveTemplateExpr(singleMatch[1]!, {
        ...scope,
        allowSecrets: false,
      });
      if (resolved === undefined || resolved === null) return undefined;
      const str = toPrimitiveString(resolved, singleMatch[1]!).trim();
      return str.length > 0 ? str : undefined;
    }
    let hasMissing = false;
    const rendered = trimmed.replace(
      PLACEHOLDER_GLOBAL_RE,
      (_match, rawExpr: string) => {
        const resolved = resolveTemplateExpr(rawExpr.trim(), {
          ...scope,
          allowSecrets: false,
        });
        if (resolved === undefined || resolved === null) {
          hasMissing = true;
          return "";
        }
        return toPrimitiveString(resolved, rawExpr.trim());
      },
    );
    if (hasMissing) return undefined;
    const out = rendered.trim();
    return out.length > 0 ? out : undefined;
  }

  if (
    trimmed.startsWith("response.") ||
    trimmed.startsWith("input.") ||
    trimmed.startsWith("config.")
  ) {
    const resolved = resolveTemplateExpr(trimmed, {
      ...scope,
      allowSecrets: false,
    });
    if (resolved === undefined || resolved === null) return undefined;
    const str = toPrimitiveString(resolved, trimmed).trim();
    return str.length > 0 ? str : undefined;
  }

  return trimmed;
}

function pickInputString(
  input: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const raw = ownRecordValue(input, key);
    if (typeof raw === "string" && raw.trim().length > 0) {
      return raw.trim();
    }
  }
  return undefined;
}

function sanitizeDeepLinkUrl(
  raw: string | undefined,
  baseUrl: string | null,
): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const resolved = trimmed.startsWith("/") && baseUrl
      ? resolveSafeOriginUrl(baseUrl, trimmed)
      : new URL(trimmed);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }
    return resolved.toString().slice(0, 1000);
  } catch {
    return null;
  }
}

function extractExternalLinkPayload(params: {
  readonly spec: ExternalToolLinkSpec | undefined;
  readonly input: Record<string, unknown>;
  readonly response: unknown;
  readonly config: Record<string, WorkspaceAppConfigValue>;
  readonly baseUrl: string | null;
  readonly appSlug: string;
  readonly toolName: string;
  readonly scrubList: readonly string[];
}): ExternalToolExternalLinkPayload | null {
  const { spec, input, response, config, baseUrl, appSlug, toolName, scrubList } =
    params;
  if (!spec) return null;

  const scope: TemplateScope = {
    input,
    config,
    response,
    baseUrl,
    allowSecrets: false,
  };

  try {
    const moduleName =
      renderLinkString(spec.module, scope) ??
      pickInputString(input, ["targetModule", "recordModule", "module"]);
    const recordType =
      renderLinkString(spec.recordType, scope) ??
      pickInputString(input, ["targetType", "recordType"]);
    const recordId =
      renderLinkString(spec.recordId, scope) ??
      pickInputString(input, ["targetId", "recordId"]);
    const externalType = renderLinkString(spec.externalType, scope);
    const externalId = renderLinkString(spec.externalId, scope);

    if (!moduleName || !recordType || !recordId || !externalType || !externalId) {
      return null;
    }

    const rawTitle =
      renderLinkString(spec.title, scope) ?? `${externalType} ${externalId}`;
    const rawStatus = renderLinkString(spec.status, scope) ?? null;
    const rawDeepLink = renderLinkString(spec.deepLinkUrl, scope);
    const deepLinkUrl = sanitizeDeepLinkUrl(rawDeepLink, baseUrl);

    const scrubbedTitle = scrubSecrets(rawTitle, scrubList).slice(0, 300);
    const scrubbedStatus =
      rawStatus !== null ? scrubSecrets(rawStatus, scrubList).slice(0, 100) : null;
    const scrubbedDeepLink =
      deepLinkUrl !== null ? scrubSecrets(deepLinkUrl, scrubList) : null;

    const metadata = scrubSecretsFromValue(
      {
        appSlug,
        toolName,
      },
      scrubList,
    ) as Record<string, unknown>;

    return {
      module: moduleName,
      recordType,
      recordId,
      externalType: scrubSecrets(externalType, scrubList).slice(0, 100),
      externalId: scrubSecrets(externalId, scrubList).slice(0, 200),
      title: scrubbedTitle,
      status: scrubbedStatus,
      ...(spec.badgeTone ? { badgeTone: spec.badgeTone } : {}),
      deepLinkUrl: scrubbedDeepLink,
      metadata,
    };
  } catch {
    return null;
  }
}

function validatePickSpec(
  pick: Record<string, string> | undefined,
): void {
  if (!pick) return;
  for (const [outKey, pathExpr] of Object.entries(pick)) {
    if (FORBIDDEN_PATH_KEYS.has(outKey)) {
      throw new Error(`Forbidden response.pick output key "${outKey}"`);
    }
    parseSafePath(pathExpr);
  }
}

function applyResponsePick(
  parsedBody: unknown,
  pick: Record<string, string> | undefined,
): unknown {
  if (!pick || Object.keys(pick).length === 0) {
    return parsedBody;
  }
  const projected: Record<string, unknown> = {};
  for (const [outKey, pathExpr] of Object.entries(pick)) {
    if (FORBIDDEN_PATH_KEYS.has(outKey)) {
      throw new Error(`Forbidden response.pick output key "${outKey}"`);
    }
    const extracted = extractSafePath(parsedBody, pathExpr);
    if (extracted !== undefined) {
      projected[outKey] = extracted;
    }
  }
  return projected;
}

function parseResponsePayload(
  buffer: Buffer,
  contentType: string | null,
  status: number,
): unknown {
  if (buffer.byteLength === 0) {
    return status === 204 || status === 205 ? { ok: true, status } : null;
  }
  const text = buffer.toString("utf8");
  const lowerType = (contentType ?? "").toLowerCase();
  if (lowerType.includes("json") || text.trimStart().startsWith("{") || text.trimStart().startsWith("[")) {
    try {
      return JSON.parse(text);
    } catch {
      if (lowerType.includes("json")) {
        throw new Error("External service returned malformed JSON");
      }
    }
  }
  return text;
}

/**
 * Executes a declarative `httpTools[]` definition from an `OpenIntegrationPackV2`
 * manifest with strict URL-encoding, origin locking, SSRF protection,
 * `redirect: "error"`, auth injection, loop-suppression headers, 64 KiB cap,
 * safe `response.pick` projection, secret scrubbing, and external link extraction.
 */
export async function executeHttpTool(
  options: ExecuteHttpToolOptions,
): Promise<ExternalToolExecutionOutcome> {
  const { context } = options;
  const manifest: OpenIntegrationPackV2 = context.manifest;
  const tool =
    options.tool ??
    context.httpTool ??
    manifest.outbound?.httpTools?.find((t) => t.name === context.tool.toolName);

  const scrubList: string[] = [
    ...Object.values(context.secrets),
    ...(options.extraSecrets ?? []).filter(
      (s): s is string => typeof s === "string" && s.length > 0,
    ),
  ];

  const scrubError = (msg: string): string =>
    scrubSecrets(msg, scrubList).slice(0, 2000);

  if (!tool) {
    return {
      outcome: "failed",
      error: scrubError(
        `Declarative HTTP tool "${context.tool.canonicalName}" was not found in manifest`,
      ),
    };
  }

  const isWrite = context.tool.riskTier !== "read";
  const maxBytes = Math.max(
    64,
    Math.min(
      options.maxResponseBytes ??
        tool.response?.maxBytes ??
        MAX_EXTERNAL_RESPONSE_BYTES,
      MAX_EXTERNAL_RESPONSE_BYTES,
    ),
  );

  // Phase 1: Pre-send validation, template rendering, origin lock, and auth injection.
  // Any error here is guaranteed pre-send -> always `outcome: "failed"`.
  let targetUrl: URL;
  const headers = new Headers();
  let serializedBody: string | undefined;

  try {
    if (!context.baseUrl) {
      throw new Error(
        `External application "${context.appSlug}" does not have a configured baseUrl`,
      );
    }

    validatePickSpec(tool.response?.pick);

    targetUrl = renderRequestPath(tool.request.path, context.baseUrl, {
      input: context.input,
      config: context.config,
    });

    applyTemplateQuery(targetUrl, tool.request.query, {
      input: context.input,
      config: context.config,
    });

    applyTemplateHeaders(headers, tool.request.headers, {
      input: context.input,
      config: context.config,
      secrets: context.secrets,
      allowSecrets: true,
    });

    injectAuth({
      authInjection: manifest.connection.authInjection,
      headers,
      url: targetUrl,
      secrets: context.secrets,
      config: context.config,
      scrubList,
    });

    attachLoopSuppressionHeaders(
      headers,
      context.organizationId,
      context.correlationId,
    );

    if (!headers.has("Accept")) {
      headers.set("Accept", "application/json");
    }

    if (
      tool.request.body !== undefined &&
      tool.request.method !== "GET" &&
      tool.request.method !== "HEAD"
    ) {
      const renderedBody = renderTemplateValue(tool.request.body, {
        input: context.input,
        config: context.config,
      });
      if (renderedBody !== undefined) {
        const contentType = headers.get("Content-Type")?.toLowerCase() ?? "";
        if (
          typeof renderedBody === "string" &&
          contentType &&
          !contentType.includes("json")
        ) {
          serializedBody = renderedBody;
        } else {
          serializedBody = JSON.stringify(renderedBody);
          if (!headers.has("Content-Type")) {
            headers.set("Content-Type", "application/json");
          }
        }
      }
    }
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Failed to build external HTTP tool request";
    return {
      outcome: "failed",
      error: scrubError(message),
    };
  }

  // Phase 2: Outbound HTTP request via safeOutboundFetch (SSRF + redirect: "error").
  const signal = buildBoundedSignal(options.timeoutMs, context.signal);
  const fetchOptions: ExternalOutboundFetchOptions = {
    useEnvAllowedPrivateHosts: true,
    ...options.outboundOptions,
  };

  let response: Response;
  try {
    response = await safeOutboundFetch(
      targetUrl.toString(),
      {
        method: tool.request.method,
        headers,
        redirect: "error",
        signal,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      },
      fetchOptions,
    );
  } catch (error) {
    const message =
      error instanceof Error ? error.message : "Outbound HTTP request failed";
    if (isPreSendOrPolicyFetchError(error)) {
      return {
        outcome: "failed",
        error: scrubError(message),
      };
    }
    return {
      outcome: isWrite ? "uncertain" : "failed",
      error: scrubError(message),
    };
  }

  // Phase 3: HTTP status classification and bounded response reading.
  if (response.status >= 400 && response.status < 500) {
    const snippet = await readErrorSnippet(response);
    const detail = snippet ? `: ${snippet}` : "";
    return {
      outcome: "failed",
      error: scrubError(
        `External HTTP tool "${context.tool.canonicalName}" failed with status ${response.status}${detail}`,
      ),
    };
  }

  if (response.status >= 500 || response.status < 200 || response.status >= 300) {
    const snippet = await readErrorSnippet(response);
    const detail = snippet ? `: ${snippet}` : "";
    return {
      outcome: isWrite ? "uncertain" : "failed",
      error: scrubError(
        `External HTTP tool "${context.tool.canonicalName}" returned HTTP ${response.status}${detail}`,
      ),
    };
  }

  let bodyBuffer: Buffer;
  try {
    bodyBuffer = await readBoundedResponseBody(response, maxBytes);
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Failed to read external HTTP tool response";
    return {
      outcome:
        isWrite && !(error instanceof ResponseSizeLimitError)
          ? "uncertain"
          : "failed",
      error: scrubError(message),
    };
  }

  try {
    const parsedBody = parseResponsePayload(
      bodyBuffer,
      response.headers.get("content-type"),
      response.status,
    );
    const projected = applyResponsePick(parsedBody, tool.response?.pick);
    const scrubbedResult = scrubSecretsFromValue(projected, scrubList);
    const externalLink = extractExternalLinkPayload({
      spec: tool.link,
      input: context.input,
      response: parsedBody,
      config: context.config,
      baseUrl: context.baseUrl,
      appSlug: context.appSlug,
      toolName: tool.name,
      scrubList,
    });

    return {
      outcome: "succeeded",
      result: scrubbedResult,
      ...(externalLink ? { externalLink } : {}),
    };
  } catch (error) {
    const message =
      error instanceof Error
        ? error.message
        : "Failed to parse external HTTP tool response";
    return {
      outcome: "failed",
      error: scrubError(message),
    };
  }
}
