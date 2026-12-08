import "./memory.css";
import { Brain } from "@phosphor-icons/react/Brain";
import { lazy, Suspense, useState } from "react";
import { MemoryEntry } from "@owneverything/contracts";
import type {
  ModulePageProps,
  RecordPageProps,
  WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";
import { memoryEntrySearch } from "./search-web.ts";

// Keep browser stylesheet loading out of native manifest/composition inspection.
const LazyEntryRecord = lazy(() =>
  import("./entry-record.tsx").then((m) => ({ default: m.EntryRecord })),
);
const LazyBriefRecord = lazy(() =>
  import("./brief-record.tsx").then((m) => ({ default: m.BriefRecord })),
);
const LazyKnowledgePanel = lazy(() =>
  import("./knowledge-panel.tsx").then((m) => ({ default: m.KnowledgePanel })),
);
const LazySlackCapturePanel = lazy(() =>
  import("./slack-capture-panel.tsx").then((m) => ({
    default: m.SlackCapturePanel,
  })),
);
// Ensure memory.css is loaded in browser builds without top-level .css imports in web.tsx.
const LazyMemoryStyles = lazy(() =>
  import("./entry-record.tsx").then(() => ({ default: () => null })),
);

function EntryRecordPage(props: RecordPageProps) {
  return (
    <Suspense fallback={<p role="status">Loading knowledge entry…</p>}>
      <LazyEntryRecord {...props} />
    </Suspense>
  );
}

function BriefRecordPage(props: RecordPageProps) {
  return (
    <Suspense fallback={<p role="status">Loading conversation brief…</p>}>
      <LazyBriefRecord {...props} />
    </Suspense>
  );
}

type MemoryTab = "knowledge" | "slack";

function MemoryPage({
  actions,
  records,
  confirm,
  viewState,
  Dialog = "dialog",
}: ModulePageProps) {
  const initialTab: MemoryTab =
    viewState?.value?.tab === "slack" ? "slack" : "knowledge";
  const [localTab, setLocalTab] = useState<MemoryTab>(initialTab);
  const activeTab: MemoryTab =
    viewState?.value?.tab === "slack" || viewState?.value?.tab === "knowledge"
      ? (viewState.value.tab as MemoryTab)
      : localTab;

  function selectTab(next: MemoryTab) {
    setLocalTab(next);
    viewState?.replace({ ...viewState.value, tab: next });
  }

  return (
    <section className="module-page memory-page" aria-labelledby="memory-title">
      <Suspense fallback={null}>
        <LazyMemoryStyles />
      </Suspense>
      <div className="page-heading">
        <div>
          <h1 id="memory-title">Business memory</h1>
          <p>
            Structured company facts, decisions, playbooks, and learnings
            shared across people and agents.
          </p>
        </div>
      </div>

      {!actions ? (
        <div className="empty-state">
          <Brain size={20} aria-hidden />
          <p>
            Sign in to browse shared business memory, connect Slack channels, and
            review captured context. This preview contains no customer data.
          </p>
        </div>
      ) : (
        <>
          <div
            className="view-tabs memory-view-tabs"
            role="tablist"
            aria-label="Business memory sections"
          >
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "knowledge"}
              className={`view-tab${activeTab === "knowledge" ? " active" : ""}`}
              onClick={() => selectTab("knowledge")}
            >
              Knowledge base
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "slack"}
              className={`view-tab${activeTab === "slack" ? " active" : ""}`}
              onClick={() => selectTab("slack")}
            >
              Slack capture
            </button>
          </div>

          {activeTab === "knowledge" ? (
            <Suspense fallback={<p role="status">Loading knowledge base…</p>}>
              <LazyKnowledgePanel
                actions={actions}
                records={records}
                confirm={confirm}
                Dialog={Dialog}
              />
            </Suspense>
          ) : (
            <Suspense fallback={<p role="status">Loading Slack capture…</p>}>
              <LazySlackCapturePanel
                actions={actions}
                records={records}
                Dialog={Dialog}
              />
            </Suspense>
          )}
        </>
      )}
    </section>
  );
}

export const webModule = {
  manifest,
  title: "Memory",
  icon: Brain,
  description:
    "Shared business knowledge, captured Slack threads, and reviewed briefs.",
  component: MemoryPage,
  search: [memoryEntrySearch],
  records: [
    {
      type: "entry",
      title: "Knowledge entry",
      component: EntryRecordPage,
      async resolve({ reference, actions }) {
        if (!actions.permissions.includes("memory:read")) return null;
        const entry = MemoryEntry.parse(
          await actions.execute("memory.entry.get", { id: reference.id }),
        );
        const subtitle = entry.scopeLabel ?? entry.scopeKind;
        return {
          title: entry.title,
          status: entry.kind,
          ...(subtitle ? { subtitle } : {}),
        };
      },
    },
    { type: "thread", title: "Conversation review", component: BriefRecordPage },
    { type: "brief", title: "Published brief", component: BriefRecordPage },
  ],
} satisfies WebModule;
