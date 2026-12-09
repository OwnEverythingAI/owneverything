import { useEffect, useRef, useState } from "react";
import { ChatCircle } from "@phosphor-icons/react/ChatCircle";
import { ArrowUp } from "@phosphor-icons/react/ArrowUp";
import { Minus } from "@phosphor-icons/react/Minus";
import { RecordReference } from "@owneverything/contracts";
import type { WebComposerContribution } from "@owneverything/core/web";
import { useActionClient } from "../use-action-client.ts";
import { useRecordNavigation } from "../records/workspace-records.tsx";

/** Input/presentation adapter; the contributing module owns request semantics. */
export function WorkspaceComposer({
  contribution,
}: {
  contribution: WebComposerContribution;
}) {
  const actions = useActionClient();
  const records = useRecordNavigation();
  const [expanded, setExpanded] = useState(false);
  const [body, setBody] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const pending = useRef<{ body: string; key: string } | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (expanded) input.current?.focus();
  }, [expanded]);
  if (
    !actions ||
    !records ||
    !actions.permissions.includes(contribution.permission)
  )
    return null;
  function minimize() {
    setExpanded(false);
    requestAnimationFrame(() => trigger.current?.focus());
  }
  async function submit() {
    const text = body.trim();
    if (!text || busy || !actions || !records) return;
    if (pending.current?.body !== text)
      pending.current = { body: text, key: crypto.randomUUID() };
    setBusy(true);
    setError("");
    try {
      const reference = RecordReference.parse(
        await contribution.submit({
          body: text,
          idempotencyKey: pending.current.key,
          actions,
        }),
      );
      records.changed();
      records.open(reference);
      setBody("");
      setExpanded(false);
      pending.current = null;
    } catch (cause) {
      setError(
        cause instanceof Error ? cause.message : "Unable to save this request",
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <aside
      className={`workspace-composer${expanded ? " is-expanded" : ""}`}
      aria-label="Workspace composer"
    >
      {!expanded ? (
        <button
          ref={trigger}
          className="workspace-composer-trigger"
          onClick={() => setExpanded(true)}
        >
          <ChatCircle size={17} />
          <span>
            {body ? "Continue your request…" : contribution.placeholder}
          </span>
        </button>
      ) : (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void submit();
          }}
        >
          <div className="workspace-composer-heading">
            <strong>{contribution.title}</strong>
            <button
              type="button"
              className="icon-button"
              aria-label="Minimize composer"
              title="Minimize"
              disabled={busy}
              onClick={minimize}
            >
              <Minus size={16} />
            </button>
          </div>
          <textarea
            ref={input}
            aria-label="Workspace request"
            placeholder={contribution.placeholder}
            maxLength={8000}
            rows={3}
            value={body}
            disabled={busy}
            onChange={(event) => setBody(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && !busy) {
                event.preventDefault();
                minimize();
              }
              if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <div className="workspace-composer-footer">
            <span>Save a request, then review its next step.</span>
            <button
              className="primary"
              disabled={busy || !body.trim()}
              aria-label="Save workspace request"
            >
              <ArrowUp size={16} />
              {busy ? "Saving…" : "Save request"}
            </button>
          </div>
        </form>
      )}
    </aside>
  );
}
