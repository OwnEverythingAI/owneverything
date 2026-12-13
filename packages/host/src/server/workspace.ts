import {
  STARTER_APP_IDS,
  buildDemoCustomModules,
  type AppId,
  type CustomModuleSummary,
} from "@owneverything/contracts";
import type { OutboxMode, Principal } from "@owneverything/core";
import { listEnabledAppIds, listEnabledCustomModules } from "@owneverything/core";
import {
  createAuth,
  readAuthConfig,
  requirePrincipal,
  AccessError,
  type AuthConfig,
  type RolePermissions,
  type WorkspaceAuth,
} from "@owneverything/core/auth";
import { createPlatform } from "./platform.ts";
import { configuredServerHost, type ServerHost } from "./host.ts";
import { workspaceSetupAvailable } from "@owneverything/core/auth/setup";
import { announceWorkspaceSetup } from "./setup.ts";

export type Workspace = {
  config: AuthConfig;
  platform: ReturnType<typeof createPlatform>;
  auth: WorkspaceAuth;
  rolePermissions?: RolePermissions;
  principal: (headers: Headers) => Promise<Principal>;
} | null;

export function createWorkspace(
  env: NodeJS.ProcessEnv,
  host: ServerHost,
): Workspace {
  const config = readAuthConfig(env);
  if (!config) return null;
  if (!env["DATABASE_URL"])
    throw new Error("DATABASE_URL is required for authentication");
  const platform = createPlatform(env["DATABASE_URL"], host.plugins);
  const auth = createAuth(platform.db, config);
  return {
    config,
    platform,
    auth,
    rolePermissions: host.rolePermissions,
    principal: (headers: Headers) =>
      requirePrincipal(
        platform.db,
        auth,
        config.organizationId,
        headers,
        host.rolePermissions,
      ),
  };
}

export type OutboxAndWorkerMode = "off" | OutboxMode;

/**
 * Resolves the embedded outbox and worker scheduling mode from environment variables:
 * - `OWNEVERYTHING_EMBEDDED_WORKER=0` disables the embedded worker (`"off"`).
 * - `OWNEVERYTHING_OUTBOX_MODE=poll` forces `"poll"` mode even when `OWNEVERYTHING_EMBEDDED_WORKER=1`.
 * - `OWNEVERYTHING_OUTBOX_MODE=event-driven` or `OWNEVERYTHING_EMBEDDED_WORKER=1` selects `"event-driven"`.
 * - Bare self-host with both unset defaults to `"poll"` so multi-process CLI writers never strand outbox rows.
 */
export function resolveOutboxAndWorkerMode(
  env: NodeJS.ProcessEnv,
): OutboxAndWorkerMode {
  if (env["OWNEVERYTHING_EMBEDDED_WORKER"] === "0") {
    return "off";
  }
  if (env["OWNEVERYTHING_OUTBOX_MODE"] === "poll") {
    return "poll";
  }
  if (
    env["OWNEVERYTHING_OUTBOX_MODE"] === "event-driven" ||
    env["OWNEVERYTHING_EMBEDDED_WORKER"] === "1"
  ) {
    return "event-driven";
  }
  return "poll";
}

let workspace: Workspace | undefined;
export function getWorkspace() {
  if (workspace === undefined) {
    workspace = createWorkspace(process.env, configuredServerHost());
    if (workspace) {
      const platform = workspace.platform;
      const workerMode = resolveOutboxAndWorkerMode(process.env);
      if (workerMode !== "off") {
        platform.events.start({ mode: workerMode });
        platform.jobs.start(workspace.config.organizationId, {
          mode: workerMode,
        });
        if (process.env["OWNEVERYTHING_EMBEDDED_WORKER_LOOPS"] !== "0") {
          platform.workers.start(workspace.config.organizationId, {
            mode: workerMode,
          });
        }
      }
      // Close the pool on shutdown too; open connections otherwise keep the process alive.
      for (const signal of ["SIGINT", "SIGTERM"] as const)
        process.once(signal, () => {
          void platform
            .close()
            .catch(() => console.error("Unable to close the workspace worker"));
        });
    }
  }
  if (workspace)
    void announceWorkspaceSetup(workspace).catch(() =>
      console.error("Unable to check first-owner setup; verify database migrations"),
    );
  return workspace;
}

export async function workspaceStatus(headers: Headers) {
  const workspace = getWorkspace();
  if (!workspace) {
    const demoCustom = buildDemoCustomModules().modules.map(
      ({
        id,
        slug,
        name,
        singularName,
        keyPrefix,
        description,
        icon,
        enabled,
        defaultLayout,
        statusField,
      }): CustomModuleSummary => ({
        id,
        slug,
        name,
        singularName,
        keyPrefix,
        description,
        icon,
        enabled,
        defaultLayout,
        statusField,
      }),
    );
    return {
      mode: "demo" as const,
      setupRequired: false,
      user: null,
      access: false,
      permissions: [] as string[],
      enabledApps: [...STARTER_APP_IDS] as AppId[],
      customModules: demoCustom,
    };
  }
  const current = await workspace.auth.api.getSession({ headers });
  let permissions: readonly string[] = [];
  let access = false;
  let enabledApps: AppId[] = [];
  let customModules: CustomModuleSummary[] = [];
  if (current) {
    try {
      permissions = (await workspace.principal(headers)).permissions;
      access = true;
      enabledApps = await listEnabledAppIds(
        workspace.platform.db,
        workspace.config.organizationId,
      );
      if (permissions.includes("custom-module:read")) {
        customModules = await listEnabledCustomModules(
          workspace.platform.db,
          workspace.config.organizationId,
        );
      }
    } catch (error) {
      if (!(error instanceof AccessError)) throw error;
    }
  }
  return {
    mode: workspace.config.mode,
    setupRequired: await workspaceSetupAvailable(workspace.platform.db, workspace.config),
    user: current ? { id: current.user.id, name: current.user.name } : null,
    access,
    permissions,
    enabledApps,
    customModules,
  };
}

export type WorkspaceStatus = Awaited<ReturnType<typeof workspaceStatus>>;
