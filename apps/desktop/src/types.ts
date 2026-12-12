import type {
  AgentRun,
  ScheduledJob,
  ScheduledJobRun,
  WorkspaceApproval,
} from "@owneverything/contracts";

export interface WorkspaceSummary {
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly hasToken: boolean;
  readonly connected: boolean;
  readonly lastSyncAt: string | null;
  readonly lastError: string | null;
}

export interface PairWorkspaceInput {
  readonly name: string;
  readonly baseUrl: string;
  readonly token: string;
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

export interface CliProbeResult {
  readonly preset: string;
  readonly available: boolean;
  readonly version: string | null;
  readonly command: string;
  readonly error: string | null;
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

export interface WorkspaceSyncStateEvent {
  readonly workspaceId: string;
  readonly connected: boolean;
  readonly lastSyncAt: string | null;
  readonly lastError: string | null;
}

export type DesktopMode = "local" | "paired";

export interface LocalModeStatus {
  readonly mode: DesktopMode;
  readonly initialized: boolean;
  readonly pgRunning: boolean;
  readonly pgPort: number | null;
  readonly localOrigin: string | null;
  readonly mcpUrl: string | null;
  readonly nodeRunning: boolean;
  readonly hasLocalKeys: boolean;
  readonly dataDir: string;
}

export interface MigrateLocalToCloudInput {
  readonly cloudApiUrl: string;
  readonly workspaceId: string;
  readonly cloudAuthToken: string;
  readonly ownerEmail: string;
  readonly ownerPassword: string;
  readonly workspaceName?: string;
}

export interface MigrateLocalToCloudResponse {
  readonly ok: true;
  readonly workspaceId: string;
  readonly workspaceUrl: string;
  readonly organizationId: string;
}

export interface MigrationProgressEvent {
  readonly step: string;
  readonly message: string;
}
