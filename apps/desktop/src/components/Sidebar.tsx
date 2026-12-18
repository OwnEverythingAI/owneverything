import { useEffect, useMemo, useRef, useState } from "react";
import { isAttentionThread } from "../store/cockpitStore.ts";
import {
  hasCodePanelCapability,
  hasFolderGrant,
  type InlineView,
  type LocalModeStatus,
  type ThreadSummary,
  type WorkspaceConnection,
  type WorkspaceSummary,
} from "../types.ts";
import { CockpitIcon, providerIconName } from "./Rail.tsx";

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
  readonly creatingThread: boolean;
  readonly refreshingConnections?: boolean;
  readonly activeTurnsCount?: number;
  readonly keepAwakeActive?: boolean;
  readonly onSelectWorkspace: (workspaceId: string) => void;
  readonly onRefreshConnections: () => void;
  readonly onOpenPairModal: () => void;
  readonly onOpenSearch?: () => void;
  readonly onCreateThread: () => void;
  readonly onSelectThread: (threadId: string) => void;
  readonly onArchiveThread: (threadId: string) => void;
  readonly subNavIndex?: number;
  readonly onSelectSubNav?: (index: number) => void;
}

const SUBNAV_ITEMS: Record<Exclude<InlineView, "threads">, readonly string[]> = {
  approvals: ["Waiting", "History"],
  automations: ["Schedules", "Recent runs"],
  settings: ["Local & cloud", "Folders & providers"],
};

const VIEW_TITLE: Record<Exclude<InlineView, "threads">, string> = {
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

export function Sidebar({
  activeInlineView,
  workspaces,
  activeWorkspaceId,
  threads,
  activeThreadId,
  creatingThread,
  refreshingConnections = false,
  activeTurnsCount = 0,
  keepAwakeActive = false,
  onSelectWorkspace,
  onRefreshConnections,
  onOpenPairModal,
  onOpenSearch,
  onCreateThread,
  onSelectThread,
  onArchiveThread,
  subNavIndex = 0,
  onSelectSubNav,
}: SidebarProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [filterMode, setFilterMode] = useState<"all" | "needs_you">("all");
  const sideRef = useRef<HTMLElement | null>(null);

  const attentionCount = useMemo(
    () => threads.filter(isAttentionThread).length,
    [threads],
  );
  const visibleThreads = useMemo(
    () =>
      filterMode === "needs_you" ? threads.filter(isAttentionThread) : threads,
    [filterMode, threads],
  );

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (sideRef.current && !sideRef.current.contains(ev.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [menuOpen]);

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

  return (
    <aside className="side" ref={sideRef}>
      <button
        type="button"
        className="sw"
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        onClick={() => setMenuOpen((prev) => !prev)}
      >
        <span className="bz" aria-hidden="true">
          {currentWorkspace.name.charAt(0).toUpperCase()}
        </span>
        <span className="nm">{currentWorkspace.name}</span>
        {currentStatusLabel && (
          <span
            className={`conn-pill ${currentWorkspace.connectionStatus ?? ""}`}
            title={`Connection status: ${currentStatusLabel}`}
          >
            {currentStatusLabel}
          </span>
        )}
        <span className="cv">
          <CockpitIcon name="chev" size={13} />
        </span>
      </button>

      {menuOpen && (
        <div className="pop biz" role="menu" aria-label="Switch workspace">
          {workspaces.map((ws) => {
            const statusLabel = formatConnectionStatusLabel(ws.connectionStatus);
            return (
              <button
                key={ws.id}
                type="button"
                className="pi"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onSelectWorkspace(ws.id);
                }}
              >
                <span className="bz" aria-hidden="true">
                  {ws.name.charAt(0).toUpperCase()}
                </span>
                <span className="nm">
                  {ws.name}
                  {ws.subLabel ? (
                    <>
                      {" "}
                      <span className="sub">({ws.subLabel})</span>
                    </>
                  ) : null}
                  {statusLabel ? (
                    <>
                      {" "}
                      <span className="sub">· {statusLabel}</span>
                    </>
                  ) : null}
                </span>
                {ws.id === currentWorkspace.id && (
                  <span className="ck">
                    <CockpitIcon name="check" size={13} />
                  </span>
                )}
              </button>
            );
          })}
          <div className="pdiv" />
          <button
            type="button"
            className="pi"
            role="menuitem"
            disabled={refreshingConnections}
            onClick={() => {
              onRefreshConnections();
            }}
          >
            <span className="pi-icon" aria-hidden="true">
              <CockpitIcon name="cr" size={12} />
            </span>
            <span className="nm">
              {refreshingConnections ? "Refreshing..." : "Refresh connections"}
            </span>
          </button>
          <button
            type="button"
            className="pi"
            role="menuitem"
            onClick={() => {
              setMenuOpen(false);
              onOpenPairModal();
            }}
          >
            <span className="pi-icon" aria-hidden="true">
              <CockpitIcon name="plus" size={13} />
            </span>
            <span className="nm">Pair workspace...</span>
          </button>
        </div>
      )}

      {activeInlineView === "threads" ? (
        <>
          <div className="side-actions">
            <button
              type="button"
              className="srow"
              style={{ marginTop: 2, flex: 1 }}
              disabled={creatingThread}
              onClick={onCreateThread}
            >
              <span className="gl">
                <CockpitIcon name="plus" size={15} />
              </span>
              <span className="tt">
                {creatingThread ? "Creating thread..." : "New thread"}
              </span>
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

          <div className="attn-tabs" role="tablist" aria-label="Filter threads">
            <button
              type="button"
              role="tab"
              aria-selected={filterMode === "all"}
              className={`attn-tab ${filterMode === "all" ? "on" : ""}`}
              onClick={() => setFilterMode("all")}
            >
              All
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={filterMode === "needs_you"}
              className={`attn-tab ${filterMode === "needs_you" ? "on" : ""}`}
              onClick={() => setFilterMode("needs_you")}
            >
              {attentionCount > 0 ? `Needs you (${attentionCount})` : "Needs you"}
            </button>
          </div>

          <div className="slist" role="list" aria-label="Threads">
            {visibleThreads.length === 0 ? (
              <div className="shead">
                {filterMode === "needs_you" ? "All caught up" : "No threads yet"}
              </div>
            ) : (
              visibleThreads.map((thread) => {
                const isRunning =
                  thread.status === "running" || thread.status === "accepted";
                const isWaiting =
                  thread.status === "waiting_interaction" ||
                  thread.pendingInteractionCount > 0;
                const isUncertain =
                  thread.status === "unknown_outcome" ||
                  thread.status === "failed";
                const isUnread =
                  !isRunning &&
                  !isWaiting &&
                  !isUncertain &&
                  thread.unreadCount > 0;

                return (
                  <div
                    key={thread.id}
                    className={`srow-wrap ${activeThreadId === thread.id ? "on" : ""}`}
                    role="listitem"
                  >
                    <button
                      type="button"
                      className={`srow ${activeThreadId === thread.id ? "on" : ""} ${isUnread ? "unread" : ""}`}
                      title={thread.title}
                      onClick={() => onSelectThread(thread.id)}
                    >
                      <span className="gl">
                        <CockpitIcon
                          name={providerIconName(thread.providerId)}
                          size={15}
                        />
                      </span>
                      <span className="tt">{thread.title}</span>
                      {hasCodePanelCapability(thread) ? (
                        <span
                          className="gl"
                          title="Code execution & Git"
                          aria-label="Code execution"
                        >
                          <CockpitIcon name="branch" size={12} />
                        </span>
                      ) : hasFolderGrant(thread) ? (
                        <span
                          className="gl"
                          title="Granted folder"
                          aria-label="Granted folder"
                        >
                          <CockpitIcon name="folder" size={12} />
                        </span>
                      ) : null}
                      {isRunning ? (
                        <span className="spin" aria-label="Running" />
                      ) : isUncertain ? (
                        <span
                          className="ind err"
                          aria-label={
                            thread.status === "unknown_outcome"
                              ? "Uncertain outcome"
                              : "Failed"
                          }
                          title={
                            thread.status === "unknown_outcome"
                              ? "Uncertain outcome — inspect before retrying"
                              : "Turn failed"
                          }
                        />
                      ) : isWaiting ? (
                        <span className="ind w" aria-label="Waiting on you" />
                      ) : isUnread ? (
                        <span className="ind" aria-label="Unread" />
                      ) : null}
                    </button>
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
                );
              })
            )}
          </div>
        </>
      ) : (
        <>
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
