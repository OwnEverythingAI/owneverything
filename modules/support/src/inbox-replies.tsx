import { useEffect, useRef, useState } from "react";
import { z } from "zod";
import { errorText, type RecordPageProps } from "@owneverything/core/web";
import { InboxResult, InboxThreadDetail } from "@owneverything/contracts";
import { CannedReplyPicker, missingText } from "./canned-replies-web.tsx";
import { retryKey } from "./web-data.ts";
import { Owen } from "@owneverything/ui";

type Detail = z.infer<typeof InboxThreadDetail>;
/** The bare address from a `Name <address>` header value. */
export function replyAddress(from: string) {
  const match = /<([^<>\s]+@[^<>\s]+)>/.exec(from);
  return (match?.[1] ?? from).trim();
}

/**
 * A section on Inbox conversation panels (ADR 0049 record sections): render a
 * canned reply for the linked ticket and save it through Inbox's own public
 * `inbox.reply.save` action as an unapproved draft. Nothing is sent.
 */
export function InboxCannedReplies({
  reference,
  actions,
  onChanged,
}: RecordPageProps) {
  const [detail, setDetail] = useState<Detail | null>(null);
  const [to, setTo] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const pending = useRef<{ fingerprint: string; key: string } | null>(null);
  const allowed = Boolean(
    actions?.permissions.includes("support:read") &&
      actions.permissions.includes("inbox:send"),
  );
  useEffect(() => {
    if (!actions || !allowed) return;
    let cancelled = false;
    void actions
      .execute("inbox.thread.get", { id: reference.id })
      .then((result) => {
        if (cancelled) return;
        const parsed = InboxThreadDetail.parse(result);
        setDetail(parsed);
        const inbound = [...parsed.messages]
          .reverse()
          .find((message) => message.direction === "inbound" && !message.deleted);
        setTo(inbound ? replyAddress(inbound.from) : "");
      })
      .catch((cause) => {
        if (!cancelled) setError(errorText(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [actions, allowed, reference.id]);
  if (!actions || !allowed) return null;
  async function save(body: string, missing: readonly string[]) {
    if (!actions || !detail) return;
    const input = { threadId: detail.thread.id, to: to.trim(), body };
    setBusy(true);
    setError("");
    setNotice("");
    try {
      InboxResult.parse(
        await actions.execute(
          "inbox.reply.save",
          input,
          retryKey(pending, input),
        ),
      );
      pending.current = null;
      setNotice(
        `Saved as an unapproved reply draft for review above. Nothing was sent. ${missingText(missing)}`.trim(),
      );
      onChanged();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="support-inbox-replies">
      {!detail ? (
        !error && (
          <p role="status" className="module-status">
            <Owen state="spin" className="oe-owen-inline" />
            Loading conversation…
          </p>
        )
      ) : (
        <>
          <p className="record-caption">
            {detail.thread.ticketId
              ? "Placeholders use the linked Support ticket."
              : "No Support ticket is linked, so {{ticket}} and {{customer}} stay as written."}
          </p>
          <fieldset className="record-fields">
            <label>
              Recipient
              <input
                aria-label="Canned reply recipient"
                type="email"
                value={to}
                maxLength={254}
                disabled={busy}
                onChange={(event) => setTo(event.target.value)}
              />
            </label>
          </fieldset>
          <CannedReplyPicker
            actions={actions}
            ticketId={detail.thread.ticketId}
            disabled={busy || !to.trim()}
            insertLabel="Save as reply draft"
            onInsert={save}
          />
        </>
      )}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="notice success">
          {notice}
        </p>
      )}
    </div>
  );
}
