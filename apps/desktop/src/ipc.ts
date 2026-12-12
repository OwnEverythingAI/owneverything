import type { WorkspaceApproval } from "@owneverything/contracts";
import type {
  ApprovalNotificationEvent,
  ApprovalWithWorkspace,
  CliProbeResult,
  LocalModeStatus,
  MigrateLocalToCloudInput,
  MigrateLocalToCloudResponse,
  MigrationProgressEvent,
  PairWorkspaceInput,
  PairedRunSummary,
  RunUpdateEvent,
  ScheduledJobWithWorkspace,
  WorkspaceSummary,
  WorkspaceSyncStateEvent,
} from "./types.ts";

interface TauriInternals {
  invoke: <T = unknown>(
    cmd: string,
    args?: Record<string, unknown>,
  ) => Promise<T>;
  transformCallback?: (
    callback: (payload: unknown) => void,
    once?: boolean,
  ) => number;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

export type DesktopCommandName =
  | "desktop_list_workspaces"
  | "desktop_pair_workspace"
  | "desktop_unpair_workspace"
  | "desktop_open_workspace_window"
  | "desktop_list_granted_folders"
  | "desktop_add_granted_folder"
  | "desktop_remove_granted_folder"
  | "desktop_probe_clis"
  | "desktop_list_approvals"
  | "desktop_resolve_approval"
  | "desktop_list_automations"
  | "desktop_list_runs"
  | "desktop_get_local_mode_status"
  | "desktop_start_local_mode"
  | "desktop_stop_local_mode"
  | "desktop_open_local_workspace_window"
  | "desktop_migrate_local_to_cloud";

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.__TAURI_INTERNALS__?.invoke === "function"
  );
}

function getInternals(): TauriInternals {
  if (!isTauriRuntime() || !window.__TAURI_INTERNALS__) {
    throw new Error(
      "Tauri desktop runtime is unavailable; launch via the OwnEverything Desktop app.",
    );
  }
  return window.__TAURI_INTERNALS__;
}

async function invokeDesktop<T>(
  command: DesktopCommandName,
  args?: Record<string, unknown>,
): Promise<T> {
  return getInternals().invoke<T>(command, args);
}

export const desktopIpc = {
  listWorkspaces(): Promise<WorkspaceSummary[]> {
    return invokeDesktop<WorkspaceSummary[]>("desktop_list_workspaces");
  },

  pairWorkspace(input: PairWorkspaceInput): Promise<WorkspaceSummary> {
    return invokeDesktop<WorkspaceSummary>("desktop_pair_workspace", { input });
  },

  unpairWorkspace(workspaceId: string): Promise<void> {
    return invokeDesktop<void>("desktop_unpair_workspace", { workspaceId });
  },

  openWorkspaceWindow(workspaceId: string): Promise<void> {
    return invokeDesktop<void>("desktop_open_workspace_window", { workspaceId });
  },

  listGrantedFolders(): Promise<string[]> {
    return invokeDesktop<string[]>("desktop_list_granted_folders");
  },

  addGrantedFolder(folderPath: string): Promise<string[]> {
    return invokeDesktop<string[]>("desktop_add_granted_folder", {
      path: folderPath,
    });
  },

  removeGrantedFolder(folderPath: string): Promise<string[]> {
    return invokeDesktop<string[]>("desktop_remove_granted_folder", {
      path: folderPath,
    });
  },

  probeClis(): Promise<CliProbeResult[]> {
    return invokeDesktop<CliProbeResult[]>("desktop_probe_clis");
  },

  listApprovals(workspaceId?: string): Promise<ApprovalWithWorkspace[]> {
    return invokeDesktop<ApprovalWithWorkspace[]>("desktop_list_approvals", {
      ...(workspaceId ? { workspaceId } : {}),
    });
  },

  resolveApproval(params: {
    readonly workspaceId: string;
    readonly approvalId: string;
    readonly decision: "approve" | "reject";
    readonly expectedVersion?: number;
    readonly note?: string;
  }): Promise<WorkspaceApproval> {
    return invokeDesktop<WorkspaceApproval>("desktop_resolve_approval", {
      input: params,
    });
  },

  listAutomations(workspaceId?: string): Promise<ScheduledJobWithWorkspace[]> {
    return invokeDesktop<ScheduledJobWithWorkspace[]>(
      "desktop_list_automations",
      {
        ...(workspaceId ? { workspaceId } : {}),
      },
    );
  },

  listRuns(workspaceId?: string): Promise<PairedRunSummary[]> {
    return invokeDesktop<PairedRunSummary[]>("desktop_list_runs", {
      ...(workspaceId ? { workspaceId } : {}),
    });
  },

  getLocalModeStatus(): Promise<LocalModeStatus> {
    return invokeDesktop<LocalModeStatus>("desktop_get_local_mode_status");
  },

  startLocalMode(preferredPort?: number): Promise<LocalModeStatus> {
    return invokeDesktop<LocalModeStatus>(
      "desktop_start_local_mode",
      preferredPort !== undefined ? { preferredPort } : undefined,
    );
  },

  stopLocalMode(): Promise<LocalModeStatus> {
    return invokeDesktop<LocalModeStatus>("desktop_stop_local_mode");
  },

  openLocalWorkspaceWindow(): Promise<void> {
    return invokeDesktop<void>("desktop_open_local_workspace_window");
  },

  migrateLocalToCloud(
    input: MigrateLocalToCloudInput,
  ): Promise<MigrateLocalToCloudResponse> {
    return invokeDesktop<MigrateLocalToCloudResponse>(
      "desktop_migrate_local_to_cloud",
      { input },
    );
  },

  async pickDirectory(): Promise<string | null> {
    const internals = getInternals();
    const selected = await internals.invoke<string | string[] | null>(
      "plugin:dialog|open",
      {
        options: {
          directory: true,
          multiple: false,
          title: "Grant Local Working Folder",
        },
      },
    );
    if (typeof selected === "string") return selected;
    if (Array.isArray(selected) && typeof selected[0] === "string") {
      return selected[0];
    }
    return null;
  },

  async notifyApproval(event: ApprovalNotificationEvent): Promise<void> {
    if (!isTauriRuntime()) return;
    const internals = getInternals();
    try {
      let granted = await internals.invoke<boolean | null>(
        "plugin:notification|is_permission_granted",
      );
      if (granted === false) {
        const res = await internals.invoke<string>(
          "plugin:notification|request_permission",
        );
        granted = res === "granted";
      }
      if (granted === false) return;
      await internals.invoke("plugin:notification|notify", {
        options: {
          title: `Approval needed: ${event.workspaceName}`,
          body: event.stepTitle
            ? `${event.stepTitle} (${event.action})`
            : `${event.action} [${event.riskTier}]`,
        },
      });
    } catch {
      // Notification permissions may be denied by the OS.
    }
  },

  async listen<T>(
    eventName:
      | "desktop://approval-notification"
      | "desktop://run-update"
      | "desktop://sync-state"
      | "desktop://invalidation"
      | "desktop://migration-progress",
    handler: (payload: T) => void,
  ): Promise<() => void> {
    if (!isTauriRuntime()) return () => {};
    const internals = getInternals();
    if (typeof internals.transformCallback !== "function") {
      return () => {};
    }
    const callbackId = internals.transformCallback((raw: unknown) => {
      if (
        raw &&
        typeof raw === "object" &&
        Object.hasOwn(raw, "payload")
      ) {
        handler((raw as { payload: T }).payload);
      }
    });
    const eventId = await internals.invoke<number>("plugin:event|listen", {
      event: eventName,
      target: { kind: "Any" },
      handler: callbackId,
    });
    return () => {
      void internals
        .invoke("plugin:event|unlisten", {
          event: eventName,
          eventId,
        })
        .catch(() => {});
    };
  },
};

export type DesktopNotificationHandler = (
  payload: ApprovalNotificationEvent,
) => void;
export type DesktopRunUpdateHandler = (payload: RunUpdateEvent) => void;
export type DesktopSyncStateHandler = (payload: WorkspaceSyncStateEvent) => void;
export type DesktopMigrationProgressHandler = (
  payload: MigrationProgressEvent,
) => void;
