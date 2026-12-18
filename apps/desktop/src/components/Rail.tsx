import type { InlineView } from "../types.ts";

export type WorkspaceModuleId =
  | "crm"
  | "projects"
  | "support"
  | "inbox"
  | "documents"
  | "memory";

export type IconName =
  | "home"
  | "approvals"
  | "crm"
  | "projects"
  | "support"
  | "inbox"
  | "docs"
  | "auto"
  | "memory"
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
  approvals:
    '<circle cx="8" cy="8" r="5.8"/><path d="m5.6 8.2 1.6 1.6 3.2-3.5"/>',
  crm: '<circle cx="6" cy="5.6" r="2.2"/><path d="M2 13c.3-2.3 1.9-3.6 4-3.6s3.7 1.3 4 3.6M10.6 3.6a2.2 2.2 0 0 1 0 4.1M12 9.7c1.2.5 1.9 1.6 2.1 3.3"/>',
  projects:
    '<rect x="2.3" y="2.5" width="11.4" height="11" rx="1.6"/><path d="M6.1 2.5v8M9.9 2.5v5.5"/>',
  support:
    '<circle cx="8" cy="8" r="5.8"/><circle cx="8" cy="8" r="2.3"/><path d="m3.9 3.9 2.5 2.5M9.6 9.6l2.5 2.5M12.1 3.9 9.6 6.4M6.4 9.6l-2.5 2.5"/>',
  inbox:
    '<path d="M2.2 9.3 3.7 3.9a1 1 0 0 1 1-.7h6.6a1 1 0 0 1 1 .7l1.5 5.4V12a1 1 0 0 1-1 1H3.2a1 1 0 0 1-1-1V9.3Z"/><path d="M2.2 9.3h3.1l.8 1.5h3.8l.8-1.5h3.1"/>',
  docs: '<path d="M4.3 2.2h4.9l2.8 2.9v7.9a.8.8 0 0 1-.8.8H4.3a.8.8 0 0 1-.8-.8V3a.8.8 0 0 1 .8-.8Z"/><path d="M9 2.3v3h3M5.8 8.3h4.4M5.8 10.8h4.4"/>',
  auto: '<path d="M8.8 1.8 3.6 9h3.7l-.6 5.2L12 7H8.2l.6-5.2Z"/>',
  memory:
    '<path d="m8 2.2 5.8 3L8 8.2l-5.8-3L8 2.2Z"/><path d="m2.2 8 5.8 3 5.8-3M2.2 10.8l5.8 3 5.8-3"/>',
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
  readonly onSelectInlineView: (view: InlineView) => void;
  readonly onOpenWorkspaceModule: (module: WorkspaceModuleId) => void;
}

const WORKSPACE_APPS: ReadonlyArray<{
  readonly id: WorkspaceModuleId;
  readonly label: string;
  readonly icon: IconName;
}> = [
  { id: "crm", label: "CRM", icon: "crm" },
  { id: "projects", label: "Projects", icon: "projects" },
  { id: "support", label: "Support", icon: "support" },
  { id: "inbox", label: "Inbox", icon: "inbox" },
  { id: "documents", label: "Documents", icon: "docs" },
];

export function Rail({
  activeInlineView,
  pendingApprovalsCount,
  onSelectInlineView,
  onOpenWorkspaceModule,
}: RailProps) {
  return (
    <nav className="rail" aria-label="Apps">
      <button
        type="button"
        className={`rb ${activeInlineView === "threads" ? "on" : ""}`}
        data-tip="Threads"
        aria-label="Threads"
        aria-current={activeInlineView === "threads" ? "page" : undefined}
        onClick={() => onSelectInlineView("threads")}
      >
        <CockpitIcon name="home" size={18} />
      </button>

      <button
        type="button"
        className={`rb ${activeInlineView === "approvals" ? "on" : ""}`}
        data-tip="Approvals"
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

      {WORKSPACE_APPS.map((app) => (
        <button
          key={app.id}
          type="button"
          className="rb"
          data-tip={app.label}
          aria-label={app.label}
          onClick={() => onOpenWorkspaceModule(app.id)}
        >
          <CockpitIcon name={app.icon} size={18} />
        </button>
      ))}

      <span className="rdiv" aria-hidden="true" />

      <button
        type="button"
        className={`rb ${activeInlineView === "automations" ? "on" : ""}`}
        data-tip="Automations"
        aria-label="Automations"
        aria-current={activeInlineView === "automations" ? "page" : undefined}
        onClick={() => onSelectInlineView("automations")}
      >
        <CockpitIcon name="auto" size={18} />
      </button>

      <button
        type="button"
        className="rb"
        data-tip="Business Memory"
        aria-label="Business Memory"
        onClick={() => onOpenWorkspaceModule("memory")}
      >
        <CockpitIcon name="memory" size={18} />
      </button>

      <span className="grow" />

      <button
        type="button"
        className={`rb ${activeInlineView === "settings" ? "on" : ""}`}
        data-tip="Settings"
        aria-label="Settings"
        aria-current={activeInlineView === "settings" ? "page" : undefined}
        onClick={() => onSelectInlineView("settings")}
      >
        <CockpitIcon name="settings" size={18} />
      </button>
    </nav>
  );
}
