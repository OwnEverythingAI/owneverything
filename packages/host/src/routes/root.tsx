import {
  createRootRouteWithContext,
  HeadContent,
  Link,
  Outlet,
  Scripts,
  redirect,
  useRouterState,
} from "@tanstack/react-router";
import { useMemo, useState, type ReactNode } from "react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { ToastProvider } from "@owneverything/ui";
import "@owneverything/ui/styles.css";
import type { WebModule } from "@owneverything/core/web";
import { WorkspaceShell, themeScript } from "../shell/workspace-shell.tsx";
import "@fontsource-variable/inter";
import stylesheet from "../styles.css?url";
import { getWorkspaceStatus } from "../auth.ts";
import { filterEnabledModules, type HostRouterContext } from "../context.ts";
import { createWorkspaceQueryClient, useLiveSync } from "../live-sync.ts";
import { WorkspaceRecords } from "../records/workspace-records.tsx";
import { WorkspaceConfirmations } from "../shell/workspace-confirmations.tsx";
import { WorkspaceComposer } from "../shell/workspace-composer.tsx";

/** Mount as the customer's `src/routes/__root.tsx`: `export { rootRoute as Route }`. */
export const rootRoute = createRootRouteWithContext<HostRouterContext>()({
  validateSearch: (search: Record<string, unknown>): Record<string, unknown> =>
    search,
  beforeLoad: async ({ location }) => {
    const workspace = await getWorkspaceStatus();
    if (
      workspace.mode !== "demo" &&
      !workspace.access &&
      location.pathname !== "/login" &&
      location.pathname !== "/invite"
    )
      throw redirect({ to: "/login" });
    return { workspace };
  },
  head: () => ({
    meta: [
      { charSet: "utf-8" },
      { name: "viewport", content: "width=device-width, initial-scale=1" },
      { title: "OwnEverything · Your workspace" },
    ],
    links: [{ rel: "stylesheet", href: stylesheet }],
  }),
  shellComponent: Root,
  component: Workspace,
  notFoundComponent: () => (
    <section>
      <p className="eyebrow">404</p>
      <h1>Page not found</h1>
      <p className="lede">This page is not available in your workspace.</p>
      <Link to="/" className="text-link">
        Return to workspace <span aria-hidden="true">→</span>
      </Link>
    </section>
  ),
  errorComponent: ({ reset }) => (
    <section>
      <h1>Something went wrong</h1>
      <p>Try loading this page again.</p>
      <button onClick={reset} type="button">
        Try again
      </button>
    </section>
  ),
});

function LiveSyncBridge({
  enabled,
  queryClient,
}: {
  enabled: boolean;
  queryClient: QueryClient;
}) {
  useLiveSync({ enabled, queryClient });
  return null;
}

function Workspace() {
  const { workspace, host } = rootRoute.useRouteContext();
  const [queryClient] = useState(() => createWorkspaceQueryClient());
  const enabledModules = useMemo(
    () => filterEnabledModules(host.modules, workspace.enabledApps),
    [host.modules, workspace.enabledApps],
  );
  const path = useRouterState({ select: (s) => s.location.pathname });
  const composer = enabledModules.find(
    (module: WebModule) => module.composer,
  )?.composer;
  const signedIn = workspace.user !== null;
  return path === "/login" || path === "/invite" ? (
    <Outlet />
  ) : (
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <WorkspaceConfirmations>
          <WorkspaceRecords modules={enabledModules}>
            <LiveSyncBridge enabled={signedIn} queryClient={queryClient} />
            <WorkspaceShell
              modules={enabledModules}
              signedIn={signedIn}
              {...(workspace.user ? { userName: workspace.user.name } : {})}
            >
              <Outlet />
            </WorkspaceShell>
            {composer && <WorkspaceComposer contribution={composer} />}
          </WorkspaceRecords>
        </WorkspaceConfirmations>
      </ToastProvider>
    </QueryClientProvider>
  );
}

function Root({ children }: { children: ReactNode }) {
  return (
    <html lang="en" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
        <HeadContent />
      </head>
      <body>
        <a className="skip-link" href="#main">
          Skip to content
        </a>
        {children}
        <Scripts />
      </body>
    </html>
  );
}
