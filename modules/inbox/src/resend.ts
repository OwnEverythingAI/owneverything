import { z } from "zod";
import {
  OutboundEmail,
  formatEmailFromHeader,
  type EmailOutbound,
} from "@owneverything/contracts";

/**
 * Resend (https://resend.com/docs/api-reference/emails/send-email) outbound
 * email adapter for Inbox. Plain `fetch`, no SDK. Kept out of `PortRegistry`
 * `EmailOutboundPort` so `agentMailPlugin` remains the single registered
 * `EmailOutboundPort` provider.
 */
export const RESEND_PROVIDER = "resend";
const DEFAULT_BASE_URL = "https://api.resend.com";
const MAX_RESPONSE = 64 * 1024;

export interface ResendOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Sanitized failure; never echoes provider response text or credentials. */
export class ResendFailure extends Error {
  constructor(readonly code: string) {
    super(`Resend send failed (${code})`);
    this.name = "ResendFailure";
  }
}

const REFUSED: Record<number, string> = {
  400: "validation_error",
  401: "unauthorized",
  403: "message_rejected",
  404: "not_found",
  422: "validation_error",
};

const isInternetMessageId = (value: string) =>
  /^<[^<>\s]+@[^<>\s]+>$/.test(value);

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new ResendFailure("empty_response");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE) {
        await reader.cancel();
        throw new ResendFailure("response_too_large");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new ResendFailure("invalid_response");
  }
}

const SendResponse = z.object({
  id: z.string().min(1).max(998),
});

export function createResendEmailOutbound(
  options: ResendOptions = {},
): EmailOutbound {
  const base = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  return {
    provider: RESEND_PROVIDER,
    async send(input) {
      const apiKey = input.credentials["apiKey"];
      const parsed = OutboundEmail.safeParse(input.message);
      if (!parsed.success || !apiKey || /[\r\n]/.test(apiKey)) {
        return { status: "rejected", code: "invalid_request" };
      }
      const message = parsed.data;
      const headers: Record<string, string> = {
        ...(message.headers?.["List-Unsubscribe"]
          ? { "List-Unsubscribe": message.headers["List-Unsubscribe"] }
          : {}),
        ...(message.headers?.["List-Unsubscribe-Post"]
          ? { "List-Unsubscribe-Post": message.headers["List-Unsubscribe-Post"] }
          : {}),
        ...(message.inReplyTo
          ? {
              "In-Reply-To": message.inReplyTo,
              References: [...message.references, message.inReplyTo]
                .filter((id, index, all) => all.indexOf(id) === index)
                .join(" "),
            }
          : {}),
      };
      const body: Record<string, unknown> = {
        from: formatEmailFromHeader(message.from, message.fromName),
        to: [message.to],
        subject: message.subject,
        text: message.text,
        ...(message.html ? { html: message.html } : {}),
        ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        ...(Object.keys(headers).length > 0 ? { headers } : {}),
      };

      const timeout = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await fetcher(new URL("/emails", base), {
          method: "POST",
          redirect: "error",
          signal: input.signal
            ? AbortSignal.any([input.signal, timeout])
            : timeout,
          headers: {
            Authorization: `Bearer ${apiKey}`,
            "Content-Type": "application/json",
            "Idempotency-Key": message.idempotencyKey,
          },
          body: JSON.stringify(body),
        });
      } catch {
        throw new ResendFailure("request_failed");
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const refused = REFUSED[response.status];
        if (refused) return { status: "rejected", code: refused };
        throw new ResendFailure(
          response.status >= 500 ? "provider_unavailable" : "provider_error",
        );
      }

      const parsedBody = SendResponse.safeParse(await boundedJson(response));
      if (!parsedBody.success) {
        throw new ResendFailure("invalid_response");
      }
      return {
        status: "sent",
        providerMessageId: parsedBody.data.id,
        internetMessageId: isInternetMessageId(parsedBody.data.id)
          ? parsedBody.data.id
          : null,
        providerThreadId: null,
      };
    },
  };
}

export const resendEmailOutbound: EmailOutbound = createResendEmailOutbound();
