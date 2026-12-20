import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { isAttentionThread } from "../store/cockpitStore.ts";
import {
  isHiddenLegacyEmptyThread,
  type InlineView,
  type LocalModeStatus,
  type SidebarGroupMode,
  type ThreadAttachment,
  type ThreadRecord,
  type ThreadSummary,
  type ThreadViewState,
  type WorkspaceConnection,
  type WorkspaceRepositoryWithCheckout,
  type WorkspaceSummary,
} from "../types.ts";
import { CockpitIcon, providerIconName } from "./Rail.tsx";

export { isHiddenLegacyEmptyThread };

export interface SidebarWorkspaceOption {
  readonly id: string;
  readonly name: string;
  readonly subLabel?: string;
  readonly connectionStatus?: WorkspaceConnection["status"];
}

export interface SidebarProps {
  readonly activeInlineView: InlineView;
  readonly workspaces: readonly SidebarWorkspaceOption[];
  readonly activeWorkspaceId: string | null;
  readonly localStatus: LocalModeStatus | null;
  readonly threads: readonly ThreadSummary[];
  readonly activeThreadId: string | null;
  readonly creatingThread?: boolean;
  readonly stagedAttachmentsByThread?: Readonly<
    Record<string, readonly ThreadAttachment[]>
  >;
  readonly viewStateByThread?: Readonly<Record<string, ThreadViewState>>;
  readonly recordsByThread?: Readonly<Record<string, readonly ThreadRecord[]>>;
  readonly workspaceRepositories?: readonly WorkspaceRepositoryWithCheckout[];
  readonly groupMode?: SidebarGroupMode;
  readonly onChangeGroupMode?: (mode: SidebarGroupMode) => void;
  readonly onOpenReposSettings?: () => void;
  readonly refreshingConnections?: boolean;
  readonly activeTurnsCount?: number;
  readonly keepAwakeActive?: boolean;
  readonly onSelectWorkspace?: (workspaceId: string) => void;
  readonly onRefreshConnections?: () => void;
  readonly onOpenPairModal?: () => void;
  readonly onOpenSearch?: () => void;
  readonly onCreateThread: () => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onArchiveThread: (threadId: string) => void;
  readonly subNavIndex?: number;
  readonly onSelectSubNav?: (index: number) => void;
  readonly onSelectInlineView?: (view: InlineView) => void;
}

const SUBNAV_ITEMS: Record<
  Exclude<InlineView, "threads" | "app">,
  readonly string[]
> = {
  approvals: ["Waiting", "History"],
  automations: ["Schedules", "Recent runs"],
  settings: ["Local & cloud", "Repos & folders", "Providers"],
};

const VIEW_TITLE: Record<Exclude<InlineView, "threads" | "app">, string> = {
  approvals: "Approvals",
  automations: "Automations",
  settings: "Settings",
};

function formatConnectionStatusLabel(
  status: WorkspaceConnection["status"] | undefined,
): string | null {
  if (!status || status === "connected") return null;
  if (status === "auth_required") return "Auth required";
  if (status === "revoked") return "Revoked";
  return "Offline";
}

export function buildWorkspaceOptions(
  workspacesById: Readonly<Record<string, WorkspaceSummary>>,
  connectionsById: Readonly<Record<string, WorkspaceConnection>>,
  workspaceOrder: readonly string[],
  localStatus: LocalModeStatus | null,
): SidebarWorkspaceOption[] {
  const seen = new Set<string>();
  const out: SidebarWorkspaceOption[] = [];

  for (const id of workspaceOrder) {
    if (seen.has(id)) continue;
    seen.add(id);
    const conn = connectionsById[id];
    if (id === "local") {
      out.push({
        id: "local",
        name: "Local Mode",
        subLabel: "PG17",
        ...(conn ? { connectionStatus: conn.status } : {}),
      });
      continue;
    }
    const ws = workspacesById[id];
    const name = ws?.name ?? conn?.name ?? id;
    const derivedStatus: WorkspaceConnection["status"] | undefined =
      conn?.status ?? (ws ? (ws.connected ? "connected" : "offline") : undefined);
    out.push({
      id,
      name,
      ...(derivedStatus ? { connectionStatus: derivedStatus } : {}),
    });
  }

  if (!seen.has("local")) {
    const localConn = connectionsById["local"];
    out.push({
      id: "local",
      name: "Local Mode",
      subLabel: localStatus?.pgRunning ? "PG17" : "PG17 · stopped",
      ...(localConn ? { connectionStatus: localConn.status } : {}),
    });
  }

  return out;
}

export function resolvePrimaryRepositoryForThread(
  thread: ThreadSummary,
  workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[],
): WorkspaceRepositoryWithCheckout | null {
  if (thread.environmentKind === "workspace-only") return null;
  if (thread.environmentConfig["zeroPrimary"] === true) return null;

  const primaryRoot = thread.environmentRoots?.find((r) => r.role === "primary");
  if (primaryRoot?.repositoryId) {
    const hit = workspaceRepositories.find(
      (r) => r.repository.id === primaryRoot.repositoryId,
    );
    if (hit) return hit;
  }

  const cfgRepoId = thread.environmentConfig["repositoryId"];
  if (typeof cfgRepoId === "string" && cfgRepoId.trim()) {
    const hit = workspaceRepositories.find(
      (r) => r.repository.id === cfgRepoId.trim(),
    );
    if (hit) return hit;
  }

  const candidatePath =
    typeof thread.environmentConfig["repoDir"] === "string" &&
    thread.environmentConfig["repoDir"].trim()
      ? thread.environmentConfig["repoDir"].trim()
      : typeof thread.environmentConfig["folderPath"] === "string" &&
          thread.environmentConfig["folderPath"].trim()
        ? thread.environmentConfig["folderPath"].trim()
        : typeof thread.environmentConfig["cwd"] === "string" &&
            thread.environmentConfig["cwd"].trim()
          ? thread.environmentConfig["cwd"].trim()
          : null;

  if (candidatePath) {
    for (const entry of workspaceRepositories) {
      if (
        entry.checkouts.some(
          (c) => c.canonicalPath === candidatePath || c.grantRef === candidatePath,
        )
      ) {
        return entry;
      }
    }
  }

  return null;
}

export function resolveReferenceRepositoriesForThread(
  thread: ThreadSummary,
  workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[],
): WorkspaceRepositoryWithCheckout[] {
  const refIds: string[] = [];
  if (thread.environmentRoots && thread.environmentRoots.length > 0) {
    for (const r of thread.environmentRoots) {
      if (r.role === "reference" && r.repositoryId) {
        refIds.push(r.repositoryId);
      }
    }
  } else if (Array.isArray(thread.environmentConfig["referenceRepositoryIds"])) {
    for (const id of thread.environmentConfig["referenceRepositoryIds"]) {
      if (typeof id === "string" && id.trim()) refIds.push(id.trim());
    }
  }
  const seen = new Set<string>();
  const out: WorkspaceRepositoryWithCheckout[] = [];
  for (const id of refIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    const hit = workspaceRepositories.find((r) => r.repository.id === id);
    if (hit) out.push(hit);
  }
  return out;
}

function mergeThreadExplicitRecords(
  records: readonly ThreadRecord[] | undefined,
  thread?: ThreadSummary | null,
): readonly ThreadRecord[] {
  const combined = [
    ...(thread?.explicitRecords ?? []),
    ...(records ?? []),
  ];
  if (combined.length === 0) return [];
  const seen = new Set<string>();
  const explicit: ThreadRecord[] = [];
  for (const rec of combined) {
    if (rec.linkRole !== "primary" && rec.linkRole !== "linked") continue;
    const key = `${rec.module}:${rec.entity}:${rec.recordId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    explicit.push(rec);
  }
  return explicit;
}

export function getExplicitProjectGroupForThread(
  records: readonly ThreadRecord[] | undefined,
  thread?: ThreadSummary | null,
): { readonly key: string; readonly label: string } | null {
  const explicit = mergeThreadExplicitRecords(records, thread);
  if (explicit.length === 0) return null;
  const projectEntity = explicit.find((rec) => rec.entity === "project");
  if (projectEntity) {
    return {
      key: `${projectEntity.module}:${projectEntity.entity}:${projectEntity.recordId}`,
      label: projectEntity.label,
    };
  }
  const hasProjectsModuleRecord = explicit.some(
    (rec) => rec.module === "projects",
  );
  if (hasProjectsModuleRecord) {
    return {
      key: "projects:__linked_tasks__",
      label: "Linked tasks",
    };
  }
  return null;
}

export function getExplicitProjectLabelForThread(
  records: readonly ThreadRecord[] | undefined,
  thread?: ThreadSummary | null,
): string | null {
  return getExplicitProjectGroupForThread(records, thread)?.label ?? null;
}

function isRecentToday(thread: ThreadSummary, nowMs: number): boolean {
  if (thread.section === "today") return true;
  if (thread.section === "earlier") return false;
  const parsed = Date.parse(thread.updatedAt);
  if (Number.isNaN(parsed)) return true;
  return nowMs - parsed < 24 * 60 * 60 * 1000;
}

export interface SidebarSection {
  readonly key: string;
  readonly heading: string | null;
  readonly mono?: boolean;
  readonly hideTag?: boolean;
  readonly flat?: boolean;
  readonly items: readonly ThreadSummary[];
}

export function buildSidebarSections(params: {
  readonly filterMode: "all" | "needs_you";
  readonly groupMode: SidebarGroupMode;
  readonly threads: readonly ThreadSummary[];
  readonly workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[];
  readonly recordsByThread: Readonly<Record<string, readonly ThreadRecord[]>>;
  readonly nowMs?: number;
}): {
  readonly sections: readonly SidebarSection[];
  readonly childrenByParent: ReadonlyMap<string, readonly ThreadSummary[]>;
} {
  const {
    filterMode,
    groupMode,
    threads,
    workspaceRepositories,
    recordsByThread,
    nowMs = Date.now(),
  } = params;

  const visibleIds = new Set(threads.map((t) => t.id));
  const childrenByParent = new Map<string, ThreadSummary[]>();
  const topThreads: ThreadSummary[] = [];

  for (const t of threads) {
    if (t.parentThreadId && visibleIds.has(t.parentThreadId)) {
      const list = childrenByParent.get(t.parentThreadId) ?? [];
      list.push(t);
      childrenByParent.set(t.parentThreadId, list);
    } else {
      topThreads.push(t);
    }
  }

  if (filterMode === "needs_you") {
    const needs = threads.filter(isAttentionThread);
    return {
      sections:
        needs.length > 0
          ? [{ key: "needs", heading: null, flat: true, items: needs }]
          : [],
      childrenByParent,
    };
  }

  const out: SidebarSection[] = [];

  const pinned = topThreads.filter((t) => t.pinned || t.isLead);
  const unpinned = topThreads.filter((t) => !t.pinned && !t.isLead);

  if (groupMode === "recent") {
    const today = unpinned.filter((t) => isRecentToday(t, nowMs));
    const earlier = unpinned.filter((t) => !isRecentToday(t, nowMs));
    if (pinned.length > 0) {
      out.push({ key: "pinned", heading: "Pinned", items: pinned });
    }
    if (today.length > 0) {
      out.push({ key: "today", heading: "Today", items: today });
    }
    if (earlier.length > 0) {
      out.push({ key: "earlier", heading: "Earlier", items: earlier });
    }
    return { sections: out, childrenByParent };
  }

  if (pinned.length > 0) {
    out.push({ key: "pinned", heading: "Pinned", items: pinned });
  }

  if (groupMode === "repo") {
    const byRepoId = new Map<string, ThreadSummary[]>();
    const repoNames = new Map<string, string>();
    for (const r of workspaceRepositories) {
      repoNames.set(r.repository.id, r.repository.name);
    }
    const workspaceOnly: ThreadSummary[] = [];

    for (const t of unpinned) {
      const primary = resolvePrimaryRepositoryForThread(
        t,
        workspaceRepositories,
      );
      if (primary) {
        const list = byRepoId.get(primary.repository.id) ?? [];
        list.push(t);
        byRepoId.set(primary.repository.id, list);
      } else {
        workspaceOnly.push(t);
      }
    }

    for (const [repoId, items] of byRepoId.entries()) {
      out.push({
        key: `repo:${repoId}`,
        heading: repoNames.get(repoId) ?? repoId,
        mono: true,
        hideTag: true,
        items,
      });
    }
    if (workspaceOnly.length > 0) {
      out.push({
        key: "repo:workspace-only",
        heading: "Workspace only",
        items: workspaceOnly,
      });
    }
    return { sections: out, childrenByParent };
  }

  // groupMode === "project"
  const byProjectKey = new Map<
    string,
    { readonly label: string; readonly items: ThreadSummary[] }
  >();
  const noProject: ThreadSummary[] = [];

  for (const t of unpinned) {
    const proj = getExplicitProjectGroupForThread(recordsByThread[t.id], t);
    if (proj) {
      const existing = byProjectKey.get(proj.key);
      if (existing) {
        existing.items.push(t);
      } else {
        byProjectKey.set(proj.key, { label: proj.label, items: [t] });
      }
    } else {
      noProject.push(t);
    }
  }

  for (const [projKey, group] of byProjectKey.entries()) {
    out.push({
      key: `project:${projKey}`,
      heading: group.label,
      items: group.items,
    });
  }
  if (noProject.length > 0) {
    out.push({
      key: "project:none",
      heading: "No project",
      items: noProject,
    });
  }

  return { sections: out, childrenByParent };
}

function LeadIcon({ size = 15 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.25}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="8" cy="8" r="2" />
      <circle cx="8" cy="2.7" r="1.2" />
      <circle cx="3.2" cy="11.7" r="1.2" />
      <circle cx="12.8" cy="11.7" r="1.2" />
      <path d="M8 6V3.9M6.3 9.2 4.2 10.9M9.7 9.2l2.1 1.7" />
    </svg>
  );
}

function renderRepoTag(
  thread: ThreadSummary,
  workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[],
  compact: boolean,
) {
  if (thread.environmentKind === "workspace-only") return null;

  const primary = resolvePrimaryRepositoryForThread(
    thread,
    workspaceRepositories,
  );
  const refs = resolveReferenceRepositoriesForThread(
    thread,
    workspaceRepositories,
  );
  const isWorktree = thread.environmentKind === "git-worktree";

  if (!primary) {
    if (refs.length === 0) {
      const rawPath =
        typeof thread.environmentConfig["repoDir"] === "string"
          ? thread.environmentConfig["repoDir"]
          : typeof thread.environmentConfig["folderPath"] === "string"
            ? thread.environmentConfig["folderPath"]
            : typeof thread.environmentConfig["cwd"] === "string"
              ? thread.environmentConfig["cwd"]
              : null;
      if (!rawPath) return null;
      const base = rawPath.split("/").filter(Boolean).pop() ?? rawPath;
      return (
        <span className="rtag" title={rawPath}>
          {isWorktree && <CockpitIcon name="branch" size={9} strokeWidth={1.5} />}
          {base}
        </span>
      );
    }
    if (refs.length === 1) {
      const only = refs[0]!.repository;
      return (
        <span className="rtag" title={`${only.name} · read-only`}>
          {only.shortTag}
          <span className="k">ro</span>
        </span>
      );
    }
    return (
      <span className="rtag" title={`${refs.length} repos attached`}>
        {refs.length} repos
      </span>
    );
  }

  return (
    <span
      className="rtag"
      title={`${primary.repository.name}${isWorktree ? " · worktree" : ""}${
        refs.length > 0 ? ` · +${refs.length} attached` : ""
      }`}
    >
      {isWorktree && <CockpitIcon name="branch" size={9} strokeWidth={1.5} />}
      {primary.repository.shortTag}
      {refs.length > 0 && !compact && (
        <span className="k">+{refs.length}</span>
      )}
    </span>
  );
}

export function Sidebar({
  activeInlineView,
  workspaces,
  activeWorkspaceId,
  threads,
  activeThreadId,
  stagedAttachmentsByThread = {},
  viewStateByThread = {},
  recordsByThread = {},
  workspaceRepositories = [],
  groupMode: controlledGroupMode,
  onChangeGroupMode,
  onOpenReposSettings,
  activeTurnsCount = 0,
  keepAwakeActive = false,
  onOpenSearch,
  onCreateThread,
  onSelectThread,
  onArchiveThread,
  subNavIndex = 0,
  onSelectSubNav,
  onSelectInlineView,
}: SidebarProps) {
  const [filterMode, setFilterMode] = useState<"all" | "needs_you">("all");
  const [wsMenuOpen, setWsMenuOpen] = useState(false);
  const wsMenuRef = useRef<HTMLDivElement | null>(null);
  const [uncontrolledGroupMode, setUncontrolledGroupMode] =
    useState<SidebarGroupMode>("recent");
  const [expandedParents, setExpandedParents] = useState<
    Readonly<Record<string, boolean>>
  >({});

  useEffect(() => {
    setWsMenuOpen(false);
  }, [activeWorkspaceId, activeInlineView]);

  useEffect(() => {
    if (!wsMenuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (wsMenuRef.current && !wsMenuRef.current.contains(ev.target as Node)) {
        setWsMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setWsMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [wsMenuOpen]);

  const groupMode = controlledGroupMode ?? uncontrolledGroupMode;
  const setGroupMode = (mode: SidebarGroupMode) => {
    if (onChangeGroupMode) {
      onChangeGroupMode(mode);
    } else {
      setUncontrolledGroupMode(mode);
    }
  };

  const nonEmptyThreads = useMemo(
    () =>
      threads.filter(
        (t) =>
          !isHiddenLegacyEmptyThread(t, {
            hasStagedAttachments:
              (stagedAttachmentsByThread[t.id]?.length ?? 0) > 0,
            hasDraftText: Boolean(viewStateByThread[t.id]?.draftText?.trim()),
          }),
      ),
    [threads, stagedAttachmentsByThread, viewStateByThread],
  );

  const attentionCount = useMemo(
    () => nonEmptyThreads.filter(isAttentionThread).length,
    [nonEmptyThreads],
  );

  const { sections, childrenByParent } = useMemo(
    () =>
      buildSidebarSections({
        filterMode,
        groupMode,
        threads: nonEmptyThreads,
        workspaceRepositories,
        recordsByThread,
      }),
    [
      filterMode,
      groupMode,
      nonEmptyThreads,
      workspaceRepositories,
      recordsByThread,
    ],
  );

  useEffect(() => {
    if (activeInlineView === "app" || !activeThreadId) return;
    const activeThread = nonEmptyThreads.find((t) => t.id === activeThreadId);
    const parentId = activeThread?.parentThreadId;
    if (parentId && expandedParents[parentId] === false) {
      setExpandedParents((prev) => {
        if (prev[parentId] === undefined) return prev;
        const next = { ...prev };
        delete next[parentId];
        return next;
      });
    }
  }, [activeInlineView, activeThreadId, nonEmptyThreads, expandedParents]);

  if (activeInlineView === "app") {
    return null;
  }

  const currentWorkspace =
    workspaces.find((w) => w.id === activeWorkspaceId) ??
    workspaces[0] ?? {
      id: "local",
      name: "Local Mode",
      subLabel: "PG17",
    };
  const currentStatusLabel = formatConnectionStatusLabel(
    currentWorkspace.connectionStatus,
  );
  const activeRepoCount = workspaceRepositories.filter(
    (r) => !r.repository.archivedAt && r.repository.kind === "git",
  ).length;

  const isParentExpanded = (parent: ThreadSummary, kids: readonly ThreadSummary[]) => {
    if (kids.some((k) => k.id === activeThreadId)) {
      return true;
    }
    if (expandedParents[parent.id] !== undefined) {
      return expandedParents[parent.id]!;
    }
    return (
      Boolean(parent.isLead) ||
      activeThreadId === parent.id
    );
  };

  const renderStatusGlyph = (
    thread: ThreadSummary,
    isChild = false,
  ) => {
    const isRunning = thread.status === "running";
    const isWaiting =
      thread.status === "waiting_interaction" ||
      thread.pendingInteractionCount > 0;
    const isUncertain =
      thread.status === "unknown_outcome" || thread.status === "failed";
    const isUnread =
      activeThreadId !== thread.id &&
      !isRunning &&
      !isWaiting &&
      !isUncertain &&
      thread.unreadCount > 0;

    if (isRunning) {
      return <span className="spin" aria-label="Running" />;
    }
    if (isUncertain) {
      return (
        <span
          className="ind err"
          aria-label={
            thread.status === "unknown_outcome" ? "Uncertain outcome" : "Failed"
          }
          title={
            thread.status === "unknown_outcome"
              ? "Uncertain outcome — inspect before retrying"
              : "Turn failed"
          }
        />
      );
    }
    if (isWaiting) {
      return <span className="ind w" aria-label="Waiting on you" />;
    }
    if (isUnread) {
      return <span className="ind" aria-label="Unread" />;
    }
    if (isChild) {
      if (thread.resolutionState === "resolved") {
        return (
          <span className="okc" title="Done / Resolved" aria-label="Resolved">
            <CockpitIcon name="check" size={12} strokeWidth={1.7} />
          </span>
        );
      }
      if (thread.resolutionState === "reopened") {
        return (
          <span
            className="ind reopened"
            title="Reopened"
            aria-label="Reopened"
          />
        );
      }
      return <span className="ind o" aria-label="Idle" />;
    }
    return null;
  };

  const renderThreadRow = (
    thread: ThreadSummary,
    opts: { readonly flat?: boolean; readonly hideTag?: boolean },
  ) => {
    const kids = opts.flat ? [] : (childrenByParent.get(thread.id) ?? []);
    const expanded = kids.length > 0 && isParentExpanded(thread, kids);
    const displayProviderId =
      typeof thread.environmentConfig["providerId"] === "string" &&
      thread.environmentConfig["providerId"].trim()
        ? thread.environmentConfig["providerId"]
        : thread.providerId;
    const isUnread =
      activeThreadId !== thread.id &&
      thread.status !== "running" &&
      thread.status !== "waiting_interaction" &&
      thread.pendingInteractionCount === 0 &&
      thread.unreadCount > 0;

    let statusNode = renderStatusGlyph(thread, false);
    if (!statusNode && kids.length > 0 && !expanded) {
      if (kids.some(isAttentionThread)) {
        statusNode = (
          <span
            className="ind w"
            title="A subthread needs you"
            aria-label="A subthread needs you"
          />
        );
      } else if (kids.some((k) => k.status === "running")) {
        statusNode = (
          <span
            className="spin"
            title="Subthreads running"
            aria-label="Subthreads running"
          />
        );
      }
    }

    return (
      <div key={thread.id} role="listitem">
        <div
          className={`srow-wrap ${activeThreadId === thread.id ? "on" : ""} ${
            kids.length > 0 && expanded ? "haskids" : ""
          }`}
        >
          <button
            type="button"
            className={`srow ${activeThreadId === thread.id ? "on" : ""} ${
              isUnread ? "unread" : ""
            }`}
            title={thread.title}
            onClick={() => onSelectThread(thread.id)}
          >
            <span className="gl">
              {thread.isLead ? (
                <LeadIcon size={15} />
              ) : (
                <CockpitIcon
                  name={providerIconName(displayProviderId)}
                  size={15}
                />
              )}
            </span>
            <span className="tt">
              {opts.flat && thread.parentThreadId ? (
                <span className="faint">↳ </span>
              ) : null}
              {thread.title}
            </span>
            {!opts.hideTag &&
              !thread.isLead &&
              renderRepoTag(thread, workspaceRepositories, true)}
            {statusNode}
          </button>
          {kids.length > 0 && (
            <button
              type="button"
              className={`kc ${expanded ? "" : "shut"}`}
              aria-expanded={expanded}
              title={`${kids.length} subthread${kids.length === 1 ? "" : "s"}`}
              aria-label={`Toggle ${kids.length} subthreads`}
              onClick={(e) => {
                e.stopPropagation();
                setExpandedParents((prev) => ({
                  ...prev,
                  [thread.id]: !expanded,
                }));
              }}
            >
              {kids.length}
              <CockpitIcon name="chev" size={11} />
            </button>
          )}
          <button
            type="button"
            className="srow-archive"
            title="Archive thread"
            aria-label={`Archive ${thread.title}`}
            onClick={(e) => {
              e.stopPropagation();
              onArchiveThread(thread.id);
            }}
          >
            <CockpitIcon name="archive" size={13} />
          </button>
        </div>
        {kids.length > 0 && expanded && (
          <div className="kids" role="list" aria-label={`Subthreads of ${thread.title}`}>
            {kids.map((kid) => (
              <div
                key={kid.id}
                role="listitem"
                className={`srow-wrap ${activeThreadId === kid.id ? "on" : ""}`}
              >
                <button
                  type="button"
                  className={`srow kid ${activeThreadId === kid.id ? "on" : ""}`}
                  title={kid.title}
                  onClick={() => onSelectThread(kid.id)}
                >
                  <span className="st">{renderStatusGlyph(kid, true)}</span>
                  <span className="tt">{kid.title}</span>
                  {renderRepoTag(kid, workspaceRepositories, false)}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
    );
  };

  const openReposSettings = () => {
    setWsMenuOpen(false);
    if (onOpenReposSettings) {
      onOpenReposSettings();
    } else {
      onSelectSubNav?.(1);
      onSelectInlineView?.("settings");
    }
  };

  return (
    <aside className="side">
      {activeInlineView === "threads" ? (
        <>
          <div className="side-actions">
            <button
              type="button"
              className="srow side-new-btn"
              onClick={onCreateThread}
            >
              <span className="gl">
                <CockpitIcon name="plus" size={15} />
              </span>
              <span className="tt">New thread</span>
            </button>
            {onOpenSearch && (
              <button
                type="button"
                className="side-search-btn"
                title="Search threads (⌘K)"
                aria-label="Search threads"
                onClick={onOpenSearch}
              >
                ⌘K
              </button>
            )}
          </div>

          <div
            className={
              wsMenuOpen ? "side-ws-header menu-open" : "side-ws-header"
            }
            ref={wsMenuRef}
          >
            <span className="nm">{currentWorkspace.name}</span>
            {currentStatusLabel && (
              <span
                className={`conn-pill ${currentWorkspace.connectionStatus ?? ""}`}
                title={`Connection status: ${currentStatusLabel}`}
              >
                {currentStatusLabel}
              </span>
            )}
            {attentionCount > 0 && filterMode !== "needs_you" && (
              <button
                type="button"
                className="ws-attn-pill"
                title={`Show ${attentionCount} thread${attentionCount === 1 ? "" : "s"} needing you`}
                aria-label={`Needs you (${attentionCount})`}
                onClick={() => setFilterMode("needs_you")}
              >
                <span className="ind w" aria-hidden="true" />
                <span>{attentionCount}</span>
              </button>
            )}
            <button
              type="button"
              className={wsMenuOpen ? "ws-menu-btn on" : "ws-menu-btn"}
              aria-label="Workspace list options"
              aria-haspopup="menu"
              aria-expanded={wsMenuOpen}
              title="Filter, group, and workspace repos"
              onClick={() => setWsMenuOpen((prev) => !prev)}
            >
              <CockpitIcon name="more" size={14} />
            </button>

            {wsMenuOpen && (
              <div
                className="pop side-menu"
                role="menu"
                aria-label="Thread list options"
              >
                <div className="pop-sec">Filter</div>
                <button
                  type="button"
                  className="pi"
                  role="menuitemradio"
                  aria-checked={filterMode === "all"}
                  onClick={() => {
                    setFilterMode("all");
                    setWsMenuOpen(false);
                  }}
                >
                  <span className="nm">All threads</span>
                  {filterMode === "all" && (
                    <span className="ck">
                      <CockpitIcon name="check" size={13} />
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="pi"
                  role="menuitemradio"
                  aria-checked={filterMode === "needs_you"}
                  onClick={() => {
                    setFilterMode("needs_you");
                    setWsMenuOpen(false);
                  }}
                >
                  <span className="nm">Needs you</span>
                  {attentionCount > 0 && (
                    <span className="sub">{attentionCount}</span>
                  )}
                  {filterMode === "needs_you" && (
                    <span className="ck">
                      <CockpitIcon name="check" size={13} />
                    </span>
                  )}
                </button>
                <div className="pdiv" />
                <div className="pop-sec">Group by</div>
                {(
                  [
                    ["recent", "Recent"],
                    ["repo", "Repo"],
                    ["project", "Project"],
                  ] as const
                ).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    className="pi"
                    role="menuitemradio"
                    aria-checked={groupMode === mode}
                    disabled={filterMode === "needs_you"}
                    onClick={() => {
                      setGroupMode(mode);
                      setWsMenuOpen(false);
                    }}
                  >
                    <span className="nm">{label}</span>
                    {groupMode === mode && (
                      <span className="ck">
                        <CockpitIcon name="check" size={13} />
                      </span>
                    )}
                  </button>
                ))}
                <div className="pdiv" />
                <button
                  type="button"
                  className="pi"
                  role="menuitem"
                  onClick={openReposSettings}
                >
                  <span style={{ color: "var(--muted)" }}>
                    <CockpitIcon name="branch" size={13} strokeWidth={1.4} />
                  </span>
                  <span className="nm">Repos &amp; folders…</span>
                  <span className="sub">
                    {activeRepoCount} {activeRepoCount === 1 ? "repo" : "repos"}
                  </span>
                </button>
              </div>
            )}
          </div>

          {filterMode === "needs_you" && (
            <div className="side-active-filter">
              <span className="filter-pill">
                <span className="ind w" aria-hidden="true" />
                <span>
                  Needs you{attentionCount > 0 ? ` · ${attentionCount}` : ""}
                </span>
                <button
                  type="button"
                  className="filter-clear"
                  aria-label="Show all threads"
                  title="Show all threads"
                  onClick={() => setFilterMode("all")}
                >
                  ×
                </button>
              </span>
            </div>
          )}

          <div className="slist" role="list" aria-label="Threads">
            {sections.length === 0 ? (
              <div className="shead">
                {filterMode === "needs_you" ? "All caught up" : "No threads yet"}
              </div>
            ) : (
              sections.map((section) => (
                <Fragment key={section.key}>
                  {section.heading && (
                    <div className="shead">
                      <span
                        className={section.mono ? "mono" : undefined}
                        style={section.mono ? { fontSize: 11.5 } : undefined}
                      >
                        {section.heading}
                      </span>
                    </div>
                  )}
                  {section.items.map((thread) =>
                    renderThreadRow(thread, {
                      ...(section.flat !== undefined
                        ? { flat: section.flat }
                        : {}),
                      ...(section.hideTag !== undefined
                        ? { hideTag: section.hideTag }
                        : {}),
                    }),
                  )}
                </Fragment>
              ))
            )}
          </div>
        </>
      ) : (
        <>
          <div className="side-ws-header">
            <span className="nm">{currentWorkspace.name}</span>
            {currentStatusLabel && (
              <span
                className={`conn-pill ${currentWorkspace.connectionStatus ?? ""}`}
                title={`Connection status: ${currentStatusLabel}`}
              >
                {currentStatusLabel}
              </span>
            )}
          </div>
          <div className="shead">{VIEW_TITLE[activeInlineView]}</div>
          <div className="slist" style={{ marginTop: 0 }}>
            {SUBNAV_ITEMS[activeInlineView].map((label, idx) => (
              <button
                key={label}
                type="button"
                className={`srow ${subNavIndex === idx ? "on" : ""}`}
                onClick={() => onSelectSubNav?.(idx)}
              >
                <span className="tt">{label}</span>
              </button>
            ))}
            {onSelectInlineView && (
              <>
                <div className="shead" style={{ marginTop: 12 }}>
                  Desktop Tools
                </div>
                <button
                  type="button"
                  className={`srow ${activeInlineView === "settings" ? "on" : ""}`}
                  onClick={() => {
                    onSelectSubNav?.(0);
                    onSelectInlineView("settings");
                  }}
                >
                  <span className="tt">Desktop Settings</span>
                </button>
                <button
                  type="button"
                  className={`srow ${activeInlineView === "approvals" ? "on" : ""}`}
                  onClick={() => {
                    onSelectSubNav?.(0);
                    onSelectInlineView("approvals");
                  }}
                >
                  <span className="tt">Cross-Workspace Approvals</span>
                </button>
                <button
                  type="button"
                  className={`srow ${activeInlineView === "automations" ? "on" : ""}`}
                  onClick={() => {
                    onSelectSubNav?.(0);
                    onSelectInlineView("automations");
                  }}
                >
                  <span className="tt">Paired Runner Automations</span>
                </button>
              </>
            )}
          </div>
        </>
      )}

      {activeTurnsCount > 0 && (
        <div className="side-foot" aria-live="polite">
          <span className="awake-pill">
            <span className="spin" aria-hidden="true" />
            <span>
              {activeTurnsCount} active turn{activeTurnsCount === 1 ? "" : "s"}
              {keepAwakeActive === true ? " · Stay awake" : ""}
            </span>
          </span>
        </div>
      )}
    </aside>
  );
}
