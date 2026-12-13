import { useRouteContext } from "@tanstack/react-router";
import {
  appIdForPlugin,
  type CustomModuleSummary,
} from "@owneverything/contracts";
import type { WebModule } from "@owneverything/core/web";
import type { getWorkspaceStatus } from "./auth.ts";
import { composeModules } from "./compose.ts";
import { createCustomWebModule } from "./custom-module-web.ts";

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
  customModules?: readonly CustomModuleSummary[],
): WebModule[] {
  const builtIn = modules.filter((entry) => isModuleEnabled(entry, enabledApps));
  if (!customModules || customModules.length === 0) return builtIn;
  const existingNames = new Set(builtIn.map((entry) => entry.manifest.name));
  const dynamic = customModules
    .filter((mod) => mod.enabled && !existingNames.has(mod.slug))
    .map(createCustomWebModule);
  return [...builtIn, ...dynamic];
}

export function findModule(
  host: WebHost,
  name: string,
  enabledApps?: readonly string[],
  customModules?: readonly CustomModuleSummary[],
) {
  const builtIn = enabledApps
    ? host.modules.filter((entry) => isModuleEnabled(entry, enabledApps))
    : host.modules;
  const direct = builtIn.find((entry) => entry.manifest.name === name);
  if (direct || !enabledApps || !customModules || customModules.length === 0) {
    return direct;
  }
  const existingNames = new Set(builtIn.map((entry) => entry.manifest.name));
  const custom = customModules.find(
    (mod) => mod.enabled && mod.slug === name && !existingNames.has(mod.slug),
  );
  return custom ? createCustomWebModule(custom) : undefined;
}
