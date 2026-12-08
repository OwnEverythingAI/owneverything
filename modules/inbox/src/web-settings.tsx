import { useEffect, useState } from "react";
import { z } from "zod";
import type { ActionClient } from "@owneverything/core/web";
import { InboxSetup, MailboxRecord } from "@owneverything/contracts";
import { options, Option, useMutation } from "./web-utils.ts";
export function MailboxSettings({
  actions,
  setup,
  changed,
}: {
  actions: ActionClient;
  setup: z.infer<typeof InboxSetup>;
  changed: () => void;
}) {
  const mutation = useMutation(actions),
    [name, setName] = useState("");
  return (
    <div className="inbox-settings">
      <h2>Mailbox connections</h2>
      <p>
        Gmail reads mail from the capture date and sends only replies you
        explicitly approve. Mailbox content is private until its owner shares
        access. Attachments and HTML are opened in Gmail.
      </p>
      {actions.permissions.includes("inbox:manage") && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void mutation.run("inbox.mailbox.create", { name }, () => {
              setName("");
              changed();
            });
          }}
        >
          <label>
            Mailbox name
            <input
              required
              maxLength={100}
              value={name}
              disabled={mutation.busy}
              onChange={(e) => setName(e.target.value)}
              placeholder="Customer support"
            />
          </label>
          <button className="primary" disabled={mutation.busy}>
            Add mailbox
          </button>
        </form>
      )}
      {mutation.error && <p role="alert">{mutation.error}</p>}
      {setup.mailboxes.map((m) => (
        <Mailbox
          key={`${m.id}:${m.version}`}
          actions={actions}
          mailbox={m}
          ready={setup.configured}
          changed={changed}
        />
      ))}
      <p className="record-caption">
        Disconnect erases this installation's credential; revoke the app in
        Google Account settings to withdraw Google's grant. Retained
        conversations remain available to authorized mailbox members.
      </p>
    </div>
  );
}
function Mailbox({
  actions,
  mailbox: m,
  ready,
  changed,
}: {
  actions: ActionClient;
  mailbox: z.infer<typeof MailboxRecord>;
  ready: boolean;
  changed: () => void;
}) {
  const mutation = useMutation(actions),
    [name, setName] = useState(m.name),
    [enabled, setEnabled] = useState(m.enabled),
    [members, setMembers] = useState(m.memberIds),
    [choices, setChoices] = useState<z.infer<typeof Option>[]>([]);
  useEffect(() => {
    let cancelled = false;
    void options(actions, "workspace.member.list", "member:read")
      .then((v) => {
        if (!cancelled) setChoices(v);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [actions]);
  return (
    <section className="inbox-connection">
      <div>
        <h3>{m.name}</h3>
        <p>
          {m.email ?? "No Google account connected"} ·{" "}
          {m.connected ? (m.enabled ? "Connected" : "Paused") : "Not connected"}
        </p>
      </div>
      {m.canManage && actions.permissions.includes("inbox:manage") && (
        <>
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
            <label>
              Name
              <input
                value={name}
                maxLength={100}
                required
                disabled={mutation.busy}
                onChange={(e) => setName(e.target.value)}
              />
            </label>
            <label className="inbox-checkbox">
              <input
                type="checkbox"
                checked={enabled}
                disabled={mutation.busy}
                onChange={(e) => setEnabled(e.target.checked)}
              />
              Enable synchronization and sending
            </label>
            <fieldset>
              <legend>Share all retained mail with these members</legend>
              {choices
                .filter((c) => c.id !== m.ownerId)
                .map((c) => (
                  <label className="inbox-checkbox" key={c.id}>
                    <input
                      type="checkbox"
                      checked={members.includes(c.id)}
                      disabled={mutation.busy}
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
              {members
                .filter((id) => !choices.some((c) => c.id === id))
                .map((id) => (
                  <label className="inbox-checkbox" key={id}>
                    <input
                      type="checkbox"
                      checked
                      disabled={mutation.busy}
                      onChange={() =>
                        setMembers((old) => old.filter((v) => v !== id))
                      }
                    />
                    Member {id}
                  </label>
                ))}
            </fieldset>
            <button disabled={mutation.busy}>Save mailbox access</button>
          </form>
          <div className="inbox-actions">
            <button
              disabled={mutation.busy || !ready}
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
              {m.connected ? "Reconnect Google" : "Connect Google"}
            </button>
            {m.connected && (
              <button
                className="danger"
                disabled={mutation.busy}
                onClick={() =>
                  void mutation.run(
                    "inbox.mailbox.disconnect",
                    { id: m.id, expectedVersion: m.version },
                    changed,
                  )
                }
              >
                Disconnect
              </button>
            )}
          </div>
        </>
      )}
      {mutation.error && <p role="alert">{mutation.error}</p>}
    </section>
  );
}
