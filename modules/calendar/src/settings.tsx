import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import {
  CalendarExport,
  CalendarFeed,
  CalendarResult,
  CalendarSharing,
  IssuedCalendarFeed,
  WorkspaceMember,
} from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  type ActionClient,
  type ConfirmAction,
} from "@owneverything/core/web";
import { Avatar, Owen } from "@owneverything/ui";
import { CalendarX } from "@phosphor-icons/react/CalendarX";
import { Eye } from "@phosphor-icons/react/Eye";
import { Lock } from "@phosphor-icons/react/Lock";
import { UsersThree } from "@phosphor-icons/react/UsersThree";
import { colors, type Calendar } from "./web-shared.ts";

type Feed = z.infer<typeof CalendarFeed>;
type Grant = { userId: string; access: "view" | "edit"; name: string | null };

/**
 * The settings view: appearance, export, subscription link and sharing for the
 * calendar chosen in the sidebar.
 */
export function CalendarSettings({
  actions,
  calendar,
  confirm,
  onChanged,
}: {
  actions: ActionClient;
  calendar: Calendar | undefined;
  confirm?: ConfirmAction | undefined;
  onChanged(): void;
}) {
  if (!calendar)
    return (
      <>
        <header className="view-header">
          <div className="view-header-title">
            <h1>Settings</h1>
          </div>
        </header>
        <div className="view-body">
          <div className="empty-state">
            <CalendarX size={20} aria-hidden="true" />
            <h2>No calendars yet</h2>
            <p>The team calendar appears once an owner or editor opens Calendar.</p>
          </div>
        </div>
      </>
    );
  const Visibility =
    calendar.kind === "team" ? UsersThree : calendar.access === "owner" ? Lock : Eye;
  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <h1>Settings</h1>
          <span className={`calendar-settings-subject calendar-color-${calendar.color}`}>
            <span className="calendar-dot" aria-hidden="true" />
            <span>{calendar.name}</span>
          </span>
        </div>
      </header>
      <div className="view-body reading narrow">
        <p className="notice">
          <Visibility size={16} aria-hidden="true" />
          <span>
            {calendar.kind === "team"
              ? "The team calendar is visible to every workspace member. Owners and editors add events."
              : calendar.access === "owner"
                ? "Your personal calendar. Workspace owners cannot see it unless you share it."
                : `Shared with you by ${calendar.ownerName ?? "a former member"}. ${calendar.access === "edit" ? "You can add events to it." : "You can view it."}`}
          </span>
        </p>
        <Appearance key={`a:${calendar.id}`} actions={actions} calendar={calendar} onChanged={onChanged} />
        <Export key={`e:${calendar.id}`} actions={actions} calendar={calendar} />
        {actions.permissions.includes("calendar:feed") && (
          <Subscription key={`f:${calendar.id}`} actions={actions} calendar={calendar} confirm={confirm} />
        )}
        {calendar.kind === "personal" && calendar.access === "owner" && (
          <Sharing key={`s:${calendar.id}`} actions={actions} calendar={calendar} onChanged={onChanged} />
        )}
      </div>
    </>
  );
}

function Appearance({
  actions,
  calendar,
  onChanged,
}: {
  actions: ActionClient;
  calendar: Calendar;
  onChanged(): void;
}) {
  const allowed =
    actions.permissions.includes("calendar:write") &&
    (calendar.kind === "team"
      ? actions.permissions.includes("team:manage")
      : calendar.access === "owner");
  const [name, setName] = useState(calendar.name);
  const [color, setColor] = useState(calendar.color);
  const [busy, setBusy] = useState(false);
  // The version this form saved. The notice goes when a field or the calendar changes again.
  const [savedVersion, setSavedVersion] = useState(0);
  const [error, setError] = useState("");
  if (!allowed) return null;
  return (
    <section className="module-section" aria-labelledby="calendar-appearance-title">
      <div className="module-section-heading">
        <h2 id="calendar-appearance-title">Name and color</h2>
      </div>
      <form
        className="record-edit-form calendar-settings-form"
        onSubmit={async (e) => {
          e.preventDefault();
          setBusy(true);
          setSavedVersion(0);
          setError("");
          try {
            const result = CalendarResult.parse(
              await actions.execute(
                "calendar.calendar.update",
                { id: calendar.id, expectedVersion: calendar.version, name, color },
                crypto.randomUUID(),
              ),
            );
            setSavedVersion(result.version);
            onChanged();
          } catch (cause) {
            setError(errorText(cause));
          } finally {
            setBusy(false);
          }
        }}
      >
        <fieldset className="record-fields" disabled={busy}>
          <label>
            Name
            <input
              required
              maxLength={100}
              value={name}
              onChange={(e) => {
                setName(e.target.value);
                setSavedVersion(0);
              }}
            />
          </label>
          <div className="calendar-color-field">
            <span id="calendar-color-label">Color</span>
            <div className="calendar-swatches" role="radiogroup" aria-labelledby="calendar-color-label">
              {colors.map((c) => {
                const label = c[0]!.toUpperCase() + c.slice(1);
                return (
                  <label key={c} className={`calendar-swatch calendar-color-${c}`} title={label}>
                    <input
                      type="radio"
                      name="calendar-color"
                      value={c}
                      checked={color === c}
                      onChange={() => {
                        setColor(c);
                        setSavedVersion(0);
                      }}
                    />
                    <span className="sr-only">{label}</span>
                  </label>
                );
              })}
            </div>
          </div>
        </fieldset>
        {error && (
          <p className="notice danger" role="alert">
            {error}
          </p>
        )}
        {savedVersion >= calendar.version && (
          <p className="notice success" role="status">
            Saved.
          </p>
        )}
        <button disabled={busy}>Save name and color</button>
      </form>
    </section>
  );
}

function Export({ actions, calendar }: { actions: ActionClient; calendar: Calendar }) {
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  return (
    <section className="module-section" aria-labelledby="calendar-export-title">
      <div className="module-section-heading">
        <div>
          <h2 id="calendar-export-title">Export</h2>
          <p>
            A read-only .ics file of this calendar from 60 days ago to a year ahead. It is a
            snapshot, not a sync.
          </p>
        </div>
        <button
          type="button"
          onClick={async () => {
            setMessage("");
            setError("");
            try {
              const file = CalendarExport.parse(
                await actions.execute("calendar.calendar.export", { calendarId: calendar.id }),
              );
              const url = URL.createObjectURL(new Blob([file.ics], { type: "text/calendar" }));
              const link = document.createElement("a");
              link.href = url;
              link.download = file.fileName;
              link.click();
              setTimeout(() => URL.revokeObjectURL(url), 1000);
              setMessage(file.truncated ? "Downloaded. Some later occurrences were left out." : "Downloaded.");
            } catch (cause) {
              setError(errorText(cause));
            }
          }}
        >
          Download .ics
        </button>
      </div>
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      {message && (
        <p className="notice success" role="status">
          {message}
        </p>
      )}
    </section>
  );
}

function Subscription({
  actions,
  calendar,
  confirm,
}: {
  actions: ActionClient;
  calendar: Calendar;
  confirm?: ConfirmAction | undefined;
}) {
  // `undefined` while the list loads, `null` when this calendar has no link.
  const [feed, setFeed] = useState<Feed | null | undefined>(undefined);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [copied, setCopied] = useState<"" | "copied" | "blocked">("");
  const address = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (copied !== "copied") return;
    const timer = setTimeout(() => setCopied(""), 2000);
    return () => clearTimeout(timer);
  }, [copied]);
  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("calendar.feed.list", {})
      .then((value) => {
        if (cancelled) return;
        setFeed(z.array(CalendarFeed).parse(value).find((f) => f.calendarId === calendar.id) ?? null);
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, calendar.id, revision]);
  const active = feed?.status === "active";
  async function change(name: string, input: object) {
    setBusy(true);
    setError("");
    try {
      const result = IssuedCalendarFeed.parse(await actions.execute(name, input, crypto.randomUUID()));
      setUrl(result.token ? `${window.location.origin}/api/calendar/feeds/${result.token}.ics` : "");
      setCopied("");
      setRevision((n) => n + 1);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="module-section" aria-labelledby="calendar-feed-title">
      <div className="module-section-heading">
        <div>
          <h2 id="calendar-feed-title">Subscription link</h2>
          <p>
            A private, read-only address for calendar apps. Anyone with the link can read this
            calendar as you, so treat it like a password. It stops working if you lose access.
          </p>
        </div>
        {feed !== undefined && (
          <div className="toolbar-actions">
            {active ? (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void change("calendar.feed.rotate", { calendarId: calendar.id, expectedVersion: feed.version })
                  }
                >
                  Replace link
                </button>
                <button
                  type="button"
                  className="danger"
                  disabled={busy || !confirm}
                  onClick={async () => {
                    if (
                      !(await confirm?.({
                        title: "Revoke subscription link",
                        message: "Calendar apps using this link stop receiving updates immediately.",
                        confirmLabel: "Revoke link",
                        tone: "danger",
                      }))
                    )
                      return;
                    setBusy(true);
                    setError("");
                    try {
                      await actions.execute(
                        "calendar.feed.revoke",
                        { calendarId: calendar.id, expectedVersion: feed.version },
                        crypto.randomUUID(),
                      );
                      setUrl("");
                      setRevision((n) => n + 1);
                    } catch (cause) {
                      setError(errorText(cause));
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Revoke link
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={busy}
                onClick={() => void change("calendar.feed.issue", { calendarId: calendar.id })}
              >
                Create subscription link
              </button>
            )}
          </div>
        )}
      </div>
      {url && (
        <div className="notice success" role="status">
          <div className="calendar-secret">
            <strong>Copy this link now. It will not be shown again.</strong>
            <span>
              <input
                ref={address}
                readOnly
                aria-label="Subscription address"
                value={url}
                onFocus={(e) => e.target.select()}
              />
              <button
                type="button"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(url);
                    setCopied("copied");
                  } catch {
                    // No clipboard access, as on a page served without HTTPS: leave the link selected.
                    address.current?.select();
                    setCopied("blocked");
                  }
                }}
              >
                {copied === "copied" ? "Copied" : "Copy link"}
              </button>
            </span>
            {copied === "blocked" && (
              <span>Your browser blocked copying. The link is selected: copy it from the field.</span>
            )}
          </div>
        </div>
      )}
      {feed === undefined ? (
        !error && (
          <p className="module-status" role="status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading subscription link…
          </p>
        )
      ) : active ? (
        <p className="calendar-feed-state">
          <span className="badge success">Active</span>
          <span>
            Created <time dateTime={feed.createdAt}>{formatDateTime(feed.createdAt)}</time>
          </span>
        </p>
      ) : feed ? (
        <p className="calendar-feed-state">
          <span className="badge">Revoked</span>
          <span>Create a new link to subscribe again.</span>
        </p>
      ) : (
        <p className="calendar-feed-state">No subscription link yet.</p>
      )}
      {error && (
        <p className="notice danger" role="alert">
          <span>{error}</span>
          {feed === undefined && (
            <button
              type="button"
              className="quiet"
              onClick={() => {
                setError("");
                setRevision((n) => n + 1);
              }}
            >
              Retry
            </button>
          )}
        </p>
      )}
    </section>
  );
}

function Sharing({
  actions,
  calendar,
  onChanged,
}: {
  actions: ActionClient;
  calendar: Calendar;
  onChanged(): void;
}) {
  const [sharing, setSharing] = useState<z.infer<typeof CalendarSharing> | null>(null);
  const [visibility, setVisibility] = useState(calendar.visibility);
  const [grants, setGrants] = useState<Grant[]>([]);
  const [members, setMembers] = useState<z.infer<typeof WorkspaceMember>[]>([]);
  const [busy, setBusy] = useState(false);
  // The version this form saved. The notice goes when a field or the calendar changes again.
  const [savedVersion, setSavedVersion] = useState(0);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  // Unsaved choices survive a reload that another section's save causes.
  const dirty = useRef(false);
  const change = <T,>(set: (value: T) => void, value: T) => {
    set(value);
    setSavedVersion(0);
    dirty.current = true;
  };
  // A save raises the calendar's version; reload so the next save sends the new one.
  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      actions.execute("calendar.calendar.sharing", { id: calendar.id }),
      actions.permissions.includes("member:read")
        ? actions.execute("workspace.member.list", { limit: 100 })
        : Promise.resolve([]),
    ])
      .then(([value, people]) => {
        if (cancelled) return;
        const parsed = CalendarSharing.parse(value);
        setSharing(parsed);
        if (!dirty.current) {
          setVisibility(parsed.visibility);
          setGrants(parsed.grants);
        }
        setMembers(z.array(WorkspaceMember).parse(people));
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, calendar.id, calendar.version, revision]);
  const candidates = members.filter(
    (m) => m.id !== calendar.ownerId && !grants.some((g) => g.userId === m.id),
  );
  return (
    <section className="module-section" aria-labelledby="calendar-sharing-title">
      <div className="module-section-heading">
        <div>
          <h2 id="calendar-sharing-title">Sharing</h2>
          <p>
            Choose who else can see this calendar. Members with the viewer role can only view,
            even with edit access.
          </p>
        </div>
      </div>
      {sharing ? (
        <form
          className="record-edit-form calendar-settings-form"
          onSubmit={async (e) => {
            e.preventDefault();
            setBusy(true);
            setSavedVersion(0);
            setError("");
            try {
              const result = CalendarResult.parse(
                await actions.execute(
                  "calendar.calendar.share",
                  {
                    id: calendar.id,
                    expectedVersion: sharing.version,
                    visibility,
                    grants: grants.map(({ userId, access }) => ({ userId, access })),
                  },
                  crypto.randomUUID(),
                ),
              );
              dirty.current = false;
              setSavedVersion(result.version);
              onChanged();
            } catch (cause) {
              setError(errorText(cause));
            } finally {
              setBusy(false);
            }
          }}
        >
          <fieldset className="record-fields" disabled={busy}>
            <label>
              Visible to
              <select value={visibility} onChange={(e) => change(setVisibility, e.target.value as typeof visibility)}>
                <option value="private">Only me and people I add</option>
                <option value="workspace">Everyone in the workspace (view only)</option>
              </select>
            </label>
            {grants.map((g) => (
              <div key={g.userId} className="calendar-grant">
                <span className="calendar-person">
                  <Avatar name={g.name} />
                  <span>{g.name ?? "Former member, no access"}</span>
                </span>
                <select
                  aria-label={`Access for ${g.name ?? "former member"}`}
                  value={g.access}
                  onChange={(e) =>
                    change(
                      setGrants,
                      grants.map((x) =>
                        x.userId === g.userId ? { ...x, access: e.target.value as Grant["access"] } : x,
                      ),
                    )
                  }
                >
                  <option value="view">Can view</option>
                  <option value="edit">Can edit</option>
                </select>
                <button
                  className="quiet danger"
                  type="button"
                  aria-label={`Remove ${g.name ?? "former member"}`}
                  onClick={() => change(setGrants, grants.filter((x) => x.userId !== g.userId))}
                >
                  Remove
                </button>
              </div>
            ))}
            {candidates.length > 0 && (
              <label>
                Add a person
                <select
                  value=""
                  onChange={(e) => {
                    const person = members.find((m) => m.id === e.target.value);
                    if (person)
                      change(setGrants, [
                        ...grants,
                        { userId: person.id, access: "view", name: person.name },
                      ]);
                  }}
                >
                  <option value="">Choose a member…</option>
                  {candidates.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </fieldset>
          {error && (
            <p className="notice danger" role="alert">
              {error}
            </p>
          )}
          {savedVersion >= calendar.version && (
            <p className="notice success" role="status">
              Sharing saved.
            </p>
          )}
          <button disabled={busy}>Save sharing</button>
        </form>
      ) : error ? (
        <p className="notice danger" role="alert">
          <span>{error}</span>
          <button
            type="button"
            className="quiet"
            onClick={() => {
              setError("");
              setRevision((n) => n + 1);
            }}
          >
            Retry
          </button>
        </p>
      ) : (
        <p className="module-status" role="status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading sharing…
        </p>
      )}
    </section>
  );
}
