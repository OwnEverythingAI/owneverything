export type SaveState =
  | "idle"
  | "dirty"
  | "saving"
  | "saved"
  | "error"
  | "conflict";

export interface AutosaveIndicatorProps {
  state: SaveState;
  onRetry?: () => void;
  onReload?: () => void;
  className?: string;
  savedLabel?: string;
}

const DEFAULT_LABELS: Record<SaveState, string> = {
  idle: "All changes saved",
  dirty: "Unsaved changes",
  saving: "Saving…",
  saved: "Saved",
  error: "Save failed",
  conflict: "Conflict detected",
};

export function AutosaveIndicator({
  state,
  onRetry,
  onReload,
  className,
  savedLabel,
}: AutosaveIndicatorProps) {
  const isAlert = state === "error" || state === "conflict";
  const label =
    state === "idle" && savedLabel ? savedLabel : DEFAULT_LABELS[state];

  return (
    <div
      className={className ? `oe-autosave ${className}` : "oe-autosave"}
      data-state={state}
      role={isAlert ? "alert" : "status"}
      aria-live={isAlert ? "assertive" : "polite"}
    >
      <span>{label}</span>
      {state === "error" && onRetry && (
        <button type="button" className="oe-autosave-btn" onClick={onRetry}>
          Retry
        </button>
      )}
      {state === "conflict" && onReload && (
        <button type="button" className="oe-autosave-btn" onClick={onReload}>
          Reload
        </button>
      )}
    </div>
  );
}
