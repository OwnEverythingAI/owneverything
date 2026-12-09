import { useEffect, useId, useRef, type ReactNode } from "react";
import type { ModulePageProps } from "@owneverything/core/web";
import { X } from "@phosphor-icons/react/X";

/**
 * A transient panel in the host's dialog, or a native dialog where the host
 * supplies none. The host panel has its own close control; the native one
 * gets a close button here.
 */
export function Dialog({
  title,
  children,
  close,
  busy = false,
  Panel = "dialog",
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  busy?: boolean;
  Panel?: ModulePageProps["Dialog"];
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const dialog = ref.current!;
    const previous = document.activeElement as HTMLElement | null;
    dialog.showModal();
    // Focus starts in the first field: a text field, or a picker's button.
    dialog.querySelector<HTMLElement>("input, textarea, form button")?.focus();
    return () => {
      dialog.close();
      previous?.focus();
    };
  }, []);
  return (
    <Panel
      aria-busy={busy}
      className="messaging-dialog"
      ref={ref}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
      onClick={(e) => {
        const rect = e.currentTarget.getBoundingClientRect();
        const outside =
          e.clientX < rect.left ||
          e.clientX > rect.right ||
          e.clientY < rect.top ||
          e.clientY > rect.bottom;
        if (e.target === e.currentTarget && outside && !busy) close();
      }}
    >
      <header>
        <h2 id={id}>{title}</h2>
        {Panel === "dialog" && (
          <button
            type="button"
            className="icon-button"
            aria-label={`Close ${title.toLowerCase()}`}
            title="Close"
            disabled={busy}
            onClick={close}
          >
            <X size={16} aria-hidden="true" />
          </button>
        )}
      </header>
      {children}
    </Panel>
  );
}
