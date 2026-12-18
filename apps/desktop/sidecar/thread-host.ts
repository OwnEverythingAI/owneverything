import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SemanticMcpGateway } from "./gateway/semantic-gateway.ts";
import { assertGrantedWorkingDir } from "./policy.ts";
import type { SessionPool } from "./providers/session-pool.ts";
import type {
  CapabilityProfile,
  DriverCapabilities,
  DriverSessionEvent,
  EnvironmentKind,
  ExecutionPolicy,
  ProviderDriver,
  ProviderSessionHandle,
  ThreadAttachment,
  TierDecision,
  WorkspaceAuthority,
} from "./providers/types.ts";
import type { ThreadStore } from "./store/thread-store.ts";
import type {
  InteractionDecision,
  ProviderSession,
  QueuedInput,
  StreamDeltaPayload,
  ThreadEvent,
  ThreadInteraction,
  ThreadMessage,
  ThreadRecord,
  ThreadSnapshot,
  ThreadSummary,
  ToolExecution,
  WorkspaceConnection,
} from "./types.ts";
import type { WorkspaceConnectionRegistry } from "./workspace-connection.ts";

export const DEFAULT_STREAM_FLUSH_MS = 180;

export const DEFAULT_WORKSPACE_AUTHORITY: WorkspaceAuthority = {
  read: "allow",
  internal_write: "allow",
  external_effect: "confirm",
  destructive: "confirm",
  admin: "confirm",
};

export class SidecarRpcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "SidecarRpcError";
    this.code = code;
  }
}

const SAFE_PATH_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

export function assertSafePathSegment(
  segment: string,
  label = "threadId",
): string {
  if (
    typeof segment !== "string" ||
    segment.length === 0 ||
    segment === "." ||
    segment === ".." ||
    segment.includes("\0") ||
    segment.includes("/") ||
    segment.includes("\\") ||
    !SAFE_PATH_SEGMENT_RE.test(segment)
  ) {
    throw new SidecarRpcError(
      "INVALID_PATH_SEGMENT",
      `Invalid ${label}: "${String(segment)}"`,
    );
  }
  return segment;
}

function clampRestrictedTier(decision: TierDecision | undefined): TierDecision {
  return decision === "deny" ? "deny" : "confirm";
}

function normalizeDecision(
  decision: unknown,
  fallback: TierDecision,
): TierDecision {
  if (decision === "allow" || decision === "confirm" || decision === "deny") {
    return decision;
  }
  return fallback;
}

/**
 * Clamps untrusted caller (WebView) ExecutionPolicy inputs:
 * only `internal_write` may be configured by caller; `external_effect`,
 * `destructive`, and `admin` cannot be set to `"allow"`.
 */
export function clampExecutionPolicy(
  policy: ExecutionPolicy | undefined,
  capabilityProfileOverride?: CapabilityProfile,
): ExecutionPolicy {
  const capabilityProfile =
    capabilityProfileOverride ?? policy?.capabilityProfile ?? "business";
  const auth = policy?.workspaceAuthority;
  return {
    capabilityProfile,
    workspaceAuthority: {
      read: "allow",
      internal_write: normalizeDecision(
        auth?.internal_write,
        DEFAULT_WORKSPACE_AUTHORITY.internal_write,
      ),
      external_effect: clampRestrictedTier(auth?.external_effect),
      destructive: clampRestrictedTier(auth?.destructive),
      admin: clampRestrictedTier(auth?.admin),
    },
  };
}

const shortHash = (value: string): string =>
  createHash("sha256").update(value, "utf8").digest("hex").slice(0, 16);

export function computePersonalReceiptKey(
  userId: string,
  tokenId: string,
  retryKey: string,
): string {
  return `mcp:user:${shortHash(userId)}:${shortHash(tokenId)}:${retryKey}`;
}

export function computeReceiptLookupHashes(
  userId: string,
  tokenId: string,
  retryKey: string,
): {
  readonly fullKey: string;
  readonly receiptId: string;
  readonly retryKeyHash: string;
} {
  const fullKey = computePersonalReceiptKey(userId, tokenId, retryKey);
  const digest = createHash("sha256").update(fullKey, "utf8").digest("hex");
  return {
    fullKey,
    receiptId: `r:${digest}`,
    retryKeyHash: digest.slice(0, 12),
  };
}

export function isValidProfileEnvironmentPair(
  capabilityProfile: CapabilityProfile,
  environmentKind: EnvironmentKind,
): boolean {
  switch (capabilityProfile) {
    case "business":
      return environmentKind === "workspace-only";
    case "folder-read":
    case "folder-write":
      return environmentKind === "granted-folder";
    case "code-execution":
      return (
        environmentKind === "granted-folder" ||
        environmentKind === "git-worktree"
      );
  }
}

export interface DispatchedToolReconcileResult {
  readonly status: "succeeded" | "failed" | "unknown_outcome";
  readonly receipt?: Record<string, unknown> | null;
  readonly errorMessage?: string | null;
}

export type DispatchedToolVerifier = (
  toolExecution: ToolExecution,
) => Promise<DispatchedToolReconcileResult>;

function normalizeDesktopConfirmationDecision(
  decision: InteractionDecision,
  input?: Record<string, unknown>,
): "approve" | "reject" {
  if (
    decision === "approve" ||
    decision === "confirm" ||
    decision === "allow_once" ||
    decision === "allow_session"
  ) {
    return "approve";
  }
  if (
    decision === "answer" &&
    (input?.["approved"] === true || input?.["decision"] === "approve")
  ) {
    return "approve";
  }
  return "reject";
}

function normalizeDriverInteractionDecision(
  decision: InteractionDecision,
): "approve" | "reject" | "answer" {
  if (
    decision === "approve" ||
    decision === "confirm" ||
    decision === "allow_once" ||
    decision === "allow_session"
  ) {
    return "approve";
  }
  if (decision === "reject" || decision === "cancel" || decision === "deny") {
    return "reject";
  }
  return "answer";
}

function buildConversationResumeSummary(
  messages: readonly ThreadMessage[],
): string | null {
  const finalized = messages.filter(
    (m) => m.finalized && (m.role === "user" || m.role === "assistant"),
  );
  if (finalized.length === 0) return null;
  const recent = finalized.slice(-8);
  const lines: string[] = [];
  let totalChars = 0;
  for (const msg of recent) {
    const raw = (msg.content.text ?? "").trim();
    if (!raw) continue;
    const snippet = raw.length > 400 ? `${raw.slice(0, 400)}…` : raw;
    const line = `${msg.role === "user" ? "User" : "Assistant"}: ${snippet}`;
    if (totalChars + line.length > 2_500) break;
    lines.push(line);
    totalChars += line.length;
  }
  return lines.length > 0 ? lines.join("\n") : null;
}

export interface ThreadHostHooks {
  readonly onStreamDelta?: (delta: StreamDeltaPayload) => void;
  readonly onThreadEvent?: (event: ThreadEvent) => void;
  readonly onThreadSubscriptionsRevoked?: (
    threadIds: readonly string[],
    workspaceConnectionId?: string,
  ) => void;
  readonly onActiveTurnsChanged?: (activeTurnsCount: number) => void;
  readonly onDiagnostic?: (message: string) => void;
  readonly onResolveDesktopConfirmation?: (params: {
    readonly threadId: string;
    readonly interactionId: string;
    readonly decision: InteractionDecision;
    readonly input?: Record<string, unknown>;
    readonly note?: string;
  }) => Promise<void> | void;
}

export interface ThreadHostOptions {
  readonly store: ThreadStore;
  readonly appDataDir: string;
  readonly drivers?: ReadonlyMap<string, ProviderDriver> | readonly ProviderDriver[];
  readonly defaultProviderId?: string;
  readonly streamFlushMs?: number;
  readonly grantedFolders?: readonly string[];
  readonly resolvedPath?: string;
  readonly providerOverrides?: Readonly<Record<string, string>>;
  readonly clampCallerPolicy?: boolean;
  readonly connectionRegistry?: WorkspaceConnectionRegistry | undefined;
  readonly gateway?: SemanticMcpGateway | undefined;
  readonly sessionPool?: SessionPool | undefined;
  readonly gatewayConfigProvider?: (params: {
    readonly threadId: string;
    readonly workspaceConnectionId: string;
    readonly executionPolicy: ExecutionPolicy;
  }) => Promise<{ gatewayUrl: string | null; gatewayToken: string | null }> | {
    gatewayUrl: string | null;
    gatewayToken: string | null;
  };
  readonly hooks?: ThreadHostHooks;
}

interface StreamBuffer {
  readonly threadId: string;
  readonly turnId: string;
  readonly messageId: string;
  accumulatedText: string;
  accumulatedReasoning: string;
  pendingDelta: string;
  pendingReasoning: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ActiveThreadSession {
  readonly session: ProviderSession;
  readonly handle: ProviderSessionHandle;
  readonly capabilityProfile: CapabilityProfile;
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly connectionGeneration: number;
  gatewaySessionId: string | null;
  fallbackHistorySummary: string | null;
}

interface ActiveTurnEntry {
  readonly threadId: string;
  sessionId: string | null;
  releaseSlot?: (() => void) | undefined;
  readonly abortController: AbortController;
}

export class ThreadHost {
  readonly #store: ThreadStore;
  readonly #appDataDir: string;
  readonly #drivers = new Map<string, ProviderDriver>();
  readonly #defaultProviderId: string;
  readonly #streamFlushMs: number;
  readonly #clampCallerPolicy: boolean;
  readonly #hooks: ThreadHostHooks;
  readonly #connectionRegistry?: WorkspaceConnectionRegistry | undefined;
  readonly #gateway?: SemanticMcpGateway | undefined;
  readonly #sessionPool?: SessionPool | undefined;
  readonly #gatewayConfigProvider?: ThreadHostOptions["gatewayConfigProvider"];

  readonly #threadQueues = new Map<string, Promise<unknown>>();
  readonly #sessionsByThread = new Map<string, ActiveThreadSession>();
  readonly #streamBuffers = new Map<string, StreamBuffer>();
  readonly #activeTurns = new Map<string, ActiveTurnEntry>();
  readonly #subscriptions = new Map<string, Set<string>>();
  readonly #threadConnections = new Map<string, string>();

  #unsubscribeRevocation: (() => void) | null = null;
  #grantedFolders: string[];
  #resolvedPath: string;
  #providerOverrides: Record<string, string>;
  #lastReportedActiveTurns = -1;
  #closed = false;

  constructor(options: ThreadHostOptions) {
    this.#store = options.store;
    this.#appDataDir = path.resolve(options.appDataDir);
    this.#streamFlushMs = options.streamFlushMs ?? DEFAULT_STREAM_FLUSH_MS;
    this.#clampCallerPolicy = options.clampCallerPolicy ?? false;
    this.#hooks = options.hooks ?? {};
    this.#connectionRegistry = options.connectionRegistry;
    this.#gateway = options.gateway;
    this.#sessionPool = options.sessionPool;
    this.#gatewayConfigProvider = options.gatewayConfigProvider;
    this.#grantedFolders = [...(options.grantedFolders ?? [])];
    this.#resolvedPath = options.resolvedPath ?? process.env["PATH"] ?? "";
    this.#providerOverrides = { ...(options.providerOverrides ?? {}) };

    if (options.drivers instanceof Map) {
      for (const [id, driver] of options.drivers.entries()) {
        this.#drivers.set(id, driver);
      }
    } else if (Array.isArray(options.drivers)) {
      for (const driver of options.drivers) {
        this.#drivers.set(driver.capabilities.id, driver);
      }
    }
    this.#defaultProviderId =
      options.defaultProviderId ??
      (this.#drivers.has("fake")
        ? "fake"
        : (this.#drivers.keys().next().value ?? "fake"));

    if (this.#connectionRegistry) {
      this.#unsubscribeRevocation = this.#connectionRegistry.onRevocation(
        (ev) => {
          void this.#handleConnectionRevocation(ev.workspaceConnectionId);
        },
      );
    }
  }

  get activeTurnsCount(): number {
    return this.#activeTurns.size;
  }

  registerDriver(driver: ProviderDriver): void {
    this.#drivers.set(driver.capabilities.id, driver);
  }

  listDrivers(): DriverCapabilities[] {
    return Array.from(this.#drivers.values()).map((d) => d.capabilities);
  }

  setGrantedFolders(folders: readonly string[]): void {
    this.#grantedFolders = folders
      .map((f) => f.trim())
      .filter((f) => f.length > 0);
    void this.#evictSessionsLosingFolderGrant();
  }

  async #evictSessionsLosingFolderGrant(): Promise<void> {
    const toEvict: Array<{ threadId: string; active: ActiveThreadSession }> = [];
    for (const [threadId, active] of this.#sessionsByThread.entries()) {
      if (active.session.environmentKind === "workspace-only") continue;
      let stillGranted = true;
      try {
        assertGrantedWorkingDir(active.session.cwd, this.#grantedFolders);
      } catch {
        stillGranted = false;
      }
      if (!stillGranted) {
        this.#sessionsByThread.delete(threadId);
        toEvict.push({ threadId, active });
      }
    }
    for (const { active } of toEvict) {
      await this.#closeActiveSession(active, "manual");
    }
  }

  setBinaryResolution(
    resolvedPath: string,
    providerOverrides: Readonly<Record<string, string>> = {},
  ): void {
    this.#resolvedPath = resolvedPath;
    this.#providerOverrides = { ...providerOverrides };
  }

  async upsertConnection(
    connection: WorkspaceConnection,
  ): Promise<WorkspaceConnection> {
    return this.#store.upsertConnection(connection);
  }

  async listConnections(): Promise<WorkspaceConnection[]> {
    return this.#store.listConnections();
  }

  #enqueueThread<T>(threadId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#threadQueues.get(threadId) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    const tail = next.catch(() => undefined);
    this.#threadQueues.set(threadId, tail);
    void tail.finally(() => {
      if (this.#threadQueues.get(threadId) === tail) {
        this.#threadQueues.delete(threadId);
      }
    });
    return next;
  }

  #emitThreadEvent(event: ThreadEvent): void {
    this.#hooks.onThreadEvent?.(event);
  }

  #notifyActiveTurns(): void {
    const count = this.#activeTurns.size;
    if (count !== this.#lastReportedActiveTurns) {
      this.#lastReportedActiveTurns = count;
      this.#hooks.onActiveTurnsChanged?.(count);
    }
  }

  #markTurnActive(
    turnId: string,
    threadId: string,
    sessionId: string | null,
    abortController: AbortController,
    releaseSlot?: () => void,
  ): void {
    this.#activeTurns.set(turnId, {
      threadId,
      sessionId,
      releaseSlot,
      abortController,
    });
    this.#notifyActiveTurns();
  }

  #markTurnInactive(turnId: string): void {
    const entry = this.#activeTurns.get(turnId);
    if (!entry) return;
    this.#activeTurns.delete(turnId);
    try {
      entry.releaseSlot?.();
    } catch {
      // Ignore slot release error
    }
    this.#notifyActiveTurns();
  }

  async #getConnectionForWorkspace(
    workspaceConnectionId: string,
  ): Promise<WorkspaceConnection | null> {
    const live = this.#connectionRegistry?.getConnection(workspaceConnectionId);
    if (live) return live;
    return this.#store.getConnection(workspaceConnectionId);
  }

  async #assertThreadPrincipalAccess(
    threadId: string,
    knownWorkspaceConnectionId?: string,
  ): Promise<void> {
    const binding = await this.#store.getThreadWorkspaceBinding(
      threadId,
      knownWorkspaceConnectionId,
    );
    if (!binding) return;
    this.#threadConnections.set(threadId, binding.workspaceConnectionId);

    const conn = await this.#getConnectionForWorkspace(
      binding.workspaceConnectionId,
    );
    if (!conn) return;

    if (
      !binding.memberId ||
      !conn.memberId ||
      binding.memberId !== conn.memberId ||
      !binding.installationId ||
      !conn.installationId ||
      binding.installationId !== conn.installationId
    ) {
      throw new SidecarRpcError(
        "PRINCIPAL_MISMATCH",
        `Thread '${threadId}' is bound to a different workspace principal and cannot be accessed`,
      );
    }
  }

  async #closeActiveSession(
    active: ActiveThreadSession,
    reason: "connection_revoked" | "manual" | "shutdown",
  ): Promise<void> {
    if (active.gatewaySessionId && this.#gateway) {
      this.#gateway.revokeSession(active.gatewaySessionId);
      active.gatewaySessionId = null;
    }
    if (this.#sessionPool && this.#sessionPool.getSession(active.session.id)) {
      await this.#sessionPool
        .evictSession(active.session.id, reason)
        .catch(() => {});
    } else {
      await active.handle.close().catch(() => {});
    }
    await this.#store
      .upsertProviderSession({
        ...active.session,
        status: "closed",
        updatedAt: new Date().toISOString(),
      })
      .catch(() => {});
  }

  async #handleConnectionRevocation(workspaceConnectionId: string): Promise<void> {
    const evictedThreadIds = new Set<string>();
    for (const [threadId, connId] of this.#threadConnections.entries()) {
      if (connId === workspaceConnectionId) {
        this.#subscriptions.delete(threadId);
        evictedThreadIds.add(threadId);
      }
    }
    try {
      const threads = await this.#store.listThreads({
        workspaceConnectionId,
        includeArchived: true,
      });
      for (const thread of threads) {
        this.#subscriptions.delete(thread.id);
        evictedThreadIds.add(thread.id);
      }
    } catch {
      // Store may already be closed during teardown
    }

    const toClose: Array<{ threadId: string; active: ActiveThreadSession }> = [];
    for (const [threadId, active] of this.#sessionsByThread.entries()) {
      if (active.workspaceConnectionId === workspaceConnectionId) {
        this.#sessionsByThread.delete(threadId);
        this.#subscriptions.delete(threadId);
        evictedThreadIds.add(threadId);
        toClose.push({ threadId, active });
      }
    }

    if (evictedThreadIds.size > 0) {
      this.#hooks.onThreadSubscriptionsRevoked?.(
        Array.from(evictedThreadIds),
        workspaceConnectionId,
      );
    }

    for (const { active } of toClose) {
      await this.#closeActiveSession(active, "connection_revoked");
    }

    if (this.#sessionPool) {
      await this.#sessionPool
        .evictByConnection(workspaceConnectionId)
        .catch(() => {});
    }
  }

  #resolveScratchCwd(threadId: string): string {
    const safeThreadId = assertSafePathSegment(threadId, "threadId");
    const scratchRoot = path.resolve(this.#appDataDir, "scratch");
    const scratchDir = path.resolve(scratchRoot, safeThreadId);
    if (!scratchDir.startsWith(`${scratchRoot}${path.sep}`)) {
      throw new SidecarRpcError(
        "INVALID_PATH_SEGMENT",
        `Invalid threadId scratch path: "${threadId}"`,
      );
    }
    fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
    return scratchDir;
  }

  #resolveSessionCwd(
    threadId: string,
    environmentKind: EnvironmentKind,
    environmentConfig: Record<string, unknown>,
  ): string {
    if (environmentKind === "workspace-only") {
      return this.#resolveScratchCwd(threadId);
    }
    const configuredCwd =
      typeof environmentConfig["cwd"] === "string"
        ? environmentConfig["cwd"].trim()
        : "";
    if (!configuredCwd) {
      throw new Error(
        `Environment '${environmentKind}' requires explicit granted cwd`,
      );
    }
    return assertGrantedWorkingDir(configuredCwd, this.#grantedFolders);
  }

  #getDriverOrThrow(providerId: string): ProviderDriver {
    const driver = this.#drivers.get(providerId);
    if (!driver) {
      throw new Error(`Unknown provider driver: ${providerId}`);
    }
    return driver;
  }

  async #reconcileSingleToolExecution(
    exec: ToolExecution,
    options?: { readonly verifyDispatchedTool?: DispatchedToolVerifier },
  ): Promise<
    "succeeded" | "failed" | "denied" | "pending_approval" | "unknown_outcome"
  > {
    if (
      exec.status === "succeeded" ||
      exec.status === "failed" ||
      exec.status === "denied" ||
      exec.status === "pending_approval"
    ) {
      return exec.status;
    }
    if (exec.status === "intent_logged") {
      await this.#store.updateToolExecution({
        id: exec.id,
        status: "denied",
        errorMessage: "Process restarted before confirmation",
      });
      return "denied";
    }
    if (exec.status === "confirmed") {
      await this.#store.updateToolExecution({
        id: exec.id,
        status: "unknown_outcome",
        errorMessage: "Process restarted between confirmation and dispatch",
      });
      return "unknown_outcome";
    }
    if (exec.status === "dispatched") {
      let finalStatus: "succeeded" | "failed" | "unknown_outcome" =
        "unknown_outcome";
      let receipt: Record<string, unknown> | null | undefined;
      let errorMessage: string | null | undefined =
        "Dispatched external mutation could not be verified after restart";

      const verifier: DispatchedToolVerifier | undefined =
        options?.verifyDispatchedTool ??
        (this.#connectionRegistry
          ? (t) =>
              this.#connectionRegistry!.reconcileToolReceipt(
                t.workspaceConnectionId,
                t.retryKey,
                { actionPrefix: t.canonicalAction },
              )
          : undefined);

      if (
        verifier &&
        !exec.canonicalAction.startsWith("ext.") &&
        !exec.canonicalAction.startsWith("ext:")
      ) {
        try {
          const verified = await verifier(exec);
          finalStatus = verified.status;
          receipt = verified.receipt;
          errorMessage = verified.errorMessage;
        } catch {
          finalStatus = "unknown_outcome";
        }
      }

      await this.#store.updateToolExecution({
        id: exec.id,
        status: finalStatus,
        ...(receipt !== undefined ? { receipt } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
      });
      return finalStatus;
    }
    return "unknown_outcome";
  }

  async reconcileOnBoot(options?: {
    readonly verifyDispatchedTool?: DispatchedToolVerifier;
  }): Promise<{
    readonly reconciledTurnIds: readonly string[];
    readonly expiredInteractionIds: readonly string[];
  }> {
    const stranded = await this.#store.listStrandedTurns();
    const reconciledTurnIds: string[] = [];
    const expiredInteractionIds: string[] = [];
    const reconciledExecIds = new Set<string>();

    for (const item of stranded) {
      const { turn, pendingInteractions, toolExecutions } = item;

      for (const interaction of pendingInteractions) {
        try {
          const res = await this.#store.resolveInteraction({
            id: interaction.id,
            threadId: turn.threadId,
            status: "expired",
            resolution: { reason: "boot_reconciliation" },
          });
          expiredInteractionIds.push(interaction.id);
          this.#emitThreadEvent(res.event);
        } catch {
          // Per-item isolation: continue reconciling remaining items
        }
      }

      let hasUnknownOutcome = false;

      for (const exec of toolExecutions) {
        reconciledExecIds.add(exec.id);
        try {
          const outcome = await this.#reconcileSingleToolExecution(exec, options);
          if (outcome === "unknown_outcome") {
            hasUnknownOutcome = true;
          }
        } catch {
          hasUnknownOutcome = true;
        }
      }

      const terminalStatus = hasUnknownOutcome
        ? "unknown_outcome"
        : "interrupted";
      const eventKind = hasUnknownOutcome
        ? "turn_unknown_outcome"
        : "turn_interrupted";
      const updated = await this.#store.updateTurnStatus({
        turnId: turn.id,
        threadId: turn.threadId,
        status: terminalStatus,
        errorMessage: hasUnknownOutcome
          ? "Turn ended with unverified external tool execution after restart"
          : "Turn interrupted by restart",
        eventKind,
        eventPayload: {
          turnId: turn.id,
          status: terminalStatus,
          reconciledOnBoot: true,
        },
      });
      if (updated.event) {
        this.#emitThreadEvent(updated.event);
      }
      reconciledTurnIds.push(turn.id);
    }

    // Reconcile any orphaned tool_executions still in intent_logged|confirmed|dispatched
    // even if their parent turn already transitioned to a terminal state.
    const remainingUnreconciled =
      await this.#store.listUnreconciledToolExecutions();
    for (const exec of remainingUnreconciled) {
      if (reconciledExecIds.has(exec.id)) continue;
      reconciledExecIds.add(exec.id);
      try {
        await this.#reconcileSingleToolExecution(exec, options);
      } catch {
        // Per-item isolation
      }
    }

    this.#activeTurns.clear();
    this.#notifyActiveTurns();

    return { reconciledTurnIds, expiredInteractionIds };
  }

  async listThreads(params?: {
    readonly workspaceConnectionId?: string;
    readonly includeArchived?: boolean;
  }): Promise<ThreadSummary[]> {
    const [threads, bindings] = await Promise.all([
      this.#store.listThreads(params),
      this.#store.listThreadWorkspaceBindings(),
    ]);
    const bindingByKey = new Map<string, (typeof bindings)[number]>();
    for (const b of bindings) {
      bindingByKey.set(`${b.threadId}:${b.workspaceConnectionId}`, b);
      this.#threadConnections.set(b.threadId, b.workspaceConnectionId);
    }

    const connCache = new Map<string, WorkspaceConnection | null>();
    const visible: ThreadSummary[] = [];
    for (const t of threads) {
      const binding = bindingByKey.get(`${t.id}:${t.workspaceConnectionId}`);
      if (!binding) {
        visible.push(t);
        continue;
      }
      let conn = connCache.get(t.workspaceConnectionId);
      if (conn === undefined) {
        conn = await this.#getConnectionForWorkspace(t.workspaceConnectionId);
        connCache.set(t.workspaceConnectionId, conn);
      }
      if (
        conn &&
        (!binding.memberId ||
          !conn.memberId ||
          binding.memberId !== conn.memberId ||
          !binding.installationId ||
          !conn.installationId ||
          binding.installationId !== conn.installationId)
      ) {
        continue;
      }
      visible.push(t);
    }
    return visible;
  }

  async getThreadSnapshot(threadId: string): Promise<ThreadSnapshot> {
    return this.#enqueueThread(threadId, async () => {
      const snapshot = await this.#store.getThreadSnapshot(threadId);
      await this.#assertThreadPrincipalAccess(
        threadId,
        snapshot.thread.workspaceConnectionId,
      );
      return snapshot;
    });
  }

  async createThread(params: {
    readonly id?: string;
    readonly title?: string;
    readonly workspaceConnectionId: string;
    readonly providerId?: string;
    readonly model?: string | null;
    readonly capabilityProfile?: CapabilityProfile;
    readonly executionPolicy?: ExecutionPolicy;
    readonly environmentKind?: EnvironmentKind;
    readonly environmentConfig?: Record<string, unknown>;
    readonly originKind?: string;
    readonly originRef?: string | null;
  }): Promise<{ thread: ThreadSummary; snapshot: ThreadSnapshot }> {
    const id = assertSafePathSegment(
      params.id ?? `th-${randomUUID()}`,
      "threadId",
    );
    const capabilityProfile: CapabilityProfile =
      params.executionPolicy?.capabilityProfile ??
      params.capabilityProfile ??
      "business";
    const environmentKind: EnvironmentKind =
      params.environmentKind ?? "workspace-only";

    if (!isValidProfileEnvironmentPair(capabilityProfile, environmentKind)) {
      throw new Error(
        `Invalid capabilityProfile '${capabilityProfile}' for environmentKind '${environmentKind}'`,
      );
    }

    const providerId = params.providerId ?? this.#defaultProviderId;
    const driver = this.#getDriverOrThrow(providerId);
    if (!driver.capabilities.supportedProfiles.includes(capabilityProfile)) {
      throw new SidecarRpcError(
        "UNSUPPORTED_PROFILE",
        `Provider '${providerId}' does not support capability profile '${capabilityProfile}'`,
      );
    }

    const executionPolicy: ExecutionPolicy = this.#clampCallerPolicy
      ? clampExecutionPolicy(params.executionPolicy, capabilityProfile)
      : (params.executionPolicy ?? {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile,
        });

    const envConfig: Record<string, unknown> = {
      ...(params.environmentConfig ?? {}),
      providerId,
      ...(params.model !== undefined ? { model: params.model } : {}),
    };

    if (environmentKind !== "workspace-only") {
      this.#resolveSessionCwd(id, environmentKind, envConfig);
    }

    const connection = await this.#getConnectionForWorkspace(
      params.workspaceConnectionId,
    );
    this.#threadConnections.set(id, params.workspaceConnectionId);

    return this.#enqueueThread(id, async () => {
      const created = await this.#store.createThread({
        id,
        title: params.title?.trim() || "New thread",
        workspaceConnectionId: params.workspaceConnectionId,
        executionPolicy,
        environmentKind,
        environmentConfig: envConfig,
        originKind: params.originKind ?? "user",
        originRef: params.originRef ?? null,
        connection,
      });
      this.#emitThreadEvent(created.event);
      const snapshot = await this.#store.getThreadSnapshot(id);
      return { thread: snapshot.thread, snapshot };
    });
  }

  async archiveThread(
    threadId: string,
    archived = true,
  ): Promise<{ thread: ThreadSummary }> {
    return this.#enqueueThread(threadId, async () => {
      await this.#assertThreadPrincipalAccess(threadId);
      const res = await this.#store.archiveThread(threadId, archived);
      this.#emitThreadEvent(res.event);
      return { thread: res.thread };
    });
  }

  async setDraft(params: {
    readonly threadId: string;
    readonly draftText: string;
  }) {
    return this.#enqueueThread(params.threadId, async () => {
      await this.#assertThreadPrincipalAccess(params.threadId);
      const viewState = await this.#store.updateViewState({
        threadId: params.threadId,
        draftText: params.draftText,
      });
      return { viewState };
    });
  }

  async markRead(params: {
    readonly threadId: string;
    readonly lastReadSeq: number;
  }) {
    return this.#enqueueThread(params.threadId, async () => {
      await this.#assertThreadPrincipalAccess(params.threadId);
      const viewState = await this.#store.updateViewState({
        threadId: params.threadId,
        lastReadSeq: params.lastReadSeq,
      });
      return { viewState };
    });
  }

  async subscribe(params: {
    readonly threadId: string;
    readonly afterSeq?: number;
    readonly subscriptionId?: string;
  }): Promise<{
    readonly subscriptionId: string;
    readonly snapshot: ThreadSnapshot;
    readonly events: readonly ThreadEvent[];
    readonly gapDetected: boolean;
  }> {
    return this.#enqueueThread(params.threadId, async () => {
      const snapshot = await this.#store.getThreadSnapshot(params.threadId);
      await this.#assertThreadPrincipalAccess(
        params.threadId,
        snapshot.thread.workspaceConnectionId,
      );

      const subscriptionId = params.subscriptionId ?? `sub-${randomUUID()}`;
      let subs = this.#subscriptions.get(params.threadId);
      if (!subs) {
        subs = new Set();
        this.#subscriptions.set(params.threadId, subs);
      }
      subs.add(subscriptionId);

      const afterSeq = params.afterSeq ?? 0;
      const res = await this.#store.listThreadEventsAfter(
        params.threadId,
        afterSeq,
      );
      const gapDetected =
        afterSeq > snapshot.lastSeq ||
        (res.minSeq > 0 && afterSeq > 0 && afterSeq < res.minSeq - 1);

      return {
        subscriptionId,
        snapshot,
        events: res.events,
        gapDetected,
      };
    });
  }

  async unsubscribe(params: {
    readonly threadId: string;
    readonly subscriptionId?: string;
  }): Promise<{ ok: true }> {
    const subs = this.#subscriptions.get(params.threadId);
    if (subs) {
      if (params.subscriptionId) {
        subs.delete(params.subscriptionId);
        if (subs.size === 0) {
          this.#subscriptions.delete(params.threadId);
        }
      } else {
        this.#subscriptions.delete(params.threadId);
      }
    }
    return { ok: true };
  }

  async sendTurn(params: {
    readonly threadId: string;
    readonly text: string;
    readonly attachments?: readonly ThreadAttachment[];
    readonly providerId?: string;
    readonly model?: string | null;
    readonly effort?: string | null;
    readonly executionPolicy?: ExecutionPolicy;
    readonly principalKind?: string;
    readonly triggerKind?: string;
  }): Promise<{
    readonly threadId: string;
    readonly turnId: string | null;
    readonly acceptedSeq: number;
    readonly queued: boolean;
    readonly queuedInputId?: string;
  }> {
    if (this.#closed) {
      throw new Error("ThreadHost is closed");
    }
    return this.#enqueueThread(params.threadId, () =>
      this.#sendTurnSerialized(params),
    );
  }

  async #sendTurnSerialized(params: {
    readonly threadId: string;
    readonly text: string;
    readonly attachments?: readonly ThreadAttachment[];
    readonly providerId?: string;
    readonly model?: string | null;
    readonly effort?: string | null;
    readonly executionPolicy?: ExecutionPolicy;
    readonly principalKind?: string;
    readonly triggerKind?: string;
    readonly queuedInputId?: string;
  }): Promise<{
    readonly threadId: string;
    readonly turnId: string | null;
    readonly acceptedSeq: number;
    readonly queued: boolean;
    readonly queuedInputId?: string;
  }> {
    const snapshot = await this.#store.getThreadSnapshot(params.threadId);
    const thread = snapshot.thread;
    await this.#assertThreadPrincipalAccess(
      thread.id,
      thread.workspaceConnectionId,
    );

    const activeTurn = snapshot.turns.find(
      (t) =>
        t.status === "accepted" ||
        t.status === "running" ||
        t.status === "waiting_interaction",
    );

    if (activeTurn && !params.queuedInputId) {
      const queued = await this.#store.enqueueInput({
        id: `qi-${randomUUID()}`,
        threadId: params.threadId,
        text: params.text,
        attachments: params.attachments ?? [],
        modelOverride: params.model ?? null,
      });
      this.#emitThreadEvent(queued.event);
      return {
        threadId: params.threadId,
        turnId: null,
        acceptedSeq: queued.event.seq,
        queued: true,
        queuedInputId: queued.queuedInput.id,
      };
    }

    const rawPolicy = params.executionPolicy ?? thread.executionPolicy;
    const effectivePolicy: ExecutionPolicy = this.#clampCallerPolicy
      ? clampExecutionPolicy(rawPolicy, rawPolicy.capabilityProfile)
      : rawPolicy;

    if (
      !isValidProfileEnvironmentPair(
        effectivePolicy.capabilityProfile,
        thread.environmentKind,
      )
    ) {
      throw new Error(
        `Invalid capabilityProfile '${effectivePolicy.capabilityProfile}' for environmentKind '${thread.environmentKind}'`,
      );
    }

    const providerId =
      params.providerId ?? thread.providerId ?? this.#defaultProviderId;
    const driver = this.#getDriverOrThrow(providerId);
    if (
      !driver.capabilities.supportedProfiles.includes(
        effectivePolicy.capabilityProfile,
      )
    ) {
      throw new SidecarRpcError(
        "UNSUPPORTED_PROFILE",
        `Provider '${providerId}' does not support capability profile '${effectivePolicy.capabilityProfile}'`,
      );
    }

    // Validate cwd synchronously before accepting turn
    this.#resolveSessionCwd(
      thread.id,
      thread.environmentKind,
      thread.environmentConfig,
    );

    let connectionMemberId = "";
    let connectionGeneration = 1;
    if (this.#connectionRegistry) {
      const conn = this.#connectionRegistry.getConnection(
        thread.workspaceConnectionId,
      );
      if (!conn) {
        throw new SidecarRpcError(
          "UNAUTHENTICATED",
          `Workspace connection '${thread.workspaceConnectionId}' is not registered`,
        );
      }
      if (conn.status !== "connected") {
        throw new SidecarRpcError(
          "UNAUTHENTICATED",
          `Workspace connection '${thread.workspaceConnectionId}' is ${conn.status}`,
        );
      }
      const existingBinding = await this.#store.getThreadWorkspaceBinding(
        thread.id,
        thread.workspaceConnectionId,
      );
      if (!existingBinding) {
        await this.#store.upsertThreadWorkspaceBinding({
          threadId: thread.id,
          workspaceConnectionId: conn.id,
          alias: conn.name,
          installationId: conn.installationId,
          memberId: conn.memberId,
          connectionGeneration: conn.generation,
        });
      }
      connectionMemberId = conn.memberId;
      connectionGeneration = conn.generation;
    }

    const turnId = `turn-${randomUUID()}`;
    const principalKind = params.principalKind ?? "human";
    const triggerKind = params.triggerKind ?? "user_message";
    const userMessageId = `msg-${randomUUID()}`;
    const abortController = new AbortController();

    const accepted = await this.#store.acceptTurn({
      threadId: params.threadId,
      turnId,
      userMessageId,
      text: params.text,
      attachments: params.attachments ?? [],
      providerSessionId: null,
      principalKind,
      triggerKind,
      ...(params.queuedInputId ? { queuedInputId: params.queuedInputId } : {}),
    });

    this.#markTurnActive(turnId, params.threadId, null, abortController);
    this.#emitThreadEvent(accepted.event);

    void this.#launchTurnAsync({
      thread,
      snapshot,
      driver,
      providerId,
      model: params.model !== undefined ? params.model : thread.model,
      effort: params.effort ?? null,
      prompt: params.text,
      attachments: params.attachments,
      capabilityProfile: effectivePolicy.capabilityProfile,
      executionPolicy: effectivePolicy,
      turnId,
      principalKind,
      triggerKind,
      memberId: connectionMemberId,
      connectionGeneration,
      abortController,
    });

    return {
      threadId: params.threadId,
      turnId,
      acceptedSeq: accepted.event.seq,
      queued: false,
    };
  }

  async #launchTurnAsync(params: {
    readonly thread: ThreadSummary;
    readonly snapshot: ThreadSnapshot;
    readonly driver: ProviderDriver;
    readonly providerId: string;
    readonly model: string | null;
    readonly effort: string | null;
    readonly prompt: string;
    readonly attachments?: readonly ThreadAttachment[] | undefined;
    readonly capabilityProfile: CapabilityProfile;
    readonly executionPolicy: ExecutionPolicy;
    readonly turnId: string;
    readonly principalKind: string;
    readonly triggerKind: string;
    readonly memberId: string;
    readonly connectionGeneration: number;
    readonly abortController: AbortController;
  }): Promise<void> {
    const { turnId, thread, abortController } = params;
    try {
      if (abortController.signal.aborted || this.#closed) {
        return;
      }

      const activeSession = await this.#enqueueThread(thread.id, async () => {
        if (abortController.signal.aborted || this.#closed) {
          return null;
        }
        return this.#ensureDriverSession({
          thread,
          snapshot: params.snapshot,
          driver: params.driver,
          providerId: params.providerId,
          model: params.model,
          effort: params.effort,
          capabilityProfile: params.capabilityProfile,
          executionPolicy: params.executionPolicy,
          turnId,
          principalKind: params.principalKind,
          triggerKind: params.triggerKind,
          memberId: params.memberId,
          connectionGeneration: params.connectionGeneration,
        });
      });

      if (!activeSession || abortController.signal.aborted || this.#closed) {
        return;
      }

      let releaseSlot: (() => void) | undefined;
      if (
        this.#sessionPool &&
        this.#sessionPool.getSession(activeSession.session.id)
      ) {
        releaseSlot = await this.#sessionPool.acquireTurnSlot(
          activeSession.session.id,
          abortController.signal,
        );
      }

      if (abortController.signal.aborted || this.#closed) {
        releaseSlot?.();
        return;
      }

      const activeEntry = this.#activeTurns.get(turnId);
      if (!activeEntry) {
        releaseSlot?.();
        return;
      }
      activeEntry.sessionId = activeSession.session.id;
      activeEntry.releaseSlot = releaseSlot;

      await this.#store.updateTurnStatus({
        turnId,
        threadId: thread.id,
        status: "accepted",
        providerSessionId: activeSession.session.id,
      });

      const summaryToUse = activeSession.fallbackHistorySummary;
      if (summaryToUse) {
        activeSession.fallbackHistorySummary = null;
        const liveSession = this.#sessionsByThread.get(thread.id);
        if (liveSession) {
          liveSession.fallbackHistorySummary = null;
        }
      }
      const effectivePrompt = summaryToUse
        ? `[Resumed conversation context]\n${summaryToUse}\n\n[Current message]\n${params.prompt}`
        : params.prompt;

      await activeSession.handle.sendTurn({
        turnId,
        prompt: effectivePrompt,
        ...(params.attachments !== undefined
          ? { attachments: params.attachments }
          : {}),
        model: params.model,
        effort: params.effort,
        executionPolicy: params.executionPolicy,
        gatewayUrl: activeSession.gatewayUrl,
        gatewayToken: activeSession.gatewayToken,
      });
    } catch (err) {
      const activeSess = this.#sessionsByThread.get(thread.id);
      if (activeSess?.gatewaySessionId && this.#gateway) {
        this.#gateway.fenceTurn(activeSess.gatewaySessionId, turnId);
      }
      if (abortController.signal.aborted || this.#closed) {
        this.#markTurnInactive(turnId);
        return;
      }
      await this.#enqueueThread(thread.id, async () => {
        const snap = await this.#store.getThreadSnapshot(thread.id);
        const turn = snap.turns.find((t) => t.id === turnId);
        this.#markTurnInactive(turnId);
        if (
          !turn ||
          (turn.status !== "accepted" &&
            turn.status !== "running" &&
            turn.status !== "waiting_interaction")
        ) {
          return;
        }
        const message = err instanceof Error ? err.message : String(err);
        const errorCode =
          err &&
          typeof err === "object" &&
          typeof (err as { code?: unknown }).code === "string"
            ? ((err as { code: string }).code as string)
            : "PROTOCOL_ERROR";
        const failed = await this.#store.updateTurnStatus({
          turnId,
          threadId: thread.id,
          status: "failed",
          errorCode,
          errorMessage: message,
          eventKind: "turn_failed",
          eventPayload: { turnId, errorCode, errorMessage: message },
        });
        if (failed.event) {
          this.#emitThreadEvent(failed.event);
        }
      }).catch(() => {});
    }
  }

  async #ensureDriverSession(params: {
    readonly thread: ThreadSummary;
    readonly snapshot: ThreadSnapshot;
    readonly driver: ProviderDriver;
    readonly providerId: string;
    readonly model: string | null;
    readonly effort: string | null;
    readonly capabilityProfile: CapabilityProfile;
    readonly executionPolicy: ExecutionPolicy;
    readonly turnId: string;
    readonly principalKind: string;
    readonly triggerKind: string;
    readonly memberId: string;
    readonly connectionGeneration: number;
  }): Promise<
    ActiveThreadSession & {
      readonly gatewayUrl: string | null;
      readonly gatewayToken: string | null;
      readonly fallbackHistorySummary: string | null;
    }
  > {
    const desiredCwd = this.#resolveSessionCwd(
      params.thread.id,
      params.thread.environmentKind,
      params.thread.environmentConfig,
    );

    const existing = this.#sessionsByThread.get(params.thread.id);
    const inPool =
      !this.#sessionPool ||
      !existing ||
      Boolean(this.#sessionPool.getSession(existing.session.id));
    if (
      existing &&
      inPool &&
      existing.session.providerId === params.providerId &&
      existing.capabilityProfile === params.capabilityProfile &&
      existing.session.capabilityProfile === params.capabilityProfile &&
      existing.session.environmentKind === params.thread.environmentKind &&
      existing.session.cwd === desiredCwd &&
      existing.workspaceConnectionId === params.thread.workspaceConnectionId &&
      existing.memberId === params.memberId &&
      existing.connectionGeneration === params.connectionGeneration &&
      existing.session.status !== "closed" &&
      existing.session.status !== "broken"
    ) {
      let reusedOk = Boolean(
        !this.#gateway || !this.#connectionRegistry || existing.gatewaySessionId,
      );
      if (reusedOk && this.#gateway && existing.gatewaySessionId) {
        try {
          this.#gateway.updateSessionTurn(existing.gatewaySessionId, {
            turnId: params.turnId,
            executionPolicy: params.executionPolicy,
            principalKind: params.principalKind,
            triggerKind: params.triggerKind,
          });
        } catch {
          reusedOk = false;
        }
      }
      if (reusedOk) {
        return {
          ...existing,
          gatewayUrl:
            this.#gateway?.baseUrl && existing.gatewaySessionId
              ? `${this.#gateway.baseUrl}/mcp/${existing.gatewaySessionId}`
              : null,
          gatewayToken: null,
          fallbackHistorySummary: existing.fallbackHistorySummary,
        };
      }
    }

    let resumeRemoteSessionId: string | null = null;
    let failedPriorSession: ProviderSession | null = null;
    if (existing) {
      // Never reuse remoteSessionId across capabilityProfile, environmentKind, or cwd changes
      if (
        params.driver.capabilities.durableResume &&
        existing.session.providerId === params.providerId &&
        existing.capabilityProfile === params.capabilityProfile &&
        existing.session.capabilityProfile === params.capabilityProfile &&
        existing.session.environmentKind === params.thread.environmentKind &&
        existing.session.cwd === desiredCwd
      ) {
        resumeRemoteSessionId = existing.session.remoteSessionId;
        failedPriorSession = existing.session;
      }
      this.#sessionsByThread.delete(params.thread.id);
      await this.#closeActiveSession(existing, "manual");
    } else if (params.driver.capabilities.durableResume) {
      const prior = [...params.snapshot.providerSessions]
        .reverse()
        .find(
          (ps) =>
            ps.providerId === params.providerId &&
            ps.capabilityProfile !== null &&
            ps.capabilityProfile === params.capabilityProfile &&
            ps.environmentKind === params.thread.environmentKind &&
            ps.cwd === desiredCwd &&
            ps.remoteSessionId !== null &&
            ps.status !== "broken",
        );
      if (prior) {
        resumeRemoteSessionId = prior.remoteSessionId;
        failedPriorSession = prior;
      }
    }

    const startNewSession = async (
      remoteIdToTry: string | null,
      historySummary: string | null = null,
    ): Promise<{
      readonly sessionRecord: ProviderSession;
      readonly handle: ProviderSessionHandle;
      readonly gatewayUrl: string | null;
      readonly gatewayToken: string | null;
      readonly gatewaySessionId: string | null;
    }> => {
      const sessionId = `ps-${randomUUID()}`;
      let gatewayUrl: string | null = null;
      let gatewayToken: string | null = null;
      let gatewaySessionId: string | null = null;

      if (this.#gateway && this.#connectionRegistry) {
        const issued = this.#gateway.issueSession({
          sessionId,
          threadId: params.thread.id,
          turnId: params.turnId,
          workspaceConnectionId: params.thread.workspaceConnectionId,
          memberId: params.memberId,
          generation: params.connectionGeneration,
          executionPolicy: params.executionPolicy,
          principalKind: params.principalKind,
          triggerKind: params.triggerKind,
        });
        gatewayUrl = issued.url;
        gatewayToken = issued.token;
        gatewaySessionId = issued.sessionId;
      } else if (this.#gatewayConfigProvider) {
        const gwInfo = await this.#gatewayConfigProvider({
          threadId: params.thread.id,
          workspaceConnectionId: params.thread.workspaceConnectionId,
          executionPolicy: params.executionPolicy,
        });
        gatewayUrl = gwInfo.gatewayUrl;
        gatewayToken = gwInfo.gatewayToken;
      }

      const now = new Date().toISOString();
      const sessionRecord: ProviderSession = {
        id: sessionId,
        threadId: params.thread.id,
        providerId: params.providerId,
        providerVersion: null,
        remoteSessionId: remoteIdToTry,
        model: params.model,
        effort: params.effort,
        configGeneration: 1,
        capabilityProfile: params.capabilityProfile,
        environmentKind: params.thread.environmentKind,
        cwd: desiredCwd,
        status: "active",
        createdAt: now,
        updatedAt: now,
      };
      await this.#store.upsertProviderSession(sessionRecord);

      try {
        const handle = await params.driver.startOrResumeSession(
          {
            sessionId,
            threadId: params.thread.id,
            remoteSessionId: remoteIdToTry,
            ...(historySummary ? { fallbackHistorySummary: historySummary } : {}),
            capabilityProfile: params.capabilityProfile,
            environmentKind: params.thread.environmentKind,
            cwd: desiredCwd,
            model: params.model,
            effort: params.effort,
            gatewayUrl,
            gatewayToken,
            appDataDir: this.#appDataDir,
            resolvedPath: this.#resolvedPath,
            ...(this.#providerOverrides[params.providerId] !== undefined
              ? { overridePath: this.#providerOverrides[params.providerId]! }
              : {}),
          },
          (event) => {
            void this.#enqueueThread(params.thread.id, () =>
              this.#handleDriverEvent(params.thread.id, sessionId, event),
            );
          },
        );
        return {
          sessionRecord,
          handle,
          gatewayUrl,
          gatewayToken,
          gatewaySessionId,
        };
      } catch (err) {
        if (gatewaySessionId && this.#gateway) {
          this.#gateway.revokeSession(gatewaySessionId);
        }
        await this.#store
          .upsertProviderSession({
            ...sessionRecord,
            status: "closed",
            remoteSessionId: null,
            updatedAt: new Date().toISOString(),
          })
          .catch(() => {});
        throw err;
      }
    };

    let started: Awaited<ReturnType<typeof startNewSession>>;
    let fallbackHistorySummary: string | null = null;

    try {
      started = await startNewSession(resumeRemoteSessionId);
    } catch (resumeErr) {
      if (!resumeRemoteSessionId) {
        throw resumeErr;
      }
      // Durable resume fallback: retire dead remoteSessionId and start fresh with history summary
      if (failedPriorSession) {
        await this.#store
          .upsertProviderSession({
            ...failedPriorSession,
            status: "closed",
            remoteSessionId: null,
            updatedAt: new Date().toISOString(),
          })
          .catch(() => {});
      }
      this.#hooks.onDiagnostic?.(
        `Durable resume failed for thread ${params.thread.id} (${resumeRemoteSessionId}), falling back to fresh session: ${resumeErr instanceof Error ? resumeErr.message : String(resumeErr)}`,
      );
      fallbackHistorySummary = buildConversationResumeSummary(
        params.snapshot.messages,
      );
      started = await startNewSession(null, fallbackHistorySummary);
    }

    const sessionId = started.sessionRecord.id;
    if (this.#sessionPool && !this.#sessionPool.getSession(sessionId)) {
      await this.#sessionPool.registerSession({
        sessionId,
        threadId: params.thread.id,
        providerId: params.providerId,
        workspaceConnectionId: params.thread.workspaceConnectionId,
        handle: started.handle,
        gatewayToken: started.gatewayToken,
      });
    }

    const updatedRecord: ProviderSession = {
      ...started.sessionRecord,
      providerVersion: started.handle.providerVersion,
      remoteSessionId: started.handle.remoteSessionId,
      updatedAt: new Date().toISOString(),
    };
    await this.#store.upsertProviderSession(updatedRecord);

    const active: ActiveThreadSession = {
      session: updatedRecord,
      handle: started.handle,
      capabilityProfile: params.capabilityProfile,
      workspaceConnectionId: params.thread.workspaceConnectionId,
      memberId: params.memberId,
      connectionGeneration: params.connectionGeneration,
      gatewaySessionId: started.gatewaySessionId,
      fallbackHistorySummary,
    };
    this.#sessionsByThread.set(params.thread.id, active);
    return {
      ...active,
      gatewayUrl: started.gatewayUrl,
      gatewayToken: started.gatewayToken,
      fallbackHistorySummary,
    };
  }

  #getOrCreateStreamBuffer(threadId: string, turnId: string): StreamBuffer {
    const existing = this.#streamBuffers.get(threadId);
    if (existing && existing.turnId === turnId) {
      return existing;
    }
    if (existing?.timer) {
      clearTimeout(existing.timer);
    }
    const created: StreamBuffer = {
      threadId,
      turnId,
      messageId: `msg-${randomUUID()}`,
      accumulatedText: "",
      accumulatedReasoning: "",
      pendingDelta: "",
      pendingReasoning: false,
      timer: null,
    };
    this.#streamBuffers.set(threadId, created);
    return created;
  }

  async #flushStreamBuffer(
    threadId: string,
    finalize: boolean,
  ): Promise<void> {
    const buf = this.#streamBuffers.get(threadId);
    if (!buf) return;
    if (buf.timer) {
      clearTimeout(buf.timer);
      buf.timer = null;
    }

    const hasContent =
      buf.accumulatedText.length > 0 || buf.accumulatedReasoning.length > 0;
    if (hasContent || finalize) {
      if (hasContent) {
        await this.#store.upsertMessage({
          id: buf.messageId,
          threadId: buf.threadId,
          turnId: buf.turnId,
          role: "assistant",
          content: {
            text: buf.accumulatedText,
            ...(buf.accumulatedReasoning
              ? { reasoning: buf.accumulatedReasoning }
              : {}),
          },
          finalized: finalize,
        });
      }
      if (buf.pendingDelta.length > 0) {
        this.#hooks.onStreamDelta?.({
          threadId: buf.threadId,
          turnId: buf.turnId,
          messageId: buf.messageId,
          delta: buf.pendingDelta,
          fullText: buf.accumulatedText,
          ...(buf.pendingReasoning ? { reasoning: true } : {}),
        });
        buf.pendingDelta = "";
      }
    }

    if (finalize) {
      this.#streamBuffers.delete(threadId);
    }
  }

  async #handleDriverEvent(
    threadId: string,
    sessionId: string,
    event: DriverSessionEvent,
  ): Promise<void> {
    if (this.#closed) return;

    switch (event.type) {
      case "session_updated": {
        const active = this.#sessionsByThread.get(threadId);
        if (active && active.session.id === sessionId) {
          const updated: ProviderSession = {
            ...active.session,
            remoteSessionId:
              event.remoteSessionId ?? active.session.remoteSessionId,
            providerVersion:
              event.providerVersion ?? active.session.providerVersion,
            updatedAt: new Date().toISOString(),
          };
          this.#sessionsByThread.set(threadId, { ...active, session: updated });
          await this.#store.upsertProviderSession(updated);
        }
        return;
      }

      case "turn_started": {
        const snapshot = await this.#store.getThreadSnapshot(threadId);
        const turn = snapshot.turns.find((t) => t.id === event.turnId);
        if (!turn || turn.status !== "accepted") return;
        const res = await this.#store.updateTurnStatus({
          turnId: event.turnId,
          threadId,
          status: "running",
          providerSessionId: sessionId,
          eventKind: "turn_started",
          eventPayload: { turnId: event.turnId },
        });
        if (res.event) this.#emitThreadEvent(res.event);
        return;
      }

      case "assistant_delta": {
        const buf = this.#getOrCreateStreamBuffer(threadId, event.turnId);
        if (event.reasoning) {
          buf.accumulatedReasoning += event.delta;
          buf.pendingReasoning = true;
        } else {
          buf.accumulatedText += event.delta;
          buf.pendingReasoning = false;
        }
        buf.pendingDelta += event.delta;
        if (!buf.timer) {
          buf.timer = setTimeout(() => {
            void this.#enqueueThread(threadId, () =>
              this.#flushStreamBuffer(threadId, false),
            );
          }, this.#streamFlushMs);
          buf.timer.unref?.();
        }
        return;
      }

      case "tool_call": {
        await this.#flushStreamBuffer(threadId, false);
        let outputFields: Record<string, unknown> = {};
        if (event.output !== undefined) {
          const spill = await this.#store.spillBlob(event.output);
          if (spill.spilled) {
            outputFields = {
              output: spill.preview,
              outputBlobPath: spill.blobPath,
              outputByteLen: spill.byteLen,
              outputTruncated: true,
            };
          } else {
            outputFields = { output: event.output };
          }
        }
        const ev = await this.#store.appendThreadEvent({
          threadId,
          turnId: event.turnId,
          providerSessionId: sessionId,
          kind: "tool_call",
          payload: {
            toolCallId: event.toolCallId,
            toolName: event.toolName,
            canonicalAction: event.canonicalAction ?? null,
            riskTier: event.riskTier ?? null,
            inputSummary: event.inputSummary,
            status: event.status,
            ...outputFields,
            ...(event.error !== undefined ? { error: event.error } : {}),
          },
        });
        this.#emitThreadEvent(ev);
        return;
      }

      case "interaction_requested": {
        await this.#flushStreamBuffer(threadId, false);
        const created = await this.#store.createInteraction({
          id: event.interactionId,
          threadId,
          turnId: event.turnId,
          kind: event.kind,
          title: event.title,
          payload: event.payload,
          transitionTurnToWaiting: true,
        });
        this.#emitThreadEvent(created.event);
        return;
      }

      case "turn_completed": {
        const snapshot = await this.#store.getThreadSnapshot(threadId);
        const turn = snapshot.turns.find((t) => t.id === event.turnId);
        if (
          !turn ||
          (turn.status !== "accepted" &&
            turn.status !== "running" &&
            turn.status !== "waiting_interaction")
        ) {
          return;
        }
        const activeSess = this.#sessionsByThread.get(threadId);
        if (activeSess?.gatewaySessionId && this.#gateway) {
          this.#gateway.fenceTurn(activeSess.gatewaySessionId, event.turnId);
        }
        if (event.finalText && !this.#streamBuffers.has(threadId)) {
          const buf = this.#getOrCreateStreamBuffer(threadId, event.turnId);
          buf.accumulatedText = event.finalText;
          buf.pendingDelta = event.finalText;
        }
        await this.#flushStreamBuffer(threadId, true);
        const res = await this.#store.updateTurnStatus({
          turnId: event.turnId,
          threadId,
          status: "completed",
          providerSessionId: sessionId,
          eventKind: "turn_completed",
          eventPayload: { turnId: event.turnId },
        });
        this.#markTurnInactive(event.turnId);
        if (res.event) this.#emitThreadEvent(res.event);
        await this.#dispatchNextQueuedInput(threadId);
        return;
      }

      case "turn_interrupted": {
        const snapshot = await this.#store.getThreadSnapshot(threadId);
        const turn = snapshot.turns.find((t) => t.id === event.turnId);
        if (
          !turn ||
          (turn.status !== "accepted" &&
            turn.status !== "running" &&
            turn.status !== "waiting_interaction")
        ) {
          return;
        }
        const activeSess = this.#sessionsByThread.get(threadId);
        if (activeSess?.gatewaySessionId && this.#gateway) {
          this.#gateway.fenceTurn(activeSess.gatewaySessionId, event.turnId);
        }
        await this.#flushStreamBuffer(threadId, true);
        for (const inter of snapshot.interactions) {
          if (inter.turnId === event.turnId && inter.status === "pending") {
            try {
              const expired = await this.#store.resolveInteraction({
                id: inter.id,
                threadId,
                status: "cancelled",
                resolution: { reason: event.reason ?? "turn_interrupted" },
              });
              this.#emitThreadEvent(expired.event);
            } catch {
              // Interaction may already be expired/resolved concurrently
            }
          }
        }
        const res = await this.#store.updateTurnStatus({
          turnId: event.turnId,
          threadId,
          status: "interrupted",
          providerSessionId: sessionId,
          errorMessage: event.reason ?? null,
          eventKind: "turn_interrupted",
          eventPayload: { turnId: event.turnId, reason: event.reason ?? null },
        });
        this.#markTurnInactive(event.turnId);
        if (res.event) this.#emitThreadEvent(res.event);
        await this.#dispatchNextQueuedInput(threadId);
        return;
      }

      case "turn_failed": {
        const snapshot = await this.#store.getThreadSnapshot(threadId);
        const turn = snapshot.turns.find((t) => t.id === event.turnId);
        if (
          !turn ||
          (turn.status !== "accepted" &&
            turn.status !== "running" &&
            turn.status !== "waiting_interaction")
        ) {
          return;
        }
        const activeSess = this.#sessionsByThread.get(threadId);
        if (activeSess?.gatewaySessionId && this.#gateway) {
          this.#gateway.fenceTurn(activeSess.gatewaySessionId, event.turnId);
        }
        await this.#flushStreamBuffer(threadId, true);
        for (const inter of snapshot.interactions) {
          if (inter.turnId === event.turnId && inter.status === "pending") {
            try {
              const expired = await this.#store.resolveInteraction({
                id: inter.id,
                threadId,
                status: "expired",
                resolution: { reason: event.errorCode },
              });
              this.#emitThreadEvent(expired.event);
            } catch {
              // Interaction may already be expired/resolved concurrently
            }
          }
        }
        const res = await this.#store.updateTurnStatus({
          turnId: event.turnId,
          threadId,
          status: "failed",
          providerSessionId: sessionId,
          errorCode: event.errorCode,
          errorMessage: event.errorMessage,
          rateLimitResetAt: event.rateLimitResetAt ?? null,
          eventKind: "turn_failed",
          eventPayload: {
            turnId: event.turnId,
            errorCode: event.errorCode,
            errorMessage: event.errorMessage,
            rateLimitResetAt: event.rateLimitResetAt ?? null,
          },
        });
        this.#markTurnInactive(event.turnId);
        if (res.event) this.#emitThreadEvent(res.event);
        return;
      }

      case "process_exited": {
        const active = this.#sessionsByThread.get(threadId);
        if (active && active.session.id === sessionId) {
          this.#sessionsByThread.delete(threadId);
          if (active.gatewaySessionId && this.#gateway) {
            this.#gateway.revokeSession(active.gatewaySessionId);
            active.gatewaySessionId = null;
          }
          if (this.#sessionPool && this.#sessionPool.getSession(sessionId)) {
            await this.#sessionPool.evictSession(sessionId, "manual").catch(() => {});
          }
          const updated: ProviderSession = {
            ...active.session,
            status: event.code === 0 ? "closed" : "broken",
            updatedAt: new Date().toISOString(),
          };
          await this.#store.upsertProviderSession(updated);
        }
        return;
      }
    }
  }

  async #dispatchNextQueuedInput(threadId: string): Promise<void> {
    if (this.#closed) return;
    const popped = await this.#store.popHeadQueuedInput(threadId);
    if (!popped) return;
    this.#emitThreadEvent(popped.event);
    try {
      await this.#sendTurnSerialized({
        threadId,
        text: popped.queuedInput.text,
        attachments: popped.queuedInput.attachments,
        ...(popped.queuedInput.modelOverride
          ? { model: popped.queuedInput.modelOverride }
          : {}),
        principalKind: "human",
        triggerKind: "queued_follow_up",
        queuedInputId: popped.queuedInput.id,
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      const errorCode =
        err instanceof SidecarRpcError ? err.code : "QUEUED_DISPATCH_FAILED";
      const ev = await this.#store
        .appendThreadEvent({
          threadId,
          kind: "turn_failed",
          payload: {
            queuedInputId: popped.queuedInput.id,
            errorCode,
            errorMessage,
          },
        })
        .catch(() => null);
      if (ev) {
        this.#emitThreadEvent(ev);
      }
      this.#hooks.onDiagnostic?.(
        `Queued follow-up dispatch failed on thread ${threadId}: ${errorMessage}`,
      );
    }
  }

  async interrupt(
    threadId: string,
  ): Promise<{ readonly ok: true; readonly interrupted: boolean }> {
    return this.#enqueueThread(threadId, async () => {
      const snapshot = await this.#store.getThreadSnapshot(threadId);
      await this.#assertThreadPrincipalAccess(
        threadId,
        snapshot.thread.workspaceConnectionId,
      );
      const activeTurn = snapshot.turns.find(
        (t) =>
          t.status === "accepted" ||
          t.status === "running" ||
          t.status === "waiting_interaction",
      );
      if (!activeTurn) {
        return { ok: true as const, interrupted: false };
      }

      // Abort any pending SessionPool waiter / launch right away
      const activeEntry = this.#activeTurns.get(activeTurn.id);
      if (activeEntry) {
        activeEntry.abortController.abort();
      }

      const session = this.#sessionsByThread.get(threadId);
      if (session?.gatewaySessionId && this.#gateway) {
        this.#gateway.fenceTurn(session.gatewaySessionId, activeTurn.id);
        this.#gateway.revokeSession(session.gatewaySessionId);
        session.gatewaySessionId = null;
      } else {
        this.#gateway?.cancelPendingForTurn(activeTurn.id);
      }

      await this.#flushStreamBuffer(threadId, true);

      for (const inter of snapshot.interactions) {
        if (inter.turnId === activeTurn.id && inter.status === "pending") {
          try {
            const cancelled = await this.#store.resolveInteraction({
              id: inter.id,
              threadId,
              status: "cancelled",
              resolution: { reason: "user_interrupt" },
            });
            this.#emitThreadEvent(cancelled.event);
          } catch {
            // Gateway revocation may have already expired this interaction
          }
        }
      }

      const res = await this.#store.updateTurnStatus({
        turnId: activeTurn.id,
        threadId,
        status: "interrupted",
        errorMessage: "Interrupted by user",
        eventKind: "turn_interrupted",
        eventPayload: { turnId: activeTurn.id, reason: "user_interrupt" },
      });
      this.#markTurnInactive(activeTurn.id);
      if (res.event) this.#emitThreadEvent(res.event);

      if (session) {
        await session.handle.interrupt().catch(() => {});
      }

      await this.#dispatchNextQueuedInput(threadId);
      return { ok: true as const, interrupted: true };
    });
  }

  async enqueueFollowUp(params: {
    readonly threadId: string;
    readonly text: string;
    readonly attachments?: readonly ThreadAttachment[];
    readonly modelOverride?: string | null;
  }): Promise<{ readonly queuedInput: QueuedInput }> {
    return this.#enqueueThread(params.threadId, async () => {
      await this.#assertThreadPrincipalAccess(params.threadId);
      const res = await this.#store.enqueueInput({
        id: `qi-${randomUUID()}`,
        threadId: params.threadId,
        text: params.text,
        attachments: params.attachments ?? [],
        modelOverride: params.modelOverride ?? null,
      });
      this.#emitThreadEvent(res.event);
      return { queuedInput: res.queuedInput };
    });
  }

  async editQueuedInput(params: {
    readonly threadId: string;
    readonly inputId: string;
    readonly text: string;
  }): Promise<{ readonly queuedInput: QueuedInput }> {
    return this.#enqueueThread(params.threadId, async () => {
      await this.#assertThreadPrincipalAccess(params.threadId);
      const res = await this.#store.editQueuedInput(params);
      this.#emitThreadEvent(res.event);
      return { queuedInput: res.queuedInput };
    });
  }

  async reorderQueuedInput(params: {
    readonly threadId: string;
    readonly orderedIds: readonly string[];
  }): Promise<{ readonly queuedInputs: readonly QueuedInput[] }> {
    return this.#enqueueThread(params.threadId, async () => {
      await this.#assertThreadPrincipalAccess(params.threadId);
      const res = await this.#store.reorderQueuedInputs({
        threadId: params.threadId,
        orderedIds: [...params.orderedIds],
      });
      this.#emitThreadEvent(res.event);
      return { queuedInputs: res.queuedInputs };
    });
  }

  async cancelQueuedInput(params: {
    readonly threadId: string;
    readonly inputId: string;
  }): Promise<{ readonly ok: true }> {
    return this.#enqueueThread(params.threadId, async () => {
      await this.#assertThreadPrincipalAccess(params.threadId);
      const res = await this.#store.cancelQueuedInput(params);
      this.#emitThreadEvent(res.event);
      return { ok: true as const };
    });
  }

  async resolveInteraction(params: {
    readonly threadId: string;
    readonly interactionId: string;
    readonly decision: InteractionDecision;
    readonly input?: Record<string, unknown>;
    readonly note?: string;
  }): Promise<{ readonly interaction: ThreadInteraction }> {
    return this.#enqueueThread(params.threadId, async () => {
      const snapshot = await this.#store.getThreadSnapshot(params.threadId);
      await this.#assertThreadPrincipalAccess(
        params.threadId,
        snapshot.thread.workspaceConnectionId,
      );
      const target = snapshot.interactions.find(
        (i) => i.id === params.interactionId,
      );
      if (!target) {
        throw new Error(`Interaction not found: ${params.interactionId}`);
      }
      if (target.status !== "pending") {
        throw new Error(
          `Interaction ${params.interactionId} is not pending (${target.status})`,
        );
      }

      const resumeTurnToRunning =
        target.kind === "provider_permission" ||
        target.kind === "user_question" ||
        target.kind === "desktop_confirmation";

      if (target.kind === "desktop_confirmation") {
        const normalizedDecision = normalizeDesktopConfirmationDecision(
          params.decision,
          params.input,
        );
        if (this.#gateway) {
          const p = target.payload as Record<string, unknown>;
          // Resolve on gateway FIRST before marking SQLite 'resolved' so expiry errors propagate cleanly
          await this.#gateway.resolveConfirmation({
            interactionId: params.interactionId,
            decision: normalizedDecision,
            ...(params.note !== undefined ? { note: params.note } : {}),
            ...(typeof p["canonicalAction"] === "string" &&
            typeof p["argsHash"] === "string" &&
            typeof p["retryKey"] === "string"
              ? {
                  expectedBinding: {
                    canonicalAction: p["canonicalAction"],
                    argsHash: p["argsHash"],
                    retryKey: p["retryKey"],
                  },
                }
              : {}),
          });
          await this.#hooks.onResolveDesktopConfirmation?.(params);
          const refreshed = await this.#store.getThreadSnapshot(params.threadId);
          const updated = refreshed.interactions.find(
            (i) => i.id === params.interactionId,
          );
          if (updated && updated.status !== "pending") {
            return { interaction: updated };
          }
        }

        const resolved = await this.#store.resolveInteraction({
          id: params.interactionId,
          threadId: params.threadId,
          status: "resolved",
          resolution: {
            decision: normalizedDecision,
            ...(params.input ? { input: params.input } : {}),
            ...(params.note ? { note: params.note } : {}),
          },
          resumeTurnToRunning,
        });
        this.#emitThreadEvent(resolved.event);
        await this.#hooks.onResolveDesktopConfirmation?.(params);
        return { interaction: resolved.interaction };
      }

      const resolved = await this.#store.resolveInteraction({
        id: params.interactionId,
        threadId: params.threadId,
        status: "resolved",
        resolution: {
          decision: params.decision,
          ...(params.input ? { input: params.input } : {}),
          ...(params.note ? { note: params.note } : {}),
        },
        resumeTurnToRunning,
      });
      this.#emitThreadEvent(resolved.event);

      if (
        target.kind === "provider_permission" ||
        target.kind === "user_question"
      ) {
        const activeSession = this.#sessionsByThread.get(params.threadId);
        if (activeSession) {
          await activeSession.handle.resolveInteraction(params.interactionId, {
            decision: normalizeDriverInteractionDecision(params.decision),
            ...(params.input !== undefined ? { input: params.input } : {}),
            ...(params.note !== undefined ? { note: params.note } : {}),
          });
        }
      }

      return { interaction: resolved.interaction };
    });
  }

  async attachRecord(
    record: Omit<ThreadRecord, "createdAt">,
  ): Promise<{ readonly record: ThreadRecord }> {
    return this.#enqueueThread(record.threadId, async () => {
      await this.#assertThreadPrincipalAccess(record.threadId);
      const res = await this.#store.upsertThreadRecord(record);
      this.#emitThreadEvent(res.event);
      return { record: res.record };
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#unsubscribeRevocation?.();
    this.#unsubscribeRevocation = null;
    for (const active of this.#activeTurns.values()) {
      active.abortController.abort();
    }
    for (const buf of this.#streamBuffers.values()) {
      if (buf.timer) {
        clearTimeout(buf.timer);
        buf.timer = null;
      }
    }
    this.#streamBuffers.clear();
    const sessions = Array.from(this.#sessionsByThread.values());
    this.#sessionsByThread.clear();
    await Promise.allSettled(
      sessions.map((s) => this.#closeActiveSession(s, "shutdown")),
    );
    for (const active of this.#activeTurns.values()) {
      try {
        active.releaseSlot?.();
      } catch {
        // Ignore slot release error during shutdown
      }
    }
    this.#activeTurns.clear();
    this.#notifyActiveTurns();
  }
}
