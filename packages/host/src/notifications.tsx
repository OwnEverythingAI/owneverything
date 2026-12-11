import "./notifications.css";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Bell } from "@phosphor-icons/react/Bell";
import { BellSlash } from "@phosphor-icons/react/BellSlash";
import { Check } from "@phosphor-icons/react/Check";
import { FunnelSimple } from "@phosphor-icons/react/FunnelSimple";
import { Tray } from "@phosphor-icons/react/Tray";
import { z } from "zod";
import {
  NotificationPage,
  NotificationPreferences,
  NotificationUnreadCount,
  PLUGIN_API_VERSION,
  type Notification,
  type PluginManifest,
} from "@owneverything/contracts";
import {
  BADGE_REFRESH_EVENT,
  errorText,
  formatDateTime,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import {
  HOST_MODULE_NAMES,
  filterEnabledModules,
  useHostContext,
} from "./context.ts";
import { Owen } from "@owneverything/ui";

/**
 * The unified in-app notification list (ADR 0054). Core owns the store and the
 * `workspace.notification.*` actions; this browser contribution only lists
 * and acknowledges the signed-in member's own notifications. Opening one
 * goes through the target module's record panel and its own access checks.
 */
export const notificationsManifest: PluginManifest = {
  name: "notifications",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Your in-app notifications",
  entities: [],
  permissions: ["notification:read"],
  publishes: [],
  subscribes: [],
  actions: [],
};

const PAGE = 50;
const KIND_LABELS: Record<string, string> = {
  mention: "Mention",
  direct: "Direct message",
  "critical-alert": "Critical alert",
};
const kindLabel = (kind: string) =>
  KIND_LABELS[kind] ??
  kind.replace(/[.-]+/g, " ").replace(/^./, (c) => c.toUpperCase());

function useSourceLabels() {
  const { host, workspace } = useHostContext();
  return useMemo(
    () =>
      new Map(
        filterEnabledModules(host.modules, workspace.enabledApps)
          .filter((m) => !HOST_MODULE_NAMES.has(m.manifest.name))
          .map((m) => [m.manifest.name, m.title]),
      ),
    [host.modules, workspace.enabledApps],
  );
}

async function countUnread(actions: ActionClient) {
  const value = NotificationUnreadCount.parse(
    await actions.execute("workspace.notification.count", { limit: 99 }),
  );
  return { value: value.unread, more: value.more };
}

const VIEWS = [
  ["unread", "Unread", "Unread notifications", Bell],
  ["all", "All", "All notifications", Tray],
  ["settings", "Quiet settings", "Quiet settings", BellSlash],
] as const;

/** The Home tab: the same list without a page frame. */
function HomeInbox(props: ModulePageProps) {
  return props.actions?.permissions.includes("notification:read") ? (
    <LiveInbox {...props} actions={props.actions} home />
  ) : (
    <p className="module-empty">
      {props.actions
        ? "Notifications are not available for this role."
        : "Sign in to a configured workspace to see your notifications."}
    </p>
  );
}

function NotificationsPage(props: ModulePageProps) {
  const { actions } = props;
  if (!actions)
    return (
      <section className="module-page" aria-labelledby="notifications-title">
        <div className="page-heading">
          <div>
            <h1 id="notifications-title">Notifications</h1>
            <p>
              Mentions, messages, proposals and alerts from every app, in one
              place.
            </p>
          </div>
        </div>
        <div className="empty-state">
          <Bell size={20} aria-hidden />
          <h2>This preview has no notifications</h2>
          <p>Sign in to a configured workspace to see your notifications.</p>
        </div>
      </section>
    );
  if (!actions.permissions.includes("notification:read"))
    return (
      <section className="module-page" aria-labelledby="notifications-title">
        {props.navigation?.render(
          <nav className="side-nav-group" aria-label="Notifications views">
            <a className="side-nav-item" href="/notifications" aria-current="page">
              <Bell size={16} aria-hidden />
              <span>Notifications</span>
            </a>
          </nav>,
        )}
        <div className="view-body">
          <div className="empty-state page-message">
            <Bell size={20} aria-hidden />
            <h1 id="notifications-title">
              Notifications are not available for this role
            </h1>
            <p>Your role in this workspace does not receive notifications.</p>
          </div>
        </div>
      </section>
    );
  return <LiveInbox {...props} actions={actions} />;
}

function LiveInbox({
  actions,
  records,
  viewState,
  navigation,
  Dialog = "dialog",
  home = false,
}: ModulePageProps & { actions: ActionClient; home?: boolean }) {
  const labels = useSourceLabels();
  // Home has no sidebar and shares its address with other tabs, so it keeps the view locally.
  const [localView, setLocalView] = useState<unknown>("unread");
  const requested = viewState && !home ? viewState.value["view"] : localView;
  const [view, , title] =
    VIEWS.find(([value]) => value === requested && !(home && value === "settings")) ??
    VIEWS[0];
  const status = view === "all" ? "all" : "unread";
  const [source, setSource] = useState("");
  const [kind, setKind] = useState("");
  const [rows, setRows] = useState<Notification[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [active, setActive] = useState(0);
  const [refresh, setRefresh] = useState(0);
  const [kinds, setKinds] = useState<string[]>([]);
  const [unreadCount, setUnreadCount] = useState<{
    value: number;
    more: boolean;
  } | null>(null);
  const epoch = useRef(0);
  const keys = useRef(new Map<string, string>());
  const list = useRef<HTMLTableElement>(null);
  const quietDialog = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    const focus = () => setRefresh((value) => value + 1);
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, []);
  useEffect(() => {
    if (home) return;
    let live = true;
    const count = () =>
      void countUnread(actions)
        .then((value) => {
          if (live) setUnreadCount(value);
        })
        .catch(() => undefined);
    count();
    window.addEventListener(BADGE_REFRESH_EVENT, count);
    return () => {
      live = false;
      window.removeEventListener(BADGE_REFRESH_EVENT, count);
    };
  }, [actions, home, refresh, records?.revision]);
  const filters = useMemo(
    () => ({
      status,
      ...(source ? { source } : {}),
      ...(kind ? { kind } : {}),
    }),
    [status, source, kind],
  );
  useEffect(() => {
    const token = ++epoch.current;
    setLoading(true);
    setError("");
    void actions
      .execute("workspace.notification.list", { ...filters, limit: PAGE })
      .then((value) => {
        if (token !== epoch.current) return;
        const page = NotificationPage.parse(value);
        setRows(page.rows);
        setCursor(page.nextCursor);
        setSelected(new Set());
        setActive((index) => Math.min(index, Math.max(page.rows.length - 1, 0)));
        setKinds((old) => [...new Set([...old, ...page.rows.map((r) => r.kind)])].sort());
      })
      .catch((cause) => {
        if (token === epoch.current) {
          setRows([]);
          setError(errorText(cause));
        }
      })
      .finally(() => {
        if (token === epoch.current) setLoading(false);
      });
  }, [actions, filters, refresh, records?.revision]);

  async function loadMore() {
    if (!cursor || loading || pending) return;
    const token = epoch.current;
    setLoading(true);
    setError("");
    try {
      const page = NotificationPage.parse(
        await actions.execute("workspace.notification.list", {
          ...filters,
          after: cursor,
          limit: PAGE,
        }),
      );
      if (token !== epoch.current) return;
      setRows((old) => [
        ...old,
        ...page.rows.filter((r) => !old.some((o) => o.id === r.id)),
      ]);
      setCursor(page.nextCursor);
    } catch (cause) {
      if (token === epoch.current) setError(errorText(cause));
    } finally {
      if (token === epoch.current) setLoading(false);
    }
  }

  function changed(done: readonly string[]) {
    window.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
    const gone = new Set(done);
    setSelected((old) => new Set([...old].filter((id) => !gone.has(id))));
    setRows((old) =>
      status === "unread"
        ? old.filter((r) => !gone.has(r.id))
        : old.map((r) =>
            gone.has(r.id) && !r.acknowledgedAt
              ? { ...r, acknowledgedAt: new Date().toISOString() }
              : r,
          ),
    );
  }

  async function acknowledge(ids: readonly string[]) {
    if (pending || !ids.length) return;
    setPending(true);
    setError("");
    setNotice("");
    const done: string[] = [];
    try {
      for (const id of ids) {
        const key = keys.current.get(id) ?? crypto.randomUUID();
        keys.current.set(id, key);
        await actions.execute("workspace.notification.acknowledge", { id }, key);
        keys.current.delete(id);
        done.push(id);
      }
      setNotice(
        done.length === 1
          ? "Marked done. The record itself is unchanged."
          : `${done.length} marked done. The records themselves are unchanged.`,
      );
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      changed(done);
      setPending(false);
    }
  }

  const allKey = useRef<string | null>(null);
  /** Everything unread up to the newest row shown, in one app or all of them. */
  async function acknowledgeAll() {
    const newest = rows[0];
    if (pending || !newest) return;
    setPending(true);
    setError("");
    setNotice("");
    allKey.current ??= crypto.randomUUID();
    try {
      const result = z
        .object({ acknowledged: z.number() })
        .parse(
          await actions.execute(
            "workspace.notification.acknowledgeAll",
            { through: newest.id, ...(source ? { source } : {}) },
            allKey.current,
          ),
        );
      allKey.current = null;
      setNotice(
        `${result.acknowledged} marked done. Anything that arrived since stays unread.`,
      );
      window.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
      setRefresh((value) => value + 1);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  function open(row: Notification) {
    records?.open(row.record);
  }
  function focusRow(index: number) {
    setActive(index);
    list.current
      ?.querySelectorAll<HTMLButtonElement>(".record-link")
      [index]?.focus();
  }
  function onKeyDown(event: KeyboardEvent<HTMLTableElement>) {
    const target = event.target as HTMLElement;
    if (
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      ["INPUT", "SELECT", "TEXTAREA"].includes(target.tagName)
    )
      return;
    if (event.key === "j" || event.key === "k") {
      event.preventDefault();
      const next =
        event.key === "j"
          ? Math.min(active + 1, rows.length - 1)
          : Math.max(active - 1, 0);
      focusRow(next);
    } else if (event.key === "e") {
      const row = rows[active];
      if (row && !row.acknowledgedAt) {
        event.preventDefault();
        void acknowledge([row.id]);
      }
    }
  }
  function show(next: (typeof VIEWS)[number][0]) {
    setNotice("");
    if (viewState && !home) viewState.replace(next === "unread" ? {} : { view: next });
    else setLocalView(next);
    navigation?.close();
  }
  const saved = () => {
    window.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
    setRefresh((value) => value + 1);
  };

  const sources = [
    ...new Set([...labels.keys(), ...rows.map((r) => r.source), ...(source ? [source] : [])]),
  ];
  const unread = rows.filter((r) => !r.acknowledgedAt);
  const filtered = Boolean(source || kind);

  const filterControls = (
    <>
      <select
        aria-label="App"
        className={`quiet${source ? " is-active" : ""}`}
        value={source}
        onChange={(e) => setSource(e.target.value)}
      >
        <option value="">All apps</option>
        {sources.map((s) => (
          <option key={s} value={s}>
            {labels.get(s) ?? s}
          </option>
        ))}
      </select>
      <select
        aria-label="Kind"
        className={`quiet${kind ? " is-active" : ""}`}
        value={kind}
        onChange={(e) => setKind(e.target.value)}
      >
        <option value="">All kinds</option>
        {[...new Set([...kinds, ...(kind ? [kind] : [])])].map((k) => (
          <option key={k} value={k}>
            {kindLabel(k)}
          </option>
        ))}
      </select>
    </>
  );
  const headerActions = (
    <>
      {/* Busy, not disabled, so the button keeps focus while the list reloads. */}
      <button
        className="quiet"
        aria-disabled={loading || pending}
        aria-busy={loading}
        onClick={() => {
          if (loading || pending) return;
          setNotice("");
          setRefresh((value) => value + 1);
        }}
      >
        Refresh
      </button>
      {/* The bulk action cannot filter by kind, so a kind filter marks only the rows shown. */}
      <button
        className="quiet"
        disabled={pending || loading || !unread.length}
        onClick={() =>
          void (kind ? acknowledge(unread.map((r) => r.id)) : acknowledgeAll())
        }
      >
        {kind ? "Mark these done" : "Mark all done"}
      </button>
    </>
  );
  const messages = (
    <>
      {selected.size > 0 && (
        <div
          className="work-queue-selection"
          role="group"
          aria-label="Selected notifications"
        >
          <button
            className="primary"
            disabled={pending || loading}
            onClick={() => void acknowledge([...selected])}
          >
            Mark selected done ({selected.size})
          </button>
          <button
            className="quiet"
            disabled={pending}
            onClick={() => setSelected(new Set())}
          >
            Clear selection
          </button>
        </div>
      )}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice success">
          {notice}
        </p>
      )}
    </>
  );
  const table = rows.length > 0 && (
    <table
      ref={list}
      className="list-table notifications-table"
      aria-label="Notifications"
      aria-busy={loading}
      onKeyDown={onKeyDown}
    >
      <thead>
        <tr>
          <th className="select-col">
            <input
              type="checkbox"
              aria-label="Select all unread"
              checked={unread.length > 0 && unread.every((r) => selected.has(r.id))}
              disabled={!unread.length}
              onChange={(e) =>
                setSelected(
                  e.target.checked ? new Set(unread.map((r) => r.id)) : new Set(),
                )
              }
            />
          </th>
          <th>Notification</th>
          <th className="notifications-source">App</th>
          <th className="notifications-kind">Kind</th>
          <th className="notifications-received">Received</th>
          <th className="actions-col">
            <span className="sr-only">Mark done</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr
            key={row.id}
            className={selected.has(row.id) ? "selected" : undefined}
          >
            <td className="select-col">
              <label>
                <input
                  type="checkbox"
                  aria-label={`Select ${row.title}`}
                  checked={selected.has(row.id)}
                  disabled={Boolean(row.acknowledgedAt)}
                  onChange={(e) =>
                    setSelected((old) => {
                      const next = new Set(old);
                      if (e.target.checked) next.add(row.id);
                      else next.delete(row.id);
                      return next;
                    })
                  }
                />
              </label>
            </td>
            <td className="notifications-subject">
              <div>
                <button
                  className={`record-link${row.acknowledgedAt ? " notifications-done" : ""}`}
                  disabled={!records}
                  tabIndex={index === active ? 0 : -1}
                  onFocus={() => setActive(index)}
                  onClick={() => open(row)}
                >
                  <span>{row.title}</span>
                </button>
                {row.summary && <span title={row.summary}>{row.summary}</span>}
              </div>
              <time className="notifications-received-line" dateTime={row.createdAt}>
                {formatDateTime(row.createdAt)}
              </time>
            </td>
            <td className="muted notifications-source">
              {labels.get(row.source) ?? row.source}
            </td>
            <td className="muted notifications-kind">{kindLabel(row.kind)}</td>
            <td className="notifications-received">
              <time dateTime={row.createdAt}>
                {formatDateTime(row.createdAt)}
              </time>
            </td>
            <td className="actions-col">
              {row.acknowledgedAt ? (
                <span className="badge">Done</span>
              ) : (
                <button
                  className="icon-button"
                  aria-label={`Mark ${row.title} done`}
                  title="Mark done"
                  disabled={pending}
                  onClick={() => void acknowledge([row.id])}
                >
                  <Check size={16} aria-hidden />
                </button>
              )}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
  const emptyTitle = filtered
    ? "No notifications match these filters"
    : status === "unread"
      ? "You're all caught up"
      : "No notifications yet";
  const emptyText = filtered
    ? "Choose another app or kind to see more."
    : "Mentions, messages, proposals and alerts from every app appear here.";
  const isEmpty = !rows.length && !loading && !error;
  const loadingStatus = loading && !rows.length && (
    <p role="status" className="module-status">
      <Owen state="spin" className="oe-owen-inline" />
      Loading notifications…
    </p>
  );
  const footer = (
    <>
      <span className="numeric">
        {rows.length}
        {cursor ? "+" : ""} {rows.length === 1 ? "notification" : "notifications"}
      </span>
      <span className="notifications-paging">
        <span className="notifications-keys keys-hint">
          <span>
            <kbd>j</kbd> <kbd>k</kbd> move
          </span>
          <span>
            <kbd>Enter</kbd> open
          </span>
          <span>
            <kbd>e</kbd> mark done
          </span>
        </span>
        {cursor && (
          <button
            className="quiet"
            aria-disabled={loading || pending}
            onClick={() => void loadMore()}
          >
            Load more
          </button>
        )}
      </span>
    </>
  );

  if (home)
    return (
      <section className="notifications-home" aria-label="Notifications">
        <div className="view-toolbar">
          <div className="view-toolbar-group">
            <div className="segmented" role="group" aria-label="Show">
              {VIEWS.slice(0, 2).map(([value, label]) => (
                <button
                  key={value}
                  aria-pressed={view === value}
                  onClick={() => show(value)}
                >
                  {label}
                </button>
              ))}
            </div>
            {filterControls}
          </div>
          <div className="view-toolbar-group">
            {headerActions}
            <button className="quiet" onClick={() => quietDialog.current?.showModal()}>
              Quiet settings
            </button>
          </div>
        </div>
        {messages}
        {table && <div className="table-scroll">{table}</div>}
        {loadingStatus}
        {isEmpty && (
          <p className="module-empty">
            {emptyTitle}. {emptyText}
          </p>
        )}
        {rows.length > 0 && <div className="table-footer">{footer}</div>}
        <Dialog ref={quietDialog} aria-labelledby="notifications-quiet-title">
          <header>
            <h2 id="notifications-quiet-title">Quiet settings</h2>
          </header>
          <QuietSettings
            actions={actions}
            sources={[...labels.keys()]}
            labels={labels}
            onSaved={saved}
          />
        </Dialog>
      </section>
    );

  const nav = (
    <nav aria-label="Notifications views">
      <div className="side-nav-group">
        <p className="side-nav-label">Views</p>
        {VIEWS.slice(0, 2).map(([value, label, , Icon]) => (
          <button
            key={value}
            type="button"
            className="side-nav-item"
            aria-current={view === value ? "page" : undefined}
            onClick={() => show(value)}
          >
            <Icon size={16} aria-hidden />
            <span>{label}</span>
            {value === "unread" && unreadCount && unreadCount.value > 0 && (
              <span className="side-nav-count">
                {unreadCount.value}
                {unreadCount.more ? "+" : ""}
              </span>
            )}
          </button>
        ))}
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Settings</p>
        <button
          type="button"
          className="side-nav-item"
          aria-current={view === "settings" ? "page" : undefined}
          onClick={() => show("settings")}
        >
          <BellSlash size={16} aria-hidden />
          <span>Quiet settings</span>
        </button>
      </div>
    </nav>
  );
  return (
    <section
      className="module-page notifications-page"
      aria-label="Notifications"
    >
      {navigation?.render(nav)}
      <header className="view-header">
        <div className="view-header-title">
          <h1>{title}</h1>
          {view !== "settings" && !loading && !error && (
            <span className="count">
              {rows.length}
              {cursor ? "+" : ""}
            </span>
          )}
        </div>
        {view !== "settings" && (
          <div className="toolbar-actions">{headerActions}</div>
        )}
      </header>
      {view === "settings" ? (
        <div className="view-body reading narrow">
          <section className="module-section">
            <QuietSettings
              actions={actions}
              sources={[...labels.keys()]}
              labels={labels}
              onSaved={saved}
            />
          </section>
        </div>
      ) : (
        <>
          <div className="view-toolbar">
            <div className="view-toolbar-group">{filterControls}</div>
          </div>
          {messages}
          <div className="view-body">
            {table}
            {loadingStatus}
            {isEmpty && (
              <div className="empty-state">
                {filtered ? (
                  <FunnelSimple size={20} aria-hidden />
                ) : (
                  <Owen state="asleep" size={40} />
                )}
                <h2>{emptyTitle}</h2>
                <p>{emptyText}</p>
                {filtered && (
                  <button
                    className="quiet"
                    onClick={() => {
                      setSource("");
                      setKind("");
                    }}
                  >
                    Clear filters
                  </button>
                )}
              </div>
            )}
          </div>
          {rows.length > 0 && <div className="view-footer">{footer}</div>}
        </>
      )}
    </section>
  );
}

function QuietSettings({
  actions,
  sources,
  labels,
  onSaved,
}: {
  actions: ActionClient;
  sources: string[];
  labels: Map<string, string>;
  onSaved(): void;
}) {
  const [prefs, setPrefs] = useState<z.infer<typeof NotificationPreferences>>();
  const [muted, setMuted] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [failed, setFailed] = useState(false);
  const key = useRef<string | null>(null);
  async function load() {
    const value = NotificationPreferences.parse(
      await actions.execute("workspace.notification.preference.get", {}),
    );
    setPrefs(value);
    setMuted(new Set(value.mutedSources));
  }
  const fail = (cause: unknown) => {
    setFailed(true);
    setMessage(errorText(cause));
  };
  useEffect(() => {
    void load().catch(fail);
  }, [actions]);
  async function save() {
    if (!prefs) return;
    setBusy(true);
    setMessage("");
    setFailed(false);
    key.current ??= crypto.randomUUID();
    try {
      const value = NotificationPreferences.parse(
        await actions.execute(
          "workspace.notification.preference.set",
          { mutedSources: [...muted].sort(), expectedVersion: prefs.version },
          key.current,
        ),
      );
      key.current = null;
      setPrefs(value);
      setMessage("Quiet settings saved.");
      onSaved();
    } catch (cause) {
      key.current = null;
      fail(cause);
      await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }
  const all = [...new Set([...sources, ...(prefs?.mutedSources ?? [])])];
  return (
    <form
      className="notifications-quiet"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <div className="module-section-heading">
        <div>
          <h2>Mute apps</h2>
          <p>
            Muted apps are hidden from your notifications and the unread
            badge. Their notifications are still kept; unmute to see them
            again.
          </p>
        </div>
      </div>
      <fieldset
        className="record-fields notifications-quiet-list"
        disabled={busy || !prefs}
      >
        <legend className="sr-only">Mute apps</legend>
        {all.map((s) => (
          <label key={s} className="checkbox-label">
            <input
              type="checkbox"
              checked={muted.has(s)}
              onChange={(e) =>
                setMuted((old) => {
                  const next = new Set(old);
                  if (e.target.checked) next.add(s);
                  else next.delete(s);
                  return next;
                })
              }
            />
            {labels.get(s) ?? s}
          </label>
        ))}
      </fieldset>
      {message && (
        <p
          role={failed ? "alert" : "status"}
          className={`notice ${failed ? "danger" : "success"}`}
        >
          {message}
        </p>
      )}
      <p className="notifications-quiet-note">
        Notifications are in-app only: nothing makes a sound, sends email or
        asks for desktop permission.
      </p>
      <div className="dialog-actions">
        <button className="primary" disabled={busy || !prefs}>
          Save quiet settings
        </button>
      </div>
    </form>
  );
}

export const webModule: WebModule = {
  manifest: notificationsManifest,
  title: "Notifications",
  description: "Your notifications from every app.",
  icon: Bell,
  component: NotificationsPage,
  layout: "workspace",
  home: { title: "Notifications", component: HomeInbox },
  badge: {
    label: "unread notifications",
    permission: "notification:read",
    count: countUnread,
  },
};
