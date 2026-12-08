import { useRouteContext } from "@tanstack/react-router";
import { appIdForPlugin } from "@owneverything/contracts";
import type { WebModule } from "@owneverything/core/web";
import type { getWorkspaceStatus } from "./auth.ts";
import { composeModules } from "./compose.ts";

/** The browser half of a customer composition root. Must not import server code. */
export interface WebHost {
  /** Validated, ordered web modules: home cards, navigation, and `/$module` pages. */
  readonly modules: readonly WebModule[];
}

export function defineWebHost(options: {
  modules: readonly WebModule[];
}): WebHost {
  return { modules: composeModules(options.modules) };
}

/** Router context supplied by the customer's `getRouter`. */
export interface HostRouterContext {
  host: WebHost;
}

export type WorkspaceStatus = Awaited<ReturnType<typeof getWorkspaceStatus>>;

/** Context available to every host route after the root route loads. */
export interface HostRouteContext extends HostRouterContext {
  workspace: WorkspaceStatus;
}

/**
 * Host components are mounted by the customer's route files, so they read the
 * root context by id instead of through a file-bound `Route` object.
 */
export function useHostContext(): HostRouteContext {
  return useRouteContext({ from: "__root__" }) as HostRouteContext;
}

export const HOST_MODULE_NAMES: ReadonlySet<string> = new Set([
  "notifications",
  "audit",
  "team",
  "catalog",
  "approvals",
]);

export function isModuleEnabled(
  module: WebModule,
  enabledApps: readonly string[],
): boolean {
  const name = module.manifest.name;
  if (HOST_MODULE_NAMES.has(name)) return true;
  const appId = appIdForPlugin(name);
  if (!appId) return true;
  return enabledApps.includes(appId);
}

export function filterEnabledModules(
  modules: readonly WebModule[],
  enabledApps: readonly string[],
): WebModule[] {
  return modules.filter((entry) => isModuleEnabled(entry, enabledApps));
}

export function findModule(
  host: WebHost,
  name: string,
  enabledApps?: readonly string[],
) {
  const modules = enabledApps
    ? filterEnabledModules(host.modules, enabledApps)
    : host.modules;
  return modules.find((entry) => entry.manifest.name === name);
}
