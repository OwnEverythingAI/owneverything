import { useEffect, useState } from "react";
import { z } from "zod";
import { DocumentBacklinkPage } from "@owneverything/contracts";
import type {
  ActionClient,
  RecordNavigation,
  RecordPageProps,
} from "@owneverything/core/web";
import { Owen } from "@owneverything/ui";

type Backlink = z.infer<typeof DocumentBacklinkPage>["rows"][number];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 25;

function message(cause: unknown) {
  return cause instanceof Error ? cause.message : "Unable to load linked documents";
}

/**
 * Documents whose current text links to a record or document. The server
 * omits documents the reader cannot open, so nothing here is a stub.
 */
export function BacklinkList({
  target,
  actions,
  records,
  refresh = 0,
  empty,
  open,
}: {
  target: { module: string; type: string; ids: string[] };
  actions: ActionClient;
  records?: RecordNavigation | undefined;
  refresh?: number;
  empty: string;
  /** Override navigation, for example to open the page in the full editor. */
  open?: (id: string) => void;
}) {
  const [rows, setRows] = useState<Backlink[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const key = JSON.stringify(target);
  async function load(after?: string) {
    return DocumentBacklinkPage.parse(
      await actions.execute("documents.backlink.list", {
        target,
        limit: PAGE,
        ...(after ? { after } : {}),
      }),
    );
  }
  useEffect(() => {
    let cancelled = false;
    setError("");
    void load()
      .then((page) => {
        if (cancelled) return;
        setRows(page.rows);
        setCursor(page.nextCursor);
      })
      .catch((cause) => {
        if (!cancelled) setError(message(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, key, refresh, records?.revision]);
  if (error) return <p role="alert">{error}</p>;
  if (!rows) return <p role="status"><Owen state="spin" className="oe-owen-inline" />Loading linked documents…</p>;
  if (!rows.length) return <p className="record-caption">{empty}</p>;
  return (
    <div className="document-backlinks">
      <ul aria-label="Documents that link here">
        {rows.map((row) => (
          <li key={row.id}>
            <button
              type="button"
              className="record-link"
              onClick={() =>
                open
                  ? open(row.id)
                  : records?.open({ module: "documents", type: "document", id: row.id })
              }
            >
              <span>
                <strong>{row.title}</strong>
                <small className="record-caption">
                  {row.spaceName}
                  {row.folder ? ` / ${row.folder}` : ""} ·{" "}
                  {row.kind === "file" ? "File" : "Page"} · revision{" "}
                  {row.version}
                </small>
              </span>
            </button>
          </li>
        ))}
      </ul>
      {cursor && (
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            try {
              const page = await load(cursor);
              setRows((old) => [...(old ?? []), ...page.rows]);
              setCursor(page.nextCursor);
            } catch (cause) {
              setError(message(cause));
            } finally {
              setBusy(false);
            }
          }}
        >
          Load more linked documents
        </button>
      )}
    </div>
  );
}

/**
 * A "Documents" section on task, ticket, deal and company panels (ADR 0049
 * record sections). It reads only Documents' own backlink action and never
 * the target module's records.
 */
export function LinkedDocumentsSection({ reference, actions, records }: RecordPageProps) {
  const allowed = Boolean(actions?.permissions.includes("documents:read"));
  const [ids, setIds] = useState<string[] | null>(null);
  useEffect(() => {
    let cancelled = false;
    setIds(null);
    if (!actions || !allowed) return;
    const direct = [uuid.test(reference.id) ? reference.id.toLowerCase() : reference.id];
    // A task link may name the task by identifier (ADR 0046); ask Projects for
    // its UUID when it can resolve one, and list both addresses.
    if (
      reference.module === "projects" &&
      reference.type === "task" &&
      !uuid.test(reference.id) &&
      actions.permissions.includes("project:read")
    )
      void actions
        .execute("projects.task.resolve", { identifier: reference.id })
        .then((value) => z.object({ id: z.uuid() }).parse(value).id)
        .then(
          (id) => !cancelled && setIds([...direct, id]),
          () => !cancelled && setIds(direct),
        );
    else setIds(direct);
    return () => {
      cancelled = true;
    };
  }, [actions, allowed, reference.module, reference.type, reference.id]);
  if (!actions || !allowed) return null;
  if (!ids) return <p role="status"><Owen state="spin" className="oe-owen-inline" />Loading linked documents…</p>;
  return (
    <BacklinkList
      target={{ module: reference.module, type: reference.type, ids }}
      actions={actions}
      records={records}
      empty="No documents you can open link here. Paste this record's address as a link in a page to connect it."
    />
  );
}
