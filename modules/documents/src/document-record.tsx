import { useEffect, useState } from "react";
import { z } from "zod";
import { DocumentRecord } from "@owneverything/contracts";
import type { RecordPageProps } from "@owneverything/core/web";
import { BacklinkList } from "./backlinks-list.tsx";
import { PageEditor } from "./page-editor.tsx";
import { download, type Doc } from "./web-shared.ts";

export function DocumentRecordView({
  reference,
  actions,
  records,
  embedRenderer,
  recordMentions,
}: RecordPageProps) {
  const [document, setDocument] = useState<Doc | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  useEffect(() => {
    let cancelled = false;
    setDocument(null);
    setError("");
    if (!actions) return;
    void actions
      .execute("documents.document.get", { id: reference.id })
      .then((value) => {
        if (!cancelled)
          setDocument(DocumentRecord.extend({ body: z.string() }).parse(value));
      })
      .catch((cause) => {
        if (!cancelled)
          setError(
            cause instanceof Error ? cause.message : "Unable to load document",
          );
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, records.revision, reload]);
  if (!actions) return <p>Document records require a connected workspace.</p>;
  if (!document)
    return error ? (
      <div role="alert">
        <p>{error}</p>
        <button onClick={() => setReload((value) => value + 1)}>
          Retry document load
        </button>
      </div>
    ) : (
      <p role="status">Loading document…</p>
    );
  return (
    <article className="document-record">
      <div className="document-record-meta">
        <span>
          {document.kind} · Revision {document.version}
        </span>
        <a
          className="text-link"
          href={`/documents?documentId=${encodeURIComponent(document.id)}`}
        >
          Open in Documents
        </a>
      </div>
      <h3>
        {document.icon && (
          <span aria-hidden="true">{document.icon} </span>
        )}
        {document.title}
      </h3>
      {document.folder && <p className="record-caption">{document.folder}</p>}
      {error && <p role="alert">{error}</p>}
      {document.kind === "page" ? (
        <section
          className="document-record-content"
          aria-label="Read-only document content"
        >
          <PageEditor
            key={`${document.id}:${document.version}`}
            value={document.body}
            editable={false}
            label="Document content"
            embedRenderer={embedRenderer}
            recordMentions={recordMentions}
          />
        </section>
      ) : (
        <button
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setError("");
            try {
              const file = z
                .object({ fileName: z.string(), data: z.string() })
                .parse(
                  await actions.execute("documents.file.download", {
                    id: document.id,
                    version: document.version,
                  }),
                );
              download(
                file.fileName,
                new Blob(
                  [
                    Uint8Array.from(atob(file.data), (character) =>
                      character.charCodeAt(0),
                    ),
                  ],
                  { type: "application/octet-stream" },
                ),
              );
            } catch (cause) {
              setError(
                cause instanceof Error
                  ? cause.message
                  : "Unable to download file",
              );
            } finally {
              setBusy(false);
            }
          }}
        >
          Download file
        </button>
      )}
      <div className="document-record-links">
        {document.companyId &&
          actions.permissions.includes("customer:read") && (
            <button
              onClick={() =>
                records.open({
                  module: "crm",
                  type: "company",
                  id: document.companyId!,
                })
              }
            >
              Related company
            </button>
          )}
        {document.projectId && actions.permissions.includes("project:read") && (
          <button
            onClick={() =>
              records.open({
                module: "projects",
                type: "project",
                id: document.projectId!,
              })
            }
          >
            Related project
          </button>
        )}
        {document.ticketId && actions.permissions.includes("support:read") && (
          <button
            onClick={() =>
              records.open({
                module: "support",
                type: "ticket",
                id: document.ticketId!,
              })
            }
          >
            Related ticket
          </button>
        )}
      </div>
      <section className="document-record-backlinks" aria-labelledby="document-record-linked-from">
        <h4 id="document-record-linked-from">Linked from</h4>
        <BacklinkList
          target={{ module: "documents", type: "document", ids: [document.id] }}
          actions={actions}
          records={records}
          empty="No pages you can open link here yet."
        />
      </section>
    </article>
  );
}
