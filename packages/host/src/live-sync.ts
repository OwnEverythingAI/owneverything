import { useEffect, useRef } from "react";
import { QueryClient } from "@tanstack/react-query";
import { BADGE_REFRESH_EVENT } from "@owneverything/core/web";

export type InvalidationKind = "created" | "updated" | "deleted" | "unknown";

export interface InvalidationHint {
  organizationId: string;
  module: string;
  entity: string;
  id: string;
  kind: InvalidationKind;
}

export const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
export const DEFAULT_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const ACTIVITY_THROTTLE_MS = 10_000;
const EVENTS_ENDPOINT = "/api/events";

const ACTIVITY_EVENTS = [
  "pointerdown",
  "keydown",
  "scroll",
  "mousemove",
  "focus",
] as const;

export function createWorkspaceQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: 30_000,
        retry: 1,
        refetchOnWindowFocus: false,
      },
    },
  });
}

export interface LiveSyncOptions {
  enabled: boolean;
  queryClient: QueryClient;
  idleTimeoutMs?: number;
  onReconnect?: () => void;
  onInvalidation?: (hint: InvalidationHint) => void;
}

export interface EventSourceLike {
  addEventListener(
    type: string,
    listener: (event: MessageEvent<string>) => void,
  ): void;
  removeEventListener(
    type: string,
    listener: (event: MessageEvent<string>) => void,
  ): void;
  close(): void;
}

export interface LiveSyncEnvironment {
  createEventSource?: (url: string) => EventSourceLike;
  document?: Pick<
    Document,
    "visibilityState" | "addEventListener" | "removeEventListener"
  >;
  window?: Pick<
    Window,
    "addEventListener" | "removeEventListener" | "dispatchEvent"
  >;
  now?: () => number;
  setTimeout?: (cb: () => void, ms: number) => ReturnType<typeof globalThis.setTimeout>;
  clearTimeout?: (id: ReturnType<typeof globalThis.setTimeout>) => void;
}

function parseHint(raw: unknown): InvalidationHint | null {
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record["organizationId"] !== "string" ||
      typeof record["module"] !== "string" ||
      typeof record["entity"] !== "string" ||
      typeof record["id"] !== "string"
    ) {
      return null;
    }
    const kind = record["kind"];
    const normalizedKind: InvalidationKind =
      kind === "created" ||
      kind === "updated" ||
      kind === "deleted" ||
      kind === "unknown"
        ? kind
        : "unknown";
    return {
      organizationId: record["organizationId"],
      module: record["module"],
      entity: record["entity"],
      id: record["id"],
      kind: normalizedKind,
    };
  } catch {
    return null;
  }
}

export function createLiveSyncController(
  options: LiveSyncOptions,
  env: LiveSyncEnvironment = {},
): () => void {
  const doc = env.document ?? (typeof document !== "undefined" ? document : undefined);
  const win = env.window ?? (typeof window !== "undefined" ? window : undefined);
  const createEventSource =
    env.createEventSource ??
    (typeof EventSource !== "undefined"
      ? (url: string) => new EventSource(url)
      : undefined);

  if (!options.enabled || !doc || !win || !createEventSource) {
    return () => {};
  }

  const now = env.now ?? (() => Date.now());
  const setTimer = env.setTimeout ?? ((cb, ms) => globalThis.setTimeout(cb, ms));
  const clearTimer = env.clearTimeout ?? ((id) => globalThis.clearTimeout(id));
  const idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  let es: EventSourceLike | null = null;
  let idle = false;
  let disconnectedByPause = false;
  let disposed = false;
  let idleTimer: ReturnType<typeof globalThis.setTimeout> | undefined;
  let lastActivityResetAt = now();

  const isVisible = () => doc.visibilityState === "visible";

  const clearIdleTimer = () => {
    if (idleTimer !== undefined) {
      clearTimer(idleTimer);
      idleTimer = undefined;
    }
  };

  const onInvalidationMessage = (event: MessageEvent<string>) => {
    const hint = parseHint(event.data);
    if (!hint) return;
    void options.queryClient.invalidateQueries({
      predicate: (query) => query.queryKey[0] === hint.module,
    });
    if (typeof CustomEvent === "function") {
      win.dispatchEvent(
        new CustomEvent<InvalidationHint>(LIVE_INVALIDATION_EVENT, {
          detail: hint,
        }),
      );
    } else {
      const fallback = new Event(LIVE_INVALIDATION_EVENT) as Event & {
        detail?: InvalidationHint;
      };
      fallback.detail = hint;
      win.dispatchEvent(fallback);
    }
    win.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
    options.onInvalidation?.(hint);
  };

  const closeStream = (markPaused: boolean) => {
    if (es) {
      es.removeEventListener("invalidation", onInvalidationMessage);
      es.close();
      es = null;
    }
    if (markPaused) {
      disconnectedByPause = true;
    }
  };

  const scheduleIdleTimer = () => {
    clearIdleTimer();
    if (disposed || !isVisible() || idle) return;
    idleTimer = setTimer(() => {
      idleTimer = undefined;
      if (disposed || idle) return;
      idle = true;
      closeStream(true);
    }, idleTimeoutMs);
    if (
      idleTimer &&
      typeof idleTimer === "object" &&
      "unref" in idleTimer &&
      typeof idleTimer.unref === "function"
    ) {
      idleTimer.unref();
    }
  };

  const openStream = () => {
    if (disposed || !isVisible() || idle || es) return;
    if (disconnectedByPause) {
      disconnectedByPause = false;
      void options.queryClient.invalidateQueries();
      win.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
      options.onReconnect?.();
    }
    const nextEs = createEventSource(EVENTS_ENDPOINT);
    nextEs.addEventListener("invalidation", onInvalidationMessage);
    es = nextEs;
  };

  const onVisibilityChange = () => {
    if (disposed) return;
    if (isVisible()) {
      idle = false;
      lastActivityResetAt = now();
      scheduleIdleTimer();
      openStream();
    } else {
      clearIdleTimer();
      closeStream(true);
    }
  };

  const onActivity = () => {
    if (disposed || !isVisible()) return;
    const current = now();
    if (idle) {
      idle = false;
      lastActivityResetAt = current;
      scheduleIdleTimer();
      openStream();
      return;
    }
    if (current - lastActivityResetAt >= ACTIVITY_THROTTLE_MS) {
      lastActivityResetAt = current;
      scheduleIdleTimer();
    }
    if (!es && disconnectedByPause) {
      openStream();
    }
  };

  doc.addEventListener("visibilitychange", onVisibilityChange);
  for (const eventName of ACTIVITY_EVENTS) {
    win.addEventListener(eventName, onActivity, { passive: true });
  }

  if (isVisible()) {
    scheduleIdleTimer();
    openStream();
  } else {
    disconnectedByPause = true;
  }

  return () => {
    disposed = true;
    doc.removeEventListener("visibilitychange", onVisibilityChange);
    for (const eventName of ACTIVITY_EVENTS) {
      win.removeEventListener(eventName, onActivity);
    }
    clearIdleTimer();
    closeStream(false);
  };
}

export function useLiveSync(options: LiveSyncOptions): void {
  const onReconnectRef = useRef(options.onReconnect);
  const onInvalidationRef = useRef(options.onInvalidation);
  onReconnectRef.current = options.onReconnect;
  onInvalidationRef.current = options.onInvalidation;

  useEffect(() => {
    return createLiveSyncController({
      enabled: options.enabled,
      queryClient: options.queryClient,
      ...(options.idleTimeoutMs !== undefined
        ? { idleTimeoutMs: options.idleTimeoutMs }
        : {}),
      onReconnect: () => onReconnectRef.current?.(),
      onInvalidation: (hint) => onInvalidationRef.current?.(hint),
    });
  }, [options.enabled, options.queryClient, options.idleTimeoutMs]);
}
