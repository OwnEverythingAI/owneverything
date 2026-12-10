import {
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ComponentPropsWithRef,
} from "react";
import { ArrowsOutSimple } from "@phosphor-icons/react/ArrowsOutSimple";
import { ArrowsInSimple } from "@phosphor-icons/react/ArrowsInSimple";
import { X } from "@phosphor-icons/react/X";

/** Native-dialog presentation adapter. Form lifecycle and cancellation belong to the module. */
export function WorkspaceDialog({
  ref,
  children,
  className,
  onClose,
  onCancel,
  ...props
}: ComponentPropsWithRef<"dialog">) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [expanded, setExpanded] = useState(false);
  useImperativeHandle(ref, () => dialog.current!, []);
  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    // The panel controls come first, so the browser opens a dialog with focus
    // on them. Typing should reach the form: focus moves to its first field.
    // A compact "Ask your AI" line above a short form is passed over, so the
    // form's own first field still takes what a member types.
    const observer = new MutationObserver(() => {
      if (
        !element.open ||
        !document.activeElement?.closest(".workspace-dialog-controls")
      )
        return;
      element
        .querySelector<HTMLElement>(
          '.workspace-dialog-body :is(input:not([type="hidden"]), select, textarea, .oe-combobox-trigger):not(:disabled):not(.oe-ask-ai-compact *)',
        )
        ?.focus();
    });
    observer.observe(element, { attributes: true, attributeFilter: ["open"] });
    return () => observer.disconnect();
  }, []);
  const busy = props["aria-busy"] === true || props["aria-busy"] === "true";
  function requestClose() {
    const element = dialog.current;
    if (!element || busy) return;
    // This also supports modules whose onCancel closes their own controlled view.
    if (element.dispatchEvent(new Event("cancel", { cancelable: true })))
      element.close();
  }
  return (
    <dialog
      {...props}
      ref={dialog}
      className={`workspace-dialog${expanded ? " expanded" : ""}${className ? ` ${className}` : ""}`}
      onCancel={(event) => {
        if (busy) event.preventDefault();
        onCancel?.(event);
      }}
      onClose={(event) => {
        setExpanded(false);
        onClose?.(event);
      }}
    >
      <div
        className="workspace-dialog-controls"
        role="group"
        aria-label="Panel controls"
      >
        <button
          type="button"
          className="icon-button"
          data-panel-expand=""
          aria-label={expanded ? "Collapse panel" : "Expand panel"}
          title={expanded ? "Collapse" : "Expand"}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? (
            <ArrowsInSimple size={17} />
          ) : (
            <ArrowsOutSimple size={17} />
          )}
        </button>
        <button
          type="button"
          className="icon-button"
          aria-label="Close panel"
          title="Close"
          disabled={busy}
          onClick={requestClose}
        >
          <X size={18} />
        </button>
      </div>
      <div className="workspace-dialog-body">{children}</div>
    </dialog>
  );
}
