import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  createPostgresListenClient,
  type CommittedMutationEvent,
  type Db,
  type PostgresListenClient,
  type PostgresListenHandle,
  type Principal,
} from "@owneverything/core";
import {
  actionErrorResponse,
  resolveRequestAuthHeaders,
  resolveWorkspacePrincipal,
} from "./http.ts";
import { getWorkspace, type Workspace } from "./workspace.ts";

export const LIVE_EVENTS_CHANNEL = "owneverything_invalidations";
export const MAX_NOTIFY_BYTES = 7500;
export const DEFAULT_IDLE_UNLISTEN_MS = 5_000;
export const SSE_HEARTBEAT_INTERVAL_MS = 25_000;

export type InvalidationKind = "created" | "updated" | "deleted" | "unknown";

export interface InvalidationHint {
  organizationId: string;
  module: string;
  entity: string;
  id: string;
  kind: InvalidationKind;
}

const VALID_KINDS = new Set<InvalidationKind>([
  "created",
  "updated",
  "deleted",
  "unknown",
]);

const CREATED_VERBS = new Set([
  "create",
  "add",
  "send",
  "request",
  "register",
  "issue",
]);
const DELETED_VERBS = new Set([
  "delete",
  "remove",
  "archive",
  "revoke",
  "cancel",
]);
const UPDATED_VERBS = new Set([
  "update",
  "edit",
  "move",
  "restore",
  "resolve",
  "approve",
  "reject",
  "veto",
  "runNow",
  "pause",
  "resume",
  "triage",
  "assign",
  "complete",
]);

function kindFromVerb(verb: string): InvalidationKind {
  if (CREATED_VERBS.has(verb)) return "created";
  if (DELETED_VERBS.has(verb)) return "deleted";
  if (UPDATED_VERBS.has(verb)) return "updated";
  return "unknown";
}

function readStringId(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const id = (value as { id?: unknown }).id;
  return typeof id === "string" ? id : "";
}

function mapActionModule(rawModule: string, secondSegment: string | undefined): string {
  if (rawModule === "workspace") {
    if (secondSegment === "approval") return "approvals";
    if (secondSegment === "notification") return "notifications";
    if (secondSegment === "agent") return "agents";
    if (secondSegment === "member" || secondSegment === "team") return "team";
    if (secondSegment === "app") return "catalog";
  }
  if (rawModule === "team") return "team";
  return rawModule;
}

function sanitizeHint(hint: InvalidationHint): InvalidationHint {
  return {
    organizationId: hint.organizationId,
    module: hint.module,
    entity: hint.entity,
    id: hint.id,
    kind: VALID_KINDS.has(hint.kind) ? hint.kind : "unknown",
  };
}

function deduplicateHints(hints: readonly InvalidationHint[]): InvalidationHint[] {
  const seen = new Set<string>();
  const unique: InvalidationHint[] = [];
  for (const raw of hints) {
    const hint = sanitizeHint(raw);
    const key = `${hint.organizationId}:${hint.module}:${hint.entity}:${hint.id}:${hint.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(hint);
  }
  return unique;
}

const NOOP_EMPTY_TOUCHED_ACTIONS = new Set([
  "agents.paired.claimRun",
  "automations.schedule.claimPaired",
  "automations.schedule.dispatch",
  "automations.schedule.sweep",
  "agents.worker.claimRun",
  "agents.worker.sweepExpiredRuns",
  "agents.worker.tickHeartbeats",
  "agents.worker.enqueueFromEvent",
  "agents.managed.heartbeat",
  "agents.managed.validationClaim",
  "billing.email.claim",
  "billing.paymentLink.claim",
  "broadcasts.delivery.claim",
  "broadcasts.delivery.claimBatch",
  "broadcasts.delivery.finishBatch",
  "broadcasts.campaign.saveAudienceSnapshot",
  "inbox.worker.claim",
  "memory.worker.claim",
  "support.email.claim",
  "remote-plugins.worker.claim",
  "remote-plugins.app.worker.claimDelivery",
  "remote-plugins.app.worker.enqueueEvent",
  "workspace.notificationDelivery.claim",
  "workspace.approval.expireSweep",
]);

/**
 * Derives privacy-safe `InvalidationHint`s from a committed `ActionRuntime`
 * mutation. Never includes titles, descriptions, payloads, emails, or names.
 */
export function hintsFromCommittedMutation(
  event: CommittedMutationEvent,
): InvalidationHint[] {
  const parts = event.action.split(".");
  const verb = parts.length >= 2 ? (parts[parts.length - 1] ?? "") : "";
  const kind = kindFromVerb(verb);
  const hints: InvalidationHint[] = [];

  if (event.pendingApprovalId) {
    hints.push({
      organizationId: event.organizationId,
      module: "approvals",
      entity: "approval",
      id: event.pendingApprovalId,
      kind: "created",
    });
  }

  for (const ref of event.touched) {
    const refKind =
      event.action === "automations.schedule.reportPaired" &&
      ref.module === "agents" &&
      ref.type === "run"
        ? "created"
        : kind;
    hints.push({
      organizationId: event.organizationId,
      module: ref.module,
      entity: ref.type,
      id: ref.id,
      kind: refKind,
    });
  }

  if (event.action === "automations.schedule.reportPaired") {
    const agentRunId = (event.result as { agentRunId?: unknown } | null)
      ?.agentRunId;
    if (typeof agentRunId === "string" && agentRunId.length > 0) {
      hints.push({
        organizationId: event.organizationId,
        module: "agents",
        entity: "run",
        id: agentRunId,
        kind: "created",
      });
    }
  }

  if (
    !event.pendingApprovalId &&
    event.touched.length === 0 &&
    !NOOP_EMPTY_TOUCHED_ACTIONS.has(event.action)
  ) {
    const rawModule = parts[0] || "workspace";
    const entity =
      parts.length >= 3
        ? parts.slice(1, -1).join(".")
        : parts[1] || "record";
    const module = mapActionModule(rawModule, parts[1]);
    const id = readStringId(event.result) || readStringId(event.input);
    hints.push({
      organizationId: event.organizationId,
      module,
      entity,
      id,
      kind,
    });
  }

  return deduplicateHints(hints);
}

interface NotifyEnvelope {
  originId: string;
  hints: InvalidationHint[];
}

/**
 * Chunks hints into UTF-8 payloads bounded by `maxBytes` (default 7500 bytes,
 * safely under PostgreSQL's 8000-byte `NOTIFY` limit). Oversized single-hint IDs
 * are cleared to `""` before emitting.
 */
export function encodeNotifyPayloads(
  originId: string,
  hints: readonly InvalidationHint[],
  maxBytes = MAX_NOTIFY_BYTES,
): string[] {
  const payloads: string[] = [];
  let batch: InvalidationHint[] = [];

  const fits = (nextHints: InvalidationHint[]) =>
    Buffer.byteLength(JSON.stringify({ originId, hints: nextHints }), "utf8") <=
    maxBytes;

  for (const raw of hints) {
    let candidate = sanitizeHint(raw);
    if (!fits([candidate])) {
      candidate = { ...candidate, id: "" };
      if (!fits([candidate])) {
        continue;
      }
    }

    if (batch.length > 0 && !fits([...batch, candidate])) {
      payloads.push(JSON.stringify({ originId, hints: batch }));
      batch = [candidate];
    } else {
      batch.push(candidate);
    }
  }

  if (batch.length > 0) {
    payloads.push(JSON.stringify({ originId, hints: batch }));
  }

  return payloads;
}

function parseNotifyPayload(raw: string): NotifyEnvelope | null {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object") return null;
    const envelope = parsed as { originId?: unknown; hints?: unknown };
    if (
      typeof envelope.originId !== "string" ||
      !Array.isArray(envelope.hints)
    ) {
      return null;
    }
    const hints: InvalidationHint[] = [];
    for (const item of envelope.hints) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      if (
        typeof record["organizationId"] !== "string" ||
        typeof record["module"] !== "string" ||
        typeof record["entity"] !== "string" ||
        typeof record["id"] !== "string" ||
        typeof record["kind"] !== "string"
      ) {
        continue;
      }
      hints.push(
        sanitizeHint({
          organizationId: record["organizationId"],
          module: record["module"],
          entity: record["entity"],
          id: record["id"],
          kind: record["kind"] as InvalidationKind,
        }),
      );
    }
    return { originId: envelope.originId, hints };
  } catch {
    return null;
  }
}

interface SubscriptionEntry {
  listener: (hint: InvalidationHint) => void;
  onClose?: (() => void) | undefined;
}

export interface LiveEventsBrokerOptions {
  connectionString: string;
  listenConnectionString?: string;
  db: Db;
  idleUnlistenMs?: number;
  createListenClient?: (connectionString: string) => PostgresListenClient;
  enablePostgresListen?: boolean;
}

/**
 * Scale-to-zero-safe live invalidation broker.
 *
 * Construction is 100% lazy (zero DB/network calls). Opens a dedicated
 * `LISTEN` connection only when active subscribers > 0, and closes it after
 * `idleUnlistenMs` when the last subscriber disconnects.
 */
export class LiveEventsBroker {
  readonly #connectionString: string;
  readonly #listenConnectionString?: string;
  readonly #db: Db;
  readonly #idleUnlistenMs: number;
  readonly #createListenClient: (connectionString: string) => PostgresListenClient;
  readonly #enablePostgresListen: boolean;
  readonly #originId = randomUUID();
  readonly #subscribers = new Map<string, Set<SubscriptionEntry>>();
  readonly #inFlightPublishes = new Set<Promise<void>>();
  #totalSubscribers = 0;
  #listenClient: PostgresListenClient | null = null;
  #listenHandle: PostgresListenHandle | null = null;
  #listenPromise: Promise<void> | null = null;
  #unlistenTimer: NodeJS.Timeout | undefined;
  #retryTimer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(options: LiveEventsBrokerOptions) {
    this.#connectionString = options.connectionString;
    if (options.listenConnectionString !== undefined) {
      this.#listenConnectionString = options.listenConnectionString;
    }
    this.#db = options.db;
    this.#idleUnlistenMs = options.idleUnlistenMs ?? DEFAULT_IDLE_UNLISTEN_MS;
    this.#createListenClient =
      options.createListenClient ?? createPostgresListenClient;
    this.#enablePostgresListen = options.enablePostgresListen ?? true;
  }

  get originId(): string {
    return this.#originId;
  }

  get subscriberCount(): number {
    return this.#totalSubscribers;
  }

  async publish(hints: readonly InvalidationHint[]): Promise<void> {
    const clean = deduplicateHints(hints);
    if (clean.length === 0) return;

    for (const hint of clean) {
      this.#dispatchToLocalSubscribers(hint);
    }

    if (this.#closed) return;

    const payloads = encodeNotifyPayloads(this.#originId, clean);
    if (payloads.length === 0) return;

    const publishPromise = (async () => {
      try {
        for (const payload of payloads) {
          if (this.#closed) break;
          await this.#db.execute(
            sql`select pg_notify(${LIVE_EVENTS_CHANNEL}, ${payload})`,
          );
        }
      } catch {
        // Best-effort cross-process notification: never fail a committed mutation.
      }
    })().finally(() => {
      this.#inFlightPublishes.delete(publishPromise);
    });

    this.#inFlightPublishes.add(publishPromise);
    await publishPromise;
  }

  subscribe(
    organizationId: string,
    listener: (hint: InvalidationHint) => void,
    onClose?: () => void,
  ): () => void {
    if (this.#closed) {
      if (onClose) {
        try {
          onClose();
        } catch {
          // Ignore stream cleanup failures on already-closed broker.
        }
      }
      return () => {};
    }

    if (this.#unlistenTimer) {
      clearTimeout(this.#unlistenTimer);
      this.#unlistenTimer = undefined;
    }

    const entry: SubscriptionEntry = { listener, onClose };
    let orgSet = this.#subscribers.get(organizationId);
    if (!orgSet) {
      orgSet = new Set();
      this.#subscribers.set(organizationId, orgSet);
    }
    orgSet.add(entry);
    this.#totalSubscribers += 1;

    if (
      this.#enablePostgresListen &&
      !this.#listenHandle &&
      !this.#listenPromise
    ) {
      void this.#ensureListening();
    }

    let active = true;
    return () => {
      if (!active) return;
      active = false;
      const set = this.#subscribers.get(organizationId);
      if (set) {
        set.delete(entry);
        if (set.size === 0) {
          this.#subscribers.delete(organizationId);
        }
      }
      this.#totalSubscribers = Math.max(0, this.#totalSubscribers - 1);

      if (this.#totalSubscribers === 0) {
        if (this.#retryTimer) {
          clearTimeout(this.#retryTimer);
          this.#retryTimer = undefined;
        }
        if (
          this.#enablePostgresListen &&
          !this.#closed &&
          !this.#unlistenTimer &&
          (this.#listenClient || this.#listenHandle || this.#listenPromise)
        ) {
          this.#unlistenTimer = setTimeout(() => {
            this.#unlistenTimer = undefined;
            if (this.#totalSubscribers === 0) {
              void this.#teardownListenClient();
            }
          }, this.#idleUnlistenMs).unref();
        }
      }
    };
  }

  async close(): Promise<void> {
    this.#closed = true;
    if (this.#unlistenTimer) {
      clearTimeout(this.#unlistenTimer);
      this.#unlistenTimer = undefined;
    }
    if (this.#retryTimer) {
      clearTimeout(this.#retryTimer);
      this.#retryTimer = undefined;
    }

    const closeCallbacks: Array<() => void> = [];
    for (const set of this.#subscribers.values()) {
      for (const entry of set) {
        if (entry.onClose) closeCallbacks.push(entry.onClose);
      }
    }
    this.#subscribers.clear();
    this.#totalSubscribers = 0;

    for (const closeStream of closeCallbacks) {
      try {
        closeStream();
      } catch {
        // Ignore stream cleanup failures during shutdown.
      }
    }

    await Promise.allSettled([...this.#inFlightPublishes]);
    if (this.#listenPromise) {
      await this.#listenPromise.catch(() => {});
    }
    await this.#teardownListenClient();
  }

  #dispatchToLocalSubscribers(hint: InvalidationHint): void {
    const orgSet = this.#subscribers.get(hint.organizationId);
    if (!orgSet || orgSet.size === 0) return;
    for (const entry of [...orgSet]) {
      try {
        entry.listener(hint);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  #handleNotify(rawPayload: string): void {
    const envelope = parseNotifyPayload(rawPayload);
    if (!envelope || envelope.originId === this.#originId) return;
    for (const hint of envelope.hints) {
      this.#dispatchToLocalSubscribers(hint);
    }
  }

  #resolveListenUrl(): string {
    return (
      this.#listenConnectionString ??
      (process.env["DATABASE_DIRECT_URL"]?.trim() || this.#connectionString)
    );
  }

  #ensureListening(): Promise<void> {
    if (
      !this.#enablePostgresListen ||
      this.#closed ||
      this.#totalSubscribers === 0
    ) {
      return Promise.resolve();
    }
    if (this.#listenHandle) {
      return Promise.resolve();
    }
    if (this.#listenPromise) {
      return this.#listenPromise;
    }

    const promise = this.#connectAndListen().finally(() => {
      if (this.#listenPromise === promise) {
        this.#listenPromise = null;
      }
      if (
        !this.#closed &&
        this.#totalSubscribers > 0 &&
        !this.#listenClient &&
        !this.#listenHandle &&
        !this.#retryTimer
      ) {
        if (this.#unlistenTimer) {
          clearTimeout(this.#unlistenTimer);
          this.#unlistenTimer = undefined;
        }
        void this.#ensureListening();
      }
    });
    this.#listenPromise = promise;
    return promise;
  }

  async #connectAndListen(): Promise<void> {
    const client = this.#createListenClient(this.#resolveListenUrl());
    this.#listenClient = client;
    try {
      const handle = await client.listen(LIVE_EVENTS_CHANNEL, (payload) =>
        this.#handleNotify(payload),
      );
      if (
        this.#closed ||
        this.#totalSubscribers === 0 ||
        this.#listenClient !== client
      ) {
        await handle.unlisten().catch(() => {});
        await client.end({ timeout: 0 }).catch(() => {});
        if (this.#listenClient === client) {
          this.#listenClient = null;
        }
        return;
      }
      this.#listenHandle = handle;
    } catch {
      const wasCurrentClient = this.#listenClient === client;
      if (wasCurrentClient) {
        this.#listenClient = null;
      }
      await client.end({ timeout: 0 }).catch(() => {});
      if (
        wasCurrentClient &&
        !this.#closed &&
        this.#totalSubscribers > 0 &&
        !this.#retryTimer
      ) {
        this.#retryTimer = setTimeout(() => {
          this.#retryTimer = undefined;
          if (!this.#closed && this.#totalSubscribers > 0) {
            void this.#ensureListening();
          }
        }, 1_000).unref();
      }
    }
  }

  async #teardownListenClient(): Promise<void> {
    const handle = this.#listenHandle;
    const client = this.#listenClient;
    this.#listenHandle = null;
    this.#listenClient = null;
    if (handle) {
      await handle.unlisten().catch(() => {});
    }
    if (client) {
      await client.end({ timeout: 0 }).catch(() => {});
    }
  }
}

export async function handleLiveEvents(
  request: Request,
  workspace: Workspace,
): Promise<Response> {
  if (!workspace) {
    return new Response("Live events are disabled in demo mode", {
      status: 404,
      headers: { "Cache-Control": "no-store", Vary: "Origin" },
    });
  }

  let principal: Principal;
  try {
    const authHeaders = resolveRequestAuthHeaders(
      request,
      workspace.config.baseURL,
      { allowSameOriginGetCookie: true },
    );
    principal = await resolveWorkspacePrincipal(workspace, authHeaders);
  } catch (error) {
    return actionErrorResponse(error);
  }

  const encoder = new TextEncoder();
  let cleanup = () => {};
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let heartbeat: NodeJS.Timeout | undefined;
      let unsubscribe = () => {};

      const closeStream = () => {
        if (closed) return;
        closed = true;
        if (heartbeat) {
          clearInterval(heartbeat);
          heartbeat = undefined;
        }
        request.signal.removeEventListener("abort", closeStream);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // Stream may already be closed or cancelled.
        }
      };
      cleanup = closeStream;

      if (request.signal.aborted) {
        closeStream();
        return;
      }

      controller.enqueue(encoder.encode(": connected\n\nretry: 5000\n\n"));

      unsubscribe = workspace.platform.liveEvents.subscribe(
        principal.organizationId,
        (hint) => {
          if (closed) return;
          const safeHint = sanitizeHint(hint);
          try {
            controller.enqueue(
              encoder.encode(
                `event: invalidation\ndata: ${JSON.stringify(safeHint)}\n\n`,
              ),
            );
          } catch {
            closeStream();
          }
        },
        closeStream,
      );

      if (closed) {
        unsubscribe();
        return;
      }

      heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch {
          closeStream();
        }
      }, SSE_HEARTBEAT_INTERVAL_MS);
      heartbeat.unref();

      request.signal.addEventListener("abort", closeStream, { once: true });
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
      Vary: "Origin",
    },
  });
}

export const liveEventHandlers: {
  GET: (context: { request: Request }) => Promise<Response>;
} = {
  GET: ({ request }) => handleLiveEvents(request, getWorkspace()),
};
