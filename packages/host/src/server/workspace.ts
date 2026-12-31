import {
  STARTER_APP_IDS,
  buildDemoCustomModules,
  type AppId,
  type CustomModuleSummary,
  type UiPluginNavSummary,
} from "@owneverything/contracts";
import type { Principal } from "@owneverything/core";
import {
  listEnabledAppIds,
  listEnabledCustomModules,
  listEnabledUiPlugins,
} from "@owneverything/core";
import {
  createAuth,
  readAuthConfig,
  requirePrincipal,
  AccessError,
  type AuthConfig,
  type RolePermissions,
  type WorkspaceAuth,
} from "@owneverything/core/auth";
import {
  createPlatform,
  resolveOutboxAndWorkerMode,
  type OutboxAndWorkerMode,
} from "./platform.ts";
import { configuredServerHost, type ServerHost } from "./host.ts";
import { workspaceSetupAvailable } from "@owneverything/core/auth/setup";
import { memberLacksPassword } from "@owneverything/core/auth/console-sign-in";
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

export { resolveOutboxAndWorkerMode, type OutboxAndWorkerMode };

let workspace: Workspace | undefined;
export function getWorkspace() {
  if (workspace === undefined) {
    workspace = createWorkspace(process.env, configuredServerHost());
    if (workspace) {
      const platform = workspace.platform;
      const workerMode = resolveOutboxAndWorkerMode(process.env);
      console.info(`[workspace] Embedded worker mode: ${workerMode}`);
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

/**
 * The hosting console this installation was told about (ADR 0088), or null.
 * Present only when `OWNEVERYTHING_CLOUD_CONSOLE_URL` is set.
 */
// Not exported: the status type is inferred, and must stay nameable from a
// customer's generated route tree.
type HostingConsole = {
  /** The console's origin, where its owner manages the plan and billing. */
  url: string;
  /** Whether the console may sign its owner in here. */
  signIn: boolean;
  /** Where a signed-out visitor goes to be signed in by the console. */
  signInUrl: string | null;
  canSetPassword: boolean;
};
/** Absent on every installation that names no console, demo mode included. */
const NO_HOSTING_CONSOLE: { console?: HostingConsole } = {};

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
      uiPlugins: [] as UiPluginNavSummary[],
      ...NO_HOSTING_CONSOLE,
    };
  }
  const current = await workspace.auth.api.getSession({ headers });
  let permissions: readonly string[] = [];
  let access = false;
  let enabledApps: AppId[] = [];
  let customModules: CustomModuleSummary[] = [];
  let uiPlugins: UiPluginNavSummary[] = [];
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
      if (permissions.includes("member:read")) {
        uiPlugins = await listEnabledUiPlugins(
          workspace.platform.db,
          workspace.config.organizationId,
        );
      }
    } catch (error) {
      if (!(error instanceof AccessError)) throw error;
    }
  }
  const consoleConfig = workspace.config.console;
  const hostingConsole: { console?: HostingConsole } = consoleConfig
    ? {
        console: {
          url: consoleConfig.url,
          signIn: consoleConfig.signIn,
          signInUrl: consoleConfig.signIn
            ? `${consoleConfig.url}/open?workspace=${encodeURIComponent(new URL(workspace.config.baseURL).host)}`
            : null,
          // Only a member who has never had a local password is offered one.
          canSetPassword:
            consoleConfig.signIn && current
              ? await memberLacksPassword(
                  workspace.platform.db,
                  current.user.id,
                )
              : false,
        },
      }
    : NO_HOSTING_CONSOLE;
  return {
    mode: workspace.config.mode,
    ...hostingConsole,
    setupRequired: await workspaceSetupAvailable(workspace.platform.db, workspace.config),
    user: current ? { id: current.user.id, name: current.user.name } : null,
    access,
    permissions,
    enabledApps,
    customModules,
    uiPlugins,
  };
}

export type WorkspaceStatus = Awaited<ReturnType<typeof workspaceStatus>>;
