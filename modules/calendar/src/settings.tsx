import { useEffect, useState } from "react";
import { z } from "zod";
import {
  CalendarExport,
  CalendarFeed,
  CalendarSharing,
  IssuedCalendarFeed,
  WorkspaceMember,
} from "@owneverything/contracts";
import type { ActionClient, ConfirmAction } from "@owneverything/core/web";
import { colors, errorText, type Calendar } from "./web-shared.ts";

type Feed = z.infer<typeof CalendarFeed>;
type Grant = { userId: string; access: "view" | "edit"; name: string | null };

/** Export, subscription link, sharing and appearance for one calendar. */
export function CalendarSettings({
  actions,
  calendars,
  initialId,
  confirm,
  onChanged,
  onClose,
}: {
  actions: ActionClient;
  calendars: Calendar[];
  initialId: string | null;
  confirm?: ConfirmAction | undefined;
  onChanged(): void;
  onClose(): void;
}) {
  const [id, setId] = useState(initialId ?? calendars[0]?.id ?? "");
  const calendar = calendars.find((c) => c.id === id) ?? calendars[0];
  if (!calendar)
    return (
      <div className="calendar-settings">
        <p>No calendars are available yet.</p>
        <button className="quiet" onClick={onClose}>Close</button>
      </div>
    );
  return (
    <div className="calendar-settings">
      <h2 id="calendar-settings-title">Calendar settings</h2>
      <label className="calendar-settings-pick">
        Calendar
        <select value={calendar.id} onChange={(e) => setId(e.target.value)}>
          {calendars.map((c) => (
            <option key={c.id} value={c.id}>
              {c.kind === "team" ? c.name : `${c.name} (personal)`}
            </option>
          ))}
        </select>
      </label>
      <p className="record-caption">
        {calendar.kind === "team"
          ? "The team calendar is visible to every workspace member. Owners and editors add events."
          : calendar.access === "owner"
            ? "Your personal calendar. Workspace owners cannot see it unless you share it."
            : `Shared with you by ${calendar.ownerName ?? "a former member"} (${calendar.access === "edit" ? "can edit" : "can view"}).`}
      </p>
      <Appearance key={`a:${calendar.id}:${calendar.version}`} actions={actions} calendar={calendar} onChanged={onChanged} />
      <Export actions={actions} calendar={calendar} />
      {actions.permissions.includes("calendar:feed") && (
        <Subscription key={`f:${calendar.id}`} actions={actions} calendar={calendar} confirm={confirm} />
      )}
      {calendar.kind === "personal" && calendar.access === "owner" && (
        <Sharing key={`s:${calendar.id}:${calendar.version}`} actions={actions} calendar={calendar} onChanged={onChanged} />
      )}
      <div className="record-form-actions">
        <button onClick={onClose}>Done</button>
      </div>
    </div>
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
  const [message, setMessage] = useState("");
  if (!allowed) return null;
  return (
    <form
      className="calendar-settings-section"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setMessage("");
        try {
          await actions.execute(
            "calendar.calendar.update",
            { id: calendar.id, expectedVersion: calendar.version, name, color },
            crypto.randomUUID(),
          );
          setMessage("Saved.");
          onChanged();
        } catch (cause) {
          setMessage(errorText(cause));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h3>Name and color</h3>
      <fieldset className="record-fields" disabled={busy}>
        <label>
          Name
          <input required maxLength={100} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <div className="calendar-swatches" role="radiogroup" aria-label="Calendar color">
          {colors.map((c) => (
            <label key={c} className={`calendar-swatch calendar-color-${c}`}>
              <input
                type="radio"
                name="calendar-color"
                value={c}
                checked={color === c}
                onChange={() => setColor(c)}
              />
              <span className="calendar-visually-hidden">{c}</span>
            </label>
          ))}
        </div>
      </fieldset>
      <button disabled={busy}>Save name and color</button>
      {message && <p role="status">{message}</p>}
    </form>
  );
}

function Export({ actions, calendar }: { actions: ActionClient; calendar: Calendar }) {
  const [message, setMessage] = useState("");
  return (
    <section className="calendar-settings-section">
      <h3>Export</h3>
      <p className="record-caption">
        A read-only .ics file of this calendar from 60 days ago to a year ahead. It is a snapshot,
        not a sync.
      </p>
      <button
        onClick={async () => {
          setMessage("");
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
            setMessage(errorText(cause));
          }
        }}
      >
        Download .ics
      </button>
      {message && <p role="status">{message}</p>}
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
  const [feed, setFeed] = useState<Feed | null>(null);
  const [url, setUrl] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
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
      setRevision((n) => n + 1);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="calendar-settings-section" aria-label="Subscription link">
      <h3>Subscription link</h3>
      <p className="record-caption">
        A private, read-only address for calendar apps. Anyone with the link can read this calendar
        as you, so treat it like a password. It stops working if you lose access.
      </p>
      {url && (
        <div className="calendar-secret" role="status">
          <p>Copy this link now. It will not be shown again.</p>
          <input readOnly aria-label="Subscription address" value={url} onFocus={(e) => e.target.select()} />
          <button onClick={() => void navigator.clipboard?.writeText(url)}>Copy link</button>
        </div>
      )}
      <p>
        {active
          ? `Active since ${new Date(feed!.createdAt).toLocaleDateString()}.`
          : feed
            ? "Revoked. Issue a new link to subscribe again."
            : "No subscription link."}
      </p>
      <div className="calendar-record-actions">
        {!active && (
          <button disabled={busy} onClick={() => void change("calendar.feed.issue", { calendarId: calendar.id })}>
            Create subscription link
          </button>
        )}
        {active && (
          <>
            <button
              disabled={busy}
              onClick={() =>
                void change("calendar.feed.rotate", { calendarId: calendar.id, expectedVersion: feed!.version })
              }
            >
              Replace link
            </button>
            <button
              disabled={busy}
              onClick={async () => {
                const ok = confirm
                  ? await confirm({
                      title: "Revoke subscription link",
                      message: "Calendar apps using this link stop receiving updates immediately.",
                      confirmLabel: "Revoke link",
                      tone: "danger",
                    })
                  : window.confirm("Revoke this subscription link?");
                if (!ok) return;
                setBusy(true);
                setError("");
                try {
                  await actions.execute(
                    "calendar.feed.revoke",
                    { calendarId: calendar.id, expectedVersion: feed!.version },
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
        )}
      </div>
      {error && <p role="alert">{error}</p>}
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
  const [message, setMessage] = useState("");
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
        setVisibility(parsed.visibility);
        setGrants(parsed.grants);
        setMembers(z.array(WorkspaceMember).parse(people));
      })
      .catch((cause) => {
        if (!cancelled) setMessage(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, calendar.id]);
  const candidates = members.filter(
    (m) => m.id !== calendar.ownerId && !grants.some((g) => g.userId === m.id),
  );
  if (!sharing) return message ? <p role="alert">{message}</p> : <p role="status">Loading sharing…</p>;
  return (
    <form
      className="calendar-settings-section"
      aria-label="Sharing"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        setMessage("");
        try {
          await actions.execute(
            "calendar.calendar.share",
            {
              id: calendar.id,
              expectedVersion: sharing.version,
              visibility,
              grants: grants.map(({ userId, access }) => ({ userId, access })),
            },
            crypto.randomUUID(),
          );
          setMessage("Sharing saved.");
          onChanged();
        } catch (cause) {
          setMessage(errorText(cause));
        } finally {
          setBusy(false);
        }
      }}
    >
      <h3>Sharing</h3>
      <fieldset className="record-fields" disabled={busy}>
        <label>
          Visible to
          <select value={visibility} onChange={(e) => setVisibility(e.target.value as typeof visibility)}>
            <option value="private">Only me and people I add</option>
            <option value="workspace">Everyone in the workspace (view only)</option>
          </select>
        </label>
        {grants.map((g) => (
          <div key={g.userId} className="calendar-grant">
            <span>{g.name ?? "Former member (no access)"}</span>
            <select
              aria-label={`Access for ${g.name ?? "former member"}`}
              value={g.access}
              onChange={(e) =>
                setGrants(grants.map((x) => (x.userId === g.userId ? { ...x, access: e.target.value as Grant["access"] } : x)))
              }
            >
              <option value="view">Can view</option>
              <option value="edit">Can edit</option>
            </select>
            <button className="danger" type="button" onClick={() => setGrants(grants.filter((x) => x.userId !== g.userId))}>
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
                if (person) setGrants([...grants, { userId: person.id, access: "view", name: person.name }]);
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
        <p className="record-caption">Viewers in the workspace can only view, even with edit access.</p>
      </fieldset>
      <button disabled={busy}>Save sharing</button>
      {message && <p role="status">{message}</p>}
    </form>
  );
}
