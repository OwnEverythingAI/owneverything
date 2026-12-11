import { lazy, Suspense, useState } from "react";
import { needsSourceEditor } from "./markdown-content.ts";
import type { PageEditorProps } from "./page-editor.tsx";
import "./page-editor.css";
import { Owen } from "@owneverything/ui";

// Loading the document engine should not slow down CRM, Projects, or the shell.
const RichTextEditor = lazy(() =>
  import("./rich-text-editor.tsx").then((module) => ({
    default: module.RichTextEditor,
  })),
);

export function PageEditor(props: PageEditorProps) {
  const [source, setSource] = useState(() => needsSourceEditor(props.value));
  const unsupported = needsSourceEditor(props.value);
  const editable = props.editable ?? true;
  return (
    <div className="page-editor-surface">
      {editable && (
        <div className="page-mode-switch">
          <button
            type="button"
            aria-pressed={source}
            disabled={unsupported}
            onClick={() => setSource(!source)}
          >
            {source ? "Rich text" : "Markdown source"}
          </button>
        </div>
      )}
      {source ? (
        <>
          {unsupported && (
            <p className="page-source-note">
              This page uses HTML, remote images, or heading levels 4–6. Edit
              its Markdown source to preserve that content. HTML and remote
              images are not rendered.
            </p>
          )}
          <textarea
            className="page-source"
            aria-label={props.label ?? "Document content"}
            value={props.value}
            readOnly={!editable}
            rows={14}
            onChange={(e) => props.onChange?.(e.target.value)}
          />
        </>
      ) : (
        <Suspense
          fallback={<p className="page-editor-loading"><Owen state="spin" className="oe-owen-inline" />Loading editor…</p>}
        >
          <RichTextEditor {...props} />
        </Suspense>
      )}
    </div>
  );
}
