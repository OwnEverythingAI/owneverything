import { randomUUID } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type {
  EnvironmentKind,
  ExecutionPolicy,
  ThreadAttachment,
} from "../providers/types.ts";
import type {
  ChildOutcomeSummary,
  ChildProcessRecord,
  ComposeDraftState,
  DelegationBatch,
  DelegationBatchChildStatus,
  DeviceExecutionGrant,
  DraftEnvironmentSelection,
  DraftLinkedRecord,
  EnvironmentRuntimeKind,
  InteractionKind,
  InteractionStatus,
  LocalApprovalMode,
  LocalCheckoutValidationState,
  LocalRepositoryCheckout,
  ManagedWorktreeBundle,
  ManagedWorktreeBundleStatus,
  ManagedWorktreeMember,
  ManagedWorktreeMemberStatus,
  MessageRole,
  ParentFolderExclusion,
  PausedCheckpointEntry,
  ProjectDefaultDismissal,
  ProjectDefaultEnvironment,
  ProviderSession,
  QueuedInput,
  RememberedComposerDefaults,
  RepoRootAccess,
  RepoRootRole,
  RepositoryKind,
  SpawnChildThreadSpec,
  ThreadEnvironmentRevision,
  ThreadEvent,
  ThreadGetEventsResult,
  ThreadGetMessageBlobResult,
  ThreadGetMessagesResult,
  ThreadInteraction,
  ThreadMessage,
  ThreadMessageContent,
  ThreadRecord,
  ThreadResolutionState,
  ThreadSearchHit,
  ThreadSnapshot,
  ThreadSummary,
  ThreadTurn,
  ThreadViewState,
  ThreadWorkspaceBinding,
  ToolExecution,
  ToolExecutionStatus,
  TurnStatus,
  WorkspaceAuthorityPolicy,
  WorkspaceConnection,
  WorkspaceEnvironment,
  WorkspaceRepository,
  WorkspaceRepositoryWithCheckout,
} from "../types.ts";

export interface ThreadEnvironmentRootInput {
  readonly id?: string;
  readonly repositoryId?: string | null;
  readonly checkoutId?: string | null;
  readonly role: RepoRootRole;
  readonly access: RepoRootAccess;
  readonly resolvedRootPath: string;
  readonly repoRootPath?: string | null;
  readonly worktreePath?: string | null;
  readonly worktreeBranch?: string | null;
  readonly baseRef?: string | null;
  readonly managedWorktree?: boolean;
  readonly worktreeRemovedAt?: string | null;
  readonly parentRootRepositoryId?: string | null;
  readonly worktreeBundleMemberId?: string | null;
}

export interface ThreadStoreOptions {
  readonly dbPath: string;
  readonly blobsDir?: string;
  readonly workerPath?: string;
}

export interface StrandedTurnRecord {
  readonly turn: ThreadTurn;
  readonly pendingInteractions: readonly ThreadInteraction[];
  readonly toolExecutions: readonly ToolExecution[];
}

export interface TurnLifecycleState {
  readonly thread: ThreadSummary;
  readonly turns: readonly ThreadTurn[];
  readonly turn: ThreadTurn | null;
  readonly interactions: readonly ThreadInteraction[];
  readonly toolExecutions: readonly ToolExecution[];
  readonly queuedInputs: readonly QueuedInput[];
  readonly providerSessions: readonly ProviderSession[];
  readonly assistantMessageForTurn: ThreadMessage | null;
  readonly resumeMessages: readonly ThreadMessage[];
  readonly activeTurnAttachments: readonly ThreadAttachment[];
}

interface WorkerResponse {
  readonly id: string;
  readonly ok: boolean;
  readonly result?: unknown;
  readonly error?: string;
}

export function resolveSqliteWorkerPath(moduleDir?: string): string {
  const here = moduleDir ?? path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, "sqlite-worker.mjs"),
    path.join(here, "store", "sqlite-worker.mjs"),
    path.join(here, "sqlite-worker.ts"),
    path.join(here, "store", "sqlite-worker.ts"),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return candidates[0]!;
}

export class ThreadStore {
  readonly dbPath: string;
  readonly blobsDir: string;
  readonly workerPath: string;
  readonly #worker: Worker;
  readonly #pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  #closed = false;
  #closing = false;
  #closePromise: Promise<void> | null = null;

  private constructor(
    dbPath: string,
    blobsDir: string,
    workerPath: string,
    worker: Worker,
  ) {
    this.dbPath = dbPath;
    this.blobsDir = blobsDir;
    this.workerPath = workerPath;
    this.#worker = worker;

    worker.on("message", (msg: WorkerResponse) => {
      const entry = this.#pending.get(msg.id);
      if (!entry) return;
      this.#pending.delete(msg.id);
      if (msg.ok) {
        entry.resolve(msg.result);
      } else {
        entry.reject(new Error(msg.error ?? "SQLite worker RPC failed"));
      }
    });

    worker.on("error", (err) => {
      this.#rejectAllPending(
        err instanceof Error ? err : new Error(String(err)),
      );
    });

    worker.on("exit", (code) => {
      this.#closed = true;
      this.#rejectAllPending(
        new Error(`SQLite worker exited with code ${code}`),
      );
    });
  }

  static async open(options: ThreadStoreOptions): Promise<ThreadStore> {
    const dbPath = path.resolve(options.dbPath);
    const blobsDir = path.resolve(
      options.blobsDir ?? path.join(path.dirname(dbPath), "blobs"),
    );
    const workerPath = options.workerPath ?? resolveSqliteWorkerPath();
    const worker = new Worker(workerPath, {
      workerData: { dbPath, blobsDir },
    });
    const store = new ThreadStore(dbPath, blobsDir, workerPath, worker);
    // Wait until schema migrations & pragmas are complete before returning.
    await store.getSchemaInfo();
    return store;
  }

  #rejectAllPending(err: Error): void {
    for (const [id, entry] of this.#pending.entries()) {
      this.#pending.delete(id);
      entry.reject(err);
    }
  }

  #call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.#closed || (this.#closing && method !== "close")) {
      return Promise.reject(new Error("ThreadStore is closed"));
    }
    const id = randomUUID();
    return new Promise<T>((resolve, reject) => {
      this.#pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
      });
      this.#worker.postMessage({ id, method, params });
    });
  }

  async close(): Promise<void> {
    if (this.#closePromise) return this.#closePromise;
    this.#closePromise = (async () => {
      if (!this.#closed) {
        this.#closing = true;
        try {
          await this.#call("close");
        } catch {
          // ignore if worker already closed
        }
        this.#closed = true;
        await this.#worker.terminate();
        this.#rejectAllPending(new Error("ThreadStore is closed"));
      }
    })();
    return this.#closePromise;
  }

  getSchemaInfo(): Promise<{
    migrations: Array<{ version: number; applied_at: string }>;
    pragmas: Record<string, unknown>;
    tables: string[];
  }> {
    return this.#call("get_schema_info");
  }

  upsertConnection(
    connection: WorkspaceConnection,
  ): Promise<WorkspaceConnection> {
    return this.#call("upsert_connection", { connection });
  }

  listConnections(): Promise<WorkspaceConnection[]> {
    return this.#call("list_connections");
  }

  getConnection(id: string): Promise<WorkspaceConnection | null> {
    return this.#call("get_connection", { id });
  }

  createThread(params: {
    readonly id: string;
    readonly title: string;
    readonly workspaceConnectionId: string;
    readonly executionPolicy: ExecutionPolicy;
    readonly environmentKind: string;
    readonly environmentConfig: Record<string, unknown>;
    readonly originKind: string;
    readonly originRef: string | null;
    readonly scheduleId?: string | null;
    readonly scheduleRunId?: string | null;
    readonly agentRunId?: string | null;
    readonly threadKey?: string | null;
    readonly section?: string;
    readonly pinned?: boolean;
    readonly parentThreadId?: string | null;
    readonly primaryRepositoryId?: string | null;
    readonly worktreeBundleId?: string | null;
    readonly environmentSelection?: DraftEnvironmentSelection | null;
    readonly environmentRoots?: readonly ThreadEnvironmentRootInput[];
    readonly connection?: WorkspaceConnection | null;
  }): Promise<{ thread: ThreadSummary; event: ThreadEvent }> {
    return this.#call("create_thread", params);
  }

  updateThreadRunMetadata(params: {
    readonly threadId: string;
    readonly originKind?: string;
    readonly originRef?: string | null;
    readonly scheduleId?: string | null;
    readonly scheduleRunId?: string | null;
    readonly agentRunId?: string | null;
    readonly threadKey?: string | null;
    readonly title?: string;
  }): Promise<ThreadSummary> {
    return this.#call("update_thread_run_metadata", params);
  }

  findThreadByScheduleOrRun(
    workspaceConnectionId: string,
    params: {
      readonly scheduleId?: string;
      readonly threadKey?: string;
      readonly scheduleRunId?: string;
      readonly agentRunId?: string;
      readonly installationId?: string;
      readonly memberId?: string;
    },
  ): Promise<ThreadSummary | null> {
    return this.#call("find_thread_by_schedule_or_run", {
      workspaceConnectionId,
      ...params,
    });
  }

  listThreads(params?: {
    readonly workspaceConnectionId?: string;
    readonly includeArchived?: boolean;
  }): Promise<ThreadSummary[]> {
    return this.#call("list_threads", params ?? {});
  }

  getThread(threadId: string): Promise<ThreadSummary | null> {
    return this.#call("get_thread", { threadId });
  }

  getTurnLifecycleState(
    threadId: string,
    options?: {
      readonly turnId?: string;
      readonly interactionId?: string;
      readonly includeQueued?: boolean;
      readonly includeSessions?: boolean;
      readonly includeResumeMessages?: boolean;
      readonly includeActiveAttachments?: boolean;
    },
  ): Promise<TurnLifecycleState> {
    return this.#call("get_turn_lifecycle_state", {
      threadId,
      ...(options?.turnId !== undefined ? { turnId: options.turnId } : {}),
      ...(options?.interactionId !== undefined
        ? { interactionId: options.interactionId }
        : {}),
      ...(options?.includeQueued !== undefined
        ? { includeQueued: options.includeQueued }
        : {}),
      ...(options?.includeSessions !== undefined
        ? { includeSessions: options.includeSessions }
        : {}),
      ...(options?.includeResumeMessages !== undefined
        ? { includeResumeMessages: options.includeResumeMessages }
        : {}),
      ...(options?.includeActiveAttachments !== undefined
        ? { includeActiveAttachments: options.includeActiveAttachments }
        : {}),
    });
  }

  getThreadSnapshot(
    threadId: string,
    options?: { readonly messageLimit?: number },
  ): Promise<ThreadSnapshot> {
    return this.#call("get_thread_snapshot", {
      threadId,
      ...(options?.messageLimit !== undefined
        ? { messageLimit: options.messageLimit }
        : {}),
    });
  }

  getMessages(params: {
    readonly threadId: string;
    readonly beforeSeq: number;
    readonly limit?: number;
  }): Promise<ThreadGetMessagesResult> {
    return this.#call("get_messages", params);
  }

  getMessage(
    threadId: string,
    messageId: string,
  ): Promise<ThreadMessage | null> {
    return this.#call("get_message", { threadId, messageId });
  }

  async getMessageBlob(
    threadId: string,
    messageId: string,
    options?: {
      readonly field?: "text" | "reasoning";
      readonly offset?: number;
      readonly maxBytes?: number;
    },
  ): Promise<ThreadGetMessageBlobResult> {
    const msg = await this.getMessage(threadId, messageId);
    if (!msg) {
      throw new Error(`Message not found: ${messageId}`);
    }
    const fullText =
      msg.blobPath !== null
        ? await this.readBlob(msg.blobPath)
        : (msg.content.text ?? "");
    const rawReasoningBlobPath = msg.content["reasoningBlobPath"];
    const fullReasoning =
      typeof rawReasoningBlobPath === "string" && rawReasoningBlobPath.length > 0
        ? await this.readBlob(rawReasoningBlobPath)
        : msg.content.reasoning;

    const field: "text" | "reasoning" =
      options?.field === "reasoning" ? "reasoning" : "text";
    const DEFAULT_CHUNK_BYTES = 2 * 1024 * 1024;
    const MAX_BLOB_ENVELOPE_BYTES = Math.floor(3.5 * 1024 * 1024);
    const offset =
      options?.offset !== undefined && Number.isFinite(options.offset)
        ? Math.max(0, Math.floor(options.offset))
        : 0;
    const rawMaxBytes =
      options?.maxBytes !== undefined && Number.isFinite(options.maxBytes)
        ? Math.max(1, Math.floor(options.maxBytes))
        : DEFAULT_CHUNK_BYTES;
    const maxSliceBytes = Math.min(MAX_BLOB_ENVELOPE_BYTES, rawMaxBytes);
    const envelopeCapBytes = Math.min(
      MAX_BLOB_ENVELOPE_BYTES,
      options?.maxBytes !== undefined && rawMaxBytes >= 512
        ? rawMaxBytes
        : MAX_BLOB_ENVELOPE_BYTES,
    );

    const alignUtf8End = (buf: Buffer, startOffset: number, candidateEnd: number): number => {
      const clamped = Math.min(buf.byteLength, Math.max(startOffset, candidateEnd));
      if (clamped >= buf.byteLength) return buf.byteLength;
      let adjusted = clamped;
      while (adjusted > startOffset && (buf[adjusted]! & 0xc0) === 0x80) {
        adjusted -= 1;
      }
      if (adjusted === startOffset) {
        let forward = startOffset + 1;
        while (forward < buf.byteLength && (buf[forward]! & 0xc0) === 0x80) {
          forward += 1;
        }
        return forward;
      }
      return adjusted;
    };

    const fitSliceToEnvelope = (
      buf: Buffer,
      startOffset: number,
      targetSliceBytes: number,
      buildCandidate: (
        sliceStr: string,
        byteLen: number,
        nextOffset: number | null,
        hasMore: boolean,
      ) => ThreadGetMessageBlobResult,
    ): ThreadGetMessageBlobResult => {
      const total = buf.byteLength;
      if (startOffset >= total) {
        return buildCandidate("", 0, null, false);
      }
      let end = alignUtf8End(buf, startOffset, startOffset + targetSliceBytes);
      let sliceStr = buf.subarray(startOffset, end).toString("utf8");
      let byteLen = end - startOffset;
      let hasMore = end < total;
      let nextOffset = hasMore ? end : null;
      let candidate = buildCandidate(sliceStr, byteLen, nextOffset, hasMore);
      let serializedBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");

      while (serializedBytes > envelopeCapBytes && end > startOffset) {
        const currentSpan = end - startOffset;
        const ratio = Math.max(0.25, (envelopeCapBytes / serializedBytes) * 0.9);
        const shrunkSpan = Math.max(
          1,
          currentSpan === 1 ? 0 : Math.min(currentSpan - 1, Math.floor(currentSpan * ratio)),
        );
        const nextEnd = alignUtf8End(buf, startOffset, startOffset + shrunkSpan);
        if (nextEnd >= end) {
          // Step down at least one codepoint if alignment didn't shrink
          let prev = end - 1;
          while (prev > startOffset && (buf[prev]! & 0xc0) === 0x80) {
            prev -= 1;
          }
          if (prev <= startOffset) break;
          end = prev;
        } else {
          end = nextEnd;
        }
        sliceStr = buf.subarray(startOffset, end).toString("utf8");
        byteLen = end - startOffset;
        hasMore = end < total;
        nextOffset = hasMore ? end : null;
        candidate = buildCandidate(sliceStr, byteLen, nextOffset, hasMore);
        serializedBytes = Buffer.byteLength(JSON.stringify(candidate), "utf8");
      }

      if (serializedBytes > MAX_BLOB_ENVELOPE_BYTES) {
        throw new Error(
          `PAYLOAD_TOO_LARGE: Message blob chunk (${serializedBytes} bytes) exceeds ${MAX_BLOB_ENVELOPE_BYTES} byte NDJSON cap`,
        );
      }
      return candidate;
    };

    const reasoningTotalByteLen =
      fullReasoning !== undefined ? Buffer.byteLength(fullReasoning, "utf8") : 0;

    if (field === "reasoning") {
      const rBuf = Buffer.from(fullReasoning ?? "", "utf8");
      return fitSliceToEnvelope(
        rBuf,
        offset,
        maxSliceBytes,
        (sliceStr, byteLen, nextOffset, hasMore) => ({
          messageId: msg.id,
          text: "",
          reasoning: sliceStr,
          byteLen,
          totalByteLen: rBuf.byteLength,
          nextOffset,
          hasMore,
          reasoningHasMore: hasMore,
          reasoningTotalByteLen: rBuf.byteLength,
        }),
      );
    }

    const textBuf = Buffer.from(fullText, "utf8");
    let inlineReasoning: string | undefined;
    let reasoningHasMore: boolean | undefined;

    if (offset === 0 && fullReasoning !== undefined) {
      const minTextReserve = Math.min(
        textBuf.byteLength,
        Math.max(128, Math.floor(envelopeCapBytes / 2)),
      );
      const probeWithReasoning: ThreadGetMessageBlobResult = {
        messageId: msg.id,
        text: "",
        reasoning: fullReasoning,
        byteLen: 0,
        totalByteLen: textBuf.byteLength,
        nextOffset: textBuf.byteLength > 0 ? 0 : null,
        hasMore: textBuf.byteLength > 0,
        reasoningHasMore: false,
        reasoningTotalByteLen,
      };
      const probeBytes = Buffer.byteLength(
        JSON.stringify(probeWithReasoning),
        "utf8",
      );
      if (probeBytes + minTextReserve <= envelopeCapBytes) {
        inlineReasoning = fullReasoning;
        reasoningHasMore = false;
      } else {
        inlineReasoning = undefined;
        reasoningHasMore = true;
      }
    }

    return fitSliceToEnvelope(
      textBuf,
      offset,
      maxSliceBytes,
      (sliceStr, byteLen, nextOffset, hasMore) => ({
        messageId: msg.id,
        text: sliceStr,
        ...(inlineReasoning !== undefined ? { reasoning: inlineReasoning } : {}),
        byteLen,
        totalByteLen: textBuf.byteLength,
        nextOffset,
        hasMore,
        ...(reasoningHasMore !== undefined ? { reasoningHasMore } : {}),
        ...(fullReasoning !== undefined ? { reasoningTotalByteLen } : {}),
      }),
    );
  }

  archiveThread(
    threadId: string,
    archived = true,
  ): Promise<{ thread: ThreadSummary; event: ThreadEvent }> {
    return this.#call("archive_thread", { threadId, archived });
  }

  updateThreadEnvironment(params: {
    readonly threadId: string;
    readonly executionPolicy: ExecutionPolicy;
    readonly environmentKind: string;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly environmentConfig: Record<string, unknown>;
    readonly primaryRepositoryId?: string | null;
    readonly worktreeBundleId?: string | null;
    readonly environmentSelection?: DraftEnvironmentSelection | null;
    readonly environmentRoots?: readonly ThreadEnvironmentRootInput[];
  }): Promise<{ thread: ThreadSummary; event: ThreadEvent }> {
    return this.#call("update_thread_environment", params);
  }

  getActiveEnvironmentRevision(
    threadId: string,
  ): Promise<ThreadEnvironmentRevision | null> {
    return this.#call("get_active_environment_revision", { threadId });
  }

  listEnvironmentRevisions(
    threadId: string,
  ): Promise<ThreadEnvironmentRevision[]> {
    return this.#call("list_environment_revisions", { threadId });
  }

  listChildThreads(params: {
    readonly parentThreadId: string;
    readonly includeArchived?: boolean;
  }): Promise<ThreadSummary[]> {
    return this.#call("list_child_threads", params);
  }

  setThreadLead(params: {
    readonly threadId: string;
    readonly isLead: boolean;
  }): Promise<{ readonly thread: ThreadSummary; readonly event: ThreadEvent }> {
    return this.#call("set_thread_lead", params);
  }

  setThreadResolution(params: {
    readonly threadId: string;
    readonly resolutionState: ThreadResolutionState;
    readonly outcome?: Partial<ChildOutcomeSummary> | null;
  }): Promise<{ readonly thread: ThreadSummary; readonly event: ThreadEvent }> {
    return this.#call("set_thread_resolution", params);
  }

  createOrGetDelegationBatch(params: {
    readonly id?: string;
    readonly parentThreadId: string;
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly idempotencyKey: string;
    readonly status?: DelegationBatch["status"];
    readonly maxConcurrency?: number;
    readonly specsHash?: string | null;
    readonly childSpecs: readonly SpawnChildThreadSpec[];
  }): Promise<{
    readonly batch: DelegationBatch;
    readonly existing: boolean;
    readonly conflict?: boolean;
  }> {
    return this.#call("create_or_get_delegation_batch", params);
  }

  updateDelegationBatch(params: {
    readonly id: string;
    readonly status?: DelegationBatch["status"];
    readonly childThreadIds?: readonly string[];
    readonly addChildThreadId?: string;
    readonly perChildStatusPatch?: Record<string, DelegationBatchChildStatus>;
  }): Promise<DelegationBatch> {
    return this.#call("update_delegation_batch", params);
  }

  listDelegationBatches(parentThreadId: string): Promise<DelegationBatch[]> {
    return this.#call("list_delegation_batches", { parentThreadId });
  }

  listLaunchingDelegationBatches(): Promise<DelegationBatch[]> {
    return this.#call("list_launching_delegation_batches", {});
  }

  getGrantEpoch(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
  }): Promise<{ readonly grantEpoch: number }> {
    return this.#call("get_grant_epoch", params);
  }

  bumpGrantEpoch(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
  }): Promise<{ readonly grantEpoch: number }> {
    return this.#call("bump_grant_epoch", params);
  }

  retireProviderSessionsForWorkspace(params: {
    readonly workspaceConnectionId: string;
    readonly memberId?: string;
  }): Promise<{ readonly retired: number }> {
    return this.#call("retire_provider_sessions_for_workspace", params);
  }

  retireProviderSessionsForCheckout(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly checkoutId: string;
    readonly repositoryId?: string;
  }): Promise<{ readonly retired: number }> {
    return this.#call("retire_provider_sessions_for_checkout", params);
  }

  getLocalCheckout(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly checkoutId: string;
  }): Promise<LocalRepositoryCheckout | null> {
    return this.#call("get_local_checkout", params);
  }

  listPrincipalGrantPins(principalKey?: string): Promise<
    Array<{
      readonly principalKey: string;
      readonly grantPath: string;
      readonly pinnedRealPath: string;
      readonly dev: number;
      readonly ino: number;
      readonly pinError: string | null;
      readonly updatedAt: string;
    }>
  > {
    return this.#call("list_principal_grant_pins", {
      ...(principalKey !== undefined ? { principalKey } : {}),
    });
  }

  upsertPrincipalGrantPin(params: {
    readonly principalKey: string;
    readonly grantPath: string;
    readonly pinnedRealPath: string;
    readonly dev: number;
    readonly ino: number;
    readonly pinError?: string | null;
  }): Promise<{ readonly ok: true }> {
    return this.#call("upsert_principal_grant_pin", params);
  }

  deletePrincipalGrantPin(
    principalKey: string,
    grantPath: string,
  ): Promise<{ readonly ok: true }> {
    return this.#call("delete_principal_grant_pin", {
      principalKey,
      grantPath,
    });
  }

  createThreadAndAcceptTurn(params: {
    readonly id: string;
    readonly turnId: string;
    readonly userMessageId: string;
    readonly title?: string;
    readonly workspaceConnectionId: string;
    readonly executionPolicy: ExecutionPolicy;
    readonly environmentKind: string;
    readonly environmentConfig: Record<string, unknown>;
    readonly originKind: string;
    readonly originRef: string | null;
    readonly scheduleId?: string | null;
    readonly scheduleRunId?: string | null;
    readonly agentRunId?: string | null;
    readonly threadKey?: string | null;
    readonly section?: string;
    readonly pinned?: boolean;
    readonly parentThreadId?: string | null;
    readonly primaryRepositoryId?: string | null;
    readonly worktreeBundleId?: string | null;
    readonly environmentSelection?: DraftEnvironmentSelection | null;
    readonly environmentRoots?: readonly ThreadEnvironmentRootInput[];
    readonly linkedRecords?: readonly {
      readonly workspaceId: string;
      readonly module: string;
      readonly entity: string;
      readonly recordId: string;
      readonly label: string;
      readonly linkRole: "primary" | "linked";
    }[];
    readonly connection?: WorkspaceConnection | null;
    readonly memberId?: string;
    readonly draftId?: string;
    readonly clearComposeDraft?: boolean;
    readonly text: string;
    readonly attachments: readonly ThreadAttachment[];
    readonly providerSessionId: string | null;
    readonly principalKind: string;
    readonly triggerKind: string;
    readonly sourceChildThreadId?: string | null;
    readonly providerId?: string;
    readonly model?: string | null;
    readonly effort?: string | null;
    readonly clientRequestId: string;
  }): Promise<{
    readonly idempotentHit: boolean;
    readonly thread: ThreadSummary;
    readonly turn: ThreadTurn;
    readonly userMessage: ThreadMessage;
    readonly event: ThreadEvent;
    readonly threadCreatedEvent: ThreadEvent;
    readonly updatedThreadEvents: readonly ThreadEvent[];
  }> {
    return this.#call("create_thread_and_accept_turn", params);
  }

  findThreadByClientRequestId(
    workspaceConnectionId: string,
    clientRequestId: string,
    memberId = "",
  ): Promise<ThreadSummary | null> {
    return this.#call("find_thread_by_client_request_id", {
      workspaceConnectionId,
      memberId,
      clientRequestId,
    });
  }

  getComposeDraft(
    workspaceConnectionId: string,
    memberId = "",
    connectionGeneration?: number,
  ): Promise<ComposeDraftState | null> {
    return this.#call("get_compose_draft", {
      workspaceConnectionId,
      memberId,
      ...(connectionGeneration !== undefined ? { connectionGeneration } : {}),
    });
  }

  setComposeDraft(params: {
    readonly workspaceConnectionId: string;
    readonly memberId?: string;
    readonly connectionGeneration?: number;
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
  }): Promise<ComposeDraftState> {
    return this.#call("set_compose_draft", params);
  }

  upsertComposeDraftAttachment(params: {
    readonly workspaceConnectionId: string;
    readonly memberId?: string;
    readonly connectionGeneration?: number;
    readonly draftId: string;
    readonly attachment: ThreadAttachment;
  }): Promise<ComposeDraftState> {
    return this.#call("upsert_compose_draft_attachment", params);
  }

  removeComposeDraftAttachment(params: {
    readonly workspaceConnectionId: string;
    readonly memberId?: string;
    readonly draftId?: string;
    readonly attachmentId: string;
  }): Promise<ComposeDraftState | null> {
    return this.#call("remove_compose_draft_attachment", params);
  }

  clearComposeDraftForConnection(
    workspaceConnectionId: string,
    memberId?: string,
  ): Promise<{ readonly deleted: number }> {
    return this.#call("clear_compose_draft_for_connection", {
      workspaceConnectionId,
      ...(memberId !== undefined ? { memberId } : {}),
    });
  }

  listActiveComposeDraftKeys(
    workspaceConnectionId?: string,
  ): Promise<
    Array<{
      readonly workspaceConnectionId: string;
      readonly memberId: string;
      readonly connectionGeneration: number;
      readonly draftId: string;
      readonly attachments: readonly ThreadAttachment[];
    }>
  > {
    return this.#call("list_active_compose_draft_keys", {
      ...(workspaceConnectionId !== undefined ? { workspaceConnectionId } : {}),
    });
  }

  getComposerDefaults(
    workspaceConnectionId: string,
    memberId = "",
    connectionGeneration?: number,
  ): Promise<RememberedComposerDefaults | null> {
    return this.#call("get_composer_defaults", {
      workspaceConnectionId,
      memberId,
      ...(connectionGeneration !== undefined ? { connectionGeneration } : {}),
    });
  }

  setComposerDefaults(params: {
    readonly workspaceConnectionId: string;
    readonly memberId?: string;
    readonly connectionGeneration?: number;
    readonly providerId?: string | null;
    readonly model?: string | null;
    readonly effort?: string | null;
    readonly environmentKind?: EnvironmentKind;
    readonly folderPath?: string | null;
    readonly preferWorktree?: boolean;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly autoAcceptEditsOptIn?: boolean;
    readonly environmentSelection?: DraftEnvironmentSelection | null;
  }): Promise<RememberedComposerDefaults> {
    return this.#call("set_composer_defaults", params);
  }

  clearComposerDefaultsForConnection(
    workspaceConnectionId: string,
    memberId?: string,
  ): Promise<{ readonly deleted: number }> {
    return this.#call("clear_composer_defaults_for_connection", {
      workspaceConnectionId,
      ...(memberId !== undefined ? { memberId } : {}),
    });
  }

  listWorkspaceRepositories(
    workspaceConnectionId: string,
    memberId = "",
    options?: { readonly includeArchived?: boolean },
  ): Promise<WorkspaceRepositoryWithCheckout[]> {
    return this.#call("list_workspace_repositories", {
      workspaceConnectionId,
      memberId,
      ...(options?.includeArchived !== undefined
        ? { includeArchived: options.includeArchived }
        : {}),
    });
  }

  upsertWorkspaceRepositoryAndCheckout(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly repositoryId?: string;
    readonly kind: RepositoryKind;
    readonly name: string;
    readonly shortTag: string;
    readonly normalizedRemoteUrl?: string | null;
    readonly scmHost?: string | null;
    readonly externalRepoFullName?: string | null;
    readonly externalRepoId?: string | null;
    readonly canonicalPath: string;
    readonly grantRef: string;
    readonly isPrimaryCheckout?: boolean;
    readonly validationState?: LocalCheckoutValidationState;
    readonly detectedRemoteUrl?: string | null;
    readonly currentBranch?: string | null;
    readonly headSha?: string | null;
    readonly dirtyFileCount?: number;
    readonly activeWorktreeCount?: number;
    readonly lastInspectedAt?: string | null;
    readonly autoDiscovered?: boolean;
  }): Promise<{
    readonly repository: WorkspaceRepository;
    readonly checkout: LocalRepositoryCheckout;
    readonly createdRepository: boolean;
    readonly createdCheckout: boolean;
  }> {
    return this.#call("upsert_workspace_repository_and_checkout", params);
  }

  updateWorkspaceRepository(params: {
    readonly workspaceConnectionId: string;
    readonly repositoryId: string;
    readonly name?: string;
    readonly shortTag?: string;
    readonly archive?: boolean;
  }): Promise<WorkspaceRepository> {
    return this.#call("update_workspace_repository", params);
  }

  removeLocalCheckout(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly checkoutId: string;
  }): Promise<{ readonly ok: true; readonly deleted: boolean }> {
    return this.#call("remove_local_checkout", params);
  }

  updateLocalCheckoutValidation(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly checkoutId: string;
    readonly validationState: LocalCheckoutValidationState;
    readonly detectedRemoteUrl?: string | null;
    readonly currentBranch?: string | null;
    readonly headSha?: string | null;
    readonly dirtyFileCount?: number;
    readonly activeWorktreeCount?: number;
    readonly lastInspectedAt?: string | null;
  }): Promise<LocalRepositoryCheckout | null> {
    return this.#call("update_local_checkout_validation", params);
  }

  listEmptyLegacyThreads(
    workspaceConnectionId?: string,
  ): Promise<ThreadSummary[]> {
    return this.#call("list_empty_legacy_threads", {
      ...(workspaceConnectionId !== undefined ? { workspaceConnectionId } : {}),
    });
  }

  deleteEmptyLegacyThread(
    threadId: string,
  ): Promise<{ readonly deleted: boolean }> {
    return this.#call("delete_empty_legacy_thread", { threadId });
  }

  upsertProviderSession(session: ProviderSession): Promise<ProviderSession> {
    return this.#call("upsert_provider_session", { session });
  }

  listProviderSessions(threadId: string): Promise<ProviderSession[]> {
    return this.#call("list_provider_sessions", { threadId });
  }

  acceptOrEnqueueTurn(params: {
    readonly threadId: string;
    readonly turnId: string;
    readonly userMessageId: string;
    readonly queuedInputIdForEnqueue?: string;
    readonly queuedInputId?: string;
    readonly text: string;
    readonly attachments: readonly ThreadAttachment[];
    readonly providerSessionId: string | null;
    readonly principalKind: string;
    readonly triggerKind: string;
    readonly sourceChildThreadId?: string | null;
    readonly providerId?: string;
    readonly model?: string | null;
    readonly modelOverride?: string | null;
    readonly effort?: string | null;
    readonly providerSpecified?: boolean;
    readonly modelSpecified?: boolean;
    readonly effortSpecified?: boolean;
    readonly executionPolicy?: ExecutionPolicy;
    readonly clientRequestId?: string;
    readonly mode?: "normal" | "drain_queued";
  }): Promise<
    | {
        readonly queued: true;
        readonly idempotentHit: boolean;
        readonly queuedInput: QueuedInput;
        readonly event: ThreadEvent;
        readonly updatedThreadEvents: readonly ThreadEvent[];
        readonly thread: ThreadSummary;
        readonly clientRequestId?: string;
      }
    | {
        readonly queued: false;
        readonly idempotentHit: boolean;
        readonly turn: ThreadTurn;
        readonly userMessage: ThreadMessage;
        readonly event: ThreadEvent;
        readonly updatedThreadEvents: readonly ThreadEvent[];
        readonly thread: ThreadSummary;
        readonly clientRequestId?: string;
      }
  > {
    return this.#call("accept_or_enqueue_turn", params);
  }

  peekHeadQueuedInput(threadId: string): Promise<QueuedInput | null> {
    return this.#call("peek_head_queued_input", { threadId });
  }

  acceptTurn(params: {
    readonly threadId: string;
    readonly turnId: string;
    readonly userMessageId: string;
    readonly text: string;
    readonly attachments: readonly ThreadAttachment[];
    readonly providerSessionId: string | null;
    readonly principalKind: string;
    readonly triggerKind: string;
    readonly queuedInputId?: string;
  }): Promise<{
    turn: ThreadTurn;
    userMessage: ThreadMessage;
    event: ThreadEvent;
  }> {
    return this.#call("accept_turn", params);
  }

  updateTurnStatus(params: {
    readonly turnId: string;
    readonly threadId: string;
    readonly status: TurnStatus;
    readonly providerSessionId?: string | null;
    readonly errorCode?: string | null;
    readonly errorMessage?: string | null;
    readonly rateLimitResetAt?: string | null;
    readonly finishedAt?: string | null;
    readonly assistantMessageId?: string | null;
    readonly eventKind?: string;
    readonly eventPayload?: Record<string, unknown>;
  }): Promise<{
    turn: ThreadTurn;
    event: ThreadEvent | null;
    message?: ThreadMessage;
  }> {
    return this.#call("update_turn_status", params);
  }

  upsertMessage(params: {
    readonly id: string;
    readonly threadId: string;
    readonly turnId: string | null;
    readonly role: MessageRole;
    readonly content: ThreadMessageContent;
    readonly attachments?: readonly ThreadAttachment[];
    readonly eventSeq?: number | null;
    readonly finalized: boolean;
  }): Promise<ThreadMessage> {
    return this.#call("upsert_message", params);
  }

  appendThreadEvent(params: {
    readonly threadId: string;
    readonly turnId?: string | null;
    readonly providerSessionId?: string | null;
    readonly kind: string;
    readonly payload: Record<string, unknown>;
  }): Promise<ThreadEvent> {
    return this.#call("append_thread_event", params);
  }

  listThreadEventsAfter(
    threadId: string,
    afterSeq: number,
    limit?: number,
  ): Promise<ThreadGetEventsResult> {
    return this.#call("list_thread_events_after", {
      threadId,
      afterSeq,
      ...(limit !== undefined ? { limit } : {}),
    });
  }

  createInteraction(params: {
    readonly id: string;
    readonly threadId: string;
    readonly turnId: string | null;
    readonly kind: InteractionKind;
    readonly title: string;
    readonly payload: Record<string, unknown>;
    readonly transitionTurnToWaiting?: boolean;
  }): Promise<{ interaction: ThreadInteraction; event: ThreadEvent }> {
    return this.#call("create_interaction", params);
  }

  resolveInteraction(params: {
    readonly id: string;
    readonly threadId: string;
    readonly status: Exclude<InteractionStatus, "pending">;
    readonly resolution: Record<string, unknown> | null;
    readonly resumeTurnToRunning?: boolean;
  }): Promise<{ interaction: ThreadInteraction; event: ThreadEvent }> {
    return this.#call("resolve_interaction", params);
  }

  listPendingApprovalInteractions(
    workspaceId: string,
    approvalId: string,
  ): Promise<ThreadInteraction[]> {
    return this.#call("list_pending_approval_interactions", {
      workspaceId,
      approvalId,
    });
  }

  searchThreads(params: {
    readonly query: string;
    readonly workspaceConnectionId?: string;
    readonly includeArchived?: boolean;
    readonly limit?: number;
  }): Promise<ThreadSearchHit[]> {
    return this.#call("search_threads", params);
  }

  enqueueInput(params: {
    readonly id: string;
    readonly threadId: string;
    readonly text: string;
    readonly attachments?: readonly ThreadAttachment[];
    readonly modelOverride?: string | null;
    readonly providerId?: string | null;
    readonly effort?: string | null;
    readonly providerSpecified?: boolean;
    readonly modelSpecified?: boolean;
    readonly effortSpecified?: boolean;
    readonly executionPolicy?: ExecutionPolicy | null;
    readonly clientRequestId?: string;
  }): Promise<{ queuedInput: QueuedInput; event: ThreadEvent }> {
    return this.#call("enqueue_input", params);
  }

  editQueuedInput(params: {
    readonly threadId: string;
    readonly inputId: string;
    readonly text: string;
  }): Promise<{ queuedInput: QueuedInput; event: ThreadEvent }> {
    return this.#call("edit_queued_input", params);
  }

  retargetQueuedInput(params: {
    readonly threadId: string;
    readonly inputId: string;
  }): Promise<{ queuedInput: QueuedInput; event: ThreadEvent }> {
    return this.#call("retarget_queued_input", params);
  }

  reorderQueuedInputs(params: {
    readonly threadId: string;
    readonly orderedIds: readonly string[];
  }): Promise<{ queuedInputs: QueuedInput[]; event: ThreadEvent }> {
    return this.#call("reorder_queued_inputs", params);
  }

  cancelQueuedInput(params: {
    readonly threadId: string;
    readonly inputId: string;
    readonly reason?: string;
    readonly errorCode?: string;
    readonly errorMessage?: string;
  }): Promise<{ ok: true; event: ThreadEvent }> {
    return this.#call("cancel_queued_input", params);
  }

  popHeadQueuedInput(
    threadId: string,
  ): Promise<{ queuedInput: QueuedInput; event: ThreadEvent } | null> {
    return this.#call("pop_head_queued_input", { threadId });
  }

  logToolIntent(params: {
    readonly id: string;
    readonly threadId: string;
    readonly turnId: string;
    readonly workspaceConnectionId: string;
    readonly canonicalAction: string;
    readonly viaTool: string;
    readonly riskTier: string;
    readonly retryKey: string;
    readonly argsHash?: string | null;
    readonly inputSummary: Record<string, unknown>;
    readonly status?: ToolExecutionStatus;
    readonly actorKind?: "user" | "agent";
    readonly agentId?: string | null;
    readonly runId?: string | null;
  }): Promise<ToolExecution> {
    return this.#call("log_tool_intent", params);
  }

  updateToolExecutionWithEvent(params: {
    readonly id: string;
    readonly status: ToolExecutionStatus;
    readonly receipt?: Record<string, unknown> | null;
    readonly errorMessage?: string | null;
    readonly propagateToTerminalTurn?: boolean;
  }): Promise<{
    readonly toolExecution: ToolExecution;
    readonly event: ThreadEvent;
    readonly propagatedTurnEvent?: ThreadEvent;
    readonly thread?: ThreadSummary;
  }> {
    return this.#call("update_tool_execution", params);
  }

  async updateToolExecution(params: {
    readonly id: string;
    readonly status: ToolExecutionStatus;
    readonly receipt?: Record<string, unknown> | null;
    readonly errorMessage?: string | null;
  }): Promise<ToolExecution> {
    const res = await this.updateToolExecutionWithEvent(params);
    return res.toolExecution;
  }

  propagateUnknownOutcomeToTurnIfTerminal(params: {
    readonly threadId: string;
    readonly turnId: string;
    readonly errorMessage?: string | null;
  }): Promise<{
    readonly updated: boolean;
    readonly event: ThreadEvent | null;
    readonly thread: ThreadSummary | null;
  }> {
    return this.#call("propagate_unknown_outcome_to_turn", params);
  }

  spillBlob(text: string): Promise<{
    readonly spilled: boolean;
    readonly blobPath: string | null;
    readonly byteLen: number;
    readonly preview: string;
  }> {
    return this.#call("spill_blob", { text });
  }

  getThreadWorkspaceBinding(
    threadId: string,
    workspaceConnectionId?: string,
  ): Promise<ThreadWorkspaceBinding | null> {
    return this.#call("get_thread_workspace_binding", {
      threadId,
      ...(workspaceConnectionId !== undefined ? { workspaceConnectionId } : {}),
    });
  }

  listThreadWorkspaceBindings(): Promise<ThreadWorkspaceBinding[]> {
    return this.#call("list_thread_workspace_bindings");
  }

  upsertThreadWorkspaceBinding(params: {
    readonly threadId: string;
    readonly workspaceConnectionId: string;
    readonly alias: string;
    readonly installationId: string;
    readonly memberId: string;
    readonly connectionGeneration: number;
  }): Promise<ThreadWorkspaceBinding> {
    return this.#call("upsert_thread_workspace_binding", params);
  }

  listUnreconciledToolExecutions(): Promise<ToolExecution[]> {
    return this.#call("list_unreconciled_tool_executions");
  }

  upsertThreadRecord(
    record: Omit<ThreadRecord, "createdAt"> & { createdAt?: string },
  ): Promise<{ record: ThreadRecord; event: ThreadEvent }> {
    return this.#call("upsert_thread_record", { record });
  }

  updateViewState(params: {
    readonly threadId: string;
    readonly draftText?: string;
    readonly lastReadSeq?: number;
    readonly scrollOffset?: number;
    readonly contextRailOpen?: boolean;
  }): Promise<ThreadViewState> {
    return this.#call("update_view_state", params);
  }

  registerChildProcess(params: {
    readonly pid: number;
    readonly pgid: number | null;
    readonly startedAtMs: number;
    readonly kind: string;
    readonly commandName?: string | null;
    readonly marker?: string | null;
    readonly threadId: string | null;
  }): Promise<{ ok: true }> {
    return this.#call("register_child_process", params);
  }

  markChildProcessStatus(params: {
    readonly pid: number;
    readonly startedAtMs: number;
    readonly status: "exited" | "reaped";
  }): Promise<{ ok: true }> {
    return this.#call("mark_child_process_status", params);
  }

  listRunningChildProcesses(): Promise<ChildProcessRecord[]> {
    return this.#call("list_running_child_processes");
  }

  listStrandedTurns(): Promise<StrandedTurnRecord[]> {
    return this.#call("list_stranded_turns");
  }

  upsertDeviceExecutionGrant(
    grant: DeviceExecutionGrant,
  ): Promise<DeviceExecutionGrant> {
    return this.#call("upsert_device_execution_grant", { grant });
  }

  replaceDeviceExecutionGrantsForSchedule(params: {
    readonly workspaceId: string;
    readonly memberId: string;
    readonly scheduleId: string;
    readonly grants: readonly DeviceExecutionGrant[];
  }): Promise<DeviceExecutionGrant[]> {
    return this.#call("replace_device_execution_grants_for_schedule", params);
  }

  invalidateDeviceExecutionGrants(
    workspaceId: string,
    scheduleId: string,
    memberId: string,
  ): Promise<{ invalidated: number }> {
    return this.#call("invalidate_device_execution_grants", {
      workspaceId,
      scheduleId,
      memberId,
    });
  }

  invalidateDeviceExecutionGrantsForScheduleMutation(params: {
    readonly workspaceId: string;
    readonly scheduleId: string;
  }): Promise<{ invalidated: number }> {
    return this.#call(
      "invalidate_device_execution_grants_for_schedule_mutation",
      params,
    );
  }

  getActiveDeviceExecutionGrant(params: {
    readonly workspaceId: string;
    readonly memberId: string;
    readonly scheduleId: string;
    readonly commandIdentity: string;
    readonly workingDir: string;
    readonly configVersion: string;
  }): Promise<DeviceExecutionGrant | null> {
    return this.#call("get_active_device_execution_grant", params);
  }

  findActiveDeviceExecutionGrant(params: {
    readonly workspaceId: string;
    readonly memberId: string;
    readonly scheduleId: string;
    readonly commandIdentity: string;
    readonly workingDir: string;
    readonly configVersion: string;
  }): Promise<DeviceExecutionGrant | null> {
    return this.#call("find_active_device_execution_grant", params);
  }

  findActiveEnvironmentGrantForSchedule(params: {
    readonly workspaceId: string;
    readonly memberId: string;
    readonly scheduleId: string;
    readonly configVersion?: string;
  }): Promise<DeviceExecutionGrant | null> {
    return this.#call("find_active_environment_grant_for_schedule", params);
  }

  findAllActiveScheduleGrantsForConfig(params: {
    readonly workspaceId: string;
    readonly memberId: string;
    readonly scheduleId: string;
    readonly configVersion?: string;
  }): Promise<DeviceExecutionGrant[]> {
    return this.#call("find_all_active_schedule_grants_for_config", params);
  }

  listDeviceExecutionGrants(
    workspaceId?: string,
    memberId?: string,
  ): Promise<DeviceExecutionGrant[]> {
    return this.#call("list_device_execution_grants", {
      ...(workspaceId !== undefined ? { workspaceId } : {}),
      ...(memberId !== undefined ? { memberId } : {}),
    });
  }

  getDeviceExecutionGrant(
    grantId: string,
  ): Promise<DeviceExecutionGrant | null> {
    return this.#call("get_device_execution_grant", { grantId });
  }

  async revokeDeviceExecutionGrant(
    grantId: string,
    scope?: {
      readonly workspaceId?: string | undefined;
      readonly memberId?: string | undefined;
    },
  ): Promise<{
    readonly ok: boolean;
    readonly revoked: boolean;
    readonly reason?: "not_found" | "principal_mismatch" | undefined;
  }> {
    return this.#call("revoke_device_execution_grant", {
      grantId,
      ...(scope?.workspaceId !== undefined
        ? { workspaceId: scope.workspaceId }
        : {}),
      ...(scope?.memberId !== undefined ? { memberId: scope.memberId } : {}),
    });
  }

  listWorkspaceEnvironments(
    workspaceConnectionId: string,
    memberId = "",
    options?: { readonly includeArchived?: boolean },
  ): Promise<WorkspaceEnvironment[]> {
    return this.#call("list_workspace_environments", {
      workspaceConnectionId,
      memberId,
      ...(options?.includeArchived !== undefined
        ? { includeArchived: options.includeArchived }
        : {}),
    });
  }

  getWorkspaceEnvironment(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly environmentId: string;
  }): Promise<WorkspaceEnvironment | null> {
    return this.#call("get_workspace_environment", params);
  }

  createWorkspaceEnvironment(params: {
    readonly id?: string;
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly name: string;
    readonly description?: string | null;
    readonly runtimeKind: EnvironmentRuntimeKind;
    readonly primaryRepositoryId?: string | null;
    readonly writableRepositoryIds?: readonly string[];
    readonly referenceRepositoryIds?: readonly string[];
    readonly defaultLocalApprovalMode?: "standard" | "accept-edits";
    readonly maxLocalApprovalMode?: LocalApprovalMode;
    readonly workspaceAuthorityOverride?: WorkspaceAuthorityPolicy | null;
  }): Promise<WorkspaceEnvironment> {
    return this.#call("create_workspace_environment", params);
  }

  updateWorkspaceEnvironment(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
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
    readonly invalidateProjectDefaults?: boolean;
  }): Promise<WorkspaceEnvironment | null> {
    return this.#call("update_workspace_environment", params);
  }

  archiveWorkspaceEnvironment(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly environmentId: string;
    readonly archived: boolean;
  }): Promise<WorkspaceEnvironment | null> {
    return this.#call("archive_workspace_environment", params);
  }

  listProjectDefaultEnvironments(
    workspaceConnectionId: string,
    memberId = "",
  ): Promise<ProjectDefaultEnvironment[]> {
    return this.#call("list_project_default_environments", {
      workspaceConnectionId,
      memberId,
    });
  }

  setProjectDefaultEnvironment(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly projectRecordId: string;
    readonly environmentId: string | null;
    readonly consentedAuthorityFingerprint?: string | null;
  }): Promise<ProjectDefaultEnvironment | null> {
    return this.#call("set_project_default_environment", params);
  }

  listProjectDefaultDismissals(
    workspaceConnectionId: string,
    memberId = "",
  ): Promise<ProjectDefaultDismissal[]> {
    return this.#call("list_project_default_dismissals", {
      workspaceConnectionId,
      memberId,
    });
  }

  setProjectDefaultDismissal(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly projectRecordId: string;
    readonly dismissed: boolean;
  }): Promise<ProjectDefaultDismissal | null> {
    return this.#call("set_project_default_dismissal", params);
  }

  async clearWorkspaceEnvironmentsForConnection(
    workspaceConnectionId: string,
    memberId?: string,
  ): Promise<void> {
    await this.#call("clear_workspace_environments_for_connection", {
      workspaceConnectionId,
      ...(memberId !== undefined ? { memberId } : {}),
    });
  }

  hasCheckoutTombstoneOrArchivedRepo(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly canonicalPath: string;
    readonly normalizedRemoteUrl?: string | null;
  }): Promise<{
    readonly hasDeletedCheckout: boolean;
    readonly hasArchivedRepo: boolean;
  }> {
    return this.#call("has_checkout_tombstone_or_archived_repo", params);
  }

  listParentFolderExclusions(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly parentCanonicalPath?: string;
  }): Promise<ParentFolderExclusion[]> {
    return this.#call("list_parent_folder_exclusions", params);
  }

  addParentFolderExclusion(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly parentCanonicalPath: string;
    readonly childCanonicalPath: string;
  }): Promise<ParentFolderExclusion> {
    return this.#call("add_parent_folder_exclusion", params);
  }

  removeParentFolderExclusion(params: {
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly parentCanonicalPath: string;
    readonly childCanonicalPath: string;
  }): Promise<{ readonly ok: true; readonly removed: boolean }> {
    return this.#call("remove_parent_folder_exclusion", params);
  }

  createManagedWorktreeBundle(params: {
    readonly id: string;
    readonly threadId: string;
    readonly workspaceConnectionId: string;
    readonly memberId: string;
    readonly bundleDir: string;
    readonly members: readonly {
      readonly id: string;
      readonly repositoryId?: string | null;
      readonly checkoutId?: string | null;
      readonly memberDirName: string;
      readonly repoRootPath: string;
      readonly worktreePath: string;
      readonly branchName?: string | null;
      readonly branchCreatedByBundle?: boolean;
      readonly baseCommitSha?: string | null;
      readonly baseRef?: string | null;
    }[];
  }): Promise<ManagedWorktreeBundle> {
    return this.#call("create_managed_worktree_bundle", params);
  }

  updateManagedWorktreeBundleStatus(params: {
    readonly bundleId: string;
    readonly status: ManagedWorktreeBundleStatus;
    readonly lastError?: string | null;
  }): Promise<ManagedWorktreeBundle | null> {
    return this.#call("update_managed_worktree_bundle_status", params);
  }

  updateManagedWorktreeMemberStatus(params: {
    readonly memberId: string;
    readonly status: ManagedWorktreeMemberStatus;
    readonly branchName?: string | null;
    readonly branchCreatedByBundle?: boolean;
  }): Promise<ManagedWorktreeMember | null> {
    return this.#call("update_managed_worktree_member_status", params);
  }

  getManagedWorktreeBundle(
    bundleId: string,
  ): Promise<ManagedWorktreeBundle | null> {
    return this.#call("get_managed_worktree_bundle", { bundleId });
  }

  isManagedWorktreeBundleReferenced(bundleId: string): Promise<boolean> {
    return this.#call("is_managed_worktree_bundle_referenced", { bundleId });
  }

  listManagedWorktreeBundles(params?: {
    readonly threadId?: string;
    readonly status?: ManagedWorktreeBundleStatus;
  }): Promise<ManagedWorktreeBundle[]> {
    return this.#call("list_managed_worktree_bundles", params ?? {});
  }

  upsertPausedCheckpoint(
    checkpoint: PausedCheckpointEntry & { readonly threadId?: string | null },
  ): Promise<{ ok: true }> {
    return this.#call("upsert_paused_checkpoint", { checkpoint });
  }

  deletePausedCheckpoint(approvalId: string): Promise<{ ok: true }> {
    return this.#call("delete_paused_checkpoint", { approvalId });
  }

  listPausedCheckpoints(): Promise<
    Array<PausedCheckpointEntry & { readonly threadId: string | null }>
  > {
    return this.#call("list_paused_checkpoints");
  }

  async readBlob(blobPath: string): Promise<string> {
    const resolvedBlobs = path.resolve(this.blobsDir);
    const resolvedTarget = path.resolve(blobPath);
    if (
      resolvedTarget !== resolvedBlobs &&
      !resolvedTarget.startsWith(`${resolvedBlobs}${path.sep}`)
    ) {
      throw new Error("Blob path escapes blobsDir");
    }
    return fsp.readFile(resolvedTarget, "utf8");
  }
}
