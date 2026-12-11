// Browser-safe entry. Server composition belongs in `@owneverything/host/server`.
import { createRouter, type AnyRoute } from "@tanstack/react-router";
import type { WebHost } from "./context.ts";
import { RoutePending } from "./shell/route-pending.tsx";

export {
  HOST_MODULE_NAMES,
  defineWebHost,
  filterEnabledModules,
  isModuleEnabled,
  useHostContext,
  type WebHost,
  type HostRouterContext,
  type HostRouteContext,
  type WorkspaceStatus,
} from "./context.ts";
export { composeModules } from "./compose.ts";
export { rootRoute } from "./routes/root.tsx";
export { homeRoute } from "./routes/home.tsx";
export { moduleRoute } from "./routes/module.tsx";
export { moduleRecordRoute } from "./routes/module-record.tsx";
export { loginRoute } from "./routes/login.tsx";
export { inviteRoute } from "./routes/invite.tsx";
export { owenPreviewRoute } from "./routes/owen-preview.tsx";

/** Build the router from the customer's generated route tree and web composition. */
export function createHostRouter<TRouteTree extends AnyRoute>(
  routeTree: TRouteTree,
  host: WebHost,
) {
  return createRouter({
    routeTree,
    context: { host },
    scrollRestoration: true,
    defaultPendingComponent: RoutePending,
  });
}
