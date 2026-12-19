import type { ServerPlugin } from "@owneverything/core";
import type { RolePermissions } from "@owneverything/core/auth";
import { teamPlugin } from "@owneverything/core/auth/team";
import { createWorkspacePlugin } from "@owneverything/core/workspace";

/**
 * Core plugins every composition installs first, so modules can invoke
 * `team.*` and `workspace.*` (ADR 0014). Modules and customer plugins follow,
 * in the order the customer repository chooses.
 */
export function createCorePlugins(options?: {
  readonly rolePermissions?: RolePermissions;
}): readonly ServerPlugin[] {
  return [
    teamPlugin,
    createWorkspacePlugin(
      options?.rolePermissions
        ? { rolePermissions: options.rolePermissions }
        : undefined,
    ),
  ];
}

export const corePlugins: readonly ServerPlugin[] = createCorePlugins();

/** The server half of a customer composition root. Never import it from browser code. */
export interface ServerHost {
  /** Explicit, ordered plugin list shared by the web server, CLI, and worker. */
  readonly plugins: readonly ServerPlugin[];
  /** Workspace roles mapped to the permissions that installed plugins check. */
  readonly rolePermissions: RolePermissions;
}

/** Typed identity helper; plugin validation happens when the platform installs them. */
export function defineServerHost(host: ServerHost): ServerHost {
  return host;
}

let configured: ServerHost | undefined;

/** Called once by the server entry; request handlers read the composition from here. */
export function configureServerHost(host: ServerHost) {
  if (configured && configured !== host)
    throw new Error("A different server host is already configured");
  configured = host;
}

export function configuredServerHost(): ServerHost {
  if (!configured)
    throw new Error(
      "No server host configured. Export createServerEntry(serverHost) from src/server.ts.",
    );
  return configured;
}
