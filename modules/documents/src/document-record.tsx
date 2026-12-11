import { useEffect, useState } from "react";
import { z } from "zod";
import { DocumentRecord } from "@owneverything/contracts";
import { isUnavailable, type RecordPageProps } from "@owneverything/core/web";
import { BacklinkList } from "./backlinks-list.tsx";
import { PageEditor } from "./page-editor.tsx";
import { download, type Doc } from "./web-shared.ts";
import { Owen } from "@owneverything/ui";

export function DocumentRecordView({
  reference,
  actions,
  records,
  presentation,
  onUnavailable,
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
        if (cancelled) return;
        setDocument(DocumentRecord.extend({ body: z.string() }).parse(value));
        onUnavailable?.(false);
      })
      .catch((cause) => {
        if (cancelled) return;
        setError(
          cause instanceof Error ? cause.message : "Unable to load document",
        );
        // Not found or no access: the host then leaves out the sections other apps add under the message.
        if (isUnavailable(cause)) onUnavailable?.();
      });
    return () => {
      cancelled = true;
    };
  }, [actions, reference.id, records.revision, reload]);
  if (!actions)
    return <p className="module-empty">Document records require a connected workspace.</p>;
  if (!document) {
    if (!error)
      return (
        <p className="module-status" role="status">
          <Owen state="spin" className="oe-owen-inline" />
          Loading document…
        </p>
      );
    const retry = (
      <button
        type="button"
        className="quiet"
        onClick={() => setReload((value) => value + 1)}
      >
        Retry loading document
      </button>
    );
    // On its own page the message is the page's heading; in the panel the host's title is.
    return presentation === "full" ? (
      <div className="empty-state page-message" role="alert">
        <h1>{error}</h1>
        {retry}
      </div>
    ) : (
      <div className="notice danger" role="alert">
        <span>{error}</span>
        {retry}
      </div>
    );
  }
  const related = [
    document.companyId && actions.permissions.includes("customer:read"),
    document.projectId && actions.permissions.includes("project:read"),
    document.ticketId && actions.permissions.includes("support:read"),
  ].some(Boolean);
  // On its own page the record supplies the page's heading; in the panel the host does.
  const [Title, Heading] =
    presentation === "full" ? (["h1", "h2"] as const) : (["h3", "h4"] as const);
  return (
    <article className="document-record">
      <div className="document-record-meta">
        <span>
          {document.kind === "page" ? "Page" : "File"} · revision {document.version}
        </span>
        <a
          className="text-link"
          href={`/documents?documentId=${encodeURIComponent(document.id)}`}
        >
          Open in Documents
        </a>
      </div>
      <Title>
        {document.icon && (
          <span aria-hidden="true">{document.icon} </span>
        )}
        {document.title}
      </Title>
      {document.folder && <p className="record-caption">{document.folder}</p>}
      {error && (
        <p className="notice danger" role="alert">
          {error}
        </p>
      )}
      {document.kind === "page" ? (
        <section aria-label="Read-only document content">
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
      {related && (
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
      )}
      <section className="document-record-backlinks" aria-labelledby="document-record-linked-from">
        <Heading id="document-record-linked-from">Linked from</Heading>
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
