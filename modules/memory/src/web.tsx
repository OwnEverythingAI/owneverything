import "./memory.css";
import { Brain } from "@phosphor-icons/react/Brain";
import { ClipboardText } from "@phosphor-icons/react/ClipboardText";
import { DotsThree } from "@phosphor-icons/react/DotsThree";
import { Hash } from "@phosphor-icons/react/Hash";
import { Lightbulb } from "@phosphor-icons/react/Lightbulb";
import { ListChecks } from "@phosphor-icons/react/ListChecks";
import { Scales } from "@phosphor-icons/react/Scales";
import { SealCheck } from "@phosphor-icons/react/SealCheck";
import { lazy, Suspense, useEffect, useState } from "react";
import { z } from "zod";
import {
  MemoryChannel,
  MemoryEntry,
  MemoryEntryKind,
} from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ModulePageProps,
  type RecordPageProps,
  type WebModule,
} from "@owneverything/core/web";
import { manifest } from "./index.ts";
import { memoryEntrySearch } from "./search-web.ts";
import { KIND_LABELS, KIND_TITLES, SCOPE_LABELS } from "./web-shared.ts";
import { Owen } from "@owneverything/ui";

// Views and record panels load when they are first shown.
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

function EntryRecordPage(props: RecordPageProps) {
  return (
    <Suspense
      fallback={
        <p role="status" className="module-status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading knowledge entry…
        </p>
      }
    >
      <LazyEntryRecord {...props} />
    </Suspense>
  );
}

function BriefRecordPage(props: RecordPageProps) {
  return (
    <Suspense
      fallback={
        <p role="status" className="module-status">
          {props.reference.type === "thread"
            ? "Loading conversation…"
            : "Loading brief…"}
        </p>
      }
    >
      <LazyBriefRecord {...props} />
    </Suspense>
  );
}

type Channel = z.infer<typeof MemoryChannel>;

/** The sidebar views. A link keeps the view, and the channel for a channel view. */
type MemoryView =
  | { view: "all" | MemoryEntry["kind"] | "briefs" }
  | { view: "channel"; channel: string };

function readView(value: Readonly<Record<string, unknown>>): MemoryView {
  if (value.view === "channel") {
    const channel = z.uuid().safeParse(value.channel);
    if (channel.success) return { view: "channel", channel: channel.data };
  }
  // Saved links may still name the capture views as `tab: "slack"`.
  if (
    value.view === "briefs" ||
    value.view === "channel" ||
    (value.view === undefined && value.tab === "slack")
  )
    return { view: "briefs" };
  const kind = MemoryEntryKind.safeParse(value.view);
  return { view: kind.success ? kind.data : "all" };
}

const KNOWLEDGE_VIEWS = [
  ["all", "All entries", Brain],
  ["fact", KIND_TITLES.fact, SealCheck],
  ["decision", KIND_TITLES.decision, Scales],
  ["playbook", KIND_TITLES.playbook, ListChecks],
  ["learning", KIND_TITLES.learning, Lightbulb],
] as const;

function MemoryWorkspace({
  actions,
  records,
  confirm,
  viewState,
  navigation,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const [localView, setLocalView] = useState<MemoryView>({ view: "all" });
  const view = viewState ? readView(viewState.value) : localView;

  // The channels this member captures. Each is a private view in the sidebar.
  const [channels, setChannels] = useState<Channel[]>([]);
  const [channelAfter, setChannelAfter] = useState<string | null>(null);
  const [channelError, setChannelError] = useState("");
  const [captureRevision, setCaptureRevision] = useState(0);

  async function listChannels(after?: string) {
    return z
      .array(MemoryChannel)
      .parse(
        await actions.execute("memory.channel.list", {
          limit: 50,
          ...(after ? { after } : {}),
        }),
      );
  }
  function showChannels(page: Channel[], append = false) {
    setChannels((previous) => (append ? [...previous, ...page] : page));
    setChannelAfter(page.length === 50 ? page.at(-1)!.id : null);
    setChannelError("");
  }

  useEffect(() => {
    let cancelled = false;
    listChannels().then(
      (page) => {
        if (!cancelled) showChannels(page);
      },
      (cause) => {
        if (!cancelled) setChannelError(errorText(cause));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [actions, captureRevision]);

  function show(next: MemoryView) {
    setLocalView(next);
    viewState?.replace(next);
    navigation?.close();
  }

  const sidebar = (
    <nav aria-label="Memory views">
      <div className="side-nav-group">
        <p className="side-nav-label">Knowledge</p>
        {KNOWLEDGE_VIEWS.map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            className="side-nav-item"
            aria-current={view.view === key ? "page" : undefined}
            onClick={() => show({ view: key })}
          >
            <Icon size={16} aria-hidden="true" />
            <span>{label}</span>
          </button>
        ))}
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Slack capture</p>
        <button
          type="button"
          className="side-nav-item"
          aria-current={view.view === "briefs" ? "page" : undefined}
          onClick={() => show({ view: "briefs" })}
        >
          <ClipboardText size={16} aria-hidden="true" />
          <span>Published briefs</span>
        </button>
        {channels.map((channel) => (
          <button
            key={channel.id}
            type="button"
            className="side-nav-item"
            title={channel.name}
            aria-current={
              view.view === "channel" && view.channel === channel.id
                ? "page"
                : undefined
            }
            onClick={() => show({ view: "channel", channel: channel.id })}
          >
            <Hash size={16} aria-hidden="true" />
            <span>{channel.name}</span>
            {!channel.enabled && (
              <span className="side-nav-count">Paused</span>
            )}
          </button>
        ))}
        {channelAfter && (
          <button
            type="button"
            className="side-nav-item"
            onClick={() =>
              void listChannels(channelAfter).then(
                (page) => showChannels(page, true),
                (cause) => setChannelError(errorText(cause)),
              )
            }
          >
            <DotsThree size={16} aria-hidden="true" />
            <span>Load more</span>
          </button>
        )}
      </div>
    </nav>
  );

  return (
    <section className="module-page memory-page" aria-labelledby="memory-title">
      {navigation ? navigation.render(sidebar) : sidebar}
      <Suspense
        fallback={
          <p role="status" className="module-status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading memory…
          </p>
        }
      >
        {view.view === "briefs" || view.view === "channel" ? (
          <LazySlackCapturePanel
            actions={actions}
            records={records}
            confirm={confirm}
            Dialog={Dialog}
            channelId={view.view === "channel" ? view.channel : null}
            channel={
              view.view === "channel"
                ? channels.find((channel) => channel.id === view.channel)
                : undefined
            }
            channelError={channelError}
            revision={captureRevision}
            onRefresh={() => setCaptureRevision((value) => value + 1)}
            onConnected={async (id) => {
              // List the new channel before showing it, so its view has a name.
              await listChannels().then(showChannels, (cause) =>
                setChannelError(errorText(cause)),
              );
              show({ view: "channel", channel: id });
            }}
          />
        ) : (
          <LazyKnowledgePanel
            actions={actions}
            kind={view.view === "all" ? null : view.view}
            records={records}
            confirm={confirm}
            Dialog={Dialog}
          />
        )}
      </Suspense>
    </section>
  );
}

function MemoryPage(props: ModulePageProps) {
  if (props.actions)
    return <MemoryWorkspace {...props} actions={props.actions} />;
  return (
    <section className="module-page memory-page" aria-labelledby="memory-title">
      <div className="page-heading">
        <div>
          <h1 id="memory-title">Business memory</h1>
          <p>
            Company facts, decisions, playbooks and learnings shared by people
            and agents.
          </p>
        </div>
      </div>
      <div className="empty-state">
        <Brain size={20} aria-hidden="true" />
        <h2>Sign in to use Memory</h2>
        <p>
          Knowledge entries and captured Slack threads are kept in a signed-in
          workspace. This preview holds none.
        </p>
      </div>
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
  layout: "workspace",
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
        return {
          title: entry.title,
          status: KIND_LABELS[entry.kind],
          subtitle: entry.scopeLabel ?? SCOPE_LABELS[entry.scopeKind],
        };
      },
    },
    { type: "thread", title: "Conversation review", component: BriefRecordPage },
    { type: "brief", title: "Published brief", component: BriefRecordPage },
  ],
} satisfies WebModule;
