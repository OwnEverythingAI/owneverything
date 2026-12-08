import { useEffect, useState } from "react";
import { z } from "zod";
import { DocumentRecord, DocumentSpace } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { Picker } from "./controls.tsx";
import { errorText } from "./web-shared.ts";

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
    <div className="messaging-attachment">
      <Picker
        label="Document space"
        options={spaces}
        value={space ? [space] : []}
        disabled={disabled}
        onChange={(ids) => {
          setSpace(ids[0] ?? "");
          onChange("");
        }}
        placeholder="Choose a space"
      />
      <Picker
        label="Linked document"
        options={docs.map((d) => ({ id: d.id, name: d.title }))}
        value={value ? [value] : []}
        disabled={disabled || !space}
        onChange={(ids) => onChange(ids[0] ?? "")}
        placeholder="Find a document"
      />
      {value && (
        <button className="danger" type="button" disabled={disabled} onClick={() => onChange("")}>
          Remove document link
        </button>
      )}
      {error && <p role="alert">{error}</p>}
      <small>
        Readers need their own document access. Sharing this link does not grant
        it.
      </small>
    </div>
  );
}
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
        onClick={() => {
          setDoc(null);
          setError("");
          setOpen(!open);
        }}
      >
        {open ? "Close document" : "Open linked document"}
      </button>
      {open && (
        <div>
          {error ? (
            <p role="status">{error}</p>
          ) : doc ? (
            <>
              <strong>{doc.title}</strong>
              <p className="messaging-body">
                {doc.kind === "page"
                  ? doc.body
                  : "File · Open Documents to download this file."}
              </p>
              <small>
                Revision {doc.version} · Current document access checked
              </small>
            </>
          ) : (
            <p>Checking document access…</p>
          )}
        </div>
      )}
    </div>
  );
}
