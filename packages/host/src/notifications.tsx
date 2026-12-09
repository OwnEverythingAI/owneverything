import "./notifications.css";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Bell } from "@phosphor-icons/react/Bell";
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
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import {
  HOST_MODULE_NAMES,
  filterEnabledModules,
  useHostContext,
} from "./context.ts";

/**
 * The unified in-app inbox (ADR 0054). Core owns the store and the
 * `workspace.notification.*` actions; this browser contribution only lists
 * and acknowledges the signed-in member's own notifications. Opening one
 * goes through the target module's record panel and its own access checks.
 */
export const notificationsManifest: PluginManifest = {
  name: "notifications",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Your unified in-app inbox",
  entities: [],
  permissions: ["notification:read"],
  publishes: [],
  subscribes: [],
  actions: [],
};

const PAGE = 50;
const errorText = (e: unknown) =>
  e instanceof Error ? e.message : "Unable to complete this action";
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

function Inbox(props: ModulePageProps) {
  return props.actions?.permissions.includes("notification:read") ? (
    <LiveInbox {...props} actions={props.actions} />
  ) : (
    <p className="record-caption">
      {props.actions
        ? "Your inbox is not available for this role."
        : "Sign in to a configured workspace to see your inbox."}
    </p>
  );
}

function NotificationsPage(props: ModulePageProps) {
  return (
    <section className="notifications-page" aria-labelledby="notifications-title">
      <h1 id="notifications-title">Notifications</h1>
      <Inbox {...props} />
    </section>
  );
}

function LiveInbox({
  actions,
  records,
}: ModulePageProps & { actions: ActionClient }) {
  const labels = useSourceLabels();
  const [status, setStatus] = useState<"unread" | "all">("unread");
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
  const epoch = useRef(0);
  const keys = useRef(new Map<string, string>());
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const focus = () => setRefresh((value) => value + 1);
    window.addEventListener("focus", focus);
    return () => window.removeEventListener("focus", focus);
  }, []);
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
    if (!cursor || loading) return;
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
      ?.querySelectorAll<HTMLButtonElement>(".notification-open")
      [index]?.focus();
  }
  function onKeyDown(event: KeyboardEvent<HTMLUListElement>) {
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

  const sources = [
    ...new Set([...labels.keys(), ...rows.map((r) => r.source), ...(source ? [source] : [])]),
  ];
  const unread = rows.filter((r) => !r.acknowledgedAt);
  return (
    <section className="notification-inbox" aria-label="Notification inbox">
      <div className="notification-toolbar">
        <div>
          <h2>All notifications</h2>
          <p>
            Mentions, messages, proposals and alerts from every application, in
            one place. In-app only: no sound, email or desktop notifications.
          </p>
        </div>
        <button
          className="quiet"
          disabled={loading || pending}
          onClick={() => {
            setNotice("");
            setRefresh((value) => value + 1);
          }}
        >
          Refresh
        </button>
      </div>
      <div className="notification-filters">
        <label>
          Show
          <select
            value={status}
            onChange={(e) => setStatus(e.target.value as "unread" | "all")}
          >
            <option value="unread">Unread</option>
            <option value="all">All</option>
          </select>
        </label>
        <label>
          Application
          <select value={source} onChange={(e) => setSource(e.target.value)}>
            <option value="">All applications</option>
            {sources.map((s) => (
              <option key={s} value={s}>
                {labels.get(s) ?? s}
              </option>
            ))}
          </select>
        </label>
        <label>
          Kind
          <select value={kind} onChange={(e) => setKind(e.target.value)}>
            <option value="">All kinds</option>
            {[...new Set([...kinds, ...(kind ? [kind] : [])])].map((k) => (
              <option key={k} value={k}>
                {kindLabel(k)}
              </option>
            ))}
          </select>
        </label>
        <span className="notification-bulk">
          <button
            disabled={pending || loading || !selected.size}
            onClick={() => void acknowledge([...selected])}
          >
            Mark selected done{selected.size ? ` (${selected.size})` : ""}
          </button>
          <button
            disabled={pending || loading || !unread.length}
            onClick={() => void acknowledgeAll()}
          >
            Mark all done
          </button>
        </span>
      </div>
      <p className="record-caption notification-keys">
        Keyboard: j and k move, Enter opens, e marks done.
      </p>
      {error && <p role="alert">{error}</p>}
      {notice && (
        <p role="status" className="record-caption">
          {notice}
        </p>
      )}
      <ul
        ref={list}
        className="notification-list"
        aria-label="Notifications"
        aria-busy={loading}
        onKeyDown={onKeyDown}
      >
        {rows.map((row, index) => (
          <li
            key={row.id}
            className={`notification-row${row.acknowledgedAt ? " done" : ""}${index === active ? " active" : ""}`}
          >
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
            <div className="notification-copy">
              <button
                className="record-link notification-open"
                disabled={!records}
                tabIndex={index === active ? 0 : -1}
                onFocus={() => setActive(index)}
                onClick={() => open(row)}
              >
                {row.title}
              </button>
              {row.summary && <span title={row.summary}>{row.summary}</span>}
              <small>
                {labels.get(row.source) ?? row.source} · {kindLabel(row.kind)} ·{" "}
                <time dateTime={row.createdAt} title={row.createdAt}>
                  {row.createdAt.slice(0, 16).replace("T", " ")} UTC
                </time>
                {row.acknowledgedAt ? " · Done" : ""}
              </small>
            </div>
            {!row.acknowledgedAt && (
              <button
                aria-label={`Mark ${row.title} done`}
                disabled={pending}
                onClick={() => void acknowledge([row.id])}
              >
                Done
              </button>
            )}
          </li>
        ))}
      </ul>
      {!rows.length && !loading && !error && (
        <div className="empty-state">
          <Bell size={20} aria-hidden />
          <h3>
            {status === "unread"
              ? "You're all caught up."
              : "No notifications yet."}
          </h3>
          <p>
            Mentions, messages, proposals and alerts from every application
            appear here.
          </p>
        </div>
      )}
      {loading && (
        <p role="status" className="record-caption">
          Loading inbox…
        </p>
      )}
      <div className="message-home-footer">
        <span>
          {rows.length} loaded{cursor ? " · more available" : ""}
        </span>
        {cursor && (
          <button disabled={loading || pending} onClick={() => void loadMore()}>
            Load more notifications
          </button>
        )}
      </div>
      <p className="record-caption">
        Opening a notification shows the record only if you can still read
        it; otherwise its panel says it is unavailable and only this title
        remains. Notifications never grant access.
      </p>
      <QuietSettings
        actions={actions}
        sources={[...labels.keys()]}
        labels={labels}
        onSaved={() => {
          window.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
          setRefresh((value) => value + 1);
        }}
      />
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
  const key = useRef<string | null>(null);
  async function load() {
    const value = NotificationPreferences.parse(
      await actions.execute("workspace.notification.preference.get", {}),
    );
    setPrefs(value);
    setMuted(new Set(value.mutedSources));
  }
  useEffect(() => {
    void load().catch((cause) => setMessage(errorText(cause)));
  }, [actions]);
  async function save() {
    if (!prefs) return;
    setBusy(true);
    setMessage("");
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
      setMessage(errorText(cause));
      await load().catch(() => undefined);
    } finally {
      setBusy(false);
    }
  }
  const all = [...new Set([...sources, ...(prefs?.mutedSources ?? [])])];
  return (
    <details className="notification-quiet">
      <summary>Quiet settings</summary>
      <p className="record-caption">
        Muted applications are hidden from this inbox and the unread badge.
        Their notifications are still kept; unmute to see them again.
      </p>
      <fieldset disabled={busy || !prefs}>
        <legend>Mute applications</legend>
        {all.map((s) => (
          <label key={s}>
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
      <button disabled={busy || !prefs} onClick={() => void save()}>
        Save quiet settings
      </button>
      {message && (
        <p role="status" className="record-caption">
          {message}
        </p>
      )}
    </details>
  );
}

export const webModule: WebModule = {
  manifest: notificationsManifest,
  title: "Notifications",
  description: "Your notifications from every application.",
  viewLabel: "Inbox",
  icon: Bell,
  component: NotificationsPage,
  home: { title: "Inbox", component: Inbox },
  badge: {
    label: "unread notifications",
    permission: "notification:read",
    async count(actions) {
      const value = NotificationUnreadCount.parse(
        await actions.execute("workspace.notification.count", { limit: 99 }),
      );
      return { value: value.unread, more: value.more };
    },
  },
};
