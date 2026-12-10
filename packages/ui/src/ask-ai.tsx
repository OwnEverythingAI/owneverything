import { Sparkle } from "@phosphor-icons/react/Sparkle";
import {
  createContext,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";

/** Whether the member's own AI client can reach this workspace. */
export interface AskAiConnection {
  connected: boolean;
  /** Where a member connects an AI client. It opens in a new tab. */
  href: string;
}

const Connection = createContext<AskAiConnection | undefined>(undefined);

/**
 * Tells every `AskAi` below it whether the member has an AI client connected.
 * The host mounts one around the workspace, so a page only renders the block.
 * Leave `connection` undefined while it is unknown.
 */
export function AskAiProvider({
  connection,
  children,
}: {
  connection: AskAiConnection | undefined;
  children: ReactNode;
}) {
  return <Connection.Provider value={connection}>{children}</Connection.Provider>;
}

export interface AskAiProps {
  /** Names the block, such as "Ask your AI to build it". */
  title: string;
  /** What the AI does with the prompt and what the member sees afterwards. Left out of a compact block. */
  description?: ReactNode | undefined;
  /** Labels the request field, such as "What should it do?". */
  label: string;
  placeholder?: string | undefined;
  /** Requests to start from. Choosing one fills the request field. Left out of a compact block. */
  examples?: readonly string[] | undefined;
  /**
   * The whole prompt for what the member typed. It must also read well for an
   * empty request, for example by telling the AI to ask.
   */
  prompt(request: string): string;
  /** Said once the prompt is on the clipboard: where to paste it and what happens next. */
  copiedHint?: ReactNode | undefined;
  /**
   * One line of field and button, for the top of a short form. The full block
   * suits an empty page or a form whose fields need explaining.
   */
  compact?: boolean | undefined;
  /** Overrides what the host's `AskAiProvider` says. */
  connection?: AskAiConnection | undefined;
  className?: string | undefined;
}

/**
 * The agent-first way to do something (ADR 0074): the member says what they
 * want, copies a prompt that names the right tools, and pastes it into their
 * own AI client. The block calls no model and sends nothing anywhere.
 *
 * It only ever copies text, so it works before an AI client is connected; the
 * connection line then says where to connect one.
 */
export function AskAi({
  title,
  description,
  label,
  placeholder,
  examples = [],
  prompt,
  copiedHint,
  compact = false,
  connection: given,
  className,
}: AskAiProps) {
  const id = useId();
  const provided = useContext(Connection);
  const connection = given ?? provided;
  const [request, setRequest] = useState("");
  /** The last copy of the current request; typing a new request clears it. */
  const [copy, setCopy] = useState<"idle" | "copied" | "failed">("idle");
  /** The button says "Copied" briefly. What to do next stays until the request changes. */
  const [flash, setFlash] = useState(false);
  const [shown, setShown] = useState(false);
  const field = useRef<HTMLTextAreaElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const text = prompt(request);

  async function copyPrompt() {
    let next: "copied" | "failed" = "failed";
    try {
      await navigator.clipboard.writeText(text);
      next = "copied";
    } catch {
      // No clipboard on an insecure origin or without permission.
    }
    setCopy(next);
    setFlash(next === "copied");
    // The prompt is the fallback: show it so it can be selected by hand.
    if (next === "failed") setShown(true);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setFlash(false), 2000);
  }

  const requestField = (
    <textarea
      ref={field}
      id={`${id}-request`}
      rows={compact ? 1 : 2}
      maxLength={1000}
      placeholder={placeholder}
      value={request}
      onChange={(event) => {
        setRequest(event.target.value);
        setCopy("idle");
      }}
    />
  );
  const copyButton = (
    <button type="button" className="primary" onClick={() => void copyPrompt()}>
      {flash ? "Copied" : "Copy prompt"}
    </button>
  );
  const connectLink = connection && !connection.connected && (
    <>
      Your AI is not connected yet.{" "}
      <a
        href={connection.href}
        target="_blank"
        rel="noreferrer"
        className="text-link"
      >
        Connect your AI
      </a>
    </>
  );
  const status = (
    <p role="status" className="oe-ask-ai-status">
      {copy === "copied"
        ? (copiedHint ?? "Copied. Paste it into your AI client.")
        : copy === "failed"
          ? "Could not copy. Select the prompt below and copy it by hand."
          : ""}
    </p>
  );
  const classes = ["oe-ask-ai", compact ? "oe-ask-ai-compact" : "", className ?? ""]
    .filter(Boolean)
    .join(" ");

  if (compact)
    return (
      <section className={classes} aria-labelledby={`${id}-title`}>
        <h3 id={`${id}-title`} className="oe-ask-ai-title">
          <Sparkle size={14} weight="fill" aria-hidden="true" />
          {title}
        </h3>
        <label className="sr-only" htmlFor={`${id}-request`}>
          {label}
        </label>
        <div className="oe-ask-ai-line">
          {requestField}
          {copyButton}
        </div>
        {connectLink && <p className="oe-ask-ai-connection">{connectLink}</p>}
        {status}
        {/* Shown only as the fallback when the clipboard is unavailable. */}
        {shown && <pre className="oe-ask-ai-fallback">{text}</pre>}
      </section>
    );

  return (
    <section className={classes} aria-labelledby={`${id}-title`}>
      <h3 id={`${id}-title`} className="oe-ask-ai-title">
        <Sparkle size={16} weight="fill" aria-hidden="true" />
        {title}
      </h3>
      {description && <p className="oe-ask-ai-description">{description}</p>}
      <label className="oe-ask-ai-request" htmlFor={`${id}-request`}>
        {label}
      </label>
      {requestField}
      {examples.length > 0 && (
        <ul className="oe-ask-ai-examples" aria-label="Examples">
          {examples.map((example) => (
            <li key={example}>
              <button
                type="button"
                aria-pressed={request === example}
                onClick={() => {
                  setRequest(example);
                  setCopy("idle");
                  field.current?.focus();
                }}
              >
                {example}
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="oe-ask-ai-actions">
        {copyButton}
        {connection && (
          <p className="oe-ask-ai-connection">
            {connection.connected ? (
              <>
                <span className="oe-ask-ai-dot" aria-hidden="true" />
                Your AI is connected to this workspace.
              </>
            ) : (
              connectLink
            )}
          </p>
        )}
      </div>
      {status}
      <details
        className="oe-ask-ai-prompt"
        open={shown}
        onToggle={(event) => setShown(event.currentTarget.open)}
      >
        <summary>Show the prompt</summary>
        <pre>{text}</pre>
      </details>
    </section>
  );
}
