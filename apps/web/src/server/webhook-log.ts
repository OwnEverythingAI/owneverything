export interface WebhookValidationIssue {
  readonly path: string;
  readonly code: string;
}

export interface WebhookConsumerOutcomeLog {
  readonly consumer: string;
  readonly outcome: string;
}

export interface EmailWebhookLogEntry {
  readonly time: string;
  readonly event: "webhook.email";
  readonly route: "inbox" | "email-connection" | "outbound" | "support";
  readonly organizationId: string;
  readonly provider?: string;
  readonly status: number;
  readonly outcome: string;
  readonly eventType?: string;
  readonly consumers?: readonly WebhookConsumerOutcomeLog[];
  readonly issues?: readonly WebhookValidationIssue[];
}

export type EmailWebhookLogger = (entry: EmailWebhookLogEntry) => void;

const KNOWN_WEBHOOK_EVENT_TYPES = new Set([
  "message.received",
  "message.received.spam",
  "message.received.blocked",
  "message.received.unauthenticated",
  "message.sent",
  "message.delivered",
  "message.bounced",
  "message.complained",
  "message.rejected",
  "message.opened",
  "email.received",
  "email.bounced",
  "email.complained",
  "hard_bounce",
  "bounce",
  "complaint",
]);

/** Maps untrusted webhook event names to an explicit allowlist or `"unknown"`. */
export function sanitizeWebhookEventType(
  raw: string | null | undefined,
): string | undefined {
  if (!raw) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (!normalized) return undefined;
  return KNOWN_WEBHOOK_EVENT_TYPES.has(normalized) ? normalized : "unknown";
}

/**
 * Emits one sanitized JSON line for email webhook deliveries. Never logs
 * secrets, signatures, sender addresses, subjects, or raw bodies.
 */
export const defaultEmailWebhookLogger: EmailWebhookLogger = (entry) => {
  const line = JSON.stringify(entry);
  if (entry.status >= 400) {
    console.warn(line);
  } else {
    console.info(line);
  }
};

/** Best-effort wrapper: a failing logger must never alter webhook HTTP responses. */
export function emitEmailWebhookLog(
  logger: EmailWebhookLogger,
  entry: EmailWebhookLogEntry,
): void {
  const safeEventType = sanitizeWebhookEventType(entry.eventType);
  const sanitized: EmailWebhookLogEntry = {
    ...entry,
    ...(safeEventType ? { eventType: safeEventType } : {}),
  };
  if (!safeEventType) {
    delete (sanitized as { eventType?: string }).eventType;
  }
  try {
    const result: unknown = logger(sanitized);
    if (
      result &&
      typeof (result as PromiseLike<unknown>).then === "function"
    ) {
      void Promise.resolve(result).catch(() => undefined);
    }
  } catch {
    // Logging is best-effort and must never affect delivery responses.
  }
}
