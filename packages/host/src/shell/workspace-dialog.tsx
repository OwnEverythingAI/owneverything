import {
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
          aria-label={expanded ? "Collapse panel" : "Expand panel"}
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
          aria-label="Close panel"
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
