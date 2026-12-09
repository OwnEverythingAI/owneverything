import { useEffect, useState } from "react";
import { UserMinus } from "@phosphor-icons/react/UserMinus";
import { z } from "zod";
import { MessagingMember } from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ModulePageProps,
} from "@owneverything/core/web";
import { Avatar, Combobox } from "@owneverything/ui";
import { Dialog } from "./controls.tsx";
import { directory, type Conversation, type Person } from "./web-shared.ts";
export function ChannelSettings({
  actions,
  channel,
  changed,
  close,
  Panel,
}: {
  actions: ActionClient;
  channel: Conversation;
  changed: () => void;
  close: () => void;
  Panel?: ModulePageProps["Dialog"];
}) {
  const [selected, setSelected] = useState<string | null>(null);
  const [people, setPeople] = useState<Person[]>([]),
    [members, setMembers] = useState<Person[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    void Promise.all([
      directory(actions),
      actions.execute("messaging.channel.members", { channelId: channel.id }),
    ])
      .then(([all, grants]) => {
        if (active) {
          setPeople(all);
          setMembers(z.array(MessagingMember).parse(grants));
        }
      })
      .catch((e) => {
        if (active) {
          setPeople([]);
          setMembers([]);
          setError(errorText(e));
        }
      });
    return () => {
      active = false;
    };
  }, [actions, channel.id, channel.version]);
  async function share(userId: string, add: boolean) {
    setBusy(true);
    setError("");
    try {
      await actions.execute(
        "messaging.channel.share",
        {
          channelId: channel.id,
          userId,
          add,
          expectedVersion: channel.version,
        },
        crypto.randomUUID(),
      );
      setSelected(null);
      changed();
    } catch (e) {
      setError(errorText(e));
      changed();
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog
      title="Manage private channel members"
      busy={busy}
      close={close}
      {...(Panel ? { Panel } : {})}
    >
      <p>
        Invited members can read the full history. Workspace viewers cannot
        post. The channel owner keeps access.
      </p>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {members.length > 0 && (
        <table className="list-table messaging-grants">
          <thead>
            <tr>
              <th>Member</th>
              <th className="actions-col">
                <span className="sr-only">Access</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {members.map((m) => (
              <tr key={m.id}>
                <td>{m.name}</td>
                <td className="actions-col">
                  {m.id === channel.ownerId ? (
                    <span className="badge">Owner</span>
                  ) : (
                    <button
                      className="icon-button danger"
                      aria-label={`Remove ${m.name}`}
                      title={`Remove ${m.name}`}
                      disabled={busy}
                      onClick={() => void share(m.id, false)}
                    >
                      <UserMinus size={16} aria-hidden="true" />
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <form
        className="messaging-inline-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (selected) void share(selected, true);
        }}
      >
        <fieldset className="record-fields">
          <label>
            Add member
            <Combobox
              ariaLabel="Add member"
              placeholder="Find a teammate"
              searchPlaceholder="Search teammates…"
              options={people
                .filter((p) => !members.some((m) => m.id === p.id))
                .map((p) => ({
                  value: p.id,
                  label: p.name,
                  icon: <Avatar name={p.name} size={18} />,
                }))}
              value={selected}
              onChange={(id) => setSelected(typeof id === "string" ? id : null)}
              disabled={busy}
            />
          </label>
        </fieldset>
        <button disabled={busy || !selected}>Add to channel</button>
      </form>
    </Dialog>
  );
}
