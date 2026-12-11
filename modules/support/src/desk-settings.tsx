import { useEffect, useRef, useState, type ReactNode } from "react";
import { z } from "zod";
import {
  errorText,
  formatDateTime,
  type ActionClient,
} from "@owneverything/core/web";
import {
  ConfigurationRevision,
  SupportDeskHistory,
  SupportDeskPreview,
} from "@owneverything/contracts";
import { statusName, workflowFor, type Desk } from "./desk-model.ts";
import { retryKey } from "./web-data.ts";
import { EmailChannelSetup } from "./email-setup.tsx";

type Preview = z.infer<typeof SupportDeskPreview>;
type History = z.infer<typeof SupportDeskHistory>;
type Mapping = { queue: string; from: string; to: string }[];

/**
 * Owners edit the desk configuration as validated JSON (ADR 0015): preview,
 * map removed statuses that hold tickets, publish an immutable revision, revert.
 */
export function DeskSettings({
  actions,
  desk,
  notices,
  onPublished,
}: {
  actions: ActionClient;
  desk: Desk;
  /** Page-level messages, shown under the view header. */
  notices: ReactNode;
  onPublished(): void;
}) {
  const [text, setText] = useState(() => JSON.stringify(desk, null, 2));
  const [history, setHistory] = useState<History | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mapping, setMapping] = useState<Mapping>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [revision, setRevision] = useState(0);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("support.desk.history", {})
      .then((result) => {
        if (!cancelled) setHistory(SupportDeskHistory.parse(result));
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, revision]);
  function parsed() {
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new Error("The configuration is not valid JSON");
    }
  }
  async function check() {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const result = SupportDeskPreview.parse(
        await actions.execute("support.desk.preview", {
          content: parsed(),
          statusMapping: mapping,
        }),
      );
      setPreview(result);
      // Offer a mapping row for each removed status that still holds tickets.
      setMapping((old) => [
        ...old.filter((m) =>
          result.moves.some((move) => move.queue === m.queue && move.status === m.from),
        ),
        ...result.unmapped.map((entry) => ({
          queue: entry.queue,
          from: entry.status,
          to: workflowFor(result.content, entry.queue).defaultStatus,
        })),
      ]);
    } catch (cause) {
      setPreview(null);
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  async function publish() {
    const input = {
      content: parsed(),
      statusMapping: mapping,
      expectedRevision: history?.current?.revision ?? null,
    };
    setBusy(true);
    setError("");
    try {
      const saved = ConfigurationRevision.parse(
        await actions.execute(
          "support.desk.publish",
          input,
          retryKey(pending, input),
        ),
      );
      pending.current = null;
      setNotice(`Published revision ${saved.revision}.`);
      setText(JSON.stringify(saved.content, null, 2));
      setPreview(null);
      setMapping([]);
      setRevision((value) => value + 1);
      onPublished();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  async function revert(id: string) {
    if (!history?.current) return;
    setBusy(true);
    setError("");
    try {
      const saved = ConfigurationRevision.parse(
        await actions.execute(
          "support.desk.revert",
          {
            revisionId: id,
            expectedRevision: history.current.revision,
            statusMapping: mapping,
          },
          crypto.randomUUID(),
        ),
      );
      setNotice(`Published revision ${saved.revision} from earlier content.`);
      setText(JSON.stringify(saved.content, null, 2));
      setPreview(null);
      setMapping([]);
      setRevision((value) => value + 1);
      onPublished();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  const moving = Boolean(
    preview &&
      (preview.moves.length || preview.unmapped.length || preview.recategorized),
  );
  return (
    <>
      <header className="view-header">
        <div className="view-header-title">
          <h1 id="support-title">Desk settings</h1>
          <span className="view-header-meta">
            {history?.current
              ? `Revision ${history.current.revision}`
              : "Built-in defaults"}
          </span>
        </div>
      </header>
      <p className="view-description">
        Queue workflows, business hours, SLA targets and assignment rules.
      </p>
      {notices}
      <div className="view-body reading">
        <section className="module-section" aria-labelledby="support-desk-config">
          <div className="module-section-heading">
            <div>
              <h2 id="support-desk-config">Configuration</h2>
              <p>
                Publishing adds a revision for future writes. Existing tickets
                keep their SLA due times until their priority or queue changes.
              </p>
            </div>
          </div>
          <details className="support-settings-help">
            <summary>What each section means</summary>
            <ul>
              <li>
                <code>workflows</code>: ordered statuses with a key, name and
                category (new, open, pending, resolved, closed) per queue, a default
                status and the status a recorded customer reply reopens into.
                Each workflow needs a closed status for merged tickets.
              </li>
              <li>
                <code>calendar</code>: one opening window per weekday in an IANA
                time zone. Holidays are not supported.
              </li>
              <li>
                <code>slaPolicies</code>: first-response and resolution targets in
                business minutes. The first policy matching queue (or any) and
                priority (or any) applies.
              </li>
              <li>
                <code>assignmentRules</code>: <code>fixed</code> or per-queue{" "}
                <code>round_robin</code> among member IDs, used only when a new
                ticket has no assignee. Former members are skipped.
              </li>
              <li>
                Plugin overrides of the intake actions still take precedence.
              </li>
            </ul>
          </details>
          <textarea
            className="support-settings-editor"
            aria-label="Desk configuration JSON"
            value={text}
            spellCheck={false}
            disabled={busy}
            onChange={(event) => {
              setText(event.target.value);
              setPreview(null);
            }}
          />
          {preview && (
            <p className={`notice ${moving ? "warn" : "success"}`} role="status">
              Valid.{" "}
              {preview.moves.length || preview.unmapped.length
                ? "Publishing moves tickets out of removed statuses."
                : "No tickets change status."}{" "}
              {preview.recategorized
                ? preview.recategorized === 1
                  ? "1 ticket changes category."
                  : `${preview.recategorized} tickets change category.`
                : ""}
            </p>
          )}
          {preview && mapping.length > 0 && (
            <fieldset className="record-fields support-settings-mapping">
              <legend>Move tickets from removed statuses</legend>
              {mapping.map((entry, index) => (
                <label key={`${entry.queue}:${entry.from}`}>
                  {entry.queue}: {statusName(desk, entry.queue, entry.from)}
                  <select
                    aria-label={`New status for ${entry.queue} ${entry.from}`}
                    value={entry.to}
                    onChange={(event) =>
                      setMapping((old) =>
                        old.map((m, i) =>
                          i === index ? { ...m, to: event.target.value } : m,
                        ),
                      )
                    }
                  >
                    {workflowFor(preview.content, entry.queue).statuses.map(
                      (status) => (
                        <option key={status.key} value={status.key}>
                          {status.name}
                        </option>
                      ),
                    )}
                  </select>
                </label>
              ))}
            </fieldset>
          )}
          {error && (
            <p role="alert" className="notice danger">
              {error}
            </p>
          )}
          {notice && (
            <p role="status" className="notice success">
              {notice}
            </p>
          )}
          <div className="dialog-actions">
            <button
              className="quiet"
              type="button"
              disabled={busy}
              onClick={() => {
                setText(JSON.stringify(desk, null, 2));
                setPreview(null);
                setMapping([]);
              }}
            >
              Discard edits
            </button>
            <button type="button" disabled={busy} onClick={() => void check()}>
              Preview
            </button>
            <button
              type="button"
              className="primary"
              disabled={busy || !preview}
              onClick={() => void publish()}
            >
              {busy ? "Working…" : "Publish"}
            </button>
          </div>
        </section>
        <EmailChannelSetup actions={actions} />
        {history && history.history.length > 0 && (
          <section className="module-section" aria-label="Revision history">
            <div className="module-section-heading">
              <div>
                <h2>History</h2>
                <p>Reverting publishes the earlier content as a new revision.</p>
              </div>
            </div>
            <table className="list-table">
              <thead>
                <tr>
                  <th>Revision</th>
                  <th>Published</th>
                  <th className="actions-col">
                    <span className="sr-only">Revert</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {history.history.map((entry) => (
                  <tr key={entry.id}>
                    <td>
                      Revision {entry.revision}
                      {entry.revision === history.current?.revision && (
                        <>
                          {" "}
                          <span className="badge accent">Current</span>
                        </>
                      )}
                    </td>
                    <td>
                      <time dateTime={entry.createdAt}>
                        {formatDateTime(entry.createdAt)}
                      </time>
                    </td>
                    <td className="actions-col">
                      {entry.revision !== history.current?.revision && (
                        <button
                          className="quiet"
                          disabled={busy}
                          aria-label={`Revert to revision ${entry.revision}`}
                          onClick={() => void revert(entry.id)}
                        >
                          Revert
                        </button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        )}
      </div>
    </>
  );
}
