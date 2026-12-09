import { useEffect, useState } from "react";
import { FileText } from "@phosphor-icons/react/FileText";
import { z } from "zod";
import { DocumentRecord, DocumentSpace } from "@owneverything/contracts";
import { errorText, type ActionClient } from "@owneverything/core/web";
import { Combobox } from "@owneverything/ui";

export function DocumentPicker({
  actions,
  value,
  onChange,
  disabled = false,
}: {
  actions: ActionClient;
  value: string;
  disabled?: boolean;
  onChange: (id: string) => void;
}) {
  const [spaces, setSpaces] = useState<z.infer<typeof DocumentSpace>[]>([]),
    [space, setSpace] = useState(""),
    [docs, setDocs] = useState<z.infer<typeof DocumentRecord>[]>([]),
    [error, setError] = useState("");
  // Rehydrate a saved draft's document selection when the picker is reopened.
  useEffect(() => {
    if (!value || space) return;
    let active = true;
    void actions
      .execute("documents.document.get", { id: value })
      .then((result) => {
        if (active) setSpace(DocumentRecord.parse(result).spaceId);
      })
      .catch((e) => {
        if (active) setError(errorText(e));
      });
    return () => {
      active = false;
    };
  }, [actions, value, space]);
  useEffect(() => {
    let active = true;
    async function load() {
      const all: z.infer<typeof DocumentSpace>[] = [];
      for (;;) {
        const after = all.at(-1)?.id;
        const batch = z.array(DocumentSpace).parse(
          await actions.execute("documents.space.list", {
            limit: 100,
            ...(after ? { after } : {}),
          }),
        );
        all.push(...batch);
        if (batch.length < 100) break;
      }
      if (active) setSpaces(all);
    }
    void load().catch((e) => {
      if (active) setError(errorText(e));
    });
    return () => {
      active = false;
    };
  }, [actions]);
  useEffect(() => {
    let active = true;
    setDocs([]);
    setError("");
    if (space) {
      async function load() {
        const all: z.infer<typeof DocumentRecord>[] = [];
        for (;;) {
          const after = all.at(-1)?.id;
          const batch = z.array(DocumentRecord).parse(
            await actions.execute("documents.document.list", {
              spaceId: space,
              limit: 100,
              ...(after ? { after } : {}),
            }),
          );
          all.push(...batch);
          if (batch.length < 100) break;
        }
        if (active) setDocs(all);
      }
      void load().catch((e) => {
        if (active) setError(errorText(e));
      });
    }
    return () => {
      active = false;
    };
  }, [actions, space]);
  return (
    <fieldset className="record-fields messaging-attachment">
      <label>
        Document space
        <Combobox
          ariaLabel="Document space"
          placeholder="Choose a space"
          searchPlaceholder="Search spaces…"
          options={spaces.map((s) => ({ value: s.id, label: s.name }))}
          value={space || null}
          disabled={disabled}
          onChange={(id) => {
            setSpace(typeof id === "string" ? id : "");
            onChange("");
          }}
        />
      </label>
      <label>
        Linked document
        <Combobox
          ariaLabel="Linked document"
          placeholder="Find a document"
          searchPlaceholder="Search documents…"
          options={docs.map((d) => ({ value: d.id, label: d.title }))}
          value={value || null}
          disabled={disabled || !space}
          onChange={(id) => onChange(typeof id === "string" ? id : "")}
        />
      </label>
      {value && (
        <button
          className="quiet danger"
          type="button"
          disabled={disabled}
          onClick={() => onChange("")}
        >
          Remove document link
        </button>
      )}
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <small>
        Readers need their own access to the document. Linking it here does not
        share it.
      </small>
    </fieldset>
  );
}
/**
 * A page's text without its Markdown markers, because the preview is plain
 * text: block markers at the start of a line, then links and images (their
 * text stays), then paired emphasis and code marks. A lone `*` or `_`, and
 * one inside a word such as `snake_case`, is left as written.
 */
const plainText = (body: string) =>
  body
    .replace(/^[ \t]*(#{1,6}|>|[-*+]|\d+\.)[ \t]+(\[[ xX]\][ \t]+)?/gm, "")
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, "$1")
    .replace(/(\*\*|__|~~|`)(?=\S)(.+?)(?<=\S)\1/g, "$2")
    .replace(/(?<![\w*])([*_])(?=\S)(.+?)(?<=\S)\1(?![\w*])/g, "$2")
    .trim();

export function DocumentLink({
  actions,
  id,
}: {
  actions: ActionClient;
  id: string;
}) {
  const [open, setOpen] = useState(false),
    [doc, setDoc] = useState<
      (z.infer<typeof DocumentRecord> & { body: string }) | null
    >(null),
    [error, setError] = useState("");
  useEffect(() => {
    if (!open) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const d = DocumentRecord.extend({ body: z.string() }).parse(
          await actions.execute("documents.document.get", { id }),
        );
        if (active) {
          setDoc(d);
          setError("");
        }
      } catch {
        if (active) {
          setDoc(null);
          setError("This document is unavailable or you do not have access.");
        }
      } finally {
        if (active) timer = setTimeout(() => void load(), 3000);
      }
    }
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [open, actions, id]);
  return (
    <div className="messaging-document">
      <button
        aria-expanded={open}
        onClick={() => {
          setDoc(null);
          setError("");
          setOpen(!open);
        }}
      >
        <FileText size={14} aria-hidden="true" />
        {open ? "Close document" : "Open linked document"}
      </button>
      {open && (
        <div className="messaging-document-preview">
          {error ? (
            <p role="status">{error}</p>
          ) : doc ? (
            <>
              <strong>{doc.title}</strong>
              <p className="messaging-body">
                {doc.kind === "page"
                  ? plainText(doc.body)
                  : "This document is a file. Open Documents to download it."}
              </p>
              <small>
                Revision {doc.version} · Shown with your current access
              </small>
            </>
          ) : (
            <p role="status">Checking document access…</p>
          )}
        </div>
      )}
    </div>
  );
}
