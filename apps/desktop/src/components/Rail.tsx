import { useEffect, useRef } from "react";
import type { InlineView, WorkspaceConnection } from "../types.ts";
import type { SidebarWorkspaceOption } from "./Sidebar.tsx";

export type IconName =
  | "home"
  | "app"
  | "approvals"
  | "auto"
  | "settings"
  | "plus"
  | "chev"
  | "cr"
  | "check"
  | "panel"
  | "up"
  | "stop"
  | "folder"
  | "branch"
  | "clip"
  | "archive"
  | "search"
  | "agy"
  | "codex"
  | "claude"
  | "gemini"
  | "fake";

const ICON_PATHS: Record<IconName, string> = {
  home: '<path d="M2.5 7.2 8 2.5l5.5 4.7V13a.8.8 0 0 1-.8.8H9.8V10H6.2v3.8H3.3a.8.8 0 0 1-.8-.8V7.2Z"/>',
  app: '<rect x="2.3" y="2.3" width="4.6" height="4.6" rx="1.1"/><rect x="9.1" y="2.3" width="4.6" height="4.6" rx="1.1"/><rect x="2.3" y="9.1" width="4.6" height="4.6" rx="1.1"/><rect x="9.1" y="9.1" width="4.6" height="4.6" rx="1.1"/>',
  approvals:
    '<circle cx="8" cy="8" r="5.8"/><path d="m5.6 8.2 1.6 1.6 3.2-3.5"/>',
  auto: '<path d="M8.8 1.8 3.6 9h3.7l-.6 5.2L12 7H8.2l.6-5.2Z"/>',
  settings:
    '<circle cx="8" cy="8" r="2.1"/><path d="M8 1.7v1.9M8 12.4v1.9M1.7 8h1.9M12.4 8h1.9M3.5 3.5l1.4 1.4M11.1 11.1l1.4 1.4M3.5 12.5l1.4-1.4M11.1 4.9l1.4-1.4"/>',
  plus: '<path d="M8 3.2v9.6M3.2 8h9.6"/>',
  chev: '<path d="m4.5 6.2 3.5 3.5 3.5-3.5"/>',
  cr: '<path d="m6.2 4.5 3.5 3.5-3.5 3.5"/>',
  check: '<path d="m3.5 8.3 3 3 6-6.6"/>',
  panel: '<rect x="2.2" y="3" width="11.6" height="10" rx="1.8"/><path d="M10 3v10"/>',
  up: '<path d="M8 12.6V3.6M4.3 7.2 8 3.5l3.7 3.7"/>',
  stop: '<rect x="4.5" y="4.5" width="7" height="7" rx="1.2" fill="currentColor" stroke="none"/>',
  folder:
    '<path d="M2.2 4.6a1 1 0 0 1 1-1h2.9l1.3 1.5h5.4a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V4.6Z"/>',
  branch:
    '<circle cx="4.5" cy="3.6" r="1.5"/><circle cx="4.5" cy="12.4" r="1.5"/><circle cx="11.5" cy="5.6" r="1.5"/><path d="M4.5 5.1v5.8M11.5 7.1c0 2.5-7 1.4-7 3.8"/>',
  clip: '<path d="m12.8 7.6-4.9 4.9a3 3 0 0 1-4.2-4.2l5.3-5.3a2 2 0 0 1 2.8 2.8l-5.2 5.2a1 1 0 0 1-1.4-1.4l4.6-4.6"/>',
  archive:
    '<rect x="2.4" y="3" width="11.2" height="2.6" rx=".7"/><path d="M3.4 5.6v6.8a1 1 0 0 0 1 1h7.2a1 1 0 0 0 1-1V5.6M6.4 8.6h3.2"/>',
  agy: '<path d="M8 2c.5 3.5 2.5 5.5 6 6-3.5.5-5.5 2.5-6 6-.5-3.5-2.5-5.5-6-6 3.5-.5 5.5-2.5 6-6Z"/>',
  codex:
    '<path d="M8 2.2 13 5.1v5.8L8 13.8 3 10.9V5.1L8 2.2Z"/><circle cx="8" cy="8" r="1.9"/>',
  claude:
    '<path d="M8 2.2v11.6M2.2 8h11.6M3.9 3.9l8.2 8.2M12.1 3.9l-8.2 8.2"/>',
  gemini:
    '<circle cx="8" cy="8" r="5.2"/><path d="M8 2.8v10.4M2.8 8h10.4"/>',
  fake: '<rect x="3.2" y="3.2" width="9.6" height="9.6" rx="2.2"/><circle cx="8" cy="8" r="1.6"/>',
  search:
    '<circle cx="7.2" cy="7.2" r="4.5"/><path d="m10.5 10.5 3.2 3.2"/>',
};

export function providerIconName(providerId: string | null | undefined): IconName {
  if (providerId === "agy") return "agy";
  if (providerId === "codex") return "codex";
  if (providerId === "claude") return "claude";
  if (providerId === "gemini") return "gemini";
  return "fake";
}

export function CockpitIcon({
  name,
  size = 16,
  strokeWidth = 1.25,
}: {
  readonly name: IconName;
  readonly size?: number;
  readonly strokeWidth?: number;
}) {
  // Static compile-time SVG paths only; never user-controlled.
  const inner = ICON_PATHS[name] ?? ICON_PATHS.fake;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: inner }}
    />
  );
}

export interface RailProps {
  readonly activeInlineView: InlineView;
  readonly pendingApprovalsCount: number;
  readonly workspaces?: readonly SidebarWorkspaceOption[];
  readonly activeWorkspaceId?: string | null;
  readonly workspaceMenuOpen?: boolean;
  readonly refreshingConnections?: boolean;
  readonly onToggleWorkspaceMenu?: () => void;
  readonly onCloseWorkspaceMenu?: () => void;
  readonly onSelectWorkspace?: (workspaceId: string) => void;
  readonly onRefreshConnections?: () => void;
  readonly onOpenPairModal?: () => void;
  readonly onSelectInlineView: (view: InlineView) => void;
}

function formatWorkspaceStatusLabel(
  status: WorkspaceConnection["status"] | undefined,
): string | null {
  if (!status || status === "connected") return null;
  if (status === "auth_required") return "Auth required";
  if (status === "revoked") return "Revoked";
  return "Offline";
}

export function Rail({
  activeInlineView,
  pendingApprovalsCount,
  workspaces = [],
  activeWorkspaceId = null,
  workspaceMenuOpen = false,
  refreshingConnections = false,
  onToggleWorkspaceMenu,
  onCloseWorkspaceMenu,
  onSelectWorkspace,
  onRefreshConnections,
  onOpenPairModal,
  onSelectInlineView,
}: RailProps) {
  const switcherRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!workspaceMenuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (
        switcherRef.current &&
        !switcherRef.current.contains(ev.target as Node)
      ) {
        onCloseWorkspaceMenu?.();
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        onCloseWorkspaceMenu?.();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [workspaceMenuOpen, onCloseWorkspaceMenu]);

  const currentWorkspace =
    workspaces.find((w) => w.id === activeWorkspaceId) ??
    workspaces[0] ?? {
      id: activeWorkspaceId ?? "local",
      name: "Local Mode",
      subLabel: "PG17",
    };
  const currentStatus = currentWorkspace.connectionStatus;
  const currentStatusLabel = formatWorkspaceStatusLabel(currentStatus);

  return (
    <nav className="rail" aria-label="Apps">
      <div className="rail-switcher" ref={switcherRef}>
        <button
          type="button"
          className="brand-btn"
          aria-haspopup="menu"
          aria-expanded={workspaceMenuOpen}
          aria-label={
            currentStatusLabel
              ? `Switch workspace: ${currentWorkspace.name} (${currentStatusLabel})`
              : `Switch workspace: ${currentWorkspace.name}`
          }
          title={
            currentStatusLabel
              ? `${currentWorkspace.name} · ${currentStatusLabel}`
              : currentWorkspace.name
          }
          onClick={() => onToggleWorkspaceMenu?.()}
        >
          <span className="brand-mark" aria-hidden="true">
            O
          </span>
          {currentStatusLabel && (
            <span
              className={`brand-status-dot ${currentStatus ?? ""}`}
              aria-hidden="true"
            />
          )}
        </button>

        {workspaceMenuOpen && (
          <div
            className="pop rail-ws"
            role="menu"
            aria-label="Switch workspace"
          >
            {workspaces.map((ws) => {
              const statusLabel = formatWorkspaceStatusLabel(
                ws.connectionStatus,
              );
              return (
                <button
                  key={ws.id}
                  type="button"
                  className="pi"
                  role="menuitem"
                  onClick={() => {
                    onCloseWorkspaceMenu?.();
                    onSelectWorkspace?.(ws.id);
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
                  </span>
                  {statusLabel && (
                    <span
                      className={`conn-pill ${ws.connectionStatus ?? ""}`}
                    >
                      {statusLabel}
                    </span>
                  )}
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
              onClick={() => onRefreshConnections?.()}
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
                onCloseWorkspaceMenu?.();
                onOpenPairModal?.();
              }}
            >
              <span className="pi-icon" aria-hidden="true" />
              <span className="nm">+ Sign in to workspace...</span>
            </button>
          </div>
        )}
      </div>

      <span className="rdiv" aria-hidden="true" />

      <button
        type="button"
        className={`rb ${activeInlineView === "threads" ? "on" : ""}`}
        data-tip="Threads"
        title="Threads"
        aria-label="Threads"
        aria-current={activeInlineView === "threads" ? "page" : undefined}
        onClick={() => onSelectInlineView("threads")}
      >
        <CockpitIcon name="home" size={18} />
      </button>

      <button
        type="button"
        className={`rb ${activeInlineView === "app" ? "on" : ""}`}
        data-tip="App"
        title="App"
        aria-label="App"
        aria-current={activeInlineView === "app" ? "page" : undefined}
        onClick={() => onSelectInlineView("app")}
      >
        <CockpitIcon name="app" size={18} />
      </button>

      <button
        type="button"
        className={`rb ${activeInlineView === "approvals" ? "on" : ""}`}
        data-tip="Approvals"
        title={
          pendingApprovalsCount > 0
            ? `Approvals (${pendingApprovalsCount} pending)`
            : "Approvals"
        }
        aria-label={
          pendingApprovalsCount > 0
            ? `Approvals (${pendingApprovalsCount} pending)`
            : "Approvals"
        }
        aria-current={activeInlineView === "approvals" ? "page" : undefined}
        onClick={() => onSelectInlineView("approvals")}
      >
        <CockpitIcon name="approvals" size={18} />
        {pendingApprovalsCount > 0 && <span className="dot" aria-hidden="true" />}
      </button>

      <button
        type="button"
        className={`rb ${activeInlineView === "automations" ? "on" : ""}`}
        data-tip="Automations"
        title="Automations"
        aria-label="Automations"
        aria-current={activeInlineView === "automations" ? "page" : undefined}
        onClick={() => onSelectInlineView("automations")}
      >
        <CockpitIcon name="auto" size={18} />
      </button>

      <span className="grow" />

      <button
        type="button"
        className={`rb ${activeInlineView === "settings" ? "on" : ""}`}
        data-tip="Settings"
        title="Settings"
        aria-label="Settings"
        aria-current={activeInlineView === "settings" ? "page" : undefined}
        onClick={() => onSelectInlineView("settings")}
      >
        <CockpitIcon name="settings" size={18} />
      </button>
    </nav>
  );
}
