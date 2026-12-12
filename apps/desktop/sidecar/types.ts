import type {
  AgentRun,
  RunnerStepCheckpoint,
  ScheduledJob,
  ScheduledJobRun,
  WorkspaceApproval,
} from "@owneverything/contracts";
import type { MigrateLocalToCloudParams } from "./cloud-migration.ts";
import type { StartLocalWorkspaceParams } from "./local-runtime.ts";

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
}

export interface PausedCheckpointEntry {
  readonly workspaceId: string;
  readonly approvalId: string;
  readonly expectedVersion: number;
  readonly scheduleId: string;
  readonly scheduleRunId: string;
  readonly leaseToken: string;
  readonly wakeAgentId: string | null;
  readonly checkpoint: RunnerStepCheckpoint;
  readonly priorOutputs: readonly string[];
}

export type SidecarCommand =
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
      readonly method: "shutdown";
      readonly params: Record<string, never>;
    };

export type SidecarOutboundMessage =
  | {
      readonly type: "ready";
      readonly pid: number;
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
