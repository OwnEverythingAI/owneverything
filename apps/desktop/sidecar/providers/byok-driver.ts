import { randomUUID } from "node:crypto";
import {
  type HostReadBinaryAttachment,
  appendHostInlinedAttachmentsToPrompt,
  prepareHostReadAttachments,
  resolveThreadAttachmentsRoot,
} from "./codex-driver.ts";
import type { SessionPool } from "./session-pool.ts";
import type {
  ByokProviderId,
  DriverCapabilities,
  DriverErrorCode,
  DriverHealth,
  DriverInteractionResolution,
  DriverModelOption,
  DriverReasoningEffortOption,
  DriverSessionEvent,
  DriverTurnInput,
  ProviderDiscoveryResult,
  ProviderDriver,
  ProviderSessionHandle,
  ProviderUsageSnapshot,
  ProviderUsageWindow,
  StartDriverSessionParams,
} from "./types.ts";

export const MAX_BYOK_TOOL_ROUNDS = 16;

export const BYOK_PROVIDER_IDS: readonly ByokProviderId[] = [
  "anthropic",
  "openai",
  "google",
];

interface CatalogModelDef {
  readonly id: string;
  readonly provider: ByokProviderId;
  readonly label: string;
  readonly description: string;
  readonly isDefault?: boolean;
  readonly supportsEffort?: boolean;
  readonly supportedReasoningEfforts?: readonly DriverReasoningEffortOption[];
  readonly defaultReasoningEffort?: string | null;
}

export const DEFAULT_BYOK_MODEL_CATALOG: readonly CatalogModelDef[] = [
  {
    id: "anthropic:claude-sonnet-4-5",
    provider: "anthropic",
    label: "Claude Sonnet 4.5 (Anthropic API)",
    description: "Balanced Anthropic API model for general workspace tasks",
    isDefault: true,
    supportsEffort: false,
  },
  {
    id: "anthropic:claude-opus-4-1",
    provider: "anthropic",
    label: "Claude Opus 4.1 (Anthropic API)",
    description: "High-capability Anthropic API model for complex analysis",
    supportsEffort: false,
  },
  {
    id: "openai:gpt-4.1",
    provider: "openai",
    label: "GPT-4.1 (OpenAI API)",
    description: "Flagship OpenAI API model with strong tool calling",
    supportsEffort: false,
  },
  {
    id: "openai:o4-mini",
    provider: "openai",
    label: "o4-mini (OpenAI API)",
    description: "Fast reasoning OpenAI API model",
    supportsEffort: false,
  },
  {
    id: "google:gemini-2.5-pro",
    provider: "google",
    label: "Gemini 2.5 Pro (Google API)",
    description: "Google Gemini Pro via direct API key",
    supportsEffort: false,
  },
  {
    id: "google:gemini-2.5-flash",
    provider: "google",
    label: "Gemini 2.5 Flash (Google API)",
    description: "Fast Google Gemini Flash via direct API key",
    supportsEffort: false,
  },
];

const DEFAULT_SYSTEM_PROMPT =
  "You are OwnEverything's desktop AI assistant operating in an isolated business workspace. " +
  "Use only the connected OwnEverything workspace tools exposed to you when external data or actions are needed. " +
  "Never claim to have local shell or filesystem access.";

const GEMINI_MODEL_SEGMENT_RE = /^[a-zA-Z0-9._:-]+$/;

export type ByokFetchFn = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface ByokDriverOptions {
  readonly sessionPool?: SessionPool;
  readonly workspaceConnectionId?: string;
  readonly fetchFn?: ByokFetchFn;
  readonly anthropicBaseUrl?: string;
  readonly openaiBaseUrl?: string;
  readonly googleBaseUrl?: string;
  readonly initialCredentials?: Partial<Record<ByokProviderId, string | null>>;
}

interface CanonicalToolCall {
  readonly id: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
  readonly thoughtSignature?: string;
}

interface CanonicalToolResult {
  readonly toolCallId: string;
  readonly name: string;
  readonly content: string;
  readonly isError: boolean;
}

type CanonicalHistoryItem =
  | {
      readonly role: "user";
      readonly text: string;
      readonly binaryAttachments?: readonly HostReadBinaryAttachment[];
    }
  | {
      readonly role: "assistant";
      readonly text: string;
      readonly toolCalls?: readonly CanonicalToolCall[];
    }
  | {
      readonly role: "tool_results";
      readonly results: readonly CanonicalToolResult[];
    };

interface McpToolDef {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

interface VendorTurnResult {
  readonly text: string;
  readonly toolCalls: readonly CanonicalToolCall[];
  readonly usage?: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly cachedInputTokens?: number;
  };
}

interface ByokLiveSession {
  readonly sessionId: string;
  readonly remoteSessionId: string;
  readonly history: CanonicalHistoryItem[];
  currentModel: string | null;
  gatewayUrl: string | null;
  gatewayToken: string | null;
  pendingFallbackSummary: string | null;
  closed: boolean;
}

function makeByokError(
  code: DriverErrorCode,
  message: string,
  rateLimitResetAt?: string | null,
): Error & { code: DriverErrorCode; rateLimitResetAt?: string | null } {
  const err = new Error(message) as Error & {
    code: DriverErrorCode;
    rateLimitResetAt?: string | null;
  };
  err.code = code;
  if (rateLimitResetAt !== undefined) {
    err.rateLimitResetAt = rateLimitResetAt;
  }
  return err;
}

export function redactExactKnownSecrets(
  raw: string,
  knownSecrets: Iterable<string> = [],
): string {
  let out = raw;
  for (const secret of knownSecrets) {
    const trimmed = secret.trim();
    if (trimmed.length >= 4 && out.includes(trimmed)) {
      out = out.split(trimmed).join("[REDACTED]");
    }
  }
  return out;
}

export function sanitizeByokSecrets(
  raw: string,
  knownSecrets: Iterable<string> = [],
): string {
  let out = redactExactKnownSecrets(raw, knownSecrets);
  out = out.replace(
    /((?:x-api-key|x-goog-api-key|authorization)\s*[:=]\s*)(?:bearer\s+)?[^\s,;'"`]+/gi,
    "$1[REDACTED]",
  );
  out = out.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, "Bearer [REDACTED]");
  out = out.replace(/\bsk-ant-[A-Za-z0-9_-]{6,}/g, "[REDACTED]");
  out = out.replace(/\bsk-[A-Za-z0-9_-]{12,}/g, "[REDACTED]");
  out = out.replace(/\bAIza[A-Za-z0-9_-]{12,}/g, "[REDACTED]");
  out = out.replace(/([?&]key=)[^&\s]+/gi, "$1[REDACTED]");
  return out;
}

export function isByokProviderId(raw: string): raw is ByokProviderId {
  return raw === "anthropic" || raw === "openai" || raw === "google";
}

export function resolveByokModel(
  rawModel: string | null | undefined,
  configuredProviders: readonly ByokProviderId[],
): { readonly provider: ByokProviderId; readonly modelId: string } {
  const trimmed = typeof rawModel === "string" ? rawModel.trim() : "";
  if (!trimmed) {
    const first = configuredProviders[0];
    if (!first) {
      throw makeByokError(
        "UNAUTHENTICATED",
        "No BYOK API key is configured. Add an Anthropic, OpenAI, or Google key in Settings.",
      );
    }
    const def = DEFAULT_BYOK_MODEL_CATALOG.find((m) => m.provider === first)!;
    const colonIdx = def.id.indexOf(":");
    return {
      provider: first,
      modelId: def.id.slice(colonIdx + 1),
    };
  }

  if (/[\s?#\0]/.test(trimmed) || trimmed.includes("..")) {
    throw makeByokError("PROTOCOL_ERROR", "Invalid BYOK model identifier");
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx > 0) {
    const prefix = trimmed.slice(0, colonIdx).toLowerCase();
    const modelId = trimmed.slice(colonIdx + 1).trim();
    if (!isByokProviderId(prefix) || !modelId) {
      throw makeByokError(
        "PROTOCOL_ERROR",
        `Unsupported BYOK provider prefix in model '${trimmed}'`,
      );
    }
    return { provider: prefix, modelId };
  }

  const lower = trimmed.toLowerCase();
  if (lower.startsWith("claude-")) {
    return { provider: "anthropic", modelId: trimmed };
  }
  if (
    lower.startsWith("gpt-") ||
    lower.startsWith("o1") ||
    lower.startsWith("o3") ||
    lower.startsWith("o4")
  ) {
    return { provider: "openai", modelId: trimmed };
  }
  if (lower.startsWith("gemini-")) {
    return { provider: "google", modelId: trimmed };
  }

  const first = configuredProviders[0];
  if (first) {
    return { provider: first, modelId: trimmed };
  }
  throw makeByokError(
    "UNAUTHENTICATED",
    "No BYOK API key is configured. Add an Anthropic, OpenAI, or Google key in Settings.",
  );
}

const GEMINI_UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "additionalProperties",
  "$id",
  "$defs",
  "definitions",
  "default",
  "examples",
  "$comment",
]);

export function sanitizeGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    return { type: "object", properties: {} };
  }

  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(visit);
    }
    if (!node || typeof node !== "object") {
      return node;
    }

    const src = node as Record<string, unknown>;
    const out: Record<string, unknown> = {};

    for (const [key, val] of Object.entries(src)) {
      if (GEMINI_UNSUPPORTED_SCHEMA_KEYS.has(key)) {
        continue;
      }

      if (key === "const") {
        out["enum"] = [val];
        if (out["type"] === undefined) {
          if (typeof val === "string") out["type"] = "string";
          else if (typeof val === "number") out["type"] = "number";
          else if (typeof val === "boolean") out["type"] = "boolean";
        }
        continue;
      }

      if ((key === "anyOf" || key === "oneOf") && Array.isArray(val)) {
        const nonNull = val.filter(
          (v) =>
            !(
              v &&
              typeof v === "object" &&
              (v as Record<string, unknown>)["type"] === "null"
            ),
        );
        const hasNull = nonNull.length < val.length;
        if (nonNull.length === 1) {
          const flattened = visit(nonNull[0]);
          if (flattened && typeof flattened === "object" && !Array.isArray(flattened)) {
            Object.assign(out, flattened);
            if (hasNull) {
              out["nullable"] = true;
            }
            continue;
          }
        }
        out[key] = nonNull.map(visit);
        continue;
      }

      if (key === "properties" && val && typeof val === "object" && !Array.isArray(val)) {
        const cleanProps: Record<string, unknown> = {};
        for (const [pName, pSchema] of Object.entries(
          val as Record<string, unknown>,
        )) {
          cleanProps[pName] = visit(pSchema);
        }
        out["properties"] = cleanProps;
        continue;
      }

      out[key] = visit(val);
    }

    return out;
  };

  const sanitized = visit(schema);
  if (!sanitized || typeof sanitized !== "object" || Array.isArray(sanitized)) {
    return { type: "object", properties: {} };
  }
  return sanitized as Record<string, unknown>;
}

async function* parseSseStream(
  body: ReadableStream<Uint8Array> | null,
): AsyncGenerator<{ readonly event: string | null; readonly data: string }> {
  if (!body) return;
  const reader = body.getReader();
  const decoder = new TextDecoder("utf-8");
  let buffer = "";

  const flushFrame = (frame: string): { readonly event: string | null; readonly data: string } | null => {
    const lines = frame.split("\n");
    let eventName: string | null = null;
    const dataParts: string[] = [];
    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;
      if (line.startsWith("event:")) {
        eventName = line.slice(6).trim() || null;
      } else if (line.startsWith("data:")) {
        dataParts.push(line.startsWith("data: ") ? line.slice(6) : line.slice(5));
      }
    }
    if (dataParts.length === 0) return null;
    return { event: eventName, data: dataParts.join("\n") };
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");
      let sepIdx: number;
      while ((sepIdx = buffer.indexOf("\n\n")) !== -1) {
        const frame = buffer.slice(0, sepIdx);
        buffer = buffer.slice(sepIdx + 2);
        const parsed = flushFrame(frame);
        if (parsed) yield parsed;
      }
    }
    buffer += decoder.decode().replace(/\r\n/g, "\n");
    if (buffer.trim()) {
      const parsed = flushFrame(buffer);
      if (parsed) yield parsed;
    }
  } finally {
    reader.releaseLock();
  }
}

function parseResetAtHeader(headers: Headers): string | null {
  const retryAfter = headers.get("retry-after");
  if (retryAfter) {
    const sec = Number(retryAfter.trim());
    if (Number.isFinite(sec) && sec >= 0) {
      return new Date(Date.now() + sec * 1000).toISOString();
    }
    const parsedDate = Date.parse(retryAfter);
    if (Number.isFinite(parsedDate)) {
      return new Date(parsedDate).toISOString();
    }
  }

  for (const headerName of [
    "anthropic-ratelimit-requests-reset",
    "anthropic-ratelimit-tokens-reset",
    "x-ratelimit-reset-requests",
    "x-ratelimit-reset",
  ]) {
    const val = headers.get(headerName);
    if (!val) continue;
    const trimmed = val.trim();
    const numeric = Number(trimmed);
    if (Number.isFinite(numeric) && numeric > 0) {
      const ms = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric;
      return new Date(ms).toISOString();
    }
    const secMatch = /^(\d+(?:\.\d+)?)s$/i.exec(trimmed);
    if (secMatch) {
      return new Date(Date.now() + Number(secMatch[1]) * 1000).toISOString();
    }
    const parsedDate = Date.parse(trimmed);
    if (Number.isFinite(parsedDate)) {
      return new Date(parsedDate).toISOString();
    }
  }

  return null;
}

function extractVendorErrorMessage(rawBody: string): string {
  const trimmed = rawBody.trim();
  if (!trimmed) return "";
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    const errObj = parsed["error"];
    if (errObj && typeof errObj === "object" && !Array.isArray(errObj)) {
      const msg = (errObj as Record<string, unknown>)["message"];
      if (typeof msg === "string" && msg.trim()) {
        return msg.trim();
      }
    }
    if (typeof parsed["message"] === "string" && parsed["message"].trim()) {
      return parsed["message"].trim();
    }
  } catch {
    // Use plain text fallback
  }
  return trimmed.slice(0, 400);
}

export class ByokApiDriver implements ProviderDriver {
  readonly #sessionPool?: SessionPool | undefined;
  readonly #workspaceConnectionId: string;
  readonly #fetchFn: ByokFetchFn;
  readonly #anthropicBaseUrl: string;
  readonly #openaiBaseUrl: string;
  readonly #googleBaseUrl: string;

  readonly #credentials = new Map<ByokProviderId, string>();
  readonly #sessions = new Map<string, ByokLiveSession>();
  #latestUsageSnapshot: ProviderUsageSnapshot | null = null;

  constructor(options: ByokDriverOptions = {}) {
    this.#sessionPool = options.sessionPool;
    this.#workspaceConnectionId = options.workspaceConnectionId ?? "local";
    this.#fetchFn = options.fetchFn ?? fetch;
    this.#anthropicBaseUrl = (
      options.anthropicBaseUrl ?? "https://api.anthropic.com"
    ).replace(/\/+$/, "");
    this.#openaiBaseUrl = (
      options.openaiBaseUrl ?? "https://api.openai.com"
    ).replace(/\/+$/, "");
    this.#googleBaseUrl = (
      options.googleBaseUrl ?? "https://generativelanguage.googleapis.com"
    ).replace(/\/+$/, "");

    if (options.initialCredentials) {
      this.setCredentials(options.initialCredentials);
    }
  }

  get capabilities(): DriverCapabilities {
    const models = this.getAvailableModels();
    const defaultModel =
      models.find((m) => m.ready)?.id ?? models[0]?.id ?? null;
    return {
      id: "byok",
      displayName: "Bring Your Own Key (API)",
      supportedProfiles: ["business"],
      supportedApprovalModes: ["standard"],
      supportsReferenceRepos: false,
      maxWritableRoots: 0,
      referenceIsolation: "none",
      shellSandboxEnforced: false,
      streaming: true,
      durableResume: true,
      cooperativeInterrupt: true,
      steerWhileRunning: false,
      compaction: false,
      supportsMcpHttp: true,
      supportsEffort: false,
      defaultModel,
      defaultReasoningEffort: null,
      supportedReasoningEfforts: [],
      discoverySource: "static",
      models,
    };
  }

  getAvailableModels(): readonly DriverModelOption[] {
    const firstReadyId = DEFAULT_BYOK_MODEL_CATALOG.find((entry) =>
      this.#credentials.has(entry.provider),
    )?.id;
    return DEFAULT_BYOK_MODEL_CATALOG.map((entry) => ({
      id: entry.id,
      provider: entry.provider,
      label: entry.label,
      ready: this.#credentials.has(entry.provider),
      description: entry.description,
      isDefault: firstReadyId
        ? entry.id === firstReadyId
        : entry.isDefault === true,
      supportsEffort: entry.supportsEffort ?? false,
      ...(entry.supportedReasoningEfforts
        ? { supportedReasoningEfforts: entry.supportedReasoningEfforts }
        : {}),
      ...(entry.defaultReasoningEffort !== undefined
        ? { defaultReasoningEffort: entry.defaultReasoningEffort }
        : {}),
      source: "static",
    }));
  }

  setCredentials(
    creds: Partial<Record<ByokProviderId, string | null | undefined>>,
  ): void {
    for (const [rawKey, rawVal] of Object.entries(creds)) {
      if (!isByokProviderId(rawKey)) continue;
      if (typeof rawVal === "string" && rawVal.trim().length > 0) {
        this.#credentials.set(rawKey, rawVal.trim());
      } else {
        this.#credentials.delete(rawKey);
      }
    }
  }

  hasCredentials(): boolean {
    return this.#credentials.size > 0;
  }

  getConfiguredProviders(): readonly ByokProviderId[] {
    return BYOK_PROVIDER_IDS.filter((p) => this.#credentials.has(p));
  }

  getUsageSnapshot(): ProviderUsageSnapshot | null {
    return this.#latestUsageSnapshot;
  }

  #knownSecretValues(): string[] {
    return Array.from(this.#credentials.values());
  }

  #mergeKnownSecrets(extraSecrets?: readonly string[]): string[] {
    if (!extraSecrets || extraSecrets.length === 0) {
      return this.#knownSecretValues();
    }
    return Array.from(new Set([...extraSecrets, ...this.#knownSecretValues()]));
  }

  #sanitizeError(raw: string, extraSecrets?: readonly string[]): string {
    return sanitizeByokSecrets(raw, this.#mergeKnownSecrets(extraSecrets));
  }

  #sanitizeKnownSecretsOnly(
    raw: string,
    extraSecrets?: readonly string[],
  ): string {
    return redactExactKnownSecrets(raw, this.#mergeKnownSecrets(extraSecrets));
  }

  #sanitizeUnknownKnownSecretsOnly(
    value: unknown,
    extraSecrets?: readonly string[],
  ): unknown {
    if (typeof value === "string") {
      return this.#sanitizeKnownSecretsOnly(value, extraSecrets);
    }
    if (Array.isArray(value)) {
      return value.map((item) =>
        this.#sanitizeUnknownKnownSecretsOnly(item, extraSecrets),
      );
    }
    if (value && typeof value === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[this.#sanitizeKnownSecretsOnly(k, extraSecrets)] =
          this.#sanitizeUnknownKnownSecretsOnly(v, extraSecrets);
      }
      return out;
    }
    return value;
  }

  #sanitizeEvent(
    event: DriverSessionEvent,
    extraSecrets?: readonly string[],
  ): DriverSessionEvent {
    switch (event.type) {
      case "assistant_delta":
        return {
          ...event,
          delta: this.#sanitizeKnownSecretsOnly(event.delta, extraSecrets),
        };
      case "tool_call":
        return {
          ...event,
          toolCallId: this.#sanitizeKnownSecretsOnly(
            event.toolCallId,
            extraSecrets,
          ),
          toolName: this.#sanitizeKnownSecretsOnly(
            event.toolName,
            extraSecrets,
          ),
          inputSummary: this.#sanitizeUnknownKnownSecretsOnly(
            event.inputSummary,
            extraSecrets,
          ) as Record<string, unknown>,
          ...(event.output !== undefined
            ? {
                output: this.#sanitizeKnownSecretsOnly(
                  event.output,
                  extraSecrets,
                ),
              }
            : {}),
          ...(event.error !== undefined
            ? {
                error: this.#sanitizeKnownSecretsOnly(
                  event.error,
                  extraSecrets,
                ),
              }
            : {}),
        };
      case "turn_completed":
        return {
          ...event,
          ...(event.finalText !== undefined
            ? {
                finalText: this.#sanitizeKnownSecretsOnly(
                  event.finalText,
                  extraSecrets,
                ),
              }
            : {}),
        };
      case "turn_failed":
        return {
          ...event,
          errorMessage: this.#sanitizeError(event.errorMessage, extraSecrets),
        };
      default:
        return event;
    }
  }

  #createBufferedTextEmitter(
    turnId: string,
    emit: (event: DriverSessionEvent) => void,
    extraSecrets?: readonly string[],
  ): {
    readonly push: (chunk: string, reasoning?: boolean) => void;
    readonly flush: () => void;
  } {
    let pendingText = "";
    let pendingReasoning = false;

    const findHoldbackStart = (buf: string): number => {
      const lowerBuf = buf.toLowerCase();
      let earliest = buf.length;
      const checkPrefixes = (needle: string) => {
        const lowerNeedle = needle.toLowerCase();
        const maxCheck = Math.min(buf.length, lowerNeedle.length - 1);
        for (let len = 1; len <= maxCheck; len += 1) {
          if (lowerBuf.endsWith(lowerNeedle.slice(0, len))) {
            earliest = Math.min(earliest, buf.length - len);
          }
        }
      };
      for (const secret of this.#mergeKnownSecrets(extraSecrets)) {
        if (secret.length >= 4) checkPrefixes(secret);
      }
      return earliest;
    };

    const flushAll = () => {
      if (!pendingText) return;
      const clean = this.#sanitizeKnownSecretsOnly(pendingText, extraSecrets);
      const isReasoning = pendingReasoning;
      pendingText = "";
      if (clean) {
        emit({
          type: "assistant_delta",
          turnId,
          delta: clean,
          ...(isReasoning ? { reasoning: true } : {}),
        });
      }
    };

    return {
      push: (chunk: string, reasoning = false) => {
        if (!chunk) return;
        if (pendingText && pendingReasoning !== reasoning) {
          flushAll();
        }
        pendingReasoning = reasoning;
        pendingText += chunk;
        const sanitized = this.#sanitizeKnownSecretsOnly(
          pendingText,
          extraSecrets,
        );
        const holdStart = findHoldbackStart(sanitized);
        if (holdStart > 0) {
          const toEmit = sanitized.slice(0, holdStart);
          pendingText = sanitized.slice(holdStart);
          emit({
            type: "assistant_delta",
            turnId,
            delta: toEmit,
            ...(reasoning ? { reasoning: true } : {}),
          });
        } else {
          pendingText = sanitized;
        }
      },
      flush: flushAll,
    };
  }

  async probe(
    _resolvedPath: string,
    _overridePath?: string,
  ): Promise<DriverHealth> {
    const configured = this.getConfiguredProviders();
    if (configured.length === 0) {
      const msg =
        "Add an Anthropic, OpenAI, or Google API key in Settings to use Bring Your Own Key.";
      return {
        available: false,
        version: "http-api",
        binaryPath: "keychain://byok",
        errorCode: "UNAUTHENTICATED",
        error: msg,
        installed: true,
        protocolCompatible: true,
        authenticated: false,
        usable: false,
        authStatus: "unauthenticated",
        authMessage: msg,
        discoveryStatus: "live",
      };
    }

    return {
      available: true,
      version: `http-api (${configured.join(", ")})`,
      binaryPath: "keychain://byok",
      errorCode: null,
      error: null,
      installed: true,
      protocolCompatible: true,
      authenticated: true,
      usable: true,
      authStatus: "authenticated",
      authMessage: null,
      discoveryStatus: "live",
    };
  }

  async discoverModels(
    resolvedPath: string,
    overridePath?: string,
  ): Promise<ProviderDiscoveryResult> {
    const health = await this.probe(resolvedPath, overridePath);
    const models = this.getAvailableModels();
    const defaultModel =
      models.find((m) => m.ready)?.id ?? models[0]?.id ?? null;
    return {
      health,
      models,
      defaultModel,
      reasoningLevels: [],
      defaultReasoningEffort: null,
      source: "static",
      error: null,
    };
  }

  async startOrResumeSession(
    params: StartDriverSessionParams,
    emit: (event: DriverSessionEvent) => void,
  ): Promise<ProviderSessionHandle> {
    if (params.capabilityProfile !== "business") {
      throw makeByokError(
        "UNSUPPORTED_PROFILE",
        `Driver '${this.capabilities.id}' does not support capability profile '${params.capabilityProfile}'`,
      );
    }

    if (params.remoteSessionId) {
      const existing = this.#sessions.get(params.remoteSessionId);
      if (!existing || existing.closed) {
        throw makeByokError(
          "RESUME_FAILED",
          `BYOK in-memory session '${params.remoteSessionId}' is unavailable after restart or eviction`,
        );
      }
    }

    const remoteSessionId =
      params.remoteSessionId && this.#sessions.has(params.remoteSessionId)
        ? params.remoteSessionId
        : `byok-sess-${randomUUID()}`;

    const existingSession =
      params.remoteSessionId && this.#sessions.has(params.remoteSessionId)
        ? this.#sessions.get(params.remoteSessionId)!
        : null;
    const sessionState: ByokLiveSession = existingSession ?? {
      sessionId: params.sessionId,
      remoteSessionId,
      history: [],
      currentModel: params.model ?? null,
      gatewayUrl: params.gatewayUrl ?? null,
      gatewayToken: params.gatewayToken ?? null,
      pendingFallbackSummary:
        typeof params.fallbackHistorySummary === "string" &&
        params.fallbackHistorySummary.trim().length > 0
          ? params.fallbackHistorySummary.trim()
          : null,
      closed: false,
    };
    if (existingSession && params.model !== undefined) {
      existingSession.currentModel = params.model;
    }
    if (params.gatewayUrl) {
      sessionState.gatewayUrl = params.gatewayUrl;
    }
    if (params.gatewayToken) {
      sessionState.gatewayToken = params.gatewayToken;
    }
    this.#sessions.set(remoteSessionId, sessionState);

    const workspaceConnectionId =
      params.workspaceConnectionId?.trim() || this.#workspaceConnectionId;

    const safeEmit = (event: DriverSessionEvent): void => {
      emit(this.#sanitizeEvent(event));
    };

    let activeTurnAbort: AbortController | null = null;
    let activeTurnPromise: Promise<void> | null = null;

    safeEmit({
      type: "session_updated",
      remoteSessionId,
      providerVersion: "http-api",
    });

    const handle: ProviderSessionHandle = {
      sessionId: params.sessionId,
      get remoteSessionId() {
        return remoteSessionId;
      },
      get providerVersion() {
        return "http-api";
      },
      sendTurn: async (input: DriverTurnInput) => {
        if (sessionState.closed) {
          throw makeByokError("PROCESS_EXITED", "BYOK session is closed");
        }
        if (input.executionPolicy.capabilityProfile !== "business") {
          throw makeByokError(
            "UNSUPPORTED_PROFILE",
            `BYOK driver supports only 'business' capability profile (received '${input.executionPolicy.capabilityProfile}')`,
          );
        }

        const effectiveGatewayUrl = input.gatewayUrl ?? sessionState.gatewayUrl;
        const effectiveGatewayToken =
          input.gatewayToken ?? sessionState.gatewayToken;
        if (input.gatewayUrl) {
          sessionState.gatewayUrl = input.gatewayUrl;
        }
        if (input.gatewayToken) {
          sessionState.gatewayToken = input.gatewayToken;
        }

        let effectivePrompt = input.prompt;
        if (
          sessionState.pendingFallbackSummary &&
          !effectivePrompt.startsWith("[Resumed conversation context]")
        ) {
          effectivePrompt = `[Resumed conversation context]\n${sessionState.pendingFallbackSummary}\n\n[Current message]\n${effectivePrompt}`;
        }

        const attachmentsRoot = resolveThreadAttachmentsRoot({
          appDataDir: params.appDataDir,
          threadId: params.threadId,
          cwd: params.cwd,
          environmentKind: params.environmentKind,
        });
        const bundle = prepareHostReadAttachments(
          input.attachments,
          attachmentsRoot,
        );
        effectivePrompt = appendHostInlinedAttachmentsToPrompt(
          effectivePrompt,
          bundle,
        );

        if (input.model !== undefined) {
          sessionState.currentModel = input.model;
        }
        const effectiveModelSpec =
          input.model !== undefined ? input.model : sessionState.currentModel;
        const configured = this.getConfiguredProviders();
        const { provider, modelId } = resolveByokModel(
          effectiveModelSpec,
          configured,
        );
        const apiKey = this.#credentials.get(provider);
        if (!apiKey) {
          throw makeByokError(
            "UNAUTHENTICATED",
            `No API key configured for provider '${provider}'. Add one in Settings.`,
          );
        }
        const turnCapturedSecrets = this.#mergeKnownSecrets([apiKey]);
        const safeTurnEmit = (event: DriverSessionEvent): void => {
          emit(this.#sanitizeEvent(event, turnCapturedSecrets));
        };

        const turnAbort = new AbortController();
        activeTurnAbort = turnAbort;

        const runTurn = async () => {
          const historyCheckpoint = sessionState.history.length;
          const prevFallbackSummary = sessionState.pendingFallbackSummary;
          safeTurnEmit({ type: "turn_started", turnId: input.turnId });

          try {
            const mcpTools =
              effectiveGatewayUrl && effectiveGatewayToken
                ? await this.#fetchGatewayTools(
                    effectiveGatewayUrl,
                    effectiveGatewayToken,
                    turnAbort.signal,
                  )
                : [];

            sessionState.history.push({
              role: "user",
              text: effectivePrompt,
              ...(bundle.binaryAttachments.length > 0
                ? { binaryAttachments: bundle.binaryAttachments }
                : {}),
            });
            sessionState.pendingFallbackSummary = null;

            let totalInputTokens = 0;
            let totalOutputTokens = 0;
            let totalCachedTokens = 0;
            let hasUsage = false;
            let lastText = "";

            const sessionSystemPrompt =
              typeof params.systemPromptAppend === "string" &&
              params.systemPromptAppend.trim().length > 0
                ? `${DEFAULT_SYSTEM_PROMPT}\n\n${params.systemPromptAppend.trim()}`
                : DEFAULT_SYSTEM_PROMPT;

            for (let round = 0; round < MAX_BYOK_TOOL_ROUNDS; round += 1) {
              if (turnAbort.signal.aborted || sessionState.closed) {
                throw makeByokError("PROCESS_EXITED", "Turn aborted");
              }

              const vendorResult = await this.#invokeVendorTurn({
                provider,
                modelId,
                apiKey,
                capturedSecrets: turnCapturedSecrets,
                systemPrompt: sessionSystemPrompt,
                history: sessionState.history,
                tools: mcpTools,
                turnId: input.turnId,
                signal: turnAbort.signal,
                emit: safeTurnEmit,
              });

              if (vendorResult.usage) {
                hasUsage = true;
                totalInputTokens += vendorResult.usage.inputTokens;
                totalOutputTokens += vendorResult.usage.outputTokens;
                totalCachedTokens += vendorResult.usage.cachedInputTokens ?? 0;
              }
              if (vendorResult.text) {
                lastText = vendorResult.text;
              }

              if (vendorResult.toolCalls.length === 0) {
                sessionState.history.push({
                  role: "assistant",
                  text: this.#sanitizeKnownSecretsOnly(
                    vendorResult.text,
                    turnCapturedSecrets,
                  ),
                });
                safeTurnEmit({
                  type: "turn_completed",
                  turnId: input.turnId,
                  ...(lastText ? { finalText: lastText } : {}),
                  ...(hasUsage
                    ? {
                        usage: {
                          inputTokens: totalInputTokens,
                          outputTokens: totalOutputTokens,
                          ...(totalCachedTokens > 0
                            ? { cachedInputTokens: totalCachedTokens }
                            : {}),
                        },
                      }
                    : {}),
                });
                return;
              }

              const sanitizedToolCalls: CanonicalToolCall[] =
                vendorResult.toolCalls.map((tc) => ({
                  ...tc,
                  id: this.#sanitizeKnownSecretsOnly(tc.id, turnCapturedSecrets),
                  name: this.#sanitizeKnownSecretsOnly(
                    tc.name,
                    turnCapturedSecrets,
                  ),
                  arguments: this.#sanitizeUnknownKnownSecretsOnly(
                    tc.arguments,
                    turnCapturedSecrets,
                  ) as Record<string, unknown>,
                }));

              sessionState.history.push({
                role: "assistant",
                text: this.#sanitizeKnownSecretsOnly(
                  vendorResult.text,
                  turnCapturedSecrets,
                ),
                toolCalls: sanitizedToolCalls,
              });

              const toolResults: CanonicalToolResult[] = [];
              for (const tc of sanitizedToolCalls) {
                if (turnAbort.signal.aborted || sessionState.closed) {
                  throw makeByokError("PROCESS_EXITED", "Turn aborted");
                }
                safeTurnEmit({
                  type: "tool_call",
                  turnId: input.turnId,
                  toolCallId: tc.id,
                  toolName: tc.name,
                  inputSummary: tc.arguments,
                  status: "started",
                });

                if (!effectiveGatewayUrl || !effectiveGatewayToken) {
                  const errMsg = "Workspace MCP gateway is not available";
                  safeTurnEmit({
                    type: "tool_call",
                    turnId: input.turnId,
                    toolCallId: tc.id,
                    toolName: tc.name,
                    inputSummary: tc.arguments,
                    status: "failed",
                    error: errMsg,
                  });
                  toolResults.push({
                    toolCallId: tc.id,
                    name: tc.name,
                    content: errMsg,
                    isError: true,
                  });
                  continue;
                }

                const callRes = await this.#callGatewayTool(
                  effectiveGatewayUrl,
                  effectiveGatewayToken,
                  tc,
                  turnAbort.signal,
                  turnCapturedSecrets,
                );
                const sanitizedOutput = this.#sanitizeKnownSecretsOnly(
                  callRes.text,
                  turnCapturedSecrets,
                );
                safeTurnEmit({
                  type: "tool_call",
                  turnId: input.turnId,
                  toolCallId: tc.id,
                  toolName: tc.name,
                  inputSummary: tc.arguments,
                  status: callRes.status,
                  ...(callRes.status === "succeeded"
                    ? { output: sanitizedOutput }
                    : { error: sanitizedOutput }),
                });
                toolResults.push({
                  toolCallId: tc.id,
                  name: tc.name,
                  content: sanitizedOutput,
                  isError: callRes.status !== "succeeded",
                });
              }

              sessionState.history.push({
                role: "tool_results",
                results: toolResults,
              });
            }

            throw makeByokError(
              "PROTOCOL_ERROR",
              `BYOK tool loop exceeded maximum ${MAX_BYOK_TOOL_ROUNDS} rounds`,
            );
          } catch (err) {
            // Roll back uncommitted turn messages and fallback summary so retry stays clean
            sessionState.history.length = historyCheckpoint;
            sessionState.pendingFallbackSummary = prevFallbackSummary;

            if (turnAbort.signal.aborted || sessionState.closed) {
              safeTurnEmit({
                type: "turn_interrupted",
                turnId: input.turnId,
                reason: sessionState.closed ? "session_closed" : "interrupted",
              });
              return;
            }

            const errCode: DriverErrorCode =
              err &&
              typeof err === "object" &&
              typeof (err as { code?: unknown }).code === "string"
                ? ((err as { code: DriverErrorCode }).code)
                : "PROTOCOL_ERROR";
            const rateLimitResetAt =
              err &&
              typeof err === "object" &&
              typeof (err as { rateLimitResetAt?: unknown }).rateLimitResetAt ===
                "string"
                ? (err as { rateLimitResetAt: string }).rateLimitResetAt
                : null;
            const safeMessage = this.#sanitizeError(
              err instanceof Error ? err.message : String(err),
              turnCapturedSecrets,
            );
            safeTurnEmit({
              type: "turn_failed",
              turnId: input.turnId,
              errorCode: errCode,
              errorMessage: safeMessage || "BYOK API request failed",
              ...(errCode === "RATE_LIMITED" && rateLimitResetAt
                ? { rateLimitResetAt }
                : {}),
            });
          }
        };

        activeTurnPromise = runTurn().finally(() => {
          if (activeTurnAbort === turnAbort) {
            activeTurnAbort = null;
          }
        });

        return { accepted: true as const };
      },

      interrupt: async () => {
        if (activeTurnAbort && !activeTurnAbort.signal.aborted) {
          activeTurnAbort.abort();
        }
        await activeTurnPromise?.catch(() => {});
      },

      resolveInteraction: async (
        interactionId: string,
        _resolution: DriverInteractionResolution,
      ) => {
        throw new Error(
          `No pending BYOK interaction found: ${interactionId}`,
        );
      },

      applySelection: async (selection) => {
        if (sessionState.closed) return false;
        sessionState.currentModel = selection.model;
        return true;
      },

      close: async () => {
        if (sessionState.closed) return;
        sessionState.closed = true;
        this.#sessions.delete(remoteSessionId);
        if (activeTurnAbort && !activeTurnAbort.signal.aborted) {
          activeTurnAbort.abort();
        }
        await activeTurnPromise?.catch(() => {});
      },
    };

    if (this.#sessionPool) {
      await this.#sessionPool.registerSession({
        sessionId: params.sessionId,
        threadId: params.threadId,
        providerId: this.capabilities.id,
        workspaceConnectionId,
        handle,
        gatewayToken: params.gatewayToken ?? null,
      });
    }

    return handle;
  }

  async #callGatewayJsonRpc(
    gatewayUrl: string,
    gatewayToken: string,
    method: string,
    rpcParams: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const res = await this.#fetchFn(gatewayUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${gatewayToken}`,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: `byok-mcp-${randomUUID()}`,
        method,
        params: rpcParams,
      }),
      redirect: "error",
      signal,
    });

    if (!res.ok) {
      const text = this.#sanitizeError(await res.text().catch(() => ""));
      throw makeByokError(
        res.status === 401 || res.status === 403
          ? "UNAUTHENTICATED"
          : "PROTOCOL_ERROR",
        `SemanticMcpGateway ${method} returned HTTP ${res.status}${text ? `: ${text}` : ""}`,
      );
    }

    const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
    if (contentType.includes("text/event-stream")) {
      let lastPayload: Record<string, unknown> | null = null;
      for await (const frame of parseSseStream(res.body)) {
        if (!frame.data || frame.data === "[DONE]") continue;
        try {
          lastPayload = JSON.parse(frame.data) as Record<string, unknown>;
        } catch {
          // Ignore non-JSON keepalive frames
        }
      }
      if (!lastPayload) {
        throw makeByokError(
          "PROTOCOL_ERROR",
          `Empty SSE response from SemanticMcpGateway for ${method}`,
        );
      }
      return lastPayload;
    }

    return (await res.json()) as Record<string, unknown>;
  }

  async #fetchGatewayTools(
    gatewayUrl: string,
    gatewayToken: string,
    signal: AbortSignal,
  ): Promise<readonly McpToolDef[]> {
    await this.#callGatewayJsonRpc(
      gatewayUrl,
      gatewayToken,
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "owneverything-byok", version: "0.10.1" },
      },
      signal,
    );

    const listResp = await this.#callGatewayJsonRpc(
      gatewayUrl,
      gatewayToken,
      "tools/list",
      {},
      signal,
    );
    const result = listResp["result"];
    if (!result || typeof result !== "object") return [];
    const rawTools = (result as Record<string, unknown>)["tools"];
    if (!Array.isArray(rawTools)) return [];

    const out: McpToolDef[] = [];
    for (const entry of rawTools) {
      if (!entry || typeof entry !== "object") continue;
      const rec = entry as Record<string, unknown>;
      const name = typeof rec["name"] === "string" ? rec["name"].trim() : "";
      if (!name) continue;
      const description =
        typeof rec["description"] === "string" ? rec["description"] : "";
      const inputSchema =
        rec["inputSchema"] &&
        typeof rec["inputSchema"] === "object" &&
        !Array.isArray(rec["inputSchema"])
          ? (rec["inputSchema"] as Record<string, unknown>)
          : { type: "object", properties: {} };
      out.push({ name, description, inputSchema });
    }
    return out;
  }

  async #callGatewayTool(
    gatewayUrl: string,
    gatewayToken: string,
    tc: CanonicalToolCall,
    signal: AbortSignal,
    capturedSecrets?: readonly string[],
  ): Promise<{
    readonly status: "succeeded" | "failed" | "denied";
    readonly text: string;
  }> {
    try {
      const sanitizedName = this.#sanitizeKnownSecretsOnly(
        tc.name,
        capturedSecrets,
      );
      const sanitizedId = this.#sanitizeKnownSecretsOnly(
        tc.id,
        capturedSecrets,
      );
      const sanitizedArguments = this.#sanitizeUnknownKnownSecretsOnly(
        tc.arguments,
        capturedSecrets,
      ) as Record<string, unknown>;
      const rpcResp = await this.#callGatewayJsonRpc(
        gatewayUrl,
        gatewayToken,
        "tools/call",
        {
          name: sanitizedName,
          arguments: sanitizedArguments,
          _meta: { toolCallId: sanitizedId },
        },
        signal,
      );

      if (rpcResp["error"] && typeof rpcResp["error"] === "object") {
        const errMsg = String(
          (rpcResp["error"] as Record<string, unknown>)["message"] ??
            "Gateway JSON-RPC error",
        );
        return {
          status: /^(DENIED|BLOCKED)\b/i.test(errMsg) ? "denied" : "failed",
          text: this.#sanitizeError(errMsg, capturedSecrets),
        };
      }

      const resObj = (rpcResp["result"] ?? {}) as Record<string, unknown>;
      const isError = resObj["isError"] === true;
      const content = Array.isArray(resObj["content"])
        ? (resObj["content"] as Array<Record<string, unknown>>)
        : [];
      const textParts = content
        .map((c) => (typeof c["text"] === "string" ? c["text"] : ""))
        .filter(Boolean);
      const text =
        textParts.join("\n") || (isError ? "Tool execution failed" : "ok");

      if (!isError) {
        return { status: "succeeded", text };
      }
      return {
        status: /^(DENIED|BLOCKED)\b/i.test(text) ? "denied" : "failed",
        text,
      };
    } catch (err) {
      if (signal.aborted) throw err;
      return {
        status: "failed",
        text: this.#sanitizeError(
          err instanceof Error ? err.message : String(err),
          capturedSecrets,
        ),
      };
    }
  }

  #recordHttpRateLimitTelemetry(
    provider: ByokProviderId,
    headers: Headers,
    turnId: string,
    emit: (event: DriverSessionEvent) => void,
    forcedRejected = false,
  ): string | null {
    const resetAt = parseResetAtHeader(headers);

    const remainingRaw =
      headers.get("anthropic-ratelimit-requests-remaining") ??
      headers.get("x-ratelimit-remaining-requests");
    const limitRaw =
      headers.get("anthropic-ratelimit-requests-limit") ??
      headers.get("x-ratelimit-limit-requests");
    const remaining = remainingRaw !== null ? Number(remainingRaw) : null;
    const limit = limitRaw !== null ? Number(limitRaw) : null;
    const utilization =
      remaining !== null &&
      limit !== null &&
      Number.isFinite(remaining) &&
      Number.isFinite(limit) &&
      limit > 0
        ? Math.max(0, Math.min(1, 1 - remaining / limit))
        : forcedRejected
          ? 1
          : null;

    if (!forcedRejected && utilization === null && resetAt === null) {
      return null;
    }

    const status: "allowed" | "allowed_warning" | "rejected" = forcedRejected
      ? "rejected"
      : utilization !== null && utilization >= 0.9
        ? "allowed_warning"
        : "allowed";

    const windowEntry: ProviderUsageWindow = {
      id: `${provider}_api`,
      label: `${provider} API`,
      window: "requests",
      remainingFraction:
        utilization !== null ? Math.max(0, 1 - utilization) : null,
      usedPercent:
        utilization !== null ? Math.round(utilization * 1000) / 10 : null,
      resetAt,
    };

    this.#latestUsageSnapshot = {
      providerId: "byok",
      status:
        status === "rejected"
          ? "rate_limited"
          : status === "allowed_warning"
            ? "warning"
            : "ok",
      windows: [windowEntry],
      note: provider,
      updatedAt: new Date().toISOString(),
    };

    if (status === "allowed_warning" || status === "rejected") {
      emit({
        type: "rate_limit_updated",
        turnId,
        providerId: "byok",
        status,
        rateLimitResetAt: resetAt,
        utilization,
        limitLabel: provider,
      });
    }

    return resetAt;
  }

  #throwVendorHttpError(
    provider: ByokProviderId,
    status: number,
    headers: Headers,
    rawBody: string,
    turnId: string,
    emit: (event: DriverSessionEvent) => void,
    capturedSecrets?: readonly string[],
  ): never {
    const cleanBody = this.#sanitizeError(
      extractVendorErrorMessage(rawBody),
      capturedSecrets,
    );
    if (status === 401 || status === 403) {
      throw makeByokError(
        "UNAUTHENTICATED",
        cleanBody || `${provider} API key was rejected (HTTP ${status})`,
      );
    }
    if (status === 429) {
      const resetAt = this.#recordHttpRateLimitTelemetry(
        provider,
        headers,
        turnId,
        emit,
        true,
      );
      throw makeByokError(
        "RATE_LIMITED",
        cleanBody || `${provider} API rate limit exceeded (HTTP 429)`,
        resetAt,
      );
    }
    if (status === 503 || status === 529) {
      throw makeByokError(
        "OVERLOADED",
        cleanBody || `${provider} API temporarily overloaded (HTTP ${status})`,
      );
    }
    throw makeByokError(
      "PROTOCOL_ERROR",
      cleanBody || `${provider} API returned HTTP ${status}`,
    );
  }

  async #invokeVendorTurn(params: {
    readonly provider: ByokProviderId;
    readonly modelId: string;
    readonly apiKey: string;
    readonly capturedSecrets: readonly string[];
    readonly systemPrompt: string;
    readonly history: readonly CanonicalHistoryItem[];
    readonly tools: readonly McpToolDef[];
    readonly turnId: string;
    readonly signal: AbortSignal;
    readonly emit: (event: DriverSessionEvent) => void;
  }): Promise<VendorTurnResult> {
    switch (params.provider) {
      case "anthropic":
        return this.#invokeAnthropic(params);
      case "openai":
        return this.#invokeOpenAi(params);
      case "google":
        return this.#invokeGoogle(params);
    }
  }

  async #invokeAnthropic(params: {
    readonly modelId: string;
    readonly apiKey: string;
    readonly capturedSecrets: readonly string[];
    readonly systemPrompt: string;
    readonly history: readonly CanonicalHistoryItem[];
    readonly tools: readonly McpToolDef[];
    readonly turnId: string;
    readonly signal: AbortSignal;
    readonly emit: (event: DriverSessionEvent) => void;
  }): Promise<VendorTurnResult> {
    const messages = params.history.map((item) => {
      if (item.role === "user") {
        if (!item.binaryAttachments || item.binaryAttachments.length === 0) {
          return { role: "user", content: item.text };
        }
        const blocks: Array<Record<string, unknown>> = [
          { type: "text", text: item.text },
        ];
        for (const bin of item.binaryAttachments) {
          if (bin.kind === "image") {
            blocks.push({
              type: "image",
              source: {
                type: "base64",
                media_type: bin.mimeType,
                data: bin.base64,
              },
            });
          } else if (bin.kind === "document") {
            blocks.push({
              type: "document",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: bin.base64,
              },
            });
          }
        }
        return { role: "user", content: blocks };
      }

      if (item.role === "assistant") {
        const blocks: Array<Record<string, unknown>> = [];
        if (item.text) {
          blocks.push({ type: "text", text: item.text });
        }
        for (const tc of item.toolCalls ?? []) {
          blocks.push({
            type: "tool_use",
            id: tc.id,
            name: tc.name,
            input: tc.arguments,
          });
        }
        return {
          role: "assistant",
          content: blocks.length > 0 ? blocks : [{ type: "text", text: "" }],
        };
      }

      // Batch all tool_result blocks into ONE role: "user" message
      return {
        role: "user",
        content: item.results.map((r) => ({
          type: "tool_result",
          tool_use_id: r.toolCallId,
          content: r.content,
          ...(r.isError ? { is_error: true } : {}),
        })),
      };
    });

    const tools = params.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
    }));

    const res = await this.#fetchFn(`${this.#anthropicBaseUrl}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": params.apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: params.modelId,
        max_tokens: 4096,
        stream: true,
        system: params.systemPrompt,
        ...(tools.length > 0 ? { tools } : {}),
        messages,
      }),
      redirect: "error",
      signal: params.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      this.#throwVendorHttpError(
        "anthropic",
        res.status,
        res.headers,
        body,
        params.turnId,
        params.emit,
        params.capturedSecrets,
      );
    }

    this.#recordHttpRateLimitTelemetry(
      "anthropic",
      res.headers,
      params.turnId,
      params.emit,
    );

    let fullText = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let sawUsage = false;
    let sawMessageStop = false;
    const textEmitter = this.#createBufferedTextEmitter(
      params.turnId,
      params.emit,
      params.capturedSecrets,
    );

    const blocksByIndex = new Map<
      number,
      | { readonly kind: "text" | "thinking" }
      | { readonly kind: "tool_use"; readonly id: string; readonly name: string; readonly jsonParts: string[] }
    >();
    const finalizedToolCalls: CanonicalToolCall[] = [];

    for await (const frame of parseSseStream(res.body)) {
      if (!frame.data || frame.data === "[DONE]") continue;
      const ev = JSON.parse(frame.data) as Record<string, unknown>;
      const type =
        typeof ev["type"] === "string" ? ev["type"] : (frame.event ?? "");

      if (type === "error") {
        const errObj = (ev["error"] ?? {}) as Record<string, unknown>;
        throw makeByokError(
          "PROTOCOL_ERROR",
          this.#sanitizeError(
            String(errObj["message"] ?? "Anthropic stream error"),
            params.capturedSecrets,
          ),
        );
      }

      if (type === "message_stop") {
        sawMessageStop = true;
      } else if (type === "message_start") {
        const msg = ev["message"] as Record<string, unknown> | undefined;
        const u = msg?.["usage"] as Record<string, unknown> | undefined;
        if (u) {
          sawUsage = true;
          if (typeof u["input_tokens"] === "number") inputTokens = u["input_tokens"];
          if (typeof u["cache_read_input_tokens"] === "number") {
            cachedInputTokens = u["cache_read_input_tokens"];
          }
        }
      } else if (type === "content_block_start") {
        const idx = typeof ev["index"] === "number" ? ev["index"] : 0;
        const cb = (ev["content_block"] ?? {}) as Record<string, unknown>;
        if (cb["type"] === "tool_use") {
          blocksByIndex.set(idx, {
            kind: "tool_use",
            id: typeof cb["id"] === "string" ? cb["id"] : `toolu_${randomUUID()}`,
            name: typeof cb["name"] === "string" ? cb["name"] : "",
            jsonParts: [],
          });
        } else if (cb["type"] === "thinking") {
          blocksByIndex.set(idx, { kind: "thinking" });
        } else {
          blocksByIndex.set(idx, { kind: "text" });
        }
      } else if (type === "content_block_delta") {
        const idx = typeof ev["index"] === "number" ? ev["index"] : 0;
        const delta = (ev["delta"] ?? {}) as Record<string, unknown>;
        if (delta["type"] === "text_delta" && typeof delta["text"] === "string") {
          fullText += delta["text"];
          textEmitter.push(delta["text"], false);
        } else if (
          delta["type"] === "thinking_delta" &&
          typeof delta["thinking"] === "string"
        ) {
          textEmitter.push(delta["thinking"], true);
        } else if (
          delta["type"] === "input_json_delta" &&
          typeof delta["partial_json"] === "string"
        ) {
          const blk = blocksByIndex.get(idx);
          if (blk?.kind === "tool_use") {
            blk.jsonParts.push(delta["partial_json"]);
          }
        }
      } else if (type === "content_block_stop") {
        const idx = typeof ev["index"] === "number" ? ev["index"] : 0;
        const blk = blocksByIndex.get(idx);
        if (blk?.kind === "tool_use") {
          const rawJson = blk.jsonParts.join("").trim();
          let args: Record<string, unknown> = {};
          if (rawJson) {
            let parsed: unknown;
            try {
              parsed = JSON.parse(rawJson);
            } catch {
              throw makeByokError(
                "PROTOCOL_ERROR",
                `Malformed JSON arguments emitted for tool '${blk.name}'`,
              );
            }
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              throw makeByokError(
                "PROTOCOL_ERROR",
                `Tool '${blk.name}' arguments must be a JSON object`,
              );
            }
            args = parsed as Record<string, unknown>;
          }
          finalizedToolCalls.push({
            id: blk.id,
            name: blk.name,
            arguments: args,
          });
          blocksByIndex.delete(idx);
        }
      } else if (type === "message_delta") {
        const u = ev["usage"] as Record<string, unknown> | undefined;
        if (u) {
          sawUsage = true;
          if (typeof u["output_tokens"] === "number") outputTokens = u["output_tokens"];
        }
      }
    }

    textEmitter.flush();
    if (!sawMessageStop) {
      throw makeByokError(
        "PROTOCOL_ERROR",
        "STREAM_INTERRUPTED: Anthropic SSE stream closed before message_stop",
      );
    }

    return {
      text: fullText,
      toolCalls: finalizedToolCalls,
      ...(sawUsage
        ? {
            usage: {
              inputTokens,
              outputTokens,
              ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
            },
          }
        : {}),
    };
  }

  async #invokeOpenAi(params: {
    readonly modelId: string;
    readonly apiKey: string;
    readonly capturedSecrets: readonly string[];
    readonly systemPrompt: string;
    readonly history: readonly CanonicalHistoryItem[];
    readonly tools: readonly McpToolDef[];
    readonly turnId: string;
    readonly signal: AbortSignal;
    readonly emit: (event: DriverSessionEvent) => void;
  }): Promise<VendorTurnResult> {
    const messages: Array<Record<string, unknown>> = [
      { role: "system", content: params.systemPrompt },
    ];

    for (const item of params.history) {
      if (item.role === "user") {
        if (!item.binaryAttachments || item.binaryAttachments.length === 0) {
          messages.push({ role: "user", content: item.text });
        } else {
          const parts: Array<Record<string, unknown>> = [
            { type: "text", text: item.text },
          ];
          for (const bin of item.binaryAttachments) {
            if (bin.kind === "image") {
              parts.push({
                type: "image_url",
                image_url: {
                  url: `data:${bin.mimeType};base64,${bin.base64}`,
                },
              });
            } else if (bin.kind === "document") {
              parts.push({
                type: "file",
                file: {
                  filename: bin.name,
                  file_data: `data:application/pdf;base64,${bin.base64}`,
                },
              });
            }
          }
          messages.push({ role: "user", content: parts });
        }
      } else if (item.role === "assistant") {
        messages.push({
          role: "assistant",
          content: item.text || null,
          ...(item.toolCalls && item.toolCalls.length > 0
            ? {
                tool_calls: item.toolCalls.map((tc) => ({
                  id: tc.id,
                  type: "function",
                  function: {
                    name: tc.name,
                    arguments: JSON.stringify(tc.arguments),
                  },
                })),
              }
            : {}),
        });
      } else {
        for (const r of item.results) {
          messages.push({
            role: "tool",
            tool_call_id: r.toolCallId,
            content: r.content,
          });
        }
      }
    }

    const tools = params.tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));

    const res = await this.#fetchFn(
      `${this.#openaiBaseUrl}/v1/chat/completions`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${params.apiKey}`,
        },
        body: JSON.stringify({
          model: params.modelId,
          stream: true,
          stream_options: { include_usage: true },
          messages,
          ...(tools.length > 0 ? { tools } : {}),
        }),
        redirect: "error",
        signal: params.signal,
      },
    );

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      this.#throwVendorHttpError(
        "openai",
        res.status,
        res.headers,
        body,
        params.turnId,
        params.emit,
        params.capturedSecrets,
      );
    }

    this.#recordHttpRateLimitTelemetry(
      "openai",
      res.headers,
      params.turnId,
      params.emit,
    );

    let fullText = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let sawUsage = false;
    let sawTerminalMarker = false;
    const textEmitter = this.#createBufferedTextEmitter(
      params.turnId,
      params.emit,
      params.capturedSecrets,
    );

    const toolCallsByIndex = new Map<
      number,
      { id: string; name: string; argParts: string[] }
    >();

    for await (const frame of parseSseStream(res.body)) {
      if (!frame.data) continue;
      if (frame.data === "[DONE]") {
        sawTerminalMarker = true;
        break;
      }
      const chunk = JSON.parse(frame.data) as Record<string, unknown>;
      if (chunk["error"] && typeof chunk["error"] === "object") {
        const msg = String(
          (chunk["error"] as Record<string, unknown>)["message"] ??
            "OpenAI stream error",
        );
        throw makeByokError(
          "PROTOCOL_ERROR",
          this.#sanitizeError(msg, params.capturedSecrets),
        );
      }

      const usage = chunk["usage"] as Record<string, unknown> | undefined;
      if (usage) {
        sawUsage = true;
        if (typeof usage["prompt_tokens"] === "number") {
          inputTokens = usage["prompt_tokens"];
        }
        if (typeof usage["completion_tokens"] === "number") {
          outputTokens = usage["completion_tokens"];
        }
        const details = usage["prompt_tokens_details"] as
          | Record<string, unknown>
          | undefined;
        if (typeof details?.["cached_tokens"] === "number") {
          cachedInputTokens = details["cached_tokens"];
        }
      }

      const choices = chunk["choices"];
      if (!Array.isArray(choices) || choices.length === 0) continue;
      const choice = (choices[0] ?? {}) as Record<string, unknown>;
      if (
        typeof choice["finish_reason"] === "string" &&
        choice["finish_reason"].length > 0
      ) {
        sawTerminalMarker = true;
      }
      const delta = (choice["delta"] ?? {}) as Record<string, unknown>;

      if (typeof delta["content"] === "string" && delta["content"].length > 0) {
        fullText += delta["content"];
        textEmitter.push(delta["content"], false);
      }

      if (Array.isArray(delta["tool_calls"])) {
        for (const rawTc of delta["tool_calls"]) {
          if (!rawTc || typeof rawTc !== "object") continue;
          const tc = rawTc as Record<string, unknown>;
          const idx = typeof tc["index"] === "number" ? tc["index"] : 0;
          let acc = toolCallsByIndex.get(idx);
          if (!acc) {
            acc = {
              id: `call_${randomUUID()}`,
              name: "",
              argParts: [],
            };
            toolCallsByIndex.set(idx, acc);
          }
          if (typeof tc["id"] === "string" && tc["id"]) {
            acc.id = tc["id"];
          }
          const fn = tc["function"] as Record<string, unknown> | undefined;
          if (fn) {
            if (typeof fn["name"] === "string" && fn["name"]) {
              acc.name += fn["name"];
            }
            if (typeof fn["arguments"] === "string") {
              acc.argParts.push(fn["arguments"]);
            }
          }
        }
      }
    }

    textEmitter.flush();
    if (!sawTerminalMarker) {
      throw makeByokError(
        "PROTOCOL_ERROR",
        "STREAM_INTERRUPTED: OpenAI SSE stream closed before finish_reason or [DONE]",
      );
    }

    const sortedIndices = Array.from(toolCallsByIndex.keys()).sort((a, b) => a - b);
    const finalizedToolCalls: CanonicalToolCall[] = sortedIndices.map((idx) => {
      const acc = toolCallsByIndex.get(idx)!;
      const rawArgs = acc.argParts.join("").trim();
      let args: Record<string, unknown> = {};
      if (rawArgs) {
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawArgs);
        } catch {
          throw makeByokError(
            "PROTOCOL_ERROR",
            `Malformed JSON arguments emitted for tool '${acc.name}'`,
          );
        }
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          throw makeByokError(
            "PROTOCOL_ERROR",
            `Tool '${acc.name}' arguments must be a JSON object`,
          );
        }
        args = parsed as Record<string, unknown>;
      }
      return {
        id: acc.id,
        name: acc.name,
        arguments: args,
      };
    });

    return {
      text: fullText,
      toolCalls: finalizedToolCalls,
      ...(sawUsage
        ? {
            usage: {
              inputTokens,
              outputTokens,
              ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
            },
          }
        : {}),
    };
  }

  async #invokeGoogle(params: {
    readonly modelId: string;
    readonly apiKey: string;
    readonly capturedSecrets: readonly string[];
    readonly systemPrompt: string;
    readonly history: readonly CanonicalHistoryItem[];
    readonly tools: readonly McpToolDef[];
    readonly turnId: string;
    readonly signal: AbortSignal;
    readonly emit: (event: DriverSessionEvent) => void;
  }): Promise<VendorTurnResult> {
    if (!GEMINI_MODEL_SEGMENT_RE.test(params.modelId)) {
      throw makeByokError(
        "PROTOCOL_ERROR",
        `Invalid Google Gemini model identifier '${params.modelId}'`,
      );
    }

    const contents = params.history.map((item) => {
      if (item.role === "user") {
        const parts: Array<Record<string, unknown>> = [{ text: item.text }];
        for (const bin of item.binaryAttachments ?? []) {
          parts.push({
            inlineData: {
              mimeType: bin.mimeType,
              data: bin.base64,
            },
          });
        }
        return { role: "user", parts };
      }

      if (item.role === "assistant") {
        const parts: Array<Record<string, unknown>> = [];
        if (item.text) {
          parts.push({ text: item.text });
        }
        for (const tc of item.toolCalls ?? []) {
          parts.push({
            functionCall: {
              name: tc.name,
              args: tc.arguments,
            },
            ...(tc.thoughtSignature
              ? { thoughtSignature: tc.thoughtSignature }
              : {}),
          });
        }
        return {
          role: "model",
          parts: parts.length > 0 ? parts : [{ text: "" }],
        };
      }

      return {
        role: "user",
        parts: item.results.map((r) => ({
          functionResponse: {
            name: r.name,
            response: {
              output: r.content,
              isError: r.isError,
            },
          },
        })),
      };
    });

    const functionDeclarations = params.tools.map((t) => ({
      name: t.name,
      description: t.description,
      parameters: sanitizeGeminiSchema(t.inputSchema),
    }));

    const url = `${this.#googleBaseUrl}/v1beta/models/${encodeURIComponent(params.modelId)}:streamGenerateContent?alt=sse`;
    const res = await this.#fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-goog-api-key": params.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: params.systemPrompt }] },
        contents,
        ...(functionDeclarations.length > 0
          ? { tools: [{ functionDeclarations }] }
          : {}),
      }),
      redirect: "error",
      signal: params.signal,
    });

    if (!res.ok) {
      const body = await res.text().catch(() => "");
      this.#throwVendorHttpError(
        "google",
        res.status,
        res.headers,
        body,
        params.turnId,
        params.emit,
        params.capturedSecrets,
      );
    }

    this.#recordHttpRateLimitTelemetry(
      "google",
      res.headers,
      params.turnId,
      params.emit,
    );

    let fullText = "";
    let inputTokens = 0;
    let outputTokens = 0;
    let cachedInputTokens = 0;
    let sawUsage = false;
    let sawFinishReason = false;
    const textEmitter = this.#createBufferedTextEmitter(
      params.turnId,
      params.emit,
      params.capturedSecrets,
    );
    const toolCalls: CanonicalToolCall[] = [];

    for await (const frame of parseSseStream(res.body)) {
      if (!frame.data || frame.data === "[DONE]") continue;
      const chunk = JSON.parse(frame.data) as Record<string, unknown>;
      if (chunk["error"] && typeof chunk["error"] === "object") {
        const msg = String(
          (chunk["error"] as Record<string, unknown>)["message"] ??
            "Google Gemini stream error",
        );
        throw makeByokError(
          "PROTOCOL_ERROR",
          this.#sanitizeError(msg, params.capturedSecrets),
        );
      }

      const um = chunk["usageMetadata"] as Record<string, unknown> | undefined;
      if (um) {
        sawUsage = true;
        if (typeof um["promptTokenCount"] === "number") {
          inputTokens = um["promptTokenCount"];
        }
        if (typeof um["candidatesTokenCount"] === "number") {
          outputTokens = um["candidatesTokenCount"];
        }
        if (typeof um["cachedContentTokenCount"] === "number") {
          cachedInputTokens = um["cachedContentTokenCount"];
        }
      }

      const candidates = chunk["candidates"];
      if (!Array.isArray(candidates) || candidates.length === 0) continue;
      const first = (candidates[0] ?? {}) as Record<string, unknown>;
      if (
        typeof first["finishReason"] === "string" &&
        first["finishReason"].length > 0
      ) {
        sawFinishReason = true;
      }
      const content = (first["content"] ?? {}) as Record<string, unknown>;
      const parts = content["parts"];
      if (!Array.isArray(parts)) continue;

      for (const rawPart of parts) {
        if (!rawPart || typeof rawPart !== "object") continue;
        const part = rawPart as Record<string, unknown>;
        if (typeof part["text"] === "string" && part["text"].length > 0) {
          if (part["thought"] === true) {
            textEmitter.push(part["text"], true);
          } else {
            fullText += part["text"];
            textEmitter.push(part["text"], false);
          }
        }
        if (part["functionCall"] && typeof part["functionCall"] === "object") {
          const fc = part["functionCall"] as Record<string, unknown>;
          const name = typeof fc["name"] === "string" ? fc["name"] : "";
          const args =
            fc["args"] && typeof fc["args"] === "object" && !Array.isArray(fc["args"])
              ? (fc["args"] as Record<string, unknown>)
              : {};
          const sig =
            typeof part["thoughtSignature"] === "string"
              ? part["thoughtSignature"]
              : typeof part["thought_signature"] === "string"
                ? part["thought_signature"]
                : undefined;
          toolCalls.push({
            id: `gem_call_${randomUUID()}`,
            name,
            arguments: args,
            ...(sig !== undefined ? { thoughtSignature: sig } : {}),
          });
        }
      }
    }

    textEmitter.flush();
    if (!sawFinishReason) {
      throw makeByokError(
        "PROTOCOL_ERROR",
        "STREAM_INTERRUPTED: Google Gemini SSE stream closed before finishReason",
      );
    }

    return {
      text: fullText,
      toolCalls,
      ...(sawUsage
        ? {
            usage: {
              inputTokens,
              outputTokens,
              ...(cachedInputTokens > 0 ? { cachedInputTokens } : {}),
            },
          }
        : {}),
    };
  }
}
