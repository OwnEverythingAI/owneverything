import type {
  AgentRun,
  RunnerStepCheckpoint,
  ScheduledJob,
  ScheduledJobRun,
  WorkspaceApproval,
} from "@owneverything/contracts";
import type { MigrateLocalToCloudParams } from "./cloud-migration.ts";
import type { StartLocalWorkspaceParams } from "./local-runtime.ts";
import type {
  ByokProviderId,
  CapabilityProfile,
  DriverCapabilities,
  DriverErrorCode,
  EnvironmentKind,
  ExecutionPolicy,
  ProviderDriver,
  RiskTier,
  ThreadAttachment,
} from "./providers/types.ts";

export const DESKTOP_CLI_PRESETS = [
  "claude",
  "codex",
  "gemini",
  "ollama",
  "openclaw",
] as const;

export type DesktopCliPreset = (typeof DESKTOP_CLI_PRESETS)[number];

export interface PairedWorkspaceConfig {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly token: string;
}

export interface InvalidationHint {
  readonly organizationId: string;
  readonly module: string;
  readonly entity: string;
  readonly id: string;
  readonly kind: "created" | "updated" | "deleted" | "unknown";
}

export interface CliProbeResult {
  readonly preset: DesktopCliPreset;
  readonly available: boolean;
  readonly version: string | null;
  readonly command: string;
  readonly error: string | null;
}

export interface WorkspaceSyncState {
  readonly workspaceId: string;
  readonly connected: boolean;
  readonly lastSyncAt: string | null;
  readonly lastError: string | null;
}

export interface ApprovalNotificationEvent {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly approvalId: string;
  readonly action: string;
  readonly riskTier: string;
  readonly stepTitle?: string;
  readonly threadId?: string;
}

export interface ThreadNotificationEvent {
  readonly kind: "attention" | "completed" | "failed";
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly threadId: string;
  readonly title: string;
  readonly body: string;
}

export interface RunUpdateEvent {
  readonly workspaceId: string;
  readonly kind: "scheduled_run" | "agent_run";
  readonly id: string;
  readonly status: string;
  readonly summary?: string | null;
  readonly error?: string | null;
}

export interface ApprovalWithWorkspace {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly approval: WorkspaceApproval;
}

export interface ScheduledJobWithWorkspace {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly schedule: ScheduledJob;
  readonly threadId?: string | null;
}

export interface PairedRunSummary {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly kind: "scheduled" | "agent";
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly target: string;
  readonly updatedAt: string;
  readonly summary: string | null;
  readonly error: string | null;
  readonly scheduledRun?: ScheduledJobRun;
  readonly agentRun?: AgentRun;
  readonly threadId?: string | null;
  readonly scheduleId?: string | null;
}

export interface PausedCheckpointEntry {
  readonly workspaceId: string;
  readonly approvalId: string;
  readonly expectedVersion: number;
  readonly scheduleId: string;
  readonly scheduleRunId: string;
  readonly leaseToken: string;
  readonly wakeAgentId: string | null;
  readonly threadId?: string | null;
  readonly checkpoint: RunnerStepCheckpoint;
  readonly priorOutputs: readonly string[];
}

export type WorkspaceConnectionKind = "local" | "paired";
export type WorkspaceMemberRole = "owner" | "editor" | "viewer";
export type WorkspaceConnectionStatus =
  | "connected"
  | "offline"
  | "auth_required"
  | "revoked";

export interface WorkspaceConnection {
  readonly id: string;
  readonly kind: WorkspaceConnectionKind;
  readonly name: string;
  readonly baseUrl: string;
  readonly installationId: string;
  readonly memberId: string;
  readonly memberRole: WorkspaceMemberRole;
  readonly generation: number;
  readonly status: WorkspaceConnectionStatus;
  readonly updatedAt: string;
}

export type ProviderSessionStatus =
  | "active"
  | "idle"
  | "suspended"
  | "closed"
  | "broken";

export interface ProviderSession {
  readonly id: string;
  readonly threadId: string;
  readonly providerId: string;
  readonly providerVersion: string | null;
  readonly remoteSessionId: string | null;
  readonly model: string | null;
  readonly effort: string | null;
  readonly configGeneration: number;
  readonly capabilityProfile: CapabilityProfile | null;
  readonly environmentKind: EnvironmentKind;
  readonly cwd: string;
  readonly status: ProviderSessionStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type TurnStatus =
  | "accepted"
  | "running"
  | "waiting_interaction"
  | "completed"
  | "interrupted"
  | "failed"
  | "unknown_outcome";

export interface ThreadTurn {
  readonly id: string;
  readonly threadId: string;
  readonly providerSessionId: string | null;
  readonly turnSeq: number;
  readonly status: TurnStatus;
  readonly principalKind: string;
  readonly triggerKind: string;
  readonly errorCode: DriverErrorCode | string | null;
  readonly errorMessage: string | null;
  readonly rateLimitResetAt: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export type MessageRole = "user" | "assistant" | "system" | "tool_summary";

export interface ThreadMessageContent {
  readonly text: string;
  readonly reasoning?: string;
  readonly truncated?: boolean;
  readonly byteLen?: number;
  readonly preview?: string;
  readonly [key: string]: unknown;
}

export interface ThreadMessage {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string | null;
  readonly role: MessageRole;
  readonly content: ThreadMessageContent;
  readonly attachments: readonly ThreadAttachment[];
  readonly blobPath: string | null;
  readonly seq: number;
  readonly finalized: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type InteractionKind =
  | "provider_permission"
  | "desktop_confirmation"
  | "user_question"
  | "workspace_approval_link";

export type InteractionDecision =
  | "approve"
  | "reject"
  | "answer"
  | "confirm"
  | "cancel"
  | "allow_once"
  | "allow_session"
  | "deny";

export type InteractionStatus =
  | "pending"
  | "resolved"
  | "expired"
  | "cancelled";

export interface ThreadInteraction {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string | null;
  readonly kind: InteractionKind;
  readonly status: InteractionStatus;
  readonly title: string;
  readonly payload: Record<string, unknown>;
  readonly resolution: Record<string, unknown> | null;
  readonly createdAt: string;
  readonly resolvedAt: string | null;
}

export type QueuedInputStatus = "queued" | "dispatched" | "cancelled";

export interface QueuedInput {
  readonly id: string;
  readonly threadId: string;
  readonly position: number;
  readonly text: string;
  readonly attachments: readonly ThreadAttachment[];
  readonly modelOverride: string | null;
  readonly status: QueuedInputStatus;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type ToolExecutionStatus =
  | "intent_logged"
  | "confirmed"
  | "denied"
  | "dispatched"
  | "succeeded"
  | "failed"
  | "unknown_outcome"
  | "pending_approval";

export interface ToolExecution {
  readonly id: string;
  readonly threadId: string;
  readonly turnId: string;
  readonly workspaceConnectionId: string;
  readonly canonicalAction: string;
  readonly viaTool: string;
  readonly riskTier: RiskTier | string;
  readonly retryKey: string;
  readonly argsHash?: string | null;
  readonly inputSummary: Record<string, unknown>;
  readonly status: ToolExecutionStatus;
  readonly receipt: Record<string, unknown> | null;
  readonly errorMessage: string | null;
  readonly actorKind: "user" | "agent";
  readonly agentId: string | null;
  readonly runId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ThreadWorkspaceBinding {
  readonly threadId: string;
  readonly workspaceConnectionId: string;
  readonly alias: string;
  readonly installationId: string;
  readonly memberId: string;
  readonly connectionGeneration: number;
  readonly attachedAt: string;
  readonly detachedAt: string | null;
}

export interface ThreadRecord {
  readonly threadId: string;
  readonly workspaceId: string;
  readonly module: string;
  readonly entity: string;
  readonly recordId: string;
  readonly label: string;
  readonly createdAt: string;
}

export interface ThreadViewState {
  readonly threadId: string;
  readonly draftText: string;
  readonly lastReadSeq: number;
  readonly scrollOffset: number;
  readonly contextRailOpen: boolean;
  readonly updatedAt: string;
}

export interface ThreadEvent {
  readonly threadId: string;
  readonly seq: number;
  readonly eventId: string;
  readonly turnId: string | null;
  readonly providerSessionId: string | null;
  readonly kind: string;
  readonly payload: Record<string, unknown>;
  readonly createdAt: string;
}

export type ThreadSummaryStatus =
  | "idle"
  | "running"
  | "waiting_interaction"
  | "interrupted"
  | "failed"
  | "unknown_outcome";

export interface ThreadSummary {
  readonly id: string;
  readonly title: string;
  readonly workspaceConnectionId: string;
  readonly archivedAt: string | null;
  readonly pinned: boolean;
  readonly section: string;
  readonly executionPolicy: ExecutionPolicy;
  readonly environmentKind: EnvironmentKind;
  readonly environmentConfig: Record<string, unknown>;
  readonly originKind: string;
  readonly originRef: string | null;
  readonly scheduleId: string | null;
  readonly scheduleRunId: string | null;
  readonly agentRunId: string | null;
  readonly threadKey: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly status: ThreadSummaryStatus;
  readonly activeTurnId: string | null;
  readonly providerId: string | null;
  readonly model: string | null;
  readonly lastSeq: number;
  readonly lastReadSeq: number;
  readonly unreadCount: number;
  readonly pendingInteractionCount: number;
  readonly queuedInputCount: number;
}

export type ThreadSearchMatchKind = "title" | "message" | "record";

export interface ThreadSearchHit {
  readonly thread: ThreadSummary;
  readonly matchKind: ThreadSearchMatchKind;
  readonly snippet: string;
}

export interface ThreadSnapshot {
  readonly thread: ThreadSummary;
  readonly viewState: ThreadViewState;
  readonly messages: readonly ThreadMessage[];
  readonly turns: readonly ThreadTurn[];
  readonly interactions: readonly ThreadInteraction[];
  readonly queuedInputs: readonly QueuedInput[];
  readonly records: readonly ThreadRecord[];
  readonly toolExecutions: readonly ToolExecution[];
  readonly providerSessions: readonly ProviderSession[];
  readonly lastSeq: number;
}

export interface ChildProcessRecord {
  readonly pid: number;
  readonly pgid: number | null;
  readonly startedAtMs: number;
  readonly kind: string;
  readonly commandName?: string | null;
  readonly marker?: string | null;
  readonly threadId: string | null;
  readonly status: "running" | "exited" | "reaped";
  readonly createdAt: string;
}

export interface DeviceExecutionGrant {
  readonly id: string;
  readonly workspaceId: string;
  readonly memberId: string;
  readonly scheduleId: string;
  readonly commandIdentity: string;
  readonly workingDir: string;
  readonly configVersion: string;
  readonly status: "active" | "invalidated" | "revoked";
  readonly grantedAt: string;
  readonly invalidatedAt: string | null;
}

export interface InitializeParams {
  readonly protocolVersion: number;
  readonly generation?: number;
  readonly appDataDir: string;
  readonly dataDir?: string;
  readonly resolvedPath?: string;
  readonly providerOverrides?: Readonly<Record<string, string>>;
  readonly workspaces?: readonly PairedWorkspaceConfig[];
  readonly grantedFolders?: readonly string[];
  readonly byokCredentials?: Partial<Record<ByokProviderId, string | null>>;
}

export interface StreamDeltaPayload {
  readonly threadId: string;
  readonly turnId: string;
  readonly messageId: string;
  readonly delta: string;
  readonly fullText: string;
  readonly reasoning?: boolean;
}

export type SidecarCommand =
  | {
      readonly id: string;
      readonly method: "initialize";
      readonly params: InitializeParams;
    }
  | {
      readonly id: string;
      readonly method: "system_wake";
      readonly params: Record<string, never>;
    }
  | {
      readonly id: string;
      readonly method: "provider.list";
      readonly params: Record<string, never>;
    }
  | {
      readonly id: string;
      readonly method: "connection.list";
      readonly params: Record<string, never>;
    }
  | {
      readonly id: string;
      readonly method: "connection.refresh";
      readonly params: { readonly connectionId?: string };
    }
  | {
      readonly id: string;
      readonly method: "thread.list";
      readonly params: {
        readonly workspaceConnectionId?: string;
        readonly includeArchived?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.get";
      readonly params: { readonly threadId: string };
    }
  | {
      readonly id: string;
      readonly method: "thread.create";
      readonly params: {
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
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.archive";
      readonly params: {
        readonly threadId: string;
        readonly archived?: boolean;
        readonly removeWorktree?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.updateEnvironment";
      readonly params: {
        readonly threadId: string;
        readonly capabilityProfile: CapabilityProfile;
        readonly environmentKind: EnvironmentKind;
        readonly environmentConfig?: Record<string, unknown>;
        readonly confirmEscalation?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "git.inspectRepo";
      readonly params: {
        readonly folderPath: string;
        readonly includeStatus?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.gitStatus";
      readonly params: {
        readonly threadId: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.gitDiff";
      readonly params: {
        readonly threadId: string;
        readonly scope?: "all" | "staged" | "unstaged";
        readonly filePath?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.gitStage";
      readonly params: {
        readonly threadId: string;
        readonly filePaths?: readonly string[];
        readonly all?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.gitUnstage";
      readonly params: {
        readonly threadId: string;
        readonly filePaths?: readonly string[];
        readonly all?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.gitRevertFile";
      readonly params: {
        readonly threadId: string;
        readonly filePath: string;
        readonly includeUntracked?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.worktree.inspect";
      readonly params: {
        readonly threadId: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.worktree.remove";
      readonly params: {
        readonly threadId: string;
        readonly force?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.sendTurn";
      readonly params: {
        readonly threadId: string;
        readonly text: string;
        readonly attachments?: readonly ThreadAttachment[];
        readonly providerId?: string;
        readonly model?: string | null;
        readonly effort?: string | null;
        readonly executionPolicy?: ExecutionPolicy;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.interrupt";
      readonly params: { readonly threadId: string };
    }
  | {
      readonly id: string;
      readonly method: "thread.subscribe";
      readonly params: {
        readonly threadId: string;
        readonly afterSeq?: number;
        readonly subscriptionId?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.unsubscribe";
      readonly params: {
        readonly threadId: string;
        readonly subscriptionId?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.enqueueFollowUp";
      readonly params: {
        readonly threadId: string;
        readonly text: string;
        readonly attachments?: readonly ThreadAttachment[];
        readonly modelOverride?: string | null;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.editQueuedInput";
      readonly params: {
        readonly threadId: string;
        readonly inputId: string;
        readonly text: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.reorderQueuedInput";
      readonly params: {
        readonly threadId: string;
        readonly orderedIds: readonly string[];
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.cancelQueuedInput";
      readonly params: {
        readonly threadId: string;
        readonly inputId: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.resolveInteraction";
      readonly params: {
        readonly threadId: string;
        readonly interactionId: string;
        readonly decision: InteractionDecision;
        readonly input?: Record<string, unknown>;
        readonly note?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.setDraft";
      readonly params: {
        readonly threadId: string;
        readonly draftText: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.markRead";
      readonly params: {
        readonly threadId: string;
        readonly lastReadSeq: number;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.setViewState";
      readonly params: {
        readonly threadId: string;
        readonly draftText?: string;
        readonly lastReadSeq?: number;
        readonly scrollOffset?: number;
        readonly contextRailOpen?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.search";
      readonly params: {
        readonly query: string;
        readonly workspaceConnectionId?: string;
        readonly includeArchived?: boolean;
        readonly limit?: number;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.attachment.save";
      readonly params: {
        readonly threadId: string;
        readonly name: string;
        readonly mimeType: string;
        readonly dataBase64: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.attachment.delete";
      readonly params: {
        readonly threadId: string;
        readonly attachmentId: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "sync_workspaces";
      readonly params: {
        readonly workspaces: readonly PairedWorkspaceConfig[];
        readonly grantedFolders: readonly string[];
      };
    }
  | {
      readonly id: string;
      readonly method: "set_granted_folders";
      readonly params: {
        readonly grantedFolders: readonly string[];
      };
    }
  | {
      readonly id: string;
      readonly method: "probe_clis";
      readonly params: Record<string, never>;
    }
  | {
      readonly id: string;
      readonly method: "list_approvals";
      readonly params: {
        readonly workspaceId?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "resolve_approval";
      readonly params: {
        readonly workspaceId: string;
        readonly approvalId: string;
        readonly decision: "approve" | "reject";
        readonly expectedVersion?: number;
        readonly note?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "list_automations";
      readonly params: {
        readonly workspaceId?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "list_runs";
      readonly params: {
        readonly workspaceId?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "wake_workspace";
      readonly params: {
        readonly workspaceId: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "automation.trigger";
      readonly params: {
        readonly workspaceId: string;
        readonly scheduleId: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "automation.pause";
      readonly params: {
        readonly workspaceId: string;
        readonly scheduleId: string;
        readonly expectedVersion: number;
        readonly reason?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "automation.resume";
      readonly params: {
        readonly workspaceId: string;
        readonly scheduleId: string;
        readonly expectedVersion: number;
      };
    }
  | {
      readonly id: string;
      readonly method: "automation.runs";
      readonly params: {
        readonly workspaceId?: string;
        readonly scheduleId?: string;
        readonly limit?: number;
      };
    }
  | {
      readonly id: string;
      readonly method: "start_local_workspace";
      readonly params: StartLocalWorkspaceParams;
    }
  | {
      readonly id: string;
      readonly method: "stop_local_workspace";
      readonly params: Record<string, never>;
    }
  | {
      readonly id: string;
      readonly method: "get_local_status";
      readonly params: Record<string, never>;
    }
  | {
      readonly id: string;
      readonly method: "migrate_local_to_cloud";
      readonly params: MigrateLocalToCloudParams;
    }
  | {
      readonly id: string;
      readonly method: "set_byok_credentials";
      readonly params: {
        readonly credentials: Partial<Record<ByokProviderId, string | null>>;
      };
    }
  | {
      readonly id: string;
      readonly method: "shutdown";
      readonly params: Record<string, never>;
    };

export type SidecarOutboundMessage =
  | {
      readonly type: "ready";
      readonly protocolVersion: 1;
      readonly pid: number;
      readonly capabilities: readonly string[];
    }
  | {
      readonly type: "response";
      readonly id: string;
      readonly ok: true;
      readonly result: unknown;
    }
  | {
      readonly type: "response";
      readonly id: string;
      readonly ok: false;
      readonly error: string;
    }
  | {
      readonly type: "event";
      readonly event: "stream_delta";
      readonly payload: StreamDeltaPayload;
    }
  | {
      readonly type: "event";
      readonly event: "thread_event";
      readonly payload: ThreadEvent;
    }
  | {
      readonly type: "event";
      readonly event: "thread_subscription_revoked";
      readonly payload: {
        readonly threadIds: readonly string[];
        readonly workspaceConnectionId?: string;
      };
    }
  | {
      readonly type: "event";
      readonly event: "active_turns";
      readonly payload: {
        readonly activeTurnsCount: number;
        readonly count: number;
      };
    }
  | {
      readonly type: "event";
      readonly event: "invalidation";
      readonly payload: {
        readonly workspaceId: string;
        readonly hint: InvalidationHint;
      };
    }
  | {
      readonly type: "event";
      readonly event: "approval_notification";
      readonly payload: ApprovalNotificationEvent;
    }
  | {
      readonly type: "event";
      readonly event: "thread_notification";
      readonly payload: ThreadNotificationEvent;
    }
  | {
      readonly type: "event";
      readonly event: "run_update";
      readonly payload: RunUpdateEvent;
    }
  | {
      readonly type: "event";
      readonly event: "sync_state";
      readonly payload: WorkspaceSyncState;
    }
  | {
      readonly type: "event";
      readonly event: "migration_progress";
      readonly payload: {
        readonly step: string;
        readonly message: string;
      };
    };

export type { ProviderDriver, DriverCapabilities };
export type ToolExecutionRecord = ToolExecution;
