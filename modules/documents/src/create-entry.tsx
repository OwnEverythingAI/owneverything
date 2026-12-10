import { useRef, useState } from "react";
import type { z } from "zod";
import {
  DOCUMENT_BODY_MAX_LENGTH,
  DocumentRecord,
} from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import { AskAi } from "@owneverything/ui";
import { pageExamples, writePagePrompt } from "./ask-ai.ts";
import { type Run, fields, fileContent } from "./web-shared.ts";
import { PageEditor } from "./page-editor.tsx";
import { Links } from "./links.tsx";
export function CreateEntry({
  actions,
  templates,
  startFromTemplate,
  spaceId,
  busy,
  run,
  created,
  cancel,
}: {
  actions: ActionClient;
  templates: z.infer<typeof DocumentRecord>[];
  startFromTemplate: boolean;
  spaceId: string;
  busy: boolean;
  run: Run;
  created: (id: string) => Promise<void>;
  cancel: () => void;
}) {
  const [kind, setKind] = useState("page");
  const [templateId, setTemplateId] = useState(
    startFromTemplate ? (templates[0]?.id ?? "") : "",
  );
  const fromTemplate = kind === "page" && templateId !== "";
  const [body, setBody] = useState("");
  const [draft, setDraft] = useState(0);
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  return (
    <div className="document-create-entry">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (busy) return;
          const form = e.currentTarget,
            f = new FormData(form);
          void run(async () => {
            const file = f.get("file");
            if (kind === "file" && (!(file instanceof File) || !file.name))
              throw new Error("Choose a file");
            const input = {
              ...fields(f),
              spaceId,
              ...(kind === "file"
                ? { file: await fileContent(file as File) }
                : fromTemplate
                  ? { templateId }
                  : { body, template: f.get("template") === "on" }),
            };
            const fingerprint = JSON.stringify({ kind, input });
            if (pending.current?.fingerprint !== fingerprint)
              pending.current = { fingerprint, key: crypto.randomUUID() };
            const d = DocumentRecord.parse(
              await actions.execute(
                kind === "file"
                  ? "documents.file.create"
                  : "documents.document.create",
                input,
                pending.current.key,
              ),
            );
            await created(d.id);
            form.reset();
            setBody("");
            setDraft((n) => n + 1);
            pending.current = null;
          });
        }}
      >
        <AskAi
          compact
          title="Ask your AI to write it"
          label="Describe the page"
          placeholder={pageExamples[0]}
          prompt={writePagePrompt.render}
          copiedHint="Copied. Paste it into your AI client. The page appears in its space."
        />
        <fieldset className="record-fields" disabled={busy}>
          <div className="document-form-row">
            <label>
              Type
              <select
                aria-label="Type"
                value={kind}
                onChange={(e) => setKind(e.target.value)}
              >
                <option value="page">Page</option>
                <option value="file">File</option>
              </select>
            </label>
            <label>
              Title
              <input name="title" required maxLength={200} />
            </label>
            <label>
              Folder
              <input
                name="folder"
                maxLength={200}
                placeholder="e.g. Onboarding"
              />
            </label>
          </div>
          {kind === "page" && templates.length > 0 && (
            <label>
              Start from
              <select
                aria-label="Start from"
                value={templateId}
                onChange={(e) => setTemplateId(e.target.value)}
              >
                <option value="">Blank page</option>
                {templates.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.title}
                  </option>
                ))}
              </select>
            </label>
          )}
          {kind === "file" ? (
            <label>
              File · up to 5 MiB
              <input name="file" type="file" required />
            </label>
          ) : fromTemplate ? (
            <p className="record-caption document-template-note">
              The page starts with the template's current text.{" "}
              <code>{"{{title}}"}</code>, <code>{"{{date}}"}</code> and{" "}
              <code>{"{{author}}"}</code> are filled in once, when you create
              it; later edits to the template do not change this page.
            </p>
          ) : (
            <PageEditor
              key={draft}
              value={body}
              onChange={setBody}
              editable={!busy}
              label="Page content"
            />
          )}
          {kind === "page" && !fromTemplate && (
            <label className="document-template-flag">
              <input type="checkbox" name="template" />
              Offer this page under New from template in this space
            </label>
          )}
          {kind === "page" && !fromTemplate && body.length > DOCUMENT_BODY_MAX_LENGTH && (
            <p role="alert" className="form-error">
              Shorten this page to 500,000 characters before creating it.
            </p>
          )}
          <Links actions={actions} />
        </fieldset>
        <div className="dialog-actions">
          <button type="button" className="quiet" disabled={busy} onClick={cancel}>
            Cancel
          </button>
          <button
            className="primary"
            aria-disabled={busy}
            disabled={kind === "page" && !fromTemplate && body.length > DOCUMENT_BODY_MAX_LENGTH}
          >
            {kind === "file" ? "Upload file" : fromTemplate ? "Create from template" : "Create page"}
          </button>
        </div>
      </form>
    </div>
  );
}
