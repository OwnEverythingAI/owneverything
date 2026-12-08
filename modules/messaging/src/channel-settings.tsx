import { useEffect, useState } from "react";
import { z } from "zod";
import { MessagingMember } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { Picker, useDismissDetails } from "./controls.tsx";
import {
  directory,
  errorText,
  type Conversation,
  type Person,
} from "./web-shared.ts";
export function ChannelSettings({
  actions,
  channel,
  changed,
}: {
  actions: ActionClient;
  channel: Conversation;
  changed: () => void;
}) {
  const details = useDismissDetails();
  const [selected, setSelected] = useState<string[]>([]);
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
      setSelected([]);
      changed();
    } catch (e) {
      setError(errorText(e));
      changed();
    } finally {
      setBusy(false);
    }
  }
  return (
    <details ref={details} name="conversation-tools" className="messaging-settings">
      <summary>Manage private channel members</summary>
      <p>
        Invited members can read the full history. Workspace viewers cannot
        post. The channel owner keeps access.
      </p>
      {error && <p role="alert">{error}</p>}
      <ul>
        {members.map((m) => (
          <li key={m.id}>
            {m.name}
            {m.id === channel.ownerId ? (
              <small>Owner</small>
            ) : (
              <button className="danger" disabled={busy} onClick={() => void share(m.id, false)}>
                Remove {m.name}
              </button>
            )}
          </li>
        ))}
      </ul>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const id = selected[0];
          if (id) void share(id, true);
        }}
      >
        <Picker
          label="Add member"
          options={people.filter((p) => !members.some((m) => m.id === p.id))}
          value={selected}
          onChange={setSelected}
          disabled={busy}
          placeholder="Find a teammate"
        />
        <button disabled={busy || !selected.length}>Add to channel</button>
      </form>
    </details>
  );
}
