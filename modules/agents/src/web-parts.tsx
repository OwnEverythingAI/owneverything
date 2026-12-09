import { useEffect, useRef, useState, type ReactNode } from "react";
import { formatDateTime } from "@owneverything/core/web";

/** A moment in the viewer's time zone. */
export function Moment({ value }: { value: string }) {
  return <time dateTime={value}>{formatDateTime(value)}</time>;
}

/** The MCP endpoint of this installation. The origin is known only in the browser. */
export function useMcpUrl() {
  const [url, setUrl] = useState("/api/mcp");
  useEffect(() => setUrl(`${window.location.origin}/api/mcp`), []);
  return url;
}

/** Copies text and says whether it worked; the text itself stays on screen to select by hand. */
export function CopyButton({
  text,
  children,
  className,
}: {
  text: string;
  children: ReactNode;
  className?: string;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  async function copy() {
    let next: "copied" | "failed" = "failed";
    try {
      await navigator.clipboard.writeText(text);
      next = "copied";
    } catch {
      // No clipboard on an insecure origin or without permission.
    }
    setState(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 2000);
  }
  return (
    <>
      <button type="button" className={className} onClick={() => void copy()}>
        {state === "copied"
          ? "Copied"
          : state === "failed"
            ? "Copy failed"
            : children}
      </button>
      <span role="status" className="sr-only">
        {state === "copied"
          ? "Copied to the clipboard."
          : state === "failed"
            ? "Could not copy. Select the text and copy it by hand."
            : ""}
      </span>
    </>
  );
}

/**
 * A secret the server returns once. It lives in this component's props only:
 * dismissing it, leaving the view or reloading removes it for good.
 */
export function IssuedSecret({
  labelledBy,
  heading,
  children,
  secret,
  secretLabel,
  config,
  configLabel,
  done,
}: {
  labelledBy: string;
  /** The caller's heading element, carrying `labelledBy` as its id. */
  heading: ReactNode;
  children: ReactNode;
  secret: string;
  secretLabel: string;
  /** MCP client configuration that includes the secret. */
  config: string;
  configLabel: string;
  done: () => void;
}) {
  const block = useRef<HTMLElement>(null);
  // It can appear far from the button that issued it; bring it into view.
  useEffect(() => block.current?.focus(), []);
  return (
    <section
      ref={block}
      tabIndex={-1}
      className="agents-secret"
      aria-labelledby={labelledBy}
    >
      {heading}
      {children}
      <code className="agents-code" data-testid="agent-secret">
        {secret}
      </code>
      <div className="agents-actions">
        <CopyButton text={config}>{configLabel}</CopyButton>
        <CopyButton text={secret}>{secretLabel}</CopyButton>
        <button type="button" className="quiet" onClick={done}>
          I have stored it
        </button>
      </div>
    </section>
  );
}
