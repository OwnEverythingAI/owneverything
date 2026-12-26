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
  AttentionEventKind,
  AutomationCommandSpec,
  AutomationScheduleCommandSource,
  ByokProviderId,
  CapabilityProfile,
  ChildOutcomeSummary,
  ComposeDraftState,
  CreateAndSendInput,
  CreateAndSendResult,
  DelegationBatch,
  DelegationBatchChildStatus,
  DesktopGitHubAvailabilityMode,
  DesktopGitHubConnectStartResult,
  DesktopGitHubDiscoveredRepositoryItem,
  DesktopGitHubInstallationSummary,
  DesktopGitHubPrBadge,
  DesktopGitHubRepositoryItem,
  DesktopGitHubStatusResult,
  DesktopGitHubSyncThreadPrResult,
  DraftEnvironmentSelection,
  DraftLinkedRecord,
  EnvironmentRuntimeKind,
  ProjectDefaultDismissal,
  ProjectDefaultEnvironment,
  WorkspaceEnvironment,
  WorkspaceEnvironmentSource,
  DriverAuthStatus,
  DriverCapabilities,
  DriverDiscoveryStatus,
  DriverErrorCode,
  DriverHealth,
  DriverModelOption,
  DriverReasoningEffortOption,
  EnvironmentKind,
  EnvironmentUpdatedEvent,
  ExecutionPolicy,
  GhProbeResult,
  GhRepoEntry,
  InteractionDecision,
  InteractionExpiredEvent,
  InteractionKind,
  InteractionRequestedEvent,
  InteractionResolvedEvent,
  InteractionStatus,
  LocalApprovalMode,
  LocalCheckoutValidationState,
  LocalRepositoryCheckout,
  ManagedWorktreeBundle,
  ManagedWorktreeBundleStatus,
  ManagedWorktreeMember,
  ManagedWorktreeMemberStatus,
  MessageBlockKind,
  MessageContentBlock,
  MessageRole,
  ParentFolderExclusion,
  ProbedProviderEntry,
  ProviderModelDiscoveryEntry,
  ProviderSession,
  ProviderSessionStatus,
  ProviderUsageSnapshot,
  ProviderUsageWindow,
  QueuedInput,
  QueuedInputAddedEvent,
  QueuedInputCancelledEvent,
  QueuedInputDispatchedEvent,
  QueuedInputsReorderedEvent,
  QueuedInputStatus,
  QueuedInputUpdatedEvent,
  RateLimitUpdatedEvent,
  RecordAttachedEvent,
  ReferenceIsolationKind,
  RememberedComposerDefaults,
  RepoRootAccess,
  RepoRootRole,
  RepositoryKind,
  RiskTier,
  ScheduleDeviceAuthEvaluation,
  ScopedGrantedFolder,
  SendTurnResult,
  SpawnChildThreadSpec,
  StreamDeltaPayload,
  ThreadArchivedEvent,
  ThreadAttachment,
  ThreadCreatedEvent,
  ThreadEnvironmentRevision,
  ThreadEnvironmentRoot,
  ThreadEvent,
  ThreadEventBase,
  ThreadGetEventsResult,
  ThreadGetMessageBlobResult,
  ThreadGetMessagesResult,
  ThreadInteraction,
  ThreadMessage,
  ThreadMessageContent,
  ThreadRecord,
  ThreadRecordLinkRole,
  ThreadResolutionState,
  ThreadRpcContractMap,
  ThreadSearchHit,
  ThreadSearchMatchKind,
  ThreadSnapshot,
  ThreadStreamEvent,
  ThreadSubscribeResult,
  ThreadSummary,
  ThreadSummaryStatus,
  ThreadToolCallRecord,
  ThreadTurn,
  ThreadUpdatedEvent,
  ThreadViewState,
  TierDecision,
  ToolCallThreadEvent,
  ToolExecution,
  ToolExecutionStatus,
  ToolExecutionThreadEvent,
  ToolSummaryThreadEvent,
  TurnAcceptedEvent,
  TurnCompletedEvent,
  TurnFailedEvent,
  TurnInterruptedEvent,
  TurnResumedEvent,
  TurnStartedEvent,
  TurnStatus,
  TurnUnknownOutcomeEvent,
  TurnWaitingEvent,
  WorkspaceAuthority,
  WorkspaceAuthorityPolicy,
  WorkspaceRepository,
  WorkspaceRepositoryWithCheckout,
  WorkspaceSubscribeResult,
  WorkspaceStreamEvent,
} from "../shared/thread-contract.ts";
import type { ProviderDriver as SidecarProviderDriver } from "./providers/types.ts";

export {
  ATTENTION_EVENT_KINDS,
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  LOCAL_APPROVAL_MODE_RANK,
  clampLocalApprovalMode,
  deriveAutomationCommandSpecs,
  deriveTitleFallback,
  getEnvironmentWritableRepositoryIds,
  resolveEffectiveLocalApprovalMode,
} from "../shared/thread-contract.ts";
export type {
  AttentionEventKind,
  AutomationCommandSpec,
  AutomationScheduleCommandSource,
  ByokProviderId,
  CapabilityProfile,
  ChildOutcomeSummary,
  ComposeDraftState,
  CreateAndSendInput,
  CreateAndSendResult,
  DelegationBatch,
  DelegationBatchChildStatus,
  DesktopGitHubAvailabilityMode,
  DesktopGitHubConnectStartResult,
  DesktopGitHubDiscoveredRepositoryItem,
  DesktopGitHubInstallationSummary,
  DesktopGitHubPrBadge,
  DesktopGitHubRepositoryItem,
  DesktopGitHubStatusResult,
  DesktopGitHubSyncThreadPrResult,
  DraftEnvironmentSelection,
  DraftLinkedRecord,
  EnvironmentRuntimeKind,
  ProjectDefaultDismissal,
  ProjectDefaultEnvironment,
  WorkspaceEnvironment,
  WorkspaceEnvironmentSource,
  DriverAuthStatus,
  DriverCapabilities,
  DriverDiscoveryStatus,
  DriverErrorCode,
  DriverHealth,
  DriverModelOption,
  DriverReasoningEffortOption,
  EnvironmentKind,
  EnvironmentUpdatedEvent,
  ExecutionPolicy,
  GhProbeResult,
  GhRepoEntry,
  InteractionDecision,
  InteractionExpiredEvent,
  InteractionKind,
  InteractionRequestedEvent,
  InteractionResolvedEvent,
  InteractionStatus,
  LocalApprovalMode,
  LocalCheckoutValidationState,
  LocalRepositoryCheckout,
  ManagedWorktreeBundle,
  ManagedWorktreeBundleStatus,
  ManagedWorktreeMember,
  ManagedWorktreeMemberStatus,
  MessageBlockKind,
  MessageContentBlock,
  MessageRole,
  ParentFolderExclusion,
  ProbedProviderEntry,
  ProviderModelDiscoveryEntry,
  ProviderSession,
  ProviderSessionStatus,
  ProviderUsageSnapshot,
  ProviderUsageWindow,
  QueuedInput,
  QueuedInputAddedEvent,
  QueuedInputCancelledEvent,
  QueuedInputDispatchedEvent,
  QueuedInputsReorderedEvent,
  QueuedInputStatus,
  QueuedInputUpdatedEvent,
  RateLimitUpdatedEvent,
  RecordAttachedEvent,
  ReferenceIsolationKind,
  RememberedComposerDefaults,
  RepoRootAccess,
  RepoRootRole,
  RepositoryKind,
  RiskTier,
  ScheduleDeviceAuthEvaluation,
  ScopedGrantedFolder,
  SendTurnResult,
  SpawnChildThreadSpec,
  StreamDeltaPayload,
  ThreadArchivedEvent,
  ThreadAttachment,
  ThreadCreatedEvent,
  ThreadEnvironmentRevision,
  ThreadEnvironmentRoot,
  ThreadEvent,
  ThreadEventBase,
  ThreadGetEventsResult,
  ThreadGetMessageBlobResult,
  ThreadGetMessagesResult,
  ThreadInteraction,
  ThreadMessage,
  ThreadMessageContent,
  ThreadRecord,
  ThreadRecordLinkRole,
  ThreadResolutionState,
  ThreadRpcContractMap,
  ThreadSearchHit,
  ThreadSearchMatchKind,
  ThreadSnapshot,
  ThreadStreamEvent,
  ThreadSubscribeResult,
  ThreadSummary,
  ThreadSummaryStatus,
  ThreadToolCallRecord,
  ThreadTurn,
  ThreadUpdatedEvent,
  ThreadViewState,
  TierDecision,
  ToolCallThreadEvent,
  ToolExecution,
  ToolExecutionStatus,
  ToolExecutionThreadEvent,
  ToolSummaryThreadEvent,
  TurnAcceptedEvent,
  TurnCompletedEvent,
  TurnFailedEvent,
  TurnInterruptedEvent,
  TurnResumedEvent,
  TurnStartedEvent,
  TurnStatus,
  TurnUnknownOutcomeEvent,
  TurnWaitingEvent,
  WorkspaceAuthority,
  WorkspaceAuthorityPolicy,
  WorkspaceRepository,
  WorkspaceRepositoryWithCheckout,
  WorkspaceStreamEvent,
  WorkspaceSubscribeResult,
};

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

export type WorkspaceApprovalDecision =
  | "approve"
  | "reject"
  | "veto"
  | "run_now";

export interface ApprovalNotificationEvent {
  readonly workspaceId: string;
  readonly workspaceName: string;
  readonly approvalId: string;
  readonly action: string;
  readonly riskTier: string;
  readonly stepTitle?: string;
  readonly threadId?: string;
  readonly status?: string;
  readonly vetoExpiresAt?: string | null;
  readonly autoRunsAt?: string | null;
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
  readonly environmentId?: string | null;
  readonly environmentName?: string | null;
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
  readonly environmentId?: string | null;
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
  readonly scopedGrantedFolders?: readonly ScopedGrantedFolder[];
  readonly byokCredentials?: Partial<Record<ByokProviderId, string | null>>;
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
      readonly method: "provider.probe";
      readonly params: {
        readonly providerId?: string;
        readonly forceRefresh?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "provider.listModels";
      readonly params: {
        readonly providerId?: string;
        readonly forceRefresh?: boolean;
      };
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
      readonly params: {
        readonly threadId: string;
        readonly messageLimit?: number;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.getMessages";
      readonly params: {
        readonly threadId: string;
        readonly beforeSeq: number;
        readonly limit?: number;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.getEvents";
      readonly params: {
        readonly threadId: string;
        readonly afterSeq: number;
        readonly limit?: number;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.getMessageBlob";
      readonly params: {
        readonly threadId: string;
        readonly messageId: string;
        readonly field?: "text" | "reasoning";
        readonly offset?: number;
        readonly maxBytes?: number;
      };
    }
  | {
      readonly id: string;
      readonly method: "workspace.subscribe";
      readonly params: {
        readonly workspaceConnectionId: string;
        readonly subscriptionId?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "workspace.unsubscribe";
      readonly params: {
        readonly workspaceConnectionId: string;
        readonly subscriptionId?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.createAndSend";
      readonly params: CreateAndSendInput;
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
        readonly localApprovalMode?: LocalApprovalMode;
        readonly executionPolicy?: ExecutionPolicy;
        readonly environmentKind?: EnvironmentKind;
        readonly environmentConfig?: Record<string, unknown>;
        readonly environmentSelection?: DraftEnvironmentSelection | null;
        readonly confirmEscalation?: boolean;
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
        readonly localApprovalMode?: LocalApprovalMode;
        readonly environmentConfig?: Record<string, unknown>;
        readonly environmentSelection?: DraftEnvironmentSelection | null;
        readonly confirmEscalation?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "git.inspectRepo";
      readonly params: {
        readonly folderPath: string;
        readonly includeStatus?: boolean;
        readonly workspaceConnectionId?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.gitStatus";
      readonly params: {
        readonly threadId: string;
        readonly environmentRevisionId?: string;
        readonly rootId?: string;
        readonly repositoryId?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.gitDiff";
      readonly params: {
        readonly threadId: string;
        readonly environmentRevisionId?: string;
        readonly rootId?: string;
        readonly repositoryId?: string;
        readonly scope?: "all" | "staged" | "unstaged";
        readonly filePath?: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.gitStage";
      readonly params: {
        readonly threadId: string;
        readonly environmentRevisionId?: string;
        readonly rootId?: string;
        readonly repositoryId?: string;
        readonly filePaths?: readonly string[];
        readonly all?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.gitUnstage";
      readonly params: {
        readonly threadId: string;
        readonly environmentRevisionId?: string;
        readonly rootId?: string;
        readonly repositoryId?: string;
        readonly filePaths?: readonly string[];
        readonly all?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.gitRevertFile";
      readonly params: {
        readonly threadId: string;
        readonly environmentRevisionId?: string;
        readonly rootId?: string;
        readonly repositoryId?: string;
        readonly filePath: string;
        readonly includeUntracked?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.worktree.inspect";
      readonly params: {
        readonly threadId: string;
        readonly environmentRevisionId?: string;
        readonly bundleId?: string;
        readonly rootId?: string;
        readonly repositoryId?: string;
        readonly all?: boolean;
      };
    }
  | {
      readonly id: string;
      readonly method: "thread.worktree.remove";
      readonly params: {
        readonly threadId: string;
        readonly environmentRevisionId?: string;
        readonly bundleId?: string;
        readonly rootId?: string;
        readonly repositoryId?: string;
        readonly all?: boolean;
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
        readonly localApprovalMode?: LocalApprovalMode;
        readonly executionPolicy?: ExecutionPolicy;
        readonly clientRequestId?: string;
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
        readonly eventLimit?: number;
        readonly messageLimit?: number;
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
        readonly providerId?: string;
        readonly modelOverride?: string | null;
        readonly effort?: string | null;
        readonly localApprovalMode?: LocalApprovalMode;
        readonly executionPolicy?: ExecutionPolicy;
        readonly clientRequestId?: string;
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
      readonly method: "thread.retargetQueuedInput";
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
      readonly method: "draft.get";
      readonly params: {
        readonly workspaceConnectionId: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "draft.set";
      readonly params: {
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
      };
    }
  | {
      readonly id: string;
      readonly method: "draft.attachment.save";
      readonly params: {
        readonly workspaceConnectionId: string;
        readonly draftId: string;
        readonly name: string;
        readonly mimeType: string;
        readonly dataBase64: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "draft.attachment.delete";
      readonly params: {
        readonly workspaceConnectionId: string;
        readonly draftId: string;
        readonly attachmentId: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "defaults.get";
      readonly params: {
        readonly workspaceConnectionId: string;
      };
    }
  | {
      readonly id: string;
      readonly method: "defaults.set";
      readonly params: {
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
      };
    }
  | {
      readonly id: string;
      readonly method: "repo.list";
      readonly params: ThreadRpcContractMap["repo.list"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "env.list";
      readonly params: ThreadRpcContractMap["env.list"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "env.create";
      readonly params: ThreadRpcContractMap["env.create"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "env.update";
      readonly params: ThreadRpcContractMap["env.update"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "env.archive";
      readonly params: ThreadRpcContractMap["env.archive"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "env.projectDefault.list";
      readonly params: ThreadRpcContractMap["env.projectDefault.list"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "env.projectDefault.set";
      readonly params: ThreadRpcContractMap["env.projectDefault.set"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "env.projectDefaultDismissal.list";
      readonly params: ThreadRpcContractMap["env.projectDefaultDismissal.list"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "env.projectDefaultDismissal.set";
      readonly params: ThreadRpcContractMap["env.projectDefaultDismissal.set"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "repo.registerLocal";
      readonly params: ThreadRpcContractMap["repo.registerLocal"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "repo.update";
      readonly params: ThreadRpcContractMap["repo.update"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "repo.removeCheckout";
      readonly params: ThreadRpcContractMap["repo.removeCheckout"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "repo.ghProbe";
      readonly params: ThreadRpcContractMap["repo.ghProbe"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "repo.ghList";
      readonly params: ThreadRpcContractMap["repo.ghList"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "repo.ghClone";
      readonly params: ThreadRpcContractMap["repo.ghClone"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "thread.spawnChild";
      readonly params: ThreadRpcContractMap["thread.spawnChild"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "thread.spawnBatch";
      readonly params: ThreadRpcContractMap["thread.spawnBatch"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "thread.setLead";
      readonly params: ThreadRpcContractMap["thread.setLead"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "thread.setResolution";
      readonly params: ThreadRpcContractMap["thread.setResolution"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "thread.listChildren";
      readonly params: ThreadRpcContractMap["thread.listChildren"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "thread.attachRecord";
      readonly params: ThreadRpcContractMap["thread.attachRecord"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "github.status";
      readonly params: ThreadRpcContractMap["github.status"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "github.connectStart";
      readonly params: ThreadRpcContractMap["github.connectStart"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "github.selectRepos";
      readonly params: ThreadRpcContractMap["github.selectRepos"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "github.setSync";
      readonly params: ThreadRpcContractMap["github.setSync"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "github.disconnect";
      readonly params: ThreadRpcContractMap["github.disconnect"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "github.syncThreadPr";
      readonly params: ThreadRpcContractMap["github.syncThreadPr"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "github.discover";
      readonly params: ThreadRpcContractMap["github.discover"]["params"];
    }
  | {
      readonly id: string;
      readonly method: "sync_workspaces";
      readonly params: {
        readonly workspaces: readonly PairedWorkspaceConfig[];
        readonly grantedFolders: readonly string[];
        readonly scopedGrantedFolders?: readonly ScopedGrantedFolder[];
      };
    }
  | {
      readonly id: string;
      readonly method: "set_granted_folders";
      readonly params: {
        readonly grantedFolders: readonly string[];
        readonly scopedGrantedFolders?: readonly ScopedGrantedFolder[];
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
        readonly decision: WorkspaceApprovalDecision;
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
      readonly method: "cloud_import_preflight";
      readonly params: { databaseUrl: string; pgBinDir?: string | null; codeVerifier: string };
    }
  | {
      readonly id: string;
      readonly method: "cloud_import_exchange";
      readonly params: import("./cloud-import-auth.ts").CloudImportExchange;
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
      readonly method: "deviceGrant.evaluate";
      readonly params: ThreadRpcContractMap["deviceGrant.evaluate"]["params"];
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
      readonly event: "workspace_thread_updated";
      readonly payload: {
        readonly workspaceConnectionId: string;
        readonly thread: ThreadSummary;
      };
    }
  | {
      readonly type: "event";
      readonly event: "workspace_thread_removed";
      readonly payload: {
        readonly workspaceConnectionId: string;
        readonly threadId: string;
      };
    }
  | {
      readonly type: "event";
      readonly event: "thread_subscription_revoked";
      readonly payload: {
        readonly threadIds: readonly string[];
        readonly workspaceConnectionId?: string;
        readonly reason?: string;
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
        readonly stoppingLocal?: boolean;
        readonly step: string;
        readonly message: string;
      };
    };

export type ProviderDriver = SidecarProviderDriver;
export type ToolExecutionRecord = ToolExecution;
