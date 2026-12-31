import { Link, useRouterState } from "@tanstack/react-router";
import { ArrowLeft } from "@phosphor-icons/react/ArrowLeft";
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
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  ExternalAppCatalogState,
  isIntegrationPackV2,
  resolveExternalAppBaseUrl,
  type ExternalAppView,
  type UiPluginNavSummary,
} from "@owneverything/contracts";
import { iconForCustomModule } from "../custom-module-icons.ts";
import { Avatar } from "@owneverything/ui";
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
import { HostingBillingLink, SetPasswordMenuItem } from "./hosting-console.tsx";

type Theme = "system" | "light" | "dark";
const NavigationContext =
  createContext<ModulePageProps["navigation"]>(undefined);
export const useModuleNavigation = () => useContext(NavigationContext);
export const themeScript = `try{var t=localStorage.getItem('owneverything.theme');if(t==='light'||t==='dark')document.documentElement.dataset.theme=t}catch{}`;
type Badge = { value: number; more: boolean };
/** Below this width the context sidebar is a drawer over the page. */
const isPhone = () => window.matchMedia("(max-width: 700px)").matches;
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

export function WorkspaceShell({
  children,
  modules: enabledModules,
  uiPlugins = [],
  signedIn = false,
  userName,
  hostingConsole,
}: {
  children: ReactNode;
  modules: readonly WebModule[];
  uiPlugins?: readonly UiPluginNavSummary[];
  signedIn?: boolean;
  /** Shown in the account menu; its avatar is the menu's trigger. */
  userName?: string;
  /** Set only on an installation told about its hosting console (ADR 0088). */
  hostingConsole?: {
    url: string;
    /** Billing is the workspace owner's to manage. */
    showBilling: boolean;
    canSetPassword: boolean;
  };
}) {
  const path = useRouterState({ select: (s) => s.location.pathname });
  const active = enabledModules.find(
    (m) =>
      path === `/${m.manifest.name}` || path.startsWith(`/${m.manifest.name}/`),
  );
  const activeUiPlugin = uiPlugins.find((p) => path === `/ui/${p.slug}`);
  const isModuleRoot = Boolean(active && path === `/${active.manifest.name}`);
  const ActiveIcon = active?.icon ?? SquaresFour;
  // The last breadcrumb names the view, or the kind of record on a full page.
  const recordType = active && !isModuleRoot ? path.split("/")[2] : undefined;
  const currentLabel = !active
    ? activeUiPlugin
      ? activeUiPlugin.name
      : path.startsWith("/ui/")
        ? path.slice("/ui/".length)
        : path === "/"
          ? "Home"
          : undefined
    : isModuleRoot
      ? // A workspace module names its current view in its own header.
        signedIn && active.layout === "workspace"
        ? undefined
        : (active.viewLabel ?? "Overview")
      : active.records?.find((record) => record.type === recordType)?.title;
  const [collapsed, setCollapsed] = useState(false);
  // Known only in the browser, so the server never renders an open drawer.
  const [phone, setPhone] = useState(false);
  const drawerOpen = phone && Boolean(active) && !collapsed;
  // The address of the page on screen; it changes once a new page has rendered.
  const shownPath = useRouterState({
    select: (s) => s.resolvedLocation?.pathname,
  });
  const previousPath = useRef(shownPath);
  const [theme, setTheme] = useState<Theme>("system");
  const [navigationTarget, setNavigationTarget] =
    useState<HTMLDivElement | null>(null);
  // Set when the phone drawer closes after a choice in its navigation.
  const focusMainOnClose = useRef(false);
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
            {/* The link's accessible name carries the full count. */}
            {badge.value > 9 ? "9+" : `${badge.value}${badge.more ? "+" : ""}`}
          </span>
        )}
      </Link>
    );
  };
  useEffect(() => {
    try {
      const saved = localStorage.getItem("owneverything.theme");
      if (saved === "light" || saved === "dark") setTheme(saved);
      // The preference is for wide screens. A phone drawer always starts
      // closed, or it would cover every page it was once opened on.
      setCollapsed(
        isPhone() ||
          localStorage.getItem("owneverything.sidebar") === "collapsed",
      );
    } catch {
      /* Storage is optional. */
    }
  }, []);
  useEffect(() => {
    const query = window.matchMedia("(max-width: 700px)");
    const sync = () => setPhone(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  useEffect(() => {
    const previous = previousPath.current;
    previousPath.current = shownPath;
    if (!previous || !shownPath || previous === shownPath) return;
    // A link that replaces the page takes the focused control with it. Focus
    // moves to the new page instead of staying on the document.
    if (document.activeElement === document.body)
      document.getElementById("main")?.focus({ preventScroll: true });
  }, [shownPath]);
  useEffect(() => {
    // The chosen entry is hidden with the drawer, so keyboard focus would fall
    // back to the document. It moves to the page unless the module placed it.
    if (!collapsed || !focusMainOnClose.current) return;
    focusMainOnClose.current = false;
    const focused = document.activeElement;
    if (
      !focused ||
      focused === document.body ||
      document.getElementById("context-sidebar")?.contains(focused)
    )
      document.getElementById("main")?.focus({ preventScroll: true });
  }, [collapsed]);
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
      for (const menu of menus()) {
        // The focused control is about to be hidden; its menu button takes focus.
        if (menu.contains(document.activeElement))
          menu.querySelector("summary")?.focus();
        menu.open = false;
      }
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, []);
  const hasSidebar = Boolean(active);
  useEffect(() => {
    if (!hasSidebar || collapsed) return;
    // Escape closes the phone drawer from anywhere on the page, the skip link
    // included, and a module's own navigation from inside it.
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      if (
        isPhone()
          ? !document.querySelector("dialog[open]")
          : customNavigation &&
            document
              .getElementById("context-sidebar")
              ?.contains(event.target as Node)
      ) {
        setCollapsed(true);
        requestAnimationFrame(() =>
          document.querySelector<HTMLButtonElement>(".expand-sidebar")?.focus(),
        );
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [hasSidebar, collapsed, customNavigation]);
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
    const next = !collapsed;
    setCollapsed(next);
    // The pressed button is hidden by the change, so focus moves to its
    // counterpart instead of falling back to the document.
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLButtonElement>(
          next ? ".expand-sidebar" : ".sidebar-title .icon-button",
        )
        ?.focus(),
    );
    if (isPhone()) return;
    try {
      localStorage.setItem(
        "owneverything.sidebar",
        collapsed ? "expanded" : "collapsed",
      );
    } catch {
      /* Keep session preference. */
    }
  }
  /** After a choice in the phone drawer: it closes and focus moves to the page. */
  function closeDrawer() {
    if (collapsed || !isPhone()) return;
    focusMainOnClose.current = true;
    setCollapsed(true);
  }
  return (
    <div
      className={`app-shell ${collapsed ? "sidebar-collapsed" : ""} ${drawerOpen ? "drawer-open" : ""} ${customNavigation ? "workspace-layout" : ""}`}
    >
      <div className="app-rail">
        <Link to="/" className="brand-mark" aria-label="OwnEverything home">
          O
        </Link>
        <nav aria-label="Main navigation">
          <Link
            to="/"
            aria-label="Home"
            data-tooltip="Home"
            activeOptions={{ exact: true, includeSearch: false }}
            activeProps={{ className: "active", "aria-current": "page" }}
          >
            <House size={19} />
          </Link>
          {appModules.map(renderRailLink)}
          {uiPlugins.length > 0 && (
            <>
              <span className="rail-divider" aria-hidden="true" />
              {uiPlugins.map((plugin) => {
                const PluginIcon = iconForCustomModule(plugin.icon);
                return (
                  <Link
                    key={`ui:${plugin.id}`}
                    to="/ui/$slug"
                    params={{ slug: plugin.slug }}
                    aria-label={plugin.name}
                    data-tooltip={plugin.name}
                    activeProps={{ className: "active", "aria-current": "page" }}
                  >
                    <PluginIcon size={19} />
                  </Link>
                );
              })}
            </>
          )}
          {(appModules.length > 0 || uiPlugins.length > 0) &&
            hostModules.length > 0 && (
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
      </div>
      {active && (
        <aside
          className="sidebar"
          id="context-sidebar"
          aria-label={`${active.title} sidebar`}
        >
          <div className="sidebar-title">
            <div className="sidebar-heading">
              {customNavigation ? (
                <h2>{active.title}</h2>
              ) : (
                <strong>{active.title}</strong>
              )}
            </div>
            <button
              className="icon-button"
              onClick={toggleSidebar}
              aria-label="Collapse sidebar"
              title="Collapse sidebar"
            >
              <SidebarSimple size={16} />
            </button>
          </div>
          {customNavigation ? (
            <div className="module-navigation" ref={setNavigationTarget} />
          ) : isModuleRoot ? (
            <nav aria-label={`${active.title} navigation`}>
              <p className="side-nav-label">Views</p>
              <Link
                to="/$module"
                params={{ module: active.manifest.name }}
                activeOptions={{ exact: true, includeSearch: false }}
                activeProps={{ className: "selected", "aria-current": "page" }}
                onClick={closeDrawer}
              >
                <ActiveIcon size={16} />
                {active.viewLabel ?? active.title}
              </Link>
            </nav>
          ) : (
            // A record on its own page: the app's views are one step back.
            <nav aria-label={`${active.title} navigation`}>
              <Link
                to="/$module"
                params={{ module: active.manifest.name }}
                onClick={closeDrawer}
              >
                <ArrowLeft size={16} />
                Back to {active.title}
              </Link>
            </nav>
          )}
          {integrationNavLinks.length > 0 && (
            <div className="sidebar-integrations">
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
                      onClick={closeDrawer}
                    >
                      <Plug size={16} aria-hidden="true" />
                      <span className="side-nav-text">{item.label}</span>
                    </Link>
                  ),
                )}
              </nav>
            </div>
          )}
          {!signedIn && (
            <p className="sidebar-footer">
              Changes in this demo are not saved.
            </p>
          )}
        </aside>
      )}
      {drawerOpen && (
        <button
          className="sidebar-scrim"
          aria-label="Close navigation"
          onClick={() => setCollapsed(true)}
        />
      )}
      {/* The open drawer covers the page; what it covers is out of reach. */}
      <div className="workspace" inert={drawerOpen}>
        <header className="topbar">
          {active && (
            <button
              className="icon-button expand-sidebar"
              aria-label="Toggle sidebar"
              title="Toggle sidebar"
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
                <Avatar name={userName} size={26} />
              </summary>
              <div className="account-menu-panel">
                {userName && <strong>{userName}</strong>}
                {hostingConsole?.showBilling && (
                  <HostingBillingLink consoleUrl={hostingConsole.url} />
                )}
                {hostingConsole?.canSetPassword && <SetPasswordMenuItem />}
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
                    close: closeDrawer,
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
