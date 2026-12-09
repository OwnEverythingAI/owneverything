import { ClipboardText } from "@phosphor-icons/react/ClipboardText";
import { Hash } from "@phosphor-icons/react/Hash";
import { Pause } from "@phosphor-icons/react/Pause";
import { Plus } from "@phosphor-icons/react/Plus";
import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { MemoryChannel, MemoryThread } from "@owneverything/contracts";
import {
  errorText,
  formatDateTime,
  type ActionClient,
  type ConfirmAction,
  type ModulePageProps,
  type RecordNavigation,
} from "@owneverything/core/web";
import { slackDate } from "./web-shared.ts";

/**
 * One Slack capture view: the briefs every member can read, or the threads
 * captured from one channel, which only the member who connected it can read.
 */
export function SlackCapturePanel({
  actions,
  records,
  confirm,
  Dialog = "dialog",
  channelId,
  channel,
  channelError,
  revision,
  onRefresh,
  onConnected,
}: {
  actions: ActionClient;
  records?: RecordNavigation | undefined;
  confirm?: ConfirmAction | undefined;
  Dialog?: ModulePageProps["Dialog"];
  /** The channel whose threads are shown, or null for the published briefs. */
  channelId: string | null;
  /** That channel, once the sidebar has listed it. */
  channel: z.infer<typeof MemoryChannel> | undefined;
  channelError: string;
  /** Changes when the lists should load again. */
  revision: number;
  onRefresh: () => void;
  onConnected: (id: string) => Promise<void>;
}) {
  const [rows, setRows] = useState<z.infer<typeof MemoryThread>[]>([]);
  const [after, setAfter] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [connectError, setConnectError] = useState("");
  const [createKey, setCreateKey] = useState(() => crypto.randomUUID());
  const dialog = useRef<HTMLDialogElement>(null);
  const epoch = useRef(0);
  const canConfigure = actions.permissions.includes("memory:configure");

  useEffect(() => {
    const current = ++epoch.current;
    setRows([]);
    setAfter(null);
    setError("");
    setLoading(true);
    void actions
      .execute(
        channelId ? "memory.thread.list" : "memory.brief.list",
        channelId ? { channelId, limit: 30 } : { limit: 30 },
      )
      .then((value) => {
        if (current !== epoch.current) return;
        if (channelId) {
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
        if (current === epoch.current) setError(errorText(cause));
      })
      .finally(() => {
        if (current === epoch.current) setLoading(false);
      });
    return () => {
      epoch.current++;
    };
  }, [actions, channelId, revision, records?.revision]);

  async function more() {
    if (loading || !after) return;
    const current = epoch.current;
    setLoading(true);
    try {
      const value = await actions.execute(
        channelId ? "memory.thread.list" : "memory.brief.list",
        { ...(channelId ? { channelId } : {}), after, limit: 30 },
      );
      if (current !== epoch.current) return;
      const page = channelId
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
        channelId
          ? page.rows.length === 30
            ? page.rows.at(-1)!.id
            : null
          : page.nextAfter,
      );
    } catch (cause) {
      if (current === epoch.current) setError(errorText(cause));
    } finally {
      if (current === epoch.current) setLoading(false);
    }
  }

  async function setCapture(enabled: boolean) {
    if (!channel || busy) return;
    if (
      !enabled &&
      !(await confirm?.({
        title: "Pause capture",
        message: `Stop capturing new messages from ${channel.name}? Briefs published from this channel are withdrawn for every member until you resume capture and review them again.`,
        confirmLabel: "Pause capture",
      }))
    )
      return;
    setBusy(true);
    setError("");
    try {
      await actions.execute(
        "memory.channel.setEnabled",
        { id: channel.id, expectedVersion: channel.version, enabled },
        `memory-toggle:${channel.id}:${channel.version}`,
      );
      onRefresh();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  // A link to a channel this member did not connect: the server refuses its threads.
  const unavailable = Boolean(
    channelId && error && !channel && !channelError,
  );
  const shownError = unavailable ? "" : error || channelError;

  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="memory-title">
            {channelId ? (channel?.name ?? "Slack channel") : "Published briefs"}
          </h1>
          {channel && !channel.enabled && (
            <span className="badge warn">Paused</span>
          )}
          {(rows.length > 0 || (!loading && !error)) && (
            <span className="count">
              {rows.length}
              {after ? "+" : ""}
            </span>
          )}
        </div>
        <div className="toolbar-actions">
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            aria-busy={loading}
            onClick={() => {
              if (!loading) onRefresh();
            }}
          >
            Refresh
          </button>
          {canConfigure && channel?.enabled && (
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() => void setCapture(false)}
            >
              Pause capture
            </button>
          )}
          {canConfigure && (
            <button
              type="button"
              className="primary"
              onClick={() => {
                setConnectError("");
                dialog.current?.showModal();
              }}
            >
              <Plus size={14} weight="bold" aria-hidden="true" />
              Connect channel
            </button>
          )}
        </div>
      </header>

      {channel?.enabled && (
        <p className="view-description">
          Only you can read these threads. History may be incomplete.
        </p>
      )}
      {channel && !channel.enabled && (
        <p className="notice warn" role="status">
          <Pause size={16} aria-hidden="true" />
          <span>
            Capture is paused. New messages are not captured, and briefs from
            this channel stay withdrawn until you resume and review them again.
          </span>
          {canConfigure && (
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() => void setCapture(true)}
            >
              Resume capture
            </button>
          )}
        </p>
      )}
      {shownError && (
        <p className="notice danger" role="alert">
          {shownError}
        </p>
      )}
      {loading && rows.length === 0 && (
        <p role="status" className="module-status">
          {channelId ? "Loading threads…" : "Loading briefs…"}
        </p>
      )}

      <div className="view-body" aria-busy={loading}>
        {rows.length > 0 ? (
          <table
            className="list-table"
            aria-label={channelId ? "Captured threads" : "Published briefs"}
          >
            <thead>
              <tr>
                <th>{channelId ? "Thread" : "Brief"}</th>
                {channelId && <th>Review</th>}
                <th className="memory-col-narrow">
                  {channelId ? "Updated" : "Published"}
                </th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const date = (!channelId && row.approvedAt) || row.updatedAt;
                return (
                  <tr key={row.id}>
                    <td className="memory-title-cell">
                      <div>
                        <button
                          type="button"
                          className="record-link"
                          disabled={!records}
                          onClick={() =>
                            records?.open({
                              module: "memory",
                              type: channelId ? "thread" : "brief",
                              id: row.id,
                            })
                          }
                        >
                          <span>
                            {row.brief?.title ??
                              `Slack thread from ${formatDateTime(slackDate(row.rootTs))}`}
                          </span>
                        </button>
                      </div>
                    </td>
                    {channelId && (
                      <td>
                        <span
                          className={`badge ${row.approvedAt ? "success" : "warn"}`}
                        >
                          {row.approvedAt ? "Published" : "Needs review"}
                        </span>
                      </td>
                    )}
                    <td className="memory-col-narrow">
                      <time dateTime={date}>{formatDateTime(date)}</time>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        ) : unavailable ? (
          <div className="empty-state">
            <Hash size={20} aria-hidden="true" />
            <h2>This channel is not available to you</h2>
            <p>
              Captured threads are private to the member who connected the
              channel, or the channel was disconnected.
            </p>
          </div>
        ) : (
          !loading &&
          !error && (
            <div className="empty-state">
              {channelId ? (
                <Hash size={20} aria-hidden="true" />
              ) : (
                <ClipboardText size={20} aria-hidden="true" />
              )}
              <h2>
                {channelId
                  ? "No captured threads yet"
                  : "No published briefs yet"}
              </h2>
              <p>
                {channelId
                  ? "New messages in this channel appear here once the Slack app is added to it. Earlier history is not imported."
                  : "Briefs written from captured Slack threads appear here when their owner publishes them."}
              </p>
            </div>
          )
        )}
      </div>

      {after && (
        <div className="view-footer">
          <span>
            {rows.length}+ {channelId ? "threads" : "briefs"}
          </span>
          <button
            type="button"
            className="quiet"
            aria-disabled={loading}
            onClick={() => void more()}
          >
            Load more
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
        // A cancelled connection is discarded, so the dialog opens empty the next time.
        onClose={(e) => e.currentTarget.querySelector("form")?.reset()}
      >
        <form
          className="record-edit-form"
          onChange={() => setCreateKey(crypto.randomUUID())}
          onSubmit={async (e) => {
            e.preventDefault();
            if (busy) return;
            const data = new FormData(e.currentTarget);
            setBusy(true);
            setConnectError("");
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
              await onConnected(saved.id);
              setCreateKey(crypto.randomUUID());
              dialog.current?.close();
            } catch (cause) {
              setConnectError(errorText(cause));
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
          {connectError && (
            <p className="notice danger" role="alert">
              {connectError}
            </p>
          )}
          <div className="dialog-actions">
            <button
              className="quiet"
              type="button"
              disabled={busy}
              onClick={() => dialog.current?.close()}
            >
              Cancel
            </button>
            <button className="primary" disabled={busy}>
              Connect channel
            </button>
          </div>
        </form>
      </Dialog>
    </>
  );
}
