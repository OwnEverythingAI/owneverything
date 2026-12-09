import { useState } from "react";
import { z } from "zod";
import { Envelope } from "@phosphor-icons/react/Envelope";
import { Warning } from "@phosphor-icons/react/Warning";
import {
  formatDateTime,
  formatDay,
  type ActionClient,
  type ConfirmAction,
} from "@owneverything/core/web";
import { InboxSetup, MailboxRecord } from "@owneverything/contracts";
import { Option, useMutation } from "./web-utils.ts";
/** The workspace directory, or null until it answers. */
type Members = z.infer<typeof Option>[] | null;
type MailboxRow = z.infer<typeof MailboxRecord>;
function State({ mailbox: m }: { mailbox: MailboxRow }) {
  return m.connected ? (
    m.enabled ? (
      <span className="badge success">Connected</span>
    ) : (
      <span className="badge warn">Paused</span>
    )
  ) : (
    <span className="badge">Not connected</span>
  );
}
export function MailboxSettings({
  actions,
  setup,
  members,
  changed,
  confirm,
}: {
  actions: ActionClient;
  setup: z.infer<typeof InboxSetup>;
  members: Members;
  changed: () => void;
  confirm?: ConfirmAction;
}) {
  const mutation = useMutation(actions),
    [name, setName] = useState("");
  const canManage = actions.permissions.includes("inbox:manage");
  // Mailboxes this member connects and shares, then the ones they only read.
  const own = setup.mailboxes.filter((m) => canManage && m.canManage);
  const shared = setup.mailboxes.filter((m) => !own.includes(m));
  if (!canManage && !shared.length)
    return (
      <div className="empty-state">
        <Envelope size={20} aria-hidden="true" />
        <h2>No mailbox is shared with you</h2>
        <p>
          Workspace owners add and connect mailboxes, then share them with
          members.
        </p>
      </div>
    );
  return (
    <>
      {canManage && (
        <section className="module-section" aria-labelledby="inbox-add-title">
          <div className="module-section-heading">
            <div>
              <h2 id="inbox-add-title">Add a mailbox</h2>
              <p>
                Inbox reads mail from 30 days before a mailbox is added and
                sends only replies a member approves. A mailbox stays private to
                you until you share it.
              </p>
            </div>
          </div>
          {mutation.error && (
            <p role="alert" className="notice danger">
              <Warning size={16} aria-hidden="true" />
              <span>{mutation.error}</span>
            </p>
          )}
          <form
            className="inbox-add"
            onSubmit={(e) => {
              e.preventDefault();
              void mutation.run("inbox.mailbox.create", { name }, () => {
                setName("");
                changed();
              });
            }}
          >
            <fieldset className="record-fields" disabled={mutation.busy}>
              <label>
                Mailbox name
                <input
                  required
                  maxLength={100}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="Customer support"
                />
              </label>
            </fieldset>
            <button className="primary" disabled={mutation.busy}>
              Add mailbox
            </button>
          </form>
        </section>
      )}
      {own.map((m) => (
        <Mailbox
          key={`${m.id}:${m.version}`}
          actions={actions}
          mailbox={m}
          members={members}
          ready={setup.configured}
          changed={changed}
          {...(confirm ? { confirm } : {})}
        />
      ))}
      {shared.length > 0 && (
        <section
          className="module-section"
          aria-labelledby="inbox-shared-title"
        >
          <div className="module-section-heading">
            <div>
              <h2 id="inbox-shared-title">
                {canManage ? "Shared with you" : "Mailboxes"}
              </h2>
              <p>
                {canManage
                  ? "Their owners manage the connection and who it is shared with."
                  : "Workspace owners add and connect mailboxes. You see the ones shared with you."}
              </p>
            </div>
          </div>
          {shared.map(
            (m) =>
              m.error && (
                <p role="status" className="notice warn" key={m.id}>
                  <Warning size={16} aria-hidden="true" />
                  <span>
                    {m.name}: {m.error}
                  </span>
                </p>
              ),
          )}
          <table className="list-table inbox-mailboxes">
            <thead>
              <tr>
                <th>Mailbox</th>
                <th className="inbox-wide">Address</th>
                <th>Status</th>
                <th>Last synced</th>
              </tr>
            </thead>
            <tbody>
              {shared.map((m) => (
                <tr key={m.id}>
                  <td>{m.name}</td>
                  <td className="inbox-wide muted">
                    {m.email ?? "No Google account"}
                  </td>
                  <td>
                    <State mailbox={m} />
                  </td>
                  <td className="muted">
                    {m.lastSyncedAt ? (
                      <time dateTime={m.lastSyncedAt}>
                        {formatDateTime(m.lastSyncedAt)}
                      </time>
                    ) : (
                      "Not yet"
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
    </>
  );
}
function Mailbox({
  actions,
  mailbox: m,
  members: choices,
  ready,
  changed,
  confirm,
}: {
  actions: ActionClient;
  mailbox: MailboxRow;
  members: Members;
  ready: boolean;
  changed: () => void;
  confirm?: ConfirmAction;
}) {
  const mutation = useMutation(actions),
    [name, setName] = useState(m.name),
    [enabled, setEnabled] = useState(m.enabled),
    [members, setMembers] = useState(m.memberIds);
  const titleId = `inbox-mailbox-${m.id}`;
  const others = (choices ?? []).filter((c) => c.id !== m.ownerId);
  // Granted access, but no longer in the directory. Shown once it has answered.
  const unlisted = choices
    ? members.filter((id) => !choices.some((c) => c.id === id))
    : [];
  return (
    <section
      className="module-section inbox-connection"
      aria-labelledby={titleId}
    >
      <div className="module-section-heading">
        <div>
          <h2 id={titleId}>{m.name}</h2>
          <p>
            {m.email ?? "No Google account connected"}
            {" · Captures mail from "}
            <time dateTime={m.captureSince}>
              {formatDay(new Date(m.captureSince))}
            </time>
            {m.lastSyncedAt && (
              <>
                {" · Last synced "}
                <time dateTime={m.lastSyncedAt}>
                  {formatDateTime(m.lastSyncedAt)}
                </time>
              </>
            )}
          </p>
        </div>
        <div className="toolbar-actions">
          <State mailbox={m} />
          <button
            type="button"
            // The next step for a new mailbox, so it stands out until it is done.
            className={m.connected ? "quiet" : undefined}
            disabled={mutation.busy || !ready}
            title={
              ready ? undefined : "Google mail is not configured on this server"
            }
            onClick={() =>
              void mutation.run(
                "inbox.oauth.start",
                { id: m.id, expectedVersion: m.version },
                (v) => {
                  const { url } = z.object({ url: z.url() }).parse(v);
                  window.location.assign(url);
                },
              )
            }
          >
            {m.connected ? "Reconnect" : "Connect Google"}
          </button>
          {/* Disconnecting asks first, in the host's confirmation dialog. */}
          {m.connected && confirm && (
            <button
              type="button"
              className="quiet danger"
              disabled={mutation.busy}
              onClick={async () => {
                const request = {
                  title: "Disconnect mailbox",
                  message: `Disconnect ${m.name}? This erases the stored Google credential, cancels queued replies and stops synchronization. Captured conversations stay readable. To withdraw Google's grant as well, revoke the app in your Google Account settings.`,
                  confirmLabel: "Disconnect",
                  tone: "danger" as const,
                };
                if (!(await confirm?.(request))) return;
                void mutation.run(
                  "inbox.mailbox.disconnect",
                  { id: m.id, expectedVersion: m.version },
                  changed,
                );
              }}
            >
              Disconnect
            </button>
          )}
        </div>
      </div>
      {m.error && (
        <p role="status" className="notice warn">
          <Warning size={16} aria-hidden="true" />
          <span>{m.error}</span>
        </p>
      )}
      {mutation.error && (
        <p role="alert" className="notice danger">
          <Warning size={16} aria-hidden="true" />
          <span>{mutation.error}</span>
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void mutation.run(
            "inbox.mailbox.update",
            {
              id: m.id,
              expectedVersion: m.version,
              name,
              enabled,
              memberIds: members,
            },
            changed,
          );
        }}
      >
        <fieldset className="record-fields" disabled={mutation.busy}>
          <label>
            Name
            <input
              value={name}
              maxLength={100}
              required
              onChange={(e) => setName(e.target.value)}
            />
          </label>
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={enabled}
              onChange={(e) => setEnabled(e.target.checked)}
            />
            Enable synchronization and sending
          </label>
          <fieldset className="inbox-share">
            <legend>Share all retained mail with these members</legend>
            {others.map((c) => (
              <label className="checkbox-label" key={c.id}>
                <input
                  type="checkbox"
                  checked={members.includes(c.id)}
                  onChange={(e) =>
                    setMembers((old) =>
                      e.target.checked
                        ? [...old, c.id]
                        : old.filter((id) => id !== c.id),
                    )
                  }
                />
                {c.name}
              </label>
            ))}
            {unlisted.map((id) => (
              <label className="checkbox-label" key={id}>
                <input
                  type="checkbox"
                  checked
                  onChange={() =>
                    setMembers((old) => old.filter((v) => v !== id))
                  }
                />
                Member {id}
              </label>
            ))}
            {choices && !others.length && !unlisted.length && (
              <p className="record-caption">
                No other members are available to share with.
              </p>
            )}
          </fieldset>
        </fieldset>
        <button disabled={mutation.busy}>Save mailbox</button>
      </form>
    </section>
  );
}
