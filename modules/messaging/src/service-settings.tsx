import { useEffect, useState } from "react";
import { z } from "zod";
import { ChannelServiceGrant } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { useDismissDetails } from "./controls.tsx";
import { errorText, type Conversation } from "./web-shared.ts";

export function ServiceSettings({
  actions,
  channel,
  changed,
}: {
  actions: ActionClient;
  channel: Conversation;
  changed: () => void;
}) {
  const details = useDismissDetails();
  const [grants, setGrants] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    setGrants([]);
    void actions
      .execute("messaging.channel.services", { channelId: channel.id })
      .then((value) => {
        if (active) {
          setGrants(
            z
              .array(ChannelServiceGrant)
              .parse(value)
              .map((g) => g.serviceId),
          );
          setError("");
        }
      })
      .catch((e) => {
        if (active) {
          setGrants([]);
          setError(errorText(e));
        }
      });
    return () => {
      active = false;
    };
  }, [actions, channel.id, channel.version]);
  async function update(serviceId: string, add: boolean) {
    setBusy(true);
    setError("");
    try {
      await actions.execute(
        "messaging.channel.service.set",
        {
          channelId: channel.id,
          serviceId,
          add,
          expectedVersion: channel.version,
        },
        crypto.randomUUID(),
      );
      changed();
    } catch (e) {
      setError(errorText(e));
      changed();
    } finally {
      setBusy(false);
    }
  }
  return (
    <details
      ref={details}
      name="conversation-tools"
      className="messaging-settings"
    >
      <summary>Automated posts</summary>
      <p>
        Allow an installed service to post here under its own name. It cannot
        read message history. Removing access stops future posts; existing
        messages remain.
      </p>
      {error && <p role="alert">{error}</p>}
      <ul>
        {grants.map((id) => (
          <li key={id}>
            {id}{" "}
            <button className="danger" disabled={busy} onClick={() => void update(id, false)}>
              Revoke {id}
            </button>
          </li>
        ))}
      </ul>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          const id = String(new FormData(e.currentTarget).get("service") ?? "");
          if (id) void update(id, true);
        }}
      >
        <label>
          Service identifier
          <input
            name="service"
            aria-label="Service identifier"
            required
            maxLength={100}
            pattern="[a-z][a-z0-9.\-]*"
            placeholder="onboarding-handoff"
          />
        </label>
        <button disabled={busy}>Allow automated posts</button>
      </form>
    </details>
  );
}
