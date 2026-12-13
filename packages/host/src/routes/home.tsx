import {
  Link,
  defaultStringifySearch,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import type { WebModule } from "@owneverything/core/web";
import { SquaresFour } from "@phosphor-icons/react/SquaresFour";
import { filterEnabledModules, useHostContext } from "../context.ts";
import { useActionClient } from "../use-action-client.ts";
import { useViewState } from "../use-view-state.ts";
import { useRecordNavigation } from "../records/workspace-records.tsx";
import { useConfirmation } from "../shell/workspace-confirmations.tsx";
import { WorkspaceDialog } from "../shell/workspace-dialog.tsx";
import { WorkspacePulse } from "./home-pulse.tsx";
import "./home.css";

/** Mount at `/`: `createFileRoute("/")({ ...homeRoute })`. */
export const homeRoute = {
  head: () => ({ meta: [{ title: "Home · OwnEverything" }] }),
  component: Home,
};

function Home() {
  const { workspace, host } = useHostContext();
  const enabledModules = filterEnabledModules(
    host.modules,
    workspace.enabledApps,
    workspace.customModules,
  );
  if (workspace.mode !== "demo" && enabledModules.some((module) => module.home))
    return <ContributedHome modules={enabledModules} />;
  return (
    <section className="module-page" aria-labelledby="home-title">
      <div className="page-heading">
        <div>
          <h1 id="home-title">A little clarity for your day.</h1>
          <p>
            {workspace.mode === "demo"
              ? "This is a demo workspace with sample records. Changes are temporary and are not saved."
              : "Open an app to get started."}
          </p>
        </div>
      </div>
      {enabledModules.length === 0 ? (
        <p className="module-empty">No apps are enabled.</p>
      ) : (
        <ul className="home-apps" aria-label="Apps">
          {enabledModules.map((module) => {
            const Icon = module.icon ?? SquaresFour;
            return (
              <li key={module.manifest.name}>
                <Link
                  to="/$module"
                  params={{ module: module.manifest.name }}
                  className="home-app"
                >
                  <Icon aria-hidden="true" />
                  <span>
                    <strong>{module.title}</strong>
                    <small>{module.description}</small>
                  </span>
                </Link>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function ContributedHome({ modules }: { modules: readonly WebModule[] }) {
  const contributions = modules
    .filter((module) => module.home)
    .map((module, index) => ({ module, index }))
    .sort(
      (a, b) =>
        (a.module.home!.order ?? 0) - (b.module.home!.order ?? 0) ||
        a.index - b.index,
    )
    .map(({ module }) => module);
  const router = useRouter();
  const selected = useRouterState({
    select: (state): string =>
      typeof state.location.search.home === "string"
        ? state.location.search.home
        : "",
  });
  const active =
    contributions.find((module) => module.manifest.name === selected) ??
    contributions[0]!;
  const actions = useActionClient();
  const records = useRecordNavigation();
  const confirm = useConfirmation();
  const viewState = useViewState(active.manifest.name);
  const Page = active.home!.component;
  return (
    <section className="workspace-home" aria-labelledby="home-title">
      <div className="page-heading">
        <h1 id="home-title">Current work</h1>
      </div>
      <WorkspacePulse modules={modules} actions={actions} />
      {contributions.length > 1 && (
        <div
          className="view-tabs ruled"
          role="group"
          aria-label="Workspace views"
        >
          {contributions.map((module) => (
            <button
              key={module.manifest.name}
              className={`view-tab${module === active ? " active" : ""}`}
              aria-pressed={module === active}
              onClick={() => {
                const current = router.state.location;
                const stringify =
                  router.options.stringifySearch ?? defaultStringifySearch;
                void router.navigate({
                  href:
                    "/" +
                    stringify({
                      ...current.search,
                      home: module.manifest.name,
                    }),
                  replace: true,
                });
              }}
            >
              {module.home!.title}
            </button>
          ))}
        </div>
      )}
      <Page
        Dialog={WorkspaceDialog}
        {...(confirm ? { confirm } : {})}
        key={active.manifest.name}
        {...(actions ? { actions } : {})}
        {...(records ? { records } : {})}
        viewState={viewState}
      />
    </section>
  );
}
