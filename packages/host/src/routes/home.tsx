import {
  Link,
  defaultStringifySearch,
  useRouter,
  useRouterState,
} from "@tanstack/react-router";
import type { WebModule } from "@owneverything/core/web";
import { ArrowUpRight } from "@phosphor-icons/react/ArrowUpRight";
import { SquaresFour } from "@phosphor-icons/react/SquaresFour";
import { filterEnabledModules, useHostContext } from "../context.ts";
import { useActionClient } from "../use-action-client.ts";
import { useViewState } from "../use-view-state.ts";
import { useRecordNavigation } from "../records/workspace-records.tsx";
import { useConfirmation } from "../shell/workspace-confirmations.tsx";
import { WorkspaceDialog } from "../shell/workspace-dialog.tsx";
import { WorkspacePulse } from "./home-pulse.tsx";

/** Mount at `/`: `createFileRoute("/")({ ...homeRoute })`. */
export const homeRoute = { component: Home };

function Home() {
  const { workspace, host } = useHostContext();
  const enabledModules = filterEnabledModules(
    host.modules,
    workspace.enabledApps,
  );
  if (workspace.mode !== "demo" && enabledModules.some((module) => module.home))
    return <ContributedHome modules={enabledModules} />;
  return (
    <section className="home-page" aria-labelledby="home-title">
      <div className="home-intro">
        <p className="eyebrow">Your workspace</p>
        <h1 id="home-title">A little clarity for your day.</h1>
        <p>Relationships and work, in one place.</p>
      </div>
      <div className="section-heading">
        <h2>Applications</h2>
        <span>{enabledModules.length} available</span>
      </div>
      <div className="application-list">
        {enabledModules.map((module) => {
          const Icon = module.icon ?? SquaresFour;
          return (
            <Link
              key={module.manifest.name}
              to="/$module"
              params={{ module: module.manifest.name }}
              className="application-row"
            >
              <span className="application-icon">
                <Icon size={21} />
              </span>
              <span className="application-copy">
                <strong>{module.title}</strong>
                <span>{module.description}</span>
              </span>
              <span className="application-destination">
                {module.viewLabel}
              </span>
              <ArrowUpRight size={16} />
            </Link>
          );
        })}
        {enabledModules.length === 0 && (
          <p className="empty-message">No applications enabled.</p>
        )}
      </div>
      <div className="home-note">
        <span className="quiet-dot" />
        <p>
          A workspace you can make your own.
          <br />
          <span>
            {workspace.mode === "demo"
              ? "Explore the demos. Records and edits are temporary."
              : "Workspaces save your projects, docs, memory, agents, and enabled catalog apps."}
          </span>
        </p>
      </div>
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
  const quickTargets = ["projects", "crm", "documents", "memory", "agents"]
    .map((id) => modules.find((m) => m.manifest.name === id))
    .filter((m): m is WebModule => Boolean(m));
  const catalogEnabled = modules.some((m) => m.manifest.name === "catalog");
  return (
    <section className="workspace-home" aria-labelledby="home-title">
      <div className="workspace-home-heading page-heading">
        <h1 id="home-title">Current work</h1>
      </div>
      <WorkspacePulse modules={modules} actions={actions} />
      {contributions.length > 1 && (
        <div className="view-tabs" aria-label="Workspace views">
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
