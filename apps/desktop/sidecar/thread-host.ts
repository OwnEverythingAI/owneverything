import type { WorkspaceApproval } from "@owneverything/contracts";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { CheckoutLeaseManager } from "./checkout-leases.ts";
import {
  buildBusinessModeContext,
  buildSubthreadToolsContext,
  buildThreadEnvironmentManifest,
  composePromptWithContextBlocks,
  shouldInjectEnvironmentManifest,
} from "./environment-manifest.ts";
import {
  EnvironmentValidationError,
  MAX_ENVIRONMENT_WRITABLE_REPOS,
  applyEnvironmentAuthorityOverride,
  assertLocalApprovalWithinEnvironmentCeiling,
  assertThreadSelectionCompatibleWithEnvironment,
  buildAutoRepoEnvironment,
  buildBuiltinWorkspaceOnlyEnvironment,
  compareEffectiveEnvironmentAuthority,
  extractRepoIdFromAutoEnvironmentId,
  isAutoRepoEnvironmentId,
  isBuiltinEnvironmentId,
  synthesizeWorkspaceEnvironments,
  validateWorkspaceEnvironmentInput,
} from "./environments.ts";
import {
  AGY_TOOLS_LIST_UPSTREAM_TIMEOUT_MS,
  isUnattendedPrincipal,
  type SemanticMcpGateway,
} from "./gateway/semantic-gateway.ts";
import {
  ghClone,
  ghList,
  ghProbe,
  type GhExecFileFn,
} from "./gh-cli.ts";
import {
  getThreadGitDiff,
  getThreadGitStatus,
  revertThreadGitFile,
  stageThreadGitFiles,
  unstageThreadGitFiles,
  type ThreadGitDiffResult,
  type ThreadGitStatusResult,
} from "./git-inspector.ts";
import { buildLeadCoordinatorPromptPrefix } from "./lead-coordinator.ts";
import {
  type PinnedDirectoryIdentity,
  PolicyError,
  assertGrantedWorkingDir,
  isPathContainedWithin,
  normalizeGrantMemberId,
  pinDirectoryIdentity,
  resolveScopedGrantedFolderPaths,
  scopedGrantMatches,
} from "./policy.ts";
import type { ReferenceRepoRoot } from "./reference-tools.ts";
import {
  DEFAULT_SUBTHREAD_MESSAGE_CHARS,
  MAX_AGENT_SUBTHREADS_PER_PARENT,
  MAX_CONSECUTIVE_SUBTHREAD_REPORTS,
  MAX_SUBTHREAD_MESSAGE_CHARS,
  MAX_SUBTHREAD_READ_MESSAGES,
  SubthreadToolError,
  formatSubthreadReportPrompt,
  isSubthreadReportText,
  resolveSubthreadProviderAndModel,
  type SubthreadToolCallResult,
  type SubthreadToolName,
} from "./subthread-tools.ts";
import {
  discoverNestedGitRepositories,
  registerLocalRepository,
  validateCheckoutState,
  type DiscoverNestedGitReposResult,
  type RegisterLocalRepositoryResult,
} from "./repo-registry.ts";
import type {
  ThreadGitContext,
  ThreadGitContextOptions,
} from "./github-client.ts";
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
import type {
  ThreadEnvironmentRootInput,
  ThreadStore,
} from "./store/thread-store.ts";
import {
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  LOCAL_APPROVAL_MODE_RANK,
  clampLocalApprovalMode,
  getEnvironmentWritableRepositoryIds,
  resolveEffectiveLocalApprovalMode,
} from "./types.ts";
import type {
  ChildOutcomeSummary,
  ComposeDraftState,
  CreateAndSendInput,
  CreateAndSendResult,
  DelegationBatch,
  DelegationBatchChildStatus,
  DraftEnvironmentSelection,
  DraftLinkedRecord,
  EnvironmentRuntimeKind,
  GhProbeResult,
  GhRepoEntry,
  InteractionDecision,
  LocalRepositoryCheckout,
  ManagedWorktreeBundle,
  ManagedWorktreeMember,
  MessageContentBlock,
  ProjectDefaultDismissal,
  ProjectDefaultEnvironment,
  ProviderSession,
  QueuedInput,
  RememberedComposerDefaults,
  ScopedGrantedFolder,
  SendTurnResult,
  SpawnChildThreadSpec,
  StreamDeltaPayload,
  ThreadEnvironmentRevision,
  ThreadEnvironmentRoot,
  ThreadEvent,
  ThreadGetEventsResult,
  ThreadGetMessageBlobResult,
  ThreadGetMessagesResult,
  ThreadInteraction,
  ThreadMessage,
  ThreadNotificationEvent,
  ThreadRecord,
  ThreadRecordLinkRole,
  ThreadResolutionState,
  ThreadSearchHit,
  ThreadSnapshot,
  ThreadSubscribeResult,
  ThreadSummary,
  ToolExecution,
  TurnStatus,
  WorkspaceApprovalDecision,
  WorkspaceAuthorityPolicy,
  WorkspaceConnection,
  WorkspaceEnvironment,
  WorkspaceRepository,
  WorkspaceRepositoryWithCheckout,
  WorkspaceSubscribeResult,
} from "./types.ts";
import { isActiveApprovalStatus } from "./workspace-client.ts";
import type { WorkspaceConnectionRegistry } from "./workspace-connection.ts";
import {
  createGrantedWorktree,
  deleteBranchIfAtSha,
  deriveBundleMemberDirNames,
  deriveReadableWorktreeBranchName,
  inspectBundleLooseFilesDetailed,
  inspectGitRepository,
  inspectGrantedWorktree,
  isAuthorizedBundleMemberPath,
  listRepositoryWorktrees,
  removeGrantedWorktree,
  resolveAvailableBranchNameAcrossRepos,
  resolveGitCommitSha,
  resolveManagedBundleMemberPath,
  resolveManagedWorktreeBundleDir,
  resolveManagedWorktreePath,
  runGitCommand,
  validateBranchOrRef,
  verifyWorktreeDotGitPointer,
  type GitRepoInspection,
  type WorktreeBundleMemberInspection,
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
  if (err instanceof SidecarRpcError || err instanceof SubthreadToolError) {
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
  readonly providerCapabilitiesProvider?: (() => readonly DriverCapabilities[]) | undefined;
  readonly defaultProviderId?: string;
  readonly streamFlushMs?: number;
  readonly interruptTimeoutMs?: number;
  readonly grantedFolders?: readonly string[];
  readonly scopedGrantedFolders?: readonly ScopedGrantedFolder[];
  readonly resolvedPath?: string;
  readonly ghExecFileFn?: GhExecFileFn | undefined;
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
  readonly grantEpoch: number;
  gatewaySessionId: string | null;
  fallbackHistorySummary: string | null;
  manifestDelivered: boolean;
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
  triggerKind?: string | undefined;
  releaseSlot?: (() => void) | undefined;
  releaseCheckoutLock?: (() => void) | undefined;
  releaseAgentLaunchPermit?: (() => void) | undefined;
  heldLeasePaths?: readonly string[] | undefined;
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
  readonly #providerCapabilitiesProvider?:
    | (() => readonly DriverCapabilities[])
    | undefined;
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
  readonly #spawnBatchChains = new Map<string, Promise<unknown>>();
  readonly #backgroundBatches = new Map<string, Promise<void>>();
  readonly #agentSpawnChains = new Map<string, Promise<unknown>>();
  readonly #backgroundSubthreadReports = new Set<Promise<void>>();
  readonly #reportedChildTurnIds = new Set<string>();
  readonly #consecutiveSubthreadReportsByParent = new Map<string, number>();
  readonly #queuedSubthreadReportIds = new Set<string>();
  readonly #queuedSubthreadReportSourceChildIds = new Map<string, string>();
  readonly #queuedSubthreadReportChildInputIds = new Set<string>();
  readonly #parentLastTurnUserInterrupted = new Set<string>();
  readonly #worktreeRemovingParents = new Set<string>();
  readonly #inFlightReadOnlyChildSpawns = new Map<string, number>();
  #agentLaunchInFlight = 0;
  readonly #agentLaunchWaiters: Array<{
    readonly resolve: (release: () => void) => void;
    readonly reject: (err: Error) => void;
    readonly signal?: AbortSignal | undefined;
    readonly onAbort?: (() => void) | undefined;
  }> = [];
  readonly #pendingConnectionRetirements = new Set<Promise<void>>();
  #pinSyncChain: Promise<void> = Promise.resolve();
  #pinHydrationError: Error | null = null;
  readonly #deferredTurnLaunches = new Map<string, () => void>();
  readonly #checkoutLeases = new CheckoutLeaseManager();
  readonly #nestedDiscoveryInFlight = new Map<
    string,
    Promise<DiscoverNestedGitReposResult>
  >();
  readonly #turnInactiveWaiters = new Map<string, Array<() => void>>();
  readonly #grantEpochCache = new Map<string, number>();
  readonly #lastConnectionGenerations = new Map<string, number>();
  readonly #sessionsByThread = new Map<string, ActiveThreadSession>();
  readonly #streamBuffers = new Map<string, StreamBuffer>();
  readonly #activeTurns = new Map<string, ActiveTurnEntry>();
  readonly #subscriptions = new Map<string, Set<string>>();
  readonly #threadEpochs = new Map<string, number>();
  readonly #workspaceSubscriptions = new Map<string, Set<string>>();
  readonly #workspaceEpochs = new Map<string, number>();
  readonly #threadConnections = new Map<string, string>();

  #unsubscribeRevocation: (() => void) | null = null;
  #unsubscribeConnChange: (() => void) | null = null;
  #unsubscribeGatewayWaiting: (() => void) | null = null;
  #grantedFolders: string[];
  #scopedGrantedFolders: ScopedGrantedFolder[] = [];
  #grantedFoldersByPrincipal = new Map<string, string[]>();
  #pinnedGlobalGrants = new Map<string, PinnedDirectoryIdentity | Error>();
  #pinnedGrantsByPrincipal = new Map<
    string,
    Map<string, PinnedDirectoryIdentity | Error>
  >();
  #hasExplicitScopedGrants = false;
  #resolvedPath: string;
  #ghExecFileFn?: GhExecFileFn | undefined;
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
    this.#applyGrantedFolders(
      options.grantedFolders ?? [],
      options.scopedGrantedFolders,
    );
    this.#enqueueDurableGrantPinSync({
      folders: this.#grantedFolders,
      scopedFolders: this.#hasExplicitScopedGrants
        ? this.#scopedGrantedFolders
        : undefined,
      deleteRemoved: false,
    }).catch(() => {});
    this.#resolvedPath = options.resolvedPath ?? process.env["PATH"] ?? "";
    this.#providerCapabilitiesProvider = options.providerCapabilitiesProvider;
    this.#ghExecFileFn = options.ghExecFileFn;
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
      for (const conn of this.#connectionRegistry.listConnections()) {
        this.#lastConnectionGenerations.set(conn.id, conn.generation);
      }
      this.#unsubscribeRevocation = this.#connectionRegistry.onRevocation(
        (ev) => {
          void this.#handleConnectionRevocation(ev.workspaceConnectionId);
        },
      );
      this.#unsubscribeConnChange = this.#connectionRegistry.onChange(
        (conn) => {
          const prevGen = this.#lastConnectionGenerations.get(conn.id);
          this.#lastConnectionGenerations.set(conn.id, conn.generation);
          if (
            (prevGen !== undefined && prevGen !== conn.generation) ||
            conn.status === "revoked" ||
            conn.status === "auth_required"
          ) {
            const p = this.#retireDurableSessionsForConnectionChange(
              conn.id,
              conn.memberId,
            ).finally(() => {
              this.#pendingConnectionRetirements.delete(p);
            });
            this.#pendingConnectionRetirements.add(p);
          }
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

  #pinGrantPath(grantPath: string): PinnedDirectoryIdentity | Error {
    try {
      return pinDirectoryIdentity(grantPath);
    } catch (err) {
      return err instanceof Error ? err : new Error(String(err));
    }
  }

  #enqueueDurableGrantPinSync(params: {
    readonly folders: readonly string[];
    readonly scopedFolders?: readonly ScopedGrantedFolder[] | undefined;
    readonly deleteRemoved: boolean;
  }): Promise<void> {
    const run = this.#pinSyncChain
      .catch(() => {})
      .then(() => this.#syncDurableGrantPins(params));
    this.#pinSyncChain = run.catch(() => {});
    return run;
  }

  async #ensureGrantPinsHydrated(): Promise<void> {
    await this.#pinSyncChain;
    if (this.#pinHydrationError) {
      throw this.#pinHydrationError;
    }
  }

  #poisonGrantPinsOnHydrationFailure(
    err: Error,
    folders: readonly string[],
    scopedFolders?: readonly ScopedGrantedFolder[],
  ): void {
    const poisoned =
      err instanceof PolicyError
        ? err
        : new PolicyError(
            "ROOT_CHANGED",
            `GRANT_PIN_HYDRATION_FAILED: ${err.message}`,
          );
    for (const rawPath of folders) {
      const grantPath = rawPath.trim();
      if (grantPath) {
        this.#pinnedGlobalGrants.set(grantPath, poisoned);
      }
    }
    if (scopedFolders !== undefined) {
      for (const g of scopedFolders) {
        const wsId = g.workspaceConnectionId.trim();
        const grantPath = g.path.trim();
        if (!wsId || !grantPath) continue;
        const principalKey = `${wsId}::${normalizeGrantMemberId(g.memberId)}`;
        let memMap = this.#pinnedGrantsByPrincipal.get(principalKey);
        if (!memMap) {
          memMap = new Map<string, PinnedDirectoryIdentity | Error>();
          this.#pinnedGrantsByPrincipal.set(principalKey, memMap);
        }
        memMap.set(grantPath, poisoned);
      }
    }
  }

  async #syncDurableGrantPins(params: {
    readonly folders: readonly string[];
    readonly scopedFolders?: readonly ScopedGrantedFolder[] | undefined;
    readonly deleteRemoved: boolean;
  }): Promise<void> {
    if (this.#closed) return;
    let persistedRows: Awaited<ReturnType<ThreadStore["listPrincipalGrantPins"]>>;
    try {
      persistedRows = await this.#store.listPrincipalGrantPins();
    } catch (err) {
      if (
        this.#closed ||
        (err instanceof Error && /ThreadStore is closed/i.test(err.message))
      ) {
        return;
      }
      const hydrationErr =
        err instanceof Error
          ? new PolicyError("ROOT_CHANGED", `GRANT_PIN_HYDRATION_FAILED: ${err.message}`)
          : new PolicyError("ROOT_CHANGED", `GRANT_PIN_HYDRATION_FAILED: ${String(err)}`);
      this.#pinHydrationError = hydrationErr;
      this.#poisonGrantPinsOnHydrationFailure(
        hydrationErr,
        params.folders,
        params.scopedFolders,
      );
      throw hydrationErr;
    }

    const persistedByPrincipal = new Map<
      string,
      Map<string, PinnedDirectoryIdentity | Error>
    >();
    for (const row of persistedRows) {
      let map = persistedByPrincipal.get(row.principalKey);
      if (!map) {
        map = new Map<string, PinnedDirectoryIdentity | Error>();
        persistedByPrincipal.set(row.principalKey, map);
      }
      map.set(
        row.grantPath,
        row.pinError
          ? new PolicyError("SYMLINK_ESCAPE", row.pinError)
          : {
              realPath: row.pinnedRealPath,
              dev: row.dev,
              ino: row.ino,
            },
      );
    }

    const toUpsert: Array<{
      readonly principalKey: string;
      readonly grantPath: string;
      readonly pin: PinnedDirectoryIdentity | Error;
    }> = [];

    // 1. Sync global grants ("__global__") keeping existing persisted pins intact
    const globalPersisted = persistedByPrincipal.get("__global__");
    const globalSet = new Set<string>();
    for (const rawPath of params.folders) {
      const grantPath = rawPath.trim();
      if (!grantPath) continue;
      globalSet.add(grantPath);
      const existingPin = globalPersisted?.get(grantPath);
      if (existingPin !== undefined) {
        this.#pinnedGlobalGrants.set(grantPath, existingPin);
      } else {
        const computed =
          this.#pinnedGlobalGrants.get(grantPath) ??
          this.#pinGrantPath(grantPath);
        this.#pinnedGlobalGrants.set(grantPath, computed);
        toUpsert.push({
          principalKey: "__global__",
          grantPath,
          pin: computed,
        });
      }
    }

    // 2. Sync scoped grants keeping existing persisted pins intact
    const scopedByPrincipal = new Map<string, Set<string>>();
    if (params.scopedFolders !== undefined) {
      for (const g of params.scopedFolders) {
        const wsId = g.workspaceConnectionId.trim();
        const grantPath = g.path.trim();
        if (!wsId || !grantPath) continue;
        const principalKey = `${wsId}::${normalizeGrantMemberId(g.memberId)}`;
        let pathSet = scopedByPrincipal.get(principalKey);
        if (!pathSet) {
          pathSet = new Set<string>();
          scopedByPrincipal.set(principalKey, pathSet);
        }
        pathSet.add(grantPath);

        let memMap = this.#pinnedGrantsByPrincipal.get(principalKey);
        if (!memMap) {
          memMap = new Map<string, PinnedDirectoryIdentity | Error>();
          this.#pinnedGrantsByPrincipal.set(principalKey, memMap);
        }
        const existingPin = persistedByPrincipal
          .get(principalKey)
          ?.get(grantPath);
        if (existingPin !== undefined) {
          memMap.set(grantPath, existingPin);
        } else {
          const computed = memMap.get(grantPath) ?? this.#pinGrantPath(grantPath);
          memMap.set(grantPath, computed);
          toUpsert.push({ principalKey, grantPath, pin: computed });
        }
      }
    }

    // 3. Persist newly discovered pins (never overwriting existing persisted pins)
    for (const item of toUpsert) {
      if (this.#closed) return;
      const isErr = item.pin instanceof Error;
      try {
        await this.#store.upsertPrincipalGrantPin({
          principalKey: item.principalKey,
          grantPath: item.grantPath,
          pinnedRealPath: isErr ? "" : item.pin.realPath,
          dev: isErr ? 0 : item.pin.dev,
          ino: isErr ? 0 : item.pin.ino,
          pinError: isErr ? item.pin.message : null,
        });
      } catch (err) {
        if (
          this.#closed ||
          (err instanceof Error && /ThreadStore is closed/i.test(err.message))
        ) {
          return;
        }
        const persistErr = new PolicyError(
          "ROOT_CHANGED",
          `GRANT_PIN_PERSISTENCE_FAILED: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.#pinHydrationError = persistErr;
        this.#poisonGrantPinsOnHydrationFailure(
          persistErr,
          params.folders,
          params.scopedFolders,
        );
        throw persistErr;
      }
    }

    // 4. Only delete removed grants when explicitly mutated via setGrantedFolders
    if (params.deleteRemoved) {
      const toDelete: Array<{ principalKey: string; grantPath: string }> = [];
      if (params.scopedFolders !== undefined) {
        for (const [principalKey, pMap] of persistedByPrincipal.entries()) {
          if (principalKey === "__global__") continue;
          const activePaths = scopedByPrincipal.get(principalKey);
          for (const grantPath of pMap.keys()) {
            if (!activePaths || !activePaths.has(grantPath)) {
              toDelete.push({ principalKey, grantPath });
            }
          }
        }
      } else if (globalPersisted) {
        for (const grantPath of globalPersisted.keys()) {
          if (!globalSet.has(grantPath)) {
            toDelete.push({ principalKey: "__global__", grantPath });
          }
        }
      }
      for (const del of toDelete) {
        if (this.#closed) return;
        try {
          await this.#store.deletePrincipalGrantPin(
            del.principalKey,
            del.grantPath,
          );
        } catch (err) {
          if (
            this.#closed ||
            (err instanceof Error && /ThreadStore is closed/i.test(err.message))
          ) {
            return;
          }
          const persistErr = new PolicyError(
            "ROOT_CHANGED",
            `GRANT_PIN_PERSISTENCE_FAILED: ${err instanceof Error ? err.message : String(err)}`,
          );
          this.#pinHydrationError = persistErr;
          this.#poisonGrantPinsOnHydrationFailure(
            persistErr,
            params.folders,
            params.scopedFolders,
          );
          throw persistErr;
        }
      }
    }
    this.#pinHydrationError = null;
  }

  #applyGrantedFolders(
    folders: readonly string[],
    scopedFolders?: readonly ScopedGrantedFolder[],
  ): void {
    const prevGlobal = new Map(this.#pinnedGlobalGrants);
    const prevScoped = new Map<
      string,
      Map<string, PinnedDirectoryIdentity | Error>
    >();
    for (const [k, v] of this.#pinnedGrantsByPrincipal.entries()) {
      prevScoped.set(k, new Map(v));
    }

    this.#grantedFolders = folders
      .map((f) => f.trim())
      .filter((f) => f.length > 0);
    const nextGlobal = new Map<string, PinnedDirectoryIdentity | Error>();
    for (const grantPath of this.#grantedFolders) {
      const priorPin = prevGlobal.get(grantPath);
      nextGlobal.set(
        grantPath,
        priorPin !== undefined ? priorPin : this.#pinGrantPath(grantPath),
      );
    }
    for (const oldPath of [...this.#pinnedGlobalGrants.keys()]) {
      if (!nextGlobal.has(oldPath)) {
        this.#pinnedGlobalGrants.delete(oldPath);
      }
    }
    for (const [grantPath, pin] of nextGlobal.entries()) {
      this.#pinnedGlobalGrants.set(grantPath, pin);
    }

    if (scopedFolders !== undefined) {
      this.#hasExplicitScopedGrants = true;
      this.#scopedGrantedFolders = scopedFolders
        .filter(
          (g) =>
            g &&
            typeof g.workspaceConnectionId === "string" &&
            typeof g.path === "string" &&
            g.workspaceConnectionId.trim().length > 0 &&
            g.path.trim().length > 0,
        )
        .map((g) => ({
          workspaceConnectionId: g.workspaceConnectionId.trim(),
          memberId: normalizeGrantMemberId(g.memberId),
          path: g.path.trim(),
        }));
      this.#grantedFoldersByPrincipal.clear();
      const nextScoped = new Map<
        string,
        Map<string, PinnedDirectoryIdentity | Error>
      >();
      for (const grant of this.#scopedGrantedFolders) {
        const key = `${grant.workspaceConnectionId}::${grant.memberId}`;
        const list = this.#grantedFoldersByPrincipal.get(key);
        if (list) {
          if (!list.includes(grant.path)) list.push(grant.path);
        } else {
          this.#grantedFoldersByPrincipal.set(key, [grant.path]);
        }
        let pinMap = nextScoped.get(key);
        if (!pinMap) {
          pinMap = new Map<string, PinnedDirectoryIdentity | Error>();
          nextScoped.set(key, pinMap);
        }
        if (!pinMap.has(grant.path)) {
          const priorPin = prevScoped.get(key)?.get(grant.path);
          pinMap.set(
            grant.path,
            priorPin !== undefined ? priorPin : this.#pinGrantPath(grant.path),
          );
        }
      }
      for (const oldKey of [...this.#pinnedGrantsByPrincipal.keys()]) {
        if (!nextScoped.has(oldKey)) {
          this.#pinnedGrantsByPrincipal.delete(oldKey);
        }
      }
      for (const [key, pinMap] of nextScoped.entries()) {
        this.#pinnedGrantsByPrincipal.set(key, pinMap);
      }
    } else {
      this.#hasExplicitScopedGrants = false;
      this.#scopedGrantedFolders = [];
      this.#grantedFoldersByPrincipal.clear();
      this.#pinnedGrantsByPrincipal.clear();
    }
  }

  #getGrantPinsForPrincipal(
    workspaceConnectionId: string,
    memberId?: string | null,
  ): ReadonlyMap<string, PinnedDirectoryIdentity | Error> {
    if (!this.#hasExplicitScopedGrants) {
      return this.#pinnedGlobalGrants;
    }
    const normalizedMember = normalizeGrantMemberId(memberId);
    const out = new Map<string, PinnedDirectoryIdentity | Error>();
    for (const grant of this.#scopedGrantedFolders) {
      if (!scopedGrantMatches(grant, workspaceConnectionId, normalizedMember)) {
        continue;
      }
      const key = `${grant.workspaceConnectionId}::${grant.memberId}`;
      const pinMap = this.#pinnedGrantsByPrincipal.get(key);
      const pin = pinMap?.get(grant.path);
      if (pin !== undefined && !out.has(grant.path)) {
        out.set(grant.path, pin);
      }
    }
    return out;
  }

  #getFallbackGrantPins(
    grantedFolders: readonly string[],
  ): ReadonlyMap<string, PinnedDirectoryIdentity | Error> {
    if (!this.#hasExplicitScopedGrants) {
      return this.#pinnedGlobalGrants;
    }
    const out = new Map<string, PinnedDirectoryIdentity | Error>();
    for (const grantPath of grantedFolders) {
      for (const pinMap of this.#pinnedGrantsByPrincipal.values()) {
        const pin = pinMap.get(grantPath);
        if (pin !== undefined) {
          out.set(grantPath, pin);
          break;
        }
      }
    }
    return out;
  }

  #assertGrantedWithPins(
    targetPath: string,
    grantedFolders: readonly string[],
    grantPins?: ReadonlyMap<string, PinnedDirectoryIdentity | Error>,
  ): string {
    return assertGrantedWorkingDir(targetPath, grantedFolders, {
      expectedGrantPins: grantPins ?? this.#getFallbackGrantPins(grantedFolders),
    });
  }

  #getGrantedFoldersForPrincipal(
    workspaceConnectionId: string,
    memberId?: string | null,
  ): readonly string[] {
    if (!this.#hasExplicitScopedGrants) {
      return this.#grantedFolders;
    }
    const normalizedMember = normalizeGrantMemberId(memberId);
    const exactKey = `${workspaceConnectionId}::${normalizedMember}`;
    if (normalizedMember === "") {
      return this.#grantedFoldersByPrincipal.get(exactKey) ?? [];
    }
    return resolveScopedGrantedFolderPaths(
      this.#scopedGrantedFolders,
      workspaceConnectionId,
      memberId,
    );
  }

  async #resolveWorkspaceMemberId(
    workspaceConnectionId: string,
    threadId?: string,
  ): Promise<string> {
    const live = this.#connectionRegistry?.getConnection(workspaceConnectionId);
    if (live?.memberId) {
      return live.memberId;
    }
    if (threadId) {
      const binding = await this.#store
        .getThreadWorkspaceBinding(threadId, workspaceConnectionId)
        .catch(() => null);
      if (binding?.memberId) {
        return binding.memberId;
      }
    }
    const stored = await this.#store
      .getConnection(workspaceConnectionId)
      .catch(() => null);
    return stored?.memberId ?? "";
  }

  async #getGrantedFoldersForThread(thread: {
    readonly id: string;
    readonly workspaceConnectionId: string;
  }): Promise<readonly string[]> {
    if (!this.#hasExplicitScopedGrants) {
      return this.#grantedFolders;
    }
    const memberId = await this.#resolveWorkspaceMemberId(
      thread.workspaceConnectionId,
      thread.id,
    );
    return this.#getGrantedFoldersForPrincipal(
      thread.workspaceConnectionId,
      memberId,
    );
  }

  #grantEpochCacheKey(workspaceConnectionId: string, memberId: string): string {
    return `${workspaceConnectionId}::${normalizeGrantMemberId(memberId)}`;
  }

  async #getGrantEpoch(
    workspaceConnectionId: string,
    memberId: string,
  ): Promise<number> {
    const normalized = normalizeGrantMemberId(memberId);
    const key = this.#grantEpochCacheKey(workspaceConnectionId, normalized);
    const cached = this.#grantEpochCache.get(key);
    if (cached !== undefined) return cached;
    const res = await this.#store.getGrantEpoch({
      workspaceConnectionId,
      memberId: normalized,
    });
    this.#grantEpochCache.set(key, res.grantEpoch);
    return res.grantEpoch;
  }

  async #bumpGrantEpoch(
    workspaceConnectionId: string,
    memberId: string,
  ): Promise<number> {
    const normalized = normalizeGrantMemberId(memberId);
    const key = this.#grantEpochCacheKey(workspaceConnectionId, normalized);
    const res = await this.#store.bumpGrantEpoch({
      workspaceConnectionId,
      memberId: normalized,
    });
    this.#grantEpochCache.set(key, res.grantEpoch);
    return res.grantEpoch;
  }

  async #retireDurableSessionsForConnectionChange(
    workspaceConnectionId: string,
    memberId: string,
  ): Promise<void> {
    if (this.#closed) return;
    try {
      await this.#bumpGrantEpoch(workspaceConnectionId, memberId);
      if (this.#closed) return;
      await this.#store.retireProviderSessionsForWorkspace({
        workspaceConnectionId,
      });
    } catch (err) {
      if (
        this.#closed ||
        (err instanceof Error && /ThreadStore is closed/i.test(err.message))
      ) {
        return;
      }
      throw err;
    }
  }

  async setGrantedFolders(
    folders: readonly string[],
    scopedFolders?: readonly ScopedGrantedFolder[],
  ): Promise<void> {
    const hadExplicit = this.#hasExplicitScopedGrants;
    const prevGlobalFolders = [...this.#grantedFolders];
    const prevScopedByPrincipal = new Map<string, string[]>();
    for (const [key, list] of this.#grantedFoldersByPrincipal.entries()) {
      prevScopedByPrincipal.set(key, [...list]);
    }

    this.#applyGrantedFolders(folders, scopedFolders);
    await this.#enqueueDurableGrantPinSync({
      folders: this.#grantedFolders,
      scopedFolders: this.#hasExplicitScopedGrants
        ? this.#scopedGrantedFolders
        : undefined,
      deleteRemoved: true,
    });

    // Determine which principals lost any previously granted folder (or switched modes)
    const isCoveredBy = (pathStr: string, allowed: readonly string[]): boolean => {
      try {
        assertGrantedWorkingDir(pathStr, allowed);
        return true;
      } catch {
        return false;
      }
    };

    const principalsToRetire = new Set<string>();
    if (!hadExplicit && !this.#hasExplicitScopedGrants) {
      if (prevGlobalFolders.some((p) => !isCoveredBy(p, this.#grantedFolders))) {
        principalsToRetire.add("*");
      }
    } else if (hadExplicit && this.#hasExplicitScopedGrants) {
      for (const [key, prevList] of prevScopedByPrincipal.entries()) {
        const [wsId, mId] = key.split("::");
        const nextAllowed = this.#getGrantedFoldersForPrincipal(
          wsId ?? "",
          mId ?? "",
        );
        if (prevList.some((p) => !isCoveredBy(p, nextAllowed))) {
          principalsToRetire.add(key);
        }
      }
    } else {
      principalsToRetire.add("*");
    }

    if (principalsToRetire.has("*")) {
      const wsIds = new Set<string>();
      for (const conn of this.#connectionRegistry?.listConnections() ?? []) {
        wsIds.add(conn.id);
        await this.#bumpGrantEpoch(conn.id, conn.memberId).catch(() => {});
      }
      for (const s of await this.#store.listConnections().catch(() => [])) {
        wsIds.add(s.id);
        await this.#bumpGrantEpoch(s.id, s.memberId).catch(() => {});
      }
      for (const grant of this.#scopedGrantedFolders) {
        wsIds.add(grant.workspaceConnectionId);
        await this.#bumpGrantEpoch(
          grant.workspaceConnectionId,
          grant.memberId,
        ).catch(() => {});
      }
      for (const wsId of wsIds) {
        await this.#store
          .retireProviderSessionsForWorkspace({ workspaceConnectionId: wsId })
          .catch(() => {});
      }
    } else {
      for (const key of principalsToRetire) {
        const sep = key.indexOf("::");
        const wsId = sep === -1 ? key : key.slice(0, sep);
        const mId = sep === -1 ? "" : key.slice(sep + 2);
        await this.#bumpGrantEpoch(wsId, mId).catch(() => {});
        await this.#store
          .retireProviderSessionsForWorkspace({
            workspaceConnectionId: wsId,
            memberId: mId,
          })
          .catch(() => {});
      }
    }

    await this.#evictSessionsLosingFolderGrant();
    await this.#reconcileRepositoryCheckoutsOnGrantChange();
  }

  async #reconcileRepositoryCheckoutsOnGrantChange(): Promise<void> {
    if (this.#closed) return;
    try {
      const principalPairs = new Map<
        string,
        { readonly workspaceConnectionId: string; readonly memberId: string }
      >();
      const addPair = (wsId: string, memberId: string) => {
        if (!wsId) return;
        const key = `${wsId}\0${memberId}`;
        if (!principalPairs.has(key)) {
          principalPairs.set(key, {
            workspaceConnectionId: wsId,
            memberId,
          });
        }
      };

      for (const conn of this.#connectionRegistry?.listConnections() ?? []) {
        addPair(conn.id, conn.memberId);
        addPair(conn.id, "");
        addPair(conn.id, "paired-member");
      }
      const storedConns = await this.#store.listConnections().catch(() => []);
      for (const conn of storedConns) {
        addPair(conn.id, conn.memberId);
        addPair(conn.id, "");
        addPair(conn.id, "paired-member");
      }
      for (const grant of this.#scopedGrantedFolders) {
        addPair(grant.workspaceConnectionId, grant.memberId);
        addPair(grant.workspaceConnectionId, "");
      }

      for (const pair of principalPairs.values()) {
        const repos = await this.#store
          .listWorkspaceRepositories(
            pair.workspaceConnectionId,
            pair.memberId,
            { includeArchived: true },
          )
          .catch(() => []);
        if (repos.length === 0) continue;
        const grantedFolders = this.#getGrantedFoldersForPrincipal(
          pair.workspaceConnectionId,
          pair.memberId,
        );
        const grantPins = this.#getGrantPinsForPrincipal(
          pair.workspaceConnectionId,
          pair.memberId,
        );
        for (const entry of repos) {
          for (const checkout of entry.checkouts) {
            let isGranted = true;
            try {
              this.#assertGrantedWithPins(
                checkout.canonicalPath,
                grantedFolders,
                grantPins,
              );
            } catch (err) {
              if (
                err instanceof PolicyError &&
                (err.code === "NO_GRANTED_FOLDERS" ||
                  err.code === "WORKING_DIR_NOT_GRANTED" ||
                  err.code === "SYMLINK_ESCAPE" ||
                  err.code === "ROOT_CHANGED")
              ) {
                isGranted = false;
              }
            }
            if (!isGranted) {
              if (checkout.validationState !== "grant_revoked") {
                await this.#store
                  .updateLocalCheckoutValidation({
                    workspaceConnectionId: pair.workspaceConnectionId,
                    memberId: pair.memberId,
                    checkoutId: checkout.id,
                    validationState: "grant_revoked",
                  })
                  .catch(() => null);
              }
            } else if (checkout.validationState === "grant_revoked") {
              const refreshed = await validateCheckoutState({
                repository: entry.repository,
                checkout,
                grantedFolders,
              }).catch(() => null);
              if (refreshed) {
                await this.#store
                  .updateLocalCheckoutValidation({
                    workspaceConnectionId: pair.workspaceConnectionId,
                    memberId: pair.memberId,
                    checkoutId: checkout.id,
                    validationState: refreshed.validationState,
                    detectedRemoteUrl: refreshed.detectedRemoteUrl,
                    currentBranch: refreshed.currentBranch,
                    headSha: refreshed.headSha,
                    dirtyFileCount: refreshed.dirtyFileCount,
                    activeWorktreeCount: refreshed.activeWorktreeCount,
                    lastInspectedAt: refreshed.lastInspectedAt,
                  })
                  .catch(() => null);
              }
            }
          }
        }
      }
    } catch {
      // Best-effort checkout validation reconciliation on grant change
    }
  }

  async #evictSessionsLosingFolderGrant(): Promise<void> {
    const toEvict: Array<{ threadId: string; active: ActiveThreadSession }> = [];
    for (const [threadId, active] of this.#sessionsByThread.entries()) {
      const t = await this.#store.getThread(threadId).catch(() => null);
      const hasRoots = Boolean(t?.environmentRoots && t.environmentRoots.length > 0);
      if (active.session.environmentKind === "workspace-only" && !hasRoots) {
        continue;
      }
      const grantedFolders = this.#getGrantedFoldersForPrincipal(
        active.workspaceConnectionId,
        active.memberId,
      );
      const grantPins = this.#getGrantPinsForPrincipal(
        active.workspaceConnectionId,
        active.memberId,
      );
      let stillGranted = true;
      try {
        if (t) {
          this.#validateAllThreadEnvironmentRoots(
            threadId,
            t.environmentKind,
            t.environmentConfig,
            t.environmentRoots ?? [],
            grantedFolders,
            grantPins,
          );
        } else {
          this.#assertGrantedWithPins(
            active.session.cwd,
            grantedFolders,
            grantPins,
          );
        }
      } catch {
        stillGranted = false;
      }
      if (!stillGranted) {
        this.#sessionsByThread.delete(threadId);
        toEvict.push({ threadId, active });
      }
    }

    // Also abort any active turns whose startup is still in flight for revoked grants
    const activeTurnEvictions: Array<{ threadId: string; turnId: string }> = [];
    for (const [turnId, entry] of this.#activeTurns.entries()) {
      const t = await this.#store.getThread(entry.threadId).catch(() => null);
      if (!t) continue;
      const hasRoots = Boolean(t.environmentRoots && t.environmentRoots.length > 0);
      if (t.environmentKind === "workspace-only" && !hasRoots) continue;
      const grantedFolders = await this.#getGrantedFoldersForThread(t);
      const memberId = await this.#resolveWorkspaceMemberId(
        t.workspaceConnectionId,
        t.id,
      );
      const grantPins = this.#getGrantPinsForPrincipal(
        t.workspaceConnectionId,
        memberId,
      );
      let stillGranted = true;
      try {
        this.#validateAllThreadEnvironmentRoots(
          t.id,
          t.environmentKind,
          t.environmentConfig,
          t.environmentRoots ?? [],
          grantedFolders,
          grantPins,
        );
      } catch {
        stillGranted = false;
      }
      if (!stillGranted) {
        entry.abortController.abort();
        activeTurnEvictions.push({ threadId: t.id, turnId });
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
      await this.#closeActiveSession(active, "manual", true);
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

    for (const { threadId, turnId } of activeTurnEvictions) {
      if (toEvict.some((e) => e.threadId === threadId)) continue;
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
      if (thread.parentThreadId) {
        const parent = await this.#store
          .getThread(thread.parentThreadId)
          .catch(() => null);
        if (parent) {
          this.#threadConnections.set(parent.id, parent.workspaceConnectionId);
          this.#notifyWorkspaceThreadSummary(parent);
        }
      }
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
    releaseCheckoutLock?: () => void,
  ): void {
    this.#activeTurns.set(turnId, {
      threadId,
      sessionId,
      releaseSlot,
      releaseCheckoutLock,
      abortController,
      hadOutputOrToolCall: false,
      resumedFromRemoteSessionId: null,
      resumeFallbackAttempted: false,
    });
    this.#notifyActiveTurns();
  }

  #markTurnInactive(turnId: string): void {
    const entry = this.#activeTurns.get(turnId);
    if (entry) {
      this.#activeTurns.delete(turnId);
      try {
        entry.releaseSlot?.();
      } catch {
        // Ignore slot release error
      }
      try {
        entry.releaseCheckoutLock?.();
      } catch {
        // Ignore checkout lock release error
      }
      try {
        entry.releaseAgentLaunchPermit?.();
      } catch {
        // Ignore agent launch permit release error
      }
      entry.heldLeasePaths = undefined;
      this.#notifyActiveTurns();
      void this.#maybeCleanupArchivedThreadAttachments(entry.threadId);
    }
    const waiters = this.#turnInactiveWaiters.get(turnId);
    if (waiters) {
      this.#turnInactiveWaiters.delete(turnId);
      for (const resolve of waiters) {
        try {
          resolve();
        } catch {
          // ignore
        }
      }
    }
  }

  async #waitForTurnInactive(turnId: string | null): Promise<void> {
    if (this.#closed || !turnId || !this.#activeTurns.has(turnId)) return;
    await new Promise<void>((resolve) => {
      const list = this.#turnInactiveWaiters.get(turnId);
      if (list) {
        list.push(resolve);
      } else {
        this.#turnInactiveWaiters.set(turnId, [resolve]);
      }
    });
  }

  #collectNonWorktreeWritableLeasePaths(thread: ThreadSummary): string[] {
    if (thread.environmentKind === "workspace-only") {
      return [];
    }
    if (thread.environmentKind === "git-worktree") {
      // Only exclusively owned managed worktrees / managed bundles bypass
      // checkout leases; externally attached (shared) worktrees MUST acquire leases.
      const isManagedBundle =
        typeof thread.environmentConfig["worktreeBundleId"] === "string" &&
        thread.environmentConfig["worktreeBundleId"].trim().length > 0;
      const isManagedSingle =
        thread.environmentConfig["managedWorktree"] === true;
      if (isManagedBundle || isManagedSingle) {
        return [];
      }
      const externalPaths: string[] = [];
      for (const root of thread.environmentRoots ?? []) {
        if (
          (root.role === "primary" || root.role === "writable") &&
          root.access === "rw" &&
          !root.managedWorktree &&
          (root.worktreePath || root.resolvedRootPath)
        ) {
          externalPaths.push(
            this.#resolveCanonicalComparablePath(
              root.worktreePath ?? root.resolvedRootPath,
            ),
          );
        }
      }
      if (
        externalPaths.length === 0 &&
        thread.executionPolicy.capabilityProfile !== "folder-read" &&
        typeof thread.environmentConfig["cwd"] === "string" &&
        thread.environmentConfig["cwd"].trim()
      ) {
        externalPaths.push(
          this.#resolveCanonicalComparablePath(
            thread.environmentConfig["cwd"].trim(),
          ),
        );
      }
      return Array.from(new Set(externalPaths));
    }
    const paths: string[] = [];
    for (const root of thread.environmentRoots ?? []) {
      if (
        (root.role === "primary" ||
          root.role === "writable" ||
          root.role === "nested") &&
        root.access === "rw" &&
        !root.worktreePath &&
        root.resolvedRootPath
      ) {
        paths.push(this.#resolveCanonicalComparablePath(root.resolvedRootPath));
      }
    }
    if (
      paths.length === 0 &&
      thread.environmentConfig["zeroPrimary"] !== true &&
      thread.executionPolicy.capabilityProfile !== "folder-read" &&
      typeof thread.environmentConfig["cwd"] === "string" &&
      thread.environmentConfig["cwd"].trim()
    ) {
      paths.push(
        this.#resolveCanonicalComparablePath(
          thread.environmentConfig["cwd"].trim(),
        ),
      );
    }
    return Array.from(new Set(paths));
  }

  async #acquireCheckoutLeases(
    canonicalPaths: readonly string[],
    signal?: AbortSignal,
  ): Promise<() => void> {
    if (canonicalPaths.length === 0) {
      return () => {};
    }
    try {
      return await this.#checkoutLeases.acquire(canonicalPaths, signal);
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new SidecarRpcError(
          "INTERRUPTED",
          "Aborted waiting for checkout write lock",
        );
      }
      throw err;
    }
  }

  async #runCoalescedNestedDiscovery(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly parentCanonicalPath: string;
    readonly grantedFolders: readonly string[];
  }): Promise<DiscoverNestedGitReposResult> {
    const key = `${params.workspaceConnectionId}::${normalizeGrantMemberId(params.memberId)}::${params.parentCanonicalPath}`;
    const existing = this.#nestedDiscoveryInFlight.get(key);
    if (existing) {
      return await existing;
    }
    const epochCacheKey = this.#grantEpochCacheKey(
      params.workspaceConnectionId,
      params.memberId,
    );
    // Register in-flight promise BEFORE the first await so concurrent callers coalesce.
    const run = (async (): Promise<DiscoverNestedGitReposResult> => {
      const grantEpoch = await this.#getGrantEpoch(
        params.workspaceConnectionId,
        params.memberId,
      );
      return await discoverNestedGitRepositories({
        store: this.#store,
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: params.memberId,
        parentFolderPath: params.parentCanonicalPath,
        grantedFolders: params.grantedFolders,
        isStale: () => {
          if (this.#closed) return true;
          const cached = this.#grantEpochCache.get(epochCacheKey);
          return cached !== undefined && cached !== grantEpoch;
        },
      });
    })();
    this.#nestedDiscoveryInFlight.set(key, run);
    try {
      return await run;
    } finally {
      if (this.#nestedDiscoveryInFlight.get(key) === run) {
        this.#nestedDiscoveryInFlight.delete(key);
      }
    }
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
      await this.#closeActiveSession(active, "connection_revoked", true);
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
      .retireProviderSessionsForWorkspace({ workspaceConnectionId })
      .catch(() => {});

    await this.#store
      .clearComposeDraftForConnection(workspaceConnectionId)
      .catch(() => {});
    await this.#store
      .clearComposerDefaultsForConnection(workspaceConnectionId)
      .catch(() => {});
    await this.#store
      .clearWorkspaceEnvironmentsForConnection(workspaceConnectionId)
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
    grantedFolders: readonly string[],
    environmentRoots?: readonly ThreadEnvironmentRoot[],
    grantPins?: ReadonlyMap<string, PinnedDirectoryIdentity | Error>,
  ): string {
    if (environmentKind === "workspace-only") {
      return this.#resolveScratchCwd(threadId);
    }
    if (
      environmentKind === "granted-folder" &&
      environmentConfig["zeroPrimary"] === true
    ) {
      const refRoots =
        environmentRoots !== undefined
          ? environmentRoots.filter((r) => r.role === "reference")
          : null;
      const hasConfigRefIds =
        Array.isArray(environmentConfig["referenceRepositoryIds"]) &&
        environmentConfig["referenceRepositoryIds"].length > 0;
      if (
        (refRoots !== null && refRoots.length === 0) ||
        (refRoots === null && !hasConfigRefIds)
      ) {
        throw new PolicyError(
          "INVALID_ENVIRONMENT",
          "0-primary thread requires at least one reference repository",
        );
      }
      if (refRoots) {
        for (const root of refRoots) {
          this.#assertGrantedWithPins(
            root.resolvedRootPath,
            grantedFolders,
            grantPins,
          );
        }
      }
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
      if (environmentConfig["readOnlyParentWorktree"] === true) {
        return this.#resolveReadOnlyParentWorktreeCwd(
          environmentConfig,
          grantedFolders,
          environmentRoots,
          grantPins,
        );
      }
      return this.#assertGrantedWithPins(configuredCwd, grantedFolders, grantPins);
    }

    const worktreeBundleId =
      typeof environmentConfig["worktreeBundleId"] === "string" &&
      environmentConfig["worktreeBundleId"].trim()
        ? environmentConfig["worktreeBundleId"].trim()
        : null;
    if (worktreeBundleId) {
      const expectedBundleDir = resolveManagedWorktreeBundleDir(
        this.#appDataDir,
        threadId,
        worktreeBundleId,
        false,
      );
      if (!fs.existsSync(configuredCwd)) {
        throw new PolicyError(
          "WORKTREE_REMOVED",
          "Managed worktree bundle directory no longer exists on disk",
        );
      }
      const stat = fs.lstatSync(configuredCwd);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new PolicyError(
          "SYMLINK_ESCAPE",
          "Managed worktree bundle directory must be a non-symlink directory",
        );
      }
      const realCwd = fs.realpathSync(configuredCwd);
      const realExpected = fs.existsSync(expectedBundleDir)
        ? fs.realpathSync(expectedBundleDir)
        : path.resolve(expectedBundleDir);
      if (realCwd !== realExpected) {
        throw new PolicyError(
          "WORKTREE_NOT_OWNED",
          "Managed worktree bundle path does not match the thread's registered bundle directory",
        );
      }
      if (
        typeof environmentConfig["repoDir"] === "string" &&
        environmentConfig["repoDir"].trim()
      ) {
        this.#assertGrantedWithPins(
          environmentConfig["repoDir"].trim(),
          grantedFolders,
          grantPins,
        );
      }
      return realCwd;
    }

    const repoDir =
      typeof environmentConfig["repoDir"] === "string" &&
      environmentConfig["repoDir"].trim()
        ? environmentConfig["repoDir"].trim()
        : configuredCwd;
    this.#assertGrantedWithPins(repoDir, grantedFolders, grantPins);

    try {
      return this.#assertGrantedWithPins(configuredCwd, grantedFolders, grantPins);
    } catch (grantErr) {
      if (environmentConfig["managedWorktree"] === true) {
        const repositoryId =
          typeof environmentConfig["repositoryId"] === "string" &&
          environmentConfig["repositoryId"].trim()
            ? environmentConfig["repositoryId"].trim()
            : undefined;
        const managedPath = resolveManagedWorktreePath(
          this.#appDataDir,
          threadId,
          undefined,
          undefined,
          repositoryId,
        );
        const legacyManagedPath = repositoryId
          ? resolveManagedWorktreePath(this.#appDataDir, threadId)
          : managedPath;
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
        if (realCwd === managedPath || realCwd === legacyManagedPath) {
          return realCwd;
        }
      }
      throw grantErr;
    }
  }

  #resolveReadOnlyParentWorktreeCwd(
    environmentConfig: Record<string, unknown>,
    grantedFolders: readonly string[],
    environmentRoots?: readonly ThreadEnvironmentRoot[],
    grantPins?: ReadonlyMap<string, PinnedDirectoryIdentity | Error>,
  ): string {
    const rawParentThreadId =
      typeof environmentConfig["parentWorktreeThreadId"] === "string"
        ? environmentConfig["parentWorktreeThreadId"].trim()
        : "";
    if (!rawParentThreadId) {
      throw new PolicyError(
        "INVALID_ENVIRONMENT",
        "Read-only parent worktree requires parentWorktreeThreadId",
      );
    }
    const parentWorktreeThreadId = assertSafeThreadId(rawParentThreadId);
    const configuredCwd =
      typeof environmentConfig["cwd"] === "string"
        ? environmentConfig["cwd"].trim()
        : "";
    if (!configuredCwd) {
      throw new PolicyError(
        "INVALID_ENVIRONMENT",
        "Read-only parent worktree requires cwd",
      );
    }
    if (!fs.existsSync(configuredCwd)) {
      throw new PolicyError(
        "WORKTREE_REMOVED",
        "Parent managed worktree directory no longer exists on disk",
      );
    }
    const stat = fs.lstatSync(configuredCwd);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        "Parent managed worktree directory must be a non-symlink directory",
      );
    }
    const realCwd = fs.realpathSync(configuredCwd);
    const parentBundleId =
      typeof environmentConfig["parentWorktreeBundleId"] === "string" &&
      environmentConfig["parentWorktreeBundleId"].trim()
        ? environmentConfig["parentWorktreeBundleId"].trim()
        : null;
    if (parentBundleId) {
      const expectedBundleDir = resolveManagedWorktreeBundleDir(
        this.#appDataDir,
        parentWorktreeThreadId,
        parentBundleId,
        false,
      );
      const realExpected = fs.existsSync(expectedBundleDir)
        ? fs.realpathSync(expectedBundleDir)
        : path.resolve(expectedBundleDir);
      if (realCwd !== realExpected && !isPathContainedWithin(realCwd, realExpected)) {
        throw new PolicyError(
          "WORKTREE_NOT_OWNED",
          "Read-only child path does not match the parent thread's managed worktree bundle",
        );
      }
    } else {
      const parentRepoId =
        typeof environmentConfig["parentRepositoryId"] === "string" &&
        environmentConfig["parentRepositoryId"].trim()
          ? environmentConfig["parentRepositoryId"].trim()
          : undefined;
      const managedPath = resolveManagedWorktreePath(
        this.#appDataDir,
        parentWorktreeThreadId,
        undefined,
        undefined,
        parentRepoId,
      );
      const legacyManagedPath = parentRepoId
        ? resolveManagedWorktreePath(this.#appDataDir, parentWorktreeThreadId)
        : managedPath;
      const realManaged = fs.existsSync(managedPath)
        ? fs.realpathSync(managedPath)
        : path.resolve(managedPath);
      const realLegacy = fs.existsSync(legacyManagedPath)
        ? fs.realpathSync(legacyManagedPath)
        : path.resolve(legacyManagedPath);
      if (realCwd !== realManaged && realCwd !== realLegacy) {
        throw new PolicyError(
          "WORKTREE_NOT_OWNED",
          "Read-only child path does not match the parent thread's managed worktree",
        );
      }
    }

    const sourceRepoDirs = new Set<string>();
    if (
      typeof environmentConfig["repoDir"] === "string" &&
      environmentConfig["repoDir"].trim()
    ) {
      sourceRepoDirs.add(environmentConfig["repoDir"].trim());
    }
    if (Array.isArray(environmentConfig["parentRepoDirs"])) {
      for (const item of environmentConfig["parentRepoDirs"]) {
        if (typeof item === "string" && item.trim()) {
          sourceRepoDirs.add(item.trim());
        }
      }
    }
    for (const root of environmentRoots ?? []) {
      if (root.role !== "reference" && root.repoRootPath?.trim()) {
        sourceRepoDirs.add(root.repoRootPath.trim());
      }
    }
    if (sourceRepoDirs.size === 0) {
      throw new PolicyError(
        "INVALID_ENVIRONMENT",
        "Read-only parent worktree requires at least one granted source repository path",
      );
    }
    for (const srcDir of sourceRepoDirs) {
      this.#assertGrantedWithPins(srcDir, grantedFolders, grantPins);
    }

    // Verify live Git worktree ownership (.git gitdir pointer) against the child's
    // original source repository so a reused managed worktree path pointing at a
    // different repository can never execute or leak through a read-only child.
    if (parentBundleId) {
      const nonRefRoots = (environmentRoots ?? []).filter(
        (r) => r.role !== "reference" && r.repoRootPath?.trim(),
      );
      if (nonRefRoots.length > 0) {
        for (const root of nonRefRoots) {
          const memberPath = root.resolvedRootPath.trim();
          const ptrCheck = verifyWorktreeDotGitPointer(
            memberPath,
            root.repoRootPath!.trim(),
          );
          if (!ptrCheck.ok) {
            throw new PolicyError("WORKTREE_NOT_OWNED", ptrCheck.reason);
          }
        }
      } else {
        for (const srcDir of sourceRepoDirs) {
          const ptrCheck = verifyWorktreeDotGitPointer(realCwd, srcDir);
          if (!ptrCheck.ok) {
            throw new PolicyError("WORKTREE_NOT_OWNED", ptrCheck.reason);
          }
        }
      }
    } else {
      for (const srcDir of sourceRepoDirs) {
        const ptrCheck = verifyWorktreeDotGitPointer(realCwd, srcDir);
        if (!ptrCheck.ok) {
          throw new PolicyError("WORKTREE_NOT_OWNED", ptrCheck.reason);
        }
      }
    }
    return realCwd;
  }

  #resolveCanonicalComparablePath(rawPath: string): string {
    try {
      return fs.realpathSync(rawPath);
    } catch {
      return path.resolve(rawPath);
    }
  }

  #assertPairwiseNoRootOverlap(params: {
    readonly primaryPaths: readonly string[];
    readonly referencePaths: readonly string[];
  }): void {
    const primaryNorm = params.primaryPaths
      .filter((p) => typeof p === "string" && p.trim().length > 0)
      .map((p) => this.#resolveCanonicalComparablePath(p));
    const refNorm = params.referencePaths
      .filter((p) => typeof p === "string" && p.trim().length > 0)
      .map((p) => this.#resolveCanonicalComparablePath(p));

    for (const pPath of primaryNorm) {
      for (const rPath of refNorm) {
        if (
          isPathContainedWithin(pPath, rPath) ||
          isPathContainedWithin(rPath, pPath)
        ) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "Primary and reference repository paths cannot overlap",
          );
        }
      }
    }
    for (let i = 0; i < refNorm.length; i++) {
      for (let j = i + 1; j < refNorm.length; j++) {
        const a = refNorm[i]!;
        const b = refNorm[j]!;
        if (isPathContainedWithin(a, b) || isPathContainedWithin(b, a)) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "Reference repository paths cannot overlap",
          );
        }
      }
    }
  }

  #validateAllThreadEnvironmentRoots(
    threadId: string,
    environmentKind: EnvironmentKind,
    environmentConfig: Record<string, unknown>,
    environmentRoots: readonly ThreadEnvironmentRoot[],
    grantedFolders: readonly string[],
    grantPins?: ReadonlyMap<string, PinnedDirectoryIdentity | Error>,
  ): string {
    const primaryRoots: ThreadEnvironmentRoot[] = [];
    const writableRoots: ThreadEnvironmentRoot[] = [];
    const nestedRoots: ThreadEnvironmentRoot[] = [];
    const refRoots: ThreadEnvironmentRoot[] = [];
    for (const root of environmentRoots) {
      switch (root.role) {
        case "primary":
          primaryRoots.push(root);
          break;
        case "writable":
          writableRoots.push(root);
          break;
        case "nested":
          nestedRoots.push(root);
          break;
        case "reference":
          refRoots.push(root);
          break;
        default:
          throw new PolicyError(
            "INVALID_ENVIRONMENT",
            `Unknown thread environment root role: '${String(root.role)}'`,
          );
      }
    }
    if (primaryRoots.length > 1) {
      throw new PolicyError(
        "INVALID_ENVIRONMENT",
        "Thread cannot have more than one primary root",
      );
    }
    if (environmentKind === "workspace-only" && environmentRoots.length > 0) {
      throw new PolicyError(
        "INVALID_ENVIRONMENT",
        "Workspace-only threads cannot have repository roots",
      );
    }
    for (const refRoot of refRoots) {
      if (refRoot.access !== "ro") {
        throw new PolicyError(
          "INVALID_ENVIRONMENT",
          "Reference roots must be read-only (ro)",
        );
      }
      this.#assertGrantedWithPins(
        refRoot.resolvedRootPath,
        grantedFolders,
        grantPins,
      );
    }
    // Exhaustively validate every writable and nested root against workspace-scoped grants & pins
    // so revoking a secondary writable or nested source checkout immediately aborts active turns.
    const isReadOnlyParentWorktree =
      environmentKind === "granted-folder" &&
      environmentConfig["readOnlyParentWorktree"] === true;
    const primaryAndWritablePaths: string[] = [];
    for (const wRoot of [...primaryRoots, ...writableRoots]) {
      const sourcePathToCheck =
        wRoot.worktreePath || isReadOnlyParentWorktree
          ? (wRoot.repoRootPath ?? wRoot.resolvedRootPath)
          : wRoot.resolvedRootPath;
      if (sourcePathToCheck) {
        this.#assertGrantedWithPins(
          sourcePathToCheck,
          grantedFolders,
          grantPins,
        );
      }
      if (wRoot.resolvedRootPath) {
        primaryAndWritablePaths.push(wRoot.resolvedRootPath);
      }
      if (wRoot.repoRootPath) {
        primaryAndWritablePaths.push(wRoot.repoRootPath);
      }
      if (wRoot.worktreePath) {
        primaryAndWritablePaths.push(wRoot.worktreePath);
      }
    }
    for (const nRoot of nestedRoots) {
      if (nRoot.resolvedRootPath) {
        this.#assertGrantedWithPins(
          nRoot.resolvedRootPath,
          grantedFolders,
          grantPins,
        );
      }
      if (nRoot.repoRootPath && nRoot.repoRootPath !== nRoot.resolvedRootPath) {
        this.#assertGrantedWithPins(
          nRoot.repoRootPath,
          grantedFolders,
          grantPins,
        );
      }
    }

    const cwd = this.#resolveSessionCwd(
      threadId,
      environmentKind,
      environmentConfig,
      grantedFolders,
      environmentRoots,
      grantPins,
    );
    if (environmentKind !== "workspace-only" && environmentConfig["zeroPrimary"] !== true) {
      primaryAndWritablePaths.push(cwd);
      if (typeof environmentConfig["repoDir"] === "string" && environmentConfig["repoDir"].trim()) {
        primaryAndWritablePaths.push(environmentConfig["repoDir"].trim());
      }
    }
    this.#assertPairwiseNoRootOverlap({
      primaryPaths: primaryAndWritablePaths,
      referencePaths: refRoots.map((r) => r.resolvedRootPath),
    });
    return cwd;
  }

  async #validateRegisteredCheckoutsForThread(
    thread: ThreadSummary,
    memberId: string,
    grantedFolders: readonly string[],
  ): Promise<void> {
    const roots = thread.environmentRoots ?? [];
    const registeredRoots = roots.filter((r) => r.repositoryId !== null);
    if (registeredRoots.length === 0) return;

    const wsRepos = await this.#store.listWorkspaceRepositories(
      thread.workspaceConnectionId,
      memberId,
      { includeArchived: true },
    );
    const entryByRepoId = new Map(wsRepos.map((e) => [e.repository.id, e]));

    for (const root of registeredRoots) {
      if (
        root.role !== "primary" &&
        root.role !== "writable" &&
        root.role !== "nested" &&
        root.role !== "reference"
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          `Unknown thread environment root role: '${String(root.role)}'`,
        );
      }
      const repoId = root.repositoryId!;
      const entry = entryByRepoId.get(repoId);
      if (!entry) {
        throw new SidecarRpcError(
          "CHECKOUT_UNAVAILABLE",
          `Registered repository '${repoId}' is no longer available`,
        );
      }
      const isWorktreeBackedRoot =
        (root.role === "primary" || root.role === "writable") &&
        (thread.environmentKind === "git-worktree" ||
          root.worktreePath !== null ||
          thread.environmentConfig["readOnlyParentWorktree"] === true);
      const expectedCanonicalPath = isWorktreeBackedRoot
        ? (root.repoRootPath ?? root.resolvedRootPath)
        : root.resolvedRootPath;
      const expectedNorm = this.#resolveCanonicalComparablePath(expectedCanonicalPath);

      if (!root.checkoutId) {
        throw new SidecarRpcError(
          "CHECKOUT_UNAVAILABLE",
          `Registered repository '${entry.repository.name}' requires an explicit checkout identity`,
        );
      }
      const matchingCheckout = entry.checkouts.find(
        (c) => c.id === root.checkoutId,
      );
      if (
        !matchingCheckout ||
        matchingCheckout.workspaceConnectionId !== thread.workspaceConnectionId ||
        matchingCheckout.memberId !== memberId
      ) {
        throw new SidecarRpcError(
          "CHECKOUT_UNAVAILABLE",
          `Local checkout for repository '${entry.repository.name}' has been removed`,
        );
      }
      if (matchingCheckout.validationState !== "valid") {
        throw new SidecarRpcError(
          matchingCheckout.validationState === "grant_revoked"
            ? "WORKING_DIR_NOT_GRANTED"
            : "CHECKOUT_UNAVAILABLE",
          `Local checkout for '${entry.repository.name}' is ${matchingCheckout.validationState}`,
        );
      }
      const grantPins = this.#getGrantPinsForPrincipal(
        thread.workspaceConnectionId,
        memberId,
      );
      const checkoutNorm = this.#assertGrantedWithPins(
        matchingCheckout.canonicalPath,
        grantedFolders,
        grantPins,
      );
      if (checkoutNorm !== expectedNorm) {
        throw new SidecarRpcError(
          "CHECKOUT_UNAVAILABLE",
          `Local checkout path for '${entry.repository.name}' no longer matches thread root`,
        );
      }
      const liveValidation = await validateCheckoutState({
        repository: entry.repository,
        checkout: matchingCheckout,
        grantedFolders,
      });
      if (liveValidation.validationState !== "valid") {
        await this.#store
          .updateLocalCheckoutValidation({
            workspaceConnectionId: thread.workspaceConnectionId,
            memberId,
            checkoutId: matchingCheckout.id,
            validationState: liveValidation.validationState,
            detectedRemoteUrl: liveValidation.detectedRemoteUrl,
            currentBranch: liveValidation.currentBranch,
            headSha: liveValidation.headSha,
            dirtyFileCount: liveValidation.dirtyFileCount,
            activeWorktreeCount: liveValidation.activeWorktreeCount,
            lastInspectedAt: liveValidation.lastInspectedAt,
          })
          .catch(() => null);
        throw new SidecarRpcError(
          liveValidation.validationState === "grant_revoked"
            ? "WORKING_DIR_NOT_GRANTED"
            : "CHECKOUT_UNAVAILABLE",
          `Local checkout for '${entry.repository.name}' failed validation (${liveValidation.validationState})`,
        );
      }
    }
  }

  async #assertThreadAndParentAccess(thread: ThreadSummary): Promise<void> {
    await this.#assertThreadPrincipalAccess(
      thread.id,
      thread.workspaceConnectionId,
    );
    if (thread.parentThreadId) {
      const parent = await this.#store.getThread(thread.parentThreadId);
      if (!parent) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Parent thread not found: ${thread.parentThreadId}`,
        );
      }
      if (parent.workspaceConnectionId !== thread.workspaceConnectionId) {
        throw new SidecarRpcError(
          "PRINCIPAL_MISMATCH",
          `Child thread '${thread.id}' does not belong to parent workspace`,
        );
      }
      await this.#assertThreadPrincipalAccess(
        parent.id,
        parent.workspaceConnectionId,
      );
    }
  }

  #driverSupportsReferenceRepos(driver: ProviderDriver): boolean {
    return driver.capabilities.supportsReferenceRepos === true;
  }

  #assertValidExplicitRootsOverride(
    environmentConfig?: Record<string, unknown>,
  ): void {
    const rawRoots = environmentConfig?.["roots"];
    if (!Array.isArray(rawRoots)) return;
    let primaryCount = 0;
    for (const item of rawRoots) {
      if (!item || typeof item !== "object") {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "Malformed root entry in environmentConfig.roots",
        );
      }
      const rootObj = item as Record<string, unknown>;
      const role = rootObj["role"];
      const access = rootObj["access"];
      if (role === "primary") {
        primaryCount += 1;
        if (primaryCount > 1) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "At most 1 primary repository root is allowed per thread",
          );
        }
      } else if (role === "reference") {
        if (access === "rw") {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "Reference repository roots must be read-only (ro)",
          );
        }
      } else {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          `Invalid root role '${String(role)}'`,
        );
      }
    }
  }

  async #assertWorktreeRegisteredIfManaged(
    environmentKind: EnvironmentKind,
    environmentConfig: Record<string, unknown>,
    resolvedCwd: string,
    grantedFolders: readonly string[],
  ): Promise<void> {
    if (environmentKind !== "git-worktree") return;
    const bundleId =
      typeof environmentConfig["worktreeBundleId"] === "string" &&
      environmentConfig["worktreeBundleId"].trim()
        ? environmentConfig["worktreeBundleId"].trim()
        : null;
    if (bundleId) {
      const bundle = await this.#store.getManagedWorktreeBundle(bundleId);
      if (!bundle || bundle.status !== "active") {
        throw new PolicyError(
          "WORKTREE_REMOVED",
          `Managed worktree bundle '${bundleId}' is not active`,
        );
      }
      if (
        this.#resolveCanonicalComparablePath(bundle.bundleDir) !==
        this.#resolveCanonicalComparablePath(resolvedCwd)
      ) {
        throw new PolicyError(
          "WORKTREE_NOT_OWNED",
          "Managed worktree bundle directory does not match registered bundle record",
        );
      }
      for (const member of bundle.members) {
        const ptrCheck = verifyWorktreeDotGitPointer(
          member.worktreePath,
          member.repoRootPath,
        );
        if (!ptrCheck.ok) {
          throw new PolicyError("WORKTREE_NOT_OWNED", ptrCheck.reason);
        }
        const entries = await listRepositoryWorktrees(
          member.repoRootPath,
          grantedFolders,
        );
        const realMember = this.#resolveCanonicalComparablePath(
          member.worktreePath,
        );
        if (!entries.some((e) => e.realPath === realMember)) {
          throw new PolicyError(
            "WORKTREE_NOT_OWNED",
            `Managed worktree bundle member '${member.memberDirName}' is not registered in git worktree list`,
          );
        }
      }
      return;
    }

    if (environmentConfig["managedWorktree"] !== true) return;
    const repoDir =
      typeof environmentConfig["repoDir"] === "string" &&
      environmentConfig["repoDir"].trim()
        ? environmentConfig["repoDir"].trim()
        : resolvedCwd;
    const repoInfo = await inspectGitRepository(repoDir, grantedFolders);
    if (!repoInfo.isGitRepo || !repoInfo.repoRoot) {
      throw new PolicyError(
        "NOT_A_GIT_REPO",
        "Worktree parent repository is no longer a valid git repository",
      );
    }
    const entries = await listRepositoryWorktrees(
      repoInfo.repoRoot,
      grantedFolders,
    );
    if (!entries.some((e) => e.realPath === resolvedCwd)) {
      throw new PolicyError(
        "WORKTREE_NOT_OWNED",
        "Managed worktree is not registered in git worktree list for this repository",
      );
    }
  }

  async #resolveRepositoryCheckoutForPrincipal(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly repositoryId: string;
  }): Promise<{
    readonly repository: WorkspaceRepository;
    readonly checkout: LocalRepositoryCheckout;
    readonly canonicalPath: string;
  }> {
    const repos = await this.#store.listWorkspaceRepositories(
      params.workspaceConnectionId,
      params.memberId,
      { includeArchived: false },
    );
    const entry = repos.find((r) => r.repository.id === params.repositoryId);
    if (!entry) {
      throw new SidecarRpcError(
        "NOT_FOUND",
        `Repository '${params.repositoryId}' was not found in workspace '${params.workspaceConnectionId}'`,
      );
    }
    const checkout = entry.activeCheckout;
    if (
      !checkout ||
      checkout.validationState !== "valid" ||
      checkout.workspaceConnectionId !== params.workspaceConnectionId ||
      checkout.memberId !== params.memberId
    ) {
      throw new SidecarRpcError(
        "CHECKOUT_UNAVAILABLE",
        `Repository '${entry.repository.name}' has no valid local checkout for this workspace member`,
      );
    }
    const grantedFolders = this.#getGrantedFoldersForPrincipal(
      params.workspaceConnectionId,
      params.memberId,
    );
    const grantPins = this.#getGrantPinsForPrincipal(
      params.workspaceConnectionId,
      params.memberId,
    );
    const canonicalPath = this.#assertGrantedWithPins(
      checkout.canonicalPath,
      grantedFolders,
      grantPins,
    );
    const liveValidation = await validateCheckoutState({
      repository: entry.repository,
      checkout,
      grantedFolders,
    });
    if (liveValidation.validationState !== "valid") {
      await this.#store
        .updateLocalCheckoutValidation({
          workspaceConnectionId: params.workspaceConnectionId,
          memberId: params.memberId,
          checkoutId: checkout.id,
          validationState: liveValidation.validationState,
          detectedRemoteUrl: liveValidation.detectedRemoteUrl,
          currentBranch: liveValidation.currentBranch,
          headSha: liveValidation.headSha,
          dirtyFileCount: liveValidation.dirtyFileCount,
          activeWorktreeCount: liveValidation.activeWorktreeCount,
          lastInspectedAt: liveValidation.lastInspectedAt,
        })
        .catch(() => null);
      throw new SidecarRpcError(
        liveValidation.validationState === "grant_revoked"
          ? "WORKING_DIR_NOT_GRANTED"
          : "CHECKOUT_UNAVAILABLE",
        `Checkout for repository '${entry.repository.name}' is ${liveValidation.validationState}`,
      );
    }
    return { repository: entry.repository, checkout, canonicalPath };
  }

  async #resolveWorkspaceEnvironmentForPrincipal(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly environmentId: string;
    readonly allowArchived?: boolean;
  }): Promise<WorkspaceEnvironment | null> {
    const envId = params.environmentId.trim();
    if (!envId) return null;
    if (envId === BUILTIN_WORKSPACE_ONLY_ENV_ID) {
      return buildBuiltinWorkspaceOnlyEnvironment({
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: params.memberId,
      });
    }
    if (isBuiltinEnvironmentId(envId)) {
      return null;
    }
    if (isAutoRepoEnvironmentId(envId)) {
      const repoId = extractRepoIdFromAutoEnvironmentId(envId);
      if (!repoId) return null;
      const entries = await this.#store.listWorkspaceRepositories(
        params.workspaceConnectionId,
        params.memberId,
        { includeArchived: Boolean(params.allowArchived) },
      );
      const entry = entries.find((e) => e.repository.id === repoId);
      if (!entry) return null;
      if (!params.allowArchived && entry.repository.archivedAt !== null) {
        return null;
      }
      return buildAutoRepoEnvironment({
        entry,
        memberId: params.memberId,
      });
    }
    const custom = await this.#store.getWorkspaceEnvironment({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: params.memberId,
      environmentId: envId,
    });
    if (!custom) return null;
    if (!params.allowArchived && custom.archivedAt !== null) {
      return null;
    }
    return custom;
  }

  async #discoverNestedRootsForParentFolders(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly parentRoots: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }[];
  }): Promise<
    Array<{
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
      readonly parentRootRepositoryId: string;
    }>
  > {
    const folderParents = params.parentRoots.filter(
      (r) => r.repository.kind === "folder",
    );
    if (folderParents.length === 0) return [];
    const grantedFolders = this.#getGrantedFoldersForPrincipal(
      params.workspaceConnectionId,
      params.memberId,
    );
    const grantPins = this.#getGrantPinsForPrincipal(
      params.workspaceConnectionId,
      params.memberId,
    );

    const validatedPathsByParent = new Map<string, Set<string>>();
    for (const parent of folderParents) {
      const scanRes = await this.#runCoalescedNestedDiscovery({
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: params.memberId,
        parentCanonicalPath: parent.canonicalPath,
        grantedFolders,
      });
      if (scanRes.stale) {
        throw new SidecarRpcError(
          "WORKING_DIR_NOT_GRANTED",
          `Folder grants changed while inspecting '${parent.repository.name}'; retry the operation`,
        );
      }
      validatedPathsByParent.set(
        parent.canonicalPath,
        new Set(scanRes.discovered.map((d) => d.checkout.canonicalPath)),
      );
    }

    const [allRepos, allExclusions] = await Promise.all([
      this.#store.listWorkspaceRepositories(
        params.workspaceConnectionId,
        params.memberId,
        { includeArchived: false },
      ),
      this.#store.listParentFolderExclusions({
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: params.memberId,
      }),
    ]);

    const excludedByParent = new Map<string, Set<string>>();
    for (const ex of allExclusions) {
      let set = excludedByParent.get(ex.parentCanonicalPath);
      if (!set) {
        set = new Set();
        excludedByParent.set(ex.parentCanonicalPath, set);
      }
      set.add(ex.childCanonicalPath);
    }

    const nested: Array<{
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
      readonly parentRootRepositoryId: string;
    }> = [];
    const seenChildPaths = new Set<string>();

    for (const parent of folderParents) {
      const excluded = excludedByParent.get(parent.canonicalPath);
      const validatedChildren = validatedPathsByParent.get(parent.canonicalPath);
      if (!validatedChildren || validatedChildren.size === 0) continue;
      for (const entry of allRepos) {
        if (entry.repository.kind !== "git") continue;
        for (const checkout of entry.checkouts) {
          if (checkout.validationState !== "valid") continue;
          // Only expand children verified by the current scan — never resurrect
          // skipped linked worktrees, symlinks, ignored dirs, or stale DB rows.
          if (!validatedChildren.has(checkout.canonicalPath)) continue;
          if (path.dirname(checkout.canonicalPath) !== parent.canonicalPath) {
            continue;
          }
          if (excluded?.has(checkout.canonicalPath)) continue;
          if (seenChildPaths.has(checkout.canonicalPath)) continue;
          try {
            const realChild = this.#assertGrantedWithPins(
              checkout.canonicalPath,
              grantedFolders,
              grantPins,
            );
            if (
              path.dirname(realChild) !== parent.canonicalPath ||
              !validatedChildren.has(realChild)
            ) {
              continue;
            }
            seenChildPaths.add(realChild);
            nested.push({
              repository: entry.repository,
              checkout,
              canonicalPath: realChild,
              parentRootRepositoryId: parent.repository.id,
            });
          } catch {
            // Skip children whose grant/pin validation fails
          }
        }
      }
    }

    nested.sort((a, b) => a.canonicalPath.localeCompare(b.canonicalPath));
    return nested;
  }

  async #resolveCanonicalEnvironment(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly environmentKind?: EnvironmentKind | undefined;
    readonly capabilityProfile?: CapabilityProfile | undefined;
    readonly localApprovalMode?: LocalApprovalMode | undefined;
    readonly executionPolicy?: ExecutionPolicy | undefined;
    readonly environmentConfig?: Record<string, unknown> | undefined;
    readonly environmentSelection?: DraftEnvironmentSelection | null | undefined;
  }): Promise<{
    readonly environmentKind: EnvironmentKind | undefined;
    readonly capabilityProfile: CapabilityProfile | undefined;
    readonly localApprovalMode: LocalApprovalMode | undefined;
    readonly environmentConfig: Record<string, unknown>;
    readonly primaryRepositoryId: string | null;
    readonly primaryCheckoutId: string | null;
    readonly writableRoots: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }[];
    readonly nestedRoots: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
      readonly parentRootRepositoryId: string;
    }[];
    readonly referenceRoots: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }[];
    readonly resolvedSelection: DraftEnvironmentSelection | null;
    readonly zeroPrimary: boolean;
    readonly resolvedEnvironment: WorkspaceEnvironment | null;
  }> {
    this.#assertValidExplicitRootsOverride(params.environmentConfig);
    const baseConfig: Record<string, unknown> = {
      ...(params.environmentConfig ?? {}),
    };
    const sel = params.environmentSelection;

    const strOpt = (key: string): string =>
      typeof baseConfig[key] === "string" ? String(baseConfig[key]).trim() : "";

    const selEnvId =
      typeof sel?.environmentId === "string" && sel.environmentId.trim()
        ? sel.environmentId.trim()
        : null;
    const cfgEnvId = strOpt("environmentId") || null;
    if (selEnvId && cfgEnvId && selEnvId !== cfgEnvId) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "environmentConfig.environmentId conflicts with environmentSelection.environmentId",
      );
    }
    const requestedEnvironmentId =
      sel !== undefined && sel !== null ? selEnvId : cfgEnvId;
    if (sel !== undefined && sel !== null && !selEnvId) {
      delete baseConfig["environmentId"];
    }

    let resolvedEnvironment: WorkspaceEnvironment | null = null;
    if (requestedEnvironmentId) {
      resolvedEnvironment = await this.#resolveWorkspaceEnvironmentForPrincipal(
        {
          workspaceConnectionId: params.workspaceConnectionId,
          memberId: params.memberId,
          environmentId: requestedEnvironmentId,
        },
      );
      if (!resolvedEnvironment) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Workspace environment '${requestedEnvironmentId}' was not found or is archived`,
        );
      }
      baseConfig["environmentId"] = resolvedEnvironment.id;
    }

    const assertCompatWithResolvedEnvironment = (check: {
      readonly environmentKind: EnvironmentKind;
      readonly primaryRepositoryId: string | null;
      readonly writableRepositoryIds?: readonly string[];
      readonly referenceRepositoryIds: readonly string[];
    }): void => {
      if (!resolvedEnvironment) return;
      try {
        assertThreadSelectionCompatibleWithEnvironment({
          env: resolvedEnvironment,
          environmentKind: check.environmentKind,
          primaryRepositoryId: check.primaryRepositoryId,
          ...(check.writableRepositoryIds !== undefined
            ? { writableRepositoryIds: check.writableRepositoryIds }
            : {}),
          referenceRepositoryIds: check.referenceRepositoryIds,
        });
      } catch (err) {
        if (err instanceof EnvironmentValidationError) {
          throw new SidecarRpcError(err.code, err.message);
        }
        throw err;
      }
    };

    const effectiveRequestedProfile =
      params.executionPolicy?.capabilityProfile ?? params.capabilityProfile;

    if (!sel) {
      const zeroPrimary = baseConfig["zeroPrimary"] === true;
      const rawRefIds = Array.isArray(baseConfig["referenceRepositoryIds"])
        ? baseConfig["referenceRepositoryIds"].filter(
            (id): id is string => typeof id === "string" && id.trim().length > 0,
          )
        : [];
      const rawWritableIds = Array.isArray(baseConfig["writableRepositoryIds"])
        ? baseConfig["writableRepositoryIds"].filter(
            (id): id is string => typeof id === "string" && id.trim().length > 0,
          )
        : [];
      const explicitRoots = Array.isArray(baseConfig["roots"])
        ? baseConfig["roots"]
        : [];

      const defaultedKind =
        params.environmentKind ?? (zeroPrimary ? "granted-folder" : "workspace-only");
      const defaultedProfile =
        effectiveRequestedProfile ??
        (defaultedKind === "workspace-only" ? "business" : undefined);

      if (
        defaultedKind === "workspace-only" ||
        defaultedProfile === "business"
      ) {
        if (
          zeroPrimary ||
          rawRefIds.length > 0 ||
          rawWritableIds.length > 0 ||
          explicitRoots.length > 0 ||
          strOpt("cwd") !== "" ||
          strOpt("repoDir") !== "" ||
          strOpt("repositoryId") !== "" ||
          strOpt("worktreePath") !== ""
        ) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "Invalid capabilityProfile/environmentKind combination: workspace-only / business threads cannot attach primary or reference repositories or folders",
          );
        }
      }

      const referenceRoots: Array<{
        readonly repository: WorkspaceRepository;
        readonly checkout: LocalRepositoryCheckout;
        readonly canonicalPath: string;
      }> = [];
      const seenRefIds = new Set<string>();
      for (const refId of rawRefIds) {
        if (seenRefIds.has(refId)) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            `Duplicate reference repository '${refId}'`,
          );
        }
        seenRefIds.add(refId);
        referenceRoots.push(
          await this.#resolveRepositoryCheckoutForPrincipal({
            workspaceConnectionId: params.workspaceConnectionId,
            memberId: params.memberId,
            repositoryId: refId,
          }),
        );
      }

      if (zeroPrimary) {
        if (referenceRoots.length === 0) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "0-primary thread requires at least one reference repository",
          );
        }
        if (
          rawWritableIds.length > 0 ||
          strOpt("cwd") !== "" ||
          strOpt("repoDir") !== "" ||
          strOpt("repositoryId") !== "" ||
          strOpt("worktreePath") !== ""
        ) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "0-primary reference thread cannot set primary cwd, repoDir, repositoryId, writableRepositoryIds, or worktreePath",
          );
        }
        const reqKind = params.environmentKind;
        const reqMode =
          params.localApprovalMode ?? params.executionPolicy?.localApprovalMode;
        if (
          (reqKind !== undefined && reqKind !== "granted-folder") ||
          (effectiveRequestedProfile !== undefined &&
            effectiveRequestedProfile !== "folder-read") ||
          (reqMode !== undefined && reqMode !== "standard")
        ) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "0-primary reference repository threads must use granted-folder / folder-read / standard",
          );
        }
        this.#assertPairwiseNoRootOverlap({
          primaryPaths: [],
          referencePaths: referenceRoots.map((r) => r.canonicalPath),
        });
        assertCompatWithResolvedEnvironment({
          environmentKind: "granted-folder",
          primaryRepositoryId: null,
          writableRepositoryIds: [],
          referenceRepositoryIds: referenceRoots.map((r) => r.repository.id),
        });
        baseConfig["zeroPrimary"] = true;
        baseConfig["cwd"] = "";
        baseConfig["referenceRepositoryIds"] = referenceRoots.map(
          (r) => r.repository.id,
        );
        return {
          environmentKind: "granted-folder",
          capabilityProfile: "folder-read",
          localApprovalMode: "standard",
          environmentConfig: baseConfig,
          primaryRepositoryId: null,
          primaryCheckoutId: null,
          writableRoots: [],
          nestedRoots: [],
          referenceRoots,
          resolvedSelection: null,
          zeroPrimary: true,
          resolvedEnvironment,
        };
      }

      const cfgPrimaryRepoId = strOpt("repositoryId") || null;
      const orderedWritableIds: string[] = [];
      if (rawWritableIds.length > 0) {
        if (rawWritableIds.length > MAX_ENVIRONMENT_WRITABLE_REPOS) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            `At most ${MAX_ENVIRONMENT_WRITABLE_REPOS} writable repositories may be attached`,
          );
        }
        const seenW = new Set<string>();
        for (const wid of rawWritableIds) {
          if (seenW.has(wid)) {
            throw new SidecarRpcError(
              "INVALID_ENVIRONMENT",
              `Duplicate writable repository '${wid}'`,
            );
          }
          if (seenRefIds.has(wid)) {
            throw new SidecarRpcError(
              "INVALID_ENVIRONMENT",
              "Writable repository cannot also be attached as a reference repository",
            );
          }
          seenW.add(wid);
          orderedWritableIds.push(wid);
        }
        if (cfgPrimaryRepoId && !seenW.has(cfgPrimaryRepoId)) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "environmentConfig.repositoryId must be included in writableRepositoryIds",
          );
        }
        if (cfgPrimaryRepoId && orderedWritableIds[0] !== cfgPrimaryRepoId) {
          const idx = orderedWritableIds.indexOf(cfgPrimaryRepoId);
          orderedWritableIds.splice(idx, 1);
          orderedWritableIds.unshift(cfgPrimaryRepoId);
        }
      } else if (cfgPrimaryRepoId) {
        orderedWritableIds.push(cfgPrimaryRepoId);
      }

      const resolvedWritables: Array<{
        readonly repository: WorkspaceRepository;
        readonly checkout: LocalRepositoryCheckout;
        readonly canonicalPath: string;
      }> = [];
      for (const wid of orderedWritableIds) {
        resolvedWritables.push(
          await this.#resolveRepositoryCheckoutForPrincipal({
            workspaceConnectionId: params.workspaceConnectionId,
            memberId: params.memberId,
            repositoryId: wid,
          }),
        );
      }

      const nestedRoots =
        defaultedKind === "granted-folder"
          ? await this.#discoverNestedRootsForParentFolders({
              workspaceConnectionId: params.workspaceConnectionId,
              memberId: params.memberId,
              parentRoots: resolvedWritables,
            })
          : [];
      const nestedChildPaths = new Set(nestedRoots.map((n) => n.canonicalPath));
      const effectiveWritables = resolvedWritables.filter(
        (w, idx) => idx === 0 || !nestedChildPaths.has(w.canonicalPath),
      );
      for (let i = 0; i < effectiveWritables.length; i++) {
        for (let j = i + 1; j < effectiveWritables.length; j++) {
          const a = effectiveWritables[i]!.canonicalPath;
          const b = effectiveWritables[j]!.canonicalPath;
          if (isPathContainedWithin(a, b) || isPathContainedWithin(b, a)) {
            throw new SidecarRpcError(
              "INVALID_ENVIRONMENT",
              "Writable repository paths cannot overlap",
            );
          }
        }
      }

      const primaryRepositoryId = effectiveWritables[0]?.repository.id ?? null;
      const primaryCheckoutId = effectiveWritables[0]?.checkout.id ?? null;
      if (effectiveWritables.length > 0 && !strOpt("cwd") && defaultedKind === "granted-folder") {
        baseConfig["cwd"] = effectiveWritables[0]!.canonicalPath;
      }
      if (effectiveWritables.length > 1) {
        baseConfig["writableRepositoryIds"] = effectiveWritables.map(
          (w) => w.repository.id,
        );
      }

      const primaryPaths: string[] = [
        ...effectiveWritables.map((w) => w.canonicalPath),
        ...nestedRoots.map((n) => n.canonicalPath),
      ];
      if (strOpt("repoDir")) primaryPaths.push(strOpt("repoDir"));
      if (strOpt("cwd")) primaryPaths.push(strOpt("cwd"));
      if (strOpt("worktreePath")) primaryPaths.push(strOpt("worktreePath"));
      this.#assertPairwiseNoRootOverlap({
        primaryPaths,
        referencePaths: referenceRoots.map((r) => r.canonicalPath),
      });
      assertCompatWithResolvedEnvironment({
        environmentKind: defaultedKind,
        primaryRepositoryId,
        writableRepositoryIds: effectiveWritables.map((w) => w.repository.id),
        referenceRepositoryIds: referenceRoots.map((r) => r.repository.id),
      });

      return {
        environmentKind: params.environmentKind,
        capabilityProfile: params.capabilityProfile,
        localApprovalMode: params.localApprovalMode,
        environmentConfig: baseConfig,
        primaryRepositoryId,
        primaryCheckoutId,
        writableRoots: effectiveWritables,
        nestedRoots,
        referenceRoots,
        resolvedSelection: null,
        zeroPrimary: false,
        resolvedEnvironment,
      };
    }

    if (sel.mode === "workspace") {
      if (
        sel.primaryRepositoryId !== null ||
        (sel.writableRepositoryIds?.length ?? 0) > 0 ||
        (sel.referenceRepositoryIds?.length ?? 0) > 0 ||
        sel.worktree
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "Workspace-only mode cannot attach primary, writable, or reference repositories",
        );
      }
      if (
        (params.environmentKind !== undefined &&
          params.environmentKind !== "workspace-only") ||
        (effectiveRequestedProfile !== undefined &&
          effectiveRequestedProfile !== "business")
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "Workspace mode selection conflicts with non-workspace environmentKind or capabilityProfile",
        );
      }
      if (
        baseConfig["zeroPrimary"] === true ||
        strOpt("cwd") !== "" ||
        strOpt("repoDir") !== "" ||
        strOpt("repositoryId") !== "" ||
        strOpt("worktreePath") !== "" ||
        (Array.isArray(baseConfig["writableRepositoryIds"]) &&
          baseConfig["writableRepositoryIds"].length > 0) ||
        (Array.isArray(baseConfig["referenceRepositoryIds"]) &&
          baseConfig["referenceRepositoryIds"].length > 0)
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "Workspace mode selection conflicts with folder/repository fields in environmentConfig",
        );
      }
      assertCompatWithResolvedEnvironment({
        environmentKind: "workspace-only",
        primaryRepositoryId: null,
        writableRepositoryIds: [],
        referenceRepositoryIds: [],
      });
      delete baseConfig["zeroPrimary"];
      delete baseConfig["referenceRepositoryIds"];
      delete baseConfig["writableRepositoryIds"];
      delete baseConfig["repositoryId"];
      return {
        environmentKind: "workspace-only",
        capabilityProfile: "business",
        localApprovalMode: params.localApprovalMode,
        environmentConfig: baseConfig,
        primaryRepositoryId: null,
        primaryCheckoutId: null,
        writableRoots: [],
        nestedRoots: [],
        referenceRoots: [],
        resolvedSelection: {
          mode: "workspace",
          primaryRepositoryId: null,
          writableRepositoryIds: [],
          referenceRepositoryIds: [],
          worktree: false,
          ...(resolvedEnvironment ? { environmentId: resolvedEnvironment.id } : {}),
        },
        zeroPrimary: false,
        resolvedEnvironment,
      };
    }

    // sel.mode === "repos"
    if (
      params.environmentKind === "workspace-only" ||
      effectiveRequestedProfile === "business"
    ) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "Repository selection cannot be combined with workspace-only or business profile",
      );
    }

    const rawWritableSel = (sel.writableRepositoryIds ?? [])
      .map((id) => (typeof id === "string" ? id.trim() : ""))
      .filter((id) => id.length > 0);
    const selPrimaryId =
      typeof sel.primaryRepositoryId === "string" && sel.primaryRepositoryId.trim()
        ? sel.primaryRepositoryId.trim()
        : null;

    const requestedWritableIds: string[] = [];
    if (rawWritableSel.length > 0) {
      const seenW = new Set<string>();
      for (const wid of rawWritableSel) {
        if (seenW.has(wid)) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            `Duplicate writable repository '${wid}'`,
          );
        }
        seenW.add(wid);
        requestedWritableIds.push(wid);
      }
      if (selPrimaryId) {
        if (!seenW.has(selPrimaryId)) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "environmentSelection.primaryRepositoryId must be included in writableRepositoryIds",
          );
        }
        if (requestedWritableIds[0] !== selPrimaryId) {
          const idx = requestedWritableIds.indexOf(selPrimaryId);
          requestedWritableIds.splice(idx, 1);
          requestedWritableIds.unshift(selPrimaryId);
        }
      }
    } else if (selPrimaryId) {
      requestedWritableIds.push(selPrimaryId);
    }

    if (requestedWritableIds.length > MAX_ENVIRONMENT_WRITABLE_REPOS) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        `At most ${MAX_ENVIRONMENT_WRITABLE_REPOS} writable repositories may be attached`,
      );
    }
    const requestedWritableSet = new Set(requestedWritableIds);

    const rawRefIds = sel.referenceRepositoryIds ?? [];
    if (Array.isArray(baseConfig["referenceRepositoryIds"])) {
      const cfgRefs = baseConfig["referenceRepositoryIds"].filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      );
      if (
        cfgRefs.length !== rawRefIds.length ||
        cfgRefs.some((id, idx) => id !== rawRefIds[idx])
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "environmentConfig.referenceRepositoryIds conflicts with environmentSelection.referenceRepositoryIds",
        );
      }
    }

    const seenRefIds = new Set<string>();
    const referenceRoots: Array<{
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }> = [];
    for (const refId of rawRefIds) {
      if (requestedWritableSet.has(refId)) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "Primary or writable repository cannot also be attached as a reference repository",
        );
      }
      if (seenRefIds.has(refId)) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          `Duplicate reference repository '${refId}'`,
        );
      }
      seenRefIds.add(refId);
      referenceRoots.push(
        await this.#resolveRepositoryCheckoutForPrincipal({
          workspaceConnectionId: params.workspaceConnectionId,
          memberId: params.memberId,
          repositoryId: refId,
        }),
      );
    }

    this.#assertPairwiseNoRootOverlap({
      primaryPaths: [],
      referencePaths: referenceRoots.map((r) => r.canonicalPath),
    });

    if (requestedWritableIds.length === 0) {
      if (referenceRoots.length === 0) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "0-primary repository selection requires at least one reference repository",
        );
      }
      if (sel.worktree) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "0-primary reference repository threads cannot use a git worktree",
        );
      }
      if (
        strOpt("cwd") !== "" ||
        strOpt("repoDir") !== "" ||
        strOpt("repositoryId") !== "" ||
        strOpt("worktreePath") !== ""
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "0-primary repository selection conflicts with primary folder/worktree fields in environmentConfig",
        );
      }
      const reqKind = params.environmentKind;
      const reqMode =
        params.localApprovalMode ?? params.executionPolicy?.localApprovalMode;
      if (
        (reqKind !== undefined && reqKind !== "granted-folder") ||
        (effectiveRequestedProfile !== undefined &&
          effectiveRequestedProfile !== "folder-read") ||
        (reqMode !== undefined && reqMode !== "standard")
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "0-primary reference repository threads must use granted-folder / folder-read / standard",
        );
      }
      assertCompatWithResolvedEnvironment({
        environmentKind: "granted-folder",
        primaryRepositoryId: null,
        writableRepositoryIds: [],
        referenceRepositoryIds: referenceRoots.map((r) => r.repository.id),
      });
      baseConfig["zeroPrimary"] = true;
      baseConfig["cwd"] = "";
      baseConfig["isGitRepo"] = false;
      baseConfig["referenceRepositoryIds"] = referenceRoots.map(
        (r) => r.repository.id,
      );
      delete baseConfig["repositoryId"];
      delete baseConfig["writableRepositoryIds"];
      delete baseConfig["repoDir"];
      delete baseConfig["repoRoot"];
      delete baseConfig["branchName"];
      delete baseConfig["baseRef"];
      return {
        environmentKind: "granted-folder",
        capabilityProfile: "folder-read",
        localApprovalMode: "standard",
        environmentConfig: baseConfig,
        primaryRepositoryId: null,
        primaryCheckoutId: null,
        writableRoots: [],
        nestedRoots: [],
        referenceRoots,
        resolvedSelection: {
          mode: "repos",
          primaryRepositoryId: null,
          writableRepositoryIds: [],
          referenceRepositoryIds: referenceRoots.map((r) => r.repository.id),
          worktree: false,
          ...(resolvedEnvironment ? { environmentId: resolvedEnvironment.id } : {}),
        },
        zeroPrimary: true,
        resolvedEnvironment,
      };
    }

    const effectivePrimaryId = requestedWritableIds[0]!;
    if (baseConfig["zeroPrimary"] === true) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "environmentConfig.zeroPrimary conflicts with environmentSelection writable repositories",
      );
    }
    if (
      strOpt("repositoryId") &&
      strOpt("repositoryId") !== effectivePrimaryId
    ) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "environmentConfig.repositoryId conflicts with environmentSelection.primaryRepositoryId",
      );
    }

    const resolvedWritables: Array<{
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }> = [];
    for (const wid of requestedWritableIds) {
      resolvedWritables.push(
        await this.#resolveRepositoryCheckoutForPrincipal({
          workspaceConnectionId: params.workspaceConnectionId,
          memberId: params.memberId,
          repositoryId: wid,
        }),
      );
    }

    const resolvedKind: EnvironmentKind =
      params.environmentKind ??
      (sel.worktree ? "git-worktree" : "granted-folder");
    if (
      params.environmentKind !== undefined &&
      ((sel.worktree && params.environmentKind !== "git-worktree") ||
        (!sel.worktree && params.environmentKind === "git-worktree"))
    ) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "environmentKind conflicts with environmentSelection.worktree",
      );
    }

    const nestedRoots =
      resolvedKind === "granted-folder"
        ? await this.#discoverNestedRootsForParentFolders({
            workspaceConnectionId: params.workspaceConnectionId,
            memberId: params.memberId,
            parentRoots: resolvedWritables,
          })
        : [];
    const nestedChildPaths = new Set(nestedRoots.map((n) => n.canonicalPath));
    // Absorb any child repo that is already nested inside a writable parent folder
    // (preserving index 0 unless index 0 itself is a child of a later writable parent).
    const effectiveWritables = resolvedWritables.filter(
      (w) => !nestedChildPaths.has(w.canonicalPath),
    );
    if (effectiveWritables.length === 0) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "Writable repository selection resolved to no top-level roots",
      );
    }
    for (let i = 0; i < effectiveWritables.length; i++) {
      for (let j = i + 1; j < effectiveWritables.length; j++) {
        const a = effectiveWritables[i]!.canonicalPath;
        const b = effectiveWritables[j]!.canonicalPath;
        if (isPathContainedWithin(a, b) || isPathContainedWithin(b, a)) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "Writable repository paths cannot overlap",
          );
        }
      }
    }

    const resolved = effectiveWritables[0]!;
    if (
      strOpt("repoDir") &&
      this.#resolveCanonicalComparablePath(strOpt("repoDir")) !==
        resolved.canonicalPath
    ) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "environmentConfig.repoDir conflicts with selected primary repository checkout path",
      );
    }
    if (
      resolvedKind === "granted-folder" &&
      strOpt("cwd") &&
      this.#resolveCanonicalComparablePath(strOpt("cwd")) !==
        resolved.canonicalPath
    ) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "environmentConfig.cwd conflicts with selected primary repository checkout path",
      );
    }

    const primaryPathsToCheck = [
      ...effectiveWritables.map((w) => w.canonicalPath),
      ...nestedRoots.map((n) => n.canonicalPath),
    ];
    if (resolvedKind === "git-worktree" && strOpt("worktreePath")) {
      primaryPathsToCheck.push(strOpt("worktreePath"));
    }
    this.#assertPairwiseNoRootOverlap({
      primaryPaths: primaryPathsToCheck,
      referencePaths: referenceRoots.map((r) => r.canonicalPath),
    });
    const effectiveWritableIds = effectiveWritables.map((w) => w.repository.id);
    assertCompatWithResolvedEnvironment({
      environmentKind: resolvedKind,
      primaryRepositoryId: resolved.repository.id,
      writableRepositoryIds: effectiveWritableIds,
      referenceRepositoryIds: referenceRoots.map((r) => r.repository.id),
    });

    delete baseConfig["zeroPrimary"];
    baseConfig["repositoryId"] = resolved.repository.id;
    if (effectiveWritableIds.length > 1) {
      baseConfig["writableRepositoryIds"] = effectiveWritableIds;
    } else {
      delete baseConfig["writableRepositoryIds"];
    }
    if (referenceRoots.length > 0) {
      baseConfig["referenceRepositoryIds"] = referenceRoots.map(
        (r) => r.repository.id,
      );
    } else {
      delete baseConfig["referenceRepositoryIds"];
    }
    if (resolvedKind === "git-worktree") {
      if (!strOpt("repoDir") && !strOpt("cwd")) {
        baseConfig["repoDir"] = resolved.canonicalPath;
      }
      if (
        typeof sel.branchName === "string" &&
        sel.branchName.trim() &&
        !strOpt("branchName")
      ) {
        baseConfig["branchName"] = sel.branchName.trim();
      }
      if (
        typeof sel.baseRef === "string" &&
        sel.baseRef.trim() &&
        !strOpt("baseRef")
      ) {
        baseConfig["baseRef"] = sel.baseRef.trim();
      }
      if (
        sel.baseRefsByRepositoryId &&
        Object.keys(sel.baseRefsByRepositoryId).length > 0 &&
        !baseConfig["baseRefsByRepositoryId"]
      ) {
        baseConfig["baseRefsByRepositoryId"] = sel.baseRefsByRepositoryId;
      }
    } else if (resolvedKind === "granted-folder") {
      if (!strOpt("cwd")) {
        baseConfig["cwd"] = resolved.canonicalPath;
      }
    }
    const resolvedSelection: DraftEnvironmentSelection = {
      mode: "repos",
      primaryRepositoryId: resolved.repository.id,
      writableRepositoryIds: effectiveWritableIds,
      referenceRepositoryIds: referenceRoots.map((r) => r.repository.id),
      worktree: resolvedKind === "git-worktree",
      ...(typeof baseConfig["branchName"] === "string" &&
      baseConfig["branchName"].trim()
        ? { branchName: baseConfig["branchName"].trim() }
        : {}),
      ...(typeof baseConfig["baseRef"] === "string" &&
      baseConfig["baseRef"].trim()
        ? { baseRef: baseConfig["baseRef"].trim() }
        : {}),
      ...(sel.baseRefsByRepositoryId
        ? { baseRefsByRepositoryId: sel.baseRefsByRepositoryId }
        : {}),
      ...(resolvedEnvironment ? { environmentId: resolvedEnvironment.id } : {}),
    };
    return {
      environmentKind: resolvedKind,
      capabilityProfile: params.capabilityProfile,
      localApprovalMode: params.localApprovalMode,
      environmentConfig: baseConfig,
      primaryRepositoryId: resolved.repository.id,
      primaryCheckoutId: resolved.checkout.id,
      writableRoots: effectiveWritables,
      nestedRoots,
      referenceRoots,
      resolvedSelection,
      zeroPrimary: false,
      resolvedEnvironment,
    };
  }

  #buildEnvironmentRootsInput(params: {
    readonly environmentKind: EnvironmentKind;
    readonly capabilityProfile: CapabilityProfile;
    readonly envConfig: Record<string, unknown>;
    readonly primaryRepositoryId: string | null;
    readonly primaryCheckoutId: string | null;
    readonly writableRoots?: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }[];
    readonly nestedRoots?: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
      readonly parentRootRepositoryId: string;
    }[];
    readonly referenceRoots: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }[];
    readonly bundleMembers?: readonly {
      readonly memberId: string;
      readonly repositoryId: string | null;
      readonly checkoutId: string | null;
      readonly repoRootPath: string;
      readonly worktreePath: string;
      readonly branchName: string | null;
      readonly baseRef: string | null;
    }[];
    readonly zeroPrimary: boolean;
  }): ThreadEnvironmentRootInput[] {
    const roots: ThreadEnvironmentRootInput[] = [];
    const primaryPaths: string[] = [];
    const writeAccess: "ro" | "rw" =
      params.capabilityProfile === "folder-read" ? "ro" : "rw";
    if (params.environmentKind !== "workspace-only" && !params.zeroPrimary) {
      if (params.bundleMembers && params.bundleMembers.length > 0) {
        const removedAt =
          typeof params.envConfig["worktreeRemovedAt"] === "string"
            ? params.envConfig["worktreeRemovedAt"]
            : null;
        params.bundleMembers.forEach((member, idx) => {
          primaryPaths.push(member.worktreePath, member.repoRootPath);
          roots.push({
            repositoryId: member.repositoryId,
            checkoutId: member.checkoutId,
            role: idx === 0 ? "primary" : "writable",
            access: writeAccess,
            resolvedRootPath: member.worktreePath,
            repoRootPath: member.repoRootPath,
            worktreePath: member.worktreePath,
            worktreeBranch: member.branchName,
            baseRef: member.baseRef,
            managedWorktree: true,
            worktreeRemovedAt: removedAt,
            worktreeBundleMemberId: member.memberId,
          });
        });
      } else {
        const cwd =
          typeof params.envConfig["cwd"] === "string"
            ? params.envConfig["cwd"].trim()
            : "";
        if (cwd) {
          const repoRootPath =
            typeof params.envConfig["repoDir"] === "string" &&
            params.envConfig["repoDir"].trim()
              ? params.envConfig["repoDir"].trim()
              : typeof params.envConfig["repoRoot"] === "string" &&
                  params.envConfig["repoRoot"].trim()
                ? params.envConfig["repoRoot"].trim()
                : null;
          primaryPaths.push(cwd);
          if (repoRootPath) primaryPaths.push(repoRootPath);
          roots.push({
            repositoryId: params.primaryRepositoryId,
            checkoutId: params.primaryCheckoutId,
            role: "primary",
            access: writeAccess,
            resolvedRootPath: cwd,
            repoRootPath,
            worktreePath: params.environmentKind === "git-worktree" ? cwd : null,
            worktreeBranch:
              typeof params.envConfig["branchName"] === "string"
                ? params.envConfig["branchName"]
                : null,
            baseRef:
              typeof params.envConfig["baseRef"] === "string"
                ? params.envConfig["baseRef"]
                : null,
            managedWorktree: Boolean(params.envConfig["managedWorktree"]),
            worktreeRemovedAt:
              typeof params.envConfig["worktreeRemovedAt"] === "string"
                ? params.envConfig["worktreeRemovedAt"]
                : null,
          });
        }
        // Emit secondary writable roots (indices 1..N) for direct multi-writable environments
        const secondaryWritables = (params.writableRoots ?? []).slice(1);
        for (const sec of secondaryWritables) {
          primaryPaths.push(sec.canonicalPath);
          roots.push({
            repositoryId: sec.repository.id,
            checkoutId: sec.checkout.id,
            role: "writable",
            access: writeAccess,
            resolvedRootPath: sec.canonicalPath,
            repoRootPath: sec.repository.kind === "git" ? sec.canonicalPath : null,
            worktreePath: null,
            worktreeBranch: null,
            baseRef: null,
            managedWorktree: false,
            worktreeRemovedAt: null,
          });
        }
        // Emit depth-1 discovered nested Git roots inside direct parent folders
        for (const nested of params.nestedRoots ?? []) {
          primaryPaths.push(nested.canonicalPath);
          roots.push({
            repositoryId: nested.repository.id,
            checkoutId: nested.checkout.id,
            role: "nested",
            access: writeAccess,
            resolvedRootPath: nested.canonicalPath,
            repoRootPath: nested.canonicalPath,
            worktreePath: null,
            worktreeBranch: null,
            baseRef: null,
            managedWorktree: false,
            worktreeRemovedAt: null,
            parentRootRepositoryId: nested.parentRootRepositoryId,
          });
        }
      }
    }
    for (const ref of params.referenceRoots) {
      roots.push({
        repositoryId: ref.repository.id,
        checkoutId: ref.checkout.id,
        role: "reference",
        access: "ro",
        resolvedRootPath: ref.canonicalPath,
        repoRootPath: ref.repository.kind === "git" ? ref.canonicalPath : null,
        worktreePath: null,
        worktreeBranch: null,
        baseRef: null,
        managedWorktree: false,
        worktreeRemovedAt: null,
      });
    }
    this.#assertPairwiseNoRootOverlap({
      primaryPaths,
      referencePaths: params.referenceRoots.map((r) => r.canonicalPath),
    });
    return roots;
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
    await this.#ensureGrantPinsHydrated();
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

    // Reconcile any delegation batches stranded in 'launching' across restart against actual child turn states
    const strandedBatches = await this.#store
      .listLaunchingDelegationBatches()
      .catch(() => []);
    for (const batch of strandedBatches) {
      const patch: Record<string, DelegationBatchChildStatus> = {};
      let completedCount = 0;
      let failedCount = 0;
      for (const spec of batch.childSpecs) {
        const existingStatus = batch.perChildStatus?.[spec.clientRequestId];
        if (existingStatus?.status === "completed") {
          completedCount += 1;
          continue;
        }
        if (existingStatus?.status === "failed") {
          failedCount += 1;
          continue;
        }
        if (existingStatus?.threadId) {
          const childSnap = await this.#store
            .getThreadSnapshot(existingStatus.threadId)
            .catch(() => null);
          const turnStatus = childSnap?.turns[0]?.status;
          if (turnStatus === "completed") {
            completedCount += 1;
            patch[spec.clientRequestId] = {
              status: "completed",
              threadId: existingStatus.threadId,
            };
          } else {
            failedCount += 1;
            patch[spec.clientRequestId] = {
              status: "failed",
              threadId: existingStatus.threadId,
              errorCode:
                turnStatus === "interrupted" ? "INTERRUPTED" : "UNKNOWN_OUTCOME",
              errorMessage: "Sidecar restarted before batch child turn completed",
            };
          }
        } else {
          failedCount += 1;
          patch[spec.clientRequestId] = {
            status: "failed",
            errorCode: "INTERRUPTED",
            errorMessage: "Sidecar restarted while batch was launching",
          };
        }
      }
      const finalStatus: DelegationBatch["status"] =
        batch.childSpecs.length > 0 &&
        failedCount === 0 &&
        completedCount === batch.childSpecs.length
          ? "completed"
          : completedCount > 0
            ? "partial"
            : "failed";
      await this.#store
        .updateDelegationBatch({
          id: batch.id,
          status: finalStatus,
          perChildStatusPatch: patch,
        })
        .catch(() => null);
    }

    // Reconcile orphaned managed worktree bundles left in 'provisioning' after a crash (ADR 0101 §3).
    // Never delete a bundle that is already referenced by a committed environment revision!
    const orphanBundles = await this.#store
      .listManagedWorktreeBundles({ status: "provisioning" })
      .catch(() => [] as ManagedWorktreeBundle[]);
    for (const bundle of orphanBundles) {
      const isReferenced = await this.#store
        .isManagedWorktreeBundleReferenced(bundle.id)
        .catch(() => true);
      if (isReferenced) {
        await this.#store
          .updateManagedWorktreeBundleStatus({
            bundleId: bundle.id,
            status: "active",
          })
          .catch(() => {});
        continue;
      }
      const grantedFolders = this.#getGrantedFoldersForPrincipal(
        bundle.workspaceConnectionId,
        bundle.memberId,
      );
      await this.#rollbackWorktreeBundle(
        bundle.id,
        grantedFolders,
        "Recovered orphaned provisioning bundle on startup",
      ).catch(() => {});
    }

    // Reconcile bundles interrupted mid-removal ('removing') so they become retryable or finalized.
    const removingBundles = await this.#store
      .listManagedWorktreeBundles({ status: "removing" })
      .catch(() => [] as ManagedWorktreeBundle[]);
    for (const bundle of removingBundles) {
      const grantedFolders = this.#getGrantedFoldersForPrincipal(
        bundle.workspaceConnectionId,
        bundle.memberId,
      );
      let allRemoved = true;
      for (const member of bundle.members) {
        if (member.status === "removed") continue;
        const wtExists = fs.existsSync(member.worktreePath);
        if (!wtExists) {
          const regEntries = await listRepositoryWorktrees(
            member.repoRootPath,
            grantedFolders,
          ).catch(() => null);
          const resolvedMember = path.resolve(member.worktreePath);
          if (
            regEntries !== null &&
            !regEntries.some((e) => e.realPath === resolvedMember)
          ) {
            await this.#store
              .updateManagedWorktreeMemberStatus({
                memberId: member.id,
                status: "removed",
              })
              .catch(() => {});
            continue;
          }
        }
        allRemoved = false;
      }
      let dirClean = !fs.existsSync(bundle.bundleDir);
      if (allRemoved && !dirClean) {
        try {
          const st = fs.lstatSync(bundle.bundleDir);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            const remaining = fs.readdirSync(bundle.bundleDir);
            if (remaining.length === 0) {
              fs.rmdirSync(bundle.bundleDir);
              dirClean = true;
            }
          }
        } catch {
          dirClean = false;
        }
      }
      await this.#store
        .updateManagedWorktreeBundleStatus({
          bundleId: bundle.id,
          status: allRemoved && dirClean ? "removed" : "failed",
          lastError:
            allRemoved && dirClean
              ? null
              : "Interrupted while removing worktree bundle; retry removal to finish cleanup",
        })
        .catch(() => {});
    }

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
    readonly hasReferenceRepos?: boolean | undefined;
    readonly scatteredMultiRootCount?: number | undefined;
    readonly namedEnvironment?: WorkspaceEnvironment | null | undefined;
    readonly confirmEscalation?: boolean | undefined;
    readonly existing?: {
      readonly environmentKind?: EnvironmentKind | undefined;
      readonly capabilityProfile: CapabilityProfile;
      readonly localApprovalMode?: LocalApprovalMode | undefined;
      readonly folderChanged: boolean;
      readonly environmentKindChanged: boolean;
      readonly referenceRootsAdded?: boolean | undefined;
      readonly writablePaths?: readonly string[];
      readonly referencePaths?: readonly string[];
      readonly nextWritablePaths?: readonly string[];
      readonly nextReferencePaths?: readonly string[];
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
      if (params.hasReferenceRepos && !this.#driverSupportsReferenceRepos(driver)) {
        throw new SidecarRpcError(
          "UNSUPPORTED_PROFILE",
          `Provider '${params.providerId}' does not support reference repositories`,
        );
      }
      if (
        environmentKind === "granted-folder" &&
        (params.scatteredMultiRootCount ?? 0) > 1
      ) {
        const supportsMulti =
          driver.capabilities.supportsAdditionalWritableRoots === true;
        const maxRoots = driver.capabilities.maxWritableRoots ?? 1;
        if (!supportsMulti || maxRoots < (params.scatteredMultiRootCount ?? 0)) {
          throw new SidecarRpcError(
            "MULTI_ROOT_REQUIRES_WORKTREE",
            `Provider '${params.providerId}' does not support multiple scattered direct-checkout repositories; switch to isolated Git worktrees or use a parent folder`,
          );
        }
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
    if (params.namedEnvironment) {
      try {
        assertLocalApprovalWithinEnvironmentCeiling(
          params.namedEnvironment,
          localApprovalMode,
        );
      } catch (err) {
        if (err instanceof EnvironmentValidationError) {
          throw new SidecarRpcError(err.code, err.message);
        }
        throw err;
      }
    }
    const authorityAdjustedBasePolicy: ExecutionPolicy =
      params.namedEnvironment?.workspaceAuthorityOverride
        ? {
            ...basePolicy,
            workspaceAuthority: applyEnvironmentAuthorityOverride(
              basePolicy.workspaceAuthority,
              params.namedEnvironment.workspaceAuthorityOverride,
            ),
          }
        : basePolicy;
    const executionPolicy: ExecutionPolicy = this.#clampCallerPolicy
      ? clampExecutionPolicy(authorityAdjustedBasePolicy, capabilityProfile)
      : authorityAdjustedBasePolicy;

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
      const authorityDiff =
        params.existing.writablePaths !== undefined &&
        params.existing.nextWritablePaths !== undefined
          ? compareEffectiveEnvironmentAuthority(
              {
                environmentKind:
                  params.existing.environmentKind ?? environmentKind,
                capabilityProfile: params.existing.capabilityProfile,
                localApprovalMode:
                  params.existing.localApprovalMode ?? "standard",
                writablePaths: params.existing.writablePaths,
                referencePaths: params.existing.referencePaths ?? [],
              },
              {
                environmentKind,
                capabilityProfile,
                localApprovalMode,
                writablePaths: params.existing.nextWritablePaths,
                referencePaths: params.existing.nextReferencePaths ?? [],
              },
            )
          : null;
      if (
        (nextRank > currentRank ||
          nextApprovalRank > currentApprovalRank ||
          params.existing.folderChanged ||
          params.existing.referenceRootsAdded ||
          (authorityDiff?.isEscalation ?? false) ||
          (params.existing.environmentKindChanged &&
            environmentKind !== "workspace-only")) &&
        params.confirmEscalation !== true
      ) {
        throw new SidecarRpcError(
          "ESCALATION_CONFIRMATION_REQUIRED",
          "Explicit user confirmation is required to widen capability profile, elevate localApprovalMode, change environment, or expand repository access",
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

  #preserveExplicitEnvironmentRootsWithWorktreeRemoved(
    roots: readonly ThreadEnvironmentRoot[],
    removedAt: string,
  ): ThreadEnvironmentRootInput[] {
    return roots.map((r) => ({
      repositoryId: r.repositoryId,
      checkoutId: r.checkoutId,
      role: r.role,
      access: r.access,
      resolvedRootPath: r.resolvedRootPath,
      repoRootPath: r.repoRootPath,
      worktreePath: r.worktreePath,
      worktreeBranch: r.worktreeBranch,
      baseRef: r.baseRef,
      managedWorktree: r.managedWorktree,
      worktreeRemovedAt: r.worktreePath ? removedAt : r.worktreeRemovedAt,
      parentRootRepositoryId: r.parentRootRepositoryId ?? null,
      worktreeBundleMemberId: r.worktreeBundleMemberId ?? null,
    }));
  }

  async #expandWorktreeBundleTargets(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly writableRoots: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }[];
  }): Promise<{
    readonly isBundle: boolean;
    readonly targets: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }[];
  }> {
    if (params.writableRoots.length === 0) {
      return { isBundle: false, targets: [] };
    }
    const hasFolderParent = params.writableRoots.some(
      (r) => r.repository.kind === "folder",
    );
    if (params.writableRoots.length === 1 && !hasFolderParent) {
      return { isBundle: false, targets: params.writableRoots };
    }

    const nested = hasFolderParent
      ? await this.#discoverNestedRootsForParentFolders({
          workspaceConnectionId: params.workspaceConnectionId,
          memberId: params.memberId,
          parentRoots: params.writableRoots,
        })
      : [];

    const targets: Array<{
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }> = [];
    const seenPaths = new Set<string>();

    for (const w of params.writableRoots) {
      if (w.repository.kind === "folder") {
        const children = nested.filter(
          (n) => n.parentRootRepositoryId === w.repository.id,
        );
        if (children.length === 0) {
          throw new SidecarRpcError(
            "NOT_A_GIT_REPO",
            `Folder '${w.repository.name}' contains no Git repositories for worktree isolation`,
          );
        }
        for (const child of children) {
          if (seenPaths.has(child.canonicalPath)) continue;
          seenPaths.add(child.canonicalPath);
          targets.push({
            repository: child.repository,
            checkout: child.checkout,
            canonicalPath: child.canonicalPath,
          });
        }
      } else {
        if (seenPaths.has(w.canonicalPath)) continue;
        seenPaths.add(w.canonicalPath);
        targets.push(w);
      }
    }

    if (targets.length === 0) {
      throw new SidecarRpcError(
        "NOT_A_GIT_REPO",
        "No Git repositories were found for worktree isolation",
      );
    }
    if (targets.length > MAX_ENVIRONMENT_WRITABLE_REPOS) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        `Coordinated worktree bundles support at most ${MAX_ENVIRONMENT_WRITABLE_REPOS} repositories (found ${targets.length})`,
      );
    }
    return { isBundle: true, targets };
  }

  #stripHostOwnedEnvConfigKeys(
    cfg: Record<string, unknown> | undefined,
  ): Record<string, unknown> {
    if (!cfg) return {};
    const out: Record<string, unknown> = { ...cfg };
    delete out["worktreeBundleId"];
    delete out["worktreeBundleDir"];
    delete out["managedWorktree"];
    delete out["worktreeRemovedAt"];
    delete out["retainedWorktree"];
    delete out["readOnlyParentWorktree"];
    delete out["parentWorktreeThreadId"];
    delete out["parentWorktreeBundleId"];
    delete out["parentRepositoryId"];
    delete out["parentRepoDirs"];
    delete out["agentSubthread"];
    delete out["notifyParentOnComplete"];
    return out;
  }

  async #getOwnedWorktreeBundle(params: {
    readonly thread: ThreadSummary;
    readonly memberId: string;
    readonly bundleId: string;
  }): Promise<ManagedWorktreeBundle | null> {
    const bundle = await this.#store.getManagedWorktreeBundle(params.bundleId);
    if (!bundle) return null;
    if (
      bundle.threadId !== params.thread.id ||
      bundle.workspaceConnectionId !== params.thread.workspaceConnectionId ||
      normalizeGrantMemberId(bundle.memberId) !==
        normalizeGrantMemberId(params.memberId)
    ) {
      return null;
    }
    return bundle;
  }

  async #rollbackSingleCreatedWorktree(params: {
    readonly threadId: string;
    readonly repoRoot: string;
    readonly worktreePath: string;
    readonly branchName: string | null;
    readonly baseCommitSha: string | null;
    readonly repositoryId?: string | undefined;
    readonly grantedFolders: readonly string[];
  }): Promise<void> {
    await removeGrantedWorktree({
      repoDir: params.repoRoot,
      worktreePath: params.worktreePath,
      appDataDir: this.#appDataDir,
      threadId: params.threadId,
      ...(params.repositoryId ? { repositoryId: params.repositoryId } : {}),
      grantedFolders: params.grantedFolders,
      force: true,
      skipPrune: true,
    }).catch(() => {});
    if (params.branchName && params.baseCommitSha) {
      await deleteBranchIfAtSha({
        repoDir: params.repoRoot,
        branchName: params.branchName,
        expectedSha: params.baseCommitSha,
        grantedFolders: params.grantedFolders,
      }).catch(() => {});
    }
  }

  #isPathCoveredBySkipLeases(
    candidatePath: string,
    skipLeasePaths?: ReadonlySet<string>,
  ): boolean {
    if (!skipLeasePaths || skipLeasePaths.size === 0) return false;
    const canonical = this.#resolveCanonicalComparablePath(candidatePath);
    for (const held of skipLeasePaths) {
      const canonicalHeld = this.#resolveCanonicalComparablePath(held);
      if (
        isPathContainedWithin(canonical, canonicalHeld) ||
        isPathContainedWithin(canonicalHeld, canonical)
      ) {
        return true;
      }
    }
    return false;
  }

  async #rollbackWorktreeBundle(
    bundleId: string,
    grantedFolders: readonly string[],
    errorContext?: string,
    skipLeasePaths?: ReadonlySet<string>,
  ): Promise<void> {
    const bundle = await this.#store
      .getManagedWorktreeBundle(bundleId)
      .catch(() => null);
    if (!bundle) return;

    const cleanupErrors: string[] = [];
    const repoPaths = Array.from(
      new Set(
        bundle.members.map((m) =>
          this.#resolveCanonicalComparablePath(m.repoRootPath),
        ),
      ),
    ).filter((p) => !this.#isPathCoveredBySkipLeases(p, skipLeasePaths));
    const release =
      repoPaths.length > 0
        ? await this.#acquireCheckoutLeases(repoPaths).catch(() => () => {})
        : () => {};
    try {
      for (const member of bundle.members) {
        if (member.status === "removed") continue;
        try {
          const wtExists = fs.existsSync(member.worktreePath);
          let regEntries: readonly { readonly realPath: string }[];
          try {
            regEntries = await listRepositoryWorktrees(
              member.repoRootPath,
              grantedFolders,
            );
          } catch (listErr) {
            throw new Error(
              `Unable to verify worktree registration before rollback: ${
                listErr instanceof Error ? listErr.message : String(listErr)
              }`,
            );
          }
          const resolvedMember = wtExists
            ? this.#resolveCanonicalComparablePath(member.worktreePath)
            : path.resolve(member.worktreePath);
          const isRegistered = regEntries.some(
            (e) => e.realPath === resolvedMember,
          );
          if (isRegistered) {
            await removeGrantedWorktree({
              repoDir: member.repoRootPath,
              worktreePath: member.worktreePath,
              authorizedWorktreePath: member.worktreePath,
              appDataDir: this.#appDataDir,
              threadId: bundle.threadId,
              grantedFolders,
              force: true,
              skipPrune: true,
            });
          } else if (wtExists) {
            // Never recursively delete an unregistered pre-existing/unverified directory
            // for a 'pending' member whose creation never completed.
            if (
              member.status === "created" &&
              isAuthorizedBundleMemberPath(
                resolvedMember,
                member.worktreePath,
                this.#appDataDir,
                bundle.threadId,
              )
            ) {
              this.#safeRemoveSubtree(member.worktreePath);
            } else {
              throw new Error(
                "Refusing to delete unverified or pre-existing member directory during rollback",
              );
            }
          }

          // Delete branch ONLY if this bundle actually created it AND its ref still
          // atomically matches baseCommitSha (never deletes a branch that advanced).
          if (
            member.branchCreatedByBundle &&
            member.branchName &&
            member.baseCommitSha
          ) {
            await deleteBranchIfAtSha({
              repoDir: member.repoRootPath,
              branchName: member.branchName,
              expectedSha: member.baseCommitSha,
              grantedFolders,
            }).catch(() => {});
          }

          await this.#store
            .updateManagedWorktreeMemberStatus({
              memberId: member.id,
              status: "removed",
            })
            .catch(() => {});
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          cleanupErrors.push(`${member.memberDirName}: ${msg}`);
          await this.#store
            .updateManagedWorktreeMemberStatus({
              memberId: member.id,
              status: "failed",
            })
            .catch(() => {});
        }
      }

      if (cleanupErrors.length === 0 && fs.existsSync(bundle.bundleDir)) {
        try {
          const st = fs.lstatSync(bundle.bundleDir);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            cleanupErrors.push("bundleDir: symlink or non-directory");
          } else {
            const entries = fs.readdirSync(bundle.bundleDir);
            if (entries.length === 0) {
              fs.rmdirSync(bundle.bundleDir);
            } else {
              cleanupErrors.push(
                `bundleDir: left ${entries.length} unexpected entry(s)`,
              );
            }
          }
        } catch (err) {
          cleanupErrors.push(
            `bundleDir: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (cleanupErrors.length === 0) {
        await this.#store
          .updateManagedWorktreeBundleStatus({
            bundleId: bundle.id,
            status: "removed",
            lastError: errorContext ?? null,
          })
          .catch(() => {});
      } else {
        await this.#store
          .updateManagedWorktreeBundleStatus({
            bundleId: bundle.id,
            status: "failed",
            lastError: [errorContext, ...cleanupErrors]
              .filter(Boolean)
              .join("; "),
          })
          .catch(() => {});
      }
    } finally {
      release();
    }
  }

  async #provisionWorktreeBundle(params: {
    readonly threadId: string;
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly targets: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }[];
    readonly referenceRoots: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }[];
    readonly grantedFolders: readonly string[];
    readonly requestedBranchName?: string | undefined;
    readonly defaultBaseRef?: string | undefined;
    readonly baseRefsByRepositoryId?: Readonly<Record<string, string>> | undefined;
    readonly promptText?: string | null | undefined;
    readonly title?: string | null | undefined;
    readonly skipLeasePaths?: ReadonlySet<string> | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{
    readonly bundle: ManagedWorktreeBundle;
    readonly memberRoots: readonly {
      readonly memberId: string;
      readonly repositoryId: string | null;
      readonly checkoutId: string | null;
      readonly repoRootPath: string;
      readonly worktreePath: string;
      readonly branchName: string | null;
      readonly baseRef: string | null;
    }[];
    readonly branchName: string;
  }> {
    const preflighted: Array<{
      readonly target: (typeof params.targets)[number];
      readonly repoRoot: string;
      readonly baseRef: string | null;
    }> = [];
    for (const target of params.targets) {
      const repoInfo = await inspectGitRepository(
        target.canonicalPath,
        params.grantedFolders,
      );
      if (!repoInfo.isGitRepo || !repoInfo.repoRoot) {
        throw new SidecarRpcError(
          "NOT_A_GIT_REPO",
          `Repository '${target.repository.name}' is not a valid Git repository`,
        );
      }
      if (!repoInfo.headSha) {
        throw new PolicyError(
          "GIT_NO_HEAD",
          `Repository '${target.repository.name}' has no initial commit (unborn HEAD)`,
        );
      }
      const rawPerRepoRef = params.baseRefsByRepositoryId?.[target.repository.id];
      const rawBaseRef =
        typeof rawPerRepoRef === "string" && rawPerRepoRef.trim()
          ? rawPerRepoRef.trim()
          : params.defaultBaseRef?.trim() || null;
      const validatedBaseRef = rawBaseRef
        ? validateBranchOrRef(rawBaseRef, "baseRef")
        : null;
      preflighted.push({
        target,
        repoRoot: repoInfo.repoRoot,
        baseRef: validatedBaseRef,
      });
    }

    if (params.referenceRoots.length > 0) {
      this.#assertPairwiseNoRootOverlap({
        primaryPaths: preflighted.map((p) => p.repoRoot),
        referencePaths: params.referenceRoots.map((r) => r.canonicalPath),
      });
    }

    const leasePaths = preflighted
      .map((p) => p.repoRoot)
      .filter((p) => !this.#isPathCoveredBySkipLeases(p, params.skipLeasePaths));
    const releaseLease =
      leasePaths.length > 0
        ? await this.#acquireCheckoutLeases(leasePaths, params.signal)
        : () => {};
    let leaseReleased = false;
    const releaseOnce = () => {
      if (leaseReleased) return;
      leaseReleased = true;
      releaseLease();
    };
    let bundleId: string | null = null;
    try {
      // Resolve baseCommitSha INSIDE the checkout lease so a concurrent commit
      // while waiting for the lease cannot make base_commit_sha stale.
      const resolvedPreflight: Array<{
        readonly target: (typeof params.targets)[number];
        readonly repoRoot: string;
        readonly baseRef: string | null;
        readonly baseCommitSha: string;
      }> = [];
      for (const item of preflighted) {
        const baseCommitSha = await resolveGitCommitSha(
          item.repoRoot,
          item.baseRef ?? "HEAD",
          params.grantedFolders,
        );
        if (!baseCommitSha) {
          throw new SidecarRpcError(
            "INVALID_ARGUMENT",
            `Base ref '${item.baseRef ?? "HEAD"}' could not be resolved in repository '${item.target.repository.name}'`,
          );
        }
        resolvedPreflight.push({ ...item, baseCommitSha });
      }

      const explicitBranch = params.requestedBranchName?.trim()
        ? validateBranchOrRef(params.requestedBranchName.trim(), "branchName")
        : null;
      const branchName = explicitBranch
        ? explicitBranch
        : await resolveAvailableBranchNameAcrossRepos({
            repoRoots: resolvedPreflight.map((p) => p.repoRoot),
            preferredBranch: deriveReadableWorktreeBranchName({
              threadId: params.threadId,
              promptText: params.promptText,
              title: params.title,
            }),
            allowedRoots: params.grantedFolders,
          });

      bundleId = `wb-${randomUUID().slice(0, 12)}`;
      const bundleDir = resolveManagedWorktreeBundleDir(
        this.#appDataDir,
        params.threadId,
        bundleId,
        true,
      );
      const memberDirNames = deriveBundleMemberDirNames(
        resolvedPreflight.map((p) => ({
          checkoutId: p.target.checkout.id,
          canonicalPath: p.repoRoot,
        })),
      );

      const memberSpecs: Array<{
        readonly id: string;
        readonly repositoryId: string;
        readonly checkoutId: string;
        readonly memberDirName: string;
        readonly repoRootPath: string;
        readonly worktreePath: string;
        readonly branchName: string;
        readonly branchCreatedByBundle: boolean;
        readonly baseCommitSha: string;
        readonly baseRef: string | null;
      }> = [];

      for (const item of resolvedPreflight) {
        const dirName = memberDirNames.get(item.target.checkout.id)!;
        const memberPath = resolveManagedBundleMemberPath(bundleDir, dirName);
        memberSpecs.push({
          id: `wbm-${randomUUID().slice(0, 12)}`,
          repositoryId: item.target.repository.id,
          checkoutId: item.target.checkout.id,
          memberDirName: dirName,
          repoRootPath: item.repoRoot,
          worktreePath: memberPath,
          branchName,
          // Always initialize to false; mark true ONLY after git worktree add -b succeeds.
          branchCreatedByBundle: false,
          baseCommitSha: item.baseCommitSha,
          baseRef: item.baseRef,
        });
      }

      await this.#store.createManagedWorktreeBundle({
        id: bundleId,
        threadId: params.threadId,
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: params.memberId,
        bundleDir,
        members: memberSpecs,
      });

      fs.mkdirSync(bundleDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        try {
          fs.chmodSync(bundleDir, 0o700);
        } catch {
          // ignore
        }
      }
      const bundleStat = fs.lstatSync(bundleDir);
      if (bundleStat.isSymbolicLink() || !bundleStat.isDirectory()) {
        throw new PolicyError(
          "SYMLINK_ESCAPE",
          "Managed worktree bundle directory must be a non-symlink directory",
        );
      }

      const memberRoots: Array<{
        readonly memberId: string;
        readonly repositoryId: string | null;
        readonly checkoutId: string | null;
        readonly repoRootPath: string;
        readonly worktreePath: string;
        readonly branchName: string | null;
        readonly baseRef: string | null;
      }> = [];

      for (const spec of memberSpecs) {
        const created = await createGrantedWorktree({
          repoDir: spec.repoRootPath,
          worktreePath: spec.worktreePath,
          authorizedWorktreePath: spec.worktreePath,
          branchName: spec.branchName,
          // Pin creation to the exact baseCommitSha resolved under the checkout lease.
          baseRef: spec.baseCommitSha,
          appDataDir: this.#appDataDir,
          threadId: params.threadId,
          grantedFolders: params.grantedFolders,
        });
        await this.#store.updateManagedWorktreeMemberStatus({
          memberId: spec.id,
          status: "created",
          branchName: created.branchName,
          branchCreatedByBundle: Boolean(created.branchName),
        });
        memberRoots.push({
          memberId: spec.id,
          repositoryId: spec.repositoryId,
          checkoutId: spec.checkoutId,
          repoRootPath: created.repoRoot,
          worktreePath: created.worktreePath,
          branchName: created.branchName,
          baseRef: spec.baseRef ?? created.baseRef,
        });
      }

      const hydratedBundle =
        (await this.#store.getManagedWorktreeBundle(bundleId))!;
      return { bundle: hydratedBundle, memberRoots, branchName };
    } catch (err) {
      releaseOnce();
      if (bundleId) {
        await this.#rollbackWorktreeBundle(
          bundleId,
          params.grantedFolders,
          err instanceof Error ? err.message : String(err),
          params.skipLeasePaths,
        ).catch(() => {});
      }
      throw err;
    } finally {
      releaseOnce();
    }
  }

  async #inspectWorktreeBundle(
    bundle: ManagedWorktreeBundle,
    grantedFolders: readonly string[],
  ): Promise<WorktreeInspection> {
    const memberInspections: WorktreeBundleMemberInspection[] = [];
    const warnings: string[] = [];
    let totalDirty = 0;
    let totalUntracked = 0;
    let totalUnmerged = 0;
    const allUnmerged: Array<{ readonly sha: string; readonly subject: string }> = [];
    let allOwned = bundle.members.length > 0;
    let anyExists = fs.existsSync(bundle.bundleDir);
    let anyInspectionFailed = false;
    let allMembersSafe = true;

    for (const member of bundle.members) {
      if (member.status === "removed") {
        memberInspections.push({
          memberId: member.id,
          repositoryId: member.repositoryId,
          memberDirName: member.memberDirName,
          repoRoot: member.repoRootPath,
          worktreePath: member.worktreePath,
          branchName: member.branchName,
          owned: true,
          exists: false,
          dirtyCount: 0,
          untrackedCount: 0,
          unmergedCommitCount: 0,
          unmergedCommits: [],
          safeToRemove: true,
          warnings: [],
        });
        continue;
      }
      let insp: WorktreeInspection;
      try {
        insp = await inspectGrantedWorktree({
          repoDir: member.repoRootPath,
          worktreePath: member.worktreePath,
          authorizedWorktreePath: member.worktreePath,
          appDataDir: this.#appDataDir,
          threadId: bundle.threadId,
          grantedFolders,
        });
      } catch (err) {
        anyInspectionFailed = true;
        allMembersSafe = false;
        const msg = err instanceof Error ? err.message : String(err);
        warnings.push(`${member.memberDirName}: ${msg}`);
        memberInspections.push({
          memberId: member.id,
          repositoryId: member.repositoryId,
          memberDirName: member.memberDirName,
          repoRoot: member.repoRootPath,
          worktreePath: member.worktreePath,
          branchName: member.branchName,
          owned: false,
          exists: fs.existsSync(member.worktreePath),
          dirtyCount: 0,
          untrackedCount: 0,
          unmergedCommitCount: 0,
          unmergedCommits: [],
          safeToRemove: false,
          inspectionFailed: true,
          warnings: [msg],
        });
        continue;
      }
      // If a member is already both unregistered in Git and absent on disk
      // (e.g. partial prior removal or manual `git worktree remove`), treat it
      // as already removed so bundle cleanup can finish cleanly.
      if (!insp.owned && !insp.exists) {
        memberInspections.push({
          memberId: member.id,
          repositoryId: member.repositoryId,
          memberDirName: member.memberDirName,
          repoRoot: insp.repoRoot,
          worktreePath: insp.worktreePath,
          branchName: member.branchName,
          owned: true,
          exists: false,
          dirtyCount: 0,
          untrackedCount: 0,
          unmergedCommitCount: 0,
          unmergedCommits: [],
          safeToRemove: true,
          warnings: ["Worktree member is already removed on disk and unregistered in Git"],
        });
        continue;
      }
      if (!insp.owned) allOwned = false;
      if (insp.exists) anyExists = true;
      if (insp.inspectionFailed) anyInspectionFailed = true;
      if (!insp.safeToRemove) allMembersSafe = false;
      totalDirty += insp.dirtyCount;
      totalUntracked += insp.untrackedCount;
      totalUnmerged += insp.unmergedCommitCount;
      allUnmerged.push(...insp.unmergedCommits);
      for (const w of insp.warnings) {
        warnings.push(`${member.memberDirName}: ${w}`);
      }
      memberInspections.push({
        memberId: member.id,
        repositoryId: member.repositoryId,
        memberDirName: member.memberDirName,
        repoRoot: insp.repoRoot,
        worktreePath: insp.worktreePath,
        branchName: insp.branchName,
        owned: insp.owned,
        exists: insp.exists,
        dirtyCount: insp.dirtyCount,
        untrackedCount: insp.untrackedCount,
        unmergedCommitCount: insp.unmergedCommitCount,
        unmergedCommits: insp.unmergedCommits,
        safeToRemove: insp.safeToRemove,
        ...(insp.inspectionFailed ? { inspectionFailed: true } : {}),
        warnings: insp.warnings,
      });
    }

    const looseRes = inspectBundleLooseFilesDetailed(
      bundle.bundleDir,
      bundle.members.map((m) => m.memberDirName),
    );
    const looseBundleFiles = looseRes.ok ? looseRes.files : [];
    if (!looseRes.ok) {
      anyInspectionFailed = true;
      allMembersSafe = false;
      warnings.push(looseRes.reason);
    } else if (looseBundleFiles.length > 0) {
      totalUntracked += looseBundleFiles.length;
      warnings.push(
        `${looseBundleFiles.length} loose file(s) in bundle root: ${looseBundleFiles.slice(0, 5).join(", ")}`,
      );
    }

    const safeToRemove =
      allOwned &&
      !anyInspectionFailed &&
      allMembersSafe &&
      looseBundleFiles.length === 0;

    return {
      owned: allOwned,
      exists: anyExists,
      repoRoot: bundle.members[0]?.repoRootPath ?? null,
      worktreePath: bundle.bundleDir,
      branchName: bundle.members[0]?.branchName ?? null,
      dirtyCount: totalDirty,
      untrackedCount: totalUntracked,
      unmergedCommitCount: totalUnmerged,
      unmergedCommits: allUnmerged,
      safeToRemove,
      ...(anyInspectionFailed ? { inspectionFailed: true } : {}),
      warnings,
      bundleId: bundle.id,
      looseBundleFiles,
      members: memberInspections,
    };
  }

  async #removeWorktreeBundle(params: {
    readonly bundle: ManagedWorktreeBundle;
    readonly grantedFolders: readonly string[];
    readonly force: boolean;
  }): Promise<WorktreeInspection> {
    const repoPaths = Array.from(
      new Set(
        params.bundle.members.map((m) =>
          this.#resolveCanonicalComparablePath(m.repoRootPath),
        ),
      ),
    );
    const release = await this.#acquireCheckoutLeases(repoPaths);
    const errors: string[] = [];
    try {
      // Reload latest member states & run the authoritative safety inspection UNDER the leases.
      const latestBundle =
        (await this.#store.getManagedWorktreeBundle(params.bundle.id)) ??
        params.bundle;
      const inspection = await this.#inspectWorktreeBundle(
        latestBundle,
        params.grantedFolders,
      );
      if (!inspection.owned && !params.force) {
        throw new PolicyError(
          "WORKTREE_NOT_OWNED",
          inspection.warnings[0] ??
            "Managed worktree bundle contains unowned worktree members",
        );
      }
      if (inspection.inspectionFailed && !params.force) {
        throw new PolicyError(
          "WORKTREE_INSPECTION_FAILED",
          inspection.warnings[0] ??
            "Unable to verify bundle worktree safety before removal without force=true",
        );
      }
      if (!inspection.safeToRemove && !params.force) {
        throw new PolicyError(
          "WORKTREE_UNSAFE_REMOVE",
          `Refusing to remove worktree bundle with dirtyCount=${inspection.dirtyCount}, untrackedCount=${inspection.untrackedCount}, unmergedCommitCount=${inspection.unmergedCommitCount} without force=true`,
        );
      }

      await this.#store
        .updateManagedWorktreeBundleStatus({
          bundleId: latestBundle.id,
          status: "removing",
        })
        .catch(() => {});

      for (const member of latestBundle.members) {
        if (member.status === "removed") {
          continue;
        }
        try {
          const wtExists = fs.existsSync(member.worktreePath);
          if (!wtExists) {
            const regEntries = await listRepositoryWorktrees(
              member.repoRootPath,
              params.grantedFolders,
            );
            const resolvedMember = path.resolve(member.worktreePath);
            const isRegistered = regEntries.some(
              (e) => e.realPath === resolvedMember,
            );
            if (!isRegistered) {
              await this.#store.updateManagedWorktreeMemberStatus({
                memberId: member.id,
                status: "removed",
              });
              continue;
            }
          }
          await removeGrantedWorktree({
            repoDir: member.repoRootPath,
            worktreePath: member.worktreePath,
            authorizedWorktreePath: member.worktreePath,
            appDataDir: this.#appDataDir,
            threadId: latestBundle.threadId,
            grantedFolders: params.grantedFolders,
            force: params.force,
            skipPrune: true,
          });
          await this.#store.updateManagedWorktreeMemberStatus({
            memberId: member.id,
            status: "removed",
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${member.memberDirName}: ${msg}`);
          await this.#store
            .updateManagedWorktreeMemberStatus({
              memberId: member.id,
              status: "failed",
            })
            .catch(() => {});
        }
      }

      if (errors.length === 0 && fs.existsSync(latestBundle.bundleDir)) {
        try {
          const bundleStat = fs.lstatSync(latestBundle.bundleDir);
          if (bundleStat.isSymbolicLink() || !bundleStat.isDirectory()) {
            errors.push("bundleDir: managed bundle root is a symlink or non-directory");
          } else if (params.force) {
            this.#safeRemoveSubtree(latestBundle.bundleDir);
          } else {
            const remaining = fs.readdirSync(latestBundle.bundleDir);
            if (remaining.length === 0) {
              fs.rmdirSync(latestBundle.bundleDir);
            } else {
              errors.push(
                `bundleDir: directory is not empty (${remaining.slice(0, 5).join(", ")})`,
              );
            }
          }
        } catch (err) {
          errors.push(
            `bundleDir: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      if (errors.length > 0) {
        const errSummary = errors.join("; ");
        await this.#store
          .updateManagedWorktreeBundleStatus({
            bundleId: latestBundle.id,
            status: "failed",
            lastError: errSummary,
          })
          .catch(() => {});
        throw new PolicyError(
          "GIT_WORKTREE_REMOVE_FAILED",
          `Partial failure removing worktree bundle: ${errSummary}`,
        );
      }

      await this.#store.updateManagedWorktreeBundleStatus({
        bundleId: latestBundle.id,
        status: "removed",
      });
      return inspection;
    } finally {
      release();
    }
  }

  async #prepareThreadEnvironmentConfig(params: {
    readonly threadId: string;
    readonly workspaceConnectionId?: string | undefined;
    readonly memberId?: string | undefined;
    readonly capabilityProfile: CapabilityProfile;
    readonly environmentKind: EnvironmentKind;
    readonly providerId: string;
    readonly model?: string | null | undefined;
    readonly environmentConfig?: Record<string, unknown> | undefined;
    readonly grantedFolders: readonly string[];
    readonly zeroPrimary?: boolean | undefined;
    readonly writableRoots?: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }[];
    readonly referenceRoots?: readonly {
      readonly repository: WorkspaceRepository;
      readonly checkout: LocalRepositoryCheckout;
      readonly canonicalPath: string;
    }[];
    readonly promptText?: string | null | undefined;
    readonly title?: string | null | undefined;
    readonly skipLeasePaths?: ReadonlySet<string> | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<{
    readonly envConfig: Record<string, unknown>;
    readonly createdWorktreeInfo: {
      repoRoot: string;
      worktreePath: string;
      branchName: string | null;
      baseCommitSha: string | null;
      repositoryId?: string | undefined;
    } | null;
    readonly createdBundleId: string | null;
    readonly bundleMembers:
      | readonly {
          readonly memberId: string;
          readonly repositoryId: string | null;
          readonly checkoutId: string | null;
          readonly repoRootPath: string;
          readonly worktreePath: string;
          readonly branchName: string | null;
          readonly baseRef: string | null;
        }[]
      | undefined;
  }> {
    const envConfig: Record<string, unknown> = {
      ...this.#stripHostOwnedEnvConfigKeys(params.environmentConfig),
      providerId: params.providerId,
      ...(params.model !== undefined ? { model: params.model } : {}),
    };

    let createdWorktreeInfo: {
      repoRoot: string;
      worktreePath: string;
      branchName: string | null;
      baseCommitSha: string | null;
      repositoryId?: string | undefined;
    } | null = null;
    let createdBundleId: string | null = null;
    let bundleMembers:
      | readonly {
          readonly memberId: string;
          readonly repositoryId: string | null;
          readonly checkoutId: string | null;
          readonly repoRootPath: string;
          readonly worktreePath: string;
          readonly branchName: string | null;
          readonly baseRef: string | null;
        }[]
      | undefined;

    if (params.environmentKind === "granted-folder") {
      if (params.zeroPrimary || envConfig["zeroPrimary"] === true) {
        const refRoots = params.referenceRoots ?? [];
        if (refRoots.length === 0) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            "0-primary thread requires at least one reference repository",
          );
        }
        for (const ref of refRoots) {
          this.#assertGrantedWithPins(ref.canonicalPath, params.grantedFolders);
        }
        envConfig["zeroPrimary"] = true;
        envConfig["cwd"] = "";
        envConfig["isGitRepo"] = false;
        delete envConfig["repoRoot"];
      } else {
        const resolvedCwd = this.#resolveSessionCwd(
          params.threadId,
          "granted-folder",
          envConfig,
          params.grantedFolders,
        );
        const probe = await inspectGitRepository(
          resolvedCwd,
          params.grantedFolders,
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
      }
    } else if (params.environmentKind === "git-worktree") {
      const expansion = await this.#expandWorktreeBundleTargets({
        workspaceConnectionId: params.workspaceConnectionId ?? "local",
        memberId: params.memberId ?? "",
        writableRoots: params.writableRoots ?? [],
      });
      if (expansion.isBundle) {
        const rawBaseRefs = envConfig["baseRefsByRepositoryId"];
        const baseRefsByRepositoryId =
          rawBaseRefs &&
          typeof rawBaseRefs === "object" &&
          !Array.isArray(rawBaseRefs)
            ? (rawBaseRefs as Record<string, string>)
            : undefined;
        const provisioned = await this.#provisionWorktreeBundle({
          threadId: params.threadId,
          workspaceConnectionId: params.workspaceConnectionId ?? "local",
          memberId: params.memberId ?? "",
          targets: expansion.targets,
          referenceRoots: params.referenceRoots ?? [],
          grantedFolders: params.grantedFolders,
          requestedBranchName:
            typeof envConfig["branchName"] === "string" &&
            envConfig["branchName"].trim()
              ? envConfig["branchName"].trim()
              : undefined,
          defaultBaseRef:
            typeof envConfig["baseRef"] === "string" &&
            envConfig["baseRef"].trim()
              ? envConfig["baseRef"].trim()
              : undefined,
          baseRefsByRepositoryId,
          promptText: params.promptText,
          title: params.title,
          ...(params.skipLeasePaths
            ? { skipLeasePaths: params.skipLeasePaths }
            : {}),
          ...(params.signal ? { signal: params.signal } : {}),
        });
        createdBundleId = provisioned.bundle.id;
        bundleMembers = provisioned.memberRoots;
        envConfig["worktreeBundleId"] = provisioned.bundle.id;
        envConfig["worktreeBundleDir"] = provisioned.bundle.bundleDir;
        envConfig["cwd"] = provisioned.bundle.bundleDir;
        envConfig["repoDir"] = provisioned.memberRoots[0]!.repoRootPath;
        envConfig["branchName"] = provisioned.branchName;
        envConfig["managedWorktree"] = true;
        envConfig["isGitRepo"] = true;
        delete envConfig["worktreeRemovedAt"];
      } else {
        const rawRepo =
          typeof envConfig["repoDir"] === "string" && envConfig["repoDir"].trim()
            ? envConfig["repoDir"].trim()
            : typeof envConfig["cwd"] === "string"
              ? envConfig["cwd"].trim()
              : "";
        const repoInfo = await inspectGitRepository(rawRepo, params.grantedFolders);
        if (!repoInfo.isGitRepo || !repoInfo.repoRoot) {
          throw new SidecarRpcError(
            "NOT_A_GIT_REPO",
            "Selected folder is not inside a Git repository",
          );
        }
        const repositoryId =
          typeof envConfig["repositoryId"] === "string" &&
          envConfig["repositoryId"].trim()
            ? envConfig["repositoryId"].trim()
            : undefined;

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
            ...(repositoryId ? { repositoryId } : {}),
            grantedFolders: params.grantedFolders,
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
              : await resolveAvailableBranchNameAcrossRepos({
                  repoRoots: [repoInfo.repoRoot],
                  preferredBranch: deriveReadableWorktreeBranchName({
                    threadId: params.threadId,
                    promptText: params.promptText,
                    title: params.title,
                  }),
                  allowedRoots: params.grantedFolders,
                });
          const baseRef =
            typeof envConfig["baseRef"] === "string" &&
            envConfig["baseRef"].trim()
              ? envConfig["baseRef"].trim()
              : undefined;
          const customWorktreePath =
            typeof envConfig["worktreePath"] === "string" &&
            envConfig["worktreePath"].trim()
              ? envConfig["worktreePath"].trim()
              : undefined;

          if (
            customWorktreePath &&
            params.referenceRoots &&
            params.referenceRoots.length > 0
          ) {
            this.#assertPairwiseNoRootOverlap({
              primaryPaths: [repoInfo.repoRoot, customWorktreePath],
              referencePaths: params.referenceRoots.map((r) => r.canonicalPath),
            });
          }

          const baseCommitSha = await resolveGitCommitSha(
            repoInfo.repoRoot,
            baseRef ?? "HEAD",
            params.grantedFolders,
          ).catch(() => null);
          const created = await createGrantedWorktree({
            repoDir: repoInfo.repoRoot,
            ...(customWorktreePath ? { worktreePath: customWorktreePath } : {}),
            branchName,
            ...(baseCommitSha
              ? { baseRef: baseCommitSha }
              : baseRef
                ? { baseRef }
                : {}),
            appDataDir: this.#appDataDir,
            threadId: params.threadId,
            ...(repositoryId ? { repositoryId } : {}),
            grantedFolders: params.grantedFolders,
          });
          createdWorktreeInfo = {
            repoRoot: created.repoRoot,
            worktreePath: created.worktreePath,
            branchName: created.branchName,
            baseCommitSha,
            ...(repositoryId ? { repositoryId } : {}),
          };
          envConfig["repoDir"] = created.repoRoot;
          envConfig["cwd"] = created.worktreePath;
          envConfig["branchName"] = created.branchName;
          envConfig["baseRef"] = baseRef ?? created.baseRef;
          envConfig["managedWorktree"] = !customWorktreePath;
          envConfig["isGitRepo"] = true;
          delete envConfig["worktreeRemovedAt"];
          delete envConfig["worktreeBundleId"];
          delete envConfig["worktreeBundleDir"];
        }
      }
    }

    return { envConfig, createdWorktreeInfo, createdBundleId, bundleMembers };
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
    readonly environmentSelection?: DraftEnvironmentSelection | null;
    readonly confirmEscalation?: boolean;
    readonly originKind?: string;
    readonly originRef?: string | null;
  }): Promise<{ thread: ThreadSummary; snapshot: ThreadSnapshot }> {
    await this.#ensureGrantPinsHydrated();
    const id = assertSafePathSegment(
      params.id ?? `th-${randomUUID()}`,
      "threadId",
    );
    const providerId = params.providerId ?? this.#defaultProviderId;
    const connection = await this.#getConnectionForWorkspace(
      params.workspaceConnectionId,
    );
    const memberId = connection?.memberId ?? "";
    const grantedFolders = this.#getGrantedFoldersForPrincipal(
      params.workspaceConnectionId,
      memberId,
    );
    const selectedEnv = await this.#resolveCanonicalEnvironment({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId,
      environmentKind: params.environmentKind,
      capabilityProfile: params.capabilityProfile,
      localApprovalMode: params.localApprovalMode,
      executionPolicy: params.executionPolicy,
      environmentConfig: params.environmentConfig,
      environmentSelection: params.environmentSelection,
    });
    const resolvedEnv = await this.#validateAndResolveThreadEnvironment({
      mode: "create",
      providerId,
      environmentKind: selectedEnv.environmentKind,
      capabilityProfile: selectedEnv.capabilityProfile,
      localApprovalMode: selectedEnv.localApprovalMode,
      executionPolicy: params.executionPolicy,
      hasReferenceRepos: selectedEnv.referenceRoots.length > 0,
      scatteredMultiRootCount: selectedEnv.writableRoots.length,
      namedEnvironment: selectedEnv.resolvedEnvironment,
      confirmEscalation: params.confirmEscalation,
    });

    let envConfig: Record<string, unknown>;
    let createdWorktreeInfo: {
      repoRoot: string;
      worktreePath: string;
      branchName: string | null;
      baseCommitSha: string | null;
      repositoryId?: string | undefined;
    } | null = null;
    let createdBundleId: string | null = null;
    let bundleMembers:
      | readonly {
          readonly memberId: string;
          readonly repositoryId: string | null;
          readonly checkoutId: string | null;
          readonly repoRootPath: string;
          readonly worktreePath: string;
          readonly branchName: string | null;
          readonly baseRef: string | null;
        }[]
      | undefined;
    const cleanupCreateWorktree = async (): Promise<void> => {
      if (createdBundleId) {
        const bid = createdBundleId;
        createdBundleId = null;
        await this.#rollbackWorktreeBundle(bid, grantedFolders).catch(() => {});
      }
      if (createdWorktreeInfo) {
        const wt = createdWorktreeInfo;
        createdWorktreeInfo = null;
        await this.#rollbackSingleCreatedWorktree({
          threadId: id,
          repoRoot: wt.repoRoot,
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
          baseCommitSha: wt.baseCommitSha,
          repositoryId: wt.repositoryId,
          grantedFolders,
        });
      }
    };

    try {
      const prepared = await this.#prepareThreadEnvironmentConfig({
        threadId: id,
        workspaceConnectionId: params.workspaceConnectionId,
        memberId,
        capabilityProfile: resolvedEnv.capabilityProfile,
        environmentKind: resolvedEnv.environmentKind,
        providerId,
        model: params.model,
        environmentConfig: selectedEnv.environmentConfig,
        grantedFolders,
        zeroPrimary: selectedEnv.zeroPrimary,
        writableRoots: selectedEnv.writableRoots,
        referenceRoots: selectedEnv.referenceRoots,
        title: params.title,
      });
      envConfig = prepared.envConfig;
      createdWorktreeInfo = prepared.createdWorktreeInfo;
      createdBundleId = prepared.createdBundleId;
      bundleMembers = prepared.bundleMembers;

      if (
        resolvedEnv.environmentKind === "git-worktree" &&
        typeof envConfig["cwd"] === "string" &&
        selectedEnv.referenceRoots.length > 0
      ) {
        this.#assertPairwiseNoRootOverlap({
          primaryPaths: [
            String(envConfig["cwd"]),
            ...(typeof envConfig["repoDir"] === "string"
              ? [String(envConfig["repoDir"])]
              : []),
            ...(bundleMembers ?? []).flatMap((m) => [
              m.worktreePath,
              m.repoRootPath,
            ]),
          ],
          referencePaths: selectedEnv.referenceRoots.map((r) => r.canonicalPath),
        });
      }
    } catch (err) {
      await cleanupCreateWorktree();
      throw err;
    }

    let environmentRoots: ThreadEnvironmentRootInput[];
    try {
      environmentRoots = this.#buildEnvironmentRootsInput({
        environmentKind: resolvedEnv.environmentKind,
        capabilityProfile: resolvedEnv.capabilityProfile,
        envConfig,
        primaryRepositoryId: selectedEnv.primaryRepositoryId,
        primaryCheckoutId: selectedEnv.primaryCheckoutId,
        writableRoots: selectedEnv.writableRoots,
        nestedRoots: selectedEnv.nestedRoots,
        referenceRoots: selectedEnv.referenceRoots,
        ...(bundleMembers ? { bundleMembers } : {}),
        zeroPrimary: selectedEnv.zeroPrimary,
      });
    } catch (err) {
      await cleanupCreateWorktree();
      throw err;
    }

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
          primaryRepositoryId: selectedEnv.primaryRepositoryId,
          ...(createdBundleId ? { worktreeBundleId: createdBundleId } : {}),
          ...(selectedEnv.resolvedSelection !== null
            ? { environmentSelection: selectedEnv.resolvedSelection }
            : {}),
          environmentRoots,
          connection,
        });
        // Bundle activation is atomic inside createThread's SQLite transaction;
        // clear creation handles immediately so post-commit errors never roll back committed worktrees.
        createdBundleId = null;
        createdWorktreeInfo = null;
        this.#emitThreadEvent(created.event);
        const snapshot = await this.#store.getThreadSnapshot(id);
        this.#notifyWorkspaceThreadSummary(snapshot.thread);
        return { thread: snapshot.thread, snapshot };
      } catch (err) {
        await cleanupCreateWorktree();
        throw err;
      }
    });
  }

  async createAndSend(params: CreateAndSendInput): Promise<CreateAndSendResult> {
    if (this.#closed) {
      throw new Error("ThreadHost is closed");
    }
    await this.#ensureGrantPinsHydrated();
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

    const validatedLinkedRecords =
      params.linkedRecords !== undefined
        ? this.#validateDraftLinkedRecords(params.linkedRecords)?.map((rec) => ({
            workspaceId: conn.installationId || params.workspaceConnectionId,
            module: rec.module,
            entity: rec.entity,
            recordId: rec.recordId,
            label: rec.label,
            linkRole: rec.linkRole,
          }))
        : undefined;

    const dedupeKey = `${params.workspaceConnectionId}:${conn.memberId}:${clientRequestId}`;
    const prev = this.#createAndSendChains.get(dedupeKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() =>
        this.#createThreadRecordAndLaunchFirstTurn({
          input: params,
          conn,
          clientRequestId,
          parentThreadId: null,
          ...(validatedLinkedRecords && validatedLinkedRecords.length > 0
            ? { linkedRecords: validatedLinkedRecords }
            : {}),
          clearComposeDraft: true,
          updateComposerDefaults: true,
        }),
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

  async spawnChildThread(params: {
    readonly parentThreadId: string;
    readonly spec: SpawnChildThreadSpec;
    readonly confirmEscalation: boolean;
  }): Promise<CreateAndSendResult> {
    if (this.#closed) {
      throw new Error("ThreadHost is closed");
    }
    if (params.confirmEscalation !== true) {
      throw new SidecarRpcError(
        "ESCALATION_CONFIRMATION_REQUIRED",
        "Explicit user confirmation is required to spawn a child subthread",
      );
    }
    const parentThreadId =
      typeof params.parentThreadId === "string"
        ? params.parentThreadId.trim()
        : "";
    if (!parentThreadId) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "parentThreadId is required to spawn a child subthread",
      );
    }
    const parent = await this.#store.getThread(parentThreadId);
    if (!parent) {
      throw new SidecarRpcError(
        "NOT_FOUND",
        `Parent thread not found: ${parentThreadId}`,
      );
    }
    await this.#assertThreadPrincipalAccess(
      parent.id,
      parent.workspaceConnectionId,
    );
    if (parent.parentThreadId !== null && parent.parentThreadId !== undefined) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "Cannot spawn a child subthread under another child subthread (maximum 1 level of nesting)",
      );
    }

    const spec = params.spec;
    if (!spec || typeof spec.prompt !== "string" || !spec.prompt.trim()) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "Child subthread prompt cannot be empty",
      );
    }
    if ((spec.localApprovalMode as string | undefined) === "full-access") {
      throw new SidecarRpcError(
        "POLICY_DENIED",
        "Child subthreads cannot use full-access approval mode",
      );
    }

    const conn = await this.#requireActiveDraftConnection(
      parent.workspaceConnectionId,
    );
    if (this.#connectionRegistry && conn.status !== "connected") {
      throw new SidecarRpcError(
        "UNAUTHENTICATED",
        `Workspace connection '${parent.workspaceConnectionId}' is ${conn.status}`,
      );
    }
    const parentBinding = await this.#store.getThreadWorkspaceBinding(
      parent.id,
      parent.workspaceConnectionId,
    );
    if (parentBinding && parentBinding.memberId !== conn.memberId) {
      throw new SidecarRpcError(
        "PRINCIPAL_MISMATCH",
        "Parent thread belongs to a different workspace member",
      );
    }

    return this.#spawnChildThread({ parent, conn, spec });
  }

  async #normalizeSpawnChildSpec(params: {
    readonly parent: ThreadSummary;
    readonly conn: WorkspaceConnection;
    readonly spec: SpawnChildThreadSpec;
  }): Promise<{
    readonly normalizedSpec: SpawnChildThreadSpec;
    readonly environmentSelection: DraftEnvironmentSelection;
    readonly effectiveApprovalMode?: LocalApprovalMode;
  }> {
    const { parent, conn, spec } = params;
    const rawEnvId =
      typeof spec.environmentId === "string" && spec.environmentId.trim()
        ? spec.environmentId.trim()
        : null;
    const rawRepoId =
      typeof spec.repositoryId === "string" && spec.repositoryId.trim()
        ? spec.repositoryId.trim()
        : null;
    const rawWritableIds = Array.isArray(spec.writableRepositoryIds)
      ? spec.writableRepositoryIds
          .map((id) => (typeof id === "string" ? id.trim() : ""))
          .filter((id) => id.length > 0)
      : [];
    const rawRefIds = Array.isArray(spec.referenceRepositoryIds)
      ? spec.referenceRepositoryIds
          .map((id) => (typeof id === "string" ? id.trim() : ""))
          .filter((id) => id.length > 0)
      : [];

    if (rawEnvId) {
      if (
        rawRepoId !== null ||
        rawWritableIds.length > 0 ||
        rawRefIds.length > 0
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "Subthread spec cannot combine environmentId with explicit repositoryId, writableRepositoryIds, or referenceRepositoryIds",
        );
      }
      const env = await this.#resolveWorkspaceEnvironmentForPrincipal({
        workspaceConnectionId: parent.workspaceConnectionId,
        memberId: conn.memberId,
        environmentId: rawEnvId,
      });
      if (!env) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Workspace environment '${rawEnvId}' was not found or is archived`,
        );
      }
      if (env.runtimeKind === "scratch") {
        const environmentSelection: DraftEnvironmentSelection = {
          mode: "workspace",
          environmentId: env.id,
          primaryRepositoryId: null,
          writableRepositoryIds: [],
          referenceRepositoryIds: [],
          worktree: false,
        };
        return {
          normalizedSpec: { ...spec, environmentId: env.id },
          environmentSelection,
        };
      }
      const writableIds = getEnvironmentWritableRepositoryIds(env);
      const useWorktree =
        spec.useWorktree !== undefined
          ? Boolean(spec.useWorktree)
          : env.runtimeKind === "git-worktree";
      const requestedMode =
        spec.localApprovalMode ?? env.defaultLocalApprovalMode;
      const clampedMode: "standard" | "accept-edits" =
        requestedMode === "accept-edits" &&
        env.maxLocalApprovalMode !== "standard" &&
        writableIds.length > 0
          ? "accept-edits"
          : "standard";
      const environmentSelection: DraftEnvironmentSelection = {
        mode: "repos",
        environmentId: env.id,
        primaryRepositoryId: writableIds[0] ?? null,
        writableRepositoryIds: writableIds,
        referenceRepositoryIds: [...env.referenceRepositoryIds],
        worktree: useWorktree,
        ...(spec.branchName !== undefined
          ? { branchName: spec.branchName }
          : {}),
        ...(spec.baseRef !== undefined ? { baseRef: spec.baseRef } : {}),
        ...(spec.baseRefsByRepositoryId !== undefined
          ? { baseRefsByRepositoryId: spec.baseRefsByRepositoryId }
          : {}),
      };
      return {
        normalizedSpec: {
          ...spec,
          environmentId: env.id,
          writableRepositoryIds: writableIds,
          referenceRepositoryIds: [...env.referenceRepositoryIds],
          useWorktree,
          localApprovalMode: clampedMode,
        },
        environmentSelection,
        effectiveApprovalMode: clampedMode,
      };
    }

    const writableIds: string[] = [];
    if (rawWritableIds.length > 0) {
      const seen = new Set<string>();
      for (const wid of rawWritableIds) {
        if (seen.has(wid)) {
          throw new SidecarRpcError(
            "INVALID_ENVIRONMENT",
            `Duplicate writable repository '${wid}' in subthread spec`,
          );
        }
        seen.add(wid);
        writableIds.push(wid);
      }
      if (rawRepoId && !seen.has(rawRepoId)) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "Subthread spec repositoryId conflicts with writableRepositoryIds",
        );
      }
      if (rawRepoId && writableIds[0] !== rawRepoId) {
        const idx = writableIds.indexOf(rawRepoId);
        writableIds.splice(idx, 1);
        writableIds.unshift(rawRepoId);
      }
    } else if (rawRepoId) {
      writableIds.push(rawRepoId);
    }

    const writableSet = new Set(writableIds);
    for (const refId of rawRefIds) {
      if (writableSet.has(refId)) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "Subthread spec cannot attach a writable repository as a reference repository",
        );
      }
    }

    const hasRepo = writableIds.length > 0 || rawRefIds.length > 0;
    const environmentSelection: DraftEnvironmentSelection = hasRepo
      ? {
          mode: "repos",
          primaryRepositoryId: writableIds[0] ?? null,
          writableRepositoryIds: writableIds,
          worktree: Boolean(spec.useWorktree),
          ...(spec.branchName !== undefined
            ? { branchName: spec.branchName }
            : {}),
          ...(spec.baseRef !== undefined ? { baseRef: spec.baseRef } : {}),
          ...(spec.baseRefsByRepositoryId !== undefined
            ? { baseRefsByRepositoryId: spec.baseRefsByRepositoryId }
            : {}),
          referenceRepositoryIds: rawRefIds,
        }
      : {
          mode: "workspace",
          primaryRepositoryId: null,
          writableRepositoryIds: [],
          worktree: false,
          referenceRepositoryIds: [],
        };

    return {
      normalizedSpec: {
        ...spec,
        ...(writableIds.length > 0
          ? {
              repositoryId: writableIds[0]!,
              writableRepositoryIds: writableIds,
            }
          : {}),
        ...(rawRefIds.length > 0 ? { referenceRepositoryIds: rawRefIds } : {}),
      },
      environmentSelection,
      ...(spec.localApprovalMode !== undefined
        ? { effectiveApprovalMode: spec.localApprovalMode }
        : {}),
    };
  }

  async #spawnChildThread(params: {
    readonly parent: ThreadSummary;
    readonly conn: WorkspaceConnection;
    readonly spec: SpawnChildThreadSpec;
    readonly deferTurnLaunch?: boolean;
    readonly preNormalized?: {
      readonly environmentSelection: DraftEnvironmentSelection;
      readonly effectiveApprovalMode?: LocalApprovalMode | undefined;
    };
  }): Promise<CreateAndSendResult> {
    const { parent, conn, spec, deferTurnLaunch } = params;
    const clientRequestId = assertSafePathSegment(
      spec.clientRequestId,
      "clientRequestId",
    );

    const { environmentSelection, effectiveApprovalMode } = params.preNormalized
      ? params.preNormalized
      : await this.#normalizeSpawnChildSpec({ parent, conn, spec });

    const childInput: CreateAndSendInput = {
      clientRequestId,
      workspaceConnectionId: parent.workspaceConnectionId,
      title: spec.title,
      text: spec.prompt,
      providerId: spec.providerId ?? parent.providerId ?? this.#defaultProviderId,
      ...(spec.model !== undefined ? { model: spec.model } : {}),
      ...(spec.effort !== undefined ? { effort: spec.effort } : {}),
      ...(effectiveApprovalMode !== undefined
        ? { localApprovalMode: effectiveApprovalMode }
        : {}),
      environmentSelection,
      confirmEscalation: true,
      originKind: "subthread",
      originRef: parent.id,
    };

    const linkedRecords = spec.linkedRecords?.map((rec) => ({
      workspaceId: conn.installationId || parent.workspaceConnectionId,
      module: rec.module,
      entity: rec.entity,
      recordId: rec.recordId,
      label: rec.label,
      linkRole: rec.linkRole,
    }));

    const dedupeKey = `${parent.workspaceConnectionId}:${conn.memberId}:${clientRequestId}`;
    const prev = this.#createAndSendChains.get(dedupeKey) ?? Promise.resolve();
    const next = prev
      .catch(() => {})
      .then(() =>
        this.#createThreadRecordAndLaunchFirstTurn({
          input: childInput,
          conn,
          clientRequestId,
          parentThreadId: parent.id,
          ...(linkedRecords ? { linkedRecords } : {}),
          clearComposeDraft: false,
          updateComposerDefaults: false,
          ...(deferTurnLaunch ? { deferTurnLaunch: true } : {}),
        }),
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

  #enqueueAgentSpawn<T>(parentId: string, task: () => Promise<T>): Promise<T> {
    const prev = this.#agentSpawnChains.get(parentId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(task);
    const tracked = next
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        if (this.#agentSpawnChains.get(parentId) === tracked) {
          this.#agentSpawnChains.delete(parentId);
        }
      });
    this.#agentSpawnChains.set(parentId, tracked);
    return next;
  }

  #acquireAgentLaunchPermit(signal?: AbortSignal): Promise<() => void> {
    if (this.#closed) {
      return Promise.reject(new Error("ThreadHost is closed"));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Agent launch permit aborted"));
    }
    const maxPermits = Math.max(1, this.#sessionPool?.maxConcurrentTurns ?? 2);
    const grantPermit = (): (() => void) => {
      this.#agentLaunchInFlight += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        this.#agentLaunchInFlight = Math.max(0, this.#agentLaunchInFlight - 1);
        while (
          this.#agentLaunchInFlight < maxPermits &&
          this.#agentLaunchWaiters.length > 0
        ) {
          const waiter = this.#agentLaunchWaiters.shift()!;
          if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener("abort", waiter.onAbort);
          }
          if (this.#closed || waiter.signal?.aborted) {
            waiter.reject(new Error("Agent launch permit aborted"));
            continue;
          }
          waiter.resolve(grantPermit());
        }
      };
    };

    if (this.#agentLaunchInFlight < maxPermits) {
      return Promise.resolve(grantPermit());
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: {
        readonly resolve: (release: () => void) => void;
        readonly reject: (err: Error) => void;
        readonly signal?: AbortSignal | undefined;
        onAbort?: (() => void) | undefined;
      } = {
        resolve,
        reject,
        signal,
        onAbort: () => {
          const idx = this.#agentLaunchWaiters.indexOf(waiter);
          if (idx !== -1) {
            this.#agentLaunchWaiters.splice(idx, 1);
          }
          reject(new Error("Agent launch permit aborted"));
        },
      };
      if (signal && waiter.onAbort) {
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      this.#agentLaunchWaiters.push(waiter);
    });
  }

  async #hasActiveReadOnlyChildReaders(parentThreadId: string): Promise<boolean> {
    if ((this.#inFlightReadOnlyChildSpawns.get(parentThreadId) ?? 0) > 0) {
      return true;
    }
    const children = await this.#store
      .listChildThreads({ parentThreadId, includeArchived: true })
      .catch(() => [] as ThreadSummary[]);
    for (const child of children) {
      if (
        child.environmentConfig["readOnlyParentWorktree"] !== true ||
        child.environmentConfig["parentWorktreeThreadId"] !== parentThreadId
      ) {
        continue;
      }
      for (const active of this.#activeTurns.values()) {
        if (active.threadId === child.id) {
          return true;
        }
      }
      const snap = await this.#store
        .getTurnLifecycleState(child.id, { includeQueued: true })
        .catch(() => null);
      if (
        snap &&
        (snap.turns.some(
          (t) =>
            t.status === "accepted" ||
            t.status === "running" ||
            t.status === "waiting_interaction",
        ) ||
          snap.queuedInputs.some((q) => q.status === "queued"))
      ) {
        return true;
      }
    }
    return false;
  }

  async #closeIdleReadOnlyChildSessions(parentThreadId: string): Promise<void> {
    const children = await this.#store
      .listChildThreads({ parentThreadId, includeArchived: true })
      .catch(() => [] as ThreadSummary[]);
    for (const child of children) {
      if (
        child.environmentConfig["readOnlyParentWorktree"] !== true ||
        child.environmentConfig["parentWorktreeThreadId"] !== parentThreadId
      ) {
        continue;
      }
      const activeSess = this.#sessionsByThread.get(child.id);
      if (activeSess) {
        this.#sessionsByThread.delete(child.id);
        await this.#closeActiveSession(activeSess, "manual", true).catch(
          () => {},
        );
      }
    }
  }

  #collectParentAttachedRepoIds(parent: ThreadSummary): Set<string> {
    const ids = new Set<string>();
    for (const root of parent.environmentRoots ?? []) {
      if (root.repositoryId) {
        ids.add(root.repositoryId);
      }
    }
    const sel = parent.activeEnvironmentSelection;
    if (sel) {
      if (sel.primaryRepositoryId) ids.add(sel.primaryRepositoryId);
      for (const id of sel.writableRepositoryIds ?? []) ids.add(id);
      for (const id of sel.referenceRepositoryIds ?? []) ids.add(id);
    }
    if (typeof parent.environmentConfig["repositoryId"] === "string") {
      const id = parent.environmentConfig["repositoryId"].trim();
      if (id) ids.add(id);
    }
    return ids;
  }

  #collectParentWritableRepoIds(parent: ThreadSummary): Set<string> {
    const ids = new Set<string>();
    const profile = parent.executionPolicy.capabilityProfile;
    if (profile === "business" || profile === "folder-read") {
      return ids;
    }
    for (const root of parent.environmentRoots ?? []) {
      if (
        (root.role === "primary" || root.role === "writable") &&
        root.repositoryId !== null &&
        root.access === "rw"
      ) {
        ids.add(root.repositoryId);
      }
    }
    if (ids.size === 0) {
      const sel = parent.activeEnvironmentSelection;
      if (sel?.primaryRepositoryId) ids.add(sel.primaryRepositoryId);
      for (const id of sel?.writableRepositoryIds ?? []) ids.add(id);
      if (
        typeof parent.environmentConfig["repositoryId"] === "string" &&
        parent.environmentConfig["repositoryId"].trim()
      ) {
        ids.add(parent.environmentConfig["repositoryId"].trim());
      }
    }
    return ids;
  }

  #collectParentSourceDirs(parent: ThreadSummary): readonly string[] {
    if (parent.environmentKind === "workspace-only") {
      return [];
    }
    const dirs = new Set<string>();
    if (
      typeof parent.environmentConfig["repoDir"] === "string" &&
      parent.environmentConfig["repoDir"].trim()
    ) {
      dirs.add(
        this.#resolveCanonicalComparablePath(
          parent.environmentConfig["repoDir"].trim(),
        ),
      );
    }
    for (const root of parent.environmentRoots ?? []) {
      const p = root.repoRootPath?.trim() || root.resolvedRootPath?.trim();
      if (p) {
        dirs.add(this.#resolveCanonicalComparablePath(p));
      }
    }
    if (
      parent.environmentKind === "granted-folder" &&
      typeof parent.environmentConfig["cwd"] === "string" &&
      parent.environmentConfig["cwd"].trim()
    ) {
      dirs.add(
        this.#resolveCanonicalComparablePath(
          parent.environmentConfig["cwd"].trim(),
        ),
      );
    }
    return Array.from(dirs);
  }

  #assertChildWithinParentScope(params: {
    readonly child: ThreadSummary;
    readonly parentProfile: CapabilityProfile;
    readonly parentApprovalCeiling?: "standard" | "accept-edits" | undefined;
    readonly parentEnvironmentKind: EnvironmentKind;
    readonly parentAttachedRepoIds: ReadonlySet<string>;
    readonly parentWritableRepoIds: ReadonlySet<string>;
    readonly parentFolderCwd: string | null;
    readonly parentSourceDirs?: readonly string[] | undefined;
    readonly operation: "read" | "message";
  }): void {
    const {
      child,
      parentProfile,
      parentApprovalCeiling,
      parentEnvironmentKind,
      parentAttachedRepoIds,
      parentWritableRepoIds,
      parentFolderCwd,
      parentSourceDirs,
      operation,
    } = params;
    const childProfile = child.executionPolicy.capabilityProfile;
    const childApproval: LocalApprovalMode =
      child.executionPolicy.localApprovalMode ?? "standard";
    const verb = operation === "read" ? "read" : "message";

    if (
      CAPABILITY_PROFILE_RANK[childProfile] >
      CAPABILITY_PROFILE_RANK[parentProfile]
    ) {
      throw new SubthreadToolError(
        "POLICY_DENIED",
        `Cannot ${verb} child subthread '${child.id}' because its capabilityProfile '${childProfile}' exceeds parent profile '${parentProfile}'`,
      );
    }
    if (
      parentApprovalCeiling &&
      (childApproval === "full-access" ||
        LOCAL_APPROVAL_MODE_RANK[childApproval] >
          LOCAL_APPROVAL_MODE_RANK[parentApprovalCeiling])
    ) {
      throw new SubthreadToolError(
        "POLICY_DENIED",
        `Cannot ${verb} child subthread '${child.id}' because its localApprovalMode '${childApproval}' exceeds parent ceiling '${parentApprovalCeiling}'`,
      );
    }
    if (
      operation === "message" &&
      parentEnvironmentKind === "git-worktree" &&
      child.environmentKind === "granted-folder" &&
      childProfile !== "folder-read" &&
      childProfile !== "business"
    ) {
      throw new SubthreadToolError(
        "POLICY_DENIED",
        `Cannot message non-worktree writable child subthread '${child.id}' from a git-worktree parent thread`,
      );
    }
    if (child.environmentKind === "workspace-only") {
      return;
    }

    const childAttachedIds = this.#collectParentAttachedRepoIds(child);
    const childWritableIds = this.#collectParentWritableRepoIds(child);
    for (const repoId of childAttachedIds) {
      if (!parentAttachedRepoIds.has(repoId)) {
        throw new SubthreadToolError(
          "POLICY_DENIED",
          `Cannot ${verb} child subthread '${child.id}' because repository '${repoId}' is outside the parent thread's attached repository scope`,
        );
      }
    }
    for (const repoId of childWritableIds) {
      if (!parentWritableRepoIds.has(repoId)) {
        throw new SubthreadToolError(
          "POLICY_DENIED",
          `Cannot ${verb} child subthread '${child.id}' because writable repository '${repoId}' is outside the parent thread's writable scope`,
        );
      }
    }

    if (child.environmentConfig["readOnlyParentWorktree"] === true) {
      const childCwd =
        typeof child.environmentConfig["cwd"] === "string" &&
        child.environmentConfig["cwd"].trim()
          ? child.environmentConfig["cwd"].trim()
          : null;
      if (parentEnvironmentKind !== "git-worktree" || !parentFolderCwd) {
        throw new SubthreadToolError(
          "POLICY_DENIED",
          `Cannot ${verb} child subthread '${child.id}' because its worktree scope is no longer active on the parent thread`,
        );
      }
      const canonicalParent =
        this.#resolveCanonicalComparablePath(parentFolderCwd);
      if (
        !childCwd ||
        !isPathContainedWithin(
          this.#resolveCanonicalComparablePath(childCwd),
          canonicalParent,
        )
      ) {
        throw new SubthreadToolError(
          "POLICY_DENIED",
          `Cannot ${verb} child subthread '${child.id}' because its worktree directory is outside the parent thread's active worktree`,
        );
      }
      // Always validate the child's original source repository path(s) against the
      // parent's active source directories so reusing a managed worktree path for an
      // unrelated repository (or switching the parent to an unrelated folder) cannot leak.
      const childSourceDirs = new Set<string>();
      if (
        typeof child.environmentConfig["repoDir"] === "string" &&
        child.environmentConfig["repoDir"].trim()
      ) {
        childSourceDirs.add(child.environmentConfig["repoDir"].trim());
      }
      if (Array.isArray(child.environmentConfig["parentRepoDirs"])) {
        for (const item of child.environmentConfig["parentRepoDirs"]) {
          if (typeof item === "string" && item.trim()) {
            childSourceDirs.add(item.trim());
          }
        }
      }
      for (const root of child.environmentRoots ?? []) {
        if (root.role !== "reference" && root.repoRootPath?.trim()) {
          childSourceDirs.add(root.repoRootPath.trim());
        }
      }
      const dirsToVerify =
        childSourceDirs.size > 0
          ? Array.from(childSourceDirs)
          : childCwd
            ? [childCwd]
            : [];
      const activeParentDirs =
        parentSourceDirs && parentSourceDirs.length > 0
          ? parentSourceDirs
          : [canonicalParent];
      if (
        dirsToVerify.length === 0 ||
        !dirsToVerify.every((dir) => {
          const canonicalDir = this.#resolveCanonicalComparablePath(dir);
          return activeParentDirs.some((parentDir) =>
            isPathContainedWithin(canonicalDir, parentDir),
          );
        })
      ) {
        throw new SubthreadToolError(
          "POLICY_DENIED",
          `Cannot ${verb} child subthread '${child.id}' because its source repository is outside the parent thread's current environment`,
        );
      }
    } else if (childAttachedIds.size === 0) {
      const childCwd =
        typeof child.environmentConfig["cwd"] === "string" &&
        child.environmentConfig["cwd"].trim()
          ? child.environmentConfig["cwd"].trim()
          : null;
      if (childCwd) {
        if (!parentFolderCwd) {
          throw new SubthreadToolError(
            "POLICY_DENIED",
            `Cannot ${verb} child subthread '${child.id}' because its folder scope is outside the parent thread's environment`,
          );
        }
        const canonicalChild = this.#resolveCanonicalComparablePath(childCwd);
        const canonicalParent =
          this.#resolveCanonicalComparablePath(parentFolderCwd);
        if (!isPathContainedWithin(canonicalChild, canonicalParent)) {
          throw new SubthreadToolError(
            "POLICY_DENIED",
            `Cannot ${verb} child subthread '${child.id}' because its working directory is outside the parent thread's folder`,
          );
        }
      }
    }
  }

  #getProviderCapabilities(): readonly DriverCapabilities[] {
    if (this.#providerCapabilitiesProvider) {
      const provided = this.#providerCapabilitiesProvider();
      if (provided.length > 0) {
        return provided;
      }
    }
    return Array.from(this.#drivers.values()).map((d) => d.capabilities);
  }

  #isParentTurnAborted(
    parentTurnId?: string | undefined,
    signal?: AbortSignal | undefined,
  ): boolean {
    if (signal?.aborted || this.#closed) return true;
    if (!parentTurnId) return false;
    const entry = this.#activeTurns.get(parentTurnId);
    if (!entry || entry.abortController.signal.aborted) return true;
    return false;
  }

  async #executeSubthreadTool(params: {
    readonly parentThreadId: string;
    readonly parentTurnId: string;
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly toolName: SubthreadToolName;
    readonly args: Record<string, unknown>;
    readonly signal: AbortSignal;
  }): Promise<SubthreadToolCallResult> {
    if (this.#isParentTurnAborted(params.parentTurnId, params.signal)) {
      return {
        isError: true,
        content: [{ type: "text", text: "ABORTED: Operation aborted" }],
      };
    }

    const parent = await this.#store.getThread(params.parentThreadId);
    if (!parent) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `NOT_FOUND: Parent thread '${params.parentThreadId}' not found`,
          },
        ],
      };
    }
    await this.#assertThreadPrincipalAccess(
      parent.id,
      parent.workspaceConnectionId,
    );
    if (parent.parentThreadId !== null && parent.parentThreadId !== undefined) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: "POLICY_DENIED: Child subthreads cannot spawn or manage nested subthreads (maximum 1 level of nesting)",
          },
        ],
      };
    }

    try {
      switch (params.toolName) {
        case "oe_subthread_list": {
          const includeArchived = params.args["includeArchived"] === true;
          const [children, wsRepos] = await Promise.all([
            this.#store.listChildThreads({
              parentThreadId: parent.id,
              includeArchived,
            }),
            this.#store
              .listWorkspaceRepositories(
                parent.workspaceConnectionId,
                params.memberId,
              )
              .catch(() => []),
          ]);

          const parentAttachedIds = this.#collectParentAttachedRepoIds(parent);
          const parentWritableIds = this.#collectParentWritableRepoIds(parent);
          const parentSourceDirs = this.#collectParentSourceDirs(parent);
          const parentFolderCwd =
            typeof parent.environmentConfig["cwd"] === "string" &&
            parent.environmentConfig["cwd"].trim()
              ? parent.environmentConfig["cwd"].trim()
              : null;

          const childSummaries = await Promise.all(
            children.map(async (child) => {
              let childWithinReadScope = true;
              try {
                this.#assertChildWithinParentScope({
                  child,
                  parentProfile: parent.executionPolicy.capabilityProfile,
                  parentEnvironmentKind: parent.environmentKind,
                  parentAttachedRepoIds: parentAttachedIds,
                  parentWritableRepoIds: parentWritableIds,
                  parentFolderCwd,
                  parentSourceDirs,
                  operation: "read",
                });
              } catch {
                childWithinReadScope = false;
              }
              let latestReplyPreview: string | null = null;
              if (childWithinReadScope) {
                if (child.childOutcome?.summary) {
                  latestReplyPreview = child.childOutcome.summary.slice(0, 400);
                } else {
                  const snap = await this.#store
                    .getThreadSnapshot(child.id, { messageLimit: 6 })
                    .catch(() => null);
                  const lastAssistant = [...(snap?.messages ?? [])]
                    .reverse()
                    .find(
                      (m) =>
                        m.role === "assistant" &&
                        typeof m.content.text === "string" &&
                        m.content.text.trim().length > 0,
                    );
                  if (
                    lastAssistant &&
                    typeof lastAssistant.content.text === "string"
                  ) {
                    latestReplyPreview = lastAssistant.content.text
                      .trim()
                      .slice(0, 400);
                  }
                }
              }
              return {
                id: child.id,
                title: child.title,
                status: child.status,
                providerId: child.providerId,
                model: child.model,
                effort: child.effort ?? null,
                environmentKind: child.environmentKind,
                capabilityProfile: child.executionPolicy.capabilityProfile,
                resolutionState: child.resolutionState ?? "open",
                pendingInteractionCount: child.pendingInteractionCount,
                updatedAt: child.updatedAt,
                ...(childWithinReadScope ? {} : { outsideParentScope: true }),
                ...(latestReplyPreview ? { latestReplyPreview } : {}),
              };
            }),
          );

          const providers = this.#getProviderCapabilities().map((cap) => ({
            id: cap.id,
            displayName: cap.displayName,
            supportedProfiles: cap.supportedProfiles,
            defaultModel: cap.defaultModel ?? null,
            discoverySource: cap.discoverySource ?? "fallback",
            models: (cap.models ?? []).slice(0, 25).map((m) => ({
              id: m.id,
              label: m.label,
              ready: m.ready,
              ...(m.isDefault ? { isDefault: true } : {}),
              ...(m.supportsEffort ? { supportsEffort: true } : {}),
            })),
          }));

          const attachedRepositories = wsRepos
            .filter(
              (entry) =>
                !entry.repository.archivedAt &&
                parentAttachedIds.has(entry.repository.id),
            )
            .slice(0, 25)
            .map((entry) => ({
              id: entry.repository.id,
              name: entry.repository.name,
              shortTag: entry.repository.shortTag,
              kind: entry.repository.kind,
              branch:
                entry.activeCheckout?.currentBranch ??
                entry.checkouts[0]?.currentBranch ??
                null,
            }));

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    parentThread: {
                      id: parent.id,
                      providerId: parent.providerId,
                      model: parent.model,
                      environmentKind: parent.environmentKind,
                      capabilityProfile: parent.executionPolicy.capabilityProfile,
                    },
                    children: childSummaries,
                    providers,
                    attachedRepositories,
                    repositories: attachedRepositories,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        case "oe_subthread_spawn": {
          return await this.#enqueueAgentSpawn(parent.id, () =>
            this.#spawnAgentSubthread({
              parentThreadId: parent.id,
              parentTurnId: params.parentTurnId,
              memberId: params.memberId,
              args: params.args,
              signal: params.signal,
            }),
          );
        }

        case "oe_subthread_read": {
          const rawChildId =
            typeof params.args["childThreadId"] === "string"
              ? params.args["childThreadId"].trim()
              : "";
          if (!rawChildId) {
            throw new SubthreadToolError(
              "INVALID_ARGUMENT",
              "childThreadId is required",
            );
          }
          const child = await this.#store.getThread(rawChildId);
          if (
            !child ||
            child.parentThreadId !== parent.id ||
            child.workspaceConnectionId !== parent.workspaceConnectionId
          ) {
            throw new SubthreadToolError(
              "NOT_FOUND",
              `Child subthread '${rawChildId}' was not found under this parent thread`,
            );
          }
          await this.#assertThreadPrincipalAccess(
            child.id,
            child.workspaceConnectionId,
          );
          const parentFolderCwd =
            typeof parent.environmentConfig["cwd"] === "string" &&
            parent.environmentConfig["cwd"].trim()
              ? parent.environmentConfig["cwd"].trim()
              : null;
          this.#assertChildWithinParentScope({
            child,
            parentProfile: parent.executionPolicy.capabilityProfile,
            parentEnvironmentKind: parent.environmentKind,
            parentAttachedRepoIds: this.#collectParentAttachedRepoIds(parent),
            parentWritableRepoIds: this.#collectParentWritableRepoIds(parent),
            parentFolderCwd,
            parentSourceDirs: this.#collectParentSourceDirs(parent),
            operation: "read",
          });
          const rawMax =
            typeof params.args["maxMessages"] === "number" &&
            Number.isFinite(params.args["maxMessages"])
              ? Math.floor(params.args["maxMessages"])
              : 10;
          const maxMessages = Math.max(
            1,
            Math.min(MAX_SUBTHREAD_READ_MESSAGES, rawMax),
          );
          const rawMaxChars =
            typeof params.args["maxCharsPerMessage"] === "number" &&
            Number.isFinite(params.args["maxCharsPerMessage"])
              ? Math.floor(params.args["maxCharsPerMessage"])
              : DEFAULT_SUBTHREAD_MESSAGE_CHARS;
          const maxCharsPerMessage = Math.max(
            1_000,
            Math.min(MAX_SUBTHREAD_MESSAGE_CHARS, rawMaxChars),
          );
          const snapshot = await this.#store.getThreadSnapshot(child.id, {
            messageLimit: maxMessages,
          });
          const messages = snapshot.messages.slice(-maxMessages).map((m) => {
            const rawText = m.content.text ?? "";
            const truncated = rawText.length > maxCharsPerMessage;
            return {
              id: m.id,
              role: m.role,
              createdAt: m.createdAt,
              finalized: m.finalized,
              text: truncated
                ? `${rawText.slice(0, maxCharsPerMessage)}…`
                : rawText,
              ...(truncated ? { truncated: true } : {}),
            };
          });
          const pendingInteractions = snapshot.interactions
            .filter((ix) => ix.status === "pending")
            .map((ix) => ({
              id: ix.id,
              kind: ix.kind,
              title: ix.title,
              createdAt: ix.createdAt,
            }));
          const latestTurn = snapshot.turns[snapshot.turns.length - 1] ?? null;

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    id: snapshot.thread.id,
                    title: snapshot.thread.title,
                    status: snapshot.thread.status,
                    providerId: snapshot.thread.providerId,
                    model: snapshot.thread.model,
                    effort: snapshot.thread.effort ?? null,
                    environmentKind: snapshot.thread.environmentKind,
                    capabilityProfile:
                      snapshot.thread.executionPolicy.capabilityProfile,
                    resolutionState: snapshot.thread.resolutionState ?? "open",
                    childOutcome: snapshot.thread.childOutcome ?? null,
                    latestTurn: latestTurn
                      ? {
                          id: latestTurn.id,
                          status: latestTurn.status,
                          errorCode: latestTurn.errorCode,
                          errorMessage: latestTurn.errorMessage,
                          startedAt: latestTurn.startedAt,
                          finishedAt: latestTurn.finishedAt,
                        }
                      : null,
                    pendingInteractions,
                    messages,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        case "oe_subthread_message": {
          const rawChildId =
            typeof params.args["childThreadId"] === "string"
              ? params.args["childThreadId"].trim()
              : "";
          const rawMessage =
            typeof params.args["message"] === "string"
              ? params.args["message"].trim()
              : "";
          const rawRetryKey =
            typeof params.args["retryKey"] === "string" &&
            params.args["retryKey"].trim()
              ? params.args["retryKey"].trim()
              : null;
          if (!rawChildId) {
            throw new SubthreadToolError(
              "INVALID_ARGUMENT",
              "childThreadId is required",
            );
          }
          if (!rawMessage) {
            throw new SubthreadToolError(
              "INVALID_ARGUMENT",
              "message cannot be empty",
            );
          }
          if (this.#isParentTurnAborted(params.parentTurnId, params.signal)) {
            throw new SubthreadToolError("ABORTED", "Parent turn was interrupted");
          }
          const child = await this.#store.getThread(rawChildId);
          if (
            !child ||
            child.parentThreadId !== parent.id ||
            child.workspaceConnectionId !== parent.workspaceConnectionId
          ) {
            throw new SubthreadToolError(
              "NOT_FOUND",
              `Child subthread '${rawChildId}' was not found under this parent thread`,
            );
          }
          if (child.archivedAt) {
            throw new SubthreadToolError(
              "INVALID_STATE",
              `Child subthread '${rawChildId}' is archived`,
            );
          }
          await this.#assertThreadPrincipalAccess(
            child.id,
            child.workspaceConnectionId,
          );
          const parentProfile = parent.executionPolicy.capabilityProfile;
          const parentApprovalCeiling: "standard" | "accept-edits" =
            parent.executionPolicy.localApprovalMode === "accept-edits" ||
            parent.executionPolicy.localApprovalMode === "full-access"
              ? "accept-edits"
              : "standard";
          const parentAttachedRepoIds = this.#collectParentAttachedRepoIds(parent);
          const parentWritableRepoIds = this.#collectParentWritableRepoIds(parent);
          const parentSourceDirs = this.#collectParentSourceDirs(parent);
          const parentFolderCwd =
            typeof parent.environmentConfig["cwd"] === "string" &&
            parent.environmentConfig["cwd"].trim()
              ? parent.environmentConfig["cwd"].trim()
              : null;
          this.#assertChildWithinParentScope({
            child,
            parentProfile,
            parentApprovalCeiling,
            parentEnvironmentKind: parent.environmentKind,
            parentAttachedRepoIds,
            parentWritableRepoIds,
            parentFolderCwd,
            parentSourceDirs,
            operation: "message",
          });
          const parentScopePrefix = createHash("sha256")
            .update(parent.id)
            .digest("hex")
            .slice(0, 12);
          const derivedMsgKey = createHash("sha256")
            .update(`${params.parentTurnId}\0${child.id}\0${rawMessage}`)
            .digest("hex")
            .slice(0, 24);
          const clientRequestId = rawRetryKey
            ? `agent-msg-${parentScopePrefix}-${assertSafePathSegment(rawRetryKey, "retryKey")}`.slice(
                0,
                120,
              )
            : `agent-msg-${parentScopePrefix}-${derivedMsgKey}`;
          const parentTrigger = this.#activeTurns.get(params.parentTurnId)?.triggerKind;
          const sent = await this.sendTurn({
            threadId: child.id,
            text: rawMessage,
            principalKind: "human",
            triggerKind:
              parentTrigger === "subthread_report"
                ? "subthread_report"
                : "subthread_message",
            clientRequestId,
            signal: params.signal,
            parentTurnId: params.parentTurnId,
            parentCeiling: {
              capabilityProfile: parentProfile,
              localApprovalMode: parentApprovalCeiling,
              workspaceAuthority: parent.executionPolicy.workspaceAuthority,
              parentEnvironmentKind: parent.environmentKind,
              parentAttachedRepoIds,
              parentWritableRepoIds,
              parentFolderCwd,
              parentSourceDirs,
            },
          });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify(
                  {
                    childThreadId: child.id,
                    title: child.title,
                    turnId: sent.turnId,
                    queued: sent.queued,
                    note: sent.queued
                      ? "Message queued for the child subthread; it will run next."
                      : "Follow-up turn started on the child subthread.",
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }
      }
    } catch (err) {
      const code =
        err instanceof SubthreadToolError ||
        err instanceof SidecarRpcError ||
        err instanceof PolicyError
          ? err.code
          : "SUBTHREAD_ERROR";
      const msg = err instanceof Error ? err.message : String(err);
      return {
        isError: true,
        content: [{ type: "text", text: `${code}: ${msg}` }],
      };
    }
  }

  async #spawnAgentSubthread(params: {
    readonly parentThreadId: string;
    readonly parentTurnId: string;
    readonly memberId: string;
    readonly args: Record<string, unknown>;
    readonly signal: AbortSignal;
  }): Promise<SubthreadToolCallResult> {
    const { args, signal, parentTurnId } = params;
    const assertParentTurnActive = () => {
      if (this.#isParentTurnAborted(parentTurnId, signal)) {
        throw new SubthreadToolError("ABORTED", "Parent turn was interrupted");
      }
    };
    assertParentTurnActive();

    const parent = await this.#store.getThread(params.parentThreadId);
    if (!parent) {
      throw new SubthreadToolError(
        "NOT_FOUND",
        `Parent thread '${params.parentThreadId}' not found`,
      );
    }
    if (parent.archivedAt) {
      throw new SubthreadToolError(
        "INVALID_STATE",
        "Cannot spawn a child subthread from an archived parent thread",
      );
    }

    const title =
      typeof args["title"] === "string" ? args["title"].trim() : "";
    const prompt =
      typeof args["prompt"] === "string" ? args["prompt"].trim() : "";
    if (!title) {
      throw new SubthreadToolError("INVALID_ARGUMENT", "title is required");
    }
    if (!prompt) {
      throw new SubthreadToolError("INVALID_ARGUMENT", "prompt is required");
    }

    const conn = await this.#requireActiveDraftConnection(
      parent.workspaceConnectionId,
    );
    if (this.#connectionRegistry && conn.status !== "connected") {
      throw new SubthreadToolError(
        "UNAUTHENTICATED",
        `Workspace connection '${parent.workspaceConnectionId}' is ${conn.status}`,
      );
    }
    const parentBinding = await this.#store.getThreadWorkspaceBinding(
      parent.id,
      parent.workspaceConnectionId,
    );
    if (parentBinding && parentBinding.memberId !== conn.memberId) {
      throw new SubthreadToolError(
        "PRINCIPAL_MISMATCH",
        "Parent thread belongs to a different workspace member",
      );
    }

    const rawRetryKey =
      typeof args["retryKey"] === "string" && args["retryKey"].trim()
        ? args["retryKey"].trim()
        : null;
    const parentScopePrefix = createHash("sha256")
      .update(parent.id)
      .digest("hex")
      .slice(0, 12);
    const sortedArgsJson = JSON.stringify(
      Object.keys(args)
        .sort()
        .reduce<Record<string, unknown>>((acc, k) => {
          acc[k] = args[k];
          return acc;
        }, {}),
    );
    const derivedSpawnKey = createHash("sha256")
      .update(`${parentTurnId}\0${sortedArgsJson}`)
      .digest("hex")
      .slice(0, 24);
    const clientRequestId = rawRetryKey
      ? `agent-sub-${parentScopePrefix}-${assertSafePathSegment(rawRetryKey, "retryKey")}`.slice(
          0,
          120,
        )
      : `agent-sub-${parentScopePrefix}-${derivedSpawnKey}`;

    const existing = await this.#store.findThreadByClientRequestId(
      parent.workspaceConnectionId,
      clientRequestId,
      conn.memberId,
    );
    if (existing) {
      await this.#assertThreadPrincipalAccess(
        existing.id,
        parent.workspaceConnectionId,
      );
      if ((existing.parentThreadId ?? null) !== parent.id) {
        throw new SubthreadToolError(
          "CONFLICT",
          `retryKey '${rawRetryKey ?? clientRequestId}' is already bound to a different thread`,
        );
      }
      const snap = await this.#store.getThreadSnapshot(existing.id);
      const firstTurn = snap.turns[0] ?? null;
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                childThreadId: snap.thread.id,
                title: snap.thread.title,
                providerId: snap.thread.providerId,
                model: snap.thread.model,
                effort: snap.thread.effort ?? null,
                environmentKind: snap.thread.environmentKind,
                capabilityProfile:
                  snap.thread.executionPolicy.capabilityProfile,
                turnId: firstTurn?.id ?? null,
                idempotentHit: true,
                note: "Matched existing child subthread for this request.",
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    const activeChildren = await this.#store.listChildThreads({
      parentThreadId: parent.id,
      includeArchived: false,
    });
    const activeAgentChildren = activeChildren.filter(
      (c) => c.environmentConfig["agentSubthread"] === true,
    );
    if (activeAgentChildren.length >= MAX_AGENT_SUBTHREADS_PER_PARENT) {
      throw new SubthreadToolError(
        "LIMIT_EXCEEDED",
        `Parent thread already has ${activeAgentChildren.length} active agent-spawned child subthreads (max ${MAX_AGENT_SUBTHREADS_PER_PARENT})`,
      );
    }

    const rawAccess =
      typeof args["access"] === "string"
        ? args["access"].trim().toLowerCase()
        : "inherit";
    if (
      rawAccess !== "inherit" &&
      rawAccess !== "read-only" &&
      rawAccess !== "workspace-only"
    ) {
      throw new SubthreadToolError(
        "INVALID_ARGUMENT",
        `Invalid access '${rawAccess}'. Expected 'inherit', 'read-only', or 'workspace-only'.`,
      );
    }
    const access = rawAccess as "inherit" | "read-only" | "workspace-only";
    const notifyParent = args["notifyParent"] !== false;

    const rawEnvId =
      typeof args["environmentId"] === "string" && args["environmentId"].trim()
        ? args["environmentId"].trim()
        : null;
    const rawRepoInput =
      typeof args["repositoryId"] === "string" && args["repositoryId"].trim()
        ? args["repositoryId"].trim()
        : null;
    if (rawEnvId && rawRepoInput) {
      throw new SubthreadToolError(
        "INVALID_ARGUMENT",
        "Cannot specify both environmentId and repositoryId",
      );
    }

    const parentProfile = parent.executionPolicy.capabilityProfile;
    const parentApprovalMode: LocalApprovalMode =
      parent.executionPolicy.localApprovalMode ?? "standard";
    const parentApprovalCeiling: "standard" | "accept-edits" =
      parentApprovalMode === "accept-edits" ||
      parentApprovalMode === "full-access"
        ? "accept-edits"
        : "standard";

    if (parentProfile === "business" && (rawRepoInput || rawEnvId)) {
      throw new SubthreadToolError(
        "POLICY_DENIED",
        "Cannot attach local repositories or environments from a Business data only parent thread. Attach a repository to the parent thread first, or spawn a workspace-only subthread.",
      );
    }
    if (access === "workspace-only" && (rawRepoInput || rawEnvId)) {
      throw new SubthreadToolError(
        "INVALID_ARGUMENT",
        "Cannot combine access='workspace-only' with repositoryId or environmentId",
      );
    }

    const rawApprovalMode =
      typeof args["localApprovalMode"] === "string"
        ? args["localApprovalMode"].trim()
        : undefined;
    if (rawApprovalMode === "full-access") {
      throw new SubthreadToolError(
        "POLICY_DENIED",
        "Child subthreads cannot use full-access approval mode",
      );
    }
    if (
      rawApprovalMode !== undefined &&
      rawApprovalMode !== "standard" &&
      rawApprovalMode !== "accept-edits"
    ) {
      throw new SubthreadToolError(
        "INVALID_ARGUMENT",
        `Invalid localApprovalMode '${rawApprovalMode}'`,
      );
    }

    const resolvedSelection = resolveSubthreadProviderAndModel({
      requestedProviderId:
        typeof args["providerId"] === "string" ? args["providerId"] : null,
      requestedModel:
        typeof args["model"] === "string" ? args["model"] : null,
      requestedEffort:
        typeof args["effort"] === "string" ? args["effort"] : null,
      parentProviderId: parent.providerId ?? this.#defaultProviderId,
      parentModel: parent.model,
      parentEffort: parent.effort ?? null,
      capabilities: this.#getProviderCapabilities(),
    });
    const driver = this.#getDriverOrThrow(resolvedSelection.providerId);
    const agentEnvMeta = {
      agentSubthread: true,
      notifyParentOnComplete: notifyParent,
    } as const;

    // Collect parent's attached and writable repository scope so agent subthreads
    // cannot expand repository scope beyond what the user attached to the parent.
    const parentAttachedRepoIds = this.#collectParentAttachedRepoIds(parent);
    const parentWritableRepoSet = this.#collectParentWritableRepoIds(parent);

    // Resolve repository ID by id, shortTag, or name if provided
    let matchedRepoId: string | null = null;
    if (rawRepoInput) {
      const wsRepos = await this.#store.listWorkspaceRepositories(
        parent.workspaceConnectionId,
        conn.memberId,
      );
      const activeRepos = wsRepos.filter((e) => !e.repository.archivedAt);
      const exact = activeRepos.find((e) => e.repository.id === rawRepoInput);
      if (exact) {
        matchedRepoId = exact.repository.id;
      } else {
        const lower = rawRepoInput.toLowerCase();
        const matches = activeRepos.filter(
          (e) =>
            e.repository.shortTag.toLowerCase() === lower ||
            e.repository.name.toLowerCase() === lower,
        );
        if (matches.length === 1) {
          matchedRepoId = matches[0]!.repository.id;
        } else if (matches.length > 1) {
          throw new SubthreadToolError(
            "AMBIGUOUS_REPO",
            `Repository '${rawRepoInput}' matches multiple workspace repositories. Specify its exact repositoryId.`,
          );
        } else {
          throw new SubthreadToolError(
            "NOT_FOUND",
            `Workspace repository '${rawRepoInput}' was not found`,
          );
        }
      }
    }

    // Special path: read-only inspection directly on the parent's active managed worktree
    // (either the whole parent worktree or a specific worktree repository belonging to the parent).
    const parentWorktreeMatchForRepo = matchedRepoId
      ? (parent.environmentRoots ?? []).find(
          (r) =>
            r.repositoryId === matchedRepoId &&
            r.role !== "reference" &&
            (Boolean(r.worktreePath) ||
              parent.environmentConfig["repositoryId"] === matchedRepoId),
        ) ??
        (parent.environmentConfig["repositoryId"] === matchedRepoId
          ? { repositoryId: matchedRepoId }
          : null)
      : null;

    const parentTriggerKind =
      this.#activeTurns.get(parentTurnId)?.triggerKind === "subthread_report"
        ? "subthread_report"
        : "user_message";

    if (
      access === "read-only" &&
      !rawEnvId &&
      parent.environmentKind === "git-worktree" &&
      (!matchedRepoId || parentWorktreeMatchForRepo !== null)
    ) {
      const created = await this.#spawnReadOnlyParentWorktreeChild({
        parent,
        parentTurnId,
        conn,
        driver,
        providerId: resolvedSelection.providerId,
        model: resolvedSelection.model,
        effort: resolvedSelection.effort,
        title,
        prompt,
        clientRequestId,
        notifyParent,
        signal,
        triggerKind: parentTriggerKind,
        ...(matchedRepoId ? { targetRepositoryId: matchedRepoId } : {}),
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              {
                childThreadId: created.thread.id,
                title: created.thread.title,
                providerId: created.thread.providerId,
                model: created.thread.model,
                effort: created.thread.effort ?? null,
                environmentKind: created.thread.environmentKind,
                capabilityProfile:
                  created.thread.executionPolicy.capabilityProfile,
                access: "read-only",
                turnId: created.sendResult.turnId,
                notifyParent,
                ...(created.idempotentHit ? { idempotentHit: true } : {}),
                note: notifyParent
                  ? "Read-only child subthread started on the parent's live worktree. Its result will be reported back to this parent thread automatically when it finishes, or you can inspect it with oe_subthread_read."
                  : "Read-only child subthread started on the parent's live worktree. Use oe_subthread_read to inspect its progress.",
              },
              null,
              2,
            ),
          },
        ],
      };
    }

    const effectiveReadOnly =
      access === "read-only" || parentProfile === "folder-read";
    const wantsWorkspaceOnly =
      access === "workspace-only" || parentProfile === "business";

    const assertWorktreeAllowed = (hasWritableRepos: boolean): void => {
      if (
        !effectiveReadOnly &&
        hasWritableRepos &&
        parent.environmentKind === "git-worktree" &&
        args["useWorktree"] === false
      ) {
        throw new SubthreadToolError(
          "POLICY_DENIED",
          "Cannot set useWorktree=false when spawning a writable child from a git-worktree parent thread",
        );
      }
    };

    let environmentSelection: DraftEnvironmentSelection;
    let explicitCapabilityProfile: CapabilityProfile | undefined;
    let explicitApprovalMode: "standard" | "accept-edits" = "standard";
    let directFolderCwd: string | null = null;

    if (wantsWorkspaceOnly) {
      environmentSelection = {
        mode: "workspace",
        primaryRepositoryId: null,
        writableRepositoryIds: [],
        referenceRepositoryIds: [],
        worktree: false,
      };
      explicitCapabilityProfile = "business";
      explicitApprovalMode = "standard";
    } else if (rawEnvId) {
      const env = await this.#resolveWorkspaceEnvironmentForPrincipal({
        workspaceConnectionId: parent.workspaceConnectionId,
        memberId: conn.memberId,
        environmentId: rawEnvId,
      });
      if (!env) {
        throw new SubthreadToolError(
          "NOT_FOUND",
          `Workspace environment '${rawEnvId}' was not found or is archived`,
        );
      }
      if (env.runtimeKind === "scratch") {
        environmentSelection = {
          mode: "workspace",
          environmentId: env.id,
          primaryRepositoryId: null,
          writableRepositoryIds: [],
          referenceRepositoryIds: [],
          worktree: false,
        };
        explicitCapabilityProfile = "business";
      } else {
        const writableIds = getEnvironmentWritableRepositoryIds(env);
        const allowedForWritable = effectiveReadOnly
          ? parentAttachedRepoIds
          : parentWritableRepoSet;
        for (const repoId of writableIds) {
          if (!allowedForWritable.has(repoId)) {
            throw new SubthreadToolError(
              "POLICY_DENIED",
              `Repository '${repoId}' in environment '${env.name}' is outside the parent thread's attached repository scope`,
            );
          }
        }
        for (const refId of env.referenceRepositoryIds) {
          if (!parentAttachedRepoIds.has(refId)) {
            throw new SubthreadToolError(
              "POLICY_DENIED",
              `Reference repository '${refId}' in environment '${env.name}' is outside the parent thread's attached repository scope`,
            );
          }
        }
        assertWorktreeAllowed(writableIds.length > 0);
        const useWorktree = effectiveReadOnly
          ? false
          : parent.environmentKind === "git-worktree" && writableIds.length > 0
            ? true
            : typeof args["useWorktree"] === "boolean"
              ? args["useWorktree"]
              : env.runtimeKind === "git-worktree" &&
                parentProfile === "code-execution";
        environmentSelection = {
          mode: "repos",
          environmentId: env.id,
          primaryRepositoryId: writableIds[0] ?? null,
          writableRepositoryIds: writableIds,
          referenceRepositoryIds: [...env.referenceRepositoryIds],
          worktree: useWorktree,
          ...(useWorktree &&
          typeof args["branchName"] === "string" &&
          args["branchName"].trim()
            ? { branchName: args["branchName"].trim() }
            : {}),
          ...(useWorktree &&
          typeof args["baseRef"] === "string" &&
          args["baseRef"].trim()
            ? { baseRef: args["baseRef"].trim() }
            : {}),
        };
        explicitCapabilityProfile = effectiveReadOnly
          ? "folder-read"
          : useWorktree
            ? "code-execution"
            : parentProfile;
        if (!effectiveReadOnly && writableIds.length > 0) {
          const desired = rawApprovalMode ?? env.defaultLocalApprovalMode;
          explicitApprovalMode =
            desired === "accept-edits" &&
            parentApprovalCeiling === "accept-edits" &&
            env.maxLocalApprovalMode !== "standard"
              ? "accept-edits"
              : "standard";
        }
      }
    } else if (matchedRepoId) {
      const allowedSet = effectiveReadOnly
        ? parentAttachedRepoIds
        : parentWritableRepoSet;
      if (!allowedSet.has(matchedRepoId)) {
        throw new SubthreadToolError(
          "POLICY_DENIED",
          `Repository '${matchedRepoId}' is outside the parent thread's attached ${effectiveReadOnly ? "" : "writable "}repository scope. Attach it to the parent thread first.`,
        );
      }
      assertWorktreeAllowed(true);
      const useWorktree = effectiveReadOnly
        ? false
        : parent.environmentKind === "git-worktree"
          ? true
          : typeof args["useWorktree"] === "boolean"
            ? args["useWorktree"]
            : parentProfile === "code-execution";
      environmentSelection = {
        mode: "repos",
        primaryRepositoryId: matchedRepoId,
        writableRepositoryIds: [matchedRepoId],
        referenceRepositoryIds: [],
        worktree: useWorktree,
        ...(useWorktree &&
        typeof args["branchName"] === "string" &&
        args["branchName"].trim()
          ? { branchName: args["branchName"].trim() }
          : {}),
        ...(useWorktree &&
        typeof args["baseRef"] === "string" &&
        args["baseRef"].trim()
          ? { baseRef: args["baseRef"].trim() }
          : {}),
      };
      explicitCapabilityProfile = effectiveReadOnly
        ? "folder-read"
        : useWorktree
          ? "code-execution"
          : parentProfile;
      if (!effectiveReadOnly) {
        explicitApprovalMode =
          rawApprovalMode === "accept-edits" &&
          parentApprovalCeiling === "accept-edits"
            ? "accept-edits"
            : "standard";
      }
    } else {
      // Inherit parent thread's attached repository/folder scope
      const parentSelection = parent.activeEnvironmentSelection ?? null;
      const parentRoots = parent.environmentRoots ?? [];
      const parentWritableRepoIds = Array.from(
        new Set(
          parentRoots
            .filter(
              (r) =>
                (r.role === "primary" || r.role === "writable") &&
                r.repositoryId !== null,
            )
            .map((r) => r.repositoryId as string),
        ),
      );
      const parentRefRepoIds = Array.from(
        new Set(
          parentRoots
            .filter((r) => r.role === "reference" && r.repositoryId !== null)
            .map((r) => r.repositoryId as string),
        ),
      );

      if (parentWritableRepoIds.length > 0 || parentRefRepoIds.length > 0) {
        assertWorktreeAllowed(parentWritableRepoIds.length > 0);
        const useWorktree =
          effectiveReadOnly || parentWritableRepoIds.length === 0
            ? false
            : parent.environmentKind === "git-worktree"
              ? true
              : typeof args["useWorktree"] === "boolean"
                ? args["useWorktree"]
                : parentProfile === "code-execution";
        environmentSelection = {
          mode: "repos",
          ...(parentSelection?.environmentId &&
          !isBuiltinEnvironmentId(parentSelection.environmentId)
            ? { environmentId: parentSelection.environmentId }
            : {}),
          primaryRepositoryId: parentWritableRepoIds[0] ?? null,
          writableRepositoryIds: parentWritableRepoIds,
          referenceRepositoryIds: parentRefRepoIds,
          worktree: useWorktree,
          ...(useWorktree &&
          typeof args["branchName"] === "string" &&
          args["branchName"].trim()
            ? { branchName: args["branchName"].trim() }
            : {}),
          ...(useWorktree &&
          typeof args["baseRef"] === "string" &&
          args["baseRef"].trim()
            ? { baseRef: args["baseRef"].trim() }
            : {}),
        };
        explicitCapabilityProfile =
          effectiveReadOnly || parentWritableRepoIds.length === 0
            ? "folder-read"
            : useWorktree
              ? "code-execution"
              : parentProfile;
        if (!effectiveReadOnly && parentWritableRepoIds.length > 0) {
          explicitApprovalMode =
            rawApprovalMode === "accept-edits" &&
            parentApprovalCeiling === "accept-edits"
              ? "accept-edits"
              : "standard";
        }
      } else if (
        parent.environmentKind === "granted-folder" &&
        typeof parent.environmentConfig["cwd"] === "string" &&
        parent.environmentConfig["cwd"].trim()
      ) {
        directFolderCwd = parent.environmentConfig["cwd"].trim();
        environmentSelection = {
          mode: "workspace",
          primaryRepositoryId: null,
          writableRepositoryIds: [],
          referenceRepositoryIds: [],
          worktree: false,
        };
        explicitCapabilityProfile = effectiveReadOnly
          ? "folder-read"
          : parentProfile;
        explicitApprovalMode = effectiveReadOnly
          ? "standard"
          : rawApprovalMode === "accept-edits" &&
              parentApprovalCeiling === "accept-edits"
            ? "accept-edits"
            : "standard";
      } else {
        environmentSelection = {
          mode: "workspace",
          primaryRepositoryId: null,
          writableRepositoryIds: [],
          referenceRepositoryIds: [],
          worktree: false,
        };
        explicitCapabilityProfile = "business";
        explicitApprovalMode = "standard";
      }
    }

    const childCapabilityCeiling: CapabilityProfile = effectiveReadOnly
      ? CAPABILITY_PROFILE_RANK[parentProfile] >=
        CAPABILITY_PROFILE_RANK["folder-read"]
        ? "folder-read"
        : "business"
      : parentProfile;

    const targetProfileForCheck =
      explicitCapabilityProfile ??
      (wantsWorkspaceOnly ? "business" : childCapabilityCeiling);
    if (
      CAPABILITY_PROFILE_RANK[targetProfileForCheck] >
      CAPABILITY_PROFILE_RANK[childCapabilityCeiling]
    ) {
      throw new SubthreadToolError(
        "POLICY_DENIED",
        `Requested capability '${targetProfileForCheck}' exceeds parent ceiling '${childCapabilityCeiling}'`,
      );
    }
    if (!driver.capabilities.supportedProfiles.includes(targetProfileForCheck)) {
      throw new SubthreadToolError(
        "UNSUPPORTED_PROFILE",
        `Provider '${driver.capabilities.id}' does not support '${targetProfileForCheck}' mode (supported: ${driver.capabilities.supportedProfiles.join(", ")}). Try access='workspace-only' or choose another provider.`,
      );
    }

    const childExecutionPolicy: ExecutionPolicy = {
      capabilityProfile: targetProfileForCheck,
      localApprovalMode: explicitApprovalMode,
      workspaceAuthority: parent.executionPolicy.workspaceAuthority,
    };

    const childInput: CreateAndSendInput = directFolderCwd
      ? {
          clientRequestId,
          workspaceConnectionId: parent.workspaceConnectionId,
          title,
          text: prompt,
          providerId: resolvedSelection.providerId,
          ...(resolvedSelection.model !== undefined
            ? { model: resolvedSelection.model }
            : {}),
          ...(resolvedSelection.effort !== undefined
            ? { effort: resolvedSelection.effort }
            : {}),
          environmentKind: "granted-folder",
          capabilityProfile: targetProfileForCheck,
          localApprovalMode: explicitApprovalMode,
          executionPolicy: childExecutionPolicy,
          environmentConfig: { cwd: directFolderCwd },
          confirmEscalation: true,
          originKind: "subthread",
          originRef: parent.id,
        }
      : {
          clientRequestId,
          workspaceConnectionId: parent.workspaceConnectionId,
          title,
          text: prompt,
          providerId: resolvedSelection.providerId,
          ...(resolvedSelection.model !== undefined
            ? { model: resolvedSelection.model }
            : {}),
          ...(resolvedSelection.effort !== undefined
            ? { effort: resolvedSelection.effort }
            : {}),
          capabilityProfile: targetProfileForCheck,
          localApprovalMode: explicitApprovalMode,
          executionPolicy: childExecutionPolicy,
          environmentSelection,
          confirmEscalation: true,
          originKind: "subthread",
          originRef: parent.id,
        };

    assertParentTurnActive();
    const parentHeldLeasePaths = new Set(
      this.#activeTurns.get(parentTurnId)?.heldLeasePaths ?? [],
    );

    const created = await this.#createThreadRecordAndLaunchFirstTurn({
      input: childInput,
      conn,
      clientRequestId,
      parentThreadId: parent.id,
      clearComposeDraft: false,
      updateComposerDefaults: false,
      extraEnvironmentConfig: agentEnvMeta,
      capabilityProfileCeiling: childCapabilityCeiling,
      skipLeasePaths: parentHeldLeasePaths,
      signal,
      parentTurnId,
      triggerKind: parentTriggerKind,
    });

    const childLeasePaths = this.#collectNonWorktreeWritableLeasePaths(
      created.thread,
    );
    const waitingForParentTurn =
      parentHeldLeasePaths.size > 0 &&
      childLeasePaths.some((childPath) =>
        Array.from(parentHeldLeasePaths).some(
          (parentPath) =>
            isPathContainedWithin(childPath, parentPath) ||
            isPathContainedWithin(parentPath, childPath),
        ),
      );

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify(
            {
              childThreadId: created.thread.id,
              title: created.thread.title,
              providerId: created.thread.providerId,
              model: created.thread.model,
              effort: created.thread.effort ?? null,
              environmentKind: created.thread.environmentKind,
              capabilityProfile:
                created.thread.executionPolicy.capabilityProfile,
              access,
              turnId: created.sendResult.turnId,
              notifyParent,
              ...(created.idempotentHit ? { idempotentHit: true } : {}),
              ...(waitingForParentTurn ? { waitingForParentTurn: true } : {}),
              note: waitingForParentTurn
                ? "Child subthread shares a writable direct checkout with this parent turn and will start running as soon as this parent turn finishes (do not poll oe_subthread_read in this turn). Its result will be reported back automatically when it finishes."
                : notifyParent
                  ? "Child subthread started. Its result will be reported back to this parent thread automatically when it finishes, or you can inspect it with oe_subthread_read."
                  : "Child subthread started. Use oe_subthread_read to inspect its progress.",
            },
            null,
            2,
          ),
        },
      ],
    };
  }

  async #spawnReadOnlyParentWorktreeChild(params: {
    readonly parent: ThreadSummary;
    readonly parentTurnId: string;
    readonly conn: WorkspaceConnection;
    readonly driver: ProviderDriver;
    readonly providerId: string;
    readonly model?: string | null | undefined;
    readonly effort?: string | null | undefined;
    readonly title: string;
    readonly prompt: string;
    readonly clientRequestId: string;
    readonly notifyParent: boolean;
    readonly signal: AbortSignal;
    readonly triggerKind?: string | undefined;
    readonly targetRepositoryId?: string | undefined;
  }): Promise<CreateAndSendResult> {
    const {
      parent,
      parentTurnId,
      conn,
      driver,
      providerId,
      model,
      effort,
      title,
      prompt,
      clientRequestId,
      notifyParent,
      signal,
      triggerKind = "user_message",
      targetRepositoryId,
    } = params;
    if (this.#isParentTurnAborted(parentTurnId, signal)) {
      throw new SubthreadToolError("ABORTED", "Parent turn was interrupted");
    }
    if (this.#worktreeRemovingParents.has(parent.id)) {
      throw new SubthreadToolError(
        "CONFLICT",
        "Parent worktree is currently being removed",
      );
    }

    this.#inFlightReadOnlyChildSpawns.set(
      parent.id,
      (this.#inFlightReadOnlyChildSpawns.get(parent.id) ?? 0) + 1,
    );
    try {
      const existing = await this.#store.findThreadByClientRequestId(
        parent.workspaceConnectionId,
        clientRequestId,
        conn.memberId,
      );
      if (existing) {
        await this.#assertThreadPrincipalAccess(
          existing.id,
          parent.workspaceConnectionId,
        );
        if ((existing.parentThreadId ?? null) !== parent.id) {
          throw new SubthreadToolError(
            "CONFLICT",
            `clientRequestId '${clientRequestId}' is already bound to a different parentThreadId`,
          );
        }
        const snapshot = await this.#store.getThreadSnapshot(existing.id);
        const firstTurn = snapshot.turns[0] ?? null;
        return {
          thread: snapshot.thread,
          snapshot,
          sendResult: {
            threadId: existing.id,
            turnId: firstTurn?.id ?? null,
            acceptedSeq: snapshot.lastSeq,
            queued: false,
            clientRequestId,
          },
          idempotentHit: true,
        };
      }

      if (!driver.capabilities.supportedProfiles.includes("folder-read")) {
        throw new SubthreadToolError(
          "UNSUPPORTED_PROFILE",
          `Provider '${driver.capabilities.id}' does not support read-only local folder inspection (supported: ${driver.capabilities.supportedProfiles.join(", ")})`,
        );
      }

      const grantedFolders = this.#getGrantedFoldersForPrincipal(
        parent.workspaceConnectionId,
        conn.memberId,
      );
      const grantPins = this.#getGrantPinsForPrincipal(
        parent.workspaceConnectionId,
        conn.memberId,
      );
      const parentRealCwd = this.#validateAllThreadEnvironmentRoots(
        parent.id,
        parent.environmentKind,
        parent.environmentConfig,
        parent.environmentRoots ?? [],
        grantedFolders,
        grantPins,
      );
      await this.#assertWorktreeRegisteredIfManaged(
        parent.environmentKind,
        parent.environmentConfig,
        parentRealCwd,
        grantedFolders,
      );
      await this.#validateRegisteredCheckoutsForThread(
        parent,
        conn.memberId,
        grantedFolders,
      );

      const parentBundleId =
        typeof parent.environmentConfig["worktreeBundleId"] === "string" &&
        parent.environmentConfig["worktreeBundleId"].trim()
          ? parent.environmentConfig["worktreeBundleId"].trim()
          : null;
      const parentRepositoryId =
        typeof parent.environmentConfig["repositoryId"] === "string" &&
        parent.environmentConfig["repositoryId"].trim()
          ? parent.environmentConfig["repositoryId"].trim()
          : null;
      const parentRepoDir =
        typeof parent.environmentConfig["repoDir"] === "string" &&
        parent.environmentConfig["repoDir"].trim()
          ? parent.environmentConfig["repoDir"].trim()
          : null;
      const allParentRoots = parent.environmentRoots ?? [];
      const selectedParentRoots = targetRepositoryId
        ? allParentRoots.filter(
            (r) => r.repositoryId === targetRepositoryId && r.role !== "reference",
          )
        : allParentRoots;
      const effectiveParentRoots =
        selectedParentRoots.length > 0 ? selectedParentRoots : allParentRoots;

      let childCwd = parentRealCwd;
      if (targetRepositoryId && selectedParentRoots.length === 1) {
        const scopedRoot = selectedParentRoots[0]!;
        const scopedPath = scopedRoot.worktreePath ?? scopedRoot.resolvedRootPath;
        if (scopedPath && fs.existsSync(scopedPath)) {
          const resolvedScoped = this.#resolveCanonicalComparablePath(scopedPath);
          if (isPathContainedWithin(resolvedScoped, parentRealCwd)) {
            childCwd = resolvedScoped;
          }
        }
      }

      const parentRepoDirs = Array.from(
        new Set([
          ...(parentRepoDir && !targetRepositoryId ? [parentRepoDir] : []),
          ...effectiveParentRoots
            .filter((r) => r.role !== "reference" && r.repoRootPath?.trim())
            .map((r) => r.repoRootPath!.trim()),
          ...(parentRepoDir && effectiveParentRoots.length === 0
            ? [parentRepoDir]
            : []),
        ]),
      );
      const isManagedParentWorktree =
        Boolean(parentBundleId) ||
        parent.environmentConfig["managedWorktree"] === true;

      const childEnvConfig: Record<string, unknown> = {
        providerId,
        ...(model !== undefined ? { model } : {}),
        cwd: childCwd,
        ...(parentRepoDir && !targetRepositoryId
          ? { repoDir: parentRepoDir }
          : parentRepoDirs.length === 1
            ? { repoDir: parentRepoDirs[0] }
            : {}),
        ...(isManagedParentWorktree
          ? {
              readOnlyParentWorktree: true,
              parentWorktreeThreadId: parent.id,
              ...(parentBundleId
                ? { parentWorktreeBundleId: parentBundleId }
                : {}),
              ...(parentRepositoryId ? { parentRepositoryId } : {}),
              ...(parentRepoDirs.length > 0 ? { parentRepoDirs } : {}),
            }
          : {}),
        agentSubthread: true,
        notifyParentOnComplete: notifyParent,
      };

      const childRoots = effectiveParentRoots.map((r) => ({
        repositoryId: r.repositoryId,
        checkoutId: r.checkoutId,
        role: targetRepositoryId ? ("primary" as const) : r.role,
        access: "ro" as const,
        resolvedRootPath:
          r.role === "reference"
            ? r.resolvedRootPath
            : (r.worktreePath ?? r.resolvedRootPath),
        repoRootPath: r.repoRootPath,
        worktreePath: null,
        worktreeBranch: r.worktreeBranch,
        baseRef: r.baseRef,
        managedWorktree: false,
      }));

      const childExecutionPolicy: ExecutionPolicy = {
        capabilityProfile: "folder-read",
        localApprovalMode: "standard",
        workspaceAuthority: parent.executionPolicy.workspaceAuthority,
      };

      const threadId = `th-${randomUUID()}`;
      const turnId = `turn-${randomUUID()}`;
      const userMessageId = `msg-${randomUUID()}`;
      this.#threadConnections.set(threadId, parent.workspaceConnectionId);

      return await this.#enqueueThread(threadId, async () => {
        if (this.#isParentTurnAborted(parentTurnId, signal)) {
          this.#threadConnections.delete(threadId);
          throw new SubthreadToolError("ABORTED", "Parent turn was interrupted");
        }
        if (this.#worktreeRemovingParents.has(parent.id)) {
          this.#threadConnections.delete(threadId);
          throw new SubthreadToolError(
            "CONFLICT",
            "Parent worktree is currently being removed",
          );
        }
        let created: Awaited<
          ReturnType<ThreadStore["createThreadAndAcceptTurn"]>
        >;
        try {
          created = await this.#store.createThreadAndAcceptTurn({
            id: threadId,
            turnId,
            userMessageId,
            title,
            workspaceConnectionId: parent.workspaceConnectionId,
            executionPolicy: childExecutionPolicy,
            environmentKind: "granted-folder",
            environmentConfig: childEnvConfig,
            originKind: "subthread",
            originRef: parent.id,
            parentThreadId: parent.id,
            primaryRepositoryId:
              childRoots.find((r) => r.role === "primary")?.repositoryId ?? null,
            environmentRoots: childRoots,
            connection: conn,
            memberId: conn.memberId,
            clearComposeDraft: false,
            text: prompt,
            attachments: [],
            providerSessionId: null,
            principalKind: "human",
            triggerKind,
            providerId,
            ...(model !== undefined ? { model } : {}),
            ...(effort !== undefined ? { effort } : {}),
            clientRequestId,
          });
        } catch (err) {
          this.#threadConnections.delete(threadId);
          throw err;
        }

        if (created.idempotentHit) {
          this.#threadConnections.delete(threadId);
          await this.#assertThreadPrincipalAccess(
            created.thread.id,
            parent.workspaceConnectionId,
          );
          const snapshot = await this.#store.getThreadSnapshot(
            created.thread.id,
          );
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
        await this.#notifyWorkspaceThreadById(created.thread.id);

        if (
          this.#isParentTurnAborted(parentTurnId, signal) ||
          this.#worktreeRemovingParents.has(parent.id)
        ) {
          await this.#terminalizeTurn({
            threadId: created.thread.id,
            turnId: created.turn.id,
            status: "interrupted",
            reason: "parent_interrupted",
            errorMessage: "Parent turn was interrupted before child launched",
            dispatchNextQueued: false,
          }).catch(() => {});
          throw new SubthreadToolError("ABORTED", "Parent turn was interrupted");
        }

        const resolvedModel =
          model !== undefined ? model : snapshot.thread.model;
        const resolvedEffort =
          effort !== undefined ? effort : (snapshot.thread.effort ?? null);
        void this.#launchTurnAsync({
          thread: snapshot.thread,
          providerSessions: snapshot.providerSessions,
          resumeMessages: snapshot.messages,
          driver,
          providerId,
          model: resolvedModel,
          effort: resolvedEffort,
          prompt,
          attachments: [],
          capabilityProfile: "folder-read",
          executionPolicy: childExecutionPolicy,
          turnId: created.turn.id,
          principalKind: "human",
          triggerKind,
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
    } finally {
      const remaining =
        (this.#inFlightReadOnlyChildSpawns.get(parent.id) ?? 1) - 1;
      if (remaining <= 0) {
        this.#inFlightReadOnlyChildSpawns.delete(parent.id);
      } else {
        this.#inFlightReadOnlyChildSpawns.set(parent.id, remaining);
      }
    }
  }

  #scheduleSubthreadReportToParent(params: {
    readonly childThread: ThreadSummary;
    readonly childTurnId: string;
    readonly status:
      | "completed"
      | "failed"
      | "unknown_outcome"
      | "interrupted";
    readonly assistantMessage?: ThreadMessage | null;
    readonly errorMessage?: string | null;
  }): void {
    const parentId = params.childThread.parentThreadId;
    if (!parentId || this.#closed) return;
    if (params.childThread.environmentConfig["notifyParentOnComplete"] !== true) {
      return;
    }
    if (this.#parentLastTurnUserInterrupted.has(parentId)) {
      this.#hooks.onDiagnostic?.(
        `Skipped automatic subthread report for '${params.childThread.id}' to parent '${parentId}': parent was interrupted by user.`,
      );
      return;
    }
    const dedupeKey = `${params.childThread.id}:${params.childTurnId}`;
    if (this.#reportedChildTurnIds.has(dedupeKey)) {
      return;
    }
    // Atomically reserve the per-parent consecutive report budget BEFORE any await so
    // concurrent child completions cannot overshoot MAX_CONSECUTIVE_SUBTHREAD_REPORTS.
    const priorCount =
      this.#consecutiveSubthreadReportsByParent.get(parentId) ?? 0;
    if (priorCount >= MAX_CONSECUTIVE_SUBTHREAD_REPORTS) {
      this.#hooks.onDiagnostic?.(
        `Skipped automatic subthread report for '${params.childThread.id}' to parent '${parentId}': reached consecutive automatic report budget (${MAX_CONSECUTIVE_SUBTHREAD_REPORTS}). Send a human message to continue.`,
      );
      return;
    }
    this.#consecutiveSubthreadReportsByParent.set(parentId, priorCount + 1);
    this.#reportedChildTurnIds.add(dedupeKey);
    if (this.#reportedChildTurnIds.size > 500) {
      const oldest = this.#reportedChildTurnIds.values().next().value;
      if (oldest) this.#reportedChildTurnIds.delete(oldest);
    }

    const releaseReservedBudget = () => {
      const cur = this.#consecutiveSubthreadReportsByParent.get(parentId) ?? 0;
      if (cur <= 1) {
        this.#consecutiveSubthreadReportsByParent.delete(parentId);
      } else {
        this.#consecutiveSubthreadReportsByParent.set(parentId, cur - 1);
      }
    };

    const task = (async () => {
      try {
        if (this.#closed || this.#parentLastTurnUserInterrupted.has(parentId)) {
          this.#reportedChildTurnIds.delete(dedupeKey);
          releaseReservedBudget();
          return;
        }
        const parent = await this.#store.getThread(parentId).catch(() => null);
        if (!parent || parent.archivedAt) {
          this.#reportedChildTurnIds.delete(dedupeKey);
          releaseReservedBudget();
          return;
        }
        // Re-verify child remains within parent's read scope before delivering
        // automatic report content back into the parent thread.
        try {
          const parentFolderCwd =
            typeof parent.environmentConfig["cwd"] === "string" &&
            parent.environmentConfig["cwd"].trim()
              ? parent.environmentConfig["cwd"].trim()
              : null;
          this.#assertChildWithinParentScope({
            child: params.childThread,
            parentProfile: parent.executionPolicy.capabilityProfile,
            parentEnvironmentKind: parent.environmentKind,
            parentAttachedRepoIds: this.#collectParentAttachedRepoIds(parent),
            parentWritableRepoIds: this.#collectParentWritableRepoIds(parent),
            parentFolderCwd,
            parentSourceDirs: this.#collectParentSourceDirs(parent),
            operation: "read",
          });
        } catch {
          this.#reportedChildTurnIds.delete(dedupeKey);
          releaseReservedBudget();
          return;
        }
        if (this.#connectionRegistry) {
          const conn = this.#connectionRegistry.getConnection(
            parent.workspaceConnectionId,
          );
          if (!conn || conn.status !== "connected") {
            this.#reportedChildTurnIds.delete(dedupeKey);
            releaseReservedBudget();
            return;
          }
        }
        let assistantText = params.assistantMessage?.content.text ?? null;
        if (!assistantText) {
          const snap = await this.#store
            .getThreadSnapshot(params.childThread.id, { messageLimit: 6 })
            .catch(() => null);
          const lastForTurn = [...(snap?.messages ?? [])]
            .reverse()
            .find(
              (m) =>
                m.role === "assistant" &&
                (m.turnId === params.childTurnId || !m.turnId) &&
                typeof m.content.text === "string" &&
                m.content.text.trim().length > 0,
            );
          assistantText = lastForTurn?.content.text ?? null;
        }

        const reportPrompt = formatSubthreadReportPrompt({
          childId: params.childThread.id,
          title: params.childThread.title,
          providerId: params.childThread.providerId,
          model: params.childThread.model,
          status: params.status,
          assistantText,
          errorMessage: params.errorMessage ?? null,
        });

        const sent = await this.sendTurn({
          threadId: parent.id,
          text: reportPrompt,
          principalKind: "human",
          triggerKind: "subthread_report",
          sourceChildThreadId: params.childThread.id,
          clientRequestId: `subreport-${params.childThread.id}-${params.childTurnId}`.slice(
            0,
            120,
          ),
        });
        if (sent.queued && sent.queuedInputId) {
          this.#queuedSubthreadReportIds.add(sent.queuedInputId);
          this.#queuedSubthreadReportSourceChildIds.set(
            sent.queuedInputId,
            params.childThread.id,
          );
          if (this.#queuedSubthreadReportIds.size > 500) {
            const oldest = this.#queuedSubthreadReportIds.values().next().value;
            if (oldest) {
              this.#queuedSubthreadReportIds.delete(oldest);
              this.#queuedSubthreadReportSourceChildIds.delete(oldest);
            }
          }
        }
      } catch (err) {
        this.#reportedChildTurnIds.delete(dedupeKey);
        releaseReservedBudget();
        this.#hooks.onDiagnostic?.(
          `Failed to report subthread '${params.childThread.id}' completion to parent '${parentId}': ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    })();

    this.#backgroundSubthreadReports.add(task);
    void task.finally(() => {
      this.#backgroundSubthreadReports.delete(task);
    });
  }

  async setThreadLead(params: {
    readonly threadId: string;
    readonly isLead: boolean;
  }): Promise<{ readonly thread: ThreadSummary }> {
    if (typeof params.isLead !== "boolean") {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "isLead must be a boolean",
      );
    }
    return this.#enqueueThread(params.threadId, async () => {
      const thread = await this.#store.getThread(params.threadId);
      if (!thread) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Thread not found: ${params.threadId}`,
        );
      }
      await this.#assertThreadPrincipalAccess(
        thread.id,
        thread.workspaceConnectionId,
      );
      if (
        thread.parentThreadId !== null &&
        thread.parentThreadId !== undefined
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          "Child subthreads cannot be marked as Lead threads",
        );
      }
      const res = await this.#store.setThreadLead({
        threadId: params.threadId,
        isLead: params.isLead,
      });
      this.#emitThreadEvent(res.event);
      await this.#notifyWorkspaceThreadById(params.threadId);
      return { thread: res.thread };
    });
  }

  async setThreadResolution(params: {
    readonly threadId: string;
    readonly resolutionState: ThreadResolutionState;
    readonly outcome?: Partial<ChildOutcomeSummary>;
  }): Promise<{ readonly thread: ThreadSummary }> {
    if (
      params.resolutionState !== "open" &&
      params.resolutionState !== "resolved" &&
      params.resolutionState !== "reopened"
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        `Invalid resolutionState '${String(params.resolutionState)}'`,
      );
    }
    const updatedChild = await this.#enqueueThread(
      params.threadId,
      async () => {
        const thread = await this.#store.getThread(params.threadId);
        if (!thread) {
          throw new SidecarRpcError(
            "NOT_FOUND",
            `Thread not found: ${params.threadId}`,
          );
        }
        await this.#assertThreadPrincipalAccess(
          thread.id,
          thread.workspaceConnectionId,
        );
        const res = await this.#store.setThreadResolution({
          threadId: params.threadId,
          resolutionState: params.resolutionState,
          ...(params.outcome !== undefined ? { outcome: params.outcome } : {}),
        });
        this.#emitThreadEvent(res.event);
        await this.#notifyWorkspaceThreadById(params.threadId);
        return res.thread;
      },
    );

    if (
      updatedChild.parentThreadId &&
      (params.resolutionState === "resolved" ||
        params.resolutionState === "reopened" ||
        params.outcome !== undefined)
    ) {
      await this.#notifyParentOfChildResolution(updatedChild);
    }
    return { thread: updatedChild };
  }

  async #notifyParentOfChildResolution(child: ThreadSummary): Promise<void> {
    const parentId = child.parentThreadId;
    if (!parentId) return;
    const parent = await this.#store.getThread(parentId).catch(() => null);
    if (!parent) return;
    const parentEvent = await this.#store
      .appendThreadEvent({
        threadId: parent.id,
        kind: "thread_updated",
        payload: {
          thread: parent,
          reason: "metadata",
          childThreadId: child.id,
          childTitle: child.title,
          childResolutionState: child.resolutionState ?? "open",
          ...(child.childOutcome ? { childOutcome: child.childOutcome } : {}),
        },
      })
      .catch(() => null);
    if (parentEvent) {
      this.#emitThreadEvent(parentEvent);
    }
    this.#notifyWorkspaceThreadSummary(parent);
    if (
      child.resolutionState === "resolved" ||
      child.resolutionState === "reopened"
    ) {
      const childLabel =
        sanitizeNotificationText(child.title, 60) || "Subthread";
      const outcomeSummary = child.childOutcome?.summary
        ? sanitizeNotificationText(child.childOutcome.summary, 80)
        : "";
      const body =
        child.resolutionState === "resolved"
          ? outcomeSummary
            ? `${childLabel} resolved: ${outcomeSummary}`
            : `${childLabel} resolved.`
          : `${childLabel} reopened.`;
      await this.#emitThreadNotification({
        kind: child.resolutionState === "resolved" ? "completed" : "attention",
        thread: parent,
        body,
      });
    }
  }

  async spawnBatch(params: {
    readonly parentThreadId: string;
    readonly idempotencyKey: string;
    readonly specs: readonly SpawnChildThreadSpec[];
    readonly maxConcurrency?: number;
    readonly confirmEscalation: boolean;
  }): Promise<{
    readonly batch: DelegationBatch;
    readonly children: readonly CreateAndSendResult[];
  }> {
    if (this.#closed) {
      throw new Error("ThreadHost is closed");
    }
    if (params.confirmEscalation !== true) {
      throw new SidecarRpcError(
        "ESCALATION_CONFIRMATION_REQUIRED",
        "Explicit user confirmation is required to start a delegation batch",
      );
    }
    const parentThreadId =
      typeof params.parentThreadId === "string"
        ? params.parentThreadId.trim()
        : "";
    if (!parentThreadId) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "parentThreadId is required to spawn a delegation batch",
      );
    }
    const idempotencyKey =
      typeof params.idempotencyKey === "string"
        ? params.idempotencyKey.trim()
        : "";
    if (!idempotencyKey) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "idempotencyKey is required to spawn a delegation batch",
      );
    }
    if (!Array.isArray(params.specs) || params.specs.length === 0) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "specs must be a non-empty array",
      );
    }

    // Validate every child spec upfront before launching or persisting a batch
    const seenClientRequestIds = new Set<string>();
    for (let i = 0; i < params.specs.length; i++) {
      const spec = params.specs[i];
      if (!spec || typeof spec !== "object") {
        throw new SidecarRpcError(
          "INVALID_ARGUMENT",
          `Batch spec at index ${i} must be an object`,
        );
      }
      const reqId = assertSafePathSegment(
        spec.clientRequestId,
        "clientRequestId",
      );
      if (seenClientRequestIds.has(reqId)) {
        throw new SidecarRpcError(
          "INVALID_ARGUMENT",
          `Duplicate clientRequestId '${reqId}' in delegation batch`,
        );
      }
      seenClientRequestIds.add(reqId);
      if (typeof spec.title !== "string" || !spec.title.trim()) {
        throw new SidecarRpcError(
          "INVALID_ARGUMENT",
          `Batch spec '${reqId}' requires a non-empty title`,
        );
      }
      if (typeof spec.prompt !== "string" || !spec.prompt.trim()) {
        throw new SidecarRpcError(
          "INVALID_ARGUMENT",
          `Batch spec '${reqId}' requires a non-empty prompt`,
        );
      }
      if ((spec.localApprovalMode as string | undefined) === "full-access") {
        throw new SidecarRpcError(
          "POLICY_DENIED",
          `Child subthread '${reqId}' cannot use full-access approval mode`,
        );
      }
      if (
        spec.repositoryId &&
        Array.isArray(spec.referenceRepositoryIds) &&
        spec.referenceRepositoryIds.includes(spec.repositoryId)
      ) {
        throw new SidecarRpcError(
          "INVALID_ENVIRONMENT",
          `Batch spec '${reqId}' cannot attach primary repository as a reference repository`,
        );
      }
    }

    const parent = await this.#store.getThread(parentThreadId);
    if (!parent) {
      throw new SidecarRpcError(
        "NOT_FOUND",
        `Parent thread not found: ${parentThreadId}`,
      );
    }
    await this.#assertThreadPrincipalAccess(
      parent.id,
      parent.workspaceConnectionId,
    );
    if (parent.parentThreadId !== null && parent.parentThreadId !== undefined) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "Cannot spawn a delegation batch under a child subthread (maximum 1 level of nesting)",
      );
    }

    const conn = await this.#requireActiveDraftConnection(
      parent.workspaceConnectionId,
    );
    if (this.#connectionRegistry && conn.status !== "connected") {
      throw new SidecarRpcError(
        "UNAUTHENTICATED",
        `Workspace connection '${parent.workspaceConnectionId}' is ${conn.status}`,
      );
    }
    const parentBinding = await this.#store.getThreadWorkspaceBinding(
      parent.id,
      parent.workspaceConnectionId,
    );
    if (parentBinding && parentBinding.memberId !== conn.memberId) {
      throw new SidecarRpcError(
        "PRINCIPAL_MISMATCH",
        "Parent thread belongs to a different workspace member",
      );
    }

    const rawMaxConcurrency = params.maxConcurrency ?? 2;
    const maxConcurrency =
      typeof rawMaxConcurrency === "number" && Number.isFinite(rawMaxConcurrency)
        ? Math.max(1, Math.min(4, Math.floor(rawMaxConcurrency)))
        : 2;

    const normalizedBatchEntries: Array<{
      readonly normalizedSpec: SpawnChildThreadSpec;
      readonly environmentSelection: DraftEnvironmentSelection;
      readonly effectiveApprovalMode?: LocalApprovalMode | undefined;
    }> = [];
    for (const rawSpec of params.specs) {
      normalizedBatchEntries.push(
        await this.#normalizeSpawnChildSpec({
          parent,
          conn,
          spec: rawSpec,
        }),
      );
    }
    const normalizedBatchSpecs = normalizedBatchEntries.map(
      (entry) => entry.normalizedSpec,
    );

    const batchChainKey = `${parent.id}:${parent.workspaceConnectionId}:${conn.memberId}:${idempotencyKey}`;
    const prevChain =
      this.#spawnBatchChains.get(batchChainKey) ?? Promise.resolve();
    const runBatch = prevChain
      .catch(() => {})
      .then(async (): Promise<{
        readonly batch: DelegationBatch;
        readonly children: readonly CreateAndSendResult[];
      }> => {
        const specsHash = createHash("sha256")
          .update(JSON.stringify(normalizedBatchSpecs), "utf8")
          .digest("hex");
        const { batch, existing, conflict } =
          await this.#store.createOrGetDelegationBatch({
            parentThreadId: parent.id,
            workspaceConnectionId: parent.workspaceConnectionId,
            memberId: conn.memberId,
            idempotencyKey,
            status: "launching",
            maxConcurrency,
            specsHash,
            childSpecs: normalizedBatchSpecs,
          });

        if (conflict) {
          throw new SidecarRpcError(
            "CONFLICT",
            `Delegation batch idempotencyKey '${idempotencyKey}' was already used with different specs`,
          );
        }

        if (existing) {
          const children: CreateAndSendResult[] = [];
          for (const childId of batch.childThreadIds) {
            const snapshot = await this.#store
              .getThreadSnapshot(childId)
              .catch(() => null);
            if (!snapshot) continue;
            await this.#assertThreadPrincipalAccess(
              childId,
              snapshot.thread.workspaceConnectionId,
            );
            const firstTurn = snapshot.turns[0] ?? null;
            const acceptedPage = await this.#store
              .listThreadEventsAfter(childId, 0, 10)
              .catch(() => ({
                events: [] as ThreadEvent[],
                hasMore: false,
                nextAfterSeq: 0,
                minSeq: 0,
                maxSeq: 0,
              }));
            const acceptedEv = acceptedPage.events.find(
              (e) => e.kind === "turn_accepted",
            );
            children.push({
              thread: snapshot.thread,
              snapshot,
              sendResult: {
                threadId: childId,
                turnId: firstTurn?.id ?? null,
                acceptedSeq: acceptedEv?.seq ?? snapshot.lastSeq,
                queued: false,
              },
              idempotentHit: true,
            });
          }
          return { batch, children };
        }

        const specCheckoutPaths = new Map<string, string[]>();
        for (const entry of normalizedBatchEntries) {
          const { normalizedSpec: spec, environmentSelection } = entry;
          if (!environmentSelection.worktree && environmentSelection.mode === "repos") {
            const repoIds =
              environmentSelection.writableRepositoryIds &&
              environmentSelection.writableRepositoryIds.length > 0
                ? environmentSelection.writableRepositoryIds
                : environmentSelection.primaryRepositoryId
                  ? [environmentSelection.primaryRepositoryId]
                  : [];
            const paths: string[] = [];
            for (const repoId of repoIds) {
              try {
                const resolved = await this.#resolveRepositoryCheckoutForPrincipal({
                  workspaceConnectionId: parent.workspaceConnectionId,
                  memberId: conn.memberId,
                  repositoryId: repoId,
                });
                paths.push(resolved.canonicalPath);
              } catch {
                // Validation / missing repo fails per-spec cleanly during launch
              }
            }
            if (paths.length > 0) {
              specCheckoutPaths.set(spec.clientRequestId, paths);
            }
          }
        }

        const batchLaunchLeases = new CheckoutLeaseManager();
        const withRepoSerialization = async <T>(
          checkoutPaths: readonly string[],
          fn: () => Promise<T>,
        ): Promise<T> => {
          if (checkoutPaths.length === 0) return fn();
          const release = await batchLaunchLeases.acquire(checkoutPaths);
          try {
            return await fn();
          } finally {
            release();
          }
        };

        let activeSlots = 0;
        const slotWaiters: Array<() => void> = [];
        const withConcurrencySlot = async <T>(
          fn: () => Promise<T>,
        ): Promise<T> => {
          if (activeSlots >= maxConcurrency) {
            await new Promise<void>((resolve) => slotWaiters.push(resolve));
          }
          activeSlots += 1;
          try {
            return await fn();
          } finally {
            activeSlots -= 1;
            const nextWaiter = slotWaiters.shift();
            if (nextWaiter) nextWaiter();
          }
        };

        const settled = await Promise.allSettled(
          normalizedBatchEntries.map((entry) => {
            const spec = entry.normalizedSpec;
            const checkoutPaths =
              specCheckoutPaths.get(spec.clientRequestId) ?? [];
            return withRepoSerialization(checkoutPaths, () =>
              withConcurrencySlot(async () => {
                try {
                  const res = await this.#spawnChildThread({
                    parent,
                    conn,
                    spec,
                    deferTurnLaunch: true,
                    preNormalized: {
                      environmentSelection: entry.environmentSelection,
                      effectiveApprovalMode: entry.effectiveApprovalMode,
                    },
                  });
                  await this.#store.updateDelegationBatch({
                    id: batch.id,
                    addChildThreadId: res.thread.id,
                    perChildStatusPatch: {
                      [spec.clientRequestId]: {
                        status: "launched",
                        threadId: res.thread.id,
                      },
                    },
                  });
                  return { spec, res };
                } catch (err) {
                  const errorCode =
                    err instanceof SidecarRpcError || err instanceof PolicyError
                      ? err.code
                      : "SPAWN_FAILED";
                  const errorMessage =
                    err instanceof Error ? err.message : String(err);
                  await this.#store.updateDelegationBatch({
                    id: batch.id,
                    perChildStatusPatch: {
                      [spec.clientRequestId]: {
                        status: "failed",
                        errorCode,
                        errorMessage,
                      },
                    },
                  });
                  throw err;
                }
              }),
            );
          }),
        );

        const children: CreateAndSendResult[] = [];
        const childThreadIds: string[] = [];
        const launchedEntries: Array<{
          readonly spec: SpawnChildThreadSpec;
          readonly res: CreateAndSendResult;
          readonly checkoutPaths: readonly string[];
        }> = [];
        let spawnFailureCount = 0;
        for (const outcome of settled) {
          if (outcome.status === "fulfilled") {
            children.push(outcome.value.res);
            childThreadIds.push(outcome.value.res.thread.id);
            launchedEntries.push({
              spec: outcome.value.spec,
              res: outcome.value.res,
              checkoutPaths:
                specCheckoutPaths.get(outcome.value.spec.clientRequestId) ?? [],
            });
          } else {
            spawnFailureCount += 1;
          }
        }

        if (launchedEntries.length === 0) {
          const failedBatch = await this.#store.updateDelegationBatch({
            id: batch.id,
            status: "failed",
            childThreadIds: [],
          });
          return { batch: failedBatch, children };
        }

        const currentBatch =
          (await this.#store.listDelegationBatches(parent.id)).find(
            (b) => b.id === batch.id,
          ) ?? {
            ...batch,
            status: "launching" as const,
            childThreadIds,
          };

        const worker = (async () => {
          const bgTurnLeases = new CheckoutLeaseManager();
          const withBgRepoSer = async <T>(
            checkoutPaths: readonly string[],
            fn: () => Promise<T>,
          ): Promise<T> => {
            if (checkoutPaths.length === 0) return fn();
            const release = await bgTurnLeases.acquire(checkoutPaths);
            try {
              return await fn();
            } finally {
              release();
            }
          };

          let bgActiveSlots = 0;
          const bgSlotWaiters: Array<() => void> = [];
          const withBgSlot = async <T>(fn: () => Promise<T>): Promise<T> => {
            if (bgActiveSlots >= maxConcurrency) {
              await new Promise<void>((resolve) => bgSlotWaiters.push(resolve));
            }
            bgActiveSlots += 1;
            try {
              return await fn();
            } finally {
              bgActiveSlots -= 1;
              const nextWaiter = bgSlotWaiters.shift();
              if (nextWaiter) nextWaiter();
            }
          };

          let succeededCount = 0;
          let turnFailureCount = 0;

          await Promise.allSettled(
            launchedEntries.map(({ spec, res, checkoutPaths }) =>
              withBgRepoSer(checkoutPaths, () =>
                withBgSlot(async () => {
                  const turnId = res.sendResult.turnId;
                  const starter = turnId
                    ? this.#deferredTurnLaunches.get(turnId)
                    : undefined;
                  if (turnId) {
                    this.#deferredTurnLaunches.delete(turnId);
                  }
                  starter?.();
                  if (turnId) {
                    await this.#waitForTurnInactive(turnId);
                  }
                  const finalSnap = await this.#store
                    .getThreadSnapshot(res.thread.id)
                    .catch(() => null);
                  const finalTurn = finalSnap?.turns[0];
                  const isSuccess = finalTurn?.status === "completed";
                  if (isSuccess) {
                    succeededCount += 1;
                  } else {
                    turnFailureCount += 1;
                  }
                  await this.#store
                    .updateDelegationBatch({
                      id: batch.id,
                      perChildStatusPatch: {
                        [spec.clientRequestId]: {
                          status: isSuccess ? "completed" : "failed",
                          threadId: res.thread.id,
                          ...(!isSuccess && finalTurn?.errorCode
                            ? { errorCode: finalTurn.errorCode }
                            : {}),
                          ...(!isSuccess && finalTurn?.errorMessage
                            ? { errorMessage: finalTurn.errorMessage }
                            : {}),
                        },
                      },
                    })
                    .catch(() => {});
                }),
              ),
            ),
          );

          const totalFailures = spawnFailureCount + turnFailureCount;
          const finalStatus: DelegationBatch["status"] =
            totalFailures === 0 && succeededCount === params.specs.length
              ? "completed"
              : succeededCount === 0
                ? "failed"
                : "partial";

          const updatedBatch = await this.#store
            .updateDelegationBatch({
              id: batch.id,
              status: finalStatus,
              childThreadIds,
            })
            .catch(() => null);

          const refreshedParent = await this.#store
            .getThread(parent.id)
            .catch(() => parent);
          if (refreshedParent && updatedBatch) {
            const batchEv = await this.#store
              .appendThreadEvent({
                threadId: parent.id,
                kind: "thread_updated",
                payload: {
                  thread: refreshedParent,
                  reason: "metadata",
                  delegationBatchId: updatedBatch.id,
                  delegationBatchStatus: updatedBatch.status,
                  childThreadIds,
                },
              })
              .catch(() => null);
            if (batchEv) {
              this.#emitThreadEvent(batchEv);
            }
            this.#notifyWorkspaceThreadSummary(refreshedParent);
          }
        })().finally(() => {
          if (this.#backgroundBatches.get(batch.id) === worker) {
            this.#backgroundBatches.delete(batch.id);
          }
        });
        this.#backgroundBatches.set(batch.id, worker);

        return { batch: currentBatch, children };
      });

    this.#spawnBatchChains.set(batchChainKey, runBatch);
    try {
      return await runBatch;
    } finally {
      if (this.#spawnBatchChains.get(batchChainKey) === runBatch) {
        this.#spawnBatchChains.delete(batchChainKey);
      }
    }
  }

  async waitForBatchSettled(batchId: string): Promise<void> {
    const p = this.#backgroundBatches.get(batchId);
    if (p) {
      await p;
    }
  }

  async listChildren(params: {
    readonly parentThreadId: string;
    readonly includeArchived?: boolean;
  }): Promise<{ readonly children: readonly ThreadSummary[] }> {
    const parent = await this.#store.getThread(params.parentThreadId);
    if (!parent) {
      throw new SidecarRpcError(
        "NOT_FOUND",
        `Parent thread not found: ${params.parentThreadId}`,
      );
    }
    await this.#assertThreadPrincipalAccess(
      parent.id,
      parent.workspaceConnectionId,
    );
    const children = await this.#store.listChildThreads({
      parentThreadId: params.parentThreadId,
      ...(params.includeArchived !== undefined
        ? { includeArchived: params.includeArchived }
        : {}),
    });
    return { children };
  }

  async #createThreadRecordAndLaunchFirstTurn(args: {
    readonly input: CreateAndSendInput;
    readonly conn: WorkspaceConnection;
    readonly clientRequestId: string;
    readonly parentThreadId: string | null;
    readonly linkedRecords?: readonly {
      readonly workspaceId: string;
      readonly module: string;
      readonly entity: string;
      readonly recordId: string;
      readonly label: string;
      readonly linkRole: "primary" | "linked";
    }[];
    readonly clearComposeDraft: boolean;
    readonly updateComposerDefaults: boolean;
    readonly deferTurnLaunch?: boolean;
    readonly extraEnvironmentConfig?: Readonly<Record<string, unknown>>;
    readonly capabilityProfileCeiling?: CapabilityProfile;
    readonly skipLeasePaths?: ReadonlySet<string>;
    readonly signal?: AbortSignal;
    readonly parentTurnId?: string;
    readonly triggerKind?: string;
  }): Promise<CreateAndSendResult> {
    const {
      input: params,
      conn,
      clientRequestId,
      parentThreadId,
      linkedRecords,
      clearComposeDraft,
      updateComposerDefaults,
      deferTurnLaunch,
      extraEnvironmentConfig,
      capabilityProfileCeiling,
      skipLeasePaths,
      signal,
      parentTurnId,
      triggerKind = "user_message",
    } = args;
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
      if ((existing.parentThreadId ?? null) !== parentThreadId) {
        throw new SidecarRpcError(
          "CONFLICT",
          `clientRequestId '${clientRequestId}' is already bound to a different parentThreadId`,
        );
      }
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

    const grantedFolders = this.#getGrantedFoldersForPrincipal(
      params.workspaceConnectionId,
      conn.memberId,
    );
    const selectedEnv = await this.#resolveCanonicalEnvironment({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      environmentKind: params.environmentKind,
      capabilityProfile: params.capabilityProfile,
      localApprovalMode: params.localApprovalMode,
      executionPolicy: params.executionPolicy,
      environmentConfig: params.environmentConfig,
      environmentSelection: params.environmentSelection,
    });
    const providerId = params.providerId ?? this.#defaultProviderId;
    const resolvedEnv = await this.#validateAndResolveThreadEnvironment({
      mode: "create",
      providerId,
      environmentKind: selectedEnv.environmentKind,
      capabilityProfile: selectedEnv.capabilityProfile,
      localApprovalMode: selectedEnv.localApprovalMode,
      executionPolicy: params.executionPolicy,
      hasReferenceRepos: selectedEnv.referenceRoots.length > 0,
      scatteredMultiRootCount: selectedEnv.writableRoots.length,
      namedEnvironment: selectedEnv.resolvedEnvironment,
      confirmEscalation: params.confirmEscalation,
    });
    if (
      capabilityProfileCeiling &&
      CAPABILITY_PROFILE_RANK[resolvedEnv.capabilityProfile] >
        CAPABILITY_PROFILE_RANK[capabilityProfileCeiling]
    ) {
      throw new SidecarRpcError(
        "POLICY_DENIED",
        `Requested capabilityProfile '${resolvedEnv.capabilityProfile}' exceeds parent ceiling '${capabilityProfileCeiling}'`,
      );
    }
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
      baseCommitSha: string | null;
      repositoryId?: string | undefined;
    } | null = null;
    let createdBundleId: string | null = null;
    let bundleMembers:
      | readonly {
          readonly memberId: string;
          readonly repositoryId: string | null;
          readonly checkoutId: string | null;
          readonly repoRootPath: string;
          readonly worktreePath: string;
          readonly branchName: string | null;
          readonly baseRef: string | null;
        }[]
      | undefined;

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
      if (createdBundleId) {
        const bid = createdBundleId;
        createdBundleId = null;
        await this.#rollbackWorktreeBundle(
          bid,
          grantedFolders,
          undefined,
          skipLeasePaths,
        ).catch(() => {});
      }
      if (createdWorktreeInfo) {
        const wt = createdWorktreeInfo;
        createdWorktreeInfo = null;
        await this.#rollbackSingleCreatedWorktree({
          threadId,
          repoRoot: wt.repoRoot,
          worktreePath: wt.worktreePath,
          branchName: wt.branchName,
          baseCommitSha: wt.baseCommitSha,
          repositoryId: wt.repositoryId,
          grantedFolders,
        });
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
      if (this.#isParentTurnAborted(parentTurnId, signal)) {
        throw new SidecarRpcError("ABORTED", "Parent turn was interrupted");
      }
      const prepared = await this.#prepareThreadEnvironmentConfig({
        threadId,
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: conn.memberId,
        capabilityProfile: resolvedEnv.capabilityProfile,
        environmentKind: resolvedEnv.environmentKind,
        providerId,
        model: params.model,
        environmentConfig: selectedEnv.environmentConfig,
        grantedFolders,
        zeroPrimary: selectedEnv.zeroPrimary,
        writableRoots: selectedEnv.writableRoots,
        referenceRoots: selectedEnv.referenceRoots,
        promptText: params.text,
        title: params.title,
        ...(skipLeasePaths ? { skipLeasePaths } : {}),
        ...(signal ? { signal } : {}),
      });
      envConfig = extraEnvironmentConfig
        ? { ...prepared.envConfig, ...extraEnvironmentConfig }
        : prepared.envConfig;
      createdWorktreeInfo = prepared.createdWorktreeInfo;
      createdBundleId = prepared.createdBundleId;
      bundleMembers = prepared.bundleMembers;
      if (
        resolvedEnv.environmentKind === "git-worktree" &&
        typeof envConfig["cwd"] === "string" &&
        selectedEnv.referenceRoots.length > 0
      ) {
        const wtPaths = [
          String(envConfig["cwd"]),
          ...(bundleMembers ?? []).flatMap((m) => [
            m.worktreePath,
            m.repoRootPath,
          ]),
        ];
        for (const wtPath of wtPaths) {
          for (const ref of selectedEnv.referenceRoots) {
            if (
              isPathContainedWithin(wtPath, ref.canonicalPath) ||
              isPathContainedWithin(ref.canonicalPath, wtPath)
            ) {
              throw new SidecarRpcError(
                "INVALID_ENVIRONMENT",
                "Worktree path cannot overlap an attached reference repository",
              );
            }
          }
        }
      }
    } catch (err) {
      await cleanupCreatedResources();
      throw err;
    }

    const environmentRoots = this.#buildEnvironmentRootsInput({
      environmentKind: resolvedEnv.environmentKind,
      capabilityProfile: resolvedEnv.capabilityProfile,
      envConfig,
      primaryRepositoryId: selectedEnv.primaryRepositoryId,
      primaryCheckoutId: selectedEnv.primaryCheckoutId,
      writableRoots: selectedEnv.writableRoots,
      nestedRoots: selectedEnv.nestedRoots,
      referenceRoots: selectedEnv.referenceRoots,
      ...(bundleMembers ? { bundleMembers } : {}),
      zeroPrimary: selectedEnv.zeroPrimary,
    });

    this.#threadConnections.set(threadId, params.workspaceConnectionId);

    return this.#enqueueThread(threadId, async () => {
      if (this.#isParentTurnAborted(parentTurnId, signal)) {
        await cleanupCreatedResources();
        throw new SidecarRpcError("ABORTED", "Parent turn was interrupted");
      }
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
          parentThreadId,
          primaryRepositoryId: selectedEnv.primaryRepositoryId,
          ...(createdBundleId ? { worktreeBundleId: createdBundleId } : {}),
          ...(selectedEnv.resolvedSelection !== null
            ? { environmentSelection: selectedEnv.resolvedSelection }
            : {}),
          environmentRoots,
          ...(linkedRecords && linkedRecords.length > 0
            ? { linkedRecords }
            : {}),
          connection: conn,
          memberId: conn.memberId,
          ...(params.draftId ? { draftId: params.draftId } : {}),
          clearComposeDraft,
          text: params.text,
          attachments: promotedAttachments,
          providerSessionId: null,
          principalKind: "human",
          triggerKind,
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

      // Bundle activation already committed atomically inside createThreadAndAcceptTurn.
      createdBundleId = null;
      createdWorktreeInfo = null;

      if (clearComposeDraft && params.draftId) {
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

      if (updateComposerDefaults) {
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
              : resolvedEnv.environmentKind === "granted-folder" &&
                  !selectedEnv.zeroPrimary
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
            ...(params.environmentSelection !== undefined
              ? {
                  environmentSelection:
                    resolvedEnv.environmentKind === "workspace-only"
                      ? null
                      : params.environmentSelection,
                }
              : resolvedEnv.environmentKind === "workspace-only"
                ? { environmentSelection: null }
                : {}),
          });
        } catch {
          // Best-effort defaults update
        }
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
      await this.#notifyWorkspaceThreadById(created.thread.id);

      if (
        !deferTurnLaunch &&
        this.#isParentTurnAborted(parentTurnId, signal)
      ) {
        await this.#terminalizeTurn({
          threadId: created.thread.id,
          turnId: created.turn.id,
          status: "interrupted",
          reason: "parent_interrupted",
          errorMessage: "Parent turn was interrupted before child launched",
          dispatchNextQueued: false,
        }).catch(() => {});
        throw new SidecarRpcError("ABORTED", "Parent turn was interrupted");
      }

      const resolvedModel =
        params.model !== undefined ? params.model : snapshot.thread.model;
      const resolvedEffort =
        params.effort !== undefined
          ? params.effort
          : (snapshot.thread.effort ?? null);
      const launchTurn = () => {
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
          triggerKind,
          memberId: conn.memberId,
          connectionGeneration: conn.generation,
          abortController,
        });
      };
      if (deferTurnLaunch) {
        this.#deferredTurnLaunches.set(created.turn.id, launchTurn);
      } else {
        launchTurn();
      }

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

  #validateDraftLinkedRecords(raw: unknown): DraftLinkedRecord[] {
    if (!Array.isArray(raw)) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "linkedRecords must be an array",
      );
    }
    if (raw.length > 20) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "Too many linkedRecords (max 20)",
      );
    }
    const out: DraftLinkedRecord[] = [];
    for (const item of raw) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        throw new SidecarRpcError(
          "INVALID_ARGUMENT",
          "Each linkedRecord must be an object",
        );
      }
      const obj = item as Record<string, unknown>;
      const module =
        typeof obj["module"] === "string" ? obj["module"].trim() : "";
      const entity =
        typeof obj["entity"] === "string" ? obj["entity"].trim() : "";
      const recordId =
        typeof obj["recordId"] === "string" ? obj["recordId"].trim() : "";
      const label =
        typeof obj["label"] === "string" ? obj["label"].trim() : "";
      const linkRole = obj["linkRole"];
      if (
        !module ||
        module.length > 80 ||
        !entity ||
        entity.length > 80 ||
        !recordId ||
        recordId.length > 200 ||
        !label ||
        label.length > 300 ||
        (linkRole !== "primary" && linkRole !== "linked")
      ) {
        throw new SidecarRpcError(
          "INVALID_ARGUMENT",
          "linkedRecord requires valid module, entity, recordId, label, and linkRole ('primary' | 'linked')",
        );
      }
      out.push({ module, entity, recordId, label, linkRole });
    }
    return out;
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
    readonly environmentSelection?: DraftEnvironmentSelection | null;
    readonly linkedRecords?: readonly DraftLinkedRecord[] | null;
    readonly fromProjectDefault?: boolean;
  }): Promise<{ readonly draft: ComposeDraftState }> {
    await this.#ensureGrantPinsHydrated();
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const safeDraftId = assertSafePathSegment(params.draftId, "draftId");
    if (
      params.fromProjectDefault !== undefined &&
      typeof params.fromProjectDefault !== "boolean"
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "fromProjectDefault must be a boolean",
      );
    }
    const validatedLinkedRecords =
      params.linkedRecords === undefined
        ? undefined
        : params.linkedRecords === null
          ? null
          : this.#validateDraftLinkedRecords(params.linkedRecords);
    let resolvedEnvKind = params.environmentKind;
    let resolvedFolderPath = params.folderPath;
    let resolvedUseWorktree = params.useWorktree;
    if (params.environmentSelection !== undefined) {
      const sel = params.environmentSelection;
      if (sel && sel.mode === "repos" && sel.primaryRepositoryId) {
        if (resolvedFolderPath === undefined) {
          const resolved = await this.#resolveRepositoryCheckoutForPrincipal({
            workspaceConnectionId: params.workspaceConnectionId,
            memberId: conn.memberId,
            repositoryId: sel.primaryRepositoryId,
          });
          resolvedFolderPath = resolved.canonicalPath;
        }
        if (resolvedEnvKind === undefined) {
          resolvedEnvKind = sel.worktree ? "git-worktree" : "granted-folder";
        }
        if (resolvedUseWorktree === undefined) {
          resolvedUseWorktree = sel.worktree;
        }
      } else if (
        sel &&
        sel.mode === "repos" &&
        !sel.primaryRepositoryId &&
        sel.referenceRepositoryIds.length > 0
      ) {
        if (resolvedEnvKind === undefined) {
          resolvedEnvKind = "granted-folder";
        }
        if (resolvedFolderPath === undefined) {
          resolvedFolderPath = null;
        }
        if (resolvedUseWorktree === undefined) {
          resolvedUseWorktree = false;
        }
      } else if (sel && sel.mode === "workspace") {
        if (resolvedEnvKind === undefined) {
          resolvedEnvKind = "workspace-only";
        }
        if (resolvedFolderPath === undefined) {
          resolvedFolderPath = null;
        }
        if (resolvedUseWorktree === undefined) {
          resolvedUseWorktree = false;
        }
      }
    }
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
      ...(resolvedEnvKind !== undefined
        ? { environmentKind: resolvedEnvKind }
        : {}),
      ...(resolvedFolderPath !== undefined
        ? { folderPath: resolvedFolderPath }
        : {}),
      ...(resolvedUseWorktree !== undefined
        ? { useWorktree: resolvedUseWorktree }
        : {}),
      ...(params.localApprovalMode !== undefined
        ? { localApprovalMode: params.localApprovalMode }
        : {}),
      ...(params.environmentSelection !== undefined
        ? { environmentSelection: params.environmentSelection }
        : {}),
      ...(validatedLinkedRecords !== undefined
        ? { linkedRecords: validatedLinkedRecords }
        : {}),
      ...(params.fromProjectDefault !== undefined
        ? { fromProjectDefault: params.fromProjectDefault }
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
    await this.#ensureGrantPinsHydrated();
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
    await this.#ensureGrantPinsHydrated();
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
    await this.#ensureGrantPinsHydrated();
    const conn = await this.#requireActiveDraftConnection(workspaceConnectionId);
    const grantedFolders = this.#getGrantedFoldersForPrincipal(
      workspaceConnectionId,
      conn.memberId,
    );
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
          environmentSelection: null,
          updatedAt: new Date().toISOString(),
        },
      };
    }

    if (
      stored.environmentSelection?.mode === "repos" &&
      stored.environmentSelection.primaryRepositoryId
    ) {
      try {
        const resolved = await this.#resolveRepositoryCheckoutForPrincipal({
          workspaceConnectionId,
          memberId: conn.memberId,
          repositoryId: stored.environmentSelection.primaryRepositoryId,
        });
        if (!fs.statSync(resolved.canonicalPath).isDirectory()) {
          throw new Error("Remembered repository checkout is no longer a directory");
        }
        return {
          defaults: {
            ...stored,
            folderPath: resolved.canonicalPath,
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
            environmentSelection: null,
            folderStaleReason:
              err instanceof Error ? err.message : String(err),
          },
        };
      }
    }

    if (stored.folderPath) {
      try {
        const grantPins = this.#getGrantPinsForPrincipal(
          workspaceConnectionId,
          conn.memberId,
        );
        const verified = this.#assertGrantedWithPins(
          stored.folderPath,
          grantedFolders,
          grantPins,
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
            environmentSelection: null,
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
    readonly environmentSelection?: DraftEnvironmentSelection | null;
  }): Promise<{ readonly defaults: RememberedComposerDefaults }> {
    await this.#ensureGrantPinsHydrated();
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const grantedFolders = this.#getGrantedFoldersForPrincipal(
      params.workspaceConnectionId,
      conn.memberId,
    );
    let resolvedEnvKind = params.environmentKind;
    let resolvedPreferWorktree = params.preferWorktree;
    let verifiedFolderPath = params.folderPath;

    if (params.environmentSelection !== undefined) {
      const sel = params.environmentSelection;
      if (sel && sel.mode === "repos" && sel.primaryRepositoryId) {
        if (verifiedFolderPath === undefined) {
          const resolved = await this.#resolveRepositoryCheckoutForPrincipal({
            workspaceConnectionId: params.workspaceConnectionId,
            memberId: conn.memberId,
            repositoryId: sel.primaryRepositoryId,
          });
          verifiedFolderPath = resolved.canonicalPath;
        }
        if (resolvedEnvKind === undefined) {
          resolvedEnvKind = sel.worktree ? "git-worktree" : "granted-folder";
        }
        if (resolvedPreferWorktree === undefined) {
          resolvedPreferWorktree = sel.worktree;
        }
      } else if (sel && sel.mode === "workspace") {
        if (resolvedEnvKind === undefined) {
          resolvedEnvKind = "workspace-only";
        }
        if (verifiedFolderPath === undefined) {
          verifiedFolderPath = null;
        }
        if (resolvedPreferWorktree === undefined) {
          resolvedPreferWorktree = false;
        }
      }
    }

    if (typeof verifiedFolderPath === "string" && verifiedFolderPath.trim()) {
      const grantPins = this.#getGrantPinsForPrincipal(
        params.workspaceConnectionId,
        conn.memberId,
      );
      verifiedFolderPath = this.#assertGrantedWithPins(
        verifiedFolderPath,
        grantedFolders,
        grantPins,
      );
    } else if (typeof verifiedFolderPath === "string") {
      verifiedFolderPath = null;
    }

    const shouldUpdateApprovalMode =
      resolvedEnvKind === "workspace-only" ||
      params.localApprovalMode !== undefined ||
      params.autoAcceptEditsOptIn !== undefined;
    let safeMode: "standard" | "accept-edits" | undefined;
    if (shouldUpdateApprovalMode) {
      if (resolvedEnvKind === "workspace-only") {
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
      ...(resolvedEnvKind !== undefined
        ? { environmentKind: resolvedEnvKind }
        : {}),
      ...(verifiedFolderPath !== undefined
        ? { folderPath: verifiedFolderPath }
        : {}),
      ...(resolvedPreferWorktree !== undefined
        ? { preferWorktree: resolvedPreferWorktree }
        : {}),
      ...(safeMode !== undefined ? { localApprovalMode: safeMode } : {}),
      ...(resolvedEnvKind === "workspace-only"
        ? { autoAcceptEditsOptIn: false }
        : params.autoAcceptEditsOptIn !== undefined
          ? { autoAcceptEditsOptIn: params.autoAcceptEditsOptIn }
          : {}),
      ...(params.environmentSelection !== undefined
        ? { environmentSelection: params.environmentSelection }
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
        } else {
          // Dekker ordering: mark removing BEFORE checking active readers so
          // concurrent read-only child admissions either see the flag or are observed here.
          this.#worktreeRemovingParents.add(threadId);
          try {
            const hasActiveReadOnlyReader =
              await this.#hasActiveReadOnlyChildReaders(threadId);
            if (hasActiveReadOnlyReader) {
              worktreeRemovalSkippedReason = "active_child_reader";
            } else {
              await this.#closeIdleReadOnlyChildSessions(threadId);
              const threadGrantedFolders =
                await this.#getGrantedFoldersForThread(snap.thread);
          const archiveMemberId = await this.#resolveWorkspaceMemberId(
            snap.thread.workspaceConnectionId,
            threadId,
          );
          const activeRev = await this.#store
            .getActiveEnvironmentRevision(threadId)
            .catch(() => null);
          // Derive bundle identity strictly from committed revision & owned bundle rows
          // (never trust caller-supplied environmentConfig.worktreeBundleId).
          const activeBundleId = activeRev?.worktreeBundleId ?? null;
          const allThreadBundles = (
            await this.#store
              .listManagedWorktreeBundles({ threadId })
              .catch(() => [] as ManagedWorktreeBundle[])
          ).filter(
            (b) =>
              b.threadId === threadId &&
              b.workspaceConnectionId === snap.thread.workspaceConnectionId &&
              normalizeGrantMemberId(b.memberId) ===
                normalizeGrantMemberId(archiveMemberId) &&
              b.status !== "removed",
          );

          if (
            snap.thread.environmentKind === "git-worktree" &&
            !snap.thread.environmentConfig["worktreeRemovedAt"] &&
            activeBundleId
          ) {
            const bundle = await this.#getOwnedWorktreeBundle({
              thread: snap.thread,
              memberId: archiveMemberId,
              bundleId: activeBundleId,
            });
            if (bundle) {
              if (bundle.status === "failed" || bundle.status === "removing") {
                worktreeRemovalSkippedReason = "bundle_in_failed_state";
              } else if (bundle.status === "active") {
                const inspection = await this.#inspectWorktreeBundle(
                  bundle,
                  threadGrantedFolders,
                );
                worktreeInspection = inspection;
                if (!inspection.safeToRemove) {
                  worktreeRemovalSkippedReason = "dirty_or_unmerged";
                } else {
                  await this.#removeWorktreeBundle({
                    bundle,
                    grantedFolders: threadGrantedFolders,
                    force: false,
                  });
                  const activeSess = this.#sessionsByThread.get(threadId);
                  if (activeSess) {
                    this.#sessionsByThread.delete(threadId);
                    await this.#closeActiveSession(activeSess, "manual");
                  }
                  const removedAt = new Date().toISOString();
                  const updatedEnv = {
                    ...snap.thread.environmentConfig,
                    worktreeRemovedAt: removedAt,
                  };
                  const preservedRoots =
                    this.#preserveExplicitEnvironmentRootsWithWorktreeRemoved(
                      snap.thread.environmentRoots ?? [],
                      removedAt,
                    );
                  const primaryRepoId =
                    (snap.thread.environmentRoots ?? []).find(
                      (r) => r.role === "primary",
                    )?.repositoryId ??
                    (typeof snap.thread.environmentConfig["repositoryId"] ===
                    "string"
                      ? snap.thread.environmentConfig["repositoryId"]
                      : null);
                  const envRes = await this.#store.updateThreadEnvironment({
                    threadId,
                    executionPolicy: snap.thread.executionPolicy,
                    environmentKind: snap.thread.environmentKind,
                    environmentConfig: updatedEnv,
                    primaryRepositoryId: primaryRepoId,
                    worktreeBundleId: activeBundleId,
                    ...(activeRev?.selection
                      ? { environmentSelection: activeRev.selection }
                      : {}),
                    environmentRoots: preservedRoots,
                  });
                  this.#emitThreadEvent(envRes.event);
                }
              }
            }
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
            const repositoryId =
              typeof snap.thread.environmentConfig["repositoryId"] ===
                "string" && snap.thread.environmentConfig["repositoryId"].trim()
                ? snap.thread.environmentConfig["repositoryId"].trim()
                : undefined;
            if (wtPath && repoDir) {
              const isManagedSingle =
                snap.thread.environmentConfig["managedWorktree"] === true;
              const releaseWtLease = isManagedSingle
                ? () => {}
                : await this.#acquireCheckoutLeases([
                    this.#resolveCanonicalComparablePath(wtPath),
                  ]);
              try {
                const inspection = await inspectGrantedWorktree({
                  repoDir,
                  worktreePath: wtPath,
                  appDataDir: this.#appDataDir,
                  threadId,
                  ...(repositoryId ? { repositoryId } : {}),
                  grantedFolders: threadGrantedFolders,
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
                    ...(repositoryId ? { repositoryId } : {}),
                    grantedFolders: threadGrantedFolders,
                    force: false,
                  });
                  const activeSess = this.#sessionsByThread.get(threadId);
                  if (activeSess) {
                    this.#sessionsByThread.delete(threadId);
                    await this.#closeActiveSession(activeSess, "manual");
                  }
                  const removedAt = new Date().toISOString();
                  const updatedEnv = {
                    ...snap.thread.environmentConfig,
                    worktreeRemovedAt: removedAt,
                  };
                  const preservedRoots =
                    snap.thread.environmentRoots &&
                    snap.thread.environmentRoots.length > 0
                      ? this.#preserveExplicitEnvironmentRootsWithWorktreeRemoved(
                          snap.thread.environmentRoots,
                          removedAt,
                        )
                      : undefined;
                  const primaryRepoId =
                    (snap.thread.environmentRoots ?? []).find(
                      (r) => r.role === "primary",
                    )?.repositoryId ??
                    (typeof snap.thread.environmentConfig["repositoryId"] ===
                    "string"
                      ? snap.thread.environmentConfig["repositoryId"]
                      : null);
                  const envRes = await this.#store.updateThreadEnvironment({
                    threadId,
                    executionPolicy: snap.thread.executionPolicy,
                    environmentKind: snap.thread.environmentKind,
                    environmentConfig: updatedEnv,
                    primaryRepositoryId: primaryRepoId,
                    ...(activeRev?.selection
                      ? { environmentSelection: activeRev.selection }
                      : {}),
                    ...(preservedRoots
                      ? { environmentRoots: preservedRoots }
                      : {}),
                  });
                  this.#emitThreadEvent(envRes.event);
                }
              } finally {
                releaseWtLease();
              }
            }
          }

          // Also inspect & clean up any retained historical bundles owned by this thread.
          for (const retainedBundle of allThreadBundles) {
            if (retainedBundle.id === activeBundleId) continue;
            if (
              retainedBundle.status === "failed" ||
              retainedBundle.status === "removing"
            ) {
              worktreeRemovalSkippedReason ??= "bundle_in_failed_state";
              continue;
            }
            if (retainedBundle.status !== "active") continue;
            const insp = await this.#inspectWorktreeBundle(
              retainedBundle,
              threadGrantedFolders,
            );
            worktreeInspection ??= insp;
            if (!insp.safeToRemove) {
              worktreeRemovalSkippedReason ??= "dirty_or_unmerged";
            } else {
              await this.#removeWorktreeBundle({
                bundle: retainedBundle,
                grantedFolders: threadGrantedFolders,
                force: false,
              });
            }
          }
            }
          } finally {
            this.#worktreeRemovingParents.delete(threadId);
          }
        }
      }

      const res = await this.#store.archiveThread(threadId, archived);
      this.#emitThreadEvent(res.event);
      await this.#notifyWorkspaceThreadById(threadId);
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
    readonly environmentSelection?: DraftEnvironmentSelection | null;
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
      await this.#ensureGrantPinsHydrated();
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

      const memberId = await this.#resolveWorkspaceMemberId(
        thread.workspaceConnectionId,
        params.threadId,
      );
      const grantedFolders = this.#getGrantedFoldersForPrincipal(
        thread.workspaceConnectionId,
        memberId,
      );
      const providerId = thread.providerId ?? this.#defaultProviderId;
      const selectedInput = await this.#resolveCanonicalEnvironment({
        workspaceConnectionId: thread.workspaceConnectionId,
        memberId,
        environmentKind: params.environmentKind,
        capabilityProfile: params.capabilityProfile,
        localApprovalMode: params.localApprovalMode,
        environmentConfig: params.environmentConfig,
        environmentSelection: params.environmentSelection,
      });
      const incomingCfg = this.#stripHostOwnedEnvConfigKeys(
        selectedInput.environmentConfig,
      );
      const activeRev = await this.#store
        .getActiveEnvironmentRevision(params.threadId)
        .catch(() => null);
      const activeRevBundleId = activeRev?.worktreeBundleId ?? null;

      const prevRefKeys = new Set(
        (thread.environmentRoots ?? [])
          .filter((r) => r.role === "reference")
          .map((r) => r.repositoryId ?? r.resolvedRootPath),
      );
      const nextRefKeys = new Set(
        selectedInput.referenceRoots.map((r) => r.repository.id),
      );
      const referenceRootsAdded = selectedInput.referenceRoots.some(
        (r) => !prevRefKeys.has(r.repository.id),
      );
      const referenceRootsChanged =
        prevRefKeys.size !== nextRefKeys.size ||
        selectedInput.referenceRoots.some((r) => !prevRefKeys.has(r.repository.id));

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
      const nextFolderRaw = selectedInput.zeroPrimary
        ? ""
        : params.environmentKind === "git-worktree"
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
        !selectedInput.zeroPrimary &&
        resolveSafeComparable(nextFolderRaw) !==
          resolveSafeComparable(currentFolderRaw);
      const environmentKindChanged =
        params.environmentKind !== thread.environmentKind;

      const prevWritablePaths: string[] = [];
      const prevReferencePaths: string[] = [];
      for (const r of thread.environmentRoots ?? []) {
        if (r.role === "reference") {
          if (r.resolvedRootPath) {
            prevReferencePaths.push(resolveSafeComparable(r.resolvedRootPath));
          }
        } else if (
          r.role === "primary" ||
          r.role === "writable" ||
          r.role === "nested"
        ) {
          const p = r.worktreePath
            ? (r.repoRootPath ?? r.resolvedRootPath)
            : r.resolvedRootPath;
          if (p) prevWritablePaths.push(resolveSafeComparable(p));
        }
      }
      if (
        prevWritablePaths.length === 0 &&
        currentFolderRaw &&
        thread.environmentKind !== "workspace-only" &&
        thread.environmentConfig["zeroPrimary"] !== true
      ) {
        prevWritablePaths.push(resolveSafeComparable(currentFolderRaw));
      }

      const nextWritablePaths: string[] = [];
      if (params.environmentKind !== "workspace-only" && !selectedInput.zeroPrimary) {
        if (selectedInput.writableRoots.length > 0) {
          for (const w of selectedInput.writableRoots) {
            nextWritablePaths.push(resolveSafeComparable(w.canonicalPath));
          }
          for (const n of selectedInput.nestedRoots) {
            nextWritablePaths.push(resolveSafeComparable(n.canonicalPath));
          }
        } else if (nextFolderRaw) {
          nextWritablePaths.push(resolveSafeComparable(nextFolderRaw));
        }
      }
      const nextReferencePaths = selectedInput.referenceRoots.map((r) =>
        resolveSafeComparable(r.canonicalPath),
      );

      const resolvedEnv = await this.#validateAndResolveThreadEnvironment({
        mode: "update",
        providerId,
        environmentKind: selectedInput.environmentKind ?? params.environmentKind,
        capabilityProfile:
          selectedInput.capabilityProfile ?? params.capabilityProfile,
        localApprovalMode:
          selectedInput.localApprovalMode ??
          params.localApprovalMode ??
          (thread.executionPolicy.localApprovalMode
            ? clampLocalApprovalMode(
                params.capabilityProfile,
                thread.executionPolicy.localApprovalMode,
              )
            : undefined),
        executionPolicy: {
          ...thread.executionPolicy,
          capabilityProfile:
            selectedInput.capabilityProfile ?? params.capabilityProfile,
        },
        hasReferenceRepos: selectedInput.referenceRoots.length > 0,
        scatteredMultiRootCount: selectedInput.writableRoots.length,
        namedEnvironment: selectedInput.resolvedEnvironment,
        confirmEscalation: params.confirmEscalation,
        existing: {
          environmentKind: thread.environmentKind,
          capabilityProfile: thread.executionPolicy.capabilityProfile,
          localApprovalMode: thread.executionPolicy.localApprovalMode,
          folderChanged,
          environmentKindChanged,
          referenceRootsAdded,
          writablePaths: prevWritablePaths,
          referencePaths: prevReferencePaths,
          nextWritablePaths,
          nextReferencePaths,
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
        ...(thread.environmentConfig["agentSubthread"] === true
          ? { agentSubthread: true }
          : {}),
        ...(typeof thread.environmentConfig["notifyParentOnComplete"] ===
        "boolean"
          ? {
              notifyParentOnComplete:
                thread.environmentConfig["notifyParentOnComplete"],
            }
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
            ...(activeRevBundleId
              ? { worktreeBundleId: activeRevBundleId }
              : {}),
          }
        : prevRetained;

      let nextEnvConfig: Record<string, unknown>;
      let createdWorktreeInfo: {
        repoRoot: string;
        worktreePath: string;
        branchName: string | null;
        baseCommitSha: string | null;
        repositoryId?: string | undefined;
      } | null = null;
      let createdBundleId: string | null = null;
      let activeBundleIdForRevision: string | null = null;
      let bundleMembersForRevision:
        | readonly {
            readonly memberId: string;
            readonly repositoryId: string | null;
            readonly checkoutId: string | null;
            readonly repoRootPath: string;
            readonly worktreePath: string;
            readonly branchName: string | null;
            readonly baseRef: string | null;
          }[]
        | undefined;
      const cleanupUpdatedWorktree = async (): Promise<void> => {
        if (createdBundleId) {
          const bid = createdBundleId;
          createdBundleId = null;
          await this.#rollbackWorktreeBundle(bid, grantedFolders).catch(() => {});
        }
        if (createdWorktreeInfo) {
          const wt = createdWorktreeInfo;
          createdWorktreeInfo = null;
          await this.#rollbackSingleCreatedWorktree({
            threadId: params.threadId,
            repoRoot: wt.repoRoot,
            worktreePath: wt.worktreePath,
            branchName: wt.branchName,
            baseCommitSha: wt.baseCommitSha,
            repositoryId: wt.repositoryId,
            grantedFolders,
          });
        }
      };

      let updated: { thread: ThreadSummary; event: ThreadEvent };
      try {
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
          delete nextEnvConfig["zeroPrimary"];
          delete nextEnvConfig["referenceRepositoryIds"];
          delete nextEnvConfig["repositoryId"];
          delete nextEnvConfig["repoDir"];
          delete nextEnvConfig["repoRoot"];
          delete nextEnvConfig["branchName"];
          delete nextEnvConfig["baseRef"];
          delete nextEnvConfig["managedWorktree"];
          delete nextEnvConfig["worktreeRemovedAt"];
          delete nextEnvConfig["worktreeBundleId"];
          delete nextEnvConfig["worktreeBundleDir"];
        } else if (params.environmentKind === "granted-folder") {
          if (selectedInput.zeroPrimary) {
            const grantPins = this.#getGrantPinsForPrincipal(
              thread.workspaceConnectionId,
              memberId,
            );
            for (const ref of selectedInput.referenceRoots) {
              this.#assertGrantedWithPins(
                ref.canonicalPath,
                grantedFolders,
                grantPins,
              );
            }
            nextEnvConfig = {
              ...preservedProviderAndModel,
              ...incomingCfg,
              zeroPrimary: true,
              cwd: "",
              isGitRepo: false,
              referenceRepositoryIds: selectedInput.referenceRoots.map(
                (r) => r.repository.id,
              ),
              ...(retainedWorktreeMeta
                ? { retainedWorktree: retainedWorktreeMeta }
                : {}),
            };
            delete nextEnvConfig["repositoryId"];
            delete nextEnvConfig["repoDir"];
            delete nextEnvConfig["repoRoot"];
            delete nextEnvConfig["branchName"];
            delete nextEnvConfig["baseRef"];
            delete nextEnvConfig["worktreeRemovedAt"];
            delete nextEnvConfig["managedWorktree"];
          } else {
            const candidateCfg: Record<string, unknown> = {
              ...preservedProviderAndModel,
              ...incomingCfg,
              cwd: nextFolderRaw,
            };
            delete candidateCfg["zeroPrimary"];
            const grantPins = this.#getGrantPinsForPrincipal(
              thread.workspaceConnectionId,
              memberId,
            );
            const resolvedCwd = this.#resolveSessionCwd(
              params.threadId,
              "granted-folder",
              candidateCfg,
              grantedFolders,
              undefined,
              grantPins,
            );
            const probe = await inspectGitRepository(
              resolvedCwd,
              grantedFolders,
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
            delete nextEnvConfig["worktreeBundleId"];
            delete nextEnvConfig["worktreeBundleDir"];
          }
        } else {
          const bundleExpansion = await this.#expandWorktreeBundleTargets({
            workspaceConnectionId: thread.workspaceConnectionId,
            memberId,
            writableRoots: selectedInput.writableRoots,
          });
          if (bundleExpansion.isBundle) {
            const targetRepoSetKey = bundleExpansion.targets
              .map((t) => resolveSafeComparable(t.canonicalPath))
              .sort()
              .join("\n");
            let reusedBundle: ManagedWorktreeBundle | null = null;
            if (incomingCfg["createWorktree"] !== true) {
              // Search ALL active owned bundles for this thread (active revision's
              // bundle first, then retained active bundles newest-first) so switching
              // worktree bundle -> direct -> worktree bundle reuses uncommitted edits!
              const ownedActiveBundles = (
                await this.#store
                  .listManagedWorktreeBundles({
                    threadId: params.threadId,
                    status: "active",
                  })
                  .catch(() => [] as ManagedWorktreeBundle[])
              ).filter(
                (b) =>
                  b.threadId === params.threadId &&
                  b.workspaceConnectionId === thread.workspaceConnectionId &&
                  normalizeGrantMemberId(b.memberId) ===
                    normalizeGrantMemberId(memberId),
              );
              const orderedCandidates: ManagedWorktreeBundle[] = [];
              if (
                activeRevBundleId &&
                !thread.environmentConfig["worktreeRemovedAt"]
              ) {
                const activeMatch = ownedActiveBundles.find(
                  (b) => b.id === activeRevBundleId,
                );
                if (activeMatch) orderedCandidates.push(activeMatch);
              }
              for (let i = ownedActiveBundles.length - 1; i >= 0; i -= 1) {
                const b = ownedActiveBundles[i]!;
                if (b.id !== activeRevBundleId) {
                  orderedCandidates.push(b);
                }
              }
              for (const candidate of orderedCandidates) {
                const candidateKey = candidate.members
                  .map((m) => resolveSafeComparable(m.repoRootPath))
                  .sort()
                  .join("\n");
                if (candidateKey !== targetRepoSetKey) continue;
                const allValid = candidate.members.every(
                  (m) =>
                    m.status !== "removed" &&
                    fs.existsSync(m.worktreePath) &&
                    verifyWorktreeDotGitPointer(m.worktreePath, m.repoRootPath)
                      .ok,
                );
                if (allValid) {
                  reusedBundle = candidate;
                  break;
                }
              }
            }

            if (reusedBundle) {
              activeBundleIdForRevision = reusedBundle.id;
              // Reorder reused members to match bundleExpansion.targets (primary first),
              // never alphabetical member_dir_name order!
              const memberByCanonicalRepo = new Map(
                reusedBundle.members.map((m) => [
                  resolveSafeComparable(m.repoRootPath),
                  m,
                ]),
              );
              const orderedMembers = bundleExpansion.targets
                .map((t) =>
                  memberByCanonicalRepo.get(resolveSafeComparable(t.canonicalPath)),
                )
                .filter((m): m is ManagedWorktreeMember => Boolean(m));
              const finalMembers =
                orderedMembers.length === reusedBundle.members.length
                  ? orderedMembers
                  : reusedBundle.members;
              bundleMembersForRevision = finalMembers.map((m) => ({
                memberId: m.id,
                repositoryId: m.repositoryId,
                checkoutId: m.checkoutId,
                repoRootPath: m.repoRootPath,
                worktreePath: m.worktreePath,
                branchName: m.branchName,
                baseRef: m.baseRef,
              }));
              // Construct nextEnvConfig cleanly from normalized incoming selection (never
              // blind-spread thread.environmentConfig, which could resurrect removed refs!).
              nextEnvConfig = {
                ...preservedProviderAndModel,
                ...incomingCfg,
                worktreeBundleId: reusedBundle.id,
                worktreeBundleDir: reusedBundle.bundleDir,
                cwd: reusedBundle.bundleDir,
                repoDir: finalMembers[0]!.repoRootPath,
                branchName: finalMembers[0]!.branchName,
                managedWorktree: true,
                isGitRepo: true,
              };
              if (selectedInput.referenceRoots.length === 0) {
                delete nextEnvConfig["referenceRepositoryIds"];
              } else {
                nextEnvConfig["referenceRepositoryIds"] =
                  selectedInput.referenceRoots.map((r) => r.repository.id);
              }
              delete nextEnvConfig["retainedWorktree"];
              delete nextEnvConfig["worktreeRemovedAt"];
            } else {
              const rawBaseRefs = incomingCfg["baseRefsByRepositoryId"];
              const baseRefsByRepositoryId =
                rawBaseRefs &&
                typeof rawBaseRefs === "object" &&
                !Array.isArray(rawBaseRefs)
                  ? (rawBaseRefs as Record<string, string>)
                  : undefined;
              const provisioned = await this.#provisionWorktreeBundle({
                threadId: params.threadId,
                workspaceConnectionId: thread.workspaceConnectionId,
                memberId,
                targets: bundleExpansion.targets,
                referenceRoots: selectedInput.referenceRoots,
                grantedFolders,
                requestedBranchName:
                  typeof incomingCfg["branchName"] === "string" &&
                  incomingCfg["branchName"].trim()
                    ? incomingCfg["branchName"].trim()
                    : undefined,
                defaultBaseRef:
                  typeof incomingCfg["baseRef"] === "string" &&
                  incomingCfg["baseRef"].trim()
                    ? incomingCfg["baseRef"].trim()
                    : undefined,
                baseRefsByRepositoryId,
                title: thread.title,
              });
              createdBundleId = provisioned.bundle.id;
              activeBundleIdForRevision = provisioned.bundle.id;
              bundleMembersForRevision = provisioned.memberRoots;
              nextEnvConfig = {
                ...preservedProviderAndModel,
                ...incomingCfg,
                worktreeBundleId: provisioned.bundle.id,
                worktreeBundleDir: provisioned.bundle.bundleDir,
                cwd: provisioned.bundle.bundleDir,
                repoDir: provisioned.memberRoots[0]!.repoRootPath,
                branchName: provisioned.branchName,
                managedWorktree: true,
                isGitRepo: true,
              };
              delete nextEnvConfig["worktreeRemovedAt"];
              delete nextEnvConfig["retainedWorktree"];
            }
          } else {
          const repoInfo = await inspectGitRepository(
            nextFolderRaw,
            grantedFolders,
          );
          if (!repoInfo.isGitRepo || !repoInfo.repoRoot) {
            throw new SidecarRpcError(
              "NOT_A_GIT_REPO",
              "Selected folder is not inside a Git repository",
            );
          }
          const repositoryId =
            typeof incomingCfg["repositoryId"] === "string" &&
            incomingCfg["repositoryId"].trim()
              ? incomingCfg["repositoryId"].trim()
              : typeof thread.environmentConfig["repositoryId"] === "string" &&
                  thread.environmentConfig["repositoryId"].trim()
                ? thread.environmentConfig["repositoryId"].trim()
                : undefined;

          const retainedIsBundle = Boolean(
            prevRetained &&
              typeof prevRetained["worktreeBundleId"] === "string" &&
              prevRetained["worktreeBundleId"].trim(),
          );
          const currentIsBundle = Boolean(
            activeRevBundleId ||
              (typeof thread.environmentConfig["worktreeBundleId"] === "string" &&
                thread.environmentConfig["worktreeBundleId"].trim()),
          );
          const retainedCandidatePath =
            prevRetained &&
            !retainedIsBundle &&
            typeof prevRetained["cwd"] === "string" &&
            typeof prevRetained["repoDir"] === "string" &&
            resolveSafeComparable(prevRetained["repoDir"]) === repoInfo.repoRoot
              ? prevRetained["cwd"]
              : null;
          let reusableWorktreePath =
            thread.environmentKind === "git-worktree" &&
            !currentIsBundle &&
            !thread.environmentConfig["worktreeRemovedAt"] &&
            !folderChanged &&
            incomingCfg["createWorktree"] !== true &&
            typeof thread.environmentConfig["cwd"] === "string" &&
            thread.environmentConfig["cwd"].trim().length > 0
              ? String(thread.environmentConfig["cwd"])
              : incomingCfg["createWorktree"] !== true
                ? retainedCandidatePath
                : null;

          if (!reusableWorktreePath && incomingCfg["createWorktree"] !== true) {
            const revisions = await this.#store
              .listEnvironmentRevisions(params.threadId)
              .catch(() => [] as ThreadEnvironmentRevision[]);
            for (let idx = revisions.length - 1; idx >= 0; idx -= 1) {
              const rev = revisions[idx]!;
              // Never treat a bundle-backed revision or bundle member as a standalone single worktree.
              if (rev.worktreeBundleId) continue;
              const pRoot = rev.roots.find((r) => r.role === "primary");
              if (
                !pRoot?.worktreePath ||
                pRoot.worktreeRemovedAt ||
                pRoot.worktreeBundleMemberId
              ) {
                continue;
              }
              const rootRepoComparable = resolveSafeComparable(
                pRoot.repoRootPath ?? pRoot.resolvedRootPath,
              );
              if (rootRepoComparable === repoInfo.repoRoot && fs.existsSync(pRoot.worktreePath)) {
                reusableWorktreePath = pRoot.worktreePath;
                break;
              }
            }
            if (!reusableWorktreePath && repositoryId) {
              const candidateManaged = resolveManagedWorktreePath(
                this.#appDataDir,
                params.threadId,
                undefined,
                undefined,
                repositoryId,
              );
              if (
                !thread.environmentConfig["worktreeRemovedAt"] &&
                fs.existsSync(candidateManaged)
              ) {
                reusableWorktreePath = candidateManaged;
              }
            }
          }

          let reusedWt: WorktreeInspection | null = null;
          if (reusableWorktreePath) {
            const wtInspection = await inspectGrantedWorktree({
              repoDir: repoInfo.repoRoot,
              worktreePath: reusableWorktreePath,
              appDataDir: this.#appDataDir,
              threadId: params.threadId,
              ...(repositoryId ? { repositoryId } : {}),
              grantedFolders,
            }).catch(() => null);
            if (wtInspection?.owned && wtInspection.exists) {
              reusedWt = wtInspection;
            } else if (
              thread.environmentKind === "git-worktree" &&
              !currentIsBundle
            ) {
              throw new PolicyError(
                "WORKTREE_REMOVED",
                "Existing worktree is no longer present or owned",
              );
            }
          }

          if (reusedWt) {
            if (selectedInput.referenceRoots.length > 0) {
              this.#assertPairwiseNoRootOverlap({
                primaryPaths: [repoInfo.repoRoot, reusedWt.worktreePath],
                referencePaths: selectedInput.referenceRoots.map(
                  (r) => r.canonicalPath,
                ),
              });
            }
            // Build cleanly from normalized selection so stale bundle fields and removed
            // reference/writable IDs from prior revisions are never copied forward.
            nextEnvConfig = {
              ...preservedProviderAndModel,
              ...incomingCfg,
              repoDir: repoInfo.repoRoot,
              cwd: reusedWt.worktreePath,
              branchName: reusedWt.branchName,
              managedWorktree:
                thread.environmentKind === "git-worktree" && !currentIsBundle
                  ? Boolean(thread.environmentConfig["managedWorktree"])
                  : Boolean(prevRetained?.["managedWorktree"] ?? true),
              isGitRepo: true,
            };
            if (selectedInput.referenceRoots.length === 0) {
              delete nextEnvConfig["referenceRepositoryIds"];
            } else {
              nextEnvConfig["referenceRepositoryIds"] =
                selectedInput.referenceRoots.map((r) => r.repository.id);
            }
            if (selectedInput.writableRoots.length <= 1) {
              delete nextEnvConfig["writableRepositoryIds"];
            }
            delete nextEnvConfig["retainedWorktree"];
            delete nextEnvConfig["worktreeRemovedAt"];
            delete nextEnvConfig["worktreeBundleId"];
            delete nextEnvConfig["worktreeBundleDir"];
          } else {
            const branchName =
              typeof incomingCfg["branchName"] === "string" &&
              incomingCfg["branchName"].trim()
                ? incomingCfg["branchName"].trim()
                : await resolveAvailableBranchNameAcrossRepos({
                    repoRoots: [repoInfo.repoRoot],
                    preferredBranch: deriveReadableWorktreeBranchName({
                      threadId: params.threadId,
                      title: thread.title,
                    }),
                    allowedRoots: grantedFolders,
                  });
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
            if (selectedInput.referenceRoots.length > 0) {
              this.#assertPairwiseNoRootOverlap({
                primaryPaths: [
                  repoInfo.repoRoot,
                  ...(customWorktreePath ? [customWorktreePath] : []),
                ],
                referencePaths: selectedInput.referenceRoots.map(
                  (r) => r.canonicalPath,
                ),
              });
            }
            const baseCommitSha = await resolveGitCommitSha(
              repoInfo.repoRoot,
              baseRef ?? "HEAD",
              grantedFolders,
            ).catch(() => null);
            const created = await createGrantedWorktree({
              repoDir: repoInfo.repoRoot,
              ...(customWorktreePath ? { worktreePath: customWorktreePath } : {}),
              branchName,
              ...(baseCommitSha
                ? { baseRef: baseCommitSha }
                : baseRef
                  ? { baseRef }
                  : {}),
              appDataDir: this.#appDataDir,
              threadId: params.threadId,
              ...(repositoryId ? { repositoryId } : {}),
              grantedFolders,
            });
            createdWorktreeInfo = {
              repoRoot: created.repoRoot,
              worktreePath: created.worktreePath,
              branchName: created.branchName,
              baseCommitSha,
              ...(repositoryId ? { repositoryId } : {}),
            };
            nextEnvConfig = {
              ...preservedProviderAndModel,
              ...incomingCfg,
              repoDir: created.repoRoot,
              cwd: created.worktreePath,
              branchName: created.branchName,
              baseRef: baseRef ?? created.baseRef,
              managedWorktree: !customWorktreePath,
              isGitRepo: true,
            };
            if (selectedInput.referenceRoots.length === 0) {
              delete nextEnvConfig["referenceRepositoryIds"];
            }
            if (selectedInput.writableRoots.length <= 1) {
              delete nextEnvConfig["writableRepositoryIds"];
            }
            delete nextEnvConfig["worktreeRemovedAt"];
            delete nextEnvConfig["retainedWorktree"];
            delete nextEnvConfig["worktreeBundleId"];
            delete nextEnvConfig["worktreeBundleDir"];
          }
          }
        }

        if (
          params.environmentKind === "git-worktree" &&
          typeof nextEnvConfig["cwd"] === "string" &&
          selectedInput.referenceRoots.length > 0
        ) {
          this.#assertPairwiseNoRootOverlap({
            primaryPaths: [
              String(nextEnvConfig["cwd"]),
              ...(typeof nextEnvConfig["repoDir"] === "string"
                ? [String(nextEnvConfig["repoDir"])]
                : []),
              ...(bundleMembersForRevision ?? []).flatMap((m) => [
                m.worktreePath,
                m.repoRootPath,
              ]),
            ],
            referencePaths: selectedInput.referenceRoots.map(
              (r) => r.canonicalPath,
            ),
          });
        }

        if (selectedInput.resolvedEnvironment) {
          nextEnvConfig["environmentId"] = selectedInput.resolvedEnvironment.id;
        } else if (
          params.environmentSelection !== undefined ||
          params.environmentConfig?.["environmentId"] === null
        ) {
          delete nextEnvConfig["environmentId"];
        }

        const nextPolicy: ExecutionPolicy = resolvedEnv.executionPolicy;
        const environmentRoots = this.#buildEnvironmentRootsInput({
          environmentKind: params.environmentKind,
          capabilityProfile: resolvedEnv.capabilityProfile,
          envConfig: nextEnvConfig,
          primaryRepositoryId: selectedInput.primaryRepositoryId,
          primaryCheckoutId: selectedInput.primaryCheckoutId,
          writableRoots: selectedInput.writableRoots,
          nestedRoots: selectedInput.nestedRoots,
          referenceRoots: selectedInput.referenceRoots,
          ...(bundleMembersForRevision
            ? { bundleMembers: bundleMembersForRevision }
            : {}),
          zeroPrimary: selectedInput.zeroPrimary,
        });

        const preservedSelection =
          selectedInput.resolvedSelection ??
          (!folderChanged && !environmentKindChanged && !referenceRootsChanged
            ? (activeRev?.selection ?? null)
            : null);

        updated = await this.#store.updateThreadEnvironment({
          threadId: params.threadId,
          executionPolicy: nextPolicy,
          environmentKind: params.environmentKind,
          ...(nextPolicy.localApprovalMode !== undefined
            ? { localApprovalMode: nextPolicy.localApprovalMode }
            : {}),
          environmentConfig: nextEnvConfig,
          primaryRepositoryId: selectedInput.primaryRepositoryId,
          ...(activeBundleIdForRevision
            ? { worktreeBundleId: activeBundleIdForRevision }
            : {}),
          ...(preservedSelection !== null
            ? { environmentSelection: preservedSelection }
            : {}),
          environmentRoots,
        });
        // Bundle activation committed atomically inside updateThreadEnvironment;
        // clear creation handles so post-commit operations never trigger rollback.
        createdBundleId = null;
        createdWorktreeInfo = null;
      } catch (err) {
        await cleanupUpdatedWorktree();
        throw err;
      }

      this.#emitThreadEvent(updated.event);
      const activeSession = this.#sessionsByThread.get(params.threadId);
      if (activeSession) {
        this.#sessionsByThread.delete(params.threadId);
        await this.#closeActiveSession(activeSession, "manual", true);
      }

      // Retire ALL prior provider sessions and clear every remoteSessionId so A -> B -> A
      // or a localApprovalMode downgrade cannot resurrect an old remoteSessionId or session approvals.
      const prevMode = thread.executionPolicy.localApprovalMode ?? "standard";
      const nextMode = resolvedEnv.executionPolicy.localApprovalMode ?? "standard";
      const envChanged =
        thread.executionPolicy.capabilityProfile !==
          resolvedEnv.executionPolicy.capabilityProfile ||
        prevMode !== nextMode ||
        environmentKindChanged ||
        folderChanged ||
        referenceRootsChanged ||
        true;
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

  async listWorkspaceEnvironments(params: {
    readonly workspaceConnectionId: string;
    readonly includeArchived?: boolean;
  }): Promise<{ readonly environments: readonly WorkspaceEnvironment[] }> {
    if (
      params.includeArchived !== undefined &&
      typeof params.includeArchived !== "boolean"
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "includeArchived must be a boolean",
      );
    }
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const [customEnvironments, repositories] = await Promise.all([
      this.#store.listWorkspaceEnvironments(
        params.workspaceConnectionId,
        conn.memberId,
        {
          ...(params.includeArchived !== undefined
            ? { includeArchived: params.includeArchived }
            : {}),
        },
      ),
      this.#store.listWorkspaceRepositories(
        params.workspaceConnectionId,
        conn.memberId,
        {
          ...(params.includeArchived !== undefined
            ? { includeArchived: params.includeArchived }
            : {}),
        },
      ),
    ]);
    return {
      environments: synthesizeWorkspaceEnvironments({
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: conn.memberId,
        customEnvironments,
        repositories,
        ...(params.includeArchived !== undefined
          ? { includeArchived: params.includeArchived }
          : {}),
      }),
    };
  }

  async createWorkspaceEnvironment(params: {
    readonly workspaceConnectionId: string;
    readonly name: string;
    readonly description?: string | null;
    readonly runtimeKind: EnvironmentRuntimeKind;
    readonly primaryRepositoryId?: string | null;
    readonly writableRepositoryIds?: readonly string[];
    readonly referenceRepositoryIds?: readonly string[];
    readonly defaultLocalApprovalMode?: "standard" | "accept-edits";
    readonly maxLocalApprovalMode?: LocalApprovalMode;
    readonly workspaceAuthorityOverride?: WorkspaceAuthorityPolicy | null;
  }): Promise<{ readonly environment: WorkspaceEnvironment }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const repoEntries = await this.#store.listWorkspaceRepositories(
      params.workspaceConnectionId,
      conn.memberId,
      { includeArchived: false },
    );
    const activeRepositories = new Map(
      repoEntries.map((e) => [e.repository.id, e.repository]),
    );
    const folderNestedGitRepoCounts = this.#computeFolderNestedGitRepoCounts(repoEntries);
    let validated;
    try {
      validated = validateWorkspaceEnvironmentInput({
        name: params.name,
        description: params.description,
        runtimeKind: params.runtimeKind,
        primaryRepositoryId: params.primaryRepositoryId,
        writableRepositoryIds: params.writableRepositoryIds,
        referenceRepositoryIds: params.referenceRepositoryIds,
        defaultLocalApprovalMode: params.defaultLocalApprovalMode,
        maxLocalApprovalMode: params.maxLocalApprovalMode,
        workspaceAuthorityOverride: params.workspaceAuthorityOverride,
        activeRepositories,
        activeRepositoryPaths: this.#buildActiveRepositoryPathsMap(repoEntries),
        folderNestedGitRepoCounts,
      });
    } catch (err) {
      if (err instanceof EnvironmentValidationError) {
        throw new SidecarRpcError(err.code, err.message);
      }
      throw err;
    }
    const environment = await this.#store.createWorkspaceEnvironment({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      name: validated.name,
      description: validated.description,
      runtimeKind: validated.runtimeKind,
      primaryRepositoryId: validated.primaryRepositoryId,
      writableRepositoryIds: validated.writableRepositoryIds,
      referenceRepositoryIds: validated.referenceRepositoryIds,
      defaultLocalApprovalMode: validated.defaultLocalApprovalMode,
      maxLocalApprovalMode: validated.maxLocalApprovalMode,
      workspaceAuthorityOverride: validated.workspaceAuthorityOverride,
    });
    return { environment };
  }

  #buildActiveRepositoryPathsMap(
    repoEntries: readonly WorkspaceRepositoryWithCheckout[],
  ): Map<string, readonly string[]> {
    const map = new Map<string, readonly string[]>();
    for (const entry of repoEntries) {
      const paths = entry.checkouts
        .filter((c) => c.validationState === "valid")
        .map((c) => this.#resolveCanonicalComparablePath(c.canonicalPath));
      if (paths.length > 0) {
        map.set(entry.repository.id, Array.from(new Set(paths)));
      }
    }
    return map;
  }

  #buildEnvironmentAuthoritySnapshot(
    env: {
      readonly runtimeKind: EnvironmentRuntimeKind;
      readonly primaryRepositoryId: string | null;
      readonly writableRepositoryIds?: readonly string[] | null;
      readonly referenceRepositoryIds: readonly string[];
      readonly defaultLocalApprovalMode: "standard" | "accept-edits";
      readonly maxLocalApprovalMode: LocalApprovalMode;
    },
    repoEntries: readonly WorkspaceRepositoryWithCheckout[],
  ): {
    readonly snapshot: {
      readonly environmentKind: EnvironmentKind;
      readonly capabilityProfile: CapabilityProfile;
      readonly localApprovalMode: LocalApprovalMode;
      readonly writablePaths: readonly string[];
      readonly referencePaths: readonly string[];
    };
    readonly fingerprint: string;
  } {
    const entryById = new Map(repoEntries.map((e) => [e.repository.id, e]));
    const allValidGitPaths: string[] = [];
    for (const entry of repoEntries) {
      if (entry.repository.kind !== "git" || entry.repository.archivedAt !== null) {
        continue;
      }
      for (const chk of entry.checkouts) {
        if (chk.validationState === "valid") {
          allValidGitPaths.push(
            this.#resolveCanonicalComparablePath(chk.canonicalPath),
          );
        }
      }
    }
    const writableIds = getEnvironmentWritableRepositoryIds(env);
    const writablePathSet = new Set<string>();
    for (const wid of writableIds) {
      const entry = entryById.get(wid);
      const chkPath =
        entry?.activeCheckout?.canonicalPath ??
        entry?.checkouts.find((c) => c.validationState === "valid")
          ?.canonicalPath ??
        null;
      if (chkPath) {
        const canonical = this.#resolveCanonicalComparablePath(chkPath);
        writablePathSet.add(canonical);
        if (entry?.repository.kind === "folder") {
          for (const gitPath of allValidGitPaths) {
            if (path.dirname(gitPath) === canonical) {
              writablePathSet.add(gitPath);
            }
          }
        }
      } else {
        writablePathSet.add(`missing:${wid}`);
      }
    }
    const referencePathSet = new Set<string>();
    for (const rid of env.referenceRepositoryIds) {
      const entry = entryById.get(rid);
      const chkPath =
        entry?.activeCheckout?.canonicalPath ??
        entry?.checkouts.find((c) => c.validationState === "valid")
          ?.canonicalPath ??
        null;
      referencePathSet.add(
        chkPath
          ? this.#resolveCanonicalComparablePath(chkPath)
          : `missing:${rid}`,
      );
    }
    const environmentKind: EnvironmentKind =
      env.runtimeKind === "scratch"
        ? "workspace-only"
        : env.runtimeKind === "git-worktree"
          ? "git-worktree"
          : "granted-folder";
    const capabilityProfile: CapabilityProfile =
      env.runtimeKind === "scratch"
        ? "business"
        : writableIds.length === 0
          ? "folder-read"
          : "code-execution";
    const writablePaths = Array.from(writablePathSet).sort();
    const referencePaths = Array.from(referencePathSet).sort();
    const snapshot = {
      environmentKind,
      capabilityProfile,
      localApprovalMode: env.defaultLocalApprovalMode as LocalApprovalMode,
      writablePaths,
      referencePaths,
    };
    const fingerprint = createHash("sha256")
      .update(
        JSON.stringify({
          runtimeKind: env.runtimeKind,
          defaultLocalApprovalMode: env.defaultLocalApprovalMode,
          maxLocalApprovalMode: env.maxLocalApprovalMode,
          writableIds: [...writableIds],
          writablePaths,
          referenceIds: [...env.referenceRepositoryIds].sort(),
          referencePaths,
        }),
        "utf8",
      )
      .digest("hex");
    return { snapshot, fingerprint };
  }

  #computeFolderNestedGitRepoCounts(
    repoEntries: readonly WorkspaceRepositoryWithCheckout[],
  ): Map<string, number> {
    const counts = new Map<string, number>();
    const gitDirs = new Set<string>();
    for (const entry of repoEntries) {
      if (entry.repository.kind !== "git" || entry.repository.archivedAt !== null) {
        continue;
      }
      for (const checkout of entry.checkouts) {
        if (checkout.validationState === "valid") {
          gitDirs.add(checkout.canonicalPath);
        }
      }
    }
    for (const entry of repoEntries) {
      if (entry.repository.kind !== "folder" || !entry.activeCheckout) continue;
      const parentPath = entry.activeCheckout.canonicalPath;
      let count = 0;
      for (const childPath of gitDirs) {
        if (path.dirname(childPath) === parentPath) {
          count += 1;
        }
      }
      counts.set(entry.repository.id, count);
    }
    return counts;
  }

  async updateWorkspaceEnvironment(params: {
    readonly workspaceConnectionId: string;
    readonly environmentId: string;
    readonly name?: string;
    readonly description?: string | null;
    readonly runtimeKind?: EnvironmentRuntimeKind;
    readonly primaryRepositoryId?: string | null;
    readonly writableRepositoryIds?: readonly string[];
    readonly referenceRepositoryIds?: readonly string[];
    readonly defaultLocalApprovalMode?: "standard" | "accept-edits";
    readonly maxLocalApprovalMode?: LocalApprovalMode;
    readonly workspaceAuthorityOverride?: WorkspaceAuthorityPolicy | null;
  }): Promise<{ readonly environment: WorkspaceEnvironment }> {
    const envId =
      typeof params.environmentId === "string"
        ? params.environmentId.trim()
        : "";
    if (!envId) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "environmentId is required",
      );
    }
    if (isBuiltinEnvironmentId(envId) || isAutoRepoEnvironmentId(envId)) {
      throw new SidecarRpcError(
        "FORBIDDEN",
        "Built-in and repository-derived environments cannot be edited directly; create a custom environment instead",
      );
    }
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const existing = await this.#store.getWorkspaceEnvironment({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      environmentId: envId,
    });
    if (!existing) {
      throw new SidecarRpcError(
        "NOT_FOUND",
        `Workspace environment '${envId}' was not found`,
      );
    }
    const repoEntries = await this.#store.listWorkspaceRepositories(
      params.workspaceConnectionId,
      conn.memberId,
      { includeArchived: false },
    );
    const activeRepositories = new Map(
      repoEntries.map((e) => [e.repository.id, e.repository]),
    );
    const folderNestedGitRepoCounts = this.#computeFolderNestedGitRepoCounts(repoEntries);
    const mergedRuntimeKind =
      params.runtimeKind !== undefined
        ? params.runtimeKind
        : existing.runtimeKind;
    const mergedWritableIds =
      params.writableRepositoryIds !== undefined
        ? params.writableRepositoryIds
        : params.primaryRepositoryId !== undefined
          ? params.primaryRepositoryId
            ? [params.primaryRepositoryId]
            : []
          : (existing.writableRepositoryIds ??
            (existing.primaryRepositoryId ? [existing.primaryRepositoryId] : []));
    const mergedPrimaryId =
      params.primaryRepositoryId !== undefined
        ? params.primaryRepositoryId
        : params.writableRepositoryIds !== undefined
          ? (mergedWritableIds[0] ?? null)
          : existing.primaryRepositoryId;
    const mergedRefIds =
      params.referenceRepositoryIds !== undefined
        ? params.referenceRepositoryIds
        : existing.referenceRepositoryIds;
    const mergedDefaultMode =
      params.defaultLocalApprovalMode !== undefined
        ? params.defaultLocalApprovalMode
        : existing.defaultLocalApprovalMode;
    const mergedMaxMode =
      params.maxLocalApprovalMode !== undefined
        ? params.maxLocalApprovalMode
        : existing.maxLocalApprovalMode;
    const mergedAuthorityOverride =
      params.workspaceAuthorityOverride !== undefined
        ? params.workspaceAuthorityOverride
        : existing.workspaceAuthorityOverride;
    let validated;
    try {
      validated = validateWorkspaceEnvironmentInput({
        name: params.name !== undefined ? params.name : existing.name,
        description:
          params.description !== undefined
            ? params.description
            : existing.description,
        runtimeKind: mergedRuntimeKind,
        primaryRepositoryId: mergedPrimaryId,
        writableRepositoryIds: mergedWritableIds,
        referenceRepositoryIds: mergedRefIds,
        defaultLocalApprovalMode: mergedDefaultMode,
        maxLocalApprovalMode: mergedMaxMode,
        workspaceAuthorityOverride: mergedAuthorityOverride,
        activeRepositories,
        activeRepositoryPaths: this.#buildActiveRepositoryPathsMap(repoEntries),
        folderNestedGitRepoCounts,
      });
    } catch (err) {
      if (err instanceof EnvironmentValidationError) {
        throw new SidecarRpcError(err.code, err.message);
      }
      throw err;
    }
    const prevAuth = this.#buildEnvironmentAuthoritySnapshot(
      existing,
      repoEntries,
    );
    const nextAuth = this.#buildEnvironmentAuthoritySnapshot(
      validated,
      repoEntries,
    );
    const authorityDiff = compareEffectiveEnvironmentAuthority(
      prevAuth.snapshot,
      nextAuth.snapshot,
    );
    const maxApprovalWidened =
      LOCAL_APPROVAL_MODE_RANK[validated.maxLocalApprovalMode] >
      LOCAL_APPROVAL_MODE_RANK[existing.maxLocalApprovalMode];
    const invalidateProjectDefaults =
      authorityDiff.isEscalation ||
      maxApprovalWidened ||
      prevAuth.fingerprint !== nextAuth.fingerprint;

    const updated = await this.#store.updateWorkspaceEnvironment({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      environmentId: envId,
      name: validated.name,
      description: validated.description,
      runtimeKind: validated.runtimeKind,
      primaryRepositoryId: validated.primaryRepositoryId,
      writableRepositoryIds: validated.writableRepositoryIds,
      referenceRepositoryIds: validated.referenceRepositoryIds,
      defaultLocalApprovalMode: validated.defaultLocalApprovalMode,
      maxLocalApprovalMode: validated.maxLocalApprovalMode,
      workspaceAuthorityOverride: validated.workspaceAuthorityOverride,
      invalidateProjectDefaults,
    });
    if (!updated) {
      throw new SidecarRpcError(
        "NOT_FOUND",
        `Workspace environment '${envId}' was not found`,
      );
    }
    return { environment: updated };
  }

  async archiveWorkspaceEnvironment(params: {
    readonly workspaceConnectionId: string;
    readonly environmentId: string;
    readonly archived?: boolean;
  }): Promise<{ readonly environment: WorkspaceEnvironment }> {
    const envId =
      typeof params.environmentId === "string"
        ? params.environmentId.trim()
        : "";
    if (!envId) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "environmentId is required",
      );
    }
    if (isBuiltinEnvironmentId(envId) || isAutoRepoEnvironmentId(envId)) {
      throw new SidecarRpcError(
        "FORBIDDEN",
        "Built-in and repository-derived environments cannot be archived",
      );
    }
    if (
      params.archived !== undefined &&
      typeof params.archived !== "boolean"
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "archived must be a boolean",
      );
    }
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const updated = await this.#store.archiveWorkspaceEnvironment({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      environmentId: envId,
      archived: params.archived ?? true,
    });
    if (!updated) {
      throw new SidecarRpcError(
        "NOT_FOUND",
        `Workspace environment '${envId}' was not found`,
      );
    }
    return { environment: updated };
  }

  async listProjectDefaultEnvironments(params: {
    readonly workspaceConnectionId: string;
  }): Promise<{ readonly defaults: readonly ProjectDefaultEnvironment[] }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const [defaults, repoEntries] = await Promise.all([
      this.#store.listProjectDefaultEnvironments(
        params.workspaceConnectionId,
        conn.memberId,
      ),
      this.#store
        .listWorkspaceRepositories(
          params.workspaceConnectionId,
          conn.memberId,
          { includeArchived: false },
        )
        .catch(() => [] as WorkspaceRepositoryWithCheckout[]),
    ]);
    const enriched: ProjectDefaultEnvironment[] = [];
    for (const def of defaults) {
      const resolvedEnv = await this.#resolveWorkspaceEnvironmentForPrincipal({
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: conn.memberId,
        environmentId: def.environmentId,
      }).catch(() => null);
      const currentAuthorityFingerprint = resolvedEnv
        ? this.#buildEnvironmentAuthoritySnapshot(resolvedEnv, repoEntries)
            .fingerprint
        : null;
      enriched.push({
        ...def,
        currentAuthorityFingerprint,
      });
    }
    return { defaults: enriched };
  }

  async setProjectDefaultEnvironment(params: {
    readonly workspaceConnectionId: string;
    readonly projectRecordId: string;
    readonly environmentId: string | null;
  }): Promise<{ readonly default: ProjectDefaultEnvironment | null }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const projectRecordId =
      typeof params.projectRecordId === "string"
        ? params.projectRecordId.trim()
        : "";
    if (!projectRecordId || projectRecordId.length > 200) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "projectRecordId must be a non-empty string up to 200 characters",
      );
    }
    let normalizedEnvId: string | null = null;
    let consentedAuthorityFingerprint: string | null = null;
    if (params.environmentId !== null) {
      if (typeof params.environmentId !== "string") {
        throw new SidecarRpcError(
          "INVALID_ARGUMENT",
          "environmentId must be a string or null",
        );
      }
      const trimmed = params.environmentId.trim();
      if (trimmed) {
        const resolved = await this.#resolveWorkspaceEnvironmentForPrincipal({
          workspaceConnectionId: params.workspaceConnectionId,
          memberId: conn.memberId,
          environmentId: trimmed,
        });
        if (!resolved) {
          throw new SidecarRpcError(
            "NOT_FOUND",
            `Workspace environment '${trimmed}' was not found or is archived`,
          );
        }
        normalizedEnvId = resolved.id;
        const repoEntries = await this.#store
          .listWorkspaceRepositories(
            params.workspaceConnectionId,
            conn.memberId,
            { includeArchived: false },
          )
          .catch(() => [] as WorkspaceRepositoryWithCheckout[]);
        consentedAuthorityFingerprint =
          this.#buildEnvironmentAuthoritySnapshot(
            resolved,
            repoEntries,
          ).fingerprint;
      }
    }
    const defaultEnvironment = await this.#store.setProjectDefaultEnvironment({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      projectRecordId,
      environmentId: normalizedEnvId,
      consentedAuthorityFingerprint,
    });
    return {
      default: defaultEnvironment
        ? {
            ...defaultEnvironment,
            currentAuthorityFingerprint: consentedAuthorityFingerprint,
          }
        : null,
    };
  }

  async listProjectDefaultDismissals(params: {
    readonly workspaceConnectionId: string;
  }): Promise<{ readonly dismissals: readonly ProjectDefaultDismissal[] }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const dismissals = await this.#store.listProjectDefaultDismissals(
      params.workspaceConnectionId,
      conn.memberId,
    );
    return { dismissals };
  }

  async setProjectDefaultDismissal(params: {
    readonly workspaceConnectionId: string;
    readonly projectRecordId: string;
    readonly dismissed: boolean;
  }): Promise<{ readonly dismissal: ProjectDefaultDismissal | null }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const projectRecordId =
      typeof params.projectRecordId === "string"
        ? params.projectRecordId.trim()
        : "";
    if (!projectRecordId || projectRecordId.length > 200) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "projectRecordId must be a non-empty string up to 200 characters",
      );
    }
    if (typeof params.dismissed !== "boolean") {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "dismissed must be a boolean",
      );
    }
    const dismissal = await this.#store.setProjectDefaultDismissal({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      projectRecordId,
      dismissed: params.dismissed,
    });
    return { dismissal };
  }

  async listRepositories(params: {
    readonly workspaceConnectionId: string;
    readonly refresh?: boolean | undefined;
  }): Promise<{ readonly repositories: readonly WorkspaceRepositoryWithCheckout[] }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const grantedFolders = this.#getGrantedFoldersForPrincipal(
      params.workspaceConnectionId,
      conn.memberId,
    );

    if (params.refresh === true) {
      const preEntries = await this.#store.listWorkspaceRepositories(
        params.workspaceConnectionId,
        conn.memberId,
      );
      for (const entry of preEntries) {
        if (entry.repository.kind !== "folder") continue;
        const parentCheckout =
          entry.activeCheckout ??
          entry.checkouts.find((c) => c.validationState === "valid") ??
          null;
        if (!parentCheckout) continue;
        await this.#runCoalescedNestedDiscovery({
          workspaceConnectionId: params.workspaceConnectionId,
          memberId: conn.memberId,
          parentCanonicalPath: parentCheckout.canonicalPath,
          grantedFolders,
        }).catch(() => {});
      }
    }

    const [entries, exclusions] = await Promise.all([
      this.#store.listWorkspaceRepositories(
        params.workspaceConnectionId,
        conn.memberId,
      ),
      this.#store.listParentFolderExclusions({
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: conn.memberId,
      }),
    ]);

    const refreshed: WorkspaceRepositoryWithCheckout[] = [];
    for (const entry of entries) {
      let currentRepository = entry.repository;
      const updatedCheckouts: LocalRepositoryCheckout[] = [];
      for (const checkout of entry.checkouts) {
        const validation = await validateCheckoutState({
          repository: currentRepository,
          checkout,
          grantedFolders,
        });
        if (
          params.refresh === true &&
          currentRepository.kind === "folder" &&
          validation.detectedGitRepo === true
        ) {
          const promoted = await this.#store
            .upsertWorkspaceRepositoryAndCheckout({
              workspaceConnectionId: params.workspaceConnectionId,
              memberId: conn.memberId,
              repositoryId: currentRepository.id,
              kind: "git",
              name: currentRepository.name,
              shortTag: currentRepository.shortTag,
              normalizedRemoteUrl: currentRepository.normalizedRemoteUrl,
              scmHost: currentRepository.scmHost,
              externalRepoFullName: currentRepository.externalRepoFullName,
              canonicalPath: checkout.canonicalPath,
              grantRef: validation.grantRef,
              validationState: validation.validationState,
              detectedRemoteUrl: validation.detectedRemoteUrl,
              currentBranch: validation.currentBranch,
              headSha: validation.headSha,
              dirtyFileCount: validation.dirtyFileCount,
              activeWorktreeCount: validation.activeWorktreeCount,
              lastInspectedAt: validation.lastInspectedAt,
            })
            .catch(() => null);
          if (promoted) {
            currentRepository = promoted.repository;
            updatedCheckouts.push(promoted.checkout);
            continue;
          }
        }
        const changed =
          validation.validationState !== checkout.validationState ||
          validation.detectedRemoteUrl !== checkout.detectedRemoteUrl ||
          validation.currentBranch !== checkout.currentBranch ||
          validation.headSha !== checkout.headSha ||
          validation.dirtyFileCount !== checkout.dirtyFileCount ||
          validation.activeWorktreeCount !== checkout.activeWorktreeCount;
        if (changed) {
          const updated = await this.#store.updateLocalCheckoutValidation({
            workspaceConnectionId: params.workspaceConnectionId,
            memberId: conn.memberId,
            checkoutId: checkout.id,
            validationState: validation.validationState,
            detectedRemoteUrl: validation.detectedRemoteUrl,
            currentBranch: validation.currentBranch,
            headSha: validation.headSha,
            dirtyFileCount: validation.dirtyFileCount,
            activeWorktreeCount: validation.activeWorktreeCount,
            lastInspectedAt: validation.lastInspectedAt,
          });
          updatedCheckouts.push(updated ?? checkout);
        } else {
          updatedCheckouts.push(checkout);
        }
      }
      const activeCheckout =
        updatedCheckouts.find(
          (c) => c.validationState === "valid" && c.isPrimaryCheckout,
        ) ??
        updatedCheckouts.find((c) => c.validationState === "valid") ??
        null;
      refreshed.push({
        repository: currentRepository,
        checkouts: updatedCheckouts,
        activeCheckout,
      });
    }

    const excludedByParent = new Map<string, string[]>();
    for (const ex of exclusions) {
      const list = excludedByParent.get(ex.parentCanonicalPath);
      if (list) {
        list.push(ex.childCanonicalPath);
      } else {
        excludedByParent.set(ex.parentCanonicalPath, [ex.childCanonicalPath]);
      }
    }

    const enriched: WorkspaceRepositoryWithCheckout[] = refreshed.map(
      (entry) => {
        if (entry.repository.kind !== "folder" || !entry.activeCheckout) {
          return entry;
        }
        const parentPath = entry.activeCheckout.canonicalPath;
        const excludedSet = new Set(excludedByParent.get(parentPath) ?? []);
        const nestedIds: string[] = [];
        const seenNestedIds = new Set<string>();
        for (const other of refreshed) {
          if (other.repository.kind !== "git") continue;
          if (seenNestedIds.has(other.repository.id)) continue;
          const hasValidChild = other.checkouts.some(
            (c) =>
              c.validationState === "valid" &&
              path.dirname(c.canonicalPath) === parentPath &&
              !excludedSet.has(c.canonicalPath),
          );
          if (hasValidChild) {
            seenNestedIds.add(other.repository.id);
            nestedIds.push(other.repository.id);
          }
        }
        const excludedChildPaths = excludedByParent.get(parentPath) ?? [];
        return {
          ...entry,
          nestedRepositoryIds: nestedIds,
          excludedChildPaths,
        };
      },
    );

    return { repositories: enriched };
  }

  async registerLocalRepository(params: {
    readonly workspaceConnectionId: string;
    readonly folderPath: string;
    readonly name?: string;
    readonly shortTag?: string;
    readonly confirmAmbiguousRemote?: boolean;
    readonly selectedRemoteName?: string;
  }): Promise<RegisterLocalRepositoryResult> {
    if (
      params.confirmAmbiguousRemote !== undefined &&
      typeof params.confirmAmbiguousRemote !== "boolean"
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "confirmAmbiguousRemote must be a boolean",
      );
    }
    await this.#ensureGrantPinsHydrated();
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const grantedFolders = this.#getGrantedFoldersForPrincipal(
      params.workspaceConnectionId,
      conn.memberId,
    );
    const grantPins = this.#getGrantPinsForPrincipal(
      params.workspaceConnectionId,
      conn.memberId,
    );
    this.#assertGrantedWithPins(params.folderPath, grantedFolders, grantPins);
    const result = await registerLocalRepository({
      store: this.#store,
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      grantedFolders,
      folderPath: params.folderPath,
      ...(params.name !== undefined ? { name: params.name } : {}),
      ...(params.shortTag !== undefined ? { shortTag: params.shortTag } : {}),
      ...(params.confirmAmbiguousRemote !== undefined
        ? { confirmAmbiguousRemote: params.confirmAmbiguousRemote }
        : {}),
      ...(params.selectedRemoteName !== undefined
        ? { selectedRemoteName: params.selectedRemoteName }
        : {}),
    });
    if (result.checkout) {
      // Explicitly registering a child path clears any prior parent-folder exclusion tombstone
      const parentDir = path.dirname(result.checkout.canonicalPath);
      await this.#store
        .removeParentFolderExclusion({
          workspaceConnectionId: params.workspaceConnectionId,
          memberId: conn.memberId,
          parentCanonicalPath: parentDir,
          childCanonicalPath: result.checkout.canonicalPath,
        })
        .catch(() => {});
      // Registering a non-Git parent folder immediately runs bounded depth-1 discovery
      if (result.repository?.kind === "folder") {
        await this.#runCoalescedNestedDiscovery({
          workspaceConnectionId: params.workspaceConnectionId,
          memberId: conn.memberId,
          parentCanonicalPath: result.checkout.canonicalPath,
          grantedFolders,
        }).catch(() => {});
      }
    }
    return result;
  }

  async updateRepository(params: {
    readonly workspaceConnectionId: string;
    readonly repositoryId: string;
    readonly name?: string;
    readonly shortTag?: string;
    readonly archive?: boolean;
  }): Promise<{ readonly repository: WorkspaceRepository }> {
    if (
      params.archive !== undefined &&
      typeof params.archive !== "boolean"
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        "archive must be a boolean",
      );
    }
    await this.#requireActiveDraftConnection(params.workspaceConnectionId);
    const repository = await this.#store.updateWorkspaceRepository({
      workspaceConnectionId: params.workspaceConnectionId,
      repositoryId: params.repositoryId,
      ...(params.name !== undefined ? { name: params.name } : {}),
      ...(params.shortTag !== undefined ? { shortTag: params.shortTag } : {}),
      ...(params.archive !== undefined ? { archive: params.archive } : {}),
    });
    return { repository };
  }

  async removeRepositoryCheckout(params: {
    readonly workspaceConnectionId: string;
    readonly checkoutId: string;
  }): Promise<{ readonly ok: true }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const targetCheckout = await this.#store
      .getLocalCheckout({
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: conn.memberId,
        checkoutId: params.checkoutId,
      })
      .catch(() => null);

    // Evict active in-memory sessions (clearing remoteSessionId) and abort active turns BEFORE retiring durable sessions
    const repoId = targetCheckout?.repositoryId ?? null;
    const toEvict: Array<{ threadId: string; active: ActiveThreadSession }> = [];
    const turnsToAbort: Array<{ threadId: string; turnId: string }> = [];
    const threadUsesRemovedCheckout = (t: ThreadSummary | null): boolean => {
      if (!t) return false;
      const roots = t.environmentRoots ?? [];
      if (roots.length > 0) {
        return roots.some(
          (r) =>
            r.checkoutId === params.checkoutId ||
            (r.checkoutId === null &&
              repoId !== null &&
              r.repositoryId === repoId),
        );
      }
      const tPrimaryRepoId =
        typeof t.environmentConfig["repositoryId"] === "string"
          ? t.environmentConfig["repositoryId"]
          : null;
      return Boolean(repoId && tPrimaryRepoId === repoId);
    };

    for (const [threadId, active] of this.#sessionsByThread.entries()) {
      if (
        active.workspaceConnectionId !== params.workspaceConnectionId ||
        normalizeGrantMemberId(active.memberId) !==
          normalizeGrantMemberId(conn.memberId)
      ) {
        continue;
      }
      const t = await this.#store.getThread(threadId).catch(() => null);
      if (threadUsesRemovedCheckout(t)) {
        this.#sessionsByThread.delete(threadId);
        toEvict.push({ threadId, active });
      }
    }
    for (const [turnId, entry] of this.#activeTurns.entries()) {
      const t = await this.#store.getThread(entry.threadId).catch(() => null);
      if (
        t &&
        t.workspaceConnectionId === params.workspaceConnectionId &&
        threadUsesRemovedCheckout(t)
      ) {
        entry.abortController.abort();
        turnsToAbort.push({ threadId: t.id, turnId });
      }
    }
    for (const { active } of toEvict) {
      await this.#closeActiveSession(active, "manual", true);
    }

    if (targetCheckout) {
      const parentDir = path.dirname(targetCheckout.canonicalPath);
      const wsRepos = await this.#store
        .listWorkspaceRepositories(
          params.workspaceConnectionId,
          conn.memberId,
          { includeArchived: false },
        )
        .catch(() => []);
      const hasRegisteredParentFolder = wsRepos.some(
        (entry) =>
          entry.repository.kind === "folder" &&
          entry.checkouts.some((c) => c.canonicalPath === parentDir),
      );
      if (hasRegisteredParentFolder) {
        await this.#store
          .addParentFolderExclusion({
            workspaceConnectionId: params.workspaceConnectionId,
            memberId: conn.memberId,
            parentCanonicalPath: parentDir,
            childCanonicalPath: targetCheckout.canonicalPath,
          })
          .catch(() => {});
      }
    }

    await this.#store.removeLocalCheckout({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      checkoutId: params.checkoutId,
    });
    await this.#bumpGrantEpoch(params.workspaceConnectionId, conn.memberId);
    await this.#store.retireProviderSessionsForCheckout({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      checkoutId: params.checkoutId,
      ...(targetCheckout?.repositoryId
        ? { repositoryId: targetCheckout.repositoryId }
        : {}),
    });

    for (const { threadId, turnId } of turnsToAbort) {
      await this.#enqueueThread(threadId, () =>
        this.#terminalizeTurn({
          threadId,
          turnId,
          status: "failed",
          errorCode: "CHECKOUT_UNAVAILABLE",
          errorMessage: "Local repository checkout was removed",
          dispatchNextQueued: false,
        }),
      ).catch(() => {});
    }
    return { ok: true as const };
  }

  async ghProbe(): Promise<GhProbeResult> {
    return ghProbe({
      resolvedPath: this.#resolvedPath,
      execFileFn: this.#ghExecFileFn,
    });
  }

  async ghList(params?: {
    readonly org?: string;
    readonly query?: string;
    readonly limit?: number;
  }): Promise<{ readonly repositories: readonly GhRepoEntry[] }> {
    const repositories = await ghList({
      ...(params?.org !== undefined ? { org: params.org } : {}),
      ...(params?.query !== undefined ? { query: params.query } : {}),
      ...(params?.limit !== undefined ? { limit: params.limit } : {}),
      resolvedPath: this.#resolvedPath,
      execFileFn: this.#ghExecFileFn,
    });
    return { repositories };
  }

  async ghClone(params: {
    readonly workspaceConnectionId: string;
    readonly ownerWithName: string;
    readonly targetParentDir: string;
    readonly targetDir?: string;
    readonly name?: string;
    readonly shortTag?: string;
  }): Promise<{
    readonly repository: WorkspaceRepository;
    readonly checkout: LocalRepositoryCheckout;
  }> {
    const conn = await this.#requireActiveDraftConnection(
      params.workspaceConnectionId,
    );
    const grantedFolders = this.#getGrantedFoldersForPrincipal(
      params.workspaceConnectionId,
      conn.memberId,
    );
    const cloned = await ghClone({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: conn.memberId,
      ownerWithName: params.ownerWithName,
      targetParentDir: params.targetParentDir,
      ...(params.targetDir !== undefined
        ? { targetDir: params.targetDir }
        : {}),
      grantedFolders,
      store: this.#store,
      ...(params.name !== undefined ? { name: params.name } : {}),
      ...(params.shortTag !== undefined ? { shortTag: params.shortTag } : {}),
      resolvedPath: this.#resolvedPath,
      execFileFn: this.#ghExecFileFn,
    });
    if (!cloned.repository || !cloned.checkout) {
      throw new SidecarRpcError(
        "GH_CLONE_FAILED",
        "Cloned repository registration did not yield an active checkout",
      );
    }
    return {
      repository: cloned.repository,
      checkout: cloned.checkout,
    };
  }

  async inspectRepo(
    folderPath: string,
    options?: {
      readonly includeStatus?: boolean;
      readonly workspaceConnectionId?: string;
    },
  ): Promise<GitRepoInspection> {
    await this.#ensureGrantPinsHydrated();
    let grantedFolders: readonly string[];
    let grantPins: ReadonlyMap<string, PinnedDirectoryIdentity | Error>;
    if (options?.workspaceConnectionId) {
      const memberId = await this.#resolveWorkspaceMemberId(
        options.workspaceConnectionId,
      );
      grantedFolders = this.#getGrantedFoldersForPrincipal(
        options.workspaceConnectionId,
        memberId,
      );
      grantPins = this.#getGrantPinsForPrincipal(
        options.workspaceConnectionId,
        memberId,
      );
    } else if (!this.#hasExplicitScopedGrants) {
      grantedFolders = this.#grantedFolders;
      grantPins = this.#pinnedGlobalGrants;
    } else {
      throw new PolicyError(
        "WORKING_DIR_NOT_GRANTED",
        "workspaceConnectionId is required to inspect repositories when workspace-scoped grants are active",
      );
    }
    this.#assertGrantedWithPins(folderPath, grantedFolders, grantPins);
    return inspectGitRepository(folderPath, grantedFolders, {
      allowOutsideRepoAsNonGit: true,
      includeStatus: options?.includeStatus === true,
    });
  }

  async getThreadGitContext(
    threadId: string,
    workspaceConnectionId: string,
    options?: ThreadGitContextOptions,
  ): Promise<ThreadGitContext | null> {
    const thread = await this.#store.getThread(threadId).catch(() => null);
    if (!thread) return null;
    if (thread.workspaceConnectionId !== workspaceConnectionId) {
      throw new SidecarRpcError(
        "PRINCIPAL_MISMATCH",
        `Thread '${threadId}' belongs to a different workspace`,
      );
    }
    await this.#assertThreadPrincipalAccess(
      thread.id,
      workspaceConnectionId,
    );
    const requestedRevId = options?.environmentRevisionId?.trim() || undefined;
    if (
      requestedRevId &&
      requestedRevId !== (thread.activeEnvironmentRevisionId ?? "")
    ) {
      throw new SidecarRpcError(
        "STALE_ENVIRONMENT_REVISION",
        `Environment revision '${requestedRevId}' is stale for thread '${threadId}'`,
      );
    }
    const memberId = await this.#resolveWorkspaceMemberId(
      workspaceConnectionId,
      thread.id,
    );
    const roots = thread.environmentRoots ?? [];
    const requestedRootId = options?.rootId?.trim() || undefined;
    const requestedRepoId = options?.repositoryId?.trim() || undefined;

    let selectedRoot: ThreadEnvironmentRoot | null = null;
    if (requestedRootId) {
      selectedRoot = roots.find((r) => r.id === requestedRootId) ?? null;
      if (!selectedRoot) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Environment root '${requestedRootId}' was not found on thread '${threadId}'`,
        );
      }
    } else if (requestedRepoId) {
      const matching = roots.filter(
        (r) =>
          (r.role === "primary" || r.role === "writable" || r.role === "nested") &&
          r.repositoryId === requestedRepoId,
      );
      if (matching.length === 1) {
        selectedRoot = matching[0]!;
      } else if (matching.length > 1) {
        throw new SidecarRpcError(
          "AMBIGUOUS_GIT_ROOT",
          `Multiple environment roots match repository '${requestedRepoId}'; specify rootId`,
        );
      }
    }
    if (!selectedRoot) {
      selectedRoot =
        roots.find(
          (r) =>
            (r.role === "primary" ||
              r.role === "writable" ||
              r.role === "nested") &&
            (r.repoRootPath !== null || r.worktreePath !== null),
        ) ??
        roots.find((r) => r.role === "primary") ??
        null;
    }

    const repoIdFromConfig =
      typeof thread.environmentConfig["repositoryId"] === "string" &&
      thread.environmentConfig["repositoryId"].trim()
        ? thread.environmentConfig["repositoryId"].trim()
        : null;
    const repositoryId =
      selectedRoot?.repositoryId ?? repoIdFromConfig ?? null;
    let scmHost: string | null = null;
    let externalRepoFullName: string | null = null;
    if (repositoryId) {
      const repos = await this.#store
        .listWorkspaceRepositories(workspaceConnectionId, memberId)
        .catch(() => []);
      const matched = repos.find((r) => r.repository.id === repositoryId);
      scmHost = matched?.repository.scmHost ?? null;
      externalRepoFullName = matched?.repository.externalRepoFullName ?? null;
    }
    let gitStatus: ThreadGitStatusResult | null = null;
    try {
      gitStatus = await this.gitStatus({
        threadId,
        ...(requestedRevId ? { environmentRevisionId: requestedRevId } : {}),
        ...(selectedRoot ? { rootId: selectedRoot.id } : {}),
      });
    } catch (err) {
      // Propagate stale revision and authorization/grant errors fail-closed;
      // only ignore benign non-Git / unborn-HEAD failures.
      if (
        err instanceof SidecarRpcError &&
        (err.code === "STALE_ENVIRONMENT_REVISION" ||
          err.code === "FORBIDDEN" ||
          err.code === "WORKING_DIR_NOT_GRANTED" ||
          err.code === "CHECKOUT_UNAVAILABLE" ||
          err.code === "PRINCIPAL_MISMATCH" ||
          err.code === "UNAUTHENTICATED" ||
          err.code === "NOT_FOUND")
      ) {
        throw err;
      }
      if (err instanceof PolicyError) {
        throw err;
      }
      gitStatus = null;
    }
    const headRef = gitStatus?.branch ?? selectedRoot?.worktreeBranch ?? null;
    return {
      workspaceConnectionId,
      rootId: selectedRoot?.id ?? null,
      repositoryId,
      scmHost,
      externalRepoFullName,
      headRef,
    };
  }

  async #resolveGitOperationTarget(params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string | undefined;
    readonly rootId?: string | undefined;
    readonly repositoryId?: string | undefined;
    readonly requireWriteAccess: boolean;
  }): Promise<{
    readonly thread: ThreadSummary;
    readonly targetRoot: ThreadEnvironmentRoot | null;
    readonly cwd: string;
    readonly isWorktree: boolean;
    readonly isManagedWorktree: boolean;
    readonly allowedRoots: readonly string[];
  }> {
    const snapshot = await this.#store.getTurnLifecycleState(params.threadId, {
      includeQueued: false,
    });
    const thread = snapshot.thread;
    await this.#assertThreadAndParentAccess(thread);

    const requestedRevId = params.environmentRevisionId?.trim() || undefined;
    if (
      requestedRevId &&
      requestedRevId !== (thread.activeEnvironmentRevisionId ?? "")
    ) {
      throw new SidecarRpcError(
        "STALE_ENVIRONMENT_REVISION",
        `Environment revision '${requestedRevId}' does not match active revision '${thread.activeEnvironmentRevisionId ?? "none"}'`,
      );
    }

    if (
      thread.environmentKind === "workspace-only" ||
      thread.executionPolicy.capabilityProfile === "business"
    ) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "Workspace-only threads do not have a local git repository",
      );
    }
    if (thread.environmentConfig["zeroPrimary"] === true) {
      throw new SidecarRpcError(
        "FORBIDDEN",
        "Reference-only threads do not expose writable Git operations",
      );
    }
    if (
      params.requireWriteAccess &&
      thread.executionPolicy.capabilityProfile === "folder-read"
    ) {
      throw new SidecarRpcError(
        "FORBIDDEN",
        "Mutating Git operations require write access (not available in folder-read mode)",
      );
    }

    await this.#ensureGrantPinsHydrated();
    const grantedFolders = await this.#getGrantedFoldersForThread(thread);
    const memberId = await this.#resolveWorkspaceMemberId(
      thread.workspaceConnectionId,
      params.threadId,
    );
    const grantPins = this.#getGrantPinsForPrincipal(
      thread.workspaceConnectionId,
      memberId,
    );

    const roots = thread.environmentRoots ?? [];
    const interactiveRoots = roots.filter(
      (r) =>
        r.role === "primary" || r.role === "writable" || r.role === "nested",
    );
    const gitCapableRoots = interactiveRoots.filter(
      (r) => r.repoRootPath !== null || r.worktreePath !== null,
    );

    const requestedRootId = params.rootId?.trim() || undefined;
    const requestedRepoId = params.repositoryId?.trim() || undefined;

    let targetRoot: ThreadEnvironmentRoot | null = null;
    if (requestedRootId) {
      targetRoot = roots.find((r) => r.id === requestedRootId) ?? null;
      if (!targetRoot) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Environment root '${requestedRootId}' was not found on thread '${params.threadId}'`,
        );
      }
      if (targetRoot.role === "reference") {
        throw new SidecarRpcError(
          "FORBIDDEN",
          "Git operations cannot target a read-only reference repository root",
        );
      }
    } else if (requestedRepoId) {
      const matching = interactiveRoots.filter(
        (r) => r.repositoryId === requestedRepoId,
      );
      if (matching.length === 0) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Repository '${requestedRepoId}' is not attached to thread '${params.threadId}'`,
        );
      }
      if (matching.length > 1) {
        throw new SidecarRpcError(
          "AMBIGUOUS_GIT_ROOT",
          `Multiple checkouts match repository '${requestedRepoId}'; specify rootId`,
        );
      }
      targetRoot = matching[0]!;
    } else if (gitCapableRoots.length > 1 && params.requireWriteAccess) {
      throw new SidecarRpcError(
        "AMBIGUOUS_GIT_ROOT",
        "Mutating Git operations on multi-repo threads require an explicit rootId",
      );
    } else if (gitCapableRoots.length >= 1) {
      targetRoot =
        gitCapableRoots.find((r) => r.role === "primary") ?? gitCapableRoots[0]!;
    } else if (interactiveRoots.length === 1) {
      targetRoot = interactiveRoots[0]!;
    }

    if (params.requireWriteAccess && targetRoot && targetRoot.access !== "rw") {
      throw new SidecarRpcError(
        "FORBIDDEN",
        "Target environment root is read-only",
      );
    }

    // Verify registered checkout identity for the targeted root (even if a parent
    // folder grant remains active after removing a child checkout).
    if (targetRoot && targetRoot.repositoryId !== null) {
      await this.#validateRegisteredCheckoutsForThread(
        {
          ...thread,
          environmentRoots: [targetRoot],
        },
        memberId,
        grantedFolders,
      );
    }

    let cwd: string;
    let isWorktree: boolean;
    let isManagedWorktree = false;
    let allowedRoots: string[];

    if (thread.environmentConfig["readOnlyParentWorktree"] === true) {
      const parentWorktreeRoot = this.#resolveReadOnlyParentWorktreeCwd(
        thread.environmentConfig,
        grantedFolders,
        thread.environmentRoots,
        grantPins,
      );
      if (targetRoot) {
        const candidatePath = this.#resolveCanonicalComparablePath(
          targetRoot.resolvedRootPath,
        );
        if (!isPathContainedWithin(candidatePath, parentWorktreeRoot)) {
          throw new PolicyError(
            "WORKTREE_NOT_OWNED",
            "Read-only child Git root is outside the parent managed worktree",
          );
        }
        if (targetRoot.repoRootPath) {
          this.#assertGrantedWithPins(
            targetRoot.repoRootPath,
            grantedFolders,
            grantPins,
          );
        }
        cwd = candidatePath;
      } else {
        cwd = parentWorktreeRoot;
      }
      isWorktree = true;
      isManagedWorktree = false;
      allowedRoots = [...grantedFolders, parentWorktreeRoot, cwd];
    } else if (targetRoot && targetRoot.worktreePath) {
      if (targetRoot.worktreeRemovedAt || thread.environmentConfig["worktreeRemovedAt"]) {
        throw new PolicyError(
          "WORKTREE_REMOVED",
          "Worktree has been removed; switch environment or create a new thread",
        );
      }
      const sourceRepoPath = targetRoot.repoRootPath ?? targetRoot.resolvedRootPath;
      this.#assertGrantedWithPins(sourceRepoPath, grantedFolders, grantPins);
      cwd = this.#resolveCanonicalComparablePath(targetRoot.worktreePath);
      if (targetRoot.managedWorktree) {
        const ptrCheck = verifyWorktreeDotGitPointer(cwd, sourceRepoPath);
        if (!ptrCheck.ok) {
          throw new PolicyError("WORKTREE_NOT_OWNED", ptrCheck.reason);
        }
        await this.#assertWorktreeRegisteredIfManaged(
          "git-worktree",
          { managedWorktree: true, repoDir: sourceRepoPath },
          cwd,
          grantedFolders,
        );
        isManagedWorktree = true;
      }
      isWorktree = true;
      allowedRoots = [...grantedFolders, cwd];
    } else if (targetRoot) {
      cwd = this.#assertGrantedWithPins(
        targetRoot.resolvedRootPath,
        grantedFolders,
        grantPins,
      );
      isWorktree = false;
      isManagedWorktree = false;
      allowedRoots = [...grantedFolders];
    } else {
      cwd = this.#resolveSessionCwd(
        params.threadId,
        thread.environmentKind,
        thread.environmentConfig,
        grantedFolders,
        thread.environmentRoots,
        grantPins,
      );
      await this.#assertWorktreeRegisteredIfManaged(
        thread.environmentKind,
        thread.environmentConfig,
        cwd,
        grantedFolders,
      );
      if (
        thread.environmentKind === "git-worktree" &&
        thread.environmentConfig["managedWorktree"] === true &&
        typeof thread.environmentConfig["repoDir"] === "string" &&
        thread.environmentConfig["repoDir"].trim()
      ) {
        const ptrCheck = verifyWorktreeDotGitPointer(
          cwd,
          thread.environmentConfig["repoDir"].trim(),
        );
        if (!ptrCheck.ok) {
          throw new PolicyError("WORKTREE_NOT_OWNED", ptrCheck.reason);
        }
        isManagedWorktree = true;
      }
      isWorktree = thread.environmentKind === "git-worktree";
      allowedRoots = [...grantedFolders, ...(isWorktree ? [cwd] : [])];
    }

    const probe = await inspectGitRepository(cwd, allowedRoots);
    if (!probe.isGitRepo) {
      throw new SidecarRpcError(
        "NOT_A_GIT_REPO",
        "Thread directory is not inside a Git repository",
      );
    }
    return {
      thread,
      targetRoot,
      cwd,
      isWorktree,
      isManagedWorktree,
      allowedRoots,
    };
  }

  async gitStatus(params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string | undefined;
    readonly rootId?: string | undefined;
    readonly repositoryId?: string | undefined;
  }): Promise<ThreadGitStatusResult> {
    const { cwd, isWorktree, allowedRoots } =
      await this.#resolveGitOperationTarget({
        threadId: params.threadId,
        environmentRevisionId: params.environmentRevisionId,
        rootId: params.rootId,
        repositoryId: params.repositoryId,
        requireWriteAccess: false,
      });
    return getThreadGitStatus(cwd, {
      isWorktree,
      grantedFolders: allowedRoots,
    });
  }

  async gitDiff(params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string | undefined;
    readonly rootId?: string | undefined;
    readonly repositoryId?: string | undefined;
    readonly scope?: "all" | "staged" | "unstaged";
    readonly filePath?: string;
  }): Promise<ThreadGitDiffResult> {
    const { cwd, allowedRoots } = await this.#resolveGitOperationTarget({
      threadId: params.threadId,
      environmentRevisionId: params.environmentRevisionId,
      rootId: params.rootId,
      repositoryId: params.repositoryId,
      requireWriteAccess: false,
    });
    return getThreadGitDiff(cwd, {
      ...(params.scope !== undefined ? { scope: params.scope } : {}),
      ...(params.filePath !== undefined ? { filePath: params.filePath } : {}),
      grantedFolders: allowedRoots,
    });
  }

  async #runWithFailFastGitMutationLease<T>(
    params: {
      readonly threadId: string;
      readonly environmentRevisionId?: string | undefined;
      readonly rootId?: string | undefined;
      readonly repositoryId?: string | undefined;
    },
    fn: (target: {
      readonly cwd: string;
      readonly allowedRoots: readonly string[];
    }) => Promise<T>,
  ): Promise<T> {
    const initial = await this.#resolveGitOperationTarget({
      ...params,
      requireWriteAccess: true,
    });
    const canonicalCwd = this.#resolveCanonicalComparablePath(initial.cwd);
    const release = initial.isManagedWorktree
      ? () => {}
      : this.#checkoutLeases.tryAcquire([canonicalCwd]);
    if (!release) {
      throw new SidecarRpcError(
        "CONFLICT",
        "Cannot modify Git staging or working tree while an active turn or operation holds a write lock on this checkout",
      );
    }
    try {
      // Re-verify active revision, grants, pins, and checkout registration UNDER the lease.
      const verified = await this.#resolveGitOperationTarget({
        ...params,
        environmentRevisionId:
          params.environmentRevisionId ??
          initial.thread.activeEnvironmentRevisionId ??
          undefined,
        requireWriteAccess: true,
      });
      if (
        this.#resolveCanonicalComparablePath(verified.cwd) !== canonicalCwd
      ) {
        throw new SidecarRpcError(
          "STALE_ENVIRONMENT_REVISION",
          "Thread target checkout changed before Git mutation could execute",
        );
      }
      return await fn({
        cwd: verified.cwd,
        allowedRoots: verified.allowedRoots,
      });
    } finally {
      release();
    }
  }

  async gitStage(params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string | undefined;
    readonly rootId?: string | undefined;
    readonly repositoryId?: string | undefined;
    readonly filePaths?: readonly string[];
    readonly all?: boolean;
  }): Promise<{ readonly staged: boolean }> {
    return this.#runWithFailFastGitMutationLease(params, ({ cwd, allowedRoots }) =>
      stageThreadGitFiles(cwd, {
        ...params,
        grantedFolders: allowedRoots,
      }),
    );
  }

  async gitUnstage(params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string | undefined;
    readonly rootId?: string | undefined;
    readonly repositoryId?: string | undefined;
    readonly filePaths?: readonly string[];
    readonly all?: boolean;
  }): Promise<{ readonly unstaged: boolean }> {
    return this.#runWithFailFastGitMutationLease(params, ({ cwd, allowedRoots }) =>
      unstageThreadGitFiles(cwd, {
        ...params,
        grantedFolders: allowedRoots,
      }),
    );
  }

  async gitRevertFile(params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string | undefined;
    readonly rootId?: string | undefined;
    readonly repositoryId?: string | undefined;
    readonly filePath: string;
    readonly includeUntracked?: boolean;
  }): Promise<{ readonly reverted: boolean }> {
    return this.#runWithFailFastGitMutationLease(params, ({ cwd, allowedRoots }) =>
      revertThreadGitFile(cwd, {
        ...params,
        grantedFolders: allowedRoots,
      }),
    );
  }

  async inspectWorktree(params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string | undefined;
    readonly bundleId?: string | undefined;
    readonly rootId?: string | undefined;
  }): Promise<WorktreeInspection> {
    const snapshot = await this.#store.getTurnLifecycleState(params.threadId, {
      includeQueued: false,
    });
    const thread = snapshot.thread;
    await this.#assertThreadAndParentAccess(thread);
    const requestedRevId = params.environmentRevisionId?.trim() || undefined;
    if (
      requestedRevId &&
      requestedRevId !== (thread.activeEnvironmentRevisionId ?? "")
    ) {
      throw new SidecarRpcError(
        "STALE_ENVIRONMENT_REVISION",
        `Environment revision '${requestedRevId}' does not match active revision '${thread.activeEnvironmentRevisionId ?? "none"}'`,
      );
    }
    if (thread.environmentKind !== "git-worktree" && !params.bundleId) {
      throw new SidecarRpcError(
        "INVALID_ENVIRONMENT",
        "Thread environment is not a git-worktree",
      );
    }
    if (thread.environmentConfig["worktreeRemovedAt"] && !params.bundleId) {
      throw new PolicyError(
        "WORKTREE_REMOVED",
        "Worktree has been removed; switch environment or create a new thread",
      );
    }
    await this.#ensureGrantPinsHydrated();
    const grantedFolders = await this.#getGrantedFoldersForThread(thread);
    const memberId = await this.#resolveWorkspaceMemberId(
      thread.workspaceConnectionId,
      params.threadId,
    );
    const activeRev = await this.#store
      .getActiveEnvironmentRevision(params.threadId)
      .catch(() => null);
    const bundleId = params.bundleId?.trim() || activeRev?.worktreeBundleId || null;
    if (bundleId) {
      const bundle = await this.#getOwnedWorktreeBundle({
        thread,
        memberId,
        bundleId,
      });
      if (!bundle) {
        throw new SidecarRpcError(
          "NOT_FOUND",
          `Managed worktree bundle '${bundleId}' not found for thread '${params.threadId}'`,
        );
      }
      if (bundle.status === "removed") {
        throw new PolicyError(
          "WORKTREE_REMOVED",
          "Worktree bundle has already been removed",
        );
      }
      return this.#inspectWorktreeBundle(bundle, grantedFolders);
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
    const repositoryId =
      typeof thread.environmentConfig["repositoryId"] === "string" &&
      thread.environmentConfig["repositoryId"].trim()
        ? thread.environmentConfig["repositoryId"].trim()
        : undefined;
    return inspectGrantedWorktree({
      repoDir,
      worktreePath: wtPath,
      appDataDir: this.#appDataDir,
      threadId: params.threadId,
      ...(repositoryId ? { repositoryId } : {}),
      grantedFolders,
    });
  }

  async removeWorktree(params: {
    readonly threadId: string;
    readonly environmentRevisionId?: string | undefined;
    readonly bundleId?: string | undefined;
    readonly force?: boolean;
  }): Promise<{ readonly inspection: WorktreeInspection; readonly thread: ThreadSummary }> {
    return this.#enqueueThread(params.threadId, async () => {
      await this.#ensureGrantPinsHydrated();
      const snapshot = await this.#store.getTurnLifecycleState(params.threadId, {
        includeQueued: false,
      });
      const thread = snapshot.thread;
      await this.#assertThreadAndParentAccess(thread);
      const requestedRevId = params.environmentRevisionId?.trim() || undefined;
      if (
        requestedRevId &&
        requestedRevId !== (thread.activeEnvironmentRevisionId ?? "")
      ) {
        throw new SidecarRpcError(
          "STALE_ENVIRONMENT_REVISION",
          `Environment revision '${requestedRevId}' does not match active revision '${thread.activeEnvironmentRevisionId ?? "none"}'`,
        );
      }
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
      this.#worktreeRemovingParents.add(params.threadId);
      try {
        if (await this.#hasActiveReadOnlyChildReaders(params.threadId)) {
          throw new SidecarRpcError(
            "CONFLICT",
            "Cannot remove worktree while a read-only child subthread is active",
          );
        }
        await this.#closeIdleReadOnlyChildSessions(params.threadId);
        const grantedFolders = await this.#getGrantedFoldersForThread(thread);
      const memberId = await this.#resolveWorkspaceMemberId(
        thread.workspaceConnectionId,
        params.threadId,
      );
      const activeRev = await this.#store
        .getActiveEnvironmentRevision(params.threadId)
        .catch(() => null);
      const activeBundleId = activeRev?.worktreeBundleId ?? null;
      const targetBundleId = params.bundleId?.trim() || activeBundleId;

      if (targetBundleId) {
        const bundle = await this.#getOwnedWorktreeBundle({
          thread,
          memberId,
          bundleId: targetBundleId,
        });
        if (!bundle) {
          throw new SidecarRpcError(
            "NOT_FOUND",
            `Managed worktree bundle '${targetBundleId}' not found for thread '${params.threadId}'`,
          );
        }
        if (bundle.status === "removed") {
          throw new PolicyError(
            "WORKTREE_REMOVED",
            "Worktree bundle has already been removed",
          );
        }
        const inspection = await this.#removeWorktreeBundle({
          bundle,
          grantedFolders,
          force: params.force === true,
        });

        // If removing a retained/non-active historical bundle, do not mutate the active revision
        if (targetBundleId !== activeBundleId) {
          return { inspection, thread };
        }

        const activeSession = this.#sessionsByThread.get(params.threadId);
        if (activeSession) {
          this.#sessionsByThread.delete(params.threadId);
          await this.#closeActiveSession(activeSession, "manual", true);
        }

        const removedAt = new Date().toISOString();
        const preservedRoots =
          this.#preserveExplicitEnvironmentRootsWithWorktreeRemoved(
            thread.environmentRoots ?? [],
            removedAt,
          );
        const primaryRepoId =
          (thread.environmentRoots ?? []).find((r) => r.role === "primary")
            ?.repositoryId ??
          (typeof thread.environmentConfig["repositoryId"] === "string"
            ? thread.environmentConfig["repositoryId"]
            : null);
        const updated = await this.#store.updateThreadEnvironment({
          threadId: params.threadId,
          executionPolicy: thread.executionPolicy,
          environmentKind: thread.environmentKind,
          environmentConfig: {
            ...thread.environmentConfig,
            worktreeRemovedAt: removedAt,
          },
          primaryRepositoryId: primaryRepoId,
          worktreeBundleId: targetBundleId,
          ...(activeRev?.selection
            ? { environmentSelection: activeRev.selection }
            : {}),
          environmentRoots: preservedRoots,
        });
        this.#emitThreadEvent(updated.event);
        return { inspection, thread: updated.thread };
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
      const repositoryId =
        typeof thread.environmentConfig["repositoryId"] === "string" &&
        thread.environmentConfig["repositoryId"].trim()
          ? thread.environmentConfig["repositoryId"].trim()
          : undefined;
      const isManagedSingle =
        thread.environmentConfig["managedWorktree"] === true;
      const releaseSingleLease =
        isManagedSingle || !wtPath
          ? () => {}
          : await this.#acquireCheckoutLeases([
              this.#resolveCanonicalComparablePath(wtPath),
            ]);
      let inspection: WorktreeInspection;
      try {
        inspection = await removeGrantedWorktree({
          repoDir,
          worktreePath: wtPath,
          appDataDir: this.#appDataDir,
          threadId: params.threadId,
          ...(repositoryId ? { repositoryId } : {}),
          grantedFolders,
          force: params.force,
        });
      } finally {
        releaseSingleLease();
      }

      const activeSession = this.#sessionsByThread.get(params.threadId);
      if (activeSession) {
        this.#sessionsByThread.delete(params.threadId);
        await this.#closeActiveSession(activeSession, "manual", true);
      }

      const removedAt = new Date().toISOString();
      const preservedRoots =
        thread.environmentRoots && thread.environmentRoots.length > 0
          ? this.#preserveExplicitEnvironmentRootsWithWorktreeRemoved(
              thread.environmentRoots,
              removedAt,
            )
          : undefined;
      const primaryRepoId =
        (thread.environmentRoots ?? []).find((r) => r.role === "primary")
          ?.repositoryId ??
        (typeof thread.environmentConfig["repositoryId"] === "string"
          ? thread.environmentConfig["repositoryId"]
          : null);
      const updated = await this.#store.updateThreadEnvironment({
        threadId: params.threadId,
        executionPolicy: thread.executionPolicy,
        environmentKind: thread.environmentKind,
        environmentConfig: {
          ...thread.environmentConfig,
          worktreeRemovedAt: removedAt,
        },
        primaryRepositoryId: primaryRepoId,
        ...(activeRev?.selection
          ? { environmentSelection: activeRev.selection }
          : {}),
        ...(preservedRoots ? { environmentRoots: preservedRoots } : {}),
      });
      this.#emitThreadEvent(updated.event);
      return { inspection, thread: updated.thread };
      } finally {
        this.#worktreeRemovingParents.delete(params.threadId);
      }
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
    readonly signal?: AbortSignal;
    readonly parentTurnId?: string;
    readonly sourceChildThreadId?: string;
    readonly parentCeiling?: {
      readonly capabilityProfile: CapabilityProfile;
      readonly localApprovalMode: "standard" | "accept-edits";
      readonly workspaceAuthority: WorkspaceAuthority;
      readonly parentEnvironmentKind?: EnvironmentKind;
      readonly parentAttachedRepoIds?: ReadonlySet<string>;
      readonly parentWritableRepoIds?: ReadonlySet<string>;
      readonly parentFolderCwd?: string | null;
      readonly parentSourceDirs?: readonly string[] | undefined;
    };
  }): Promise<SendTurnResult> {
    if (this.#closed) {
      throw new Error("ThreadHost is closed");
    }
    await this.#ensureGrantPinsHydrated();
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
    readonly signal?: AbortSignal;
    readonly parentTurnId?: string;
    readonly sourceChildThreadId?: string;
    readonly parentCeiling?: {
      readonly capabilityProfile: CapabilityProfile;
      readonly localApprovalMode: "standard" | "accept-edits";
      readonly workspaceAuthority: WorkspaceAuthority;
      readonly parentEnvironmentKind?: EnvironmentKind;
      readonly parentAttachedRepoIds?: ReadonlySet<string>;
      readonly parentWritableRepoIds?: ReadonlySet<string>;
      readonly parentFolderCwd?: string | null;
      readonly parentSourceDirs?: readonly string[] | undefined;
    };
  }): Promise<SendTurnResult> {
    if (this.#isParentTurnAborted(params.parentTurnId, params.signal)) {
      throw new SidecarRpcError("ABORTED", "Parent turn was interrupted");
    }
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

    if (params.triggerKind === "subthread_report" && !thread.parentThreadId) {
      if (thread.archivedAt) {
        throw new SidecarRpcError(
          "INVALID_STATE",
          "Cannot deliver subthread report to an archived parent thread",
        );
      }
      if (this.#parentLastTurnUserInterrupted.has(thread.id)) {
        throw new SidecarRpcError(
          "INVALID_STATE",
          "Parent thread was interrupted by user; skipped subthread report",
        );
      }
      if (params.sourceChildThreadId) {
        const sourceChild = await this.#store
          .getThread(params.sourceChildThreadId)
          .catch(() => null);
        if (
          !sourceChild ||
          sourceChild.parentThreadId !== thread.id ||
          sourceChild.workspaceConnectionId !== thread.workspaceConnectionId
        ) {
          throw new SidecarRpcError(
            "POLICY_DENIED",
            "Source child subthread is not owned by this parent thread",
          );
        }
        const parentFolderCwd =
          typeof thread.environmentConfig["cwd"] === "string" &&
          thread.environmentConfig["cwd"].trim()
            ? thread.environmentConfig["cwd"].trim()
            : null;
        this.#assertChildWithinParentScope({
          child: sourceChild,
          parentProfile: thread.executionPolicy.capabilityProfile,
          parentEnvironmentKind: thread.environmentKind,
          parentAttachedRepoIds: this.#collectParentAttachedRepoIds(thread),
          parentWritableRepoIds: this.#collectParentWritableRepoIds(thread),
          parentFolderCwd,
          parentSourceDirs: this.#collectParentSourceDirs(thread),
          operation: "read",
        });
      }
    }

    const readOnlyParentWorktreeId =
      thread.environmentConfig["readOnlyParentWorktree"] === true &&
      typeof thread.environmentConfig["parentWorktreeThreadId"] === "string"
        ? thread.environmentConfig["parentWorktreeThreadId"]
        : null;
    if (readOnlyParentWorktreeId) {
      this.#inFlightReadOnlyChildSpawns.set(
        readOnlyParentWorktreeId,
        (this.#inFlightReadOnlyChildSpawns.get(readOnlyParentWorktreeId) ?? 0) +
          1,
      );
    }
    try {
      if (
        readOnlyParentWorktreeId &&
        this.#worktreeRemovingParents.has(readOnlyParentWorktreeId)
      ) {
        throw new SidecarRpcError(
          "CONFLICT",
          "Parent worktree is currently being removed",
        );
      }

    const threadApprovalMode: LocalApprovalMode =
      thread.executionPolicy.localApprovalMode ?? "standard";
    if (params.parentCeiling) {
      if (
        params.parentCeiling.parentEnvironmentKind !== undefined &&
        params.parentCeiling.parentAttachedRepoIds !== undefined &&
        params.parentCeiling.parentWritableRepoIds !== undefined
      ) {
        this.#assertChildWithinParentScope({
          child: thread,
          parentProfile: params.parentCeiling.capabilityProfile,
          parentApprovalCeiling: params.parentCeiling.localApprovalMode,
          parentEnvironmentKind: params.parentCeiling.parentEnvironmentKind,
          parentAttachedRepoIds: params.parentCeiling.parentAttachedRepoIds,
          parentWritableRepoIds: params.parentCeiling.parentWritableRepoIds,
          parentFolderCwd: params.parentCeiling.parentFolderCwd ?? null,
          parentSourceDirs: params.parentCeiling.parentSourceDirs,
          operation: "message",
        });
      } else {
        if (
          CAPABILITY_PROFILE_RANK[thread.executionPolicy.capabilityProfile] >
          CAPABILITY_PROFILE_RANK[params.parentCeiling.capabilityProfile]
        ) {
          throw new SidecarRpcError(
            "POLICY_DENIED",
            `Child thread capabilityProfile '${thread.executionPolicy.capabilityProfile}' exceeds parent ceiling '${params.parentCeiling.capabilityProfile}'`,
          );
        }
        if (
          threadApprovalMode === "full-access" ||
          LOCAL_APPROVAL_MODE_RANK[threadApprovalMode] >
            LOCAL_APPROVAL_MODE_RANK[params.parentCeiling.localApprovalMode]
        ) {
          throw new SidecarRpcError(
            "POLICY_DENIED",
            `Child thread localApprovalMode '${threadApprovalMode}' exceeds parent ceiling '${params.parentCeiling.localApprovalMode}'`,
          );
        }
      }
    }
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

    if (params.mode === "drain_queued" && params.queuedInputId) {
      const head = await this.#store.peekHeadQueuedInput(params.threadId);
      if (
        head &&
        head.id === params.queuedInputId &&
        (head.originatingEnvironmentRevisionId ?? null) !==
          (thread.activeEnvironmentRevisionId ?? null)
      ) {
        throw new SidecarRpcError(
          "ENVIRONMENT_CHANGED",
          `Queued follow-up '${head.id}' was created under a different environment revision and must be retargeted or cancelled before dispatching`,
        );
      }
    }

    if (params.parentCeiling) {
      rawPolicy = {
        ...rawPolicy,
        workspaceAuthority: intersectWorkspaceAuthority(
          rawPolicy.workspaceAuthority,
          params.parentCeiling.workspaceAuthority,
        ),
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
    const hasReferenceRoots = (thread.environmentRoots ?? []).some(
      (r) => r.role === "reference",
    );
    if (hasReferenceRoots && !this.#driverSupportsReferenceRepos(driver)) {
      throw new SidecarRpcError(
        "UNSUPPORTED_PROFILE",
        `Provider '${providerId}' does not support reference repositories`,
      );
    }
    if (
      thread.environmentKind === "granted-folder" &&
      thread.environmentConfig["zeroPrimary"] !== true &&
      thread.environmentConfig["readOnlyParentWorktree"] !== true
    ) {
      const explicitMultiRoots = (thread.environmentRoots ?? []).filter(
        (r) =>
          (r.role === "primary" || r.role === "writable") && r.access === "rw",
      );
      if (explicitMultiRoots.length > 1) {
        const supportsMulti =
          driver.capabilities.supportsAdditionalWritableRoots === true;
        const maxRoots = driver.capabilities.maxWritableRoots ?? 1;
        if (!supportsMulti || maxRoots < explicitMultiRoots.length) {
          throw new SidecarRpcError(
            "MULTI_ROOT_REQUIRES_WORKTREE",
            `Provider '${providerId}' does not support multiple scattered direct-checkout repositories; switch to isolated Git worktrees or use a parent folder`,
          );
        }
      }
    }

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
    } else {
      connectionMemberId = await this.#resolveWorkspaceMemberId(
        thread.workspaceConnectionId,
        thread.id,
      );
    }

    const grantedFolders = this.#getGrantedFoldersForPrincipal(
      thread.workspaceConnectionId,
      connectionMemberId,
    );
    const grantPins = this.#getGrantPinsForPrincipal(
      thread.workspaceConnectionId,
      connectionMemberId,
    );
    const resolvedCwd = this.#validateAllThreadEnvironmentRoots(
      thread.id,
      thread.environmentKind,
      thread.environmentConfig,
      thread.environmentRoots ?? [],
      grantedFolders,
      grantPins,
    );
    await this.#assertWorktreeRegisteredIfManaged(
      thread.environmentKind,
      thread.environmentConfig,
      resolvedCwd,
      grantedFolders,
    );
    await this.#validateRegisteredCheckoutsForThread(
      thread,
      connectionMemberId,
      grantedFolders,
    );

    const turnId = `turn-${randomUUID()}`;
    const principalKind = params.principalKind ?? "human";
    const triggerKind = params.triggerKind ?? "user_message";
    if (
      principalKind === "human" &&
      (triggerKind === "user_message" || triggerKind === "queued_follow_up")
    ) {
      this.#consecutiveSubthreadReportsByParent.delete(params.threadId);
      this.#parentLastTurnUserInterrupted.delete(params.threadId);
    }
    if (this.#isParentTurnAborted(params.parentTurnId, params.signal)) {
      throw new SidecarRpcError("ABORTED", "Parent turn was interrupted");
    }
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
      ...(params.sourceChildThreadId
        ? { sourceChildThreadId: params.sourceChildThreadId }
        : {}),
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
        if (this.#isParentTurnAborted(params.parentTurnId, params.signal)) {
          const cancelled = await this.#store
            .cancelQueuedInput({
              threadId: params.threadId,
              inputId: acceptedOrQueued.queuedInput.id,
              reason: "interrupted",
              errorCode: "ABORTED",
              errorMessage:
                "Parent turn was interrupted before follow-up could dispatch",
            })
            .catch(() => null);
          if (cancelled) {
            this.#emitThreadEvent(cancelled.event);
          }
          await this.#notifyWorkspaceThreadById(params.threadId);
          throw new SidecarRpcError("ABORTED", "Parent turn was interrupted");
        }
        if (triggerKind === "subthread_report" && thread.parentThreadId) {
          this.#queuedSubthreadReportChildInputIds.add(
            acceptedOrQueued.queuedInput.id,
          );
          if (this.#queuedSubthreadReportChildInputIds.size > 500) {
            const oldest = this.#queuedSubthreadReportChildInputIds
              .values()
              .next().value;
            if (oldest) this.#queuedSubthreadReportChildInputIds.delete(oldest);
          }
        }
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

      if (this.#isParentTurnAborted(params.parentTurnId, params.signal)) {
        await this.#terminalizeTurn({
          threadId: params.threadId,
          turnId: acceptedOrQueued.turn.id,
          status: "interrupted",
          reason: "parent_interrupted",
          errorMessage: "Parent turn was interrupted before child launched",
          dispatchNextQueued: false,
        }).catch(() => {});
        throw new SidecarRpcError("ABORTED", "Parent turn was interrupted");
      }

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
    } finally {
      if (readOnlyParentWorktreeId) {
        const remaining =
          (this.#inFlightReadOnlyChildSpawns.get(readOnlyParentWorktreeId) ??
            1) - 1;
        if (remaining <= 0) {
          this.#inFlightReadOnlyChildSpawns.delete(readOnlyParentWorktreeId);
        } else {
          this.#inFlightReadOnlyChildSpawns.set(
            readOnlyParentWorktreeId,
            remaining,
          );
        }
      }
    }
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
      entry.triggerKind = params.triggerKind;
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
      let leadPrefix: string | null = null;
      let envManifest: string | null = null;
      if (thread.isLead && !thread.parentThreadId) {
        const [wsRepos, childThreads] = await Promise.all([
          this.#store
            .listWorkspaceRepositories(
              thread.workspaceConnectionId,
              params.memberId,
            )
            .catch(() => []),
          this.#store
            .listChildThreads({ parentThreadId: thread.id })
            .catch(() => []),
        ]);
        leadPrefix = buildLeadCoordinatorPromptPrefix({
          thread,
          workspaceRepositories: wsRepos,
          childThreads,
        });
      }

      if (!sessionToUse.manifestDelivered) {
        sessionToUse.manifestDelivered = true;
        const liveSession = this.#sessionsByThread.get(thread.id);
        if (liveSession && liveSession.session.id === sessionToUse.session.id) {
          liveSession.manifestDelivered = true;
        }
        const worktreeBundleDir =
          typeof thread.environmentConfig["worktreeBundleDir"] === "string" &&
          thread.environmentConfig["worktreeBundleDir"].trim()
            ? thread.environmentConfig["worktreeBundleDir"].trim()
            : null;
        // Inject execution manifest on every fresh session (including Lead sessions
        // so worktree paths and per-repo AGENTS.md inventory are always surfaced),
        // skipping SQLite repo lookups when no manifest is needed.
        if (
          shouldInjectEnvironmentManifest({
            environmentKind: thread.environmentKind,
            roots: thread.environmentRoots ?? [],
            worktreeBundleDir,
          })
        ) {
          const wsRepos = await this.#store
            .listWorkspaceRepositories(
              thread.workspaceConnectionId,
              params.memberId,
              { includeArchived: true },
            )
            .catch(() => []);
          const repositoriesById = new Map(
            wsRepos.map((e) => [e.repository.id, e.repository]),
          );
          envManifest = buildThreadEnvironmentManifest({
            cwd: sessionToUse.session.cwd ?? "",
            environmentKind: thread.environmentKind,
            capabilityProfile: params.capabilityProfile,
            roots: thread.environmentRoots ?? [],
            repositoriesById,
            worktreeBundleDir,
            shellSandboxEnforced:
              params.driver.capabilities.shellSandboxEnforced === true,
          });
        }
      }

      const effectivePrompt = composePromptWithContextBlocks({
        prompt: params.prompt,
        fallbackHistorySummary: summaryToUse,
        leadPrefix,
        environmentManifest: envManifest,
      });

      if (abortController.signal.aborted || this.#closed) {
        return;
      }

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
        signal: abortController.signal,
      });
    };

    try {
      if (abortController.signal.aborted || this.#closed) {
        return;
      }

      // Acquire atomic, FIFO-fair, ancestor-aware checkout leases across all shared
      // writable / nested non-worktree roots and hold them until this turn becomes inactive.
      const leasePaths = this.#collectNonWorktreeWritableLeasePaths(thread);
      if (leasePaths.length > 0) {
        const releaseCheckoutLock = await this.#acquireCheckoutLeases(
          leasePaths,
          abortController.signal,
        );
        const entry = this.#activeTurns.get(turnId);
        if (!entry || abortController.signal.aborted || this.#closed) {
          releaseCheckoutLock();
          return;
        }
        entry.releaseCheckoutLock = releaseCheckoutLock;
        entry.heldLeasePaths = leasePaths;
      }

      // Bound concurrent provider startup for agent-spawned child subthreads so
      // spawning many children in parallel does not initialize more provider processes
      // than the SessionPool concurrency limit before acquiring a turn slot.
      if (
        thread.environmentConfig["agentSubthread"] === true &&
        this.#sessionPool
      ) {
        const releaseAgentLaunchPermit = await this.#acquireAgentLaunchPermit(
          abortController.signal,
        );
        const entryForPermit = this.#activeTurns.get(turnId);
        if (!entryForPermit || abortController.signal.aborted || this.#closed) {
          releaseAgentLaunchPermit();
          return;
        }
        entryForPermit.releaseAgentLaunchPermit = releaseAgentLaunchPermit;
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
          const currentGrantEpoch = await this.#getGrantEpoch(
            thread.workspaceConnectionId,
            params.memberId,
          );
          const omitFallback = await this.#shouldOmitFallbackHistory(
            thread.id,
            params.capabilityProfile,
            params.executionPolicy.localApprovalMode ?? "standard",
            currentGrantEpoch,
            params.connectionGeneration,
          );
          const freshSummary = omitFallback
            ? null
            : buildConversationResumeSummary(params.resumeMessages);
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

  async #shouldOmitFallbackHistory(
    threadId: string,
    currentProfile: CapabilityProfile,
    currentApprovalMode: LocalApprovalMode = "standard",
    currentGrantEpoch = 0,
    currentConnectionGeneration?: number,
  ): Promise<boolean> {
    if (currentGrantEpoch > 0) {
      return true;
    }
    let revisions: ThreadEnvironmentRevision[];
    let thread: ThreadSummary | null;
    let sessions: ProviderSession[];
    try {
      [revisions, thread, sessions] = await Promise.all([
        this.#store.listEnvironmentRevisions(threadId),
        this.#store.getThread(threadId),
        this.#store.listProviderSessions(threadId),
      ]);
    } catch {
      return true;
    }
    if (
      sessions.some(
        (ps) =>
          (ps.grantEpoch ?? 0) !== currentGrantEpoch ||
          (currentConnectionGeneration !== undefined &&
            ps.connectionGeneration != null &&
            ps.connectionGeneration !== currentConnectionGeneration),
      )
    ) {
      return true;
    }
    if (!thread || revisions.length === 0) {
      return true;
    }
    const activeRevId = thread.activeEnvironmentRevisionId ?? null;
    const currentIdx = activeRevId
      ? revisions.findIndex((r) => r.id === activeRevId)
      : revisions.length - 1;
    if (currentIdx === -1) {
      return true;
    }
    if (currentIdx === 0 && revisions.length === 1) {
      return false;
    }
    const currentRev = revisions[currentIdx]!;
    const rootSignature = (r: ThreadEnvironmentRoot): string =>
      JSON.stringify([
        r.repositoryId ?? null,
        r.checkoutId ?? null,
        r.resolvedRootPath,
        r.role,
        r.access,
      ]);
    const currentRootSigs = new Set(currentRev.roots.map(rootSignature));
    for (let i = 0; i < revisions.length; i++) {
      if (i === currentIdx) continue;
      const prev = revisions[i]!;
      if (
        CAPABILITY_PROFILE_RANK[prev.capabilityProfile] >
        CAPABILITY_PROFILE_RANK[currentProfile]
      ) {
        return true;
      }
      if (prev.localApprovalMode !== currentApprovalMode) {
        return true;
      }
      for (const prevRoot of prev.roots) {
        if (!currentRootSigs.has(rootSignature(prevRoot))) {
          return true;
        }
      }
    }
    return false;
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
    const grantedFolders = this.#getGrantedFoldersForPrincipal(
      params.thread.workspaceConnectionId,
      params.memberId,
    );
    const grantPins = this.#getGrantPinsForPrincipal(
      params.thread.workspaceConnectionId,
      params.memberId,
    );
    const desiredCwd = this.#validateAllThreadEnvironmentRoots(
      params.thread.id,
      params.thread.environmentKind,
      params.thread.environmentConfig,
      params.thread.environmentRoots ?? [],
      grantedFolders,
      grantPins,
    );
    await this.#validateRegisteredCheckoutsForThread(
      params.thread,
      params.memberId,
      grantedFolders,
    );
    const currentGrantEpoch = await this.#getGrantEpoch(
      params.thread.workspaceConnectionId,
      params.memberId,
    );
    const targetRevisionId = params.thread.activeEnvironmentRevisionId ?? null;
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
      const revisionMatchesExisting = Boolean(
        targetRevisionId &&
          existing?.session.environmentRevisionId &&
          existing.session.environmentRevisionId === targetRevisionId,
      );
      const structuralMatch =
        !forceFresh &&
        existing &&
        revisionMatchesExisting &&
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
        existing.grantEpoch === currentGrantEpoch &&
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
          targetRevisionId !== null &&
          existing.session.environmentRevisionId != null &&
          existing.session.environmentRevisionId === targetRevisionId &&
          existing.connectionGeneration === params.connectionGeneration &&
          existing.grantEpoch === currentGrantEpoch &&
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
      } else if (
        !forceFresh &&
        targetRevisionId !== null &&
        params.driver.capabilities.durableResume
      ) {
        const prior = [...params.providerSessions]
          .reverse()
          .find(
            (ps) =>
              ps.environmentRevisionId != null &&
              ps.environmentRevisionId === targetRevisionId &&
              ps.connectionGeneration != null &&
              ps.connectionGeneration === params.connectionGeneration &&
              (ps.grantEpoch ?? 0) === currentGrantEpoch &&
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
          const currentGrantedFolders = this.#getGrantedFoldersForPrincipal(
            latestSnap.thread.workspaceConnectionId,
            params.memberId,
          );
          const currentGrantPins = this.#getGrantPinsForPrincipal(
            latestSnap.thread.workspaceConnectionId,
            params.memberId,
          );
          const currentCwd = this.#validateAllThreadEnvironmentRoots(
            params.thread.id,
            latestSnap.thread.environmentKind,
            latestSnap.thread.environmentConfig,
            latestSnap.thread.environmentRoots ?? [],
            currentGrantedFolders,
            currentGrantPins,
          );
          await this.#validateRegisteredCheckoutsForThread(
            latestSnap.thread,
            params.memberId,
            currentGrantedFolders,
          );
          const latestEpoch = await this.#getGrantEpoch(
            latestSnap.thread.workspaceConnectionId,
            params.memberId,
          );
          if (
            latestSnap.thread.workspaceConnectionId !==
              params.thread.workspaceConnectionId ||
            latestSnap.thread.executionPolicy.capabilityProfile !==
              params.capabilityProfile ||
            latestSnap.thread.environmentKind !==
              params.thread.environmentKind ||
            (latestSnap.thread.activeEnvironmentRevisionId ?? null) !==
              targetRevisionId ||
            latestEpoch !== currentGrantEpoch ||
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

      const activeRev = await this.#store
        .getActiveEnvironmentRevision(params.thread.id)
        .catch(() => null);
      const revRoots =
        activeRev?.roots ?? params.thread.environmentRoots ?? [];
      const refRootsRaw = revRoots.filter((r) => r.role === "reference");
      let gatewayReferenceRoots: ReferenceRepoRoot[] = [];
      if (refRootsRaw.length > 0) {
        const wsRepos = await this.#store
          .listWorkspaceRepositories(
            params.thread.workspaceConnectionId,
            params.memberId,
            { includeArchived: true },
          )
          .catch(() => []);
        const repoById = new Map(wsRepos.map((e) => [e.repository.id, e.repository]));
        gatewayReferenceRoots = refRootsRaw.map((r) => {
          const meta = r.repositoryId ? repoById.get(r.repositoryId) : undefined;
          let pinnedIdentity;
          try {
            pinnedIdentity = pinDirectoryIdentity(r.resolvedRootPath);
          } catch (pinErr) {
            const msg = pinErr instanceof Error ? pinErr.message : String(pinErr);
            throw new SidecarRpcError(
              "PIN_FAILED",
              `Failed to pin reference repository root "${r.resolvedRootPath}": ${msg}`,
            );
          }
          return {
            repositoryId: r.repositoryId,
            shortTag: meta?.shortTag ?? null,
            name: meta?.name ?? null,
            rootPath: r.resolvedRootPath,
            pinnedIdentity,
          };
        });
      }

      const subthreadToolsEnabled =
        !params.thread.parentThreadId &&
        !isUnattendedPrincipal(params.principalKind, params.triggerKind);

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
          ...(params.providerId === "agy"
            ? { toolsListUpstreamTimeoutMs: AGY_TOOLS_LIST_UPSTREAM_TIMEOUT_MS }
            : {}),
          ...(gatewayReferenceRoots.length > 0
            ? {
                referenceRoots: gatewayReferenceRoots,
                getGrantedFolders: () =>
                  this.#getGrantedFoldersForPrincipal(
                    params.thread.workspaceConnectionId,
                    params.memberId,
                  ),
              }
            : {}),
          ...(subthreadToolsEnabled
            ? {
                subthreadToolExecutor: (toolName, args, signal, parentTurnId) =>
                  this.#executeSubthreadTool({
                    parentThreadId: params.thread.id,
                    parentTurnId,
                    workspaceConnectionId: params.thread.workspaceConnectionId,
                    memberId: params.memberId,
                    toolName,
                    args,
                    signal,
                  }),
              }
            : {}),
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
        configGeneration: activeRev?.revisionNumber ?? 1,
        connectionGeneration: params.connectionGeneration,
        grantEpoch: currentGrantEpoch,
        capabilityProfile: params.capabilityProfile,
        environmentKind: params.thread.environmentKind,
        cwd: desiredCwd,
        environmentRevisionId: targetRevisionId ?? activeRev?.id ?? null,
        status: "active",
        createdAt: now,
        updatedAt: now,
      };
      await this.#store.upsertProviderSession(sessionRecord);

      try {
        const isBundleWorktree =
          params.thread.environmentKind === "git-worktree" &&
          typeof params.thread.environmentConfig["worktreeBundleId"] ===
            "string" &&
          params.thread.environmentConfig["worktreeBundleId"].trim().length > 0;
        const isZeroPrimary =
          params.thread.environmentConfig["zeroPrimary"] === true;
        // Include rw nested Git roots alongside parent folder in writableRoots so
        // OS sandboxes (e.g. Codex workspaceWrite) automatically protect every
        // nested <child>/.git directory as read-only (ADR 0101 §4).
        const sessionWritableRoots: string[] = isBundleWorktree
          ? revRoots
              .filter(
                (r) =>
                  (r.role === "primary" || r.role === "writable") &&
                  r.access === "rw" &&
                  r.worktreePath !== null,
              )
              .map((r) => r.worktreePath!)
          : params.thread.environmentKind === "granted-folder" &&
              !isZeroPrimary &&
              params.capabilityProfile !== "folder-read"
            ? revRoots
                .filter(
                  (r) =>
                    (r.role === "primary" ||
                      r.role === "writable" ||
                      r.role === "nested") &&
                    r.access === "rw",
                )
                .map((r) => r.resolvedRootPath)
            : [];
        // Reference repositories (role === "reference") are STRICTLY host-mediated
        // via the oe_ref_* MCP gateway (ADR 0097 / ADR 0101) and MUST NEVER be
        // passed into provider-native readableRoots or additionalDirectories.
        // Only non-reference folder-read working roots belong in readableRoots.
        const sessionReadableRoots: string[] =
          params.thread.environmentKind === "granted-folder" &&
          !isZeroPrimary &&
          params.capabilityProfile === "folder-read"
            ? revRoots
                .filter(
                  (r) =>
                    r.role === "primary" ||
                    r.role === "writable" ||
                    r.role === "nested",
                )
                .map((r) => r.resolvedRootPath)
            : [];

        const connForPrompt = this.#connectionRegistry?.getConnection(
          params.thread.workspaceConnectionId,
        );
        const systemPromptBlocks = [
          buildBusinessModeContext({
            workspaceName: connForPrompt?.name ?? null,
            environmentKind: params.thread.environmentKind,
            capabilityProfile: params.capabilityProfile,
          }),
          buildSubthreadToolsContext({
            isChildThread: Boolean(params.thread.parentThreadId),
            subthreadToolsEnabled:
              subthreadToolsEnabled &&
              Boolean(gatewayUrl && gatewayToken && this.#gateway),
          }),
        ].filter((b): b is string => typeof b === "string" && b.trim().length > 0);
        const systemPromptAppend =
          systemPromptBlocks.length > 0 ? systemPromptBlocks.join("\n\n") : null;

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
          ...(sessionWritableRoots.length > 0
            ? { writableRoots: sessionWritableRoots }
            : {}),
          ...(sessionReadableRoots.length > 0
            ? { readableRoots: sessionReadableRoots }
            : {}),
          model: params.model,
          effort: params.effort,
          gatewayUrl,
          gatewayToken,
          ...(systemPromptAppend ? { systemPromptAppend } : {}),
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
    const omitFallbackForDowngradeOrDrop =
      fallbackHistorySummary === null &&
      !resumeRemoteSessionId &&
      params.resumeMessages.length > 0 &&
      params.providerSessions.length > 0
        ? await this.#shouldOmitFallbackHistory(
            params.thread.id,
            params.capabilityProfile,
            params.executionPolicy.localApprovalMode ?? "standard",
            currentGrantEpoch,
            params.connectionGeneration,
          )
        : false;
    if (
      fallbackHistorySummary === null &&
      !omitFallbackForDowngradeOrDrop &&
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
      const omitFallback = await this.#shouldOmitFallbackHistory(
        params.thread.id,
        params.capabilityProfile,
        params.executionPolicy.localApprovalMode ?? "standard",
        currentGrantEpoch,
        params.connectionGeneration,
      );
      fallbackHistorySummary = omitFallback
        ? null
        : buildConversationResumeSummary(params.resumeMessages);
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
        grantEpoch: currentGrantEpoch,
        gatewaySessionId: started.gatewaySessionId,
        fallbackHistorySummary,
        manifestDelivered: resumedFromRemoteSessionId !== null,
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

    if (
      snapshot.thread.parentThreadId &&
      (effectiveStatus === "completed" ||
        effectiveStatus === "failed" ||
        effectiveStatus === "unknown_outcome" ||
        effectiveStatus === "interrupted")
    ) {
      if (effectiveStatus === "completed") {
        const parent = await this.#store
          .getThread(snapshot.thread.parentThreadId)
          .catch(() => null);
        if (parent) {
          const parentEv = await this.#store
            .appendThreadEvent({
              threadId: parent.id,
              kind: "thread_updated",
              payload: {
                thread: parent,
                reason: "metadata",
                childThreadId: snapshot.thread.id,
                childTitle: snapshot.thread.title,
                childTurnStatus: effectiveStatus,
              },
            })
            .catch(() => null);
          if (parentEv) {
            this.#emitThreadEvent(parentEv);
          }
        }
      }
      this.#scheduleSubthreadReportToParent({
        childThread: snapshot.thread,
        childTurnId: params.turnId,
        status: effectiveStatus,
        assistantMessage: existingAssistantMsg ?? null,
        errorMessage: effectiveErrorMessage,
      });
    }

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
      await this.#dispatchNextQueuedInput(params.threadId, {
        afterInterrupt: effectiveStatus === "interrupted",
      });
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

  async #dispatchNextQueuedInput(
    threadId: string,
    opts?: { readonly afterInterrupt?: boolean },
  ): Promise<void> {
    if (this.#closed) return;
    let head: QueuedInput | null = null;
    let isSubthreadReport = false;
    let isChildSubthreadReportFollowUp = false;
    let reportSourceChildId: string | undefined;
    const queuedOwnerThread = await this.#store
      .getThread(threadId)
      .catch(() => null);
    const isChildThread = Boolean(queuedOwnerThread?.parentThreadId);
    while (true) {
      head = await this.#store.peekHeadQueuedInput(threadId);
      if (!head) return;
      const persistedTrigger = head.triggerKind ?? null;
      isChildSubthreadReportFollowUp =
        isChildThread &&
        (persistedTrigger === "subthread_report" ||
          this.#queuedSubthreadReportChildInputIds.has(head.id));
      isSubthreadReport =
        !isChildThread &&
        (persistedTrigger === "subthread_report" ||
          this.#queuedSubthreadReportIds.has(head.id) ||
          (persistedTrigger === null && isSubthreadReportText(head.text)));
      if (!isSubthreadReport) {
        break;
      }
      reportSourceChildId =
        head.sourceChildThreadId ??
        this.#queuedSubthreadReportSourceChildIds.get(head.id) ??
        head.text.match(/\nid=([^\s|]+)/)?.[1];
      const parentThread = await this.#store
        .getThread(threadId)
        .catch(() => null);
      if (!parentThread || parentThread.archivedAt) {
        const cancelled = await this.#store
          .cancelQueuedInput({
            threadId,
            inputId: head.id,
            reason: "rejected",
            errorCode: "ARCHIVED",
            errorMessage:
              "Parent thread is archived; skipped queued subthread report",
          })
          .catch(() => null);
        this.#queuedSubthreadReportIds.delete(head.id);
        this.#queuedSubthreadReportSourceChildIds.delete(head.id);
        if (!cancelled) return;
        this.#emitThreadEvent(cancelled.event);
        await this.#notifyWorkspaceThreadById(threadId);
        continue;
      }
      if (
        opts?.afterInterrupt ||
        this.#parentLastTurnUserInterrupted.has(threadId)
      ) {
        const cancelled = await this.#store
          .cancelQueuedInput({
            threadId,
            inputId: head.id,
            reason: "interrupted",
            errorCode: "INTERRUPTED",
            errorMessage:
              "Skipped queued subthread report after parent thread was interrupted",
          })
          .catch(() => null);
        this.#queuedSubthreadReportIds.delete(head.id);
        this.#queuedSubthreadReportSourceChildIds.delete(head.id);
        if (!cancelled) return;
        this.#emitThreadEvent(cancelled.event);
        await this.#notifyWorkspaceThreadById(threadId);
        continue;
      }
      break;
    }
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
        triggerKind:
          isSubthreadReport || isChildSubthreadReportFollowUp
            ? "subthread_report"
            : "queued_follow_up",
        ...(isSubthreadReport && reportSourceChildId
          ? { sourceChildThreadId: reportSourceChildId }
          : {}),
        queuedInputId: head.id,
        mode: "drain_queued",
      });
      this.#queuedSubthreadReportIds.delete(head.id);
      this.#queuedSubthreadReportSourceChildIds.delete(head.id);
      this.#queuedSubthreadReportChildInputIds.delete(head.id);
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
      this.#queuedSubthreadReportIds.delete(head.id);
      this.#queuedSubthreadReportSourceChildIds.delete(head.id);
      this.#queuedSubthreadReportChildInputIds.delete(head.id);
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
      this.#parentLastTurnUserInterrupted.add(threadId);

      // Signal the live provider driver BEFORE awaiting SQLite terminalization so
      // providers like GeminiAcpDriver latch interruptRequested synchronously and
      // cannot launch an auto-continuation prompt while terminalization is in flight.
      const session = this.#sessionsByThread.get(threadId);
      const driverInterruptPromise = session
        ? this.#runWithDeadline(
            () => session.handle.interrupt(),
            this.#interruptTimeoutMs,
          )
        : null;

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

      if (session && driverInterruptPromise) {
        const { timedOut } = await driverInterruptPromise;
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
        await this.#dispatchNextQueuedInput(threadId, { afterInterrupt: true });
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

  async retargetQueuedInput(params: {
    readonly threadId: string;
    readonly inputId: string;
  }): Promise<{ readonly queuedInput: QueuedInput }> {
    return this.#enqueueThread(params.threadId, async () => {
      const snap = await this.#store.getTurnLifecycleState(params.threadId, {
        includeQueued: false,
      });
      await this.#assertThreadPrincipalAccess(
        params.threadId,
        snap.thread.workspaceConnectionId,
      );
      const res = await this.#store.retargetQueuedInput(params);
      this.#emitThreadEvent(res.event);
      await this.#notifyWorkspaceThreadById(params.threadId);
      const hasActiveTurn = snap.turns.some(
        (t) =>
          t.status === "accepted" ||
          t.status === "running" ||
          t.status === "waiting_interaction",
      );
      if (!hasActiveTurn && snap.thread.status !== "unknown_outcome") {
        await this.#dispatchNextQueuedInput(params.threadId);
      }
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
      this.#queuedSubthreadReportIds.delete(params.inputId);
      this.#queuedSubthreadReportSourceChildIds.delete(params.inputId);
      this.#queuedSubthreadReportChildInputIds.delete(params.inputId);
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
      await this.#ensureGrantPinsHydrated();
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
            await this.#notifyWorkspaceThreadById(params.threadId);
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
        await this.#notifyWorkspaceThreadById(params.threadId);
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
      await this.#notifyWorkspaceThreadById(params.threadId);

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

  async attachRecord(params: {
    readonly threadId: string;
    readonly workspaceId?: string;
    readonly module: string;
    readonly entity: string;
    readonly recordId: string;
    readonly label: string;
    readonly linkRole?: ThreadRecordLinkRole;
  }): Promise<{ readonly record: ThreadRecord }> {
    if (
      params.linkRole !== undefined &&
      params.linkRole !== "primary" &&
      params.linkRole !== "linked" &&
      params.linkRole !== "referenced"
    ) {
      throw new SidecarRpcError(
        "INVALID_ARGUMENT",
        `Invalid linkRole '${String(params.linkRole)}'`,
      );
    }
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
      let resolvedWorkspaceId = params.workspaceId;
      if (!resolvedWorkspaceId) {
        const conn = await this.#getConnectionForWorkspace(
          thread.workspaceConnectionId,
        );
        resolvedWorkspaceId =
          conn?.installationId || thread.workspaceConnectionId;
      }
      const res = await this.#store.upsertThreadRecord({
        threadId: params.threadId,
        workspaceId: resolvedWorkspaceId,
        module: params.module,
        entity: params.entity,
        recordId: params.recordId,
        label: params.label,
        linkRole: params.linkRole ?? "linked",
      });
      this.#emitThreadEvent(res.event);
      return { record: res.record };
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#unsubscribeRevocation?.();
    this.#unsubscribeRevocation = null;
    this.#unsubscribeConnChange?.();
    this.#unsubscribeConnChange = null;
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
      try {
        active.releaseCheckoutLock?.();
      } catch {
        // Ignore checkout lock release error during shutdown
      }
      try {
        active.releaseAgentLaunchPermit?.();
      } catch {
        // Ignore agent launch permit release error during shutdown
      }
    }
    const pendingAgentWaiters = this.#agentLaunchWaiters.splice(0);
    for (const waiter of pendingAgentWaiters) {
      if (waiter.signal && waiter.onAbort) {
        waiter.signal.removeEventListener("abort", waiter.onAbort);
      }
      try {
        waiter.reject(new Error("ThreadHost is closed"));
      } catch {
        // ignore
      }
    }
    this.#agentLaunchInFlight = 0;
    this.#activeTurns.clear();
    for (const waiters of this.#turnInactiveWaiters.values()) {
      for (const resolve of waiters) {
        try {
          resolve();
        } catch {
          // ignore
        }
      }
    }
    this.#turnInactiveWaiters.clear();
    this.#deferredTurnLaunches.clear();
    await Promise.allSettled(Array.from(this.#backgroundBatches.values()));
    this.#backgroundBatches.clear();
    await Promise.allSettled(Array.from(this.#agentSpawnChains.values()));
    this.#agentSpawnChains.clear();
    await Promise.allSettled(Array.from(this.#backgroundSubthreadReports));
    this.#backgroundSubthreadReports.clear();
    this.#reportedChildTurnIds.clear();
    this.#consecutiveSubthreadReportsByParent.clear();
    this.#queuedSubthreadReportIds.clear();
    this.#queuedSubthreadReportSourceChildIds.clear();
    this.#queuedSubthreadReportChildInputIds.clear();
    this.#parentLastTurnUserInterrupted.clear();
    this.#worktreeRemovingParents.clear();
    this.#inFlightReadOnlyChildSpawns.clear();
    await Promise.allSettled(Array.from(this.#pendingConnectionRetirements));
    this.#pendingConnectionRetirements.clear();
    await this.#pinSyncChain.catch(() => {});
    this.#notifyActiveTurns();
  }
}
