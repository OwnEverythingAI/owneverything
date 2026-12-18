import { z } from "zod";
import {
  BulkEmailMessage,
  EmailBulkPort,
  PLUGIN_API_VERSION,
  formatEmailFromHeader,
  type BulkRecipientOutcome,
  type EmailBulk,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";

/**
 * Resend Batch API (https://resend.com/docs/api-reference/emails/send-batch-emails)
 * adapter implementing `EmailBulkPort` for Broadcasts. Plain `fetch`, no SDK.
 */
export const RESEND_BULK_PROVIDER = "resend";
const DEFAULT_BASE_URL = "https://api.resend.com";
const MAX_RESPONSE = 64 * 1024;

export interface ResendBulkOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Sanitized failure; never echoes provider response text or credentials. */
export class ResendBulkFailure extends Error {
  constructor(readonly code: string) {
    super(`Resend bulk send failed (${code})`);
    this.name = "ResendBulkFailure";
  }
}

const REFUSED: Record<number, string> = {
  400: "validation_error",
  401: "unauthorized",
  403: "message_rejected",
  404: "not_found",
  422: "validation_error",
  429: "rate_limited",
};

const isInternetMessageId = (value: string) =>
  /^<[^<>\s]+@[^<>\s]+>$/.test(value);

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new ResendBulkFailure("empty_response");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE) {
        await reader.cancel();
        throw new ResendBulkFailure("response_too_large");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new ResendBulkFailure("invalid_response");
  }
}

const BatchResponse = z.object({
  data: z.array(z.unknown()),
});

const BatchItem = z.object({
  id: z.string().min(1).max(998),
});

export function createResendEmailBulk(
  options: ResendBulkOptions = {},
): EmailBulk {
  const base = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  return {
    provider: RESEND_BULK_PROVIDER,
    async sendBatch(input) {
      const apiKey = input.credentials["apiKey"];
      const parsed = BulkEmailMessage.safeParse(input.message);
      if (!parsed.success || !apiKey || /[\r\n]/.test(apiKey)) {
        return {
          results: input.message.recipients.map((r) => ({
            to: r.to,
            idempotencyKey: r.idempotencyKey,
            status: "rejected" as const,
            code: "invalid_request",
          })),
        };
      }
      const message = parsed.data;
      const payload = message.recipients.map((recipient) => {
        const headers: Record<string, string> = {
          ...(recipient.headers?.["List-Unsubscribe"]
            ? { "List-Unsubscribe": recipient.headers["List-Unsubscribe"] }
            : {}),
          ...(recipient.headers?.["List-Unsubscribe-Post"]
            ? {
                "List-Unsubscribe-Post":
                  recipient.headers["List-Unsubscribe-Post"],
              }
            : {}),
        };
        const textBody = recipient.text ?? message.text;
        const htmlBody = recipient.html ?? message.html;
        return {
          from: formatEmailFromHeader(message.from, message.fromName),
          to: [recipient.to],
          subject: message.subject,
          text: textBody,
          ...(htmlBody ? { html: htmlBody } : {}),
          ...(message.replyTo ? { reply_to: message.replyTo } : {}),
          ...(Object.keys(headers).length > 0 ? { headers } : {}),
        };
      });

      const allStatus = (
        status: "rejected" | "uncertain",
        code: string,
      ): { results: BulkRecipientOutcome[] } => ({
        results: message.recipients.map((r) => ({
          to: r.to,
          idempotencyKey: r.idempotencyKey,
          status,
          code,
        })),
      });

      const timeout = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await fetcher(new URL("/emails/batch", base), {
          method: "POST",
          redirect: "error",
          signal: input.signal
            ? AbortSignal.any([input.signal, timeout])
            : timeout,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "Idempotency-Key": message.batchIdempotencyKey,
          },
          body: JSON.stringify(payload),
        });
      } catch {
        return allStatus("uncertain", "request_failed");
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const refused = REFUSED[response.status];
        if (refused) {
          return allStatus("rejected", refused);
        }
        return allStatus(
          "uncertain",
          response.status >= 500 ? "provider_unavailable" : "provider_error",
        );
      }

      let rawJson: unknown;
      try {
        rawJson = await boundedJson(response);
      } catch (error) {
        const code =
          error instanceof ResendBulkFailure ? error.code : "invalid_response";
        return allStatus("uncertain", code);
      }

      const parsedBody = BatchResponse.safeParse(rawJson);
      if (!parsedBody.success) {
        return allStatus("uncertain", "invalid_response");
      }

      if (parsedBody.data.data.length !== message.recipients.length) {
        return allStatus("uncertain", "mismatched_batch_response");
      }

      const parsedItems = parsedBody.data.data.map((entry) =>
        BatchItem.safeParse(entry),
      );
      const ids = parsedItems
        .filter((entry): entry is { success: true; data: { id: string } } =>
          entry.success,
        )
        .map((entry) => entry.data.id);
      if (new Set(ids).size !== ids.length) {
        return allStatus("uncertain", "duplicate_batch_ids");
      }

      const results: BulkRecipientOutcome[] = message.recipients.map(
        (recipient, index) => {
          const entry = parsedItems[index];
          if (!entry?.success) {
            return {
              to: recipient.to,
              idempotencyKey: recipient.idempotencyKey,
              status: "uncertain",
              code: "missing_batch_item",
            };
          }
          return {
            to: recipient.to,
            idempotencyKey: recipient.idempotencyKey,
            status: "accepted",
            providerMessageId: entry.data.id,
            internetMessageId: isInternetMessageId(entry.data.id)
              ? entry.data.id
              : null,
          };
        },
      );

      return { results };
    },
  };
}

/** Always composed: workspaces require a registered verified `broadcast_bulk` sender to send. */
export function resendBulkEmailPlugin(
  options: ResendBulkOptions = {},
): ServerPlugin {
  return {
    manifest: {
      name: "broadcasts-resend-bulk",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description:
        "Resend Batch API adapter implementing EmailBulkPort for broadcast campaigns.",
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [EmailBulkPort.key],
    },
    install({ ports }) {
      ports.provide(
        "broadcasts-resend-bulk",
        EmailBulkPort,
        createResendEmailBulk(options),
      );
    },
  };
}
