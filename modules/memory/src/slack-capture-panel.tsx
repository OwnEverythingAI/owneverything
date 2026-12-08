import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { MemoryChannel, MemoryThread } from "@owneverything/contracts";
import type {
  ActionClient,
  ModulePageProps,
  RecordNavigation,
} from "@owneverything/core/web";

export function SlackCapturePanel({
  actions,
  records,
  Dialog = "dialog",
}: {
  actions: ActionClient;
  records?: RecordNavigation | undefined;
  Dialog?: ModulePageProps["Dialog"];
}) {
  const [channels, setChannels] = useState<z.infer<typeof MemoryChannel>[]>([]);
  const [rows, setRows] = useState<z.infer<typeof MemoryThread>[]>([]);
  const [selected, setSelected] = useState("");
  const [after, setAfter] = useState<string | null>(null);
  const [channelAfter, setChannelAfter] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [createKey, setCreateKey] = useState(() => crypto.randomUUID());
  const dialog = useRef<HTMLDialogElement>(null);
  const epoch = useRef(0);
  const selectedChannel = channels.find((c) => c.id === selected);

  async function loadChannels(more = false) {
    const page = z
      .array(MemoryChannel)
      .parse(
        await actions.execute("memory.channel.list", {
          limit: 50,
          ...(more && channelAfter ? { after: channelAfter } : {}),
        }),
      );
    setChannels((previous) => (more ? [...previous, ...page] : page));
    setChannelAfter(page.length === 50 ? page.at(-1)!.id : null);
  }

  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("memory.channel.list", { limit: 50 })
      .then((value) => {
        if (!cancelled) {
          const page = z.array(MemoryChannel).parse(value);
          setChannels(page);
          setChannelAfter(page.length === 50 ? page.at(-1)!.id : null);
        }
      })
      .catch((cause) => {
        if (!cancelled) setError(String(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, revision]);

  useEffect(() => {
    const current = ++epoch.current;
    setRows([]);
    setAfter(null);
    setError("");
    setBusy(true);
    void actions
      .execute(
        selected ? "memory.thread.list" : "memory.brief.list",
        selected ? { channelId: selected, limit: 30 } : { limit: 30 },
      )
      .then((value) => {
        if (current !== epoch.current) return;
        if (selected) {
          const page = z.array(MemoryThread).parse(value);
          setRows(page);
          setAfter(page.length === 30 ? page.at(-1)!.id : null);
        } else {
          const page = z
            .object({
              rows: z.array(MemoryThread),
              nextAfter: z.string().nullable(),
            })
            .parse(value);
          setRows(page.rows);
          setAfter(page.nextAfter);
        }
      })
      .catch((cause) => {
        if (current === epoch.current) setError(String(cause));
      })
      .finally(() => {
        if (current === epoch.current) setBusy(false);
      });
    return () => {
      epoch.current++;
    };
  }, [actions, selected, revision, records?.revision]);

  async function more() {
    if (busy || !after) return;
    const current = epoch.current;
    setBusy(true);
    try {
      const value = await actions.execute(
        selected ? "memory.thread.list" : "memory.brief.list",
        { ...(selected ? { channelId: selected } : {}), after, limit: 30 },
      );
      if (current !== epoch.current) return;
      const page = selected
        ? {
            rows: z.array(MemoryThread).parse(value),
            nextAfter: null as string | null,
          }
        : z
            .object({
              rows: z.array(MemoryThread),
              nextAfter: z.string().nullable(),
            })
            .parse(value);
      setRows((previous) => [
        ...previous,
        ...page.rows.filter(
          (row) => !previous.some((old) => old.id === row.id),
        ),
      ]);
      setAfter(
        selected
          ? page.rows.length === 30
            ? page.rows.at(-1)!.id
            : null
          : page.nextAfter,
      );
    } catch (cause) {
      if (current === epoch.current) setError(String(cause));
    } finally {
      if (current === epoch.current) setBusy(false);
    }
  }

  return (
    <div className="memory-slack-capture">
      <div className="module-toolbar memory-toolbar">
        <label>
          Memory view{" "}
          <select
            value={selected}
            onChange={(e) => setSelected(e.target.value)}
          >
            <option value="">Published company briefs</option>
            {channels.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} · Private capture{c.enabled ? "" : " · Paused"}
              </option>
            ))}
          </select>
        </label>
        <button className="quiet" disabled={busy} onClick={() => setRevision((v) => v + 1)}>
          Refresh memory
        </button>
        {actions.permissions.includes("memory:configure") && (
          <button onClick={() => dialog.current?.showModal()}>
            Connect a Slack channel
          </button>
        )}
        {channelAfter && (
          <button
            onClick={() =>
              void loadChannels(true).catch((cause) => setError(String(cause)))
            }
          >
            More channels
          </button>
        )}
      </div>
      {selectedChannel && (
        <div className="memory-capture-note">
          <p>
            Only you can read this captured transcript. New messages arrive
            after the Slack app is configured and added to this channel. History
            may be incomplete.
          </p>
          {actions.permissions.includes("memory:configure") && (
            <button
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                setError("");
                try {
                  await actions.execute(
                    "memory.channel.setEnabled",
                    {
                      id: selectedChannel.id,
                      expectedVersion: selectedChannel.version,
                      enabled: !selectedChannel.enabled,
                    },
                    `memory-toggle:${selectedChannel.id}:${selectedChannel.version}`,
                  );
                  setRevision((v) => v + 1);
                } catch (cause) {
                  setError(String(cause));
                } finally {
                  setBusy(false);
                }
              }}
            >
              {selectedChannel.enabled
                ? "Pause capture and withdraw briefs"
                : "Resume capture"}
            </button>
          )}
        </div>
      )}
      {error && <p role="alert">{error}</p>}
      {busy && (
        <p role="status" className="module-status">
          Loading memory…
        </p>
      )}
      <div className="table-scroll">
        <table>
          <thead>
            <tr>
              <th>Conversation / brief</th>
              <th>Review</th>
              <th>Source</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.id}>
                <td>
                  <button
                    className="record-link"
                    disabled={!records}
                    onClick={() =>
                      records?.open({
                        module: "memory",
                        type: selected ? "thread" : "brief",
                        id: row.id,
                      })
                    }
                  >
                    {row.brief?.title ?? `Slack thread ${row.rootTs}`}
                  </button>
                </td>
                <td>{row.approvedAt ? "Published" : "Needs review"}</td>
                <td>
                  <a href={row.sourceUrl} target="_blank" rel="noreferrer">
                    Open in Slack
                  </a>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {!rows.length && !busy && (
        <p className="module-empty">
          No {selected ? "captured threads" : "published briefs"} yet.
        </p>
      )}
      {after && (
        <div className="module-section-footer">
          <button disabled={busy} onClick={() => void more()}>
            More conversations
          </button>
        </div>
      )}
      <Dialog
        ref={dialog}
        aria-label="Connect a Slack channel"
        aria-busy={busy}
        onCancel={(e) => {
          if (busy) e.preventDefault();
        }}
      >
        <form
          className="record-edit-form"
          onChange={() => setCreateKey(crypto.randomUUID())}
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            const form = e.currentTarget,
              data = new FormData(form);
            setBusy(true);
            setError("");
            try {
              const saved = z
                .object({ id: z.string() })
                .parse(
                  await actions.execute(
                    "memory.channel.create",
                    Object.fromEntries(data),
                    createKey,
                  ),
                );
              await loadChannels();
              setSelected(saved.id);
              form.reset();
              setCreateKey(crypto.randomUUID());
              dialog.current?.close();
            } catch (cause) {
              setError(String(cause));
            } finally {
              setBusy(false);
            }
          }}
        >
          <h2>Connect a Slack channel</h2>
          <p>
            Your operator must configure the Slack Events endpoint first. This
            enables private capture; it does not install the Slack app.
          </p>
          <fieldset className="record-fields" disabled={busy}>
            <label>
              Channel name
              <input
                name="name"
                required
                maxLength={100}
                placeholder="Customer support"
              />
            </label>
            <label>
              Slack workspace ID
              <input
                name="teamId"
                required
                pattern="T[A-Z0-9]{2,30}"
                placeholder="T0123456789"
              />
            </label>
            <label>
              Slack channel ID
              <input
                name="channelId"
                required
                pattern="[CG][A-Z0-9]{2,30}"
                placeholder="C0123456789"
              />
            </label>
            <label>
              Slack workspace URL
              <input
                name="workspaceUrl"
                required
                type="url"
                placeholder="https://example.slack.com"
              />
            </label>
          </fieldset>
          <p>
            Only connect channels you are authorized to process. Raw messages
            remain private to you until you explicitly publish a brief.
          </p>
          {error && <p role="alert">{error}</p>}
          <div className="record-form-actions">
            <button className="primary" disabled={busy}>
              Enable private capture
            </button>
            <button
              className="quiet"
              type="button"
              disabled={busy}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
          </div>
        </form>
      </Dialog>
    </div>
  );
}
