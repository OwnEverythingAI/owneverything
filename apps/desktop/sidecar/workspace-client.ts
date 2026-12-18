import { createHmac, randomUUID } from "node:crypto";
import type { InvalidationHint } from "./types.ts";

export class WorkspaceActionError extends Error {
  readonly status: number;
  readonly code: string | undefined;

  constructor(status: number, message: string, code?: string) {
    super(message);
    this.name = "WorkspaceActionError";
    this.status = status;
    this.code = code;
  }
}

export interface WorkspaceClientOptions {
  readonly workspaceId: string;
  readonly baseUrl: string;
  readonly token: string;
  readonly fetchFn?: typeof fetch | undefined;
  readonly minBackoffMs?: number | undefined;
  readonly maxBackoffMs?: number | undefined;
}

export interface CallMcpOptions {
  readonly tools?: "all" | "hybrid" | "auto" | undefined;
  readonly meta?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onResponseHeaders?: ((headers: Headers) => void) | undefined;
}

export interface BootstrapLocalOwnerParams {
  readonly baseUrl: string;
  readonly authSecret: string;
  readonly organizationId?: string | undefined;
  readonly name?: string | undefined;
  readonly email: string;
  readonly password: string;
  readonly tokenName?: string | undefined;
  readonly idempotencyKey?: string | undefined;
  readonly fetchFn?: typeof fetch | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface BootstrapLocalOwnerResult {
  readonly tokenId: string | null;
  readonly userId: string | null;
  readonly personalToken: string;
  readonly email: string;
}

export function normalizeWorkspaceOrigin(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error(`Invalid workspace URL: "${rawUrl}"`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error("Workspace URL must not contain embedded credentials");
  }
  const isLocalDev =
    parsed.protocol === "http:" &&
    (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost");
  if (parsed.protocol !== "https:" && !isLocalDev) {
    throw new Error(
      `Workspace URL must use https:// (or http://localhost for local development): "${rawUrl}"`,
    );
  }
  return parsed.origin;
}

async function fetchNoRedirect(
  fetchFn: typeof fetch,
  url: string,
  init: RequestInit,
): Promise<Response> {
  const response = await fetchFn(url, {
    ...init,
    redirect: "manual",
  });
  if (
    response.type === "opaqueredirect" ||
    (response.status >= 300 && response.status < 400)
  ) {
    throw new WorkspaceActionError(
      response.status || 302,
      `Refusing HTTP ${response.status || 302} redirect for ${new URL(url).pathname}`,
    );
  }
  return response;
}

function parseJsonBodyText(text: string): unknown {
  if (!text.trim()) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

function extractSseJsonPayloads(text: string): unknown[] {
  const messages: unknown[] = [];
  const normalized = text.replaceAll("\r\n", "\n");
  const blocks = normalized.split("\n\n");
  for (const block of blocks) {
    if (!block.trim()) continue;
    const dataLines: string[] = [];
    for (const line of block.split("\n")) {
      if (line.startsWith("data:")) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
    if (dataLines.length === 0) continue;
    const parsed = parseJsonBodyText(dataLines.join("\n"));
    if (parsed !== null) {
      messages.push(parsed);
    }
  }
  return messages;
}

function extractCookieHeader(headers: Headers): string {
  const rawSetCookies =
    typeof (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie ===
    "function"
      ? (headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
      : (() => {
          const single = headers.get("set-cookie");
          if (!single) return [];
          return single.split(/,(?=\s*[A-Za-z0-9_.-]+=)/);
        })();

  const pairs: string[] = [];
  for (const cookie of rawSetCookies) {
    const firstPart = cookie.split(";")[0]?.trim();
    if (firstPart && firstPart.includes("=")) {
      pairs.push(firstPart);
    }
  }
  return pairs.join("; ");
}

export function computeWorkspaceSetupCode(
  authSecret: string,
  organizationId = "local",
): string {
  if (!authSecret || authSecret.length < 32) {
    throw new Error("Local workspace authSecret must be at least 32 characters");
  }
  return createHmac("sha256", authSecret)
    .update(JSON.stringify(["owneverything:first-owner:v1", organizationId]))
    .digest("hex");
}

export async function checkLocalSetupAvailable(
  baseUrl: string,
  options?: {
    readonly fetchFn?: typeof fetch | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<boolean> {
  const origin = normalizeWorkspaceOrigin(baseUrl);
  const fetchFn = options?.fetchFn ?? globalThis.fetch;
  const response = await fetchNoRedirect(fetchFn, `${origin}/login`, {
    method: "GET",
    headers: { Accept: "text/html,application/xhtml+xml" },
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  const html = await response.text();
  if (!response.ok) {
    throw new WorkspaceActionError(
      response.status,
      `Local setup probe failed with HTTP ${response.status}`,
    );
  }
  return (
    html.includes("Set up your workspace") ||
    /"setupRequired"\s*:\s*true/.test(html)
  );
}

export async function bootstrapLocalOwnerAccount(
  params: BootstrapLocalOwnerParams,
): Promise<BootstrapLocalOwnerResult> {
  const origin = normalizeWorkspaceOrigin(params.baseUrl);
  const fetchFn = params.fetchFn ?? globalThis.fetch;
  const organizationId = params.organizationId ?? "local";
  const name = params.name?.trim() || "Local Owner";
  const email = params.email.trim().toLowerCase();
  const password = params.password;
  const tokenName = params.tokenName?.trim() || "OwnEverything Desktop";

  if (!email) {
    throw new Error("Local owner email is required");
  }
  if (!password || password.length < 12) {
    throw new Error("Local owner password must be at least 12 characters");
  }

  const setupCode = computeWorkspaceSetupCode(params.authSecret, organizationId);

  const setupRes = await fetchNoRedirect(fetchFn, `${origin}/api/setup`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
    },
    body: JSON.stringify({
      code: setupCode,
      name,
      email,
      password,
    }),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  if (!setupRes.ok) {
    const errPayload = parseJsonBodyText(await setupRes.text().catch(() => ""));
    const errMsg =
      errPayload &&
      typeof errPayload === "object" &&
      typeof (errPayload as { error?: unknown }).error === "string"
        ? (errPayload as { error: string }).error
        : `Local setup failed with HTTP ${setupRes.status}`;
    throw new WorkspaceActionError(setupRes.status, errMsg);
  }

  const signInRes = await fetchNoRedirect(
    fetchFn,
    `${origin}/api/auth/sign-in/email`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: origin,
      },
      body: JSON.stringify({ email, password }),
      ...(params.signal ? { signal: params.signal } : {}),
    },
  );
  if (!signInRes.ok) {
    const errPayload = parseJsonBodyText(await signInRes.text().catch(() => ""));
    const errMsg =
      errPayload &&
      typeof errPayload === "object" &&
      typeof (errPayload as { error?: unknown }).error === "string"
        ? (errPayload as { error: string }).error
        : `Local owner sign-in failed with HTTP ${signInRes.status}`;
    throw new WorkspaceActionError(signInRes.status, errMsg);
  }

  const sessionCookie = extractCookieHeader(signInRes.headers);
  if (!sessionCookie) {
    throw new Error(
      "Local owner sign-in did not return a Better Auth session cookie",
    );
  }

  const tokenRes = await fetchNoRedirect(fetchFn, `${origin}/api/actions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: origin,
      Cookie: sessionCookie,
    },
    body: JSON.stringify({
      action: "workspace.personalToken.issue",
      input: { name: tokenName, expiresAt: null },
      idempotencyKey: params.idempotencyKey ?? randomUUID(),
    }),
    ...(params.signal ? { signal: params.signal } : {}),
  });
  const tokenText = await tokenRes.text().catch(() => "");
  const tokenPayload = parseJsonBodyText(tokenText);
  if (!tokenRes.ok) {
    const errMsg =
      tokenPayload &&
      typeof tokenPayload === "object" &&
      typeof (tokenPayload as { error?: unknown }).error === "string"
        ? (tokenPayload as { error: string }).error
        : `Local personal token issuance failed with HTTP ${tokenRes.status}`;
    throw new WorkspaceActionError(tokenRes.status, errMsg);
  }

  const unwrapped =
    tokenPayload &&
    typeof tokenPayload === "object" &&
    Object.hasOwn(tokenPayload, "result")
      ? (tokenPayload as { result: unknown }).result
      : tokenPayload;
  if (!unwrapped || typeof unwrapped !== "object") {
    throw new Error("Local personal token issuance returned invalid payload");
  }
  const rec = unwrapped as Record<string, unknown>;
  const secretCandidate = rec["secret"] ?? rec["token"];
  if (
    typeof secretCandidate !== "string" ||
    !secretCandidate.startsWith("oe_user_")
  ) {
    throw new Error(
      "Local workspace did not return a valid oe_user_ personal token",
    );
  }
  return {
    tokenId: typeof rec["id"] === "string" ? rec["id"] : null,
    userId: typeof rec["userId"] === "string" ? rec["userId"] : null,
    personalToken: secretCandidate,
    email,
  };
}

const VALID_INVALIDATION_KINDS = new Set([
  "created",
  "updated",
  "deleted",
  "unknown",
]);

function parseInvalidationHint(rawData: string): InvalidationHint | null {
  try {
    const parsed = JSON.parse(rawData) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const r = parsed as Record<string, unknown>;
    if (
      typeof r["organizationId"] !== "string" ||
      typeof r["module"] !== "string" ||
      typeof r["entity"] !== "string" ||
      typeof r["id"] !== "string" ||
      typeof r["kind"] !== "string"
    ) {
      return null;
    }
    return {
      organizationId: r["organizationId"],
      module: r["module"],
      entity: r["entity"],
      id: r["id"],
      kind: VALID_INVALIDATION_KINDS.has(r["kind"])
        ? (r["kind"] as InvalidationHint["kind"])
        : "unknown",
    };
  } catch {
    return null;
  }
}

export class WorkspaceClient {
  readonly workspaceId: string;
  readonly origin: string;
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #minBackoffMs: number;
  readonly #maxBackoffMs: number;
  #sseController: AbortController | null = null;
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #stopped = false;
  #streamHandlers:
    | {
        readonly onHint: (hint: InvalidationHint) => void;
        readonly onStateChange?: (connected: boolean, error: string | null) => void;
      }
    | null = null;

  constructor(options: WorkspaceClientOptions) {
    this.workspaceId = options.workspaceId;
    this.origin = normalizeWorkspaceOrigin(options.baseUrl);
    if (!options.token || !options.token.trim()) {
      throw new Error("Workspace personal token is required");
    }
    this.#token = options.token.trim();
    this.#fetch = options.fetchFn ?? globalThis.fetch;
    this.#minBackoffMs = options.minBackoffMs ?? 1_000;
    this.#maxBackoffMs = options.maxBackoffMs ?? 30_000;
  }

  /**
   * Calls `POST /api/actions` using `Authorization: Bearer oe_user_...`
   * and intentionally omits the `Origin` header (non-browser sidecar request).
   */
  async callAction<TResult>(
    action: string,
    input: unknown,
    idempotencyKey?: string,
    signal?: AbortSignal,
  ): Promise<TResult> {
    const url = `${this.origin}/api/actions`;
    const body = JSON.stringify({
      action,
      input,
      ...(idempotencyKey ? { idempotencyKey } : {}),
    });

    const response = await fetchNoRedirect(this.#fetch, url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.#token}`,
      },
      body,
      ...(signal ? { signal } : {}),
    });

    const text = await response.text();
    const payload = parseJsonBodyText(text);

    if (!response.ok) {
      const errorMsg =
        payload &&
        typeof payload === "object" &&
        typeof (payload as { error?: unknown }).error === "string"
          ? (payload as { error: string }).error
          : `Action ${action} failed with HTTP ${response.status}`;
      const errorCode =
        payload &&
        typeof payload === "object" &&
        typeof (payload as { code?: unknown }).code === "string"
          ? (payload as { code: string }).code
          : undefined;
      throw new WorkspaceActionError(response.status, errorMsg, errorCode);
    }

    if (
      payload &&
      typeof payload === "object" &&
      Object.hasOwn(payload, "result")
    ) {
      return (payload as { result: TResult }).result;
    }
    return payload as TResult;
  }

  /**
   * Calls `POST /api/mcp` using `Authorization: Bearer oe_user_...`
   * with `redirect: "manual"` and explicit 3xx rejection.
   */
  async callMcp<TResult = unknown>(
    body: unknown,
    options: CallMcpOptions = {},
  ): Promise<TResult> {
    const url = new URL(`${this.origin}/api/mcp`);
    if (options.tools) {
      url.searchParams.set("tools", options.tools);
    }
    if (options.meta === true) {
      url.searchParams.set("meta", "1");
    } else if (options.meta === false) {
      url.searchParams.set("meta", "0");
    }

    const serializedBody =
      typeof body === "string" ? body : JSON.stringify(body);
    let requestId: unknown;
    if (body && typeof body === "object" && !Array.isArray(body)) {
      if (Object.hasOwn(body, "id")) {
        requestId = (body as { id?: unknown }).id;
      }
    } else if (typeof body === "string") {
      try {
        const parsedReq = JSON.parse(body) as unknown;
        if (
          parsedReq &&
          typeof parsedReq === "object" &&
          !Array.isArray(parsedReq) &&
          Object.hasOwn(parsedReq, "id")
        ) {
          requestId = (parsedReq as { id?: unknown }).id;
        }
      } catch {
        // Non-JSON string body
      }
    }

    const isValidRpcEnvelope = (
      val: unknown,
    ): val is Record<string, unknown> => {
      if (!val || typeof val !== "object" || Array.isArray(val)) {
        return false;
      }
      const rec = val as Record<string, unknown>;
      if (requestId !== undefined) {
        if (!Object.hasOwn(rec, "id") || rec["id"] !== requestId) {
          return false;
        }
      }
      const hasResultField =
        Object.hasOwn(rec, "result") && rec["result"] !== undefined;
      const hasErrorField =
        Object.hasOwn(rec, "error") && rec["error"] !== undefined;
      if (hasResultField && hasErrorField) {
        return false;
      }
      const hasValidResult = hasResultField && rec["result"] !== null;
      const hasValidError =
        hasErrorField &&
        rec["error"] !== null &&
        typeof rec["error"] === "object" &&
        !Array.isArray(rec["error"]);
      return hasValidResult || hasValidError;
    };

    const response = await fetchNoRedirect(this.#fetch, url.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        Authorization: `Bearer ${this.#token}`,
      },
      body: serializedBody,
      ...(options.signal ? { signal: options.signal } : {}),
    });

    const contentType =
      response.headers.get("content-type")?.toLowerCase() ?? "";
    const text = await response.text();

    if (!response.ok) {
      const errPayload = parseJsonBodyText(text);
      const errorMsg =
        errPayload &&
        typeof errPayload === "object" &&
        typeof (errPayload as { error?: unknown }).error === "string"
          ? (errPayload as { error: string }).error
          : `MCP request failed with HTTP ${response.status}`;
      const errorCode =
        errPayload &&
        typeof errPayload === "object" &&
        typeof (errPayload as { code?: unknown }).code === "string"
          ? (errPayload as { code: string }).code
          : undefined;
      throw new WorkspaceActionError(response.status, errorMsg, errorCode);
    }

    options.onResponseHeaders?.(response.headers);

    if (contentType.includes("text/event-stream")) {
      const events = extractSseJsonPayloads(text);
      const rpcReply = [...events].reverse().find(isValidRpcEnvelope);
      if (!rpcReply) {
        throw new WorkspaceActionError(
          502,
          "Malformed or missing JSON-RPC result in MCP SSE response",
        );
      }
      return rpcReply as TResult;
    }

    const parsed = parseJsonBodyText(text);
    if (!isValidRpcEnvelope(parsed)) {
      throw new WorkspaceActionError(
        502,
        "Malformed or missing JSON-RPC result in MCP response",
      );
    }
    return parsed as TResult;
  }

  /**
   * Connects to `GET /api/events` SSE stream and delivers `event: invalidation`
   * hints to `onHint`. Reconnects on disconnect with exponential backoff + jitter.
   * Zero periodic polling when idle.
   */
  startEventStream(handlers: {
    readonly onHint: (hint: InvalidationHint) => void;
    readonly onStateChange?: (connected: boolean, error: string | null) => void;
  }): void {
    this.stopEventStream();
    this.#streamHandlers = handlers;
    this.#stopped = false;
    let attempt = 0;

    const scheduleReconnect = () => {
      if (this.#stopped) return;
      const exp = Math.min(
        this.#maxBackoffMs,
        this.#minBackoffMs * Math.pow(2, attempt),
      );
      const jitter = Math.floor(Math.random() * Math.max(100, exp * 0.25));
      attempt = Math.min(attempt + 1, 10);
      this.#reconnectTimer = setTimeout(() => {
        this.#reconnectTimer = undefined;
        if (!this.#stopped) {
          void connect();
        }
      }, exp + jitter);
      this.#reconnectTimer.unref?.();
    };

    const connect = async () => {
      if (this.#stopped) return;
      const controller = new AbortController();
      this.#sseController = controller;
      try {
        const res = await fetchNoRedirect(
          this.#fetch,
          `${this.origin}/api/events`,
          {
            method: "GET",
            headers: {
              Accept: "text/event-stream",
              Authorization: `Bearer ${this.#token}`,
            },
            signal: controller.signal,
          },
        );

        if (!res.ok || !res.body) {
          if (!this.#stopped && !controller.signal.aborted) {
            handlers.onStateChange?.(
              false,
              `Event stream failed with HTTP ${res.status}`,
            );
            scheduleReconnect();
          }
          return;
        }

        attempt = 0;
        handlers.onStateChange?.(true, null);

        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffer = "";
        let currentEvent = "message";
        let currentDataLines: string[] = [];

        const flushFrame = () => {
          if (currentDataLines.length === 0) {
            currentEvent = "message";
            return;
          }
          const data = currentDataLines.join("\n");
          if (currentEvent === "invalidation") {
            const hint = parseInvalidationHint(data);
            if (hint) {
              handlers.onHint(hint);
            }
          }
          currentEvent = "message";
          currentDataLines = [];
        };

        try {
          while (!this.#stopped && !controller.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });

            let newlineIdx: number;
            while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
              const rawLine = buffer.slice(0, newlineIdx);
              buffer = buffer.slice(newlineIdx + 1);
              const line = rawLine.endsWith("\r")
                ? rawLine.slice(0, -1)
                : rawLine;

              if (line === "") {
                flushFrame();
                continue;
              }
              if (line.startsWith(":")) {
                continue;
              }
              if (line.startsWith("event:")) {
                currentEvent = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                currentDataLines.push(line.slice(5).trimStart());
              }
            }
          }
        } finally {
          reader.releaseLock();
        }

        if (!this.#stopped && !controller.signal.aborted) {
          handlers.onStateChange?.(false, "Event stream disconnected");
          scheduleReconnect();
        }
      } catch (err) {
        if (this.#stopped || controller.signal.aborted) return;
        const message =
          err instanceof Error ? err.message : "Event stream error";
        handlers.onStateChange?.(false, message);
        scheduleReconnect();
      }
    };

    void connect();
  }

  reconnectEventStream(): void {
    if (!this.#streamHandlers) return;
    this.startEventStream(this.#streamHandlers);
  }

  stopEventStream(): void {
    this.#stopped = true;
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    if (this.#sseController) {
      this.#sseController.abort();
      this.#sseController = null;
    }
  }
}
