import type { InvalidationHint } from "./types.ts";

export class WorkspaceActionError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "WorkspaceActionError";
    this.status = status;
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

    const response = await this.#fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.#token}`,
      },
      body,
      ...(signal ? { signal } : {}),
    });

    const text = await response.text();
    let payload: unknown = null;
    if (text.trim()) {
      try {
        payload = JSON.parse(text) as unknown;
      } catch {
        payload = null;
      }
    }

    if (!response.ok) {
      const errorMsg =
        payload &&
        typeof payload === "object" &&
        typeof (payload as { error?: unknown }).error === "string"
          ? (payload as { error: string }).error
          : `Action ${action} failed with HTTP ${response.status}`;
      throw new WorkspaceActionError(response.status, errorMsg);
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
   * Connects to `GET /api/events` SSE stream and delivers `event: invalidation`
   * hints to `onHint`. Reconnects on disconnect with exponential backoff + jitter.
   * Zero periodic polling when idle.
   */
  startEventStream(handlers: {
    readonly onHint: (hint: InvalidationHint) => void;
    readonly onStateChange?: (connected: boolean, error: string | null) => void;
  }): void {
    this.stopEventStream();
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
        const res = await this.#fetch(`${this.origin}/api/events`, {
          method: "GET",
          headers: {
            Accept: "text/event-stream",
            Authorization: `Bearer ${this.#token}`,
          },
          signal: controller.signal,
        });

        if (!res.ok || !res.body) {
          handlers.onStateChange?.(
            false,
            `Event stream failed with HTTP ${res.status}`,
          );
          scheduleReconnect();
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
          while (!this.#stopped) {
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

        if (!this.#stopped) {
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
