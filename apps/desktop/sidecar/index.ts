import readline from "node:readline";
import {
  LocalWorkspaceRuntime,
  installParentDisconnectGuards,
} from "./local-runtime.ts";
import { PairedRunner } from "./runner.ts";
import type { SidecarCommand, SidecarOutboundMessage } from "./types.ts";

function emit(message: SidecarOutboundMessage): void {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function logDiagnostic(message: string): void {
  process.stderr.write(`[oe-desktop-sidecar] ${message}\n`);
}

async function main(): Promise<void> {
  const runner = new PairedRunner({
    hooks: {
      onInvalidation(workspaceId, hint) {
        emit({
          type: "event",
          event: "invalidation",
          payload: { workspaceId, hint },
        });
      },
      onApprovalNotification(payload) {
        emit({
          type: "event",
          event: "approval_notification",
          payload,
        });
      },
      onRunUpdate(payload) {
        emit({
          type: "event",
          event: "run_update",
          payload,
        });
      },
      onSyncState(payload) {
        emit({
          type: "event",
          event: "sync_state",
          payload,
        });
      },
      onDiagnostic(message) {
        logDiagnostic(message);
      },
    },
  });

  const localRuntime = new LocalWorkspaceRuntime({
    onDiagnostic: logDiagnostic,
  });

  let shutdownPromise: Promise<void> | null = null;
  const shutdownAll = (graceMs = 3_000): Promise<void> => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = Promise.allSettled([
      localRuntime.stop(graceMs),
      runner.close(),
    ]).then(() => {});
    return shutdownPromise;
  };

  installParentDisconnectGuards({
    onShutdown: () => shutdownAll(3_000),
  });

  const rl = readline.createInterface({
    input: process.stdin,
    crlfDelay: Infinity,
  });

  emit({ type: "ready", pid: process.pid });

  const handleLine = async (line: string) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let cmd: SidecarCommand;
    try {
      cmd = JSON.parse(trimmed) as SidecarCommand;
    } catch {
      logDiagnostic("Received malformed NDJSON command");
      return;
    }

    if (!cmd || typeof cmd.id !== "string" || typeof cmd.method !== "string") {
      return;
    }

    const cmdId = cmd.id;
    try {
      switch (cmd.method) {
        case "sync_workspaces": {
          await runner.syncWorkspaces(
            cmd.params.workspaces,
            cmd.params.grantedFolders,
          );
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          break;
        }
        case "set_granted_folders": {
          runner.setGrantedFolders(cmd.params.grantedFolders);
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          break;
        }
        case "probe_clis": {
          const result = await runner.probeCliPresets();
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "list_approvals": {
          const result = await runner.listApprovals(cmd.params.workspaceId);
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "resolve_approval": {
          const result = await runner.resolveApproval(cmd.params);
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "list_automations": {
          const result = await runner.listAutomations(cmd.params.workspaceId);
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "list_runs": {
          const result = await runner.listRuns(cmd.params.workspaceId);
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "wake_workspace": {
          await runner.wakeWorkspace(cmd.params.workspaceId);
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          break;
        }
        case "start_local_workspace": {
          const status = await localRuntime.start(cmd.params);
          emit({
            type: "response",
            id: cmdId,
            ok: true,
            result: { ok: true, ...status },
          });
          break;
        }
        case "stop_local_workspace": {
          await localRuntime.stop();
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          break;
        }
        case "get_local_status": {
          const status = localRuntime.getStatus();
          emit({ type: "response", id: cmdId, ok: true, result: status });
          break;
        }
        case "migrate_local_to_cloud": {
          const { migrateLocalToCloud } = await import("./cloud-migration.ts");
          const result = await migrateLocalToCloud(cmd.params, {
            stopLocalRuntime: () => localRuntime.stop(),
            onProgress(step, message) {
              emit({
                type: "event",
                event: "migration_progress",
                payload: { step, message },
              });
            },
          });
          emit({ type: "response", id: cmdId, ok: true, result });
          break;
        }
        case "shutdown": {
          await shutdownAll(3_000);
          emit({ type: "response", id: cmdId, ok: true, result: { ok: true } });
          rl.close();
          process.exit(0);
          break;
        }
        default: {
          emit({
            type: "response",
            id: cmdId,
            ok: false,
            error: `Unknown sidecar method`,
          });
        }
      }
    } catch (err) {
      emit({
        type: "response",
        id: cmdId,
        ok: false,
        error: err instanceof Error ? err.message : "Sidecar command failed",
      });
    }
  };

  rl.on("line", (line) => {
    void handleLine(line);
  });

  rl.on("close", () => {
    void shutdownAll(3_000).finally(() => {
      process.exit(0);
    });
  });
}

void main();
