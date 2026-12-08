import { Link, useRouterState } from "@tanstack/react-router";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { House } from "@phosphor-icons/react/House";
import { Plug } from "@phosphor-icons/react/Plug";
import { SquaresFour } from "@phosphor-icons/react/SquaresFour";
import { SidebarSimple } from "@phosphor-icons/react/SidebarSimple";
import { Sun } from "@phosphor-icons/react/Sun";
import { Moon } from "@phosphor-icons/react/Moon";
import { Desktop } from "@phosphor-icons/react/Desktop";
import {
  createContext,
  useContext,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ExternalAppCatalogState,
  isIntegrationPackV2,
  resolveExternalAppBaseUrl,
  type ExternalAppView,
} from "@owneverything/contracts";
import {
  BADGE_REFRESH_EVENT,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { authRequest } from "../auth.ts";
import { HOST_MODULE_NAMES } from "../context.ts";
import { LIVE_INVALIDATION_EVENT, type InvalidationHint } from "../live-sync.ts";
import { sanitizeExternalDeepLinkUrl } from "../records/external-links-section.tsx";
import { useActionClient } from "../use-action-client.ts";
import { WorkspaceSearch } from "../search/workspace-search.tsx";

type Theme = "system" | "light" | "dark";
const NavigationContext =
  createContext<ModulePageProps["navigation"]>(undefined);
export const useModuleNavigation = () => useContext(NavigationContext);
export const themeScript = `try{var t=localStorage.getItem('owneverything.theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch{}`;
type Badge = { value: number; more: boolean };
/**
 * Rail counts (ADR 0054). Polled every 30 seconds while the page is visible,
 * and refreshed on focus, navigation and `BADGE_REFRESH_EVENT`. A zero or
 * failed count shows nothing.
 */
function useRailBadges(
  modules: readonly WebModule[],
  path: string,
): Record<string, Badge> {
  const actions = useActionClient();
  const [badges, setBadges] = useState<Record<string, Badge>>({});
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const refresh = () => setTick((value) => value + 1);
    const visible = () => {
      if (document.visibilityState === "visible") refresh();
    };
    const timer = window.setInterval(visible, 30_000);
    window.addEventListener("focus", refresh);
    window.addEventListener(BADGE_REFRESH_EVENT, refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      window.removeEventListener(BADGE_REFRESH_EVENT, refresh);
    };
  }, []);
  useEffect(() => {
    const activeNames = new Set(modules.map((m) => m.manifest.name));
    setBadges((old) => {
      const entries = Object.entries(old).filter(([name]) =>
        activeNames.has(name),
      );
      return entries.length === Object.keys(old).length
        ? old
        : Object.fromEntries(entries);
    });
    if (!actions) return;
    let current = true;
    for (const module of modules) {
      const badge = module.badge;
      if (!badge || !actions.permissions.includes(badge.permission)) continue;
      const name = module.manifest.name;
      badge
        .count(actions)
        .then((value) => {
          if (!current) return;
          setBadges((old) => {
            const next = { ...old };
            if (value.value > 0) next[name] = value;
            else delete next[name];
            return next;
          });
        })
        .catch(() => {
          if (current)
            setBadges((old) => {
              const next = { ...old };
              delete next[name];
              return next;
            });
        });
    }
    return () => {
      current = false;
    };
  }, [actions, modules, path, tick]);
  return badges;
}

export type IntegrationNavLink =
  | {
      readonly kind: "external";
      readonly id: string;
      readonly slug: string;
      readonly label: string;
      readonly href: string;
    }
  | {
      readonly kind: "internal";
      readonly id: string;
      readonly slug: string;
      readonly label: string;
      readonly path: string;
    };

const INTERNAL_NAV_PATH = /^\/(?!\/)[^\s?#\\\u0000-\u001f\u007f]*$/;

/** Validates a relative in-app navigation path declared by an integration pack. */
export function sanitizeInternalNavPath(
  path: string | null | undefined,
): string | null {
  if (typeof path !== "string") return null;
  const trimmed = path.trim();
  if (!trimmed || !INTERNAL_NAV_PATH.test(trimmed)) return null;
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === "..")) return null;
  try {
    const resolved = new URL(trimmed, "https://example.invalid");
    if (resolved.origin !== "https://example.invalid") return null;
    return trimmed;
  } catch {
    return null;
  }
}

/**
 * Resolves sanitized sidebar nav links from enabled `app.json` v2 integration
 * packs that declare `ui.navLink` (ADR 0070).
 */
export function resolveIntegrationNavLinks(
  apps: readonly ExternalAppView[],
): IntegrationNavLink[] {
  const result: IntegrationNavLink[] = [];
  for (const app of apps) {
    if (!app.enabled || app.state !== "enabled") continue;
    if (!isIntegrationPackV2(app.manifest)) continue;
    const navLink = app.manifest.ui?.navLink;
    if (!navLink) continue;
    const label = navLink.label.trim();
    if (!label) continue;

    if (navLink.urlTemplate) {
      let candidate = navLink.urlTemplate.trim();
      if (candidate.includes("{{baseUrl}}")) {
        const baseUrl = resolveExternalAppBaseUrl(app.manifest, app.baseUrl);
        if (!baseUrl) continue;
        candidate = candidate.replaceAll(
          "{{baseUrl}}",
          baseUrl.replace(/\/+$/, ""),
        );
      }
      if (/\{\{[^}]+\}\}/.test(candidate)) continue;
      const safeHref = sanitizeExternalDeepLinkUrl(candidate);
      if (!safeHref) continue;
      result.push({
        kind: "external",
        id: app.id,
        slug: app.slug,
        label,
        href: safeHref,
      });
      continue;
    }

    if (navLink.path) {
      const safePath = sanitizeInternalNavPath(navLink.path);
      if (!safePath) continue;
      result.push({
        kind: "internal",
        id: app.id,
        slug: app.slug,
        label,
        path: safePath,
      });
    }
  }
  return result;
}

/**
 * Loads optional `ui.navLink` entries from enabled v2 external apps without
 * blocking shell render. Non-owners or demo sessions degrade silently.
 */
function useIntegrationNavLinks(signedIn: boolean): IntegrationNavLink[] {
  const actions = useActionClient();
  const [links, setLinks] = useState<IntegrationNavLink[]>([]);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onInvalidation = (event: Event) => {
      const detail = (event as CustomEvent<InvalidationHint | undefined>).detail;
      if (!detail || detail.module === "workspace") {
        setTick((value) => value + 1);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () => {
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    };
  }, []);

  useEffect(() => {
    if (!signedIn || !actions || !actions.permissions.includes("app:manage")) {
      setLinks([]);
      return;
    }
    let current = true;
    actions
      .execute("workspace.externalApp.list", {})
      .then((raw) => {
        if (!current) return;
        const parsed = ExternalAppCatalogState.safeParse(raw);
        if (!parsed.success || !parsed.data.supported) {
          setLinks([]);
          return;
        }
        setLinks(resolveIntegrationNavLinks(parsed.data.apps));
      })
      .catch(() => {
        if (current) setLinks([]);
      });
    return () => {
      current = false;
    };
  }, [signedIn, actions, tick]);

  return links;
}

/** Up to two initials for the account menu trigger. */
function initialsOf(name: string | undefined): string {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  const letters = [parts[0]?.[0], parts.length > 1 ? parts.at(-1)?.[0] : ""];
  return letters.join("").toUpperCase() || "•";
}

export function WorkspaceShell({
  children,
  modules: enabledModules,
  signedIn = false,
  userName,
}: {
  children: ReactNode;
  modules: readonly WebModule[];
  signedIn?: boolean;
  /** Shown in the account menu; initials label its trigger. */
  userName?: string;
}) {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const active = enabledModules.find(
    (m) =>
      path === `/${m.manifest.name}` || path.startsWith(`/${m.manifest.name}/`),
  );
  const isModuleRoot = Boolean(active && path === `/${active.manifest.name}`);
  const ActiveIcon = active?.icon ?? SquaresFour;
  // The last breadcrumb names the view, or the kind of record on a full page.
  const recordType = active && !isModuleRoot ? path.split("/")[2] : undefined;
  const currentLabel = !active
    ? "Overview"
    : isModuleRoot
      ? // A workspace module names its current view in its own header.
        signedIn && active.layout === "workspace"
        ? undefined
        : (active.viewLabel ?? "Overview")
      : active.records?.find((record) => record.type === recordType)?.title;
  const [collapsed, setCollapsed] = useState(false);
  const [theme, setTheme] = useState<Theme>("system");
  const [navigationTarget, setNavigationTarget] =
    useState<HTMLDivElement | null>(null);
  const customNavigation =
    signedIn && active?.layout === "workspace" && isModuleRoot;
  const badges = useRailBadges(enabledModules, path);
  const integrationNavLinks = useIntegrationNavLinks(signedIn);
  const appModules = enabledModules.filter(
    (m) => !HOST_MODULE_NAMES.has(m.manifest.name),
  );
  const hostModules = enabledModules.filter((m) =>
    HOST_MODULE_NAMES.has(m.manifest.name),
  );
  const renderRailLink = (m: WebModule) => {
    const Icon = m.icon ?? SquaresFour;
    const badge = badges[m.manifest.name];
    const label =
      badge && m.badge
        ? `${m.title}, ${badge.value}${badge.more ? "+" : ""} ${m.badge.label}`
        : m.title;
    return (
      <Link
        key={m.manifest.name}
        to="/$module"
        params={{ module: m.manifest.name }}
        aria-label={label}
        data-tooltip={m.title}
        activeProps={{ className: "active", "aria-current": "page" }}
      >
        <Icon size={19} />
        {badge && (
          <span className="rail-badge" aria-hidden="true">
            {badge.more ? `${badge.value}+` : badge.value}
          </span>
        )}
      </Link>
    );
  };
  useEffect(() => {
    try {
      const saved = localStorage.getItem("owneverything.theme");
      if (saved === "light" || saved === "dark") setTheme(saved);
      const sidebar = localStorage.getItem("owneverything.sidebar");
      setCollapsed(
        sidebar
          ? sidebar === "collapsed"
          : window.matchMedia("(max-width: 700px)").matches,
      );
    } catch {
      /* Storage is optional. */
    }
  }, []);
  useEffect(() => {
    // Shell menus close when the pointer lands outside them or Escape is pressed.
    const menus = () =>
      document.querySelectorAll<HTMLDetailsElement>(
        "details.account-menu[open], details.appearance[open]",
      );
    const onPointer = (event: PointerEvent) => {
      for (const menu of menus())
        if (!menu.contains(event.target as Node)) menu.open = false;
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      for (const menu of menus()) menu.open = false;
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, []);
  function changeTheme(value: Theme) {
    setTheme(value);
    document.documentElement.dataset.theme = value;
    try {
      localStorage.setItem("owneverything.theme", value);
    } catch {
      /* Keep session preference. */
    }
  }
  function toggleSidebar() {
    setCollapsed(!collapsed);
    try {
      localStorage.setItem(
        "owneverything.sidebar",
        collapsed ? "expanded" : "collapsed",
      );
    } catch {
      /* Keep session preference. */
    }
  }
  return (
    <div
      className={`app-shell ${collapsed ? "sidebar-collapsed" : ""} ${customNavigation ? "workspace-layout" : ""}`}
      onKeyDown={(event) => {
        if (
          customNavigation &&
          document
            .getElementById("context-sidebar")
            ?.contains(event.target as Node) &&
          event.key === "Escape" &&
          !event.defaultPrevented
        ) {
          setCollapsed(true);
          requestAnimationFrame(() =>
            document
              .querySelector<HTMLButtonElement>(".expand-sidebar")
              ?.focus(),
          );
        }
      }}
    >
      <aside className="app-rail">
        <Link to="/" className="brand-mark" aria-label="OwnEverything home">
          O
        </Link>
        <nav aria-label="Main navigation">
          <Link
            to="/"
            aria-label="Overview"
            data-tooltip="Overview"
            activeOptions={{ exact: true }}
            activeProps={{ className: "active", "aria-current": "page" }}
          >
            <House size={19} />
          </Link>
          {appModules.map(renderRailLink)}
          {appModules.length > 0 && hostModules.length > 0 && (
            <span className="rail-divider" aria-hidden="true" />
          )}
          {hostModules.map(renderRailLink)}
        </nav>
        <details className="appearance">
          <summary aria-label="Appearance" title="Appearance">
            <Sun size={19} />
          </summary>
          <div className="appearance-menu">
            <strong>Appearance</strong>
            {(["system", "light", "dark"] as const).map((value) => {
              const Icon =
                value === "system" ? Desktop : value === "light" ? Sun : Moon;
              return (
                <label key={value}>
                  <Icon size={17} />
                  <span>
                    {value[0]?.toUpperCase()}
                    {value.slice(1)}
                  </span>
                  <input
                    type="radio"
                    aria-label={value[0]?.toUpperCase() + value.slice(1)}
                    name="theme"
                    checked={theme === value}
                    onChange={() => changeTheme(value)}
                  />
                </label>
              );
            })}
            <small>System follows your device</small>
          </div>
        </details>
        {!signedIn && (
          <span className="demo-avatar" title="Demo workspace">
            D
          </span>
        )}
      </aside>
      {active && (
        <aside className="sidebar" id="context-sidebar">
          <div className="sidebar-title">
            <div className="sidebar-heading">
              {customNavigation ? (
                <h1>{active.title}</h1>
              ) : (
                <strong>{active.title}</strong>
              )}
              {!customNavigation && (
                <span className="workspace-caption">{active.description}</span>
              )}
            </div>
            <button
              className="icon-button"
              onClick={toggleSidebar}
              aria-label="Collapse sidebar"
            >
              <SidebarSimple size={16} />
            </button>
          </div>
          {customNavigation ? (
            <div className="module-navigation" ref={setNavigationTarget} />
          ) : (
            <nav aria-label={`${active.title} navigation`}>
              <p className="nav-label">Views</p>
              <Link
                to="/$module"
                params={{ module: active.manifest.name }}
                activeOptions={{ exact: true }}
                activeProps={{ className: "selected", "aria-current": "page" }}
              >
                <ActiveIcon size={16} />
                {active.viewLabel ?? active.title}
              </Link>
            </nav>
          )}
          {integrationNavLinks.length > 0 && (
            <div
              style={{
                flex: "none",
                maxHeight: "160px",
                overflowY: "auto",
                padding: "6px 8px 8px",
                borderTop: "1px solid var(--border)",
              }}
            >
              <nav className="side-nav-group" aria-label="Integrations">
                <p className="side-nav-label">Integrations</p>
                {integrationNavLinks.map((item) =>
                  item.kind === "external" ? (
                    <a
                      key={item.id}
                      href={item.href}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="side-nav-item"
                    >
                      <Plug size={16} aria-hidden="true" />
                      <span className="side-nav-text">{item.label}</span>
                      <ArrowSquareOut size={13} aria-hidden="true" />
                    </a>
                  ) : (
                    <Link
                      key={item.id}
                      to={item.path}
                      className="side-nav-item"
                      activeProps={{
                        className: "side-nav-item selected",
                        "aria-current": "page",
                      }}
                    >
                      <Plug size={16} aria-hidden="true" />
                      <span className="side-nav-text">{item.label}</span>
                    </Link>
                  ),
                )}
              </nav>
            </div>
          )}
          <div className="sidebar-footer">
            {signedIn ? "Your workspace" : "Demo workspace"}{" "}
            <span className="footer-caption">
              {signedIn ? "Connected" : "Local preview"}
            </span>
          </div>
        </aside>
      )}
      {customNavigation && !collapsed && (
        <button
          className="sidebar-scrim"
          aria-label="Close navigation"
          onClick={() => setCollapsed(true)}
        />
      )}
      <div className="workspace">
        <header className="topbar">
          {active && (
            <button
              className="icon-button expand-sidebar"
              aria-label="Toggle sidebar"
              aria-controls="context-sidebar"
              aria-expanded={!collapsed}
              onClick={toggleSidebar}
            >
              <SidebarSimple size={16} />
            </button>
          )}
          <nav className="topbar-breadcrumb" aria-label="Breadcrumb">
            {active && !isModuleRoot ? (
              <Link to="/$module" params={{ module: active.manifest.name }}>
                {active.title}
              </Link>
            ) : (
              <span>{active?.title ?? "Workspace"}</span>
            )}
            {currentLabel && (
              <>
                <span className="breadcrumb-separator" aria-hidden="true">
                  /
                </span>
                <span aria-current="page">{currentLabel}</span>
              </>
            )}
          </nav>
          {signedIn && <WorkspaceSearch modules={enabledModules} />}
          {signedIn ? (
            <details className="account-menu">
              <summary aria-label="Account" title="Account">
                {initialsOf(userName)}
              </summary>
              <div className="account-menu-panel">
                {userName && <strong>{userName}</strong>}
                <button
                  className="quiet"
                  onClick={async () => {
                    await authRequest("sign-out", {});
                    window.location.assign("/login");
                  }}
                >
                  Sign out
                </button>
              </div>
            </details>
          ) : (
            <span className="preview-label">Demo workspace</span>
          )}
        </header>
        <main id="main" tabIndex={-1}>
          <NavigationContext.Provider
            value={
              customNavigation
                ? {
                    render: (content) =>
                      navigationTarget
                        ? createPortal(content, navigationTarget)
                        : null,
                    close: () => {
                      if (window.matchMedia("(max-width: 700px)").matches)
                        setCollapsed(true);
                    },
                  }
                : undefined
            }
          >
            {children}
          </NavigationContext.Provider>
        </main>
      </div>
    </div>
  );
}
