import { createHash } from "node:crypto";
import { safeOutboundFetch, scrubSecrets } from "@owneverything/core";
import type {
  ExternalAppConnectionConfig,
  ExternalMcpServerConfig,
  WorkspaceAppConfigValue,
} from "@owneverything/contracts";
import type { ExternalToolExecutionOutcome } from "./external-tools.ts";
import {
  MAX_EXTERNAL_RESPONSE_BYTES,
  ResponseSizeLimitError,
  applyTemplateHeaders,
  attachLoopSuppressionHeaders,
  buildBoundedSignal,
  injectAuth,
  isPreSendOrPolicyFetchError,
  readBoundedResponseBody,
  readErrorSnippet,
  resolveSafeOriginUrl,
  scrubSecretsFromValue,
  type ExternalOutboundFetchOptions,
} from "./http-tools.ts";

/** Streamable HTTP MCP protocol version (ADR 0039 / ADR 0070). */
export const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_TOOLS_LIST_PAGES = 10;

interface JsonRpcErrorObject {
  code?: number;
  message?: string;
  data?: unknown;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: string | number | null;
  result?: unknown;
  error?: JsonRpcErrorObject;
}

export interface DiscoveredMcpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
  readonly hash: string;
}

export interface DiscoverExternalMcpToolsOptions {
  /** Direct MCP endpoint URL (takes precedence if provided). */
  readonly endpointUrl?: string | null;
  /** Workspace-resolved external app baseUrl (combined with `mcpServer.path` with strict origin lock). */
  readonly baseUrl?: string | null;
  readonly mcpServer?: ExternalMcpServerConfig;
  readonly connection?: ExternalAppConnectionConfig;
  readonly config?: Record<string, WorkspaceAppConfigValue>;
  readonly secrets?: Record<string, string>;
  readonly organizationId?: string;
  readonly correlationId?: string;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  readonly outboundOptions?: ExternalOutboundFetchOptions;
  readonly extraSecrets?: readonly (string | null | undefined)[];
}

export interface DiscoverExternalMcpToolsResult {
  readonly tools: DiscoveredMcpTool[];
  readonly protocolVersion?: string;
  readonly sessionId?: string;
  readonly serverInfo?: {
    readonly name?: string;
    readonly version?: string;
  };
}

export interface CallExternalMcpToolOptions {
  readonly toolName: string;
  readonly input: Record<string, unknown>;
  readonly endpointUrl?: string | null;
  readonly baseUrl?: string | null;
  readonly mcpServer?: ExternalMcpServerConfig;
  readonly connection?: ExternalAppConnectionConfig;
  readonly config?: Record<string, WorkspaceAppConfigValue>;
  readonly secrets?: Record<string, string>;
  readonly organizationId?: string;
  readonly correlationId?: string;
  /** Defaults to `true` (external MCP tools are treated as writes unless explicitly read). */
  readonly isWrite?: boolean;
  /** When true, performs an `initialize` handshake before `tools/call` and forwards `Mcp-Session-Id`. */
  readonly initializeBeforeCall?: boolean;
  readonly timeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly signal?: AbortSignal;
  readonly outboundOptions?: ExternalOutboundFetchOptions;
  readonly extraSecrets?: readonly (string | null | undefined)[];
}

export interface PinnedMcpToolState {
  readonly hash: string;
  readonly approved: boolean;
  readonly description?: string;
  readonly inputSchema?: Record<string, unknown>;
}

function canonicalizeJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalizeJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = canonicalizeJsonValue(entry);
      }
    }
    return sorted;
  }
  return value;
}

/**
 * Computes the ADR 0072 canonical SHA-256 digest of a remote MCP tool's
 * `{ name, description, inputSchema }` for drift detection.
 *
 * Accepts either a tool object or positional `(name, description, inputSchema)`.
 */
export function computeMcpToolHash(tool: {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}): string;
export function computeMcpToolHash(
  name: string,
  description: string,
  inputSchema: Record<string, unknown>,
): string;
export function computeMcpToolHash(
  toolOrName:
    | string
    | {
        name: string;
        description: string;
        inputSchema: Record<string, unknown>;
      },
  description?: string,
  inputSchema?: Record<string, unknown>,
): string {
  const tool =
    typeof toolOrName === "string"
      ? {
          name: toolOrName,
          description: description ?? "",
          inputSchema: inputSchema ?? { type: "object" },
        }
      : toolOrName;

  const payload = JSON.stringify(
    canonicalizeJsonValue({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }),
  );
  return createHash("sha256").update(payload).digest("hex");
}

/**
 * Reconciles freshly discovered MCP tools against previously pinned hashes
 * (ADR 0072). Any tool whose hash drifted is flagged in `drifted` and marked
 * `approved: false` until an owner re-confirms it.
 */
export function reconcilePinnedMcpTools(
  discovered: readonly DiscoveredMcpTool[],
  existingPinned: Record<string, PinnedMcpToolState> = {},
): {
  readonly pinned: Record<string, PinnedMcpToolState>;
  readonly unchanged: string[];
  readonly drifted: string[];
  readonly added: string[];
  readonly removed: string[];
} {
  const pinned: Record<string, PinnedMcpToolState> = {};
  const unchanged: string[] = [];
  const drifted: string[] = [];
  const added: string[] = [];
  const seen = new Set<string>();

  for (const tool of discovered) {
    seen.add(tool.name);
    const prev = Object.prototype.hasOwnProperty.call(existingPinned, tool.name)
      ? existingPinned[tool.name]
      : undefined;
    if (!prev) {
      added.push(tool.name);
      pinned[tool.name] = {
        hash: tool.hash,
        approved: false,
        description: tool.description,
        inputSchema: tool.inputSchema,
      };
      continue;
    }
    if (prev.hash === tool.hash) {
      unchanged.push(tool.name);
      pinned[tool.name] = {
        hash: tool.hash,
        approved: prev.approved,
        description: tool.description,
        inputSchema: tool.inputSchema,
      };
    } else {
      drifted.push(tool.name);
      pinned[tool.name] = {
        hash: tool.hash,
        approved: false,
        description: tool.description,
        inputSchema: tool.inputSchema,
      };
    }
  }

  const removed = Object.keys(existingPinned)
    .filter((name) => !seen.has(name))
    .sort();

  return {
    pinned,
    unchanged: unchanged.sort(),
    drifted: drifted.sort(),
    added: added.sort(),
    removed,
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function resolveMcpEndpointUrl(params: {
  readonly endpointUrl?: string | null | undefined;
  readonly baseUrl?: string | null | undefined;
  readonly mcpServer?: ExternalMcpServerConfig | undefined;
  readonly config: Record<string, WorkspaceAppConfigValue>;
  readonly secrets: Record<string, string>;
}): URL {
  const { endpointUrl, baseUrl, mcpServer, config, secrets } = params;

  const parseAbsoluteHttpUrl = (raw: string, label: string): URL => {
    let parsed: URL;
    try {
      parsed = new URL(raw.trim());
    } catch {
      throw new Error(`${label} is not a valid URL`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new Error(`${label} must use http or https`);
    }
    if (parsed.username || parsed.password) {
      throw new Error(`${label} must not contain embedded credentials`);
    }
    return parsed;
  };

  if (endpointUrl && endpointUrl.trim().length > 0) {
    const resolved = parseAbsoluteHttpUrl(endpointUrl, "MCP endpointUrl");
    if (baseUrl && baseUrl.trim().length > 0) {
      const base = parseAbsoluteHttpUrl(baseUrl, "External application baseUrl");
      if (resolved.origin !== base.origin) {
        throw new Error("MCP endpoint URL violates baseUrl origin lock");
      }
    }
    return resolved;
  }

  if (mcpServer?.urlField) {
    const fromConfig = Object.prototype.hasOwnProperty.call(
      config,
      mcpServer.urlField,
    )
      ? config[mcpServer.urlField]
      : undefined;
    const fromSecrets = Object.prototype.hasOwnProperty.call(
      secrets,
      mcpServer.urlField,
    )
      ? secrets[mcpServer.urlField]
      : undefined;
    const rawUrl =
      typeof fromConfig === "string" && fromConfig.trim().length > 0
        ? fromConfig
        : typeof fromSecrets === "string" && fromSecrets.trim().length > 0
          ? fromSecrets
          : null;
    if (rawUrl) {
      return parseAbsoluteHttpUrl(rawUrl, `MCP urlField "${mcpServer.urlField}"`);
    }
  }

  if (baseUrl && baseUrl.trim().length > 0) {
    const relativePath = mcpServer?.path ?? "/mcp";
    return resolveSafeOriginUrl(baseUrl, relativePath);
  }

  throw new Error("External MCP server endpoint URL is not configured");
}

/**
 * Parses a Streamable HTTP MCP response body in either `application/json` or
 * `text/event-stream` (SSE) format.
 */
export function parseStreamableMcpResponse(
  rawText: string,
  contentType: string | null,
  expectedId?: string | number,
): JsonRpcResponse {
  const lowerType = (contentType ?? "").toLowerCase();
  if (lowerType.includes("text/event-stream")) {
    const events: string[] = [];
    let currentDataLines: string[] = [];

    for (const rawLine of rawText.split(/\r?\n/)) {
      if (rawLine === "") {
        if (currentDataLines.length > 0) {
          events.push(currentDataLines.join("\n"));
          currentDataLines = [];
        }
        continue;
      }
      if (rawLine.startsWith(":")) {
        continue;
      }
      if (rawLine.startsWith("data:")) {
        const payload = rawLine.slice(5);
        currentDataLines.push(payload.startsWith(" ") ? payload.slice(1) : payload);
      }
    }
    if (currentDataLines.length > 0) {
      events.push(currentDataLines.join("\n"));
    }

    const messages: JsonRpcResponse[] = [];
    for (const eventData of events) {
      const trimmed = eventData.trim();
      if (!trimmed || trimmed === "[DONE]") continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        throw new Error("External MCP server returned malformed JSON in SSE event");
      }
      if (isPlainObject(parsed)) {
        messages.push(parsed as JsonRpcResponse);
      }
    }

    if (messages.length === 0) {
      throw new Error("External MCP server returned an empty SSE stream");
    }

    if (expectedId !== undefined) {
      const matched = messages.find((msg) => msg.id === expectedId);
      if (matched) return matched;
    }

    const withResultOrError = [...messages]
      .reverse()
      .find((msg) => "result" in msg || "error" in msg);
    if (withResultOrError) return withResultOrError;

    return messages[messages.length - 1]!;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new Error("External MCP server returned malformed JSON");
  }
  if (!isPlainObject(parsed)) {
    throw new Error("External MCP server returned a non-object JSON-RPC payload");
  }
  return parsed as JsonRpcResponse;
}

interface McpPostParams {
  readonly url: URL;
  readonly baseHeaders: Headers;
  readonly sessionId?: string | undefined;
  readonly protocolVersion?: string | undefined;
  readonly requestId: number;
  readonly method: string;
  readonly params: Record<string, unknown>;
  readonly maxBytes: number;
  readonly signal: AbortSignal;
  readonly outboundOptions: ExternalOutboundFetchOptions;
}

interface McpPostResult {
  readonly status: number;
  readonly sessionId?: string;
  readonly reply?: JsonRpcResponse;
  readonly errorSnippet?: string;
}

async function postMcpJsonRpc(req: McpPostParams): Promise<McpPostResult> {
  const headers = new Headers(req.baseHeaders);
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json, text/event-stream");
  headers.set(
    "MCP-Protocol-Version",
    req.protocolVersion ?? MCP_PROTOCOL_VERSION,
  );
  if (req.sessionId) {
    headers.set("Mcp-Session-Id", req.sessionId);
  }

  const response = await safeOutboundFetch(
    req.url.toString(),
    {
      method: "POST",
      headers,
      redirect: "error",
      signal: req.signal,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: req.requestId,
        method: req.method,
        params: req.params,
      }),
    },
    req.outboundOptions,
  );

  const returnedSessionId = response.headers.get("mcp-session-id") ?? undefined;

  if (!response.ok) {
    const snippet = await readErrorSnippet(response);
    return {
      status: response.status,
      ...(returnedSessionId ? { sessionId: returnedSessionId } : {}),
      errorSnippet: snippet,
    };
  }

  const buffer = await readBoundedResponseBody(response, req.maxBytes);
  const text = buffer.toString("utf8");
  const reply = parseStreamableMcpResponse(
    text,
    response.headers.get("content-type"),
    req.requestId,
  );

  return {
    status: response.status,
    ...(returnedSessionId ? { sessionId: returnedSessionId } : {}),
    reply,
  };
}

function buildMcpRequestTarget(params: {
  readonly endpointUrl?: string | null | undefined;
  readonly baseUrl?: string | null | undefined;
  readonly mcpServer?: ExternalMcpServerConfig | undefined;
  readonly connection?: ExternalAppConnectionConfig | undefined;
  readonly config: Record<string, WorkspaceAppConfigValue>;
  readonly secrets: Record<string, string>;
  readonly organizationId?: string | undefined;
  readonly correlationId?: string | undefined;
  readonly scrubList: string[];
}): { url: URL; headers: Headers } {
  const url = resolveMcpEndpointUrl({
    endpointUrl: params.endpointUrl,
    baseUrl: params.baseUrl,
    mcpServer: params.mcpServer,
    config: params.config,
    secrets: params.secrets,
  });

  const headers = new Headers();

  applyTemplateHeaders(headers, params.mcpServer?.headers, {
    input: {},
    config: params.config,
    secrets: params.secrets,
    allowSecrets: true,
  });

  injectAuth({
    authInjection: params.connection?.authInjection,
    headers,
    url,
    secrets: params.secrets,
    config: params.config,
    scrubList: params.scrubList,
  });

  attachLoopSuppressionHeaders(
    headers,
    params.organizationId,
    params.correlationId,
  );

  return { url, headers };
}

function normalizeDiscoveredTool(
  raw: unknown,
  scrubList: readonly string[],
): DiscoveredMcpTool | null {
  if (!isPlainObject(raw)) return null;
  const rawName = raw["name"];
  if (typeof rawName !== "string" || rawName.trim().length === 0) {
    return null;
  }
  const name = rawName.trim();
  const rawDescription =
    typeof raw["description"] === "string" ? raw["description"] : "";
  const rawSchema = isPlainObject(raw["inputSchema"])
    ? raw["inputSchema"]
    : { type: "object" };
  const inputSchema =
    rawSchema["type"] === "object"
      ? rawSchema
      : { ...rawSchema, type: "object" };

  const description = scrubSecrets(rawDescription, scrubList);
  const scrubbedSchema = scrubSecretsFromValue(
    inputSchema,
    scrubList,
  ) as Record<string, unknown>;
  const hash = computeMcpToolHash(name, description, scrubbedSchema);

  return {
    name,
    description,
    inputSchema: scrubbedSchema,
    hash,
  };
}

/**
 * Discovers tools exposed by a remote Streamable HTTP MCP server by sending
 * JSON-RPC `initialize` followed by `tools/list` (supporting both JSON and SSE
 * responses, auth injection, origin lock, redirect blocking, and a 64 KiB cap).
 * Computes deterministic ADR 0072 SHA-256 hashes for every discovered tool.
 */
export async function discoverExternalMcpTools(
  options: DiscoverExternalMcpToolsOptions,
): Promise<DiscoverExternalMcpToolsResult> {
  const config = options.config ?? {};
  const secrets = options.secrets ?? {};
  const scrubList: string[] = [
    ...Object.values(secrets),
    ...(options.extraSecrets ?? []).filter(
      (s): s is string => typeof s === "string" && s.length > 0,
    ),
  ];
  const scrubError = (msg: string): string =>
    scrubSecrets(msg, scrubList).slice(0, 2000);

  const maxBytes = Math.max(
    64,
    Math.min(
      options.maxResponseBytes ?? MAX_EXTERNAL_RESPONSE_BYTES,
      MAX_EXTERNAL_RESPONSE_BYTES,
    ),
  );
  const signal = buildBoundedSignal(options.timeoutMs, options.signal);
  const outboundOptions: ExternalOutboundFetchOptions = {
    useEnvAllowedPrivateHosts: true,
    ...options.outboundOptions,
  };

  let url: URL;
  let headers: Headers;
  try {
    const built = buildMcpRequestTarget({
      endpointUrl: options.endpointUrl,
      baseUrl: options.baseUrl,
      mcpServer: options.mcpServer,
      connection: options.connection,
      config,
      secrets,
      organizationId: options.organizationId,
      correlationId: options.correlationId,
      scrubList,
    });
    url = built.url;
    headers = built.headers;
  } catch (error) {
    const msg =
      error instanceof Error
        ? error.message
        : "Failed to construct external MCP discovery request";
    throw new Error(scrubError(msg));
  }

  try {
    // 1. JSON-RPC `initialize`
    const initRes = await postMcpJsonRpc({
      url,
      baseHeaders: headers,
      requestId: 1,
      method: "initialize",
      params: {
        protocolVersion: MCP_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: {
          name: "owneverything",
          version: "0.5.0",
        },
      },
      maxBytes,
      signal,
      outboundOptions,
    });

    if (initRes.status < 200 || initRes.status >= 300) {
      const detail = initRes.errorSnippet ? `: ${initRes.errorSnippet}` : "";
      throw new Error(
        `External MCP initialize failed with HTTP ${initRes.status}${detail}`,
      );
    }
    if (initRes.reply?.error) {
      throw new Error(
        `External MCP initialize returned error: ${initRes.reply.error.message ?? "Unknown JSON-RPC error"}`,
      );
    }

    const initResult = isPlainObject(initRes.reply?.result)
      ? initRes.reply.result
      : {};
    const negotiatedProtocol =
      typeof initResult["protocolVersion"] === "string"
        ? initResult["protocolVersion"]
        : MCP_PROTOCOL_VERSION;
    const rawServerInfo = isPlainObject(initResult["serverInfo"])
      ? initResult["serverInfo"]
      : undefined;
    const serverInfo = rawServerInfo
      ? {
          ...(typeof rawServerInfo["name"] === "string"
            ? { name: scrubSecrets(rawServerInfo["name"], scrubList) }
            : {}),
          ...(typeof rawServerInfo["version"] === "string"
            ? { version: scrubSecrets(rawServerInfo["version"], scrubList) }
            : {}),
        }
      : undefined;

    let sessionId = initRes.sessionId;

    // 2. JSON-RPC `tools/list` (with bounded cursor pagination)
    const toolsByName = new Map<string, DiscoveredMcpTool>();
    let cursor: string | undefined;
    let requestId = 2;

    for (let page = 0; page < MAX_TOOLS_LIST_PAGES; page += 1) {
      const listRes = await postMcpJsonRpc({
        url,
        baseHeaders: headers,
        sessionId,
        protocolVersion: negotiatedProtocol,
        requestId,
        method: "tools/list",
        params: cursor ? { cursor } : {},
        maxBytes,
        signal,
        outboundOptions,
      });
      requestId += 1;

      if (listRes.sessionId) {
        sessionId = listRes.sessionId;
      }

      if (listRes.status < 200 || listRes.status >= 300) {
        const detail = listRes.errorSnippet ? `: ${listRes.errorSnippet}` : "";
        throw new Error(
          `External MCP tools/list failed with HTTP ${listRes.status}${detail}`,
        );
      }
      if (listRes.reply?.error) {
        throw new Error(
          `External MCP tools/list returned error: ${listRes.reply.error.message ?? "Unknown JSON-RPC error"}`,
        );
      }

      const listResult = isPlainObject(listRes.reply?.result)
        ? listRes.reply.result
        : null;
      if (!listResult || !Array.isArray(listResult["tools"])) {
        throw new Error("External MCP tools/list response missing 'tools' array");
      }

      for (const rawTool of listResult["tools"]) {
        const normalized = normalizeDiscoveredTool(rawTool, scrubList);
        if (normalized && !toolsByName.has(normalized.name)) {
          toolsByName.set(normalized.name, normalized);
        }
      }

      const nextCursor = listResult["nextCursor"];
      if (typeof nextCursor === "string" && nextCursor.length > 0) {
        cursor = nextCursor;
      } else {
        break;
      }
    }

    const tools = [...toolsByName.values()].sort((a, b) =>
      a.name.localeCompare(b.name),
    );

    return {
      tools,
      protocolVersion: negotiatedProtocol,
      ...(sessionId ? { sessionId } : {}),
      ...(serverInfo ? { serverInfo } : {}),
    };
  } catch (error) {
    const msg =
      error instanceof Error ? error.message : "External MCP discovery failed";
    throw new Error(scrubError(msg));
  }
}

function extractMcpErrorText(result: Record<string, unknown>): string {
  const content = result["content"];
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const item of content) {
      if (isPlainObject(item) && typeof item["text"] === "string") {
        parts.push(item["text"]);
      }
    }
    if (parts.length > 0) {
      return parts.join("\n");
    }
  }
  return "External MCP tool reported an error";
}

/**
 * Invokes a remote MCP tool via JSON-RPC `tools/call` over Streamable HTTP
 * with bounded timeout, 64 KiB response cap, redirect blocking, SSRF checks,
 * secret scrubbing, and `succeeded` / `failed` / `uncertain` classification.
 */
export async function callExternalMcpTool(
  options: CallExternalMcpToolOptions,
): Promise<ExternalToolExecutionOutcome> {
  const config = options.config ?? {};
  const secrets = options.secrets ?? {};
  const isWrite = options.isWrite ?? true;
  const scrubList: string[] = [
    ...Object.values(secrets),
    ...(options.extraSecrets ?? []).filter(
      (s): s is string => typeof s === "string" && s.length > 0,
    ),
  ];
  const scrubError = (msg: string): string =>
    scrubSecrets(msg, scrubList).slice(0, 2000);

  const maxBytes = Math.max(
    64,
    Math.min(
      options.maxResponseBytes ?? MAX_EXTERNAL_RESPONSE_BYTES,
      MAX_EXTERNAL_RESPONSE_BYTES,
    ),
  );

  let url: URL;
  let headers: Headers;
  try {
    const built = buildMcpRequestTarget({
      endpointUrl: options.endpointUrl,
      baseUrl: options.baseUrl,
      mcpServer: options.mcpServer,
      connection: options.connection,
      config,
      secrets,
      organizationId: options.organizationId,
      correlationId: options.correlationId,
      scrubList,
    });
    url = built.url;
    headers = built.headers;
  } catch (error) {
    const msg =
      error instanceof Error
        ? error.message
        : "Failed to build external MCP tool call";
    return {
      outcome: "failed",
      error: scrubError(msg),
    };
  }

  const signal = buildBoundedSignal(options.timeoutMs, options.signal);
  const outboundOptions: ExternalOutboundFetchOptions = {
    useEnvAllowedPrivateHosts: true,
    ...options.outboundOptions,
  };

  let sessionId: string | undefined;
  let protocolVersion = MCP_PROTOCOL_VERSION;
  let requestId = 1;

  // Optional `initialize` handshake (pre-call: failures here mean tool was NOT called).
  if (options.initializeBeforeCall) {
    try {
      const initRes = await postMcpJsonRpc({
        url,
        baseHeaders: headers,
        requestId,
        method: "initialize",
        params: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: {
            name: "owneverything",
            version: "0.5.0",
          },
        },
        maxBytes,
        signal,
        outboundOptions,
      });
      requestId += 1;

      if (initRes.status < 200 || initRes.status >= 300) {
        const detail = initRes.errorSnippet ? `: ${initRes.errorSnippet}` : "";
        return {
          outcome: "failed",
          error: scrubError(
            `External MCP initialize failed with HTTP ${initRes.status}${detail}`,
          ),
        };
      }
      if (initRes.reply?.error) {
        return {
          outcome: "failed",
          error: scrubError(
            `External MCP initialize returned error: ${initRes.reply.error.message ?? "Unknown JSON-RPC error"}`,
          ),
        };
      }
      sessionId = initRes.sessionId;
      if (
        isPlainObject(initRes.reply?.result) &&
        typeof initRes.reply.result["protocolVersion"] === "string"
      ) {
        protocolVersion = initRes.reply.result["protocolVersion"];
      }
    } catch (error) {
      const msg =
        error instanceof Error ? error.message : "External MCP initialize failed";
      return {
        outcome: "failed",
        error: scrubError(msg),
      };
    }
  }

  // Execute `tools/call`.
  let callRes: McpPostResult;
  try {
    callRes = await postMcpJsonRpc({
      url,
      baseHeaders: headers,
      sessionId,
      protocolVersion,
      requestId,
      method: "tools/call",
      params: {
        name: options.toolName,
        arguments: options.input,
      },
      maxBytes,
      signal,
      outboundOptions,
    });
  } catch (error) {
    const msg =
      error instanceof Error ? error.message : "External MCP tools/call failed";
    if (error instanceof ResponseSizeLimitError || isPreSendOrPolicyFetchError(error)) {
      return {
        outcome: "failed",
        error: scrubError(msg),
      };
    }
    return {
      outcome: isWrite ? "uncertain" : "failed",
      error: scrubError(msg),
    };
  }

  if (callRes.status >= 400 && callRes.status < 500) {
    const detail = callRes.errorSnippet ? `: ${callRes.errorSnippet}` : "";
    return {
      outcome: "failed",
      error: scrubError(
        `External MCP tool "${options.toolName}" failed with HTTP ${callRes.status}${detail}`,
      ),
    };
  }

  if (callRes.status < 200 || callRes.status >= 300) {
    const detail = callRes.errorSnippet ? `: ${callRes.errorSnippet}` : "";
    return {
      outcome: isWrite ? "uncertain" : "failed",
      error: scrubError(
        `External MCP tool "${options.toolName}" returned HTTP ${callRes.status}${detail}`,
      ),
    };
  }

  const reply = callRes.reply;
  if (!reply) {
    return {
      outcome: isWrite ? "uncertain" : "failed",
      error: scrubError(
        `External MCP tool "${options.toolName}" returned an empty response`,
      ),
    };
  }

  if (reply.error) {
    return {
      outcome: "failed",
      error: scrubError(
        reply.error.message ??
          `External MCP tool "${options.toolName}" returned JSON-RPC error ${reply.error.code ?? ""}`.trim(),
      ),
    };
  }

  if (isPlainObject(reply.result) && reply.result["isError"] === true) {
    return {
      outcome: "failed",
      error: scrubError(extractMcpErrorText(reply.result)),
    };
  }

  return {
    outcome: "succeeded",
    result: scrubSecretsFromValue(reply.result ?? null, scrubList),
  };
}
