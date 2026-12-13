import { z } from "zod";
import { definePort } from "./ports.ts";

/**
 * Provider-neutral email (ADR 0080). One outbound port, `email.outbound`,
 * which ADR 0063 named, and one inbound message shape that a provider's
 * verified webhook is normalized into. Plain text is always required; an
 * optional HTML body may accompany it for transactional mail. No attachments.
 */

/** One mailbox address, without a display name or line breaks. */
export const EmailAddress = z
  .email()
  .max(254)
  .refine((value) => !/[\r\n]/.test(value), "Use one address on one line");
/** An RFC 5322 Message-ID or a provider's own message ID. */
export const MessageId = z
  .string()
  .min(1)
  .max(998)
  .regex(/^[^\r\n]+$/, "Use a single line");
/** An adapter's short name, such as `agentmail`. */
export const EmailProviderId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

/** One message to send. The consumer has already decided every field. */
export const OutboundEmail = z.strictObject({
  /** The provider-side sending identity: an inbox or sender ID. */
  from: z.string().min(1).max(320),
  to: EmailAddress,
  subject: z.string().max(998).regex(/^[^\r\n]*$/, "Use a single line"),
  text: z.string().min(1).max(20000),
  /** Optional HTML body for transactional mail; adapters that only send plain text may ignore it. */
  html: z.string().max(100000).optional(),
  /** The Message-ID this answers, for the `In-Reply-To` header. */
  inReplyTo: MessageId.nullable(),
  /** Earlier Message-IDs in the conversation, oldest first. */
  references: z.array(MessageId).max(50),
  /**
   * The provider's own ID of the message this answers, when the same provider
   * holds it. An adapter that can reply in a thread uses it.
   */
  replyToProviderMessageId: MessageId.nullable(),
  /**
   * The consumer's stable ID for this send. An adapter passes it on where the
   * provider can use it. It is evidence for a person reconciling an uncertain
   * send, never a promise that the provider deduplicates.
   */
  idempotencyKey: z.string().min(1).max(200),
  /** Optional RFC 8058 unsubscribe headers for broadcast or transactional mail. */
  headers: z
    .strictObject({
      "List-Unsubscribe": z
        .string()
        .max(1000)
        .regex(/^[^\r\n]*$/, "Use a single line")
        .optional(),
      "List-Unsubscribe-Post": z.literal("List-Unsubscribe=One-Click").optional(),
    })
    .optional(),
});
export type OutboundEmail = z.infer<typeof OutboundEmail>;

/** What the provider says it accepted. Consumers validate it as untrusted. */
export const EmailSendReceipt = z.object({
  providerMessageId: MessageId,
  /** The `Message-ID` header of the sent message, when the provider reports it. */
  internetMessageId: MessageId.nullable(),
  providerThreadId: z.string().min(1).max(998).nullable(),
});
export type EmailSendReceipt = z.infer<typeof EmailSendReceipt>;

/**
 * `rejected` means the provider refused the request before accepting the
 * message, so nothing was sent; `code` is a short adapter-defined reason.
 */
export type EmailSendResult =
  | ({ status: "sent" } & EmailSendReceipt)
  | { status: "rejected"; code: string };

/**
 * Outbound email (ADR 0080). Send one message. Resolve `sent` with the
 * provider's IDs, or `rejected` only when the provider refused the request
 * outright. Throw on anything else (a timeout, a lost or unreadable response,
 * a server error): the caller records an uncertain outcome and never retries
 * (ADR 0036). Credentials belong to the workspace and are passed per call as a
 * key-value map (e.g. `{ apiKey }` for API-key providers); an adapter never
 * reads the environment, files or the database, and never stores or logs
 * credentials.
 */
export interface EmailOutbound {
  /** The adapter's short name. A host mounts its inbound webhook under it. */
  readonly provider: string;
  send(input: {
    credentials: Readonly<Record<string, string>>;
    message: OutboundEmail;
    signal?: AbortSignal;
  }): Promise<EmailSendResult>;
}
export const EmailOutboundPort = definePort<EmailOutbound>(
  "email.outbound",
  "experimental",
);

/**
 * One received message after a provider's webhook was verified and
 * normalized. It carries nothing provider-specific beyond opaque IDs.
 */
export const InboundEmail = z.strictObject({
  provider: EmailProviderId,
  /** The provider's ID of this message, unique per receiving inbox. Deliveries deduplicate on it. */
  providerMessageId: MessageId,
  providerThreadId: z.string().min(1).max(998).nullable(),
  /** The message's own `Message-ID` header, when known. */
  internetMessageId: MessageId.nullable(),
  inReplyTo: MessageId.nullable(),
  references: z.array(MessageId).max(100),
  /** The receiving inbox, as the provider names it. */
  inbox: z.string().min(1).max(320),
  /** The sender as received, such as `Ada Lovelace <ada@example.com>`. */
  from: z.string().max(1000),
  /** The sender's address alone; null when it could not be read. */
  fromAddress: EmailAddress.nullable(),
  to: z.array(z.string().max(1000)).max(100),
  subject: z.string().max(998),
  /** Plain text, bounded by the adapter. */
  text: z.string().max(50000),
  /** True when the adapter cut the text or the provider left the body out. */
  truncated: z.boolean(),
  hasAttachments: z.boolean(),
  /** When the message was sent, as the provider reports it. */
  sentAt: z.iso.datetime(),
});
export type InboundEmail = z.infer<typeof InboundEmail>;
