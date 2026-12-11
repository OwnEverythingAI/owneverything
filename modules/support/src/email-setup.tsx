import { useEffect, useRef, useState } from "react";
import type { z } from "zod";
import {
  errorText,
  formatDateTime,
  type ActionClient,
} from "@owneverything/core/web";
import { SupportEmailStatus } from "@owneverything/contracts";

type EmailStatus = z.infer<typeof SupportEmailStatus>;

/** Adapter IDs as people know them. */
const providers: Record<string, string> = { agentmail: "AgentMail" };

/**
 * How to turn on the email channel (ADR 0080), and whether it is on. The keys
 * themselves are Support's app settings in the catalog; this panel never shows
 * or accepts a secret. The webhook URL is this workspace's own address.
 */
export function EmailChannelSetup({ actions }: { actions: ActionClient }) {
  const [status, setStatus] = useState<EmailStatus | null>(null);
  const [error, setError] = useState("");
  const [origin, setOrigin] = useState("");
  const [copied, setCopied] = useState<"" | "copied" | "failed">("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => {
    setOrigin(window.location.origin);
    return () => clearTimeout(timer.current);
  }, []);
  useEffect(() => {
    let cancelled = false;
    void actions
      .execute("support.email.status", {})
      .then((result) => {
        if (!cancelled) setStatus(SupportEmailStatus.parse(result));
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions]);
  const url = status?.provider
    ? `${origin}/api/support/email/${status.provider}`
    : "";
  async function copy() {
    let next: "copied" | "failed" = "failed";
    try {
      await navigator.clipboard.writeText(url);
      next = "copied";
    } catch {
      // No clipboard on an insecure origin or without permission.
    }
    setCopied(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setCopied(""), 2000);
  }
  const provider = status?.provider
    ? (providers[status.provider] ?? status.provider)
    : null;
  return (
    <section className="module-section" aria-labelledby="support-email-channel">
      <div className="module-section-heading">
        <div>
          <h2 id="support-email-channel">Email channel</h2>
          <p>
            Customers write to one inbox. Each message opens a ticket or joins
            the one it answers, and replies go out from the same inbox.
          </p>
        </div>
        {status && (
          // Settings being present proves nothing about the webhook: only a
          // verified delivery does.
          <span
            className={`badge${status.ready && status.lastInboundAt ? " success" : ""}`}
          >
            {!status.ready
              ? "Not set up"
              : status.lastInboundAt
                ? "Receiving mail"
                : "No mail received yet"}
          </span>
        )}
      </div>
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {!status ? (
        !error && (
          <p role="status" className="module-status">
            Loading the email channel…
          </p>
        )
      ) : !status.provider ? (
        <p className="notice">
          This installation has no mail adapter composed, so the email channel
          is unavailable. An operator adds one to the server composition.
        </p>
      ) : (
        <>
          <dl className="record-properties">
            <dt>Provider</dt>
            <dd>{provider}</dd>
            <dt>Inbox</dt>
            <dd>{status.inbox ?? "Not set"}</dd>
            <dt>Still needed</dt>
            <dd>
              {status.missing.length ? status.missing.join(", ") : "Nothing"}
            </dd>
            <dt>Last inbound mail</dt>
            <dd>
              {status.lastInboundAt ? (
                <time dateTime={status.lastInboundAt}>
                  {formatDateTime(status.lastInboundAt)}
                </time>
              ) : (
                "None yet"
              )}
            </dd>
          </dl>
          {!status.missing.length && !status.lastInboundAt && (
            <p className="notice">
              No verified delivery has arrived. Send a test email to the
              inbox. If no ticket appears, the webhook URL or the signing
              secret is wrong: the provider&apos;s delivery log shows a 401
              for a wrong secret.
            </p>
          )}
          {!status.sendAuthority && (
            <p className="notice warn">
              Inbound mail works, but replies are off: this installation has
              not given Support its role map. An operator passes it in the
              server composition.
            </p>
          )}
          <ol className="support-setup-steps">
            <li>
              In {provider}, create the inbox customers will write to and an
              API key.
            </li>
            <li>
              Open <a className="text-link" href="/catalog">the app catalog</a>,
              choose Support and fill in <strong>Email inbox</strong> and{" "}
              <strong>Email provider API key</strong>. The key is stored
              encrypted and is never shown again.
            </li>
            <li>
              In {provider}, add a webhook with this URL for the{" "}
              <code>message.received</code> event <strong>only</strong>, then
              paste its signing secret into{" "}
              <strong>Email webhook signing secret</strong>. The spam, blocked
              and unauthenticated events carry mail the provider did not
              accept as genuine; leave them unsubscribed.
            </li>
          </ol>
          <div className="support-setup-url">
            <label>
              Inbound webhook URL
              <input
                aria-label="Inbound webhook URL"
                readOnly
                value={url}
                onFocus={(event) => event.target.select()}
              />
            </label>
            <button type="button" onClick={() => void copy()}>
              {copied === "copied"
                ? "Copied"
                : copied === "failed"
                  ? "Copy failed"
                  : "Copy URL"}
            </button>
            <span role="status" className="sr-only">
              {copied === "copied"
                ? "Copied to the clipboard."
                : copied === "failed"
                  ? "Could not copy. Select the text and copy it by hand."
                  : ""}
            </span>
          </div>
          <p className="record-caption">
            Plain text only: attachments and HTML stay in the provider. The URL
            must be reachable from the internet. Changes apply at once, without
            a restart.
          </p>
        </>
      )}
    </section>
  );
}
