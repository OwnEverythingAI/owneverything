import type { WorkspaceApproval } from "@owneverything/contracts";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SemanticMcpGateway } from "./gateway/semantic-gateway.ts";
import {
  getThreadGitDiff,
  getThreadGitStatus,
  revertThreadGitFile,
  stageThreadGitFiles,
  unstageThreadGitFiles,
  type ThreadGitDiffResult,
  type ThreadGitStatusResult,
} from "./git-inspector.ts";
import { PolicyError, assertGrantedWorkingDir } from "./policy.ts";
import type { SessionPool } from "./providers/session-pool.ts";
import type {
  CapabilityProfile,
  DriverCapabilities,
  DriverSessionEvent,
  EnvironmentKind,
  ExecutionPolicy,
  LocalApprovalMode,
  ProviderDriver,
  ProviderSessionHandle,
  RiskTier,
  ThreadAttachment,
  TierDecision,
  WorkspaceAuthority,
} from "./providers/types.ts";
import type { ThreadStore } from "./store/thread-store.ts";
import {
  LOCAL_APPROVAL_MODE_RANK,
  clampLocalApprovalMode,
  resolveEffectiveLocalApprovalMode,
} from "./types.ts";
import type {
  ComposeDraftState,
  CreateAndSendInput,
  CreateAndSendResult,
  InteractionDecision,
  MessageContentBlock,
  ProviderSession,
  QueuedInput,
  RememberedComposerDefaults,
  SendTurnResult,
  StreamDeltaPayload,
  ThreadEvent,
  ThreadGetEventsResult,
  ThreadGetMessageBlobResult,
  ThreadGetMessagesResult,
  ThreadInteraction,
  ThreadMessage,
  ThreadNotificationEvent,
  ThreadRecord,
  ThreadSearchHit,
  ThreadSnapshot,
  ThreadSubscribeResult,
  ThreadSummary,
  ToolExecution,
  TurnStatus,
  WorkspaceApprovalDecision,
  WorkspaceConnection,
  WorkspaceSubscribeResult,
} from "./types.ts";
import { isActiveApprovalStatus } from "./workspace-client.ts";
import type { WorkspaceConnectionRegistry } from "./workspace-connection.ts";
import {
  createGrantedWorktree,
  inspectGitRepository,
  inspectGrantedWorktree,
  listRepositoryWorktrees,
  removeGrantedWorktree,
  resolveManagedWorktreePath,
  runGitCommand,
  type GitRepoInspection,
  type WorktreeInspection,
} from "./worktree.ts";

const CAPABILITY_PROFILE_RANK: Record<CapabilityProfile, number> = {
  business: 0,
  "folder-read": 1,
  "folder-write": 2,
  "code-execution": 3,
};

export const DEFAULT_STREAM_FLUSH_MS = 180;
export const DEFAULT_INTERRUPT_TIMEOUT_MS = 6_000;

const AUTHORITY_STRICTNESS_RANK: Record<TierDecision, number> = {
  allow: 0,
  confirm: 1,
  deny: 2,
};

function intersectWorkspaceAuthority(
  a: WorkspaceAuthority,
  b: WorkspaceAuthority,
): WorkspaceAuthority {
  const stricter = (d1: TierDecision, d2: TierDecision): TierDecision =>
    AUTHORITY_STRICTNESS_RANK[d1] >= AUTHORITY_STRICTNESS_RANK[d2] ? d1 : d2;
  return {
    read: stricter(a.read, b.read),
    internal_write: stricter(a.internal_write, b.internal_write),
    external_effect: stricter(a.external_effect, b.external_effect),
    destructive: stricter(a.destructive, b.destructive),
    admin: stricter(a.admin, b.admin),
  };
}

const PERMANENT_QUEUED_REJECTION_CODES = new Set<string>([
  "INVALID_ATTACHMENT",
  "ATTACHMENT_TOO_LARGE",
  "ESCALATION_CONFIRMATION_REQUIRED",
  "UNSUPPORTED_PROFILE",
  "POLICY_DENIED",
  "INVALID_PATH_SEGMENT",
  "FORBIDDEN",
  "NOT_A_GIT_REPO",
  "WORKTREE_NOT_OWNED",
  "WORKTREE_REMOVED",
]);

function isPermanentQueuedDispatchRejection(err: unknown): boolean {
  if (err instanceof PolicyError) {
    return true;
  }
  if (err instanceof SidecarRpcError) {
    return PERMANENT_QUEUED_REJECTION_CODES.has(err.code);
  }
  return false;
}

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
const SAFE_PAIRED_THREAD_ID_RE =
  /^paired-(?:schedule|schedule-run|agent):[A-Za-z0-9._-]+$/;

export const MAX_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_ATTACHMENT_BASE64_CHARS = 7_200_000;
export const MAX_ATTACHMENTS_PER_THREAD_TURN = 8;

export const ALLOWED_ATTACHMENT_MIME_TYPES = new Set<string>([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "application/pdf",
  "text/plain",
  "text/markdown",
  "text/csv",
  "application/json",
]);

const MIME_EXT_MAP: Readonly<Record<string, string>> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
  "image/gif": "gif",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/csv": "csv",
  "application/json": "json",
};

function sanitizeAttachmentFilename(rawName: string, mimeType: string): string {
  const ext = MIME_EXT_MAP[mimeType] ?? "bin";
  const fallback = `attachment.${ext}`;
  if (typeof rawName !== "string") return fallback;
  if (rawName.includes("\0") || /[\u0000-\u001f\u007f]/.test(rawName)) {
    return fallback;
  }
  const base = path.posix.basename(rawName.replaceAll("\\", "/")).trim();
  if (!base || base === "." || base === ".." || base.includes("..")) {
    return fallback;
  }
  const cleaned = base.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "");
  if (!cleaned || cleaned === "." || cleaned === "..") {
    return fallback;
  }
  if (cleaned.length <= 120) return cleaned;
  const parsedExt = path.posix.extname(cleaned);
  const stem = cleaned.slice(0, Math.max(1, 120 - parsedExt.length));
  return `${stem}${parsedExt}`;
}

function assertContainedAttachmentPath(
  attachmentsDir: string,
  targetPath: string,
): string {
  const dirStat = fs.lstatSync(attachmentsDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new SidecarRpcError(
      "INVALID_ATTACHMENT",
      "Attachment root directory must be a non-symlink directory",
    );
  }
  const realRoot = fs.realpathSync(attachmentsDir);
  const targetStat = fs.lstatSync(targetPath);
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    throw new SidecarRpcError(
      "INVALID_ATTACHMENT",
      "Attachment file must be a regular non-symlink file",
    );
  }
  const realTarget = fs.realpathSync(targetPath);
  const rel = path.relative(realRoot, realTarget);
  if (
    !rel ||
    rel.startsWith("..") ||
    path.isAbsolute(rel) ||
    rel.includes(path.sep)
  ) {
    throw new SidecarRpcError(
      "INVALID_ATTACHMENT",
      "Attachment path escapes thread .attachments directory",
    );
  }
  return realTarget;
}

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

export function assertSafeThreadId(threadId: string): string {
  if (typeof threadId !== "string" || threadId.startsWith("_")) {
    throw new SidecarRpcError(
      "INVALID_PATH_SEGMENT",
      `Invalid threadId: "${String(threadId)}"`,
    );
  }
  if (
    SAFE_PAIRED_THREAD_ID_RE.test(threadId) &&
    !threadId.includes("..")
  ) {
    return threadId;
  }
  return assertSafePathSegment(threadId, "threadId");
}

function toSafeThreadScratchDirName(threadId: string): string {
  return assertSafeThreadId(threadId).replaceAll(":", "_");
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

function deriveDefaultSupportedApprovalModes(
  profiles: readonly CapabilityProfile[],
): readonly LocalApprovalMode[] {
  if (profiles.includes("code-execution")) {
    return ["standard", "accept-edits", "full-access"];
  }
  if (profiles.includes("folder-write")) {
    return ["standard", "accept-edits"];
  }
  return ["standard"];
}

/**
 * Clamps untrusted caller (WebView) ExecutionPolicy inputs:
 * only `internal_write` may be configured by caller; `external_effect`,
 * `destructive`, and `admin` cannot be set to `"allow"`.
 * Also clamps `localApprovalMode` against `capabilityProfile`.
 */
export function clampExecutionPolicy(
  policy: ExecutionPolicy | undefined,
  capabilityProfileOverride?: CapabilityProfile,
): ExecutionPolicy {
  const capabilityProfile =
    capabilityProfileOverride ?? policy?.capabilityProfile ?? "business";
  const auth = policy?.workspaceAuthority;
  const localApprovalMode: LocalApprovalMode =
    capabilityProfile === "business" || capabilityProfile === "folder-read"
      ? "standard"
      : capabilityProfile === "folder-write"
        ? policy?.localApprovalMode === "accept-edits"
          ? "accept-edits"
          : "standard"
        : policy?.localApprovalMode === "full-access" ||
            policy?.localApprovalMode === "accept-edits"
          ? policy.localApprovalMode
          : "standard";
  return {
    capabilityProfile,
    localApprovalMode,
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

export function computeAgentReceiptKey(
  agentId: string,
  retryKey: string,
  runId?: string,
): string {
  const agent = shortHash(agentId);
  return runId === undefined
    ? `mcp:${agent}:${retryKey}`
    : `mcp:${agent}:run:${shortHash(runId)}:${retryKey}`;
}

export function computeAgentReceiptLookupHashes(
  agentId: string,
  retryKey: string,
  runId?: string,
): {
  readonly fullKey: string;
  readonly receiptId: string;
  readonly retryKeyHash: string;
} {
  const fullKey = computeAgentReceiptKey(agentId, retryKey, runId);
  const digest = createHash("sha256").update(fullKey, "utf8").digest("hex");
  return {
    fullKey,
    receiptId: `r:${digest}`,
    retryKeyHash: digest.slice(0, 12),
  };
}

export function sanitizeNotificationText(raw: string, maxLen = 140): string {
  const redacted = raw
    .replace(/\bBearer\s+\S+/gi, "Bearer [REDACTED]")
    .replace(/\b(?:oe_user_|oe_run_|sk-)[A-Za-z0-9._\-]{4,}/g, "[REDACTED]")
    .replace(/(?:^|\r?\n)\s*at\s+[^\r\n]*(?:\([^)\r\n]*\)|:\d+:\d+)[^\r\n]*/g, "")
    .replace(
      /(?:[A-Za-z]:\\|\/(?:Users|home|var|tmp|etc|opt|usr|Volumes|private)\/)[^\s"'`<>]+/g,
      "[path]",
    )
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!redacted) return "";
  if (redacted.length <= maxLen) return redacted;
  return `${redacted.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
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
  readonly onThreadNotification?: (event: ThreadNotificationEvent) => void;
  readonly onThreadSubscriptionsRevoked?: (
    threadIds: readonly string[],
    workspaceConnectionId?: string,
  ) => void;
  readonly onWorkspaceThreadUpdated?: (
    workspaceConnectionId: string,
    thread: ThreadSummary,
  ) => void;
  readonly onWorkspaceThreadRemoved?: (
    workspaceConnectionId: string,
    threadId: string,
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
  readonly interruptTimeoutMs?: number;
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
  readonly answerBlockId: string;
  readonly reasoningBlockId: string;
  readonly sessionId: string | null;
  accumulatedText: string;
  accumulatedReasoning: string;
  pendingAnswerDelta: string;
  pendingReasoningDelta: string;
  readonly blockOrder: Array<"reasoning" | "answer">;
  persisted: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

interface ActiveThreadSession {
  session: ProviderSession;
  readonly handle: ProviderSessionHandle;
  readonly capabilityProfile: CapabilityProfile;
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly connectionGeneration: number;
  gatewaySessionId: string | null;
  fallbackHistorySummary: string | null;
  selectionInFlightToken: number | null;
  closed?: boolean;
}

interface EnsuredDriverSession extends ActiveThreadSession {
  readonly gatewayUrl: string | null;
  readonly gatewayToken: string | null;
  readonly resumedFromRemoteSessionId: string | null;
}

interface ActiveTurnEntry {
  readonly threadId: string;
  sessionId: string | null;
  releaseSlot?: (() => void) | undefined;
  readonly abortController: AbortController;
  onInterrupt?: (() => Promise<void> | void) | undefined;
  hadOutputOrToolCall: boolean;
  resumedFromRemoteSessionId: string | null;
  resumeFallbackAttempted: boolean;
  retryFromResumeFailure?: (() => Promise<void>) | undefined;
}

export class ThreadHost {
  readonly #store: ThreadStore;
  readonly #appDataDir: string;
  readonly #scratchBaseDir: string;
  readonly #drivers = new Map<string, ProviderDriver>();
  readonly #defaultProviderId: string;
  readonly #streamFlushMs: number;
  readonly #interruptTimeoutMs: number;
  readonly #clampCallerPolicy: boolean;
  readonly #hooks: ThreadHostHooks;
  readonly #connectionRegistry?: WorkspaceConnectionRegistry | undefined;
  readonly #gateway?: SemanticMcpGateway | undefined;
  readonly #sessionPool?: SessionPool | undefined;
  readonly #gatewayConfigProvider?: ThreadHostOptions["gatewayConfigProvider"];

  readonly #threadQueues = new Map<string, Promise<unknown>>();
  readonly #createAndSendChains = new Map<string, Promise<unknown>>();
  readonly #sessionsByThread = new Map<string, ActiveThreadSession>();
  readonly #streamBuffers = new Map<string, StreamBuffer>();
  readonly #activeTurns = new Map<string, ActiveTurnEntry>();
  readonly #subscriptions = new Map<string, Set<string>>();
  readonly #threadEpochs = new Map<string, number>();
  readonly #workspaceSubscriptions = new Map<string, Set<string>>();
  readonly #workspaceEpochs = new Map<string, number>();
  readonly #threadConnections = new Map<string, string>();

  #unsubscribeRevocation: (() => void) | null = null;
  #unsubscribeGatewayWaiting: (() => void) | null = null;
  #grantedFolders: string[];
  #resolvedPath: string;
  #providerOverrides: Record<string, string>;
  #lastReportedActiveTurns = -1;
  #nextSelectionMutationToken = 0;
  #closed = false;

  constructor(options: ThreadHostOptions) {
    this.#store = options.store;
    this.#appDataDir = path.resolve(options.appDataDir);
    this.#scratchBaseDir = path.join(this.#appDataDir, "scratch");
    this.#streamFlushMs = options.streamFlushMs ?? DEFAULT_STREAM_FLUSH_MS;
    this.#interruptTimeoutMs =
      options.interruptTimeoutMs ?? DEFAULT_INTERRUPT_TIMEOUT_MS;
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
    if (this.#gateway) {
      this.#unsubscribeGatewayWaiting = this.#gateway.onTurnWaitingChanged(
        (ev) => {
          this.setGatewayTurnWaiting(ev.turnId, ev.waiting);
        },
      );
    }
  }

  setGatewayTurnWaiting(turnId: string, waiting: boolean): void {
    const activeEntry = this.#activeTurns.get(turnId);
    if (!activeEntry) return;
    const activeSession = this.#sessionsByThread.get(activeEntry.threadId);
    if (!activeSession || activeSession.session.id !== activeEntry.sessionId) {
      return;
    }
    activeSession.handle.setExternalInteractionWaiting?.(turnId, waiting);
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
        if (active.session.environmentKind === "git-worktree") {
          const t = await this.#store.getThread(threadId).catch(() => null);
          if (t) {
            this.#resolveSessionCwd(
              threadId,
              t.environmentKind,
              t.environmentConfig,
            );
          } else {
            assertGrantedWorkingDir(active.session.cwd, this.#grantedFolders);
          }
        } else {
          assertGrantedWorkingDir(active.session.cwd, this.#grantedFolders);
        }
      } catch {
        stillGranted = false;
      }
      if (!stillGranted) {
        this.#sessionsByThread.delete(threadId);
        toEvict.push({ threadId, active });
      }
    }
    for (const { threadId, active } of toEvict) {
      const affectedTurnIds: string[] = [];
      for (const [turnId, entry] of this.#activeTurns.entries()) {
        if (entry.threadId === threadId) {
          entry.abortController.abort();
          affectedTurnIds.push(turnId);
        }
      }
      await this.#closeActiveSession(active, "manual");
      for (const turnId of affectedTurnIds) {
        await this.#enqueueThread(threadId, () =>
          this.#terminalizeTurn({
            threadId,
            turnId,
            status: "failed",
            errorCode: "UNSUPPORTED_PROFILE",
            errorMessage: "Granted folder access was revoked",
            dispatchNextQueued: false,
          }),
        ).catch(() => {});
      }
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

  #notifyWorkspaceThreadSummary(thread: ThreadSummary): void {
    const subs = this.#workspaceSubscriptions.get(thread.workspaceConnectionId);
    if (!subs || subs.size === 0) return;
    if (thread.archivedAt !== null) {
      this.#hooks.onWorkspaceThreadRemoved?.(
        thread.workspaceConnectionId,
        thread.id,
      );
    } else {
      this.#hooks.onWorkspaceThreadUpdated?.(
        thread.workspaceConnectionId,
        thread,
      );
    }
  }

  async #notifyWorkspaceThreadById(threadId: string): Promise<void> {
    const knownWsId = this.#threadConnections.get(threadId);
    if (
      knownWsId &&
      (!this.#workspaceSubscriptions.has(knownWsId) ||
        this.#workspaceSubscriptions.get(knownWsId)!.size === 0)
    ) {
      return;
    }
    const thread = await this.#store.getThread(threadId).catch(() => null);
    if (thread) {
      this.#threadConnections.set(threadId, thread.workspaceConnectionId);
      this.#notifyWorkspaceThreadSummary(thread);
    }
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
      hadOutputOrToolCall: false,
      resumedFromRemoteSessionId: null,
      resumeFallbackAttempted: false,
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
    void this.#maybeCleanupArchivedThreadAttachments(entry.threadId);
  }

  #assertVerifiedScratchBase(createIfMissing: boolean): string | null {
    if (!fs.existsSync(this.#scratchBaseDir)) {
      if (!createIfMissing) return null;
      fs.mkdirSync(this.#scratchBaseDir, { recursive: true, mode: 0o700 });
    }
    const baseStat = fs.lstatSync(this.#scratchBaseDir);
    if (baseStat.isSymbolicLink() || !baseStat.isDirectory()) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        "Scratch root directory must be a non-symlink directory",
      );
    }
    if (createIfMissing && process.platform !== "win32") {
      try {
        fs.chmodSync(this.#scratchBaseDir, 0o700);
      } catch {
        // ignore if unsupported
      }
    }
    return fs.realpathSync(this.#scratchBaseDir);
  }

  #assertVerifiedThreadAttachmentsDir(
    threadId: string,
    createIfMissing: boolean,
  ): string | null {
    const safeThreadId = toSafeThreadScratchDirName(threadId);
    const realScratchBase = this.#assertVerifiedScratchBase(createIfMissing);
    if (!realScratchBase) return null;

    const threadScratchDir = path.join(realScratchBase, safeThreadId);
    if (!fs.existsSync(threadScratchDir)) {
      if (!createIfMissing) return null;
      fs.mkdirSync(threadScratchDir, { mode: 0o700 });
    }
    const threadStat = fs.lstatSync(threadScratchDir);
    if (threadStat.isSymbolicLink() || !threadStat.isDirectory()) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        "Thread scratch directory must be a non-symlink directory",
      );
    }
    const realThreadScratch = fs.realpathSync(threadScratchDir);
    if (path.relative(realScratchBase, realThreadScratch) !== safeThreadId) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        "Thread scratch directory escapes scratch root",
      );
    }
    if (createIfMissing && process.platform !== "win32") {
      try {
        fs.chmodSync(realThreadScratch, 0o700);
      } catch {
        // ignore if unsupported
      }
    }

    const attachmentsDir = path.join(realThreadScratch, ".attachments");
    if (!fs.existsSync(attachmentsDir)) {
      if (!createIfMissing) return null;
      fs.mkdirSync(attachmentsDir, { mode: 0o700 });
    }
    const attStat = fs.lstatSync(attachmentsDir);
    if (attStat.isSymbolicLink() || !attStat.isDirectory()) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        "Attachment root directory must be a non-symlink directory",
      );
    }
    const realAttachments = fs.realpathSync(attachmentsDir);
    if (path.relative(realThreadScratch, realAttachments) !== ".attachments") {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        "Attachment root directory escapes thread scratch directory",
      );
    }
    if (createIfMissing && process.platform !== "win32") {
      try {
        fs.chmodSync(realAttachments, 0o700);
      } catch {
        // ignore if unsupported
      }
    }

    return realAttachments;
  }

  #assertVerifiedChildDirectory(
    parentRealDir: string,
    segment: string,
    createIfMissing: boolean,
    errorCode: string,
    label: string,
  ): string | null {
    const childPath = path.join(parentRealDir, segment);
    if (!fs.existsSync(childPath)) {
      if (!createIfMissing) return null;
      fs.mkdirSync(childPath, { mode: 0o700 });
    }
    const stat = fs.lstatSync(childPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new SidecarRpcError(
        errorCode,
        `${label} must be a non-symlink directory`,
      );
    }
    const realChild = fs.realpathSync(childPath);
    if (path.relative(parentRealDir, realChild) !== segment) {
      throw new SidecarRpcError(
        errorCode,
        `${label} escapes parent directory`,
      );
    }
    if (createIfMissing && process.platform !== "win32") {
      try {
        fs.chmodSync(realChild, 0o700);
      } catch {
        // ignore if unsupported
      }
    }
    return realChild;
  }

  #assertVerifiedDraftAttachmentsDir(
    workspaceConnectionId: string,
    conn: Pick<WorkspaceConnection, "memberId" | "generation">,
    draftId: string,
    createIfMissing: boolean,
  ): string | null {
    const safeWsId = assertSafePathSegment(workspaceConnectionId, "workspaceId");
    const safeDraftId = assertSafePathSegment(draftId, "draftId");
    const principalKey = shortHash(
      `${workspaceConnectionId}:${conn.memberId}:${conn.generation}`,
    );
    const realScratchBase = this.#assertVerifiedScratchBase(createIfMissing);
    if (!realScratchBase) return null;

    const draftsRoot = this.#assertVerifiedChildDirectory(
      realScratchBase,
      "_drafts",
      createIfMissing,
      "INVALID_ATTACHMENT",
      "Draft staging root",
    );
    if (!draftsRoot) return null;

    const wsDir = this.#assertVerifiedChildDirectory(
      draftsRoot,
      safeWsId,
      createIfMissing,
      "INVALID_ATTACHMENT",
      "Workspace draft directory",
    );
    if (!wsDir) return null;

    const principalDir = this.#assertVerifiedChildDirectory(
      wsDir,
      principalKey,
      createIfMissing,
      "INVALID_ATTACHMENT",
      "Principal draft directory",
    );
    if (!principalDir) return null;

    return this.#assertVerifiedChildDirectory(
      principalDir,
      safeDraftId,
      createIfMissing,
      "INVALID_ATTACHMENT",
      "Draft directory",
    );
  }

  #safeRemoveSubtree(targetPath: string): void {
    if (!fs.existsSync(targetPath)) return;
    const st = fs.lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      fs.unlinkSync(targetPath);
      return;
    }
    const entries = fs.readdirSync(targetPath, { withFileTypes: true });
    for (const entry of entries) {
      const childPath = path.join(targetPath, entry.name);
      this.#safeRemoveSubtree(childPath);
    }
    fs.rmdirSync(targetPath);
  }

  async #requireActiveDraftConnection(
    workspaceConnectionId: string,
  ): Promise<WorkspaceConnection> {
    const conn = await this.#getConnectionForWorkspace(workspaceConnectionId);
    if (!conn) {
      throw new SidecarRpcError(
        "UNAUTHENTICATED",
        `Workspace connection '${workspaceConnectionId}' is not registered`,
      );
    }
    if (conn.status === "revoked") {
      throw new SidecarRpcError(
        "WORKSPACE_REVOKED",
        `Workspace connection '${workspaceConnectionId}' has been revoked`,
      );
    }
    if (!conn.memberId || typeof conn.generation !== "number") {
      throw new SidecarRpcError(
        "PRINCIPAL_MISMATCH",
        `Workspace connection '${workspaceConnectionId}' is missing principal metadata`,
      );
    }
    return conn;
  }

  #validateSubmittedAttachments(
    threadId: string,
    attachments: readonly ThreadAttachment[] | undefined,
  ): ThreadAttachment[] {
    if (!attachments || attachments.length === 0) return [];
    if (attachments.length > MAX_ATTACHMENTS_PER_THREAD_TURN) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        `Too many attachments (max ${MAX_ATTACHMENTS_PER_THREAD_TURN} per turn)`,
      );
    }
    const attachmentsDir = this.#assertVerifiedThreadAttachmentsDir(
      threadId,
      false,
    );
    if (!attachmentsDir) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        "Thread attachments directory does not exist",
      );
    }
    const validated: ThreadAttachment[] = [];
    for (const att of attachments) {
      if (
        !att ||
        typeof att.id !== "string" ||
        !att.id.trim() ||
        typeof att.name !== "string" ||
        !att.name.trim() ||
        typeof att.path !== "string" ||
        !att.path.trim()
      ) {
        throw new SidecarRpcError(
          "INVALID_ATTACHMENT",
          "Attachment must include id, name, and path",
        );
      }
      const mimeType =
        typeof att.mimeType === "string"
          ? att.mimeType.trim().toLowerCase()
          : "";
      if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(mimeType)) {
        throw new SidecarRpcError(
          "INVALID_ATTACHMENT",
          `Disallowed attachment mimeType: "${String(att.mimeType)}"`,
        );
      }
      const realPath = assertContainedAttachmentPath(attachmentsDir, att.path);
      const stat = fs.statSync(realPath);
      if (stat.size > MAX_ATTACHMENT_BYTES) {
        throw new SidecarRpcError(
          "ATTACHMENT_TOO_LARGE",
          `Attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`,
        );
      }
      validated.push({
        id: att.id.trim(),
        name: sanitizeAttachmentFilename(att.name, mimeType),
        mimeType,
        byteLen: stat.size,
        path: realPath,
      });
    }
    return validated;
  }

  async #cleanupThreadAttachments(
    threadId: string,
    protectedRealPaths: ReadonlySet<string>,
  ): Promise<void> {
    let realRoot: string | null;
    try {
      realRoot = this.#assertVerifiedThreadAttachmentsDir(threadId, false);
    } catch {
      return;
    }
    if (!realRoot) return;
    const entries = fs.readdirSync(realRoot, { withFileTypes: true });
    let keptAny = false;
    for (const entry of entries) {
      const candidate = path.join(realRoot, entry.name);
      try {
        const st = fs.lstatSync(candidate);
        if (st.isSymbolicLink() || !st.isFile()) continue;
        const realFile = fs.realpathSync(candidate);
        const rel = path.relative(realRoot, realFile);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) continue;
        if (protectedRealPaths.has(realFile)) {
          keptAny = true;
          continue;
        }
        fs.unlinkSync(realFile);
      } catch {
        // Ignore individual unlink races
      }
    }
    if (!keptAny && protectedRealPaths.size === 0) {
      try {
        const remaining = fs.readdirSync(realRoot);
        if (remaining.length === 0) {
          fs.rmdirSync(realRoot);
        }
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  async #collectProtectedAttachmentPaths(
    threadId: string,
  ): Promise<{ readonly archived: boolean; readonly paths: Set<string> }> {
    const lifecycle = await this.#store.getTurnLifecycleState(threadId, {
      includeQueued: true,
      includeActiveAttachments: true,
    });
    const protectedPaths = new Set<string>();
    for (const att of lifecycle.activeTurnAttachments) {
      if (att.path) {
        try {
          protectedPaths.add(fs.realpathSync(att.path));
        } catch {
          protectedPaths.add(path.resolve(att.path));
        }
      }
    }
    for (const q of lifecycle.queuedInputs) {
      if (q.status === "queued") {
        for (const att of q.attachments) {
          if (att.path) {
            try {
              protectedPaths.add(fs.realpathSync(att.path));
            } catch {
              protectedPaths.add(path.resolve(att.path));
            }
          }
        }
      }
    }
    return {
      archived: lifecycle.thread.archivedAt !== null,
      paths: protectedPaths,
    };
  }

  async #maybeCleanupArchivedThreadAttachments(threadId: string): Promise<void> {
    if (this.#closed) return;
    try {
      const state = await this.#collectProtectedAttachmentPaths(threadId);
      if (!state.archived) return;
      await this.#cleanupThreadAttachments(threadId, state.paths);
    } catch {
      // Best-effort deferred cleanup
    }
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
    if (binding) {
      this.#threadConnections.set(threadId, binding.workspaceConnectionId);
    }

    if (this.#connectionRegistry) {
      const workspaceConnectionId =
        binding?.workspaceConnectionId ??
        knownWorkspaceConnectionId ??
        (await this.#store.getThread(threadId))?.workspaceConnectionId;
      if (!workspaceConnectionId) {
        throw new SidecarRpcError(
          "PRINCIPAL_MISMATCH",
          `Thread '${threadId}' has no active workspace connection`,
        );
      }
      const conn =
        this.#connectionRegistry.getConnection(workspaceConnectionId) ?? null;
      if (!conn) {
        throw new SidecarRpcError(
          binding ? "PRINCIPAL_MISMATCH" : "UNAUTHENTICATED",
          `Workspace connection '${workspaceConnectionId}' is not registered`,
        );
      }
      if (conn.status === "revoked") {
        throw new SidecarRpcError(
          "WORKSPACE_REVOKED",
          `Workspace connection '${workspaceConnectionId}' has been revoked`,
        );
      }
      if (
        binding &&
        (!binding.memberId ||
          !conn.memberId ||
          binding.memberId !== conn.memberId ||
          !binding.installationId ||
          !conn.installationId ||
          binding.installationId !== conn.installationId)
      ) {
        throw new SidecarRpcError(
          "PRINCIPAL_MISMATCH",
          `Thread '${threadId}' is bound to a different workspace principal and cannot be accessed`,
        );
      }
      return;
    }

    if (!binding) return;
    const conn = await this.#store.getConnection(binding.workspaceConnectionId);
    if (!conn) return;
    if (conn.status === "revoked") {
      throw new SidecarRpcError(
        "WORKSPACE_REVOKED",
        `Workspace connection '${binding.workspaceConnectionId}' has been revoked`,
      );
    }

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
    clearRemoteSessionId = false,
  ): Promise<void> {
    if (active.closed) {
      if (clearRemoteSessionId && active.session.remoteSessionId !== null) {
        const cleared: ProviderSession = {
          ...active.session,
          status: "closed",
          remoteSessionId: null,
          updatedAt: new Date().toISOString(),
        };
        active.session = cleared;
        await this.#store.upsertProviderSession(cleared).catch(() => {});
      }
      return;
    }
    active.closed = true;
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
    const closedSession: ProviderSession = {
      ...active.session,
      status: "closed",
      ...(clearRemoteSessionId ? { remoteSessionId: null } : {}),
      updatedAt: new Date().toISOString(),
    };
    active.session = closedSession;
    await this.#store.upsertProviderSession(closedSession).catch(() => {});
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
    this.#workspaceSubscriptions.delete(workspaceConnectionId);

    const turnsToTerminalize: Array<{ threadId: string; turnId: string }> = [];
    for (const [turnId, entry] of this.#activeTurns.entries()) {
      if (evictedThreadIds.has(entry.threadId)) {
        entry.abortController.abort();
        turnsToTerminalize.push({ threadId: entry.threadId, turnId });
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

    for (const { threadId, turnId } of turnsToTerminalize) {
      await this.#enqueueThread(threadId, () =>
        this.#terminalizeTurn({
          threadId,
          turnId,
          status: "failed",
          errorCode: "UNAUTHENTICATED",
          errorMessage: "Workspace connection was revoked",
          dispatchNextQueued: false,
        }),
      ).catch(() => {});
    }

    if (this.#sessionPool) {
      await this.#sessionPool
        .evictByConnection(workspaceConnectionId)
        .catch(() => {});
    }

    await this.#store
      .clearComposeDraftForConnection(workspaceConnectionId)
      .catch(() => {});
    await this.#store
      .clearComposerDefaultsForConnection(workspaceConnectionId)
      .catch(() => {});
    try {
      const safeWsId = assertSafePathSegment(
        workspaceConnectionId,
        "workspaceId",
      );
      const realScratchBase = this.#assertVerifiedScratchBase(false);
      if (realScratchBase) {
        const draftsRoot = this.#assertVerifiedChildDirectory(
          realScratchBase,
          "_drafts",
          false,
          "INVALID_ATTACHMENT",
          "Draft staging root",
        );
        if (draftsRoot) {
          const wsDraftDir = path.join(draftsRoot, safeWsId);
          this.#safeRemoveSubtree(wsDraftDir);
        }
      }
    } catch {
      // Best-effort draft disk purge on revocation
    }
  }

  #resolveScratchCwd(threadId: string): string {
    const safeThreadId = toSafeThreadScratchDirName(threadId);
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
    if (
      environmentKind === "git-worktree" &&
      environmentConfig["worktreeRemovedAt"]
    ) {
      throw new PolicyError(
        "WORKTREE_REMOVED",
        "Worktree has been removed; switch environment or create a new thread",
      );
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
    if (environmentKind === "granted-folder") {
      return assertGrantedWorkingDir(configuredCwd, this.#grantedFolders);
    }

    const repoDir =
      typeof environmentConfig["repoDir"] === "string" &&
      environmentConfig["repoDir"].trim()
        ? environmentConfig["repoDir"].trim()
        : configuredCwd;
    assertGrantedWorkingDir(repoDir, this.#grantedFolders);

    try {
      return assertGrantedWorkingDir(configuredCwd, this.#grantedFolders);
    } catch (grantErr) {
      if (environmentConfig["managedWorktree"] === true) {
        const managedPath = resolveManagedWorktreePath(
          this.#appDataDir,
          threadId,
        );
        if (!fs.existsSync(configuredCwd)) {
          throw new PolicyError(
            "WORKTREE_REMOVED",
            "Managed worktree directory no longer exists on disk",
          );
        }
        const stat = fs.lstatSync(configuredCwd);
        if (stat.isSymbolicLink() || !stat.isDirectory()) {
          throw new PolicyError(
            "SYMLINK_ESCAPE",
            "Managed worktree directory must be a non-symlink directory",
          );
        }
        const realCwd = fs.realpathSync(configuredCwd);
        if (realCwd === managedPath) {
          return realCwd;
        }
      }
      throw grantErr;
    }
  }

  async #assertWorktreeRegisteredIfManaged(
    environmentKind: EnvironmentKind,
    environmentConfig: Record<string, unknown>,
    resolvedCwd: string,
  ): Promise<void> {
    if (environmentKind !== "git-worktree") return;
    if (environmentConfig["managedWorktree"] !== true) return;
    const repoDir =
      typeof environmentConfig["repoDir"] === "string" &&
      environmentConfig["repoDir"].trim()
        ? environmentConfig["repoDir"].trim()
        : resolvedCwd;
    const repoInfo = await inspectGitRepository(repoDir, this.#grantedFolders);
    if (!repoInfo.isGitRepo || !repoInfo.repoRoot) {
      throw new PolicyError(
        "NOT_A_GIT_REPO",
        "Worktree parent repository is no longer a valid git repository",
      );
    }
    const entries = await listRepositoryWorktrees(repoInfo.repoRoot);
    if (!entries.some((e) => e.realPath === resolvedCwd)) {
      throw new PolicyError(
        "WORKTREE_NOT_OWNED",
        "Managed worktree is not registered in git worktree list for this repository",
      );
    }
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
    options?: {
      readonly verifyDispatchedTool?: DispatchedToolVerifier | undefined;
      readonly propagateToTerminalTurn?: boolean;
    },
  ): Promise<{
    readonly status:
      | "succeeded"
      | "failed"
      | "denied"
      | "pending_approval"
      | "unknown_outcome";
    readonly propagatedAlready?: boolean;
  }> {
    if (
      exec.status === "succeeded" ||
      exec.status === "failed" ||
      exec.status === "denied" ||
      exec.status === "pending_approval"
    ) {
      return { status: exec.status };
    }
    if (exec.status === "unknown_outcome") {
      return { status: "unknown_outcome", propagatedAlready: false };
    }
    if (exec.status === "intent_logged") {
      const res = await this.#store.updateToolExecutionWithEvent({
        id: exec.id,
        status: "denied",
        errorMessage: "Process restarted before confirmation",
      });
      this.#emitThreadEvent(res.event);
      return { status: "denied" };
    }
    if (exec.status === "confirmed") {
      const res = await this.#store.updateToolExecutionWithEvent({
        id: exec.id,
        status: "unknown_outcome",
        errorMessage: "Process restarted between confirmation and dispatch",
        ...(options?.propagateToTerminalTurn
          ? { propagateToTerminalTurn: true }
          : {}),
      });
      this.#emitThreadEvent(res.event);
      if (res.propagatedTurnEvent) {
        this.#emitThreadEvent(res.propagatedTurnEvent);
      }
      if (res.thread) {
        this.#notifyWorkspaceThreadSummary(res.thread);
      }
      return {
        status: "unknown_outcome",
        propagatedAlready: Boolean(options?.propagateToTerminalTurn),
      };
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
                {
                  actorKind: t.actorKind,
                  agentId: t.agentId,
                  runId: t.runId,
                  actionPrefix: t.canonicalAction,
                },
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

      const res = await this.#store.updateToolExecutionWithEvent({
        id: exec.id,
        status: finalStatus,
        ...(receipt !== undefined ? { receipt } : {}),
        ...(errorMessage !== undefined ? { errorMessage } : {}),
        ...(options?.propagateToTerminalTurn && finalStatus === "unknown_outcome"
          ? { propagateToTerminalTurn: true }
          : {}),
      });
      this.#emitThreadEvent(res.event);
      if (res.propagatedTurnEvent) {
        this.#emitThreadEvent(res.propagatedTurnEvent);
      }
      if (res.thread) {
        this.#notifyWorkspaceThreadSummary(res.thread);
      }
      return {
        status: finalStatus,
        propagatedAlready: Boolean(
          options?.propagateToTerminalTurn && finalStatus === "unknown_outcome",
        ),
      };
    }
    return { status: "unknown_outcome", propagatedAlready: false };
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
    const affectedThreadIds = new Set<string>();

    for (const item of stranded) {
      const { turn, pendingInteractions, toolExecutions } = item;
      affectedThreadIds.add(turn.threadId);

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
          if (outcome.status === "unknown_outcome") {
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
    // or already-unknown_outcome rows whose already-terminal parent turn still needs escalation.
    const remainingUnreconciled =
      await this.#store.listUnreconciledToolExecutions();
    for (const exec of remainingUnreconciled) {
      if (reconciledExecIds.has(exec.id)) continue;
      reconciledExecIds.add(exec.id);
      affectedThreadIds.add(exec.threadId);
      let outcomeStatus:
        | "succeeded"
        | "failed"
        | "denied"
        | "pending_approval"
        | "unknown_outcome" = "unknown_outcome";
      let propagatedAlready = false;
      try {
        const res = await this.#reconcileSingleToolExecution(exec, {
          ...options,
          propagateToTerminalTurn: true,
        });
        outcomeStatus = res.status;
        propagatedAlready = Boolean(res.propagatedAlready);
      } catch {
        outcomeStatus = "unknown_outcome";
      }
      if (outcomeStatus === "unknown_outcome" && !propagatedAlready) {
        try {
          const prop = await this.#store.propagateUnknownOutcomeToTurnIfTerminal({
            threadId: exec.threadId,
            turnId: exec.turnId,
            errorMessage:
              "Turn ended with an unverified external tool execution after restart",
          });
          if (prop.event) {
            this.#emitThreadEvent(prop.event);
          }
          if (prop.thread) {
            this.#notifyWorkspaceThreadSummary(prop.thread);
          }
        } catch {
          // Per-item isolation
        }
      }
    }

    this.#activeTurns.clear();
    this.#notifyActiveTurns();

    for (const tid of affectedThreadIds) {
      await this.#maybeCleanupArchivedThreadAttachments(tid);
    }

    await this.#reapOrphanedDraftDirectories();
    await this.pruneEmptyLegacyThreads();

    return { reconciledTurnIds, expiredInteractionIds };
  }

  async #reapOrphanedDraftDirectories(): Promise<void> {
    try {
      const realScratchBase = this.#assertVerifiedScratchBase(false);
      if (!realScratchBase) return;
      const draftsRootPath = path.join(realScratchBase, "_drafts");
      if (!fs.existsSync(draftsRootPath)) return;
      const draftsRootStat = fs.lstatSync(draftsRootPath);
      if (draftsRootStat.isSymbolicLink()) {
        fs.unlinkSync(draftsRootPath);
        return;
      }
      if (!draftsRootStat.isDirectory()) return;

      const activeKeys = await this.#store.listActiveComposeDraftKeys();
      const activeKeySet = new Set<string>();
      for (const item of activeKeys) {
        try {
          const safeWsId = assertSafePathSegment(
            item.workspaceConnectionId,
            "workspaceId",
          );
          const safeDraftId = assertSafePathSegment(item.draftId, "draftId");
          const principalKey = shortHash(
            `${item.workspaceConnectionId}:${item.memberId}:${item.connectionGeneration}`,
          );
          activeKeySet.add(`${safeWsId}/${principalKey}/${safeDraftId}`);
        } catch {
          // Ignore malformed draft keys
        }
      }

      for (const wsEntry of fs.readdirSync(draftsRootPath, {
        withFileTypes: true,
      })) {
        const wsPath = path.join(draftsRootPath, wsEntry.name);
        const wsStat = fs.lstatSync(wsPath);
        if (wsStat.isSymbolicLink() || !wsStat.isDirectory()) {
          this.#safeRemoveSubtree(wsPath);
          continue;
        }
        for (const principalEntry of fs.readdirSync(wsPath, {
          withFileTypes: true,
        })) {
          const principalPath = path.join(wsPath, principalEntry.name);
          const principalStat = fs.lstatSync(principalPath);
          if (principalStat.isSymbolicLink() || !principalStat.isDirectory()) {
            this.#safeRemoveSubtree(principalPath);
            continue;
          }
          for (const draftEntry of fs.readdirSync(principalPath, {
            withFileTypes: true,
          })) {
            const draftPath = path.join(principalPath, draftEntry.name);
            const key = `${wsEntry.name}/${principalEntry.name}/${draftEntry.name}`;
            if (!activeKeySet.has(key)) {
              this.#safeRemoveSubtree(draftPath);
            }
          }
          if (fs.readdirSync(principalPath).length === 0) {
            fs.rmdirSync(principalPath);
          }
        }
        if (fs.readdirSync(wsPath).length === 0) {
          fs.rmdirSync(wsPath);
        }
      }
    } catch {
      // Best-effort boot orphan draft cleanup
    }
  }

  async pruneEmptyLegacyThreads(): Promise<readonly string[]> {
    const candidates = await this.#store.listEmptyLegacyThreads();
    const deletedIds: string[] = [];
    for (const candidate of candidates) {
      if (candidate.environmentKind !== "workspace-only") continue;
      const snap = await this.#store
        .getThreadSnapshot(candidate.id, { messageLimit: 1 })
        .catch(() => null);
      if (!snap || snap.viewState.draftText.trim().length > 0) {
        continue;
      }
      let hasAttachments = false;
      try {
        const attDir = this.#assertVerifiedThreadAttachmentsDir(
          candidate.id,
          false,
        );
        if (attDir && fs.readdirSync(attDir).length > 0) {
          hasAttachments = true;
        }
      } catch {
        hasAttachments = true;
      }
      if (hasAttachments) continue;
      const res = await this.#store
        .deleteEmptyLegacyThread(candidate.id)
        .catch(() => ({ deleted: false }));
      if (res.deleted) {
        deletedIds.push(candidate.id);
      }
    }
    return deletedIds;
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
      let conn = connCache.get(t.workspaceConnectionId);
      if (conn === undefined) {
        conn = this.#connectionRegistry
          ? (this.#connectionRegistry.getConnection(t.workspaceConnectionId) ??
            null)
          : await this.#store.getConnection(t.workspaceConnectionId);
        connCache.set(t.workspaceConnectionId, conn);
      }
      if (this.#connectionRegistry && (!conn || conn.status === "revoked")) {
        continue;
      }
      if (!binding) {
        visible.push(t);
        continue;
      }
      if (
        conn &&
        (conn.status === "revoked" ||
          !binding.memberId ||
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

  async getThreadSnapshot(
    threadId: string,
    options?: { readonly messageLimit?: number },
  ): Promise<ThreadSnapshot> {
    return this.#enqueueThread(threadId, async () => {
      let snapshot: ThreadSnapshot;
      try {
        snapshot = await this.#store.getThreadSnapshot(threadId, options);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("PAYLOAD_TOO_LARGE:")) {
          throw new SidecarRpcError("PAYLOAD_TOO_LARGE", err.message);
        }
        throw err;
      }
      await this.#assertThreadPrincipalAccess(
        threadId,
        snapshot.thread.workspaceConnectionId,
      );
      return snapshot;
    });
  }

  async getMessages(params: {
    readonly threadId: string;
    readonly beforeSeq: number;
    readonly limit?: number;
  }): Promise<ThreadGetMessagesResult> {
    return this.#enqueueThread(params.threadId, async () => {
      const thread = await this.#store.getThread(params.threadId);
      if (!thread) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Thread not found: ${params.threadId}`,
        );
      }
      await this.#assertThreadPrincipalAccess(
        params.threadId,
        thread.workspaceConnectionId,
      );
      try {
        return await this.#store.getMessages(params);
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("PAYLOAD_TOO_LARGE:")) {
          throw new SidecarRpcError("PAYLOAD_TOO_LARGE", err.message);
        }
        throw err;
      }
    });
  }

  async getEvents(params: {
    readonly threadId: string;
    readonly afterSeq: number;
    readonly limit?: number;
  }): Promise<ThreadGetEventsResult> {
    return this.#enqueueThread(params.threadId, async () => {
      const thread = await this.#store.getThread(params.threadId);
      if (!thread) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Thread not found: ${params.threadId}`,
        );
      }
      await this.#assertThreadPrincipalAccess(
        params.threadId,
        thread.workspaceConnectionId,
      );
      try {
        return await this.#store.listThreadEventsAfter(
          params.threadId,
          params.afterSeq,
          params.limit,
        );
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("PAYLOAD_TOO_LARGE:")) {
          throw new SidecarRpcError("PAYLOAD_TOO_LARGE", err.message);
        }
        throw err;
      }
    });
  }

  async getMessageBlob(params: {
    readonly threadId: string;
    readonly messageId: string;
    readonly field?: "text" | "reasoning";
    readonly offset?: number;
    readonly maxBytes?: number;
  }): Promise<ThreadGetMessageBlobResult> {
    return this.#enqueueThread(params.threadId, async () => {
      const thread = await this.#store.getThread(params.threadId);
      if (!thread) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Thread not found: ${params.threadId}`,
        );
      }
      await this.#assertThreadPrincipalAccess(
        params.threadId,
        thread.workspaceConnectionId,
      );
      try {
        return await this.#store.getMessageBlob(
          params.threadId,
          params.messageId,
          {
            ...(params.field !== undefined ? { field: params.field } : {}),
            ...(params.offset !== undefined ? { offset: params.offset } : {}),
            ...(params.maxBytes !== undefined
              ? { maxBytes: params.maxBytes }
              : {}),
          },
        );
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("PAYLOAD_TOO_LARGE:")) {
          throw new SidecarRpcError("PAYLOAD_TOO_LARGE", err.message);
        }
        throw err;
      }
    });
  }

  async subscribeWorkspace(params: {
    readonly workspaceConnectionId: string;
    readonly subscriptionId?: string;
  }): Promise<WorkspaceSubscribeResult> {
    const wsId = params.workspaceConnectionId;
    const initialConn = this.#connectionRegistry?.getConnection(wsId) ?? null;
    if (this.#connectionRegistry) {
      if (!initialConn || initialConn.status === "revoked") {
        throw new SidecarRpcError(
          "WORKSPACE_REVOKED",
          `Workspace connection '${wsId}' is not available`,
        );
      }
    }
    const subscriptionId = params.subscriptionId ?? `wsub-${randomUUID()}`;
    let subs = this.#workspaceSubscriptions.get(wsId);
    if (!subs) {
      subs = new Set();
      this.#workspaceSubscriptions.set(wsId, subs);
    }
    subs.add(subscriptionId);
    const epoch = (this.#workspaceEpochs.get(wsId) ?? 0) + 1;
    this.#workspaceEpochs.set(wsId, epoch);
    const threads = await this.listThreads({ workspaceConnectionId: wsId });

    // Revalidate connection principal & liveness after async listThreads
    const activeSubs = this.#workspaceSubscriptions.get(wsId);
    if (this.#connectionRegistry) {
      const latestConn = this.#connectionRegistry.getConnection(wsId);
      if (!latestConn || latestConn.status === "revoked") {
        activeSubs?.delete(subscriptionId);
        if (activeSubs?.size === 0) {
          this.#workspaceSubscriptions.delete(wsId);
        }
        throw new SidecarRpcError(
          "WORKSPACE_REVOKED",
          `Workspace connection '${wsId}' was revoked during subscribe`,
        );
      }
      if (
        initialConn &&
        (latestConn.memberId !== initialConn.memberId ||
          latestConn.installationId !== initialConn.installationId ||
          latestConn.generation !== initialConn.generation)
      ) {
        activeSubs?.delete(subscriptionId);
        if (activeSubs?.size === 0) {
          this.#workspaceSubscriptions.delete(wsId);
        }
        throw new SidecarRpcError(
          "PRINCIPAL_MISMATCH",
          `Workspace connection '${wsId}' principal changed during subscribe`,
        );
      }
    }
    if (this.#closed || !activeSubs?.has(subscriptionId)) {
      throw new SidecarRpcError(
        "WORKSPACE_REVOKED",
        `Workspace subscription '${subscriptionId}' was cancelled`,
      );
    }
    return { subscriptionId, epoch, threads };
  }

  async unsubscribeWorkspace(params: {
    readonly workspaceConnectionId: string;
    readonly subscriptionId?: string;
  }): Promise<{ readonly ok: true }> {
    const subs = this.#workspaceSubscriptions.get(params.workspaceConnectionId);
    if (subs) {
      if (params.subscriptionId) {
        subs.delete(params.subscriptionId);
        if (subs.size === 0) {
          this.#workspaceSubscriptions.delete(params.workspaceConnectionId);
        }
      } else {
        this.#workspaceSubscriptions.delete(params.workspaceConnectionId);
      }
    }
    return { ok: true as const };
  }

  async #validateAndResolveThreadEnvironment(params: {
    readonly mode: "create" | "update";
    readonly providerId: string;
    readonly environmentKind?: EnvironmentKind | undefined;
    readonly capabilityProfile?: CapabilityProfile | undefined;
    readonly localApprovalMode?: LocalApprovalMode | undefined;
    readonly executionPolicy?: ExecutionPolicy | undefined;
    readonly confirmEscalation?: boolean | undefined;
    readonly existing?: {
      readonly capabilityProfile: CapabilityProfile;
      readonly localApprovalMode?: LocalApprovalMode | undefined;
      readonly folderChanged: boolean;
      readonly environmentKindChanged: boolean;
    };
  }): Promise<{
    readonly environmentKind: EnvironmentKind;
    readonly capabilityProfile: CapabilityProfile;
    readonly localApprovalMode: LocalApprovalMode;
    readonly executionPolicy: ExecutionPolicy;
  }> {
    if (
      params.confirmEscalation !== undefined &&
      typeof params.confirmEscalation !== "boolean"
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "confirmEscalation must be a boolean",
      );
    }

    const environmentKind: EnvironmentKind =
      params.environmentKind ?? "workspace-only";
    const explicitApprovalMode =
      params.localApprovalMode ?? params.executionPolicy?.localApprovalMode;
    const explicitProfile =
      params.executionPolicy?.capabilityProfile ?? params.capabilityProfile;

    let capabilityProfile: CapabilityProfile;
    let localApprovalMode: LocalApprovalMode;
    if (explicitProfile !== undefined) {
      capabilityProfile = explicitProfile;
      if (!isValidProfileEnvironmentPair(capabilityProfile, environmentKind)) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          `Invalid capabilityProfile '${capabilityProfile}' for environmentKind '${environmentKind}'`,
        );
      }
      localApprovalMode = explicitApprovalMode ?? "standard";
      if (
        (capabilityProfile === "business" ||
          capabilityProfile === "folder-read") &&
        localApprovalMode !== "standard"
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          `Invalid localApprovalMode '${localApprovalMode}' for capabilityProfile '${capabilityProfile}'`,
        );
      }
      if (
        capabilityProfile === "folder-write" &&
        localApprovalMode === "full-access"
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          `Invalid localApprovalMode '${localApprovalMode}' for capabilityProfile '${capabilityProfile}'`,
        );
      }
    } else {
      if (
        environmentKind === "workspace-only" &&
        explicitApprovalMode !== undefined &&
        explicitApprovalMode !== "standard"
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          `Invalid localApprovalMode '${explicitApprovalMode}' for environmentKind 'workspace-only'`,
        );
      }
      const resolved = resolveEffectiveLocalApprovalMode(
        environmentKind,
        explicitApprovalMode,
      );
      capabilityProfile = resolved.capabilityProfile;
      localApprovalMode = resolved.localApprovalMode;
    }

    const nonInteractivePresets = new Set(["script", "ollama", "openclaw"]);
    if (
      !nonInteractivePresets.has(params.providerId) ||
      this.#drivers.has(params.providerId)
    ) {
      const driver = this.#getDriverOrThrow(params.providerId);
      if (!driver.capabilities.supportedProfiles.includes(capabilityProfile)) {
        throw new SidecarRpcError(
          "UNSUPPORTED_PROFILE",
          `Provider '${params.providerId}' does not support capability profile '${capabilityProfile}'`,
        );
      }
      const supportedModes =
        driver.capabilities.supportedApprovalModes ??
        deriveDefaultSupportedApprovalModes(driver.capabilities.supportedProfiles);
      if (!supportedModes.includes(localApprovalMode)) {
        throw new SidecarRpcError(
          "UNSUPPORTED_PROFILE",
          `Provider '${params.providerId}' does not support localApprovalMode '${localApprovalMode}'`,
        );
      }
    }

    const basePolicy: ExecutionPolicy = params.executionPolicy
      ? {
          ...params.executionPolicy,
          capabilityProfile,
          localApprovalMode,
        }
      : {
          workspaceAuthority: DEFAULT_WORKSPACE_AUTHORITY,
          capabilityProfile,
          localApprovalMode,
        };
    const executionPolicy: ExecutionPolicy = this.#clampCallerPolicy
      ? clampExecutionPolicy(basePolicy, capabilityProfile)
      : basePolicy;

    if (params.mode === "create") {
      if (
        (capabilityProfile !== "business" ||
          localApprovalMode === "full-access") &&
        params.confirmEscalation !== true
      ) {
        throw new SidecarRpcError(
          "ESCALATION_CONFIRMATION_REQUIRED",
          "Explicit user confirmation is required to create a thread with local folder, execution, or full-access capabilities",
        );
      }
    } else if (params.existing) {
      const currentRank =
        CAPABILITY_PROFILE_RANK[params.existing.capabilityProfile];
      const nextRank = CAPABILITY_PROFILE_RANK[capabilityProfile];
      const currentApprovalRank =
        LOCAL_APPROVAL_MODE_RANK[
          params.existing.localApprovalMode ?? "standard"
        ];
      const nextApprovalRank = LOCAL_APPROVAL_MODE_RANK[localApprovalMode];
      if (
        (nextRank > currentRank ||
          nextApprovalRank > currentApprovalRank ||
          params.existing.folderChanged ||
          (params.existing.environmentKindChanged &&
            environmentKind !== "workspace-only")) &&
        params.confirmEscalation !== true
      ) {
        throw new SidecarRpcError(
          "ESCALATION_CONFIRMATION_REQUIRED",
          "Explicit user confirmation is required to widen capability profile, elevate localApprovalMode, change environment, or switch folder",
        );
      }
    }

    return {
      environmentKind,
      capabilityProfile,
      localApprovalMode,
      executionPolicy,
    };
  }

  async #prepareThreadEnvironmentConfig(params: {
    readonly threadId: string;
    readonly capabilityProfile: CapabilityProfile;
    readonly environmentKind: EnvironmentKind;
    readonly providerId: string;
    readonly model?: string | null | undefined;
    readonly environmentConfig?: Record<string, unknown> | undefined;
  }): Promise<{
    readonly envConfig: Record<string, unknown>;
    readonly createdWorktreeInfo: {
      repoRoot: string;
      worktreePath: string;
      branchName: string | null;
    } | null;
  }> {
    const envConfig: Record<string, unknown> = {
      ...(params.environmentConfig ?? {}),
      providerId: params.providerId,
      ...(params.model !== undefined ? { model: params.model } : {}),
    };

    let createdWorktreeInfo: {
      repoRoot: string;
      worktreePath: string;
      branchName: string | null;
    } | null = null;

    if (params.environmentKind === "granted-folder") {
      const resolvedCwd = this.#resolveSessionCwd(
        params.threadId,
        "granted-folder",
        envConfig,
      );
      const probe = await inspectGitRepository(
        resolvedCwd,
        this.#grantedFolders,
        {
          allowOutsideRepoAsNonGit: true,
          includeStatus: params.capabilityProfile === "code-execution",
        },
      );
      envConfig["cwd"] = resolvedCwd;
      envConfig["isGitRepo"] = probe.isGitRepo;
      if (probe.repoRoot) {
        envConfig["repoRoot"] = probe.repoRoot;
      } else {
        delete envConfig["repoRoot"];
      }
    } else if (params.environmentKind === "git-worktree") {
      const rawRepo =
        typeof envConfig["repoDir"] === "string" && envConfig["repoDir"].trim()
          ? envConfig["repoDir"].trim()
          : typeof envConfig["cwd"] === "string"
            ? envConfig["cwd"].trim()
            : "";
      const repoInfo = await inspectGitRepository(rawRepo, this.#grantedFolders);
      if (!repoInfo.isGitRepo || !repoInfo.repoRoot) {
        throw new SidecarRpcError(
          "NOT_A_GIT_REPO",
          "Selected folder is not inside a Git repository",
        );
      }

      if (
        envConfig["createWorktree"] === false &&
        typeof envConfig["worktreePath"] === "string" &&
        envConfig["worktreePath"].trim()
      ) {
        const wtCheck = await inspectGrantedWorktree({
          repoDir: repoInfo.repoRoot,
          worktreePath: envConfig["worktreePath"].trim(),
          appDataDir: this.#appDataDir,
          threadId: params.threadId,
          grantedFolders: this.#grantedFolders,
        });
        if (!wtCheck.owned || !wtCheck.exists) {
          throw new PolicyError(
            "WORKTREE_NOT_OWNED",
            wtCheck.warnings[0] ??
              "Provided worktreePath is not a valid worktree of repoDir",
          );
        }
        envConfig["repoDir"] = repoInfo.repoRoot;
        envConfig["cwd"] = wtCheck.worktreePath;
        envConfig["branchName"] = wtCheck.branchName;
        envConfig["managedWorktree"] = false;
        envConfig["isGitRepo"] = true;
      } else {
        const branchName =
          typeof envConfig["branchName"] === "string" &&
          envConfig["branchName"].trim()
            ? envConfig["branchName"].trim()
            : `oe/${params.threadId}`;
        const baseRef =
          typeof envConfig["baseRef"] === "string" && envConfig["baseRef"].trim()
            ? envConfig["baseRef"].trim()
            : undefined;
        const customWorktreePath =
          typeof envConfig["worktreePath"] === "string" &&
          envConfig["worktreePath"].trim()
            ? envConfig["worktreePath"].trim()
            : undefined;

        const created = await createGrantedWorktree({
          repoDir: repoInfo.repoRoot,
          ...(customWorktreePath ? { worktreePath: customWorktreePath } : {}),
          branchName,
          ...(baseRef ? { baseRef } : {}),
          appDataDir: this.#appDataDir,
          threadId: params.threadId,
          grantedFolders: this.#grantedFolders,
        });
        createdWorktreeInfo = {
          repoRoot: created.repoRoot,
          worktreePath: created.worktreePath,
          branchName: created.branchName,
        };
        envConfig["repoDir"] = created.repoRoot;
        envConfig["cwd"] = created.worktreePath;
        envConfig["branchName"] = created.branchName;
        envConfig["baseRef"] = created.baseRef;
        envConfig["managedWorktree"] = !customWorktreePath;
        envConfig["isGitRepo"] = true;
        delete envConfig["worktreeRemovedAt"];
      }
    }

    return { envConfig, createdWorktreeInfo };
  }

  async createThread(params: {
    readonly id?: string;
    readonly title?: string;
    readonly workspaceConnectionId: string;
    readonly providerId?: string;
    readonly model?: string | null;
    readonly capabilityProfile?: CapabilityProfile;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly executionPolicy?: ExecutionPolicy;
    readonly environmentKind?: EnvironmentKind;
    readonly environmentConfig?: Record<string, unknown>;
    readonly confirmEscalation?: boolean;
    readonly originKind?: string;
    readonly originRef?: string | null;
  }): Promise<{ thread: ThreadSummary; snapshot: ThreadSnapshot }> {
    const id = assertSafePathSegment(
      params.id ?? `th-${randomUUID()}`,
      "threadId",
    );
    const providerId = params.providerId ?? this.#defaultProviderId;
    const resolvedEnv = await this.#validateAndResolveThreadEnvironment({
      mode: "create",
      providerId,
      environmentKind: params.environmentKind,
      capabilityProfile: params.capabilityProfile,
      localApprovalMode: params.localApprovalMode,
      executionPolicy: params.executionPolicy,
      confirmEscalation: params.confirmEscalation,
    });

    const { envConfig, createdWorktreeInfo } =
      await this.#prepareThreadEnvironmentConfig({
        threadId: id,
        capabilityProfile: resolvedEnv.capabilityProfile,
        environmentKind: resolvedEnv.environmentKind,
        providerId,
        model: params.model,
        environmentConfig: params.environmentConfig,
      });

    const connection = await this.#getConnectionForWorkspace(
      params.workspaceConnectionId,
    );
    this.#threadConnections.set(id, params.workspaceConnectionId);

    return this.#enqueueThread(id, async () => {
      try {
        const created = await this.#store.createThread({
          id,
          title: params.title?.trim() || "New thread",
          workspaceConnectionId: params.workspaceConnectionId,
          executionPolicy: resolvedEnv.executionPolicy,
          environmentKind: resolvedEnv.environmentKind,
          environmentConfig: envConfig,
          originKind: params.originKind ?? "user",
          originRef: params.originRef ?? null,
          connection,
        });
        this.#emitThreadEvent(created.event);
        const snapshot = await this.#store.getThreadSnapshot(id);
        this.#notifyWorkspaceThreadSummary(snapshot.thread);
        return { thread: snapshot.thread, snapshot };
      } catch (err) {
        if (createdWorktreeInfo) {
          await removeGrantedWorktree({
            repoDir: createdWorktreeInfo.repoRoot,
            worktreePath: createdWorktreeInfo.worktreePath,
            appDataDir: this.#appDataDir,
            threadId: id,
            grantedFolders: this.#grantedFolders,
            force: true,
          }).catch(() => {});
        }
        throw err;
      }
    });
  }

  async createAndSend(params: CreateAndSendInput): Promise<CreateAndSendResult> {
    if (this.#closed) {
      throw new Error("ThreadHost is closed");
    }
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    if (this.#connectionRegistry && conn.status !== "connected") {
      throw new SidecarRpcError(
        "UNAUTHENTICATED",
        `Workspace connection '${params.workspaceConnectionId}' is ${conn.status}`,
      );
    }
    if (typeof params.text !== "string" || !params.text.trim()) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "Message text cannot be empty",
      );
    }
    const clientRequestId = assertSafePathSegment(
      params.clientRequestId,
      "clientRequestId",
    );

    const dedupeKey = `${params.workspaceConnectionId}:${conn.memberId}:${clientRequestId}`;
    const prev = this.#createAndSendChains.get(dedupeKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() =>
        this.#createAndSendSerialized(params, conn, clientRequestId),
      );
    this.#createAndSendChains.set(dedupeKey, next);
    try {
      return await next;
    } finally {
      if (this.#createAndSendChains.get(dedupeKey) === next) {
        this.#createAndSendChains.delete(dedupeKey);
      }
    }
  }

  async #createAndSendSerialized(
    params: CreateAndSendInput,
    conn: WorkspaceConnection,
    clientRequestId: string,
  ): Promise<CreateAndSendResult> {
    const existing = await this.#store.findThreadByClientRequestId(
      params.workspaceConnectionId,
      clientRequestId,
      conn.memberId,
    );
    if (existing) {
      await this.#assertThreadPrincipalAccess(
        existing.id,
        params.workspaceConnectionId,
      );
      const snapshot = await this.#store.getThreadSnapshot(existing.id);
      const firstTurn = snapshot.turns[0] ?? null;
      const acceptedPage = await this.#store.listThreadEventsAfter(
        existing.id,
        0,
        10,
      );
      const acceptedEv = acceptedPage.events.find(
        (e) => e.kind === "turn_accepted",
      );
      return {
        thread: snapshot.thread,
        snapshot,
        sendResult: {
          threadId: existing.id,
          turnId: firstTurn?.id ?? null,
          acceptedSeq: acceptedEv?.seq ?? snapshot.lastSeq,
          queued: false,
          clientRequestId,
        },
        idempotentHit: true,
      };
    }

    const providerId = params.providerId ?? this.#defaultProviderId;
    const resolvedEnv = await this.#validateAndResolveThreadEnvironment({
      mode: "create",
      providerId,
      environmentKind: params.environmentKind,
      capabilityProfile: params.capabilityProfile,
      localApprovalMode: params.localApprovalMode,
      executionPolicy: params.executionPolicy,
      confirmEscalation: params.confirmEscalation,
    });
    const driver = this.#getDriverOrThrow(providerId);

    const threadId = `th-${randomUUID()}`;
    const turnId = `turn-${randomUUID()}`;
    const userMessageId = `msg-${randomUUID()}`;

    const requestedAttachments = params.attachments ?? [];
    if (requestedAttachments.length > MAX_ATTACHMENTS_PER_THREAD_TURN) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        `Too many attachments (max ${MAX_ATTACHMENTS_PER_THREAD_TURN} per turn)`,
      );
    }

    let promotedAttachments: ThreadAttachment[] = [];
    let createdScratchDir = false;
    let createdWorktreeInfo: {
      repoRoot: string;
      worktreePath: string;
      branchName: string | null;
    } | null = null;

    const cleanupCreatedResources = async (): Promise<void> => {
      if (createdScratchDir) {
        try {
          const realScratchBase = this.#assertVerifiedScratchBase(false);
          if (realScratchBase) {
            const safeThreadScratch = path.join(
              realScratchBase,
              toSafeThreadScratchDirName(threadId),
            );
            this.#safeRemoveSubtree(safeThreadScratch);
          }
        } catch {
          // ignore
        }
      }
      if (createdWorktreeInfo) {
        await removeGrantedWorktree({
          repoDir: createdWorktreeInfo.repoRoot,
          worktreePath: createdWorktreeInfo.worktreePath,
          appDataDir: this.#appDataDir,
          threadId,
          grantedFolders: this.#grantedFolders,
          force: true,
        }).catch(() => {});
        if (createdWorktreeInfo.branchName) {
          await runGitCommand(
            createdWorktreeInfo.repoRoot,
            ["branch", "-D", createdWorktreeInfo.branchName],
            { allowedRoots: this.#grantedFolders },
          ).catch(() => {});
        }
      }
      this.#threadConnections.delete(threadId);
    };

    if (requestedAttachments.length > 0) {
      if (typeof params.draftId !== "string" || !params.draftId.trim()) {
        throw new SidecarRpcError(
          "INVALID_ATTACHMENT",
          "draftId is required when submitting draft attachments",
        );
      }
      const verifiedDraftDir = this.#assertVerifiedDraftAttachmentsDir(
        params.workspaceConnectionId,
        conn,
        params.draftId,
        false,
      );
      if (!verifiedDraftDir) {
        throw new SidecarRpcError(
          "INVALID_ATTACHMENT",
          "Draft attachments directory does not exist",
        );
      }
      const targetDir = this.#assertVerifiedThreadAttachmentsDir(threadId, true);
      if (!targetDir) {
        throw new SidecarRpcError(
          "INVALID_ATTACHMENT",
          "Failed to initialize thread attachments directory",
        );
      }
      createdScratchDir = true;
      try {
        for (const att of requestedAttachments) {
          if (
            !att ||
            typeof att.id !== "string" ||
            !att.id.trim() ||
            typeof att.name !== "string" ||
            !att.name.trim() ||
            typeof att.path !== "string" ||
            !att.path.trim()
          ) {
            throw new SidecarRpcError(
              "INVALID_ATTACHMENT",
              "Attachment must include id, name, and path",
            );
          }
          const safeAttId = assertSafePathSegment(att.id.trim(), "attachmentId");
          const mimeType =
            typeof att.mimeType === "string"
              ? att.mimeType.trim().toLowerCase()
              : "";
          if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(mimeType)) {
            throw new SidecarRpcError(
              "INVALID_ATTACHMENT",
              `Disallowed attachment mimeType: "${String(att.mimeType)}"`,
            );
          }
          const safeName = sanitizeAttachmentFilename(att.name, mimeType);
          const srcRealPath = assertContainedAttachmentPath(
            verifiedDraftDir,
            att.path,
          );
          const srcBytes = fs.readFileSync(srcRealPath);
          if (srcBytes.byteLength === 0) {
            throw new SidecarRpcError(
              "INVALID_ATTACHMENT",
              "Attachment payload cannot be empty",
            );
          }
          if (srcBytes.byteLength > MAX_ATTACHMENT_BYTES) {
            throw new SidecarRpcError(
              "ATTACHMENT_TOO_LARGE",
              `Attachment exceeds ${MAX_ATTACHMENT_BYTES} bytes`,
            );
          }
          const destPath = path.join(targetDir, `${safeAttId}-${safeName}`);
          fs.writeFileSync(destPath, srcBytes, { mode: 0o600, flag: "wx" });
          if (process.platform !== "win32") {
            try {
              fs.chmodSync(destPath, 0o600);
            } catch {
              // ignore if unsupported
            }
          }
          const destRealPath = assertContainedAttachmentPath(targetDir, destPath);
          promotedAttachments.push({
            id: safeAttId,
            name: safeName,
            mimeType,
            byteLen: srcBytes.byteLength,
            path: destRealPath,
          });
        }
      } catch (err) {
        await cleanupCreatedResources();
        throw err;
      }
    }

    let envConfig: Record<string, unknown>;
    try {
      const prepared = await this.#prepareThreadEnvironmentConfig({
        threadId,
        capabilityProfile: resolvedEnv.capabilityProfile,
        environmentKind: resolvedEnv.environmentKind,
        providerId,
        model: params.model,
        environmentConfig: params.environmentConfig,
      });
      envConfig = prepared.envConfig;
      createdWorktreeInfo = prepared.createdWorktreeInfo;
    } catch (err) {
      await cleanupCreatedResources();
      throw err;
    }

    this.#threadConnections.set(threadId, params.workspaceConnectionId);

    return this.#enqueueThread(threadId, async () => {
      let created: Awaited<
        ReturnType<ThreadStore["createThreadAndAcceptTurn"]>
      >;
      try {
        created = await this.#store.createThreadAndAcceptTurn({
          id: threadId,
          turnId,
          userMessageId,
          ...(params.title !== undefined ? { title: params.title } : {}),
          workspaceConnectionId: params.workspaceConnectionId,
          executionPolicy: resolvedEnv.executionPolicy,
          environmentKind: resolvedEnv.environmentKind,
          environmentConfig: envConfig,
          originKind: params.originKind ?? "user",
          originRef: params.originRef ?? null,
          connection: conn,
          memberId: conn.memberId,
          ...(params.draftId ? { draftId: params.draftId } : {}),
          clearComposeDraft: true,
          text: params.text,
          attachments: promotedAttachments,
          providerSessionId: null,
          principalKind: "human",
          triggerKind: "user_message",
          providerId,
          ...(params.model !== undefined ? { model: params.model } : {}),
          ...(params.effort !== undefined ? { effort: params.effort } : {}),
          clientRequestId,
        });
      } catch (err) {
        await cleanupCreatedResources();
        throw err;
      }

      if (created.idempotentHit) {
        await cleanupCreatedResources();
        await this.#assertThreadPrincipalAccess(
          created.thread.id,
          params.workspaceConnectionId,
        );
        const snapshot = await this.#store.getThreadSnapshot(created.thread.id);
        return {
          thread: snapshot.thread,
          snapshot,
          sendResult: {
            threadId: created.thread.id,
            turnId: created.turn.id,
            acceptedSeq: created.event.seq,
            queued: false,
            clientRequestId,
          },
          idempotentHit: true,
        };
      }

      if (params.draftId) {
        try {
          const draftDir = this.#assertVerifiedDraftAttachmentsDir(
            params.workspaceConnectionId,
            conn,
            params.draftId,
            false,
          );
          if (draftDir) {
            this.#safeRemoveSubtree(draftDir);
          }
        } catch {
          // Best-effort draft disk cleanup after atomic promotion
        }
      }

      try {
        const existingDefaults = await this.#store.getComposerDefaults(
          params.workspaceConnectionId,
          conn.memberId,
          conn.generation,
        );
        const prevOptIn = Boolean(existingDefaults?.autoAcceptEditsOptIn);
        const nextAutoAcceptOptIn =
          resolvedEnv.environmentKind === "workspace-only"
            ? false
            : resolvedEnv.localApprovalMode === "standard"
              ? false
              : prevOptIn;
        const nextDefaultMode: "standard" | "accept-edits" =
          nextAutoAcceptOptIn &&
          (resolvedEnv.localApprovalMode === "accept-edits" ||
            resolvedEnv.localApprovalMode === "full-access")
            ? "accept-edits"
            : "standard";
        const defaultFolderPath =
          resolvedEnv.environmentKind === "git-worktree"
            ? typeof envConfig["repoDir"] === "string"
              ? envConfig["repoDir"]
              : null
            : resolvedEnv.environmentKind === "granted-folder"
              ? typeof envConfig["cwd"] === "string"
                ? envConfig["cwd"]
                : null
              : null;
        await this.#store.setComposerDefaults({
          workspaceConnectionId: params.workspaceConnectionId,
          memberId: conn.memberId,
          connectionGeneration: conn.generation,
          providerId,
          ...(params.model !== undefined ? { model: params.model } : {}),
          ...(params.effort !== undefined ? { effort: params.effort } : {}),
          environmentKind: resolvedEnv.environmentKind,
          folderPath: defaultFolderPath,
          preferWorktree: resolvedEnv.environmentKind === "git-worktree",
          localApprovalMode: nextDefaultMode,
          autoAcceptEditsOptIn: nextAutoAcceptOptIn,
        });
      } catch {
        // Best-effort defaults update
      }

      const abortController = new AbortController();
      this.#markTurnActive(
        created.turn.id,
        created.thread.id,
        null,
        abortController,
      );
      this.#emitThreadEvent(created.threadCreatedEvent);
      for (const ev of created.updatedThreadEvents) {
        this.#emitThreadEvent(ev);
      }
      this.#emitThreadEvent(created.event);

      const snapshot = await this.#store.getThreadSnapshot(created.thread.id);
      this.#notifyWorkspaceThreadSummary(snapshot.thread);

      const resolvedModel =
        params.model !== undefined ? params.model : snapshot.thread.model;
      const resolvedEffort =
        params.effort !== undefined
          ? params.effort
          : (snapshot.thread.effort ?? null);
      void this.#launchTurnAsync({
        thread: snapshot.thread,
        providerSessions: snapshot.providerSessions,
        resumeMessages: snapshot.messages,
        driver,
        providerId,
        model: resolvedModel,
        effort: resolvedEffort,
        prompt: params.text,
        attachments: promotedAttachments,
        capabilityProfile: resolvedEnv.capabilityProfile,
        executionPolicy: resolvedEnv.executionPolicy,
        turnId: created.turn.id,
        principalKind: "human",
        triggerKind: "user_message",
        memberId: conn.memberId,
        connectionGeneration: conn.generation,
        abortController,
      });

      return {
        thread: snapshot.thread,
        snapshot,
        sendResult: {
          threadId: created.thread.id,
          turnId: created.turn.id,
          acceptedSeq: created.event.seq,
          queued: false,
          clientRequestId,
        },
        idempotentHit: false,
      };
    });
  }

  async getComposeDraft(workspaceConnectionId: string): Promise<{
    readonly draft: ComposeDraftState | null;
  }> {
    const conn = await this.#requireActiveDraftConnection(workspaceConnectionId);
    const draft = await this.#store.getComposeDraft(
      workspaceConnectionId,
      conn.memberId,
      conn.generation,
    );
    return { draft };
  }

  async setComposeDraft(params: {
    readonly workspaceConnectionId: string;
    readonly draftId: string;
    readonly text?: string;
    readonly attachments?: readonly ThreadAttachment[];
    readonly providerId?: string | null;
    readonly model?: string | null;
    readonly effort?: string | null;
    readonly environmentKind?: EnvironmentKind;
    readonly folderPath?: string | null;
    readonly useWorktree?: boolean;
    readonly localApprovalMode?: LocalApprovalMode;
  }): Promise<{ readonly draft: ComposeDraftState }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const safeDraftId = assertSafePathSegment(params.draftId, "draftId");
    const draft = await this.#store.setComposeDraft({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      connectionGeneration: conn.generation,
      draftId: safeDraftId,
      ...(params.text !== undefined ? { text: params.text } : {}),
      ...(params.attachments !== undefined
        ? { attachments: params.attachments }
        : {}),
      ...(params.providerId !== undefined
        ? { providerId: params.providerId }
        : {}),
      ...(params.model !== undefined ? { model: params.model } : {}),
      ...(params.effort !== undefined ? { effort: params.effort } : {}),
      ...(params.environmentKind !== undefined
        ? { environmentKind: params.environmentKind }
        : {}),
      ...(params.folderPath !== undefined
        ? { folderPath: params.folderPath }
        : {}),
      ...(params.useWorktree !== undefined
        ? { useWorktree: params.useWorktree }
        : {}),
      ...(params.localApprovalMode !== undefined
        ? { localApprovalMode: params.localApprovalMode }
        : {}),
    });
    return { draft };
  }

  async stageDraftAttachment(params: {
    readonly workspaceConnectionId: string;
    readonly draftId: string;
    readonly name: string;
    readonly mimeType: string;
    readonly dataBase64: string;
  }): Promise<{ readonly draftId: string; readonly attachment: ThreadAttachment }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const safeDraftId = assertSafePathSegment(params.draftId, "draftId");
    const mimeType =
      typeof params.mimeType === "string"
        ? params.mimeType.trim().toLowerCase()
        : "";
    if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(mimeType)) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        `Unsupported attachment mimeType: "${String(params.mimeType)}"`,
      );
    }
    if (typeof params.dataBase64 !== "string") {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        "Attachment dataBase64 must be a string",
      );
    }
    if (params.dataBase64.length > MAX_ATTACHMENT_BASE64_CHARS) {
      throw new SidecarRpcError(
        "ATTACHMENT_TOO_LARGE",
        `Encoded attachment exceeds max ${MAX_ATTACHMENT_BASE64_CHARS} base64 chars`,
      );
    }
    const cleanedBase64 = params.dataBase64.replace(/\s+/g, "");
    if (
      cleanedBase64.length === 0 ||
      cleanedBase64.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(cleanedBase64)
    ) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        "Attachment dataBase64 is not valid base64",
      );
    }
    const decoded = Buffer.from(cleanedBase64, "base64");
    if (decoded.byteLength === 0) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        "Attachment payload cannot be empty",
      );
    }
    if (decoded.byteLength > MAX_ATTACHMENT_BYTES) {
      throw new SidecarRpcError(
        "ATTACHMENT_TOO_LARGE",
        `Attachment exceeds maximum size of ${MAX_ATTACHMENT_BYTES} bytes`,
      );
    }

    const draftDir = this.#assertVerifiedDraftAttachmentsDir(
      params.workspaceConnectionId,
      conn,
      safeDraftId,
      true,
    );
    if (!draftDir) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        "Failed to initialize draft attachments directory",
      );
    }
    const existingFiles = fs
      .readdirSync(draftDir, { withFileTypes: true })
      .filter((e) => !e.isDirectory());
    if (existingFiles.length >= MAX_ATTACHMENTS_PER_THREAD_TURN) {
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        `Too many staged draft attachments (max ${MAX_ATTACHMENTS_PER_THREAD_TURN})`,
      );
    }

    const attId = `att-${randomUUID()}`;
    const safeName = sanitizeAttachmentFilename(params.name, mimeType);
    const targetPath = path.join(draftDir, `${attId}-${safeName}`);
    fs.writeFileSync(targetPath, decoded, { mode: 0o600, flag: "wx" });
    const targetStat = fs.lstatSync(targetPath);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      fs.unlinkSync(targetPath);
      throw new SidecarRpcError(
        "INVALID_ATTACHMENT",
        "Attachment file must be a regular non-symlink file",
      );
    }
    if (process.platform !== "win32") {
      try {
        fs.chmodSync(targetPath, 0o600);
      } catch {
        // ignore if unsupported
      }
    }
    const realPath = assertContainedAttachmentPath(draftDir, targetPath);
    const attachment: ThreadAttachment = {
      id: attId,
      name: safeName,
      mimeType,
      byteLen: decoded.byteLength,
      path: realPath,
    };

    try {
      await this.#store.upsertComposeDraftAttachment({
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: conn.memberId,
        connectionGeneration: conn.generation,
        draftId: safeDraftId,
        attachment,
      });
    } catch (err) {
      try {
        fs.unlinkSync(realPath);
      } catch {
        // ignore
      }
      throw err;
    }

    return { draftId: safeDraftId, attachment };
  }

  async deleteDraftAttachment(params: {
    readonly workspaceConnectionId: string;
    readonly draftId: string;
    readonly attachmentId: string;
  }): Promise<{ readonly ok: true }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const safeDraftId = assertSafePathSegment(params.draftId, "draftId");
    const safeAttId = assertSafePathSegment(
      params.attachmentId,
      "attachmentId",
    );
    const realRoot = this.#assertVerifiedDraftAttachmentsDir(
      params.workspaceConnectionId,
      conn,
      safeDraftId,
      false,
    );
    if (realRoot) {
      const entries = fs.readdirSync(realRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (
          entry.name !== safeAttId &&
          !entry.name.startsWith(`${safeAttId}-`)
        ) {
          continue;
        }
        const candidate = path.join(realRoot, entry.name);
        const realFile = assertContainedAttachmentPath(realRoot, candidate);
        fs.unlinkSync(realFile);
      }
    }
    await this.#store.removeComposeDraftAttachment({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      draftId: safeDraftId,
      attachmentId: safeAttId,
    });
    return { ok: true as const };
  }

  async getComposerDefaults(workspaceConnectionId: string): Promise<{
    readonly defaults: RememberedComposerDefaults;
  }> {
    const conn = await this.#requireActiveDraftConnection(workspaceConnectionId);
    const stored = await this.#store.getComposerDefaults(
      workspaceConnectionId,
      conn.memberId,
      conn.generation,
    );
    if (!stored) {
      return {
        defaults: {
          workspaceConnectionId,
          memberId: conn.memberId,
          connectionGeneration: conn.generation,
          providerId: null,
          model: null,
          effort: null,
          environmentKind: "workspace-only",
          folderPath: null,
          preferWorktree: false,
          localApprovalMode: "standard",
          autoAcceptEditsOptIn: false,
          folderStaleReason: null,
          updatedAt: new Date().toISOString(),
        },
      };
    }

    if (stored.folderPath) {
      try {
        const verified = assertGrantedWorkingDir(
          stored.folderPath,
          this.#grantedFolders,
        );
        if (!fs.statSync(verified).isDirectory()) {
          throw new Error("Remembered folder path is no longer a directory");
        }
        return {
          defaults: {
            ...stored,
            folderPath: verified,
            localApprovalMode:
              stored.autoAcceptEditsOptIn &&
              stored.localApprovalMode === "accept-edits"
                ? "accept-edits"
                : "standard",
            folderStaleReason: null,
          },
        };
      } catch (err) {
        return {
          defaults: {
            ...stored,
            environmentKind: "workspace-only",
            folderPath: null,
            preferWorktree: false,
            localApprovalMode: "standard",
            autoAcceptEditsOptIn: false,
            folderStaleReason:
              err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    return {
      defaults: {
        ...stored,
        localApprovalMode:
          stored.environmentKind === "workspace-only"
            ? "standard"
            : stored.autoAcceptEditsOptIn &&
                stored.localApprovalMode === "accept-edits"
              ? "accept-edits"
              : "standard",
        folderStaleReason: null,
      },
    };
  }

  async setComposerDefaults(params: {
    readonly workspaceConnectionId: string;
    readonly providerId?: string | null;
    readonly model?: string | null;
    readonly effort?: string | null;
    readonly environmentKind?: EnvironmentKind;
    readonly folderPath?: string | null;
    readonly preferWorktree?: boolean;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly autoAcceptEditsOptIn?: boolean;
  }): Promise<{ readonly defaults: RememberedComposerDefaults }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    let verifiedFolderPath = params.folderPath;
    if (typeof params.folderPath === "string" && params.folderPath.trim()) {
      verifiedFolderPath = assertGrantedWorkingDir(
        params.folderPath,
        this.#grantedFolders,
      );
    } else if (typeof params.folderPath === "string") {
      verifiedFolderPath = null;
    }

    const shouldUpdateApprovalMode =
      params.environmentKind === "workspace-only" ||
      params.localApprovalMode !== undefined ||
      params.autoAcceptEditsOptIn !== undefined;
    let safeMode: "standard" | "accept-edits" | undefined;
    if (shouldUpdateApprovalMode) {
      if (params.environmentKind === "workspace-only") {
        safeMode = "standard";
      } else if (params.localApprovalMode === "full-access") {
        safeMode = "standard";
      } else if (params.localApprovalMode === "standard") {
        safeMode = "standard";
      } else if (params.localApprovalMode === "accept-edits") {
        safeMode =
          params.autoAcceptEditsOptIn === false ? "standard" : "accept-edits";
      } else {
        safeMode =
          params.autoAcceptEditsOptIn === false ? "standard" : undefined;
      }
    }

    const defaults = await this.#store.setComposerDefaults({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      connectionGeneration: conn.generation,
      ...(params.providerId !== undefined
        ? { providerId: params.providerId }
        : {}),
      ...(params.model !== undefined ? { model: params.model } : {}),
      ...(params.effort !== undefined ? { effort: params.effort } : {}),
      ...(params.environmentKind !== undefined
        ? { environmentKind: params.environmentKind }
        : {}),
      ...(verifiedFolderPath !== undefined
        ? { folderPath: verifiedFolderPath }
        : {}),
      ...(params.preferWorktree !== undefined
        ? { preferWorktree: params.preferWorktree }
        : {}),
      ...(safeMode !== undefined ? { localApprovalMode: safeMode } : {}),
      ...(params.environmentKind === "workspace-only"
        ? { autoAcceptEditsOptIn: false }
        : params.autoAcceptEditsOptIn !== undefined
          ? { autoAcceptEditsOptIn: params.autoAcceptEditsOptIn }
          : {}),
    });
    return { defaults };
  }

  async archiveThread(
    threadId: string,
    archived = true,
    options?: { readonly removeWorktree?: boolean },
  ): Promise<{
    thread: ThreadSummary;
    worktreeRemovalSkippedReason?: string;
    worktreeInspection?: WorktreeInspection;
  }> {
    if (
      options?.removeWorktree !== undefined &&
      typeof options.removeWorktree !== "boolean"
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "removeWorktree must be a boolean",
      );
    }
    return this.#enqueueThread(threadId, async () => {
      await this.#assertThreadPrincipalAccess(threadId);
      let worktreeRemovalSkippedReason: string | undefined;
      let worktreeInspection: WorktreeInspection | undefined;

      if (archived && options?.removeWorktree === true) {
        const snap = await this.#store.getTurnLifecycleState(threadId, {
          includeQueued: true,
        });
        const hasActiveOrQueued =
          snap.turns.some(
            (t) =>
              t.status === "accepted" ||
              t.status === "running" ||
              t.status === "waiting_interaction",
          ) || snap.queuedInputs.some((q) => q.status === "queued");

        if (hasActiveOrQueued) {
          worktreeRemovalSkippedReason = "active_or_queued_turn";
        } else if (
          snap.thread.environmentKind === "git-worktree" &&
          !snap.thread.environmentConfig["worktreeRemovedAt"]
        ) {
          const wtPath =
            typeof snap.thread.environmentConfig["cwd"] === "string"
              ? snap.thread.environmentConfig["cwd"]
              : "";
          const repoDir =
            typeof snap.thread.environmentConfig["repoDir"] === "string" &&
            snap.thread.environmentConfig["repoDir"].trim()
              ? snap.thread.environmentConfig["repoDir"]
              : wtPath;
          if (wtPath && repoDir) {
            const inspection = await inspectGrantedWorktree({
              repoDir,
              worktreePath: wtPath,
              appDataDir: this.#appDataDir,
              threadId,
              grantedFolders: this.#grantedFolders,
            });
            worktreeInspection = inspection;
            if (!inspection.safeToRemove) {
              worktreeRemovalSkippedReason = "dirty_or_unmerged";
            } else {
              await removeGrantedWorktree({
                repoDir,
                worktreePath: wtPath,
                appDataDir: this.#appDataDir,
                threadId,
                grantedFolders: this.#grantedFolders,
                force: false,
              });
              const activeSess = this.#sessionsByThread.get(threadId);
              if (activeSess) {
                this.#sessionsByThread.delete(threadId);
                await this.#closeActiveSession(activeSess, "manual");
              }
              const updatedEnv = {
                ...snap.thread.environmentConfig,
                worktreeRemovedAt: new Date().toISOString(),
              };
              const envRes = await this.#store.updateThreadEnvironment({
                threadId,
                executionPolicy: snap.thread.executionPolicy,
                environmentKind: snap.thread.environmentKind,
                environmentConfig: updatedEnv,
              });
              this.#emitThreadEvent(envRes.event);
            }
          }
        }
      }

      const res = await this.#store.archiveThread(threadId, archived);
      this.#emitThreadEvent(res.event);
      this.#notifyWorkspaceThreadSummary(res.thread);
      if (archived) {
        const state = await this.#collectProtectedAttachmentPaths(threadId);
        await this.#cleanupThreadAttachments(threadId, state.paths);
      }
      return {
        thread: res.thread,
        ...(worktreeRemovalSkippedReason !== undefined
          ? { worktreeRemovalSkippedReason }
          : {}),
        ...(worktreeInspection !== undefined ? { worktreeInspection } : {}),
      };
    });
  }

  async updateEnvironment(params: {
    readonly threadId: string;
    readonly capabilityProfile: CapabilityProfile;
    readonly environmentKind: EnvironmentKind;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly environmentConfig?: Record<string, unknown>;
    readonly confirmEscalation?: boolean;
  }): Promise<{ thread: ThreadSummary; snapshot: ThreadSnapshot }> {
    if (
      params.confirmEscalation !== undefined &&
      typeof params.confirmEscalation !== "boolean"
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "confirmEscalation must be a boolean",
      );
    }
    return this.#enqueueThread(params.threadId, async () => {
      const snapshot = await this.#store.getTurnLifecycleState(
        params.threadId,
        { includeQueued: false, includeSessions: true },
      );
      const thread = snapshot.thread;
      await this.#assertThreadPrincipalAccess(
        params.threadId,
        thread.workspaceConnectionId,
      );

      const activeTurn = snapshot.turns.find(
        (t) =>
          t.status === "accepted" ||
          t.status === "running" ||
          t.status === "waiting_interaction",
      );
      if (activeTurn) {
        throw new SidecarRpcError(
          "CONFLICT",
          `Cannot update thread environment while turn '${activeTurn.id}' is ${activeTurn.status}`,
        );
      }

      const providerId = thread.providerId ?? this.#defaultProviderId;
      const incomingCfg = params.environmentConfig ?? {};

      const currentFolderRaw =
        thread.environmentKind === "git-worktree"
          ? typeof thread.environmentConfig["repoDir"] === "string"
            ? thread.environmentConfig["repoDir"]
            : typeof thread.environmentConfig["cwd"] === "string"
              ? thread.environmentConfig["cwd"]
              : ""
          : thread.environmentKind === "granted-folder"
            ? typeof thread.environmentConfig["cwd"] === "string"
              ? thread.environmentConfig["cwd"]
              : ""
            : "";
      const nextFolderRaw =
        params.environmentKind === "git-worktree"
          ? typeof incomingCfg["repoDir"] === "string" &&
            incomingCfg["repoDir"].trim()
            ? incomingCfg["repoDir"].trim()
            : typeof incomingCfg["cwd"] === "string"
              ? incomingCfg["cwd"].trim()
              : currentFolderRaw
          : params.environmentKind === "granted-folder"
            ? typeof incomingCfg["cwd"] === "string" && incomingCfg["cwd"].trim()
              ? incomingCfg["cwd"].trim()
              : currentFolderRaw
            : "";

      const resolveSafeComparable = (raw: string): string => {
        if (!raw) return "";
        try {
          return fs.realpathSync(raw);
        } catch {
          return path.resolve(raw);
        }
      };

      const folderChanged =
        params.environmentKind !== "workspace-only" &&
        resolveSafeComparable(nextFolderRaw) !==
          resolveSafeComparable(currentFolderRaw);
      const environmentKindChanged =
        params.environmentKind !== thread.environmentKind;

      const resolvedEnv = await this.#validateAndResolveThreadEnvironment({
        mode: "update",
        providerId,
        environmentKind: params.environmentKind,
        capabilityProfile: params.capabilityProfile,
        localApprovalMode:
          params.localApprovalMode ??
          (thread.executionPolicy.localApprovalMode
            ? clampLocalApprovalMode(
                params.capabilityProfile,
                thread.executionPolicy.localApprovalMode,
              )
            : undefined),
        executionPolicy: {
          ...thread.executionPolicy,
          capabilityProfile: params.capabilityProfile,
        },
        confirmEscalation: params.confirmEscalation,
        existing: {
          capabilityProfile: thread.executionPolicy.capabilityProfile,
          localApprovalMode: thread.executionPolicy.localApprovalMode,
          folderChanged,
          environmentKindChanged,
        },
      });

      const preservedProviderAndModel: Record<string, unknown> = {
        ...(thread.environmentConfig["providerId"] !== undefined
          ? { providerId: thread.environmentConfig["providerId"] }
          : {}),
        ...(thread.environmentConfig["model"] !== undefined
          ? { model: thread.environmentConfig["model"] }
          : {}),
        ...(thread.environmentConfig["effort"] !== undefined
          ? { effort: thread.environmentConfig["effort"] }
          : {}),
      };

      const prevRetained =
        thread.environmentConfig["retainedWorktree"] &&
        typeof thread.environmentConfig["retainedWorktree"] === "object"
          ? (thread.environmentConfig["retainedWorktree"] as Record<
              string,
              unknown
            >)
          : null;
      const leavingActiveWorktree =
        thread.environmentKind === "git-worktree" &&
        params.environmentKind !== "git-worktree" &&
        !thread.environmentConfig["worktreeRemovedAt"] &&
        typeof thread.environmentConfig["cwd"] === "string" &&
        thread.environmentConfig["cwd"].trim().length > 0;
      const retainedWorktreeMeta = leavingActiveWorktree
        ? {
            cwd: thread.environmentConfig["cwd"],
            repoDir:
              thread.environmentConfig["repoDir"] ??
              thread.environmentConfig["cwd"],
            branchName: thread.environmentConfig["branchName"] ?? null,
            baseRef: thread.environmentConfig["baseRef"] ?? null,
            managedWorktree: Boolean(
              thread.environmentConfig["managedWorktree"],
            ),
          }
        : prevRetained;

      let nextEnvConfig: Record<string, unknown>;
      let createdWorktreeInfo: {
        repoRoot: string;
        worktreePath: string;
      } | null = null;

      if (params.environmentKind === "workspace-only") {
        nextEnvConfig = {
          ...preservedProviderAndModel,
          ...incomingCfg,
          cwd: "",
          isGitRepo: false,
          ...(retainedWorktreeMeta
            ? { retainedWorktree: retainedWorktreeMeta }
            : {}),
        };
        delete nextEnvConfig["repoDir"];
        delete nextEnvConfig["repoRoot"];
        delete nextEnvConfig["branchName"];
        delete nextEnvConfig["baseRef"];
        delete nextEnvConfig["managedWorktree"];
        delete nextEnvConfig["worktreeRemovedAt"];
      } else if (params.environmentKind === "granted-folder") {
        const candidateCfg = {
          ...preservedProviderAndModel,
          ...incomingCfg,
          cwd: nextFolderRaw,
        };
        const resolvedCwd = this.#resolveSessionCwd(
          params.threadId,
          "granted-folder",
          candidateCfg,
        );
        const probe = await inspectGitRepository(
          resolvedCwd,
          this.#grantedFolders,
          {
            allowOutsideRepoAsNonGit: true,
            includeStatus: params.capabilityProfile === "code-execution",
          },
        );
        nextEnvConfig = {
          ...candidateCfg,
          cwd: resolvedCwd,
          isGitRepo: probe.isGitRepo,
          ...(probe.repoRoot ? { repoRoot: probe.repoRoot } : {}),
          ...(retainedWorktreeMeta
            ? { retainedWorktree: retainedWorktreeMeta }
            : {}),
        };
        delete nextEnvConfig["worktreeRemovedAt"];
        delete nextEnvConfig["managedWorktree"];
      } else {
        const repoInfo = await inspectGitRepository(
          nextFolderRaw,
          this.#grantedFolders,
        );
        if (!repoInfo.isGitRepo || !repoInfo.repoRoot) {
          throw new SidecarRpcError(
            "NOT_A_GIT_REPO",
            "Selected folder is not inside a Git repository",
          );
        }

        const retainedCandidatePath =
          prevRetained &&
          typeof prevRetained["cwd"] === "string" &&
          typeof prevRetained["repoDir"] === "string" &&
          resolveSafeComparable(prevRetained["repoDir"]) === repoInfo.repoRoot
            ? prevRetained["cwd"]
            : null;
        const reusableWorktreePath =
          thread.environmentKind === "git-worktree" &&
          !thread.environmentConfig["worktreeRemovedAt"] &&
          !folderChanged &&
          incomingCfg["createWorktree"] !== true &&
          typeof thread.environmentConfig["cwd"] === "string" &&
          thread.environmentConfig["cwd"].trim().length > 0
            ? String(thread.environmentConfig["cwd"])
            : incomingCfg["createWorktree"] !== true
              ? retainedCandidatePath
              : null;

        let reusedWt: WorktreeInspection | null = null;
        if (reusableWorktreePath) {
          const wtInspection = await inspectGrantedWorktree({
            repoDir: repoInfo.repoRoot,
            worktreePath: reusableWorktreePath,
            appDataDir: this.#appDataDir,
            threadId: params.threadId,
            grantedFolders: this.#grantedFolders,
          }).catch(() => null);
          if (wtInspection?.owned && wtInspection.exists) {
            reusedWt = wtInspection;
          } else if (thread.environmentKind === "git-worktree") {
            throw new PolicyError(
              "WORKTREE_REMOVED",
              "Existing worktree is no longer present or owned",
            );
          }
        }

        if (reusedWt) {
          nextEnvConfig = {
            ...thread.environmentConfig,
            ...preservedProviderAndModel,
            ...incomingCfg,
            repoDir: repoInfo.repoRoot,
            cwd: reusedWt.worktreePath,
            branchName: reusedWt.branchName,
            managedWorktree:
              thread.environmentKind === "git-worktree"
                ? Boolean(thread.environmentConfig["managedWorktree"])
                : Boolean(prevRetained?.["managedWorktree"]),
            isGitRepo: true,
          };
          delete nextEnvConfig["retainedWorktree"];
        } else {
          const branchName =
            typeof incomingCfg["branchName"] === "string" &&
            incomingCfg["branchName"].trim()
              ? incomingCfg["branchName"].trim()
              : `oe/${params.threadId}-${Date.now().toString(36)}`;
          const baseRef =
            typeof incomingCfg["baseRef"] === "string" &&
            incomingCfg["baseRef"].trim()
              ? incomingCfg["baseRef"].trim()
              : undefined;
          const customWorktreePath =
            typeof incomingCfg["worktreePath"] === "string" &&
            incomingCfg["worktreePath"].trim()
              ? incomingCfg["worktreePath"].trim()
              : undefined;
          const created = await createGrantedWorktree({
            repoDir: repoInfo.repoRoot,
            ...(customWorktreePath ? { worktreePath: customWorktreePath } : {}),
            branchName,
            ...(baseRef ? { baseRef } : {}),
            appDataDir: this.#appDataDir,
            threadId: params.threadId,
            grantedFolders: this.#grantedFolders,
          });
          createdWorktreeInfo = {
            repoRoot: created.repoRoot,
            worktreePath: created.worktreePath,
          };
          nextEnvConfig = {
            ...preservedProviderAndModel,
            ...incomingCfg,
            repoDir: created.repoRoot,
            cwd: created.worktreePath,
            branchName: created.branchName,
            baseRef: created.baseRef,
            managedWorktree: !customWorktreePath,
            isGitRepo: true,
          };
          delete nextEnvConfig["worktreeRemovedAt"];
          delete nextEnvConfig["retainedWorktree"];
        }
      }

      const nextPolicy: ExecutionPolicy = resolvedEnv.executionPolicy;

      let updated: { thread: ThreadSummary; event: ThreadEvent };
      try {
        updated = await this.#store.updateThreadEnvironment({
          threadId: params.threadId,
          executionPolicy: nextPolicy,
          environmentKind: params.environmentKind,
          ...(nextPolicy.localApprovalMode !== undefined
            ? { localApprovalMode: nextPolicy.localApprovalMode }
            : {}),
          environmentConfig: nextEnvConfig,
        });
      } catch (err) {
        if (createdWorktreeInfo) {
          await removeGrantedWorktree({
            repoDir: createdWorktreeInfo.repoRoot,
            worktreePath: createdWorktreeInfo.worktreePath,
            appDataDir: this.#appDataDir,
            threadId: params.threadId,
            grantedFolders: this.#grantedFolders,
            force: true,
          }).catch(() => {});
        }
        throw err;
      }

      this.#emitThreadEvent(updated.event);
      const activeSession = this.#sessionsByThread.get(params.threadId);
      if (activeSession) {
        this.#sessionsByThread.delete(params.threadId);
        await this.#closeActiveSession(activeSession, "manual");
      }

      // Retire ALL prior provider sessions and clear every remoteSessionId so A -> B -> A
      // or a localApprovalMode downgrade cannot resurrect an old remoteSessionId or session approvals.
      const prevMode = thread.executionPolicy.localApprovalMode ?? "standard";
      const nextMode = nextPolicy.localApprovalMode ?? "standard";
      const envChanged =
        thread.executionPolicy.capabilityProfile !== nextPolicy.capabilityProfile ||
        prevMode !== nextMode ||
        environmentKindChanged ||
        folderChanged;
      if (envChanged) {
        const now = new Date().toISOString();
        for (const ps of snapshot.providerSessions) {
          if (
            ps.remoteSessionId !== null ||
            (ps.status !== "closed" && ps.status !== "broken")
          ) {
            await this.#store
              .upsertProviderSession({
                ...ps,
                status: ps.status === "broken" ? "broken" : "closed",
                remoteSessionId: null,
                updatedAt: now,
              })
              .catch(() => {});
          }
        }
      }

      const updatedSnap = await this.#store.getThreadSnapshot(params.threadId);
      this.#notifyWorkspaceThreadSummary(updatedSnap.thread);
      return { thread: updatedSnap.thread, snapshot: updatedSnap };
    });
  }

  async inspectRepo(
    folderPath: string,
    options?: { readonly includeStatus?: boolean },
  ): Promise<GitRepoInspection> {
    return inspectGitRepository(folderPath, this.#grantedFolders, {
      allowOutsideRepoAsNonGit: true,
      includeStatus: options?.includeStatus === true,
    });
  }

  async #requireCodeExecutionGitCwd(threadId: string): Promise<{
    readonly thread: ThreadSummary;
    readonly cwd: string;
    readonly allowedRoots: readonly string[];
  }> {
    const snapshot = await this.#store.getTurnLifecycleState(threadId, {
      includeQueued: false,
    });
    const thread = snapshot.thread;
    await this.#assertThreadPrincipalAccess(
      threadId,
      thread.workspaceConnectionId,
    );
    if (thread.executionPolicy.capabilityProfile !== "code-execution") {
      throw new SidecarRpcError(
        "FORBIDDEN",
        "Git operations require capabilityProfile 'code-execution'",
      );
    }
    if (thread.environmentKind === "workspace-only") {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "Workspace-only threads do not have a local git repository",
      );
    }
    const cwd = this.#resolveSessionCwd(
      threadId,
      thread.environmentKind,
      thread.environmentConfig,
    );
    await this.#assertWorktreeRegisteredIfManaged(
      thread.environmentKind,
      thread.environmentConfig,
      cwd,
    );
    const allowedRoots = [
      ...this.#grantedFolders,
      ...(thread.environmentKind === "git-worktree" ? [cwd] : []),
    ];
    const probe = await inspectGitRepository(cwd, allowedRoots);
    if (!probe.isGitRepo) {
      throw new SidecarRpcError(
        "NOT_A_GIT_REPO",
        "Thread directory is not inside a Git repository",
      );
    }
    return { thread, cwd, allowedRoots };
  }

  async gitStatus(params: {
    readonly threadId: string;
  }): Promise<ThreadGitStatusResult> {
    const { thread, cwd, allowedRoots } = await this.#requireCodeExecutionGitCwd(
      params.threadId,
    );
    return getThreadGitStatus(cwd, {
      isWorktree: thread.environmentKind === "git-worktree",
      grantedFolders: allowedRoots,
    });
  }

  async gitDiff(params: {
    readonly threadId: string;
    readonly scope?: "all" | "staged" | "unstaged";
    readonly filePath?: string;
  }): Promise<ThreadGitDiffResult> {
    const { cwd, allowedRoots } = await this.#requireCodeExecutionGitCwd(
      params.threadId,
    );
    return getThreadGitDiff(cwd, {
      ...(params.scope !== undefined ? { scope: params.scope } : {}),
      ...(params.filePath !== undefined ? { filePath: params.filePath } : {}),
      grantedFolders: allowedRoots,
    });
  }

  async gitStage(params: {
    readonly threadId: string;
    readonly filePaths?: readonly string[];
    readonly all?: boolean;
  }): Promise<{ readonly staged: boolean }> {
    const { cwd, allowedRoots } = await this.#requireCodeExecutionGitCwd(
      params.threadId,
    );
    return stageThreadGitFiles(cwd, { ...params, grantedFolders: allowedRoots });
  }

  async gitUnstage(params: {
    readonly threadId: string;
    readonly filePaths?: readonly string[];
    readonly all?: boolean;
  }): Promise<{ readonly unstaged: boolean }> {
    const { cwd, allowedRoots } = await this.#requireCodeExecutionGitCwd(
      params.threadId,
    );
    return unstageThreadGitFiles(cwd, { ...params, grantedFolders: allowedRoots });
  }

  async gitRevertFile(params: {
    readonly threadId: string;
    readonly filePath: string;
    readonly includeUntracked?: boolean;
  }): Promise<{ readonly reverted: boolean }> {
    const { cwd, allowedRoots } = await this.#requireCodeExecutionGitCwd(
      params.threadId,
    );
    return revertThreadGitFile(cwd, { ...params, grantedFolders: allowedRoots });
  }

  async inspectWorktree(params: {
    readonly threadId: string;
  }): Promise<WorktreeInspection> {
    const snapshot = await this.#store.getTurnLifecycleState(params.threadId, {
      includeQueued: false,
    });
    const thread = snapshot.thread;
    await this.#assertThreadPrincipalAccess(
      params.threadId,
      thread.workspaceConnectionId,
    );
    if (thread.environmentKind !== "git-worktree") {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "Thread environment is not a git-worktree",
      );
    }
    if (thread.environmentConfig["worktreeRemovedAt"]) {
      throw new PolicyError(
        "WORKTREE_REMOVED",
        "Worktree has been removed; switch environment or create a new thread",
      );
    }
    const wtPath =
      typeof thread.environmentConfig["cwd"] === "string"
        ? thread.environmentConfig["cwd"]
        : "";
    const repoDir =
      typeof thread.environmentConfig["repoDir"] === "string" &&
      thread.environmentConfig["repoDir"].trim()
        ? thread.environmentConfig["repoDir"]
        : wtPath;
    return inspectGrantedWorktree({
      repoDir,
      worktreePath: wtPath,
      appDataDir: this.#appDataDir,
      threadId: params.threadId,
      grantedFolders: this.#grantedFolders,
    });
  }

  async removeWorktree(params: {
    readonly threadId: string;
    readonly force?: boolean;
  }): Promise<{ readonly inspection: WorktreeInspection; readonly thread: ThreadSummary }> {
    return this.#enqueueThread(params.threadId, async () => {
      const snapshot = await this.#store.getTurnLifecycleState(params.threadId, {
        includeQueued: false,
      });
      const thread = snapshot.thread;
      await this.#assertThreadPrincipalAccess(
        params.threadId,
        thread.workspaceConnectionId,
      );
      const activeTurn = snapshot.turns.find(
        (t) =>
          t.status === "accepted" ||
          t.status === "running" ||
          t.status === "waiting_interaction",
      );
      if (activeTurn) {
        throw new SidecarRpcError(
          "CONFLICT",
          `Cannot remove worktree while turn '${activeTurn.id}' is ${activeTurn.status}`,
        );
      }
      if (thread.environmentKind !== "git-worktree") {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "Thread environment is not a git-worktree",
        );
      }
      if (thread.environmentConfig["worktreeRemovedAt"]) {
        throw new PolicyError(
          "WORKTREE_REMOVED",
          "Worktree has already been removed",
        );
      }
      const wtPath =
        typeof thread.environmentConfig["cwd"] === "string"
          ? thread.environmentConfig["cwd"]
          : "";
      const repoDir =
        typeof thread.environmentConfig["repoDir"] === "string" &&
        thread.environmentConfig["repoDir"].trim()
          ? thread.environmentConfig["repoDir"]
          : wtPath;
      const inspection = await removeGrantedWorktree({
        repoDir,
        worktreePath: wtPath,
        appDataDir: this.#appDataDir,
        threadId: params.threadId,
        grantedFolders: this.#grantedFolders,
        force: params.force,
      });

      const activeSession = this.#sessionsByThread.get(params.threadId);
      if (activeSession) {
        this.#sessionsByThread.delete(params.threadId);
        await this.#closeActiveSession(activeSession, "manual");
      }

      const updated = await this.#store.updateThreadEnvironment({
        threadId: params.threadId,
        executionPolicy: thread.executionPolicy,
        environmentKind: thread.environmentKind,
        environmentConfig: {
          ...thread.environmentConfig,
          worktreeRemovedAt: new Date().toISOString(),
        },
      });
      this.#emitThreadEvent(updated.event);
      return { inspection, thread: updated.thread };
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
      await this.#notifyWorkspaceThreadById(params.threadId);
      return { viewState };
    });
  }

  async setViewState(params: {
    readonly threadId: string;
    readonly draftText?: string;
    readonly lastReadSeq?: number;
    readonly scrollOffset?: number;
    readonly contextRailOpen?: boolean;
  }) {
    return this.#enqueueThread(params.threadId, async () => {
      await this.#assertThreadPrincipalAccess(params.threadId);
      const clampedScroll =
        params.scrollOffset !== undefined && Number.isFinite(params.scrollOffset)
          ? Math.max(0, Math.floor(params.scrollOffset))
          : undefined;
      const viewState = await this.#store.updateViewState({
        threadId: params.threadId,
        ...(params.draftText !== undefined
          ? { draftText: params.draftText }
          : {}),
        ...(params.lastReadSeq !== undefined
          ? { lastReadSeq: params.lastReadSeq }
          : {}),
        ...(clampedScroll !== undefined ? { scrollOffset: clampedScroll } : {}),
        ...(params.contextRailOpen !== undefined
          ? { contextRailOpen: params.contextRailOpen }
          : {}),
      });
      return { viewState };
    });
  }

  async searchThreads(params: {
    readonly query: string;
    readonly workspaceConnectionId?: string;
    readonly includeArchived?: boolean;
    readonly limit?: number;
  }): Promise<ThreadSearchHit[]> {
    const requestedLimit =
      params.limit !== undefined && Number.isFinite(params.limit)
        ? Math.max(1, Math.min(50, Math.floor(params.limit)))
        : 20;

    if (params.workspaceConnectionId && this.#connectionRegistry) {
      const targetConn = this.#connectionRegistry.getConnection(
        params.workspaceConnectionId,
      );
      if (!targetConn || targetConn.status === "revoked") {
        return [];
      }
    }

    const [candidates, bindings] = await Promise.all([
      this.#store.searchThreads({
        ...params,
        limit: Math.min(200, Math.max(requestedLimit * 4, 50)),
      }),
      this.#store.listThreadWorkspaceBindings(),
    ]);
    if (candidates.length === 0) return [];

    const bindingByKey = new Map<string, (typeof bindings)[number]>();
    for (const b of bindings) {
      bindingByKey.set(`${b.threadId}:${b.workspaceConnectionId}`, b);
    }

    const connCache = new Map<string, WorkspaceConnection | null>();
    const visible: ThreadSearchHit[] = [];

    for (const hit of candidates) {
      const t = hit.thread;
      let conn = connCache.get(t.workspaceConnectionId);
      if (conn === undefined) {
        conn = this.#connectionRegistry
          ? (this.#connectionRegistry.getConnection(t.workspaceConnectionId) ??
            null)
          : await this.#store.getConnection(t.workspaceConnectionId);
        connCache.set(t.workspaceConnectionId, conn);
      }

      if (this.#connectionRegistry && (!conn || conn.status === "revoked")) {
        continue;
      }

      const binding = bindingByKey.get(`${t.id}:${t.workspaceConnectionId}`);
      if (binding && conn) {
        if (
          !binding.memberId ||
          !conn.memberId ||
          binding.memberId !== conn.memberId ||
          !binding.installationId ||
          !conn.installationId ||
          binding.installationId !== conn.installationId
        ) {
          continue;
        }
      }

      visible.push(hit);
      if (visible.length >= requestedLimit) break;
    }

    return visible;
  }

  async saveAttachment(params: {
    readonly threadId: string;
    readonly name: string;
    readonly mimeType: string;
    readonly dataBase64: string;
  }): Promise<{ readonly attachment: ThreadAttachment }> {
    return this.#enqueueThread(params.threadId, async () => {
      const thread = await this.#store.getThread(params.threadId);
      if (!thread) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Thread not found: ${params.threadId}`,
        );
      }
      await this.#assertThreadPrincipalAccess(
        params.threadId,
        thread.workspaceConnectionId,
      );
      const mimeType =
        typeof params.mimeType === "string"
          ? params.mimeType.trim().toLowerCase()
          : "";
      if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(mimeType)) {
        throw new SidecarRpcError(
          "INVALID_ATTACHMENT",
          `Unsupported attachment mimeType: "${String(params.mimeType)}"`,
        );
      }
      if (typeof params.dataBase64 !== "string") {
        throw new SidecarRpcError(
          "INVALID_ATTACHMENT",
          "Attachment dataBase64 must be a string",
        );
      }
      if (params.dataBase64.length > MAX_ATTACHMENT_BASE64_CHARS) {
        throw new SidecarRpcError(
          "ATTACHMENT_TOO_LARGE",
          `Encoded attachment exceeds max ${MAX_ATTACHMENT_BASE64_CHARS} base64 chars`,
        );
      }
      const cleanedBase64 = params.dataBase64.replace(/\s+/g, "");
      if (
        cleanedBase64.length === 0 ||
        cleanedBase64.length % 4 !== 0 ||
        !/^[A-Za-z0-9+/]*={0,2}$/.test(cleanedBase64)
      ) {
        throw new SidecarRpcError(
          "INVALID_ATTACHMENT",
          "Attachment dataBase64 is not valid base64",
        );
      }
      const decoded = Buffer.from(cleanedBase64, "base64");
      if (decoded.byteLength === 0) {
        throw new SidecarRpcError(
          "INVALID_ATTACHMENT",
          "Attachment payload cannot be empty",
        );
      }
      if (decoded.byteLength > MAX_ATTACHMENT_BYTES) {
        throw new SidecarRpcError(
          "ATTACHMENT_TOO_LARGE",
          `Attachment exceeds maximum size of ${MAX_ATTACHMENT_BYTES} bytes`,
        );
      }

      const attachmentsDir = this.#assertVerifiedThreadAttachmentsDir(
        params.threadId,
        true,
      );
      if (!attachmentsDir) {
        throw new SidecarRpcError(
          "INVALID_ATTACHMENT",
          "Failed to initialize thread attachments directory",
        );
      }

      const attId = `att-${randomUUID()}`;
      const safeName = sanitizeAttachmentFilename(params.name, mimeType);
      const targetPath = path.join(attachmentsDir, `${attId}-${safeName}`);
      fs.writeFileSync(targetPath, decoded, { mode: 0o600, flag: "wx" });
      const targetStat = fs.lstatSync(targetPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new SidecarRpcError(
          "INVALID_ATTACHMENT",
          "Attachment file must be a regular non-symlink file",
        );
      }
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(targetPath, 0o600);
        } catch {
          // ignore if unsupported
        }
      }
      const realPath = assertContainedAttachmentPath(attachmentsDir, targetPath);

      return {
        attachment: {
          id: attId,
          name: safeName,
          mimeType,
          byteLen: decoded.byteLength,
          path: realPath,
        },
      };
    });
  }

  async deleteAttachment(params: {
    readonly threadId: string;
    readonly attachmentId: string;
  }): Promise<{ readonly ok: true }> {
    return this.#enqueueThread(params.threadId, async () => {
      const thread = await this.#store.getThread(params.threadId);
      if (!thread) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Thread not found: ${params.threadId}`,
        );
      }
      await this.#assertThreadPrincipalAccess(
        params.threadId,
        thread.workspaceConnectionId,
      );
      const safeAttId = assertSafePathSegment(
        params.attachmentId,
        "attachmentId",
      );
      const realRoot = this.#assertVerifiedThreadAttachmentsDir(
        params.threadId,
        false,
      );
      if (!realRoot) {
        return { ok: true as const };
      }
      const entries = fs.readdirSync(realRoot, { withFileTypes: true });
      for (const entry of entries) {
        if (
          entry.name !== safeAttId &&
          !entry.name.startsWith(`${safeAttId}-`)
        ) {
          continue;
        }
        const candidate = path.join(realRoot, entry.name);
        const realFile = assertContainedAttachmentPath(realRoot, candidate);
        fs.unlinkSync(realFile);
      }
      return { ok: true as const };
    });
  }

  async attachWorkspaceApprovalLink(params: {
    readonly threadId: string;
    readonly sourceTurnId: string | null;
    readonly workspaceConnectionId: string;
    readonly workspaceName: string;
    readonly approvalId: string;
    readonly canonicalAction: string;
    readonly viaTool: string;
    readonly riskTier: RiskTier | string;
    readonly inputSummary: Record<string, unknown>;
    readonly expectedVersion?: number | undefined;
    readonly approvalStatus?: string | undefined;
    readonly vetoExpiresAt?: string | null | undefined;
    readonly autoRunsAt?: string | null | undefined;
  }): Promise<{ readonly interaction: ThreadInteraction }> {
    return this.#enqueueThread(params.threadId, async () => {
      const snap = await this.#store.getTurnLifecycleState(params.threadId, {
        includeQueued: false,
      });
      const existing = snap.interactions.find(
        (i) =>
          i.kind === "workspace_approval_link" &&
          i.status === "pending" &&
          i.payload["workspaceId"] === params.workspaceConnectionId &&
          i.payload["approvalId"] === params.approvalId,
      );
      if (existing) {
        return { interaction: existing };
      }
      const created = await this.#store.createInteraction({
        id: `int-${randomUUID()}`,
        threadId: params.threadId,
        turnId: null,
        kind: "workspace_approval_link",
        title: `Approval required: ${params.canonicalAction}`,
        payload: {
          workspaceId: params.workspaceConnectionId,
          workspaceName: params.workspaceName,
          approvalId: params.approvalId,
          canonicalAction: params.canonicalAction,
          viaTool: params.viaTool,
          riskTier: params.riskTier,
          inputSummary: params.inputSummary,
          sourceTurnId: params.sourceTurnId,
          ...(params.expectedVersion !== undefined
            ? { expectedVersion: params.expectedVersion }
            : {}),
          ...(params.approvalStatus !== undefined
            ? { approvalStatus: params.approvalStatus }
            : {}),
          ...(params.vetoExpiresAt !== undefined
            ? { vetoExpiresAt: params.vetoExpiresAt }
            : {}),
          ...(params.autoRunsAt !== undefined
            ? { autoRunsAt: params.autoRunsAt }
            : {}),
        },
        transitionTurnToWaiting: false,
      });
      this.#emitThreadEvent(created.event);
      return { interaction: created.interaction };
    });
  }

  async refreshWorkspaceApprovalLink(params: {
    readonly workspaceId: string;
    readonly workspaceName?: string;
    readonly approval: WorkspaceApproval;
  }): Promise<void> {
    const pending = await this.#store.listPendingApprovalInteractions(
      params.workspaceId,
      params.approval.id,
    );
    if (pending.length === 0) return;

    const approvalStatus = String(params.approval.status);
    if (!isActiveApprovalStatus(approvalStatus)) {
      const resolutionField =
        typeof (params.approval as { resolution?: unknown }).resolution ===
        "string"
          ? ((params.approval as { resolution?: string }).resolution ?? undefined)
          : undefined;
      for (const inter of pending) {
        await this.#enqueueThread(inter.threadId, async () => {
          try {
            if (
              approvalStatus === "approved" ||
              approvalStatus === "rejected" ||
              approvalStatus === "vetoed"
            ) {
              const res = await this.#store.resolveInteraction({
                id: inter.id,
                threadId: inter.threadId,
                status: "resolved",
                resolution: {
                  decision:
                    approvalStatus === "approved"
                      ? "approve"
                      : approvalStatus === "vetoed"
                        ? "veto"
                        : "reject",
                  ...(resolutionField
                    ? { resolution: resolutionField }
                    : { resolution: approvalStatus }),
                  source: "workspace_approval_refreshed",
                },
              });
              this.#emitThreadEvent(res.event);
            } else {
              const res = await this.#store.resolveInteraction({
                id: inter.id,
                threadId: inter.threadId,
                status: "expired",
                resolution: {
                  reason: `workspace_approval_${approvalStatus}`,
                  source: "workspace_approval_refreshed",
                },
              });
              this.#emitThreadEvent(res.event);
            }
          } catch {
            // Interaction may already be resolved concurrently
          }
        });
      }
      return;
    }

    if (
      typeof params.approval.version !== "number" ||
      !Number.isInteger(params.approval.version)
    ) {
      return;
    }

    const approvalInputSummary =
      params.approval.input &&
      typeof params.approval.input === "object" &&
      !Array.isArray(params.approval.input)
        ? (params.approval.input as Record<string, unknown>)
        : {};
    const nextVetoExpiresAt = params.approval.vetoExpiresAt ?? null;

    for (const inter of pending) {
      const prevStatus =
        typeof inter.payload["approvalStatus"] === "string"
          ? inter.payload["approvalStatus"]
          : "pending";
      const prevVetoExpiresAt = inter.payload["vetoExpiresAt"] ?? null;
      if (
        inter.payload["expectedVersion"] === params.approval.version &&
        prevStatus === approvalStatus &&
        prevVetoExpiresAt === nextVetoExpiresAt
      ) {
        continue;
      }
      await this.#enqueueThread(inter.threadId, async () => {
        const workspaceName =
          typeof inter.payload["workspaceName"] === "string"
            ? inter.payload["workspaceName"]
            : params.workspaceName ?? params.workspaceId;
        const viaTool =
          typeof inter.payload["viaTool"] === "string"
            ? inter.payload["viaTool"]
            : "workspace.approval";
        const sourceTurnId =
          typeof inter.payload["sourceTurnId"] === "string"
            ? inter.payload["sourceTurnId"]
            : null;
        try {
          const cancelled = await this.#store.resolveInteraction({
            id: inter.id,
            threadId: inter.threadId,
            status: "cancelled",
            resolution: {
              reason: "version_conflict_refreshed",
              previousVersion: inter.payload["expectedVersion"] ?? null,
              newVersion: params.approval.version,
            },
          });
          this.#emitThreadEvent(cancelled.event);
        } catch {
          return;
        }
        const created = await this.#store.createInteraction({
          id: `int-${randomUUID()}`,
          threadId: inter.threadId,
          turnId: null,
          kind: "workspace_approval_link",
          title: `Approval required: ${params.approval.action}`,
          payload: {
            workspaceId: params.workspaceId,
            workspaceName,
            approvalId: params.approval.id,
            canonicalAction: params.approval.action,
            viaTool,
            riskTier: params.approval.riskTier,
            inputSummary: approvalInputSummary,
            sourceTurnId,
            expectedVersion: params.approval.version,
            approvalStatus,
            ...(nextVetoExpiresAt !== null
              ? { vetoExpiresAt: nextVetoExpiresAt }
              : {}),
          },
          transitionTurnToWaiting: false,
        });
        this.#emitThreadEvent(created.event);
      });
    }
  }

  async #emitThreadNotification(params: {
    readonly kind: ThreadNotificationEvent["kind"];
    readonly thread: ThreadSummary;
    readonly body: string;
  }): Promise<void> {
    if (!this.#hooks.onThreadNotification) return;
    const conn = await this.#getConnectionForWorkspace(
      params.thread.workspaceConnectionId,
    ).catch(() => null);
    const workspaceName = conn?.name || params.thread.workspaceConnectionId;
    const safeTitle =
      sanitizeNotificationText(params.thread.title, 80) || "OwnEverything";
    const safeBody =
      sanitizeNotificationText(params.body, 140) ||
      (params.kind === "completed"
        ? "Completed"
        : params.kind === "attention"
          ? "Needs your attention"
          : "Failed");
    this.#hooks.onThreadNotification({
      kind: params.kind,
      workspaceId: params.thread.workspaceConnectionId,
      workspaceName,
      threadId: params.thread.id,
      title: safeTitle,
      body: safeBody,
    });
  }

  async findThreadByScheduleOrRun(
    workspaceConnectionId: string,
    params: {
      readonly scheduleId?: string;
      readonly threadKey?: string;
      readonly scheduleRunId?: string;
      readonly agentRunId?: string;
    },
  ): Promise<ThreadSummary | null> {
    let conn: WorkspaceConnection | null = null;
    if (this.#connectionRegistry) {
      const live = this.#connectionRegistry.getConnection(workspaceConnectionId);
      if (!live || live.status === "revoked") {
        return null;
      }
      conn = live;
    } else {
      const stored = await this.#store.getConnection(workspaceConnectionId);
      if (!stored || stored.status === "revoked") {
        return null;
      }
      conn = stored;
    }
    if (!conn.installationId || !conn.memberId) {
      return null;
    }
    return this.#store.findThreadByScheduleOrRun(workspaceConnectionId, {
      ...params,
      installationId: conn.installationId,
      memberId: conn.memberId,
    });
  }

  async ensureAutomationThread(params: {
    readonly threadId: string;
    readonly title: string;
    readonly workspaceConnectionId: string;
    readonly executionPolicy: ExecutionPolicy;
    readonly environmentKind: EnvironmentKind;
    readonly environmentConfig: Record<string, unknown>;
    readonly originKind: string;
    readonly originRef: string | null;
    readonly scheduleId?: string | null;
    readonly scheduleRunId?: string | null;
    readonly agentRunId?: string | null;
    readonly threadKey?: string | null;
  }): Promise<{ readonly thread: ThreadSummary; readonly created: boolean }> {
    const id = assertSafeThreadId(params.threadId);
    return this.#enqueueThread(id, async () => {
      const conn = await this.#getConnectionForWorkspace(
        params.workspaceConnectionId,
      );
      if (
        this.#connectionRegistry &&
        (!conn ||
          conn.status === "revoked" ||
          !conn.installationId ||
          !conn.memberId)
      ) {
        throw new SidecarRpcError(
          "PRINCIPAL_MISMATCH",
          `Workspace connection '${params.workspaceConnectionId}' is unavailable`,
        );
      }

      const existing = await this.#store.getThread(id);
      if (existing) {
        await this.#assertThreadPrincipalAccess(
          id,
          existing.workspaceConnectionId,
        );
        const updated = await this.#store.updateThreadRunMetadata({
          threadId: id,
          originKind: params.originKind,
          originRef: params.originRef,
          ...(params.scheduleId !== undefined
            ? { scheduleId: params.scheduleId }
            : {}),
          ...(params.scheduleRunId !== undefined
            ? { scheduleRunId: params.scheduleRunId }
            : {}),
          ...(params.agentRunId !== undefined
            ? { agentRunId: params.agentRunId }
            : {}),
          ...(params.threadKey !== undefined
            ? { threadKey: params.threadKey }
            : {}),
        });
        this.#threadConnections.set(id, updated.workspaceConnectionId);
        return { thread: updated, created: false };
      }

      const created = await this.#store.createThread({
        id,
        title: params.title.trim() || "Automation run",
        workspaceConnectionId: params.workspaceConnectionId,
        executionPolicy: params.executionPolicy,
        environmentKind: params.environmentKind,
        environmentConfig: params.environmentConfig,
        originKind: params.originKind,
        originRef: params.originRef,
        scheduleId: params.scheduleId ?? null,
        scheduleRunId: params.scheduleRunId ?? null,
        agentRunId: params.agentRunId ?? null,
        threadKey: params.threadKey ?? null,
        connection: conn,
      });
      this.#threadConnections.set(id, params.workspaceConnectionId);
      this.#emitThreadEvent(created.event);
      this.#notifyWorkspaceThreadSummary(created.thread);
      return { thread: created.thread, created: true };
    });
  }

  async beginProjectedTurn(params: {
    readonly threadId: string;
    readonly turnId: string;
    readonly prompt: string;
    readonly principalKind?: string;
    readonly triggerKind?: string;
    readonly onInterrupt?: (() => Promise<void> | void) | undefined;
  }): Promise<{ readonly abortController: AbortController; readonly acceptedSeq: number }> {
    const threadId = assertSafeThreadId(params.threadId);
    return this.#enqueueThread(threadId, async () => {
      await this.#assertThreadPrincipalAccess(threadId);
      const accepted = await this.#store.acceptTurn({
        threadId,
        turnId: params.turnId,
        userMessageId: `msg-${params.turnId}`,
        text: params.prompt,
        attachments: [],
        providerSessionId: null,
        principalKind: params.principalKind ?? "automation",
        triggerKind: params.triggerKind ?? "scheduled",
      });
      this.#emitThreadEvent(accepted.event);

      const started = await this.#store.updateTurnStatus({
        turnId: params.turnId,
        threadId,
        status: "running",
        eventKind: "turn_started",
        eventPayload: { turnId: params.turnId },
      });
      if (started.event) {
        this.#emitThreadEvent(started.event);
      }

      const abortController = new AbortController();
      this.#markTurnActive(params.turnId, threadId, null, abortController);
      const entry = this.#activeTurns.get(params.turnId);
      if (entry) {
        entry.onInterrupt = params.onInterrupt;
      }
      return { abortController, acceptedSeq: accepted.event.seq };
    });
  }

  async resumeProjectedTurn(params: {
    readonly threadId: string;
    readonly turnId: string;
    readonly onInterrupt?: (() => Promise<void> | void) | undefined;
  }): Promise<{ readonly abortController: AbortController; readonly resumed: boolean }> {
    const threadId = assertSafeThreadId(params.threadId);
    return this.#enqueueThread(threadId, async () => {
      await this.#assertThreadPrincipalAccess(threadId);
      const snapshot = await this.#store.getTurnLifecycleState(threadId, {
        turnId: params.turnId,
        includeQueued: false,
      });
      const turn = snapshot.turn;
      if (
        !turn ||
        (turn.status !== "waiting_interaction" &&
          turn.status !== "running" &&
          turn.status !== "accepted")
      ) {
        const aborted = new AbortController();
        aborted.abort();
        return { abortController: aborted, resumed: false };
      }

      if (turn.status !== "running") {
        const resumed = await this.#store.updateTurnStatus({
          turnId: params.turnId,
          threadId,
          status: "running",
          eventKind: "turn_resumed",
          eventPayload: { turnId: params.turnId },
        });
        if (resumed.event) {
          this.#emitThreadEvent(resumed.event);
        }
      }

      const abortController = new AbortController();
      this.#markTurnActive(params.turnId, threadId, null, abortController);
      const entry = this.#activeTurns.get(params.turnId);
      if (entry) {
        entry.onInterrupt = params.onInterrupt;
      }
      return { abortController, resumed: true };
    });
  }

  async appendProjectedOutput(params: {
    readonly threadId: string;
    readonly turnId: string;
    readonly text?: string;
    readonly toolSummary?: {
      readonly id?: string;
      readonly text: string;
      readonly metadata?: Record<string, unknown>;
    };
  }): Promise<void> {
    const threadId = assertSafeThreadId(params.threadId);
    return this.#enqueueThread(threadId, async () => {
      const snapshot = await this.#store.getTurnLifecycleState(threadId, {
        turnId: params.turnId,
        includeQueued: false,
      });
      const turn = snapshot.turn;
      if (!turn || turn.status === "interrupted") {
        return;
      }

      if (params.toolSummary) {
        const msgId = params.toolSummary.id ?? `msg-${randomUUID()}`;
        const msg = await this.#store.upsertMessage({
          id: msgId,
          threadId,
          turnId: params.turnId,
          role: "tool_summary",
          content: {
            text: params.toolSummary.text,
            ...(params.toolSummary.metadata ?? {}),
          },
          finalized: true,
        });
        const ev = await this.#store.appendThreadEvent({
          threadId,
          turnId: params.turnId,
          kind: "tool_summary",
          payload: {
            turnId: params.turnId,
            messageId: msgId,
            text: params.toolSummary.text,
            message: msg,
            ...(params.toolSummary.metadata ?? {}),
          },
        });
        this.#emitThreadEvent(ev);
      }

      if (params.text && params.text.length > 0) {
        const buf = this.#getOrCreateStreamBuffer(threadId, params.turnId, null);
        if (!buf.blockOrder.includes("answer")) {
          buf.blockOrder.push("answer");
        }
        buf.accumulatedText += params.text;
        buf.pendingAnswerDelta += params.text;
        await this.#flushStreamBuffer(params.turnId, false);
      }
    });
  }

  async finishProjectedTurn(params: {
    readonly threadId: string;
    readonly turnId: string;
    readonly status:
      | "completed"
      | "failed"
      | "waiting_interaction"
      | "unknown_outcome";
    readonly finalText?: string;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
  }): Promise<void> {
    const threadId = assertSafeThreadId(params.threadId);
    return this.#enqueueThread(threadId, async () => {
      const snapshot = await this.#store.getTurnLifecycleState(threadId, {
        turnId: params.turnId,
        includeQueued: false,
      });
      const turn = snapshot.turn;
      if (
        !turn ||
        turn.status === "interrupted" ||
        turn.status === "completed" ||
        turn.status === "failed" ||
        turn.status === "unknown_outcome"
      ) {
        this.#markTurnInactive(params.turnId);
        const staleBuf = this.#streamBuffers.get(params.turnId);
        if (staleBuf) {
          if (staleBuf.timer) clearTimeout(staleBuf.timer);
          this.#streamBuffers.delete(params.turnId);
        }
        return;
      }

      if (params.status === "waiting_interaction") {
        await this.#flushStreamBuffer(params.turnId, false);
        const res = await this.#store.updateTurnStatus({
          turnId: params.turnId,
          threadId,
          status: "waiting_interaction",
          eventKind: "turn_waiting",
          eventPayload: { turnId: params.turnId },
        });
        this.#markTurnInactive(params.turnId);
        if (res.event) {
          this.#emitThreadEvent(res.event);
        }
        await this.#notifyWorkspaceThreadById(threadId);
        await this.#emitThreadNotification({
          kind: "attention",
          thread: snapshot.thread,
          body: "Waiting for approval.",
        });
        return;
      }

      const activeSess = this.#sessionsByThread.get(threadId);
      if (activeSess?.gatewaySessionId && this.#gateway) {
        await this.#gateway.fenceTurnAndAwait(
          activeSess.gatewaySessionId,
          params.turnId,
        );
      } else if (this.#gateway) {
        await this.#gateway.cancelPendingForTurnAndAwait(params.turnId);
      }

      const latestSnapshot = await this.#store.getTurnLifecycleState(threadId, {
        turnId: params.turnId,
        includeQueued: false,
      });

      let assistantMessageId: string | null = null;
      const existingBuf = this.#streamBuffers.get(params.turnId);
      if (existingBuf) {
        if (params.finalText && existingBuf.accumulatedText.length === 0) {
          if (!existingBuf.blockOrder.includes("answer")) {
            existingBuf.blockOrder.push("answer");
          }
          existingBuf.accumulatedText = params.finalText;
          existingBuf.pendingAnswerDelta = params.finalText;
        }
        const msg = await this.#flushStreamBuffer(params.turnId, true);
        assistantMessageId = msg?.id ?? null;
      } else if (params.finalText && params.finalText.length > 0) {
        const messageId = `msg-${randomUUID()}`;
        const answerBlockId = `blk-${randomUUID()}`;
        await this.#store.upsertMessage({
          id: messageId,
          threadId,
          turnId: params.turnId,
          role: "assistant",
          content: {
            text: params.finalText,
            blocks: [{ id: answerBlockId, kind: "answer", text: params.finalText }],
          },
          finalized: true,
        });
        assistantMessageId = messageId;
        this.#hooks.onStreamDelta?.({
          threadId,
          turnId: params.turnId,
          messageId,
          blockId: answerBlockId,
          blockKind: "answer",
          delta: params.finalText,
        });
      }

      let effectiveStatus: "completed" | "failed" | "unknown_outcome" =
        params.status;
      let effectiveErrorMessage = params.errorMessage ?? null;
      if (
        latestSnapshot.toolExecutions.some(
          (te) =>
            te.turnId === params.turnId &&
            (te.status === "unknown_outcome" ||
              te.status === "dispatched" ||
              te.status === "confirmed"),
        )
      ) {
        effectiveStatus = "unknown_outcome";
        effectiveErrorMessage =
          effectiveErrorMessage ??
          "Turn ended with an unverified external tool execution";
      }

      const eventKind =
        effectiveStatus === "completed"
          ? "turn_completed"
          : effectiveStatus === "unknown_outcome"
            ? "turn_unknown_outcome"
            : "turn_failed";
      const res = await this.#store.updateTurnStatus({
        turnId: params.turnId,
        threadId,
        status: effectiveStatus,
        errorCode:
          effectiveStatus === "failed"
            ? (params.errorCode ?? null)
            : null,
        errorMessage: effectiveErrorMessage,
        assistantMessageId,
        eventKind,
        eventPayload: {
          turnId: params.turnId,
          ...(effectiveStatus === "failed" && params.errorCode
            ? { errorCode: params.errorCode }
            : {}),
          ...(effectiveErrorMessage
            ? { errorMessage: effectiveErrorMessage }
            : {}),
        },
      });
      this.#markTurnInactive(params.turnId);
      if (res.event) {
        this.#emitThreadEvent(res.event);
      }
      await this.#notifyWorkspaceThreadById(threadId);

      const semanticOrigin = latestSnapshot.thread.originRef
        ? sanitizeNotificationText(latestSnapshot.thread.originRef, 60)
        : "";
      const semanticBody =
        effectiveStatus === "completed"
          ? semanticOrigin
            ? `${semanticOrigin} completed.`
            : "Run completed."
          : effectiveStatus === "unknown_outcome"
            ? semanticOrigin
              ? `${semanticOrigin} finished with an unverified outcome — open thread to inspect.`
              : "Run finished with an unverified outcome — open thread to inspect."
            : semanticOrigin
              ? `${semanticOrigin} failed — open thread to inspect.`
              : "Run failed — open thread to inspect.";
      await this.#emitThreadNotification({
        kind: effectiveStatus === "completed" ? "completed" : "failed",
        thread: latestSnapshot.thread,
        body: semanticBody,
      });

      if (effectiveStatus === "completed") {
        await this.#dispatchNextQueuedInput(threadId);
      }
    });
  }

  async syncResolvedWorkspaceApproval(params: {
    readonly workspaceId: string;
    readonly approvalId: string;
    readonly decision: WorkspaceApprovalDecision;
    readonly note?: string;
  }): Promise<{ readonly resolvedIds: readonly string[] }> {
    const pending = await this.#store.listPendingApprovalInteractions(
      params.workspaceId,
      params.approvalId,
    );
    const normalizedDecision =
      params.decision === "run_now" ? "approve" : params.decision;
    const resolutionTag =
      params.decision === "veto"
        ? "vetoed"
        : params.decision === "reject"
          ? "rejected"
          : "approved";
    const resolvedIds: string[] = [];
    for (const inter of pending) {
      await this.#enqueueThread(inter.threadId, async () => {
        try {
          const res = await this.#store.resolveInteraction({
            id: inter.id,
            threadId: inter.threadId,
            status: "resolved",
            resolution: {
              decision: normalizedDecision,
              resolution: resolutionTag,
              source: "desktop_resolve_approval",
              ...(params.note !== undefined ? { note: params.note } : {}),
            },
          });
          this.#emitThreadEvent(res.event);
          resolvedIds.push(inter.id);
        } catch {
          // Interaction may already be resolved concurrently
        }
      });
    }
    return { resolvedIds };
  }

  async subscribe(params: {
    readonly threadId: string;
    readonly afterSeq?: number;
    readonly subscriptionId?: string;
    readonly eventLimit?: number;
    readonly messageLimit?: number;
  }): Promise<ThreadSubscribeResult> {
    return this.#enqueueThread(params.threadId, async () => {
      let snapshot: ThreadSnapshot;
      try {
        snapshot = await this.#store.getThreadSnapshot(params.threadId, {
          ...(params.messageLimit !== undefined
            ? { messageLimit: params.messageLimit }
            : {}),
        });
      } catch (err) {
        if (err instanceof Error && err.message.startsWith("PAYLOAD_TOO_LARGE:")) {
          throw new SidecarRpcError("PAYLOAD_TOO_LARGE", err.message);
        }
        throw err;
      }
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
      const epoch = (this.#threadEpochs.get(params.threadId) ?? 0) + 1;
      this.#threadEpochs.set(params.threadId, epoch);

      if (params.afterSeq === undefined) {
        let tailRes: ThreadGetEventsResult;
        try {
          tailRes = await this.#store.listThreadEventsAfter(
            params.threadId,
            snapshot.lastSeq,
            params.eventLimit,
          );
        } catch (err) {
          subs.delete(subscriptionId);
          if (subs.size === 0) this.#subscriptions.delete(params.threadId);
          if (err instanceof Error && err.message.startsWith("PAYLOAD_TOO_LARGE:")) {
            throw new SidecarRpcError("PAYLOAD_TOO_LARGE", err.message);
          }
          throw err;
        }
        try {
          await this.#assertThreadPrincipalAccess(
            params.threadId,
            snapshot.thread.workspaceConnectionId,
          );
          if (
            this.#closed ||
            !this.#subscriptions.get(params.threadId)?.has(subscriptionId)
          ) {
            throw new SidecarRpcError(
              "WORKSPACE_REVOKED",
              `Thread subscription '${subscriptionId}' was revoked`,
            );
          }
        } catch (err) {
          subs.delete(subscriptionId);
          if (subs.size === 0) this.#subscriptions.delete(params.threadId);
          throw err;
        }
        return {
          subscriptionId,
          epoch,
          snapshot,
          events: tailRes.events,
          hasMoreEvents: tailRes.hasMore,
          nextAfterSeq: tailRes.nextAfterSeq,
          gapDetected: false,
        };
      }

      const afterSeq = params.afterSeq;
      let res: ThreadGetEventsResult;
      try {
        res = await this.#store.listThreadEventsAfter(
          params.threadId,
          afterSeq,
          params.eventLimit,
        );
      } catch (err) {
        subs.delete(subscriptionId);
        if (subs.size === 0) this.#subscriptions.delete(params.threadId);
        if (err instanceof Error && err.message.startsWith("PAYLOAD_TOO_LARGE:")) {
          throw new SidecarRpcError("PAYLOAD_TOO_LARGE", err.message);
        }
        throw err;
      }
      try {
        await this.#assertThreadPrincipalAccess(
          params.threadId,
          snapshot.thread.workspaceConnectionId,
        );
        if (
          this.#closed ||
          !this.#subscriptions.get(params.threadId)?.has(subscriptionId)
        ) {
          throw new SidecarRpcError(
            "WORKSPACE_REVOKED",
            `Thread subscription '${subscriptionId}' was revoked`,
          );
        }
      } catch (err) {
        subs.delete(subscriptionId);
        if (subs.size === 0) this.#subscriptions.delete(params.threadId);
        throw err;
      }
      const gapDetected =
        afterSeq > snapshot.lastSeq ||
        (res.minSeq > 0 && afterSeq > 0 && afterSeq < res.minSeq - 1);

      return {
        subscriptionId,
        epoch,
        snapshot,
        events: res.events,
        hasMoreEvents: res.hasMore,
        nextAfterSeq: res.nextAfterSeq,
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
    readonly capabilityProfile?: CapabilityProfile;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly executionPolicy?: ExecutionPolicy;
    readonly principalKind?: string;
    readonly triggerKind?: string;
    readonly clientRequestId?: string;
  }): Promise<SendTurnResult> {
    if (this.#closed) {
      throw new Error("ThreadHost is closed");
    }
    return this.#enqueueThread(params.threadId, () =>
      this.#submitOrEnqueueSerialized(params),
    );
  }

  async #submitOrEnqueueSerialized(params: {
    readonly threadId: string;
    readonly text: string;
    readonly attachments?: readonly ThreadAttachment[];
    readonly providerId?: string;
    readonly model?: string | null;
    readonly modelOverride?: string | null;
    readonly effort?: string | null;
    readonly capabilityProfile?: CapabilityProfile;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly executionPolicy?: ExecutionPolicy;
    readonly principalKind?: string;
    readonly triggerKind?: string;
    readonly queuedInputId?: string;
    readonly clientRequestId?: string;
    readonly mode?: "normal" | "drain_queued";
  }): Promise<SendTurnResult> {
    const lifecycle = await this.#store.getTurnLifecycleState(params.threadId, {
      includeQueued: false,
      includeSessions: true,
      includeResumeMessages: true,
    });
    const thread = lifecycle.thread;
    await this.#assertThreadPrincipalAccess(
      thread.id,
      thread.workspaceConnectionId,
    );

    const threadApprovalMode: LocalApprovalMode =
      thread.executionPolicy.localApprovalMode ?? "standard";
    let rawPolicy: ExecutionPolicy;
    if (params.mode === "drain_queued" && params.executionPolicy) {
      const queuedProfile = params.executionPolicy.capabilityProfile;
      if (
        CAPABILITY_PROFILE_RANK[thread.executionPolicy.capabilityProfile] <
        CAPABILITY_PROFILE_RANK[queuedProfile]
      ) {
        throw new SidecarRpcError(
          "POLICY_DENIED",
          `Queued follow-up requires capabilityProfile '${queuedProfile}' which exceeds thread's current profile '${thread.executionPolicy.capabilityProfile}'`,
        );
      }
      const queuedApprovalMode: LocalApprovalMode =
        params.executionPolicy.localApprovalMode ?? "standard";
      if (
        LOCAL_APPROVAL_MODE_RANK[threadApprovalMode] <
        LOCAL_APPROVAL_MODE_RANK[queuedApprovalMode]
      ) {
        throw new SidecarRpcError(
          "POLICY_DENIED",
          `Queued follow-up requires localApprovalMode '${queuedApprovalMode}' which exceeds thread's current mode '${threadApprovalMode}'`,
        );
      }
      rawPolicy = {
        capabilityProfile: queuedProfile,
        localApprovalMode: queuedApprovalMode,
        workspaceAuthority: intersectWorkspaceAuthority(
          thread.executionPolicy.workspaceAuthority,
          params.executionPolicy.workspaceAuthority,
        ),
      };
    } else {
      const requestedProfile =
        params.capabilityProfile ?? params.executionPolicy?.capabilityProfile;
      if (
        requestedProfile !== undefined &&
        requestedProfile !== thread.executionPolicy.capabilityProfile
      ) {
        throw new SidecarRpcError(
          "ESCALATION_CONFIRMATION_REQUIRED",
          "Use thread.updateEnvironment with confirmEscalation to change capabilityProfile",
        );
      }
      const requestedApprovalMode =
        params.localApprovalMode ?? params.executionPolicy?.localApprovalMode;
      if (
        requestedApprovalMode !== undefined &&
        LOCAL_APPROVAL_MODE_RANK[requestedApprovalMode] >
          LOCAL_APPROVAL_MODE_RANK[threadApprovalMode]
      ) {
        throw new SidecarRpcError(
          "POLICY_DENIED",
          `Requested localApprovalMode '${requestedApprovalMode}' exceeds thread's current mode '${threadApprovalMode}'`,
        );
      }
      rawPolicy = params.executionPolicy
        ? {
            ...params.executionPolicy,
            capabilityProfile: thread.executionPolicy.capabilityProfile,
            localApprovalMode: requestedApprovalMode ?? threadApprovalMode,
          }
        : {
            ...thread.executionPolicy,
            localApprovalMode: requestedApprovalMode ?? threadApprovalMode,
          };
    }

    const validatedAttachments = this.#validateSubmittedAttachments(
      params.threadId,
      params.attachments,
    );

    const effectivePolicy: ExecutionPolicy = this.#clampCallerPolicy
      ? clampExecutionPolicy(rawPolicy, rawPolicy.capabilityProfile)
      : rawPolicy;

    if (
      !isValidProfileEnvironmentPair(
        effectivePolicy.capabilityProfile,
        thread.environmentKind,
      )
    ) {
      throw new SidecarRpcError(
        "UNSUPPORTED_PROFILE",
        `Invalid capabilityProfile '${effectivePolicy.capabilityProfile}' for environmentKind '${thread.environmentKind}'`,
      );
    }

    const previousThreadProviderId = thread.providerId ?? null;
    const nonInteractivePresets = new Set(["script", "ollama", "openclaw"]);
    const candidateProviderId = params.providerId ?? thread.providerId;
    const providerId =
      candidateProviderId &&
      (!nonInteractivePresets.has(candidateProviderId) ||
        this.#drivers.has(candidateProviderId))
        ? candidateProviderId
        : this.#defaultProviderId;
    const providerChanged =
      previousThreadProviderId !== null &&
      providerId !== previousThreadProviderId;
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
    const supportedModes =
      driver.capabilities.supportedApprovalModes ??
      deriveDefaultSupportedApprovalModes(driver.capabilities.supportedProfiles);
    const effectiveMode = effectivePolicy.localApprovalMode ?? "standard";
    if (!supportedModes.includes(effectiveMode)) {
      throw new SidecarRpcError(
        "UNSUPPORTED_PROFILE",
        `Provider '${providerId}' does not support localApprovalMode '${effectiveMode}'`,
      );
    }

    const resolvedCwd = this.#resolveSessionCwd(
      thread.id,
      thread.environmentKind,
      thread.environmentConfig,
    );
    await this.#assertWorktreeRegisteredIfManaged(
      thread.environmentKind,
      thread.environmentConfig,
      resolvedCwd,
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
    const effectiveModel =
      params.model !== undefined
        ? params.model
        : params.modelOverride !== undefined
          ? params.modelOverride
          : undefined;

    const acceptedOrQueued = await this.#store.acceptOrEnqueueTurn({
      threadId: params.threadId,
      turnId,
      userMessageId,
      text: params.text,
      attachments: validatedAttachments,
      providerSessionId: null,
      principalKind,
      triggerKind,
      providerId,
      ...(effectiveModel !== undefined ? { model: effectiveModel } : {}),
      ...(params.modelOverride !== undefined
        ? { modelOverride: params.modelOverride }
        : {}),
      ...(params.effort !== undefined ? { effort: params.effort } : {}),
      providerSpecified: params.providerId !== undefined,
      modelSpecified: effectiveModel !== undefined,
      effortSpecified: params.effort !== undefined,
      executionPolicy: effectivePolicy,
      ...(params.queuedInputId ? { queuedInputId: params.queuedInputId } : {}),
      ...(params.clientRequestId
        ? { clientRequestId: params.clientRequestId }
        : {}),
      ...(params.mode ? { mode: params.mode } : {}),
    });

    if (acceptedOrQueued.queued) {
      if (!acceptedOrQueued.idempotentHit) {
        this.#emitThreadEvent(acceptedOrQueued.event);
        this.#notifyWorkspaceThreadSummary(acceptedOrQueued.thread);
      }
      return {
        threadId: params.threadId,
        turnId: null,
        acceptedSeq: acceptedOrQueued.event.seq,
        queued: true,
        queuedInput: acceptedOrQueued.queuedInput,
        queuedInputId: acceptedOrQueued.queuedInput.id,
        ...(acceptedOrQueued.clientRequestId
          ? { clientRequestId: acceptedOrQueued.clientRequestId }
          : {}),
      };
    }

    if (!acceptedOrQueued.idempotentHit) {
      const abortController = new AbortController();
      this.#markTurnActive(
        acceptedOrQueued.turn.id,
        params.threadId,
        null,
        abortController,
      );
      for (const ev of acceptedOrQueued.updatedThreadEvents) {
        this.#emitThreadEvent(ev);
      }
      this.#emitThreadEvent(acceptedOrQueued.event);
      this.#notifyWorkspaceThreadSummary(acceptedOrQueued.thread);

      const resolvedModel =
        effectiveModel !== undefined
          ? effectiveModel
          : providerChanged
            ? null
            : acceptedOrQueued.thread.model;
      const resolvedEffort =
        params.effort !== undefined
          ? params.effort
          : providerChanged
            ? null
            : (acceptedOrQueued.thread.effort ?? null);
      void this.#launchTurnAsync({
        thread: acceptedOrQueued.thread,
        providerSessions: lifecycle.providerSessions,
        resumeMessages: lifecycle.resumeMessages,
        driver,
        providerId,
        model: resolvedModel,
        effort: resolvedEffort,
        prompt: params.text,
        attachments: validatedAttachments,
        capabilityProfile: effectivePolicy.capabilityProfile,
        executionPolicy: effectivePolicy,
        turnId: acceptedOrQueued.turn.id,
        principalKind,
        triggerKind,
        memberId: connectionMemberId,
        connectionGeneration,
        abortController,
      });
    }

    return {
      threadId: params.threadId,
      turnId: acceptedOrQueued.turn.id,
      acceptedSeq: acceptedOrQueued.event.seq,
      queued: false,
      ...(acceptedOrQueued.clientRequestId
        ? { clientRequestId: acceptedOrQueued.clientRequestId }
        : {}),
    };
  }

  async #launchTurnAsync(params: {
    readonly thread: ThreadSummary;
    readonly providerSessions: readonly ProviderSession[];
    readonly resumeMessages: readonly ThreadMessage[];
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
    const sendTurnOnActiveSession = async (
      sessionToUse: EnsuredDriverSession,
      entry: ActiveTurnEntry,
    ): Promise<void> => {
      entry.sessionId = sessionToUse.session.id;
      entry.resumedFromRemoteSessionId =
        sessionToUse.resumedFromRemoteSessionId;

      await this.#store.updateTurnStatus({
        turnId,
        threadId: thread.id,
        status: "accepted",
        providerSessionId: sessionToUse.session.id,
      });

      const summaryToUse = sessionToUse.fallbackHistorySummary;
      if (summaryToUse) {
        sessionToUse.fallbackHistorySummary = null;
        const liveSession = this.#sessionsByThread.get(thread.id);
        if (liveSession) {
          liveSession.fallbackHistorySummary = null;
        }
      }
      const effectivePrompt = summaryToUse
        ? `[Resumed conversation context]\n${summaryToUse}\n\n[Current message]\n${params.prompt}`
        : params.prompt;

      await sessionToUse.handle.sendTurn({
        turnId,
        prompt: effectivePrompt,
        ...(params.attachments !== undefined
          ? { attachments: params.attachments }
          : {}),
        model: params.model,
        effort: params.effort,
        executionPolicy: params.executionPolicy,
        gatewayUrl: sessionToUse.gatewayUrl,
        gatewayToken: sessionToUse.gatewayToken,
      });
    };

    try {
      if (abortController.signal.aborted || this.#closed) {
        return;
      }

      const activeSession = await this.#ensureDriverSessionOutsideQueue({
        thread,
        providerSessions: params.providerSessions,
        resumeMessages: params.resumeMessages,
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
        abortController,
      });

      if (!activeSession || abortController.signal.aborted || this.#closed) {
        if (
          !abortController.signal.aborted &&
          !this.#closed &&
          this.#activeTurns.has(turnId)
        ) {
          await this.#enqueueThread(thread.id, () =>
            this.#terminalizeTurn({
              threadId: thread.id,
              turnId,
              status: "failed",
              errorCode: "PROTOCOL_ERROR",
              errorMessage: "Failed to acquire active provider session",
              dispatchNextQueued: false,
            }),
          ).catch(() => {});
        }
        this.#markTurnInactive(turnId);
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
      activeEntry.releaseSlot = releaseSlot;

      let latestDeadSession: ProviderSession = activeSession.session;
      const runResumeFallbackOutsideQueue = async () => {
        try {
          if (abortController.signal.aborted || this.#closed) return;
          const freshSummary = buildConversationResumeSummary(
            params.resumeMessages,
          );
          const deadRemoteId =
            latestDeadSession.remoteSessionId ??
            activeEntry.resumedFromRemoteSessionId;

          await this.#enqueueThread(thread.id, async () => {
            const currentLive = this.#sessionsByThread.get(thread.id);
            if (currentLive && currentLive.session.id === latestDeadSession.id) {
              this.#sessionsByThread.delete(thread.id);
              await this.#closeActiveSession(currentLive, "manual");
            }
            await this.#store
              .upsertProviderSession({
                ...latestDeadSession,
                status: "closed",
                remoteSessionId: null,
                updatedAt: new Date().toISOString(),
              })
              .catch(() => {});
            if (deadRemoteId) {
              const allSessions = await this.#store
                .listProviderSessions(thread.id)
                .catch(() => []);
              for (const ps of allSessions) {
                if (
                  ps.id !== latestDeadSession.id &&
                  ps.remoteSessionId === deadRemoteId
                ) {
                  await this.#store
                    .upsertProviderSession({
                      ...ps,
                      status: "closed",
                      remoteSessionId: null,
                      updatedAt: new Date().toISOString(),
                    })
                    .catch(() => {});
                }
              }
            }
            try {
              activeEntry.releaseSlot?.();
            } catch {
              // ignore
            }
            activeEntry.releaseSlot = undefined;
          });

          if (abortController.signal.aborted || this.#closed) return;

          const freshSession = await this.#ensureDriverSessionOutsideQueue({
            thread,
            providerSessions: params.providerSessions,
            resumeMessages: params.resumeMessages,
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
            abortController,
            forceFreshFallbackSummary: freshSummary,
          });
          if (!freshSession || abortController.signal.aborted || this.#closed) {
            return;
          }
          latestDeadSession = freshSession.session;

          let freshSlot: (() => void) | undefined;
          if (
            this.#sessionPool &&
            this.#sessionPool.getSession(freshSession.session.id)
          ) {
            freshSlot = await this.#sessionPool.acquireTurnSlot(
              freshSession.session.id,
              abortController.signal,
            );
          }
          if (abortController.signal.aborted || this.#closed) {
            freshSlot?.();
            return;
          }
          if (!this.#activeTurns.has(turnId)) {
            freshSlot?.();
            return;
          }
          activeEntry.releaseSlot = freshSlot;
          await sendTurnOnActiveSession(freshSession, activeEntry);
        } catch (fallbackErr) {
          if (abortController.signal.aborted || this.#closed) {
            this.#markTurnInactive(turnId);
            return;
          }
          const message =
            fallbackErr instanceof Error
              ? fallbackErr.message
              : String(fallbackErr);
          const errorCode =
            fallbackErr &&
            typeof fallbackErr === "object" &&
            typeof (fallbackErr as { code?: unknown }).code === "string"
              ? (fallbackErr as { code: string }).code
              : "PROTOCOL_ERROR";
          await this.#enqueueThread(thread.id, () =>
            this.#terminalizeTurn({
              threadId: thread.id,
              turnId,
              status: "failed",
              errorCode,
              errorMessage: message,
              dispatchNextQueued: false,
            }),
          ).catch(() => {});
        }
      };

      activeEntry.retryFromResumeFailure = runResumeFallbackOutsideQueue;

      try {
        await sendTurnOnActiveSession(activeSession, activeEntry);
      } catch (sendErr) {
        const sendCode =
          sendErr &&
          typeof sendErr === "object" &&
          typeof (sendErr as { code?: unknown }).code === "string"
            ? (sendErr as { code: string }).code
            : null;
        if (
          sendCode === "RESUME_FAILED" &&
          activeEntry.resumedFromRemoteSessionId &&
          !activeEntry.hadOutputOrToolCall &&
          !activeEntry.resumeFallbackAttempted &&
          !abortController.signal.aborted &&
          !this.#closed
        ) {
          activeEntry.resumeFallbackAttempted = true;
          await runResumeFallbackOutsideQueue();
        } else {
          throw sendErr;
        }
      }
    } catch (err) {
      const activeSess = this.#sessionsByThread.get(thread.id);
      if (activeSess?.gatewaySessionId && this.#gateway) {
        this.#gateway.fenceTurn(activeSess.gatewaySessionId, turnId);
      }
      if (abortController.signal.aborted || this.#closed) {
        this.#markTurnInactive(turnId);
        return;
      }
      const message = err instanceof Error ? err.message : String(err);
      const errorCode =
        err &&
        typeof err === "object" &&
        typeof (err as { code?: unknown }).code === "string"
          ? ((err as { code: string }).code as string)
          : "PROTOCOL_ERROR";
      await this.#enqueueThread(thread.id, () =>
        this.#terminalizeTurn({
          threadId: thread.id,
          turnId,
          status: "failed",
          errorCode,
          errorMessage: message,
          dispatchNextQueued: false,
        }),
      ).catch(() => {});
    }
  }

  async #ensureDriverSessionOutsideQueue(params: {
    readonly thread: ThreadSummary;
    readonly providerSessions: readonly ProviderSession[];
    readonly resumeMessages: readonly ThreadMessage[];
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
    readonly abortController: AbortController;
    readonly forceFreshFallbackSummary?: string | null | undefined;
  }): Promise<EnsuredDriverSession | null> {
    const desiredCwd = this.#resolveSessionCwd(
      params.thread.id,
      params.thread.environmentKind,
      params.thread.environmentConfig,
    );
    const forceFresh = params.forceFreshFallbackSummary !== undefined;

    const targetModel = params.model ?? null;
    const targetEffort = params.effort ?? null;

    // Step 1: Under #enqueueThread, inspect reusable session or prepare to start a fresh one.
    const prep = await this.#enqueueThread(params.thread.id, async () => {
      if (
        params.abortController.signal.aborted ||
        this.#closed ||
        !this.#activeTurns.has(params.turnId)
      ) {
        return { kind: "aborted" as const };
      }

      const existing = this.#sessionsByThread.get(params.thread.id);
      const inPool =
        !this.#sessionPool ||
        !existing ||
        Boolean(this.#sessionPool.getSession(existing.session.id));
      const structuralMatch =
        !forceFresh &&
        existing &&
        existing.selectionInFlightToken == null &&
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
        existing.session.status !== "broken";

      if (structuralMatch) {
        const selectionMatches =
          (existing.session.model ?? null) === targetModel &&
          (existing.session.effort ?? null) === targetEffort;
        if (selectionMatches) {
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
            const reused: EnsuredDriverSession = {
              ...existing,
              gatewayUrl:
                this.#gateway?.baseUrl && existing.gatewaySessionId
                  ? `${this.#gateway.baseUrl}/mcp/${existing.gatewaySessionId}`
                  : null,
              gatewayToken: null,
              fallbackHistorySummary: existing.fallbackHistorySummary,
              resumedFromRemoteSessionId: null,
            };
            return { kind: "reused" as const, session: reused };
          }
        } else if (typeof existing.handle.applySelection === "function") {
          const canUpdateGateway = Boolean(
            !this.#gateway || !this.#connectionRegistry || existing.gatewaySessionId,
          );
          if (canUpdateGateway) {
            const applyToken = ++this.#nextSelectionMutationToken;
            existing.selectionInFlightToken = applyToken;
            return {
              kind: "apply_selection" as const,
              sessionRef: existing,
              sessionId: existing.session.id,
              handle: existing.handle,
              applyToken,
            };
          }
        }
      }

      let resumeRemoteSessionId: string | null = null;
      let failedPriorSession: ProviderSession | null = null;
      if (existing) {
        const resettingSelection =
          (targetModel === null && (existing.session.model ?? null) !== null) ||
          (targetEffort === null && (existing.session.effort ?? null) !== null);
        const selectionInFlight = existing.selectionInFlightToken != null;
        if (
          !forceFresh &&
          !resettingSelection &&
          !selectionInFlight &&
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
        await this.#closeActiveSession(existing, "manual", selectionInFlight);
      } else if (!forceFresh && params.driver.capabilities.durableResume) {
        const prior = [...params.providerSessions]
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
        const resettingFromPrior =
          prior !== undefined &&
          ((targetModel === null && (prior.model ?? null) !== null) ||
            (targetEffort === null && (prior.effort ?? null) !== null));
        if (prior && !resettingFromPrior) {
          resumeRemoteSessionId = prior.remoteSessionId;
          failedPriorSession = prior;
        }
      }

      return {
        kind: "start" as const,
        resumeRemoteSessionId,
        failedPriorSession,
      };
    });

    if (prep.kind === "aborted") {
      return null;
    }
    if (prep.kind === "reused") {
      return prep.session;
    }

    const validateSessionCommitFence =
      async (): Promise<SidecarRpcError | null> => {
        try {
          const latestSnap = await this.#store.getTurnLifecycleState(
            params.thread.id,
            { turnId: params.turnId, includeQueued: false },
          );
          const latestTurn = latestSnap.turn;
          if (
            !latestTurn ||
            (latestTurn.status !== "accepted" && latestTurn.status !== "running")
          ) {
            return new SidecarRpcError(
              "CONFLICT",
              `Turn '${params.turnId}' is no longer active during session commit`,
            );
          }
          await this.#assertThreadPrincipalAccess(
            params.thread.id,
            latestSnap.thread.workspaceConnectionId,
          );
          const currentCwd = this.#resolveSessionCwd(
            params.thread.id,
            latestSnap.thread.environmentKind,
            latestSnap.thread.environmentConfig,
          );
          if (
            latestSnap.thread.workspaceConnectionId !==
              params.thread.workspaceConnectionId ||
            latestSnap.thread.executionPolicy.capabilityProfile !==
              params.capabilityProfile ||
            latestSnap.thread.environmentKind !==
              params.thread.environmentKind ||
            currentCwd !== desiredCwd
          ) {
            return new SidecarRpcError(
              "CONFLICT",
              "Thread environment or workspace changed during driver startup",
            );
          }
          if (this.#connectionRegistry) {
            const liveConn = this.#connectionRegistry.getConnection(
              latestSnap.thread.workspaceConnectionId,
            );
            if (
              !liveConn ||
              liveConn.status !== "connected" ||
              liveConn.memberId !== params.memberId ||
              liveConn.generation !== params.connectionGeneration
            ) {
              return new SidecarRpcError(
                "UNAUTHENTICATED",
                "Workspace connection invalidated during driver startup",
              );
            }
          }
          return null;
        } catch (err) {
          if (err instanceof SidecarRpcError || err instanceof PolicyError) {
            return new SidecarRpcError(err.code, err.message);
          }
          return new SidecarRpcError(
            "PROTOCOL_ERROR",
            err instanceof Error ? err.message : String(err),
          );
        }
      };

    const evictOrCloseLiveSession = async (
      live: ActiveThreadSession,
    ): Promise<void> => {
      if (this.#sessionsByThread.get(params.thread.id) === live) {
        this.#sessionsByThread.delete(params.thread.id);
      }
      await this.#closeActiveSession(live, "manual", true);
    };

    let skipResumeAfterApplyFailure = false;
    if (prep.kind === "apply_selection") {
      let applied = false;
      try {
        applied = await prep.handle.applySelection!({
          model: targetModel,
          effort: targetEffort,
        });
      } catch (applyErr) {
        await this.#enqueueThread(params.thread.id, async () => {
          const live = this.#sessionsByThread.get(params.thread.id);
          const isSameInFlightSession =
            live === prep.sessionRef &&
            live.session.id === prep.sessionId &&
            live.selectionInFlightToken === prep.applyToken;
          if (prep.sessionRef.selectionInFlightToken === prep.applyToken) {
            prep.sessionRef.selectionInFlightToken = null;
          }
          if (isSameInFlightSession) {
            await evictOrCloseLiveSession(live);
          } else {
            await this.#closeActiveSession(prep.sessionRef, "manual", true);
          }
        }).catch(() => {});
        throw applyErr;
      }

      const postApply = await this.#enqueueThread(params.thread.id, async () => {
        const abortedOrClosed =
          params.abortController.signal.aborted ||
          this.#closed ||
          !this.#activeTurns.has(params.turnId);
        const live = this.#sessionsByThread.get(params.thread.id);
        const isSameInFlightSession =
          live === prep.sessionRef &&
          live.session.id === prep.sessionId &&
          live.selectionInFlightToken === prep.applyToken;
        if (prep.sessionRef.selectionInFlightToken === prep.applyToken) {
          prep.sessionRef.selectionInFlightToken = null;
        }

        if (abortedOrClosed) {
          if (isSameInFlightSession) {
            await evictOrCloseLiveSession(live);
          } else {
            await this.#closeActiveSession(prep.sessionRef, "manual", true);
          }
          return { kind: "aborted" as const };
        }

        if (
          applied &&
          isSameInFlightSession &&
          live.session.status !== "closed" &&
          live.session.status !== "broken"
        ) {
          const fenceError = await validateSessionCommitFence();
          if (fenceError) {
            await evictOrCloseLiveSession(live);
            return { kind: "fence_failed" as const, error: fenceError };
          }
          let gatewayOk = Boolean(
            !this.#gateway || !this.#connectionRegistry || live.gatewaySessionId,
          );
          if (gatewayOk && this.#gateway && live.gatewaySessionId) {
            try {
              this.#gateway.updateSessionTurn(live.gatewaySessionId, {
                turnId: params.turnId,
                executionPolicy: params.executionPolicy,
                principalKind: params.principalKind,
                triggerKind: params.triggerKind,
              });
            } catch {
              gatewayOk = false;
            }
          }
          if (gatewayOk) {
            const updatedSession: ProviderSession = {
              ...live.session,
              model: targetModel,
              effort: targetEffort,
              updatedAt: new Date().toISOString(),
            };
            live.session = updatedSession;
            const updatedLive: EnsuredDriverSession = {
              ...live,
              gatewayUrl:
                this.#gateway?.baseUrl && live.gatewaySessionId
                  ? `${this.#gateway.baseUrl}/mcp/${live.gatewaySessionId}`
                  : null,
              gatewayToken: null,
              fallbackHistorySummary: live.fallbackHistorySummary,
              resumedFromRemoteSessionId: null,
            };
            this.#sessionsByThread.set(params.thread.id, live);
            await this.#store.upsertProviderSession(updatedSession);
            return { kind: "reused" as const, session: updatedLive };
          }
        }
        // applySelection returned false (or session vanished / was displaced): cleanly close & start fresh WITHOUT resumeRemoteSessionId
        if (isSameInFlightSession) {
          await evictOrCloseLiveSession(live);
        } else {
          await this.#closeActiveSession(prep.sessionRef, "manual", true);
        }
        return { kind: "restart" as const };
      });

      if (postApply.kind === "aborted") {
        return null;
      }
      if (postApply.kind === "fence_failed") {
        throw postApply.error;
      }
      if (postApply.kind === "reused") {
        return postApply.session;
      }
      skipResumeAfterApplyFailure = true;
    }

    // Step 2: Start or resume driver session OUTSIDE #enqueueThread so hung driver init never blocks queue.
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
      if (params.abortController.signal.aborted || this.#closed) {
        throw new SidecarRpcError("INTERRUPTED", "Turn interrupted before driver startup");
      }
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
        const startParams = {
          sessionId,
          threadId: params.thread.id,
          workspaceConnectionId: params.thread.workspaceConnectionId,
          remoteSessionId: remoteIdToTry,
          ...(historySummary ? { fallbackHistorySummary: historySummary } : {}),
          capabilityProfile: params.capabilityProfile,
          localApprovalMode: params.executionPolicy.localApprovalMode ?? "standard",
          environmentKind: params.thread.environmentKind,
          cwd: desiredCwd,
          model: params.model,
          effort: params.effort,
          gatewayUrl,
          gatewayToken,
          appDataDir: this.#appDataDir,
          resolvedPath: this.#resolvedPath,
          signal: params.abortController.signal,
          ...(this.#providerOverrides[params.providerId] !== undefined
            ? { overridePath: this.#providerOverrides[params.providerId]! }
            : {}),
        };
        const handle = await params.driver.startOrResumeSession(
          startParams,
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

    const resumeRemoteSessionId = skipResumeAfterApplyFailure
      ? null
      : prep.kind === "start"
        ? prep.resumeRemoteSessionId
        : null;
    const failedPriorSession =
      skipResumeAfterApplyFailure || prep.kind !== "start"
        ? null
        : prep.failedPriorSession;

    let started: Awaited<ReturnType<typeof startNewSession>>;
    let fallbackHistorySummary: string | null =
      params.forceFreshFallbackSummary ?? null;
    if (
      fallbackHistorySummary === null &&
      !resumeRemoteSessionId &&
      params.resumeMessages.length > 0 &&
      params.providerSessions.length > 0
    ) {
      const built = buildConversationResumeSummary(params.resumeMessages);
      if (built) {
        fallbackHistorySummary = built;
      }
    }
    let resumedFromRemoteSessionId: string | null = resumeRemoteSessionId;

    try {
      started = await startNewSession(
        resumeRemoteSessionId,
        fallbackHistorySummary,
      );
    } catch (resumeErr) {
      if (
        !resumeRemoteSessionId ||
        params.abortController.signal.aborted ||
        this.#closed
      ) {
        throw resumeErr;
      }
      resumedFromRemoteSessionId = null;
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
      for (const ps of params.providerSessions) {
        if (
          ps.id !== failedPriorSession?.id &&
          ps.remoteSessionId === resumeRemoteSessionId
        ) {
          await this.#store
            .upsertProviderSession({
              ...ps,
              status: "closed",
              remoteSessionId: null,
              updatedAt: new Date().toISOString(),
            })
            .catch(() => {});
        }
      }
      this.#hooks.onDiagnostic?.(
        `Durable resume failed for thread ${params.thread.id} (${resumeRemoteSessionId}), falling back to fresh session: ${resumeErr instanceof Error ? resumeErr.message : String(resumeErr)}`,
      );
      fallbackHistorySummary = buildConversationResumeSummary(
        params.resumeMessages,
      );
      started = await startNewSession(null, fallbackHistorySummary);
    }

    // Step 3: Post-abort / post-revocation session commit fence inside #enqueueThread.
    const committed = await this.#enqueueThread(params.thread.id, async () => {
      const abortedOrClosed =
        params.abortController.signal.aborted ||
        this.#closed ||
        !this.#activeTurns.has(params.turnId);
      let fenceError: SidecarRpcError | null = null;

      if (!abortedOrClosed) {
        fenceError = await validateSessionCommitFence();
      }

      if (abortedOrClosed || fenceError) {
        if (started.gatewaySessionId && this.#gateway) {
          this.#gateway.revokeSession(started.gatewaySessionId);
        }
        if (
          this.#sessionPool &&
          this.#sessionPool.getSession(started.sessionRecord.id)
        ) {
          await this.#sessionPool
            .evictSession(started.sessionRecord.id, "manual")
            .catch(() => {});
        } else {
          await started.handle.close().catch(() => {});
        }
        await this.#store
          .upsertProviderSession({
            ...started.sessionRecord,
            status: "closed",
            remoteSessionId: null,
            updatedAt: new Date().toISOString(),
          })
          .catch(() => {});
        if (fenceError && !abortedOrClosed) {
          throw fenceError;
        }
        return null;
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
        selectionInFlightToken: null,
      };
      this.#sessionsByThread.set(params.thread.id, active);
      return {
        ...active,
        gatewayUrl: started.gatewayUrl,
        gatewayToken: started.gatewayToken,
        fallbackHistorySummary,
        resumedFromRemoteSessionId,
      };
    });

    return committed;
  }

  #getOrCreateStreamBuffer(
    threadId: string,
    turnId: string,
    sessionId: string | null,
  ): StreamBuffer {
    const existing = this.#streamBuffers.get(turnId);
    if (existing) {
      return existing;
    }
    const created: StreamBuffer = {
      threadId,
      turnId,
      messageId: `msg-${randomUUID()}`,
      answerBlockId: `blk-${randomUUID()}`,
      reasoningBlockId: `blk-${randomUUID()}`,
      sessionId,
      accumulatedText: "",
      accumulatedReasoning: "",
      pendingAnswerDelta: "",
      pendingReasoningDelta: "",
      blockOrder: [],
      persisted: false,
      timer: null,
    };
    this.#streamBuffers.set(turnId, created);
    return created;
  }

  #buildMessageBlocks(buf: StreamBuffer): MessageContentBlock[] {
    const blocks: MessageContentBlock[] = [];
    for (const kind of buf.blockOrder) {
      if (kind === "reasoning" && buf.accumulatedReasoning.length > 0) {
        blocks.push({
          id: buf.reasoningBlockId,
          kind: "reasoning",
          text: buf.accumulatedReasoning,
        });
      } else if (kind === "answer" && buf.accumulatedText.length > 0) {
        blocks.push({
          id: buf.answerBlockId,
          kind: "answer",
          text: buf.accumulatedText,
        });
      }
    }
    if (
      buf.accumulatedReasoning.length > 0 &&
      !blocks.some((b) => b.kind === "reasoning")
    ) {
      blocks.unshift({
        id: buf.reasoningBlockId,
        kind: "reasoning",
        text: buf.accumulatedReasoning,
      });
    }
    if (
      buf.accumulatedText.length > 0 &&
      !blocks.some((b) => b.kind === "answer")
    ) {
      blocks.push({
        id: buf.answerBlockId,
        kind: "answer",
        text: buf.accumulatedText,
      });
    }
    return blocks;
  }

  async #flushStreamBuffer(
    turnId: string,
    finalize: boolean,
  ): Promise<ThreadMessage | undefined> {
    const buf = this.#streamBuffers.get(turnId);
    if (!buf) return undefined;
    if (buf.timer) {
      clearTimeout(buf.timer);
      buf.timer = null;
    }

    let persistedMessage: ThreadMessage | undefined;
    const hasContent =
      buf.accumulatedText.length > 0 || buf.accumulatedReasoning.length > 0;
    if (hasContent || (finalize && buf.persisted)) {
      const blocks = this.#buildMessageBlocks(buf);
      persistedMessage = await this.#store.upsertMessage({
        id: buf.messageId,
        threadId: buf.threadId,
        turnId: buf.turnId,
        role: "assistant",
        content: {
          text: buf.accumulatedText,
          ...(buf.accumulatedReasoning
            ? { reasoning: buf.accumulatedReasoning }
            : {}),
          ...(blocks.length > 0 ? { blocks } : {}),
        },
        finalized: finalize,
      });
      buf.persisted = true;

      if (buf.pendingReasoningDelta.length > 0) {
        this.#hooks.onStreamDelta?.({
          threadId: buf.threadId,
          turnId: buf.turnId,
          messageId: buf.messageId,
          blockId: buf.reasoningBlockId,
          blockKind: "reasoning",
          delta: buf.pendingReasoningDelta,
        });
        buf.pendingReasoningDelta = "";
      }
      if (buf.pendingAnswerDelta.length > 0) {
        this.#hooks.onStreamDelta?.({
          threadId: buf.threadId,
          turnId: buf.turnId,
          messageId: buf.messageId,
          blockId: buf.answerBlockId,
          blockKind: "answer",
          delta: buf.pendingAnswerDelta,
        });
        buf.pendingAnswerDelta = "";
      }
    }

    if (finalize) {
      this.#streamBuffers.delete(turnId);
    }
    return persistedMessage;
  }

  async #terminalizeTurn(params: {
    readonly threadId: string;
    readonly turnId: string;
    readonly status: "completed" | "interrupted" | "failed" | "unknown_outcome";
    readonly providerSessionId?: string | null;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
    readonly rateLimitResetAt?: string | null;
    readonly reason?: string | null;
    readonly finalText?: string | undefined;
    readonly dispatchNextQueued?: boolean;
  }): Promise<boolean> {
    const initialState = await this.#store.getTurnLifecycleState(
      params.threadId,
      { turnId: params.turnId, includeQueued: false },
    );
    const initialTurn = initialState.turn;
    if (
      !initialTurn ||
      initialTurn.status === "completed" ||
      initialTurn.status === "interrupted" ||
      initialTurn.status === "failed" ||
      initialTurn.status === "unknown_outcome"
    ) {
      this.#markTurnInactive(params.turnId);
      const staleBuf = this.#streamBuffers.get(params.turnId);
      if (staleBuf) {
        if (staleBuf.timer) clearTimeout(staleBuf.timer);
        this.#streamBuffers.delete(params.turnId);
      }
      return false;
    }

    const activeSess = this.#sessionsByThread.get(params.threadId);
    if (activeSess?.gatewaySessionId && this.#gateway) {
      await this.#gateway.fenceTurnAndAwait(
        activeSess.gatewaySessionId,
        params.turnId,
      );
      if (params.status === "interrupted") {
        this.#gateway.revokeSession(activeSess.gatewaySessionId);
        activeSess.gatewaySessionId = null;
      }
    } else if (this.#gateway) {
      await this.#gateway.cancelPendingForTurnAndAwait(params.turnId);
    }

    // Re-read lifecycle state AFTER gateway fencing so settled dispatches / denied confirmations are observed.
    const snapshot = await this.#store.getTurnLifecycleState(params.threadId, {
      turnId: params.turnId,
      includeQueued: false,
    });

    if (params.status === "completed" && params.finalText) {
      const existingBuf = this.#streamBuffers.get(params.turnId);
      if (!existingBuf || existingBuf.accumulatedText.length === 0) {
        const buf = this.#getOrCreateStreamBuffer(
          params.threadId,
          params.turnId,
          params.providerSessionId ?? null,
        );
        if (!buf.blockOrder.includes("answer")) {
          buf.blockOrder.push("answer");
        }
        buf.accumulatedText = params.finalText;
        buf.pendingAnswerDelta += params.finalText;
      }
    }

    const flushedMsg = await this.#flushStreamBuffer(params.turnId, true);
    const existingAssistantMsg =
      flushedMsg ?? snapshot.assistantMessageForTurn ?? undefined;

    let effectiveStatus: TurnStatus = params.status;
    let effectiveErrorMessage = params.errorMessage ?? null;
    if (
      snapshot.toolExecutions.some(
        (te) =>
          te.turnId === params.turnId &&
          (te.status === "unknown_outcome" ||
            te.status === "dispatched" ||
            te.status === "confirmed"),
      )
    ) {
      effectiveStatus = "unknown_outcome";
      effectiveErrorMessage =
        effectiveErrorMessage ??
        "Turn ended with an unverified external tool execution";
    }

    const interactionResolutionStatus =
      effectiveStatus === "interrupted" ? "cancelled" : "expired";
    const interactionReason =
      effectiveStatus === "interrupted"
        ? (params.reason ?? "turn_interrupted")
        : (params.errorCode ?? effectiveStatus);
    for (const inter of snapshot.interactions) {
      if (
        inter.turnId === params.turnId &&
        inter.status === "pending" &&
        inter.kind !== "workspace_approval_link"
      ) {
        try {
          const resolved = await this.#store.resolveInteraction({
            id: inter.id,
            threadId: params.threadId,
            status: interactionResolutionStatus,
            resolution: { reason: interactionReason },
          });
          this.#emitThreadEvent(resolved.event);
        } catch {
          // Interaction may already be expired/resolved concurrently
        }
      }
    }

    const eventKind =
      effectiveStatus === "completed"
        ? "turn_completed"
        : effectiveStatus === "interrupted"
          ? "turn_interrupted"
          : effectiveStatus === "unknown_outcome"
            ? "turn_unknown_outcome"
            : "turn_failed";

    const eventPayload: Record<string, unknown> =
      effectiveStatus === "completed"
        ? { turnId: params.turnId }
        : effectiveStatus === "interrupted"
          ? { turnId: params.turnId, reason: params.reason ?? null }
          : effectiveStatus === "unknown_outcome"
            ? {
                turnId: params.turnId,
                ...(effectiveErrorMessage
                  ? { errorMessage: effectiveErrorMessage }
                  : {}),
              }
            : {
                turnId: params.turnId,
                errorCode: params.errorCode ?? "PROTOCOL_ERROR",
                errorMessage: effectiveErrorMessage ?? "Turn failed",
                ...(params.rateLimitResetAt !== undefined &&
                params.rateLimitResetAt !== null
                  ? { rateLimitResetAt: params.rateLimitResetAt }
                  : {}),
              };

    const res = await this.#store.updateTurnStatus({
      turnId: params.turnId,
      threadId: params.threadId,
      status: effectiveStatus,
      ...(params.providerSessionId !== undefined
        ? { providerSessionId: params.providerSessionId }
        : {}),
      ...(effectiveStatus === "failed"
        ? { errorCode: params.errorCode ?? "PROTOCOL_ERROR" }
        : {}),
      ...(effectiveErrorMessage !== null
        ? { errorMessage: effectiveErrorMessage }
        : {}),
      ...(params.rateLimitResetAt !== undefined
        ? { rateLimitResetAt: params.rateLimitResetAt }
        : {}),
      ...(existingAssistantMsg
        ? { assistantMessageId: existingAssistantMsg.id }
        : {}),
      eventKind,
      eventPayload,
    });
    this.#markTurnInactive(params.turnId);
    if (res.event) {
      this.#emitThreadEvent(res.event);
    }
    await this.#notifyWorkspaceThreadById(params.threadId);

    if (effectiveStatus === "failed") {
      await this.#emitThreadNotification({
        kind: "failed",
        thread: snapshot.thread,
        body: "Turn failed — open thread to inspect.",
      });
    } else if (effectiveStatus === "unknown_outcome") {
      await this.#emitThreadNotification({
        kind: "failed",
        thread: snapshot.thread,
        body: "Turn ended with an unverified outcome — open thread to inspect.",
      });
    } else if (
      effectiveStatus === "completed" &&
      (snapshot.thread.originKind === "automation" ||
        snapshot.thread.originKind === "schedule" ||
        snapshot.thread.originKind === "agent_run")
    ) {
      const origin = snapshot.thread.originRef
        ? sanitizeNotificationText(snapshot.thread.originRef, 60)
        : "";
      await this.#emitThreadNotification({
        kind: "completed",
        thread: snapshot.thread,
        body: origin ? `${origin} completed.` : "Run completed.",
      });
    }

    if (
      params.dispatchNextQueued !== false &&
      (effectiveStatus === "completed" || effectiveStatus === "interrupted")
    ) {
      await this.#dispatchNextQueuedInput(params.threadId);
    }

    return true;
  }

  async #handleDriverEvent(
    threadId: string,
    sessionId: string,
    event: DriverSessionEvent,
  ): Promise<void> {
    if (this.#closed) return;

    if ("turnId" in event && typeof event.turnId === "string") {
      const activeEntry = this.#activeTurns.get(event.turnId);
      if (
        activeEntry &&
        activeEntry.sessionId !== null &&
        activeEntry.sessionId !== sessionId
      ) {
        return;
      }
    }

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
          active.session = updated;
          await this.#store.upsertProviderSession(updated);
        }
        return;
      }

      case "turn_started": {
        const activeEntry = this.#activeTurns.get(event.turnId);
        if (!activeEntry) {
          return;
        }
        const snapshot = await this.#store.getTurnLifecycleState(threadId, {
          turnId: event.turnId,
          includeQueued: false,
        });
        const turn = snapshot.turn;
        if (!turn || turn.status !== "accepted") return;
        const res = await this.#store.updateTurnStatus({
          turnId: event.turnId,
          threadId,
          status: "running",
          providerSessionId: sessionId,
          eventKind: "turn_started",
          eventPayload: { turnId: event.turnId, providerSessionId: sessionId },
        });
        if (res.event) this.#emitThreadEvent(res.event);
        await this.#notifyWorkspaceThreadById(threadId);
        return;
      }

      case "assistant_delta": {
        const activeEntry = this.#activeTurns.get(event.turnId);
        if (!activeEntry) {
          return;
        }
        if (event.delta.length > 0) {
          activeEntry.hadOutputOrToolCall = true;
        }
        const buf = this.#getOrCreateStreamBuffer(
          threadId,
          event.turnId,
          sessionId,
        );
        if (event.reasoning) {
          if (!buf.blockOrder.includes("reasoning")) {
            buf.blockOrder.push("reasoning");
          }
          buf.accumulatedReasoning += event.delta;
          buf.pendingReasoningDelta += event.delta;
        } else {
          if (!buf.blockOrder.includes("answer")) {
            buf.blockOrder.push("answer");
          }
          buf.accumulatedText += event.delta;
          buf.pendingAnswerDelta += event.delta;
        }
        if (!buf.timer) {
          buf.timer = setTimeout(() => {
            void this.#enqueueThread(threadId, () =>
              this.#flushStreamBuffer(event.turnId, false),
            );
          }, this.#streamFlushMs);
          buf.timer.unref?.();
        }
        return;
      }

      case "tool_call": {
        const activeEntry = this.#activeTurns.get(event.turnId);
        if (!activeEntry) {
          return;
        }
        activeEntry.hadOutputOrToolCall = true;
        await this.#flushStreamBuffer(event.turnId, false);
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
        const activeEntry = this.#activeTurns.get(event.turnId);
        if (!activeEntry) {
          return;
        }
        await this.#flushStreamBuffer(event.turnId, false);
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
        await this.#notifyWorkspaceThreadById(threadId);
        const snapForNotice = await this.#store
          .getThread(threadId)
          .catch(() => null);
        if (snapForNotice) {
          await this.#emitThreadNotification({
            kind: "attention",
            thread: snapForNotice,
            body:
              event.kind === "provider_permission"
                ? "Permission requested — open thread to review."
                : "Waiting for your response.",
          });
        }
        return;
      }

      case "rate_limit_updated": {
        const ev = await this.#store.appendThreadEvent({
          threadId,
          turnId: event.turnId ?? null,
          providerSessionId: sessionId,
          kind: "rate_limit_updated",
          payload: {
            providerId: event.providerId,
            status: event.status,
            rateLimitResetAt: event.rateLimitResetAt ?? null,
            utilization: event.utilization ?? null,
            limitLabel: event.limitLabel ?? null,
          },
        });
        this.#emitThreadEvent(ev);
        return;
      }

      case "turn_completed": {
        await this.#terminalizeTurn({
          threadId,
          turnId: event.turnId,
          status: "completed",
          providerSessionId: sessionId,
          finalText: event.finalText,
        });
        return;
      }

      case "turn_interrupted": {
        await this.#terminalizeTurn({
          threadId,
          turnId: event.turnId,
          status: "interrupted",
          providerSessionId: sessionId,
          reason: event.reason ?? null,
          errorMessage: event.reason ?? null,
        });
        return;
      }

      case "turn_failed": {
        const activeEntry = this.#activeTurns.get(event.turnId);
        if (
          event.errorCode === "RESUME_FAILED" &&
          activeEntry &&
          activeEntry.resumedFromRemoteSessionId &&
          !activeEntry.hadOutputOrToolCall &&
          !activeEntry.resumeFallbackAttempted &&
          activeEntry.retryFromResumeFailure
        ) {
          activeEntry.resumeFallbackAttempted = true;
          void activeEntry.retryFromResumeFailure();
          return;
        }
        await this.#terminalizeTurn({
          threadId,
          turnId: event.turnId,
          status: "failed",
          providerSessionId: sessionId,
          errorCode: event.errorCode,
          errorMessage: event.errorMessage,
          rateLimitResetAt: event.rateLimitResetAt ?? null,
          dispatchNextQueued: false,
        });
        return;
      }

      case "process_exited": {
        const active = this.#sessionsByThread.get(threadId);
        if (active && active.session.id === sessionId) {
          this.#sessionsByThread.delete(threadId);
          active.closed = true;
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
          active.session = updated;
          await this.#store.upsertProviderSession(updated);
        }
        for (const [turnId, entry] of this.#activeTurns.entries()) {
          if (entry.threadId === threadId && entry.sessionId === sessionId) {
            entry.abortController.abort();
            await this.#terminalizeTurn({
              threadId,
              turnId,
              status: "failed",
              providerSessionId: sessionId,
              errorCode: "PROCESS_EXITED",
              errorMessage: `Provider process exited unexpectedly (code=${event.code ?? "null"}, signal=${event.signal ?? "null"})`,
              dispatchNextQueued: false,
            });
          }
        }
        return;
      }
    }
  }

  async #dispatchNextQueuedInput(threadId: string): Promise<void> {
    if (this.#closed) return;
    const head = await this.#store.peekHeadQueuedInput(threadId);
    if (!head) return;
    try {
      await this.#submitOrEnqueueSerialized({
        threadId,
        text: head.text,
        attachments: head.attachments,
        ...(head.providerSpecified && head.providerId
          ? { providerId: head.providerId }
          : {}),
        ...(head.modelSpecified ? { model: head.modelOverride } : {}),
        ...(head.effortSpecified ? { effort: head.effort ?? null } : {}),
        ...(head.executionPolicy
          ? { executionPolicy: head.executionPolicy }
          : {}),
        principalKind: "human",
        triggerKind: "queued_follow_up",
        queuedInputId: head.id,
        mode: "drain_queued",
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      if (/Cannot drain queued input while turn/i.test(errorMessage)) {
        return;
      }
      const errorCode =
        err instanceof SidecarRpcError ? err.code : "QUEUED_DISPATCH_FAILED";
      if (!isPermanentQueuedDispatchRejection(err)) {
        // Keep durable queued input intact on transient/connection/driver/store errors.
        this.#hooks.onDiagnostic?.(
          `Queued follow-up ${head.id} deferred on thread ${threadId} due to transient error (${errorCode}): ${errorMessage}`,
        );
        await this.#notifyWorkspaceThreadById(threadId);
        return;
      }
      const cancelled = await this.#store
        .cancelQueuedInput({
          threadId,
          inputId: head.id,
          reason: "rejected",
          errorCode,
          errorMessage,
        })
        .catch(() => null);
      if (cancelled) {
        this.#emitThreadEvent(cancelled.event);
      }
      await this.#notifyWorkspaceThreadById(threadId);
      this.#hooks.onDiagnostic?.(
        `Queued follow-up dispatch rejected on thread ${threadId}: ${errorMessage}`,
      );
    }
  }

  async #runWithDeadline<T>(
    op: () => Promise<T>,
    timeoutMs: number,
  ): Promise<{ readonly timedOut: boolean }> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timedOut = await Promise.race([
        op()
          .then(() => false)
          .catch(() => false),
        new Promise<boolean>((resolve) => {
          timer = setTimeout(() => resolve(true), timeoutMs);
          timer.unref?.();
        }),
      ]);
      return { timedOut };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async interrupt(
    threadId: string,
  ): Promise<{ readonly ok: true; readonly interrupted: boolean }> {
    const activeBeforeQueue: ActiveTurnEntry[] = [];
    for (const entry of this.#activeTurns.values()) {
      if (entry.threadId === threadId) {
        entry.abortController.abort();
        activeBeforeQueue.push(entry);
      }
    }
    return this.#enqueueThread(threadId, async () => {
      const snapshot = await this.#store.getTurnLifecycleState(threadId, {
        includeQueued: false,
      });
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

      const activeEntry =
        this.#activeTurns.get(activeTurn.id) ?? activeBeforeQueue[0];
      if (activeEntry) {
        activeEntry.abortController.abort();
      }

      await this.#terminalizeTurn({
        threadId,
        turnId: activeTurn.id,
        status: "interrupted",
        reason: "user_interrupt",
        errorMessage: "Interrupted by user",
        dispatchNextQueued: false,
      });

      if (activeEntry?.onInterrupt) {
        await this.#runWithDeadline(
          () => Promise.resolve(activeEntry.onInterrupt!()),
          this.#interruptTimeoutMs,
        );
      }

      const session = this.#sessionsByThread.get(threadId);
      if (session) {
        const { timedOut } = await this.#runWithDeadline(
          () => session.handle.interrupt(),
          this.#interruptTimeoutMs,
        );
        if (timedOut) {
          this.#sessionsByThread.delete(threadId);
          void this.#closeActiveSession(
            session,
            "manual",
            session.selectionInFlightToken != null,
          ).catch(() => {});
          this.#hooks.onDiagnostic?.(
            `Driver interrupt timed out after ${this.#interruptTimeoutMs}ms on thread ${threadId}; closed wedged session`,
          );
        }
      }

      const postTurnThread = await this.#store
        .getThread(threadId)
        .catch(() => null);
      if (postTurnThread?.status !== "unknown_outcome") {
        await this.#dispatchNextQueuedInput(threadId);
      }
      return { ok: true as const, interrupted: true };
    });
  }

  async enqueueFollowUp(params: {
    readonly threadId: string;
    readonly text: string;
    readonly attachments?: readonly ThreadAttachment[];
    readonly providerId?: string;
    readonly modelOverride?: string | null;
    readonly effort?: string | null;
    readonly capabilityProfile?: CapabilityProfile;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly executionPolicy?: ExecutionPolicy;
    readonly clientRequestId?: string;
  }): Promise<SendTurnResult> {
    if (this.#closed) {
      throw new Error("ThreadHost is closed");
    }
    return this.#enqueueThread(params.threadId, () =>
      this.#submitOrEnqueueSerialized({
        threadId: params.threadId,
        text: params.text,
        ...(params.attachments !== undefined
          ? { attachments: params.attachments }
          : {}),
        ...(params.providerId !== undefined
          ? { providerId: params.providerId }
          : {}),
        ...(params.modelOverride !== undefined
          ? { modelOverride: params.modelOverride }
          : {}),
        ...(params.effort !== undefined ? { effort: params.effort } : {}),
        ...(params.capabilityProfile !== undefined
          ? { capabilityProfile: params.capabilityProfile }
          : {}),
        ...(params.localApprovalMode !== undefined
          ? { localApprovalMode: params.localApprovalMode }
          : {}),
        ...(params.executionPolicy !== undefined
          ? { executionPolicy: params.executionPolicy }
          : {}),
        ...(params.clientRequestId !== undefined
          ? { clientRequestId: params.clientRequestId }
          : {}),
        principalKind: "human",
        triggerKind: "user_message",
      }),
    );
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
      await this.#notifyWorkspaceThreadById(params.threadId);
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
      await this.#notifyWorkspaceThreadById(params.threadId);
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
      await this.#notifyWorkspaceThreadById(params.threadId);
      await this.#maybeCleanupArchivedThreadAttachments(params.threadId);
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
      const snapshot = await this.#store.getTurnLifecycleState(
        params.threadId,
        { interactionId: params.interactionId, includeQueued: false },
      );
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
      if (target.kind === "workspace_approval_link") {
        throw new SidecarRpcError(
          "FORBIDDEN",
          "Workspace approvals must be resolved via desktop_resolve_approval",
        );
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
          const refreshed = await this.#store.getTurnLifecycleState(
            params.threadId,
            { interactionId: params.interactionId, includeQueued: false },
          );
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
    this.#unsubscribeGatewayWaiting?.();
    this.#unsubscribeGatewayWaiting = null;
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
