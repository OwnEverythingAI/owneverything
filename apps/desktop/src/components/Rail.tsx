import { useEffect, useRef } from "react";
import type {
  CustomModuleNavEntry,
  InlineView,
  WorkspaceConnection,
} from "../types.ts";
import type { SidebarWorkspaceOption } from "./Sidebar.tsx";

export type IconName =
  | "threads"
  | "home"
  | "app"
  | "projects"
  | "documents"
  | "memory"
  | "agents"
  | "crm"
  | "billing"
  | "broadcasts"
  | "support"
  | "messaging"
  | "calendar"
  | "inbox"
  | "github"
  | "ops"
  | "reports"
  | "automations"
  | "capture"
  | "outbound"
  | "studio"
  | "plugins"
  | "approvals"
  | "catalog"
  | "notifications"
  | "audit"
  | "team"
  | "auto"
  | "settings"
  | "plus"
  | "chev"
  | "cl"
  | "cr"
  | "key"
  | "check"
  | "panel"
  | "up"
  | "stop"
  | "folder"
  | "branch"
  | "clip"
  | "archive"
  | "search"
  | "more"
  | "subthread"
  | "agy"
  | "codex"
  | "claude"
  | "gemini"
  | "fake";

const ICON_PATHS: Record<IconName, string> = {
  threads:
    '<path d="M2.6 4.2A1.8 1.8 0 0 1 4.4 2.4h7.2a1.8 1.8 0 0 1 1.8 1.8v5.4a1.8 1.8 0 0 1-1.8 1.8H6.8L3.4 13.8V11.4h-.8a1.8 1.8 0 0 1-1.8-1.8V4.2Z" transform="translate(.8 0)"/><path d="M5.5 6h5M5.5 8.6h3.2"/>',
  home: '<path d="M2.5 7.2 8 2.5l5.5 4.7V13a.8.8 0 0 1-.8.8H9.8V10H6.2v3.8H3.3a.8.8 0 0 1-.8-.8V7.2Z"/>',
  app: '<rect x="2.3" y="2.3" width="4.6" height="4.6" rx="1.1"/><rect x="9.1" y="2.3" width="4.6" height="4.6" rx="1.1"/><rect x="2.3" y="9.1" width="4.6" height="4.6" rx="1.1"/><rect x="9.1" y="9.1" width="4.6" height="4.6" rx="1.1"/>',
  projects:
    '<path d="M2.2 4.6a1 1 0 0 1 1-1h2.9l1.3 1.5h5.4a1 1 0 0 1 1 1V12a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V4.6Z"/>',
  documents:
    '<path d="M4.2 2.2h5.2l2.6 2.6v9a1 1 0 0 1-1 1H4.2a1 1 0 0 1-1-1V3.2a1 1 0 0 1 1-1Z"/><path d="M9.4 2.2V5h2.6M5.5 7.8h5M5.5 10.4h3.6"/>',
  memory:
    '<path d="M6.2 2.8a2.3 2.3 0 0 0-2.2 2.3c0 .3.1.6.2.9A2.3 2.3 0 0 0 3 8a2.3 2.3 0 0 0 1.4 2.1c-.1.3-.2.6-.2.9a2.2 2.2 0 0 0 3.8 1.5V2.8c-.5-.3-1.2-.3-1.8 0Z"/><path d="M9.8 2.8a2.3 2.3 0 0 1 2.2 2.3c0 .3-.1.6-.2.9A2.3 2.3 0 0 1 13 8a2.3 2.3 0 0 1-1.4 2.1c.1.3.2.6.2.9a2.2 2.2 0 0 1-3.8 1.5V2.8c.5-.3 1.2-.3 1.8 0Z"/>',
  agents:
    '<rect x="3" y="4.5" width="10" height="8.2" rx="2"/><path d="M8 2v2.5M6 8.3h.01M10 8.3h.01M6.2 10.7h3.6"/>',
  crm: '<circle cx="6" cy="5.5" r="2.2"/><path d="M2.2 13c.4-2.2 1.9-3.4 3.8-3.4s3.4 1.2 3.8 3.4"/><circle cx="11.2" cy="6.2" r="1.6"/><path d="M10.4 9.7c1.6.2 2.8 1.2 3.2 3.3"/>',
  billing:
    '<rect x="2.2" y="3.5" width="11.6" height="9" rx="1.6"/><path d="M2.2 6.8h11.6M5 9.8h2.5"/>',
  broadcasts:
    '<path d="M3 7.2h2.4l5.8-3.2v8L5.4 8.8H3a1 1 0 0 1-1-1v-.6a1 1 0 0 1 1-1Z"/><path d="M5.4 8.8 6.4 13"/>',
  support:
    '<circle cx="8" cy="8" r="5.6"/><circle cx="8" cy="8" r="2.3"/><path d="m4.1 4.1 2.2 2.2M9.7 9.7l2.2 2.2M11.9 4.1 9.7 6.3M6.3 9.7l-2.2 2.2"/>',
  messaging:
    '<path d="M3 4.2A1.8 1.8 0 0 1 4.8 2.4h6.4A1.8 1.8 0 0 1 13 4.2v4.8a1.8 1.8 0 0 1-1.8 1.8H6.6L3.6 13v-2.2H3V4.2Z"/>',
  calendar:
    '<rect x="2.4" y="3.4" width="11.2" height="10.2" rx="1.5"/><path d="M5.2 2v2.4M10.8 2v2.4M2.4 6.6h11.2"/>',
  inbox:
    '<rect x="2.2" y="3.4" width="11.6" height="9.2" rx="1.5"/><path d="m2.6 4.4 5.4 4.2 5.4-4.2"/>',
  github:
    '<circle cx="4.5" cy="3.6" r="1.5"/><circle cx="4.5" cy="12.4" r="1.5"/><circle cx="11.5" cy="5.6" r="1.5"/><path d="M4.5 5.1v5.8M11.5 7.1c0 2.5-7 1.4-7 3.8"/>',
  ops: '<path d="M2.2 8.2h2.4l1.6-4 2.4 7.6 1.8-4.4 1.2.8h2.2"/>',
  reports:
    '<path d="M3 13V8.5M6.4 13V5.8M9.8 13V7.4M13 13V3.2"/>',
  automations: '<path d="M8.8 1.8 3.6 9h3.7l-.6 5.2L12 7H8.2l.6-5.2Z"/>',
  capture: '<path d="M2.6 3.2h10.8l-4 4.8v4.2l-2.8 1.4V8L2.6 3.2Z"/>',
  outbound: '<path d="m2.4 7.8 11-4.8-3.6 10.6-2.5-3.8-4.9-2Z"/><path d="M7.3 9.8 13.4 3"/>',
  studio:
    '<path d="M8 2.2 9.4 6l3.8 1.4-3.8 1.4L8 12.6 6.6 8.8 2.8 7.4 6.6 6 8 2.2Z"/>',
  plugins:
    '<path d="M6 2.5v3M10 2.5v3M4.2 5.5h7.6v2.2a3.8 3.8 0 0 1-7.6 0V5.5Z"/><path d="M8 11.5v2.3"/>',
  approvals:
    '<circle cx="8" cy="8" r="5.8"/><path d="m5.6 8.2 1.6 1.6 3.2-3.5"/>',
  catalog:
    '<rect x="2.3" y="2.3" width="4.6" height="4.6" rx="1.1"/><rect x="9.1" y="2.3" width="4.6" height="4.6" rx="1.1"/><rect x="2.3" y="9.1" width="4.6" height="4.6" rx="1.1"/><rect x="9.1" y="9.1" width="4.6" height="4.6" rx="1.1"/>',
  notifications:
    '<path d="M8 2.2a3.6 3.6 0 0 1 3.6 3.6v2.6l1.2 1.8H3.2l1.2-1.8V5.8A3.6 3.6 0 0 1 8 2.2Z"/><path d="M6.6 12.2a1.4 1.4 0 0 0 2.8 0"/>',
  audit:
    '<rect x="3.2" y="2.4" width="9.6" height="11.2" rx="1.4"/><path d="M5.6 5.6h4.8M5.6 8.2h4.8M5.6 10.8h3.2"/>',
  team: '<circle cx="8" cy="5.4" r="2.2"/><path d="M3.5 13c.6-2.4 2.3-3.6 4.5-3.6s3.9 1.2 4.5 3.6"/>',
  auto: '<path d="M8.8 1.8 3.6 9h3.7l-.6 5.2L12 7H8.2l.6-5.2Z"/>',
  settings:
    '<circle cx="8" cy="8" r="2.1"/><path d="M8 1.7v1.9M8 12.4v1.9M1.7 8h1.9M12.4 8h1.9M3.5 3.5l1.4 1.4M11.1 11.1l1.4 1.4M3.5 12.5l1.4-1.4M11.1 4.9l1.4-1.4"/>',
  plus: '<path d="M8 3.2v9.6M3.2 8h9.6"/>',
  more: '<circle cx="3.5" cy="8" r="1.15" fill="currentColor" stroke="none"/><circle cx="8" cy="8" r="1.15" fill="currentColor" stroke="none"/><circle cx="12.5" cy="8" r="1.15" fill="currentColor" stroke="none"/>',
  subthread: '<path d="M4.5 3.2v5.4a1.5 1.5 0 0 0 1.5 1.5h6M9.8 7.8 12.2 10.1 9.8 12.4"/>',
  chev: '<path d="m4.5 6.2 3.5 3.5 3.5-3.5"/>',
  cl: '<path d="m9.8 4.5-3.5 3.5 3.5 3.5"/>',
  cr: '<path d="m6.2 4.5 3.5 3.5-3.5 3.5"/>',
  key: '<circle cx="5.6" cy="8" r="2.8"/><path d="M8.4 8h5.4M11.6 8v2.2M13.6 8v1.6"/>',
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

export interface RailModuleItem {
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
}

/** Matches `apps/web/src/modules/enabled.ts` order for the unified single rail. */
export const DESKTOP_APP_MODULE_ITEMS: readonly RailModuleItem[] = [
  { id: "projects", label: "Projects", icon: "projects" },
  { id: "documents", label: "Documents", icon: "documents" },
  { id: "memory", label: "Memory", icon: "memory" },
  { id: "agents", label: "Agents", icon: "agents" },
  { id: "crm", label: "CRM", icon: "crm" },
  { id: "billing", label: "Billing", icon: "billing" },
  { id: "broadcasts", label: "Broadcasts", icon: "broadcasts" },
  { id: "support", label: "Support", icon: "support" },
  { id: "messaging", label: "Messaging", icon: "messaging" },
  { id: "calendar", label: "Calendar", icon: "calendar" },
  { id: "inbox", label: "Inbox", icon: "inbox" },
  { id: "github", label: "GitHub", icon: "github" },
  { id: "ops", label: "Operations", icon: "ops" },
  { id: "reports", label: "Reports", icon: "reports" },
  { id: "automations", label: "Automations", icon: "automations" },
  { id: "capture", label: "Capture", icon: "capture" },
  { id: "outbound", label: "Outbound", icon: "outbound" },
  { id: "studio", label: "Studio", icon: "studio" },
  { id: "remote-plugins", label: "Plugins", icon: "plugins" },
];

export const DESKTOP_HOST_MODULE_ITEMS: readonly RailModuleItem[] = [
  { id: "approvals", label: "Approvals", icon: "approvals" },
  { id: "catalog", label: "App Catalog", icon: "catalog" },
  { id: "notifications", label: "Notifications", icon: "notifications" },
  { id: "audit", label: "Audit Log", icon: "audit" },
  { id: "team", label: "Team & Access", icon: "team" },
];

export const DEFAULT_STARTER_APPS: readonly string[] = [
  "projects",
  "documents",
  "memory",
  "agents",
];

export function providerIconName(providerId: string | null | undefined): IconName {
  if (providerId === "agy") return "agy";
  if (providerId === "codex") return "codex";
  if (providerId === "claude") return "claude";
  if (providerId === "gemini") return "gemini";
  if (providerId === "byok") return "key";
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
  readonly activeAppModule?: string;
  readonly enabledApps?: readonly string[] | null;
  readonly customModules?: readonly CustomModuleNavEntry[];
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
  readonly onSelectAppModule?: (module: string) => void;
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
  activeAppModule = "home",
  enabledApps = null,
  customModules = [],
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
  onSelectAppModule,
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
        <CockpitIcon name="threads" size={18} />
      </button>

      <span className="rdiv" aria-hidden="true" />

      <div className="rail-nav" aria-label="Workspace navigation">
        <button
          type="button"
          className={`rb ${activeInlineView === "app" && activeAppModule === "home" ? "on" : ""}`}
          data-tip="Home"
          title="Home"
          aria-label="Home"
          aria-current={
            activeInlineView === "app" && activeAppModule === "home"
              ? "page"
              : undefined
          }
          onClick={() =>
            onSelectAppModule
              ? onSelectAppModule("home")
              : onSelectInlineView("app")
          }
        >
          <CockpitIcon name="home" size={18} />
        </button>

        {DESKTOP_APP_MODULE_ITEMS.filter((item) => {
          const activeSet = enabledApps ?? DEFAULT_STARTER_APPS;
          return activeSet.includes(item.id);
        }).map((item) => {
          const isCurrent =
            activeInlineView === "app" && activeAppModule === item.id;
          return (
            <button
              key={item.id}
              type="button"
              className={`rb ${isCurrent ? "on" : ""}`}
              data-tip={item.label}
              title={item.label}
              aria-label={item.label}
              aria-current={isCurrent ? "page" : undefined}
              onClick={() =>
                onSelectAppModule
                  ? onSelectAppModule(item.id)
                  : onSelectInlineView("app")
              }
            >
              <CockpitIcon name={item.icon} size={18} />
            </button>
          );
        })}

        {customModules
          .filter(
            (cm) =>
              !DESKTOP_APP_MODULE_ITEMS.some((item) => item.id === cm.slug) &&
              !DESKTOP_HOST_MODULE_ITEMS.some((item) => item.id === cm.slug),
          )
          .map((cm) => {
            const isCurrent =
              activeInlineView === "app" && activeAppModule === cm.slug;
            return (
              <button
                key={`custom:${cm.slug}`}
                type="button"
                className={`rb ${isCurrent ? "on" : ""}`}
                data-tip={cm.title}
                title={cm.title}
                aria-label={cm.title}
                aria-current={isCurrent ? "page" : undefined}
                onClick={() =>
                  onSelectAppModule
                    ? onSelectAppModule(cm.slug)
                    : onSelectInlineView("app")
                }
              >
                <CockpitIcon name="app" size={18} />
              </button>
            );
          })}

        <span className="rdiv" aria-hidden="true" />

        {DESKTOP_HOST_MODULE_ITEMS.map((item) => {
          const isCurrent =
            activeInlineView === "app" && activeAppModule === item.id;
          const isApprovals = item.id === "approvals";
          const label =
            isApprovals && pendingApprovalsCount > 0
              ? `Approvals (${pendingApprovalsCount} pending)`
              : item.label;
          return (
            <button
              key={item.id}
              type="button"
              className={`rb ${isCurrent ? "on" : ""}`}
              data-tip={item.label}
              title={label}
              aria-label={label}
              aria-current={isCurrent ? "page" : undefined}
              onClick={() =>
                onSelectAppModule
                  ? onSelectAppModule(item.id)
                  : onSelectInlineView("app")
              }
            >
              <CockpitIcon name={item.icon} size={18} />
              {isApprovals && pendingApprovalsCount > 0 && (
                <span className="dot" aria-hidden="true" />
              )}
            </button>
          );
        })}
      </div>

      <span className="rdiv" aria-hidden="true" />

      <button
        type="button"
        className={`rb ${activeInlineView === "settings" || activeInlineView === "approvals" || activeInlineView === "automations" ? "on" : ""}`}
        data-tip="Settings"
        title="Settings"
        aria-label="Settings"
        aria-current={
          activeInlineView === "settings" ||
          activeInlineView === "approvals" ||
          activeInlineView === "automations"
            ? "page"
            : undefined
        }
        onClick={() => onSelectInlineView("settings")}
      >
        <CockpitIcon name="settings" size={18} />
      </button>
    </nav>
  );
}
