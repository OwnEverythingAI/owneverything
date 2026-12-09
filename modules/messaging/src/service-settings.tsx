import { useEffect, useState } from "react";
import { X } from "@phosphor-icons/react/X";
import { z } from "zod";
import { ChannelServiceGrant } from "@owneverything/contracts";
import {
  errorText,
  type ActionClient,
  type ModulePageProps,
} from "@owneverything/core/web";
import { Dialog } from "./controls.tsx";
import type { Conversation } from "./web-shared.ts";

export function ServiceSettings({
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
    <Dialog
      title="Automated posts"
      busy={busy}
      close={close}
      {...(Panel ? { Panel } : {})}
    >
      <p>
        Allow an installed service to post here under its own name. It cannot
        read message history. Removing access stops future posts; existing
        messages remain.
      </p>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      {grants.length > 0 && (
        <table className="list-table messaging-grants">
          <thead>
            <tr>
              <th>Service</th>
              <th className="actions-col">
                <span className="sr-only">Access</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {grants.map((id) => (
              <tr key={id}>
                <td>
                  <code>{id}</code>
                </td>
                <td className="actions-col">
                  <button
                    className="icon-button danger"
                    aria-label={`Revoke ${id}`}
                    title={`Revoke ${id}`}
                    disabled={busy}
                    onClick={() => void update(id, false)}
                  >
                    <X size={16} aria-hidden="true" />
                  </button>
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
    </Dialog>
  );
}
