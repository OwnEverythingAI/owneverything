import { z } from "zod";
import {
  OutboundEmail,
  formatEmailFromHeader,
  type EmailOutbound,
} from "@owneverything/contracts";

/**
 * Resend (`POST /emails`) transactional adapter used by `EmailDispatchPort`
 * when a workspace configures a Resend API key on Capture or Broadcasts.
 * Plain `fetch`, no SDK. Kept out of `PortRegistry` `EmailOutboundPort` so
 * workspace mail adapters remain cleanly separated.
 */
export const RESEND_TRANSACTIONAL_PROVIDER = "resend";
const DEFAULT_BASE_URL = "https://api.resend.com";
const MAX_RESPONSE = 64 * 1024;

export interface ResendTransactionalOptions {
  baseUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** Sanitized failure; never echoes provider response text or credentials. */
export class ResendTransactionalFailure extends Error {
  readonly code: string;
  constructor(code: string) {
    super(`Resend transactional send failed (${code})`);
    this.name = "ResendTransactionalFailure";
    this.code = code;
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

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return (
    normalized === "localhost" ||
    normalized.endsWith(".localhost") ||
    normalized === "::1" ||
    /^127(?:\.\d{1,3}){3}$/.test(normalized)
  );
}

/**
 * Resolves the Resend API base URL from `OWNEVERYTHING_RESEND_API_URL`,
 * enforcing HTTPS outside loopback test/dev environments and rejecting
 * embedded URL credentials. Falls back to `https://api.resend.com`.
 */
export function resolveResendTransactionalApiUrl(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const raw = env["OWNEVERYTHING_RESEND_API_URL"]?.trim();
  if (!raw) return DEFAULT_BASE_URL;
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return DEFAULT_BASE_URL;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return DEFAULT_BASE_URL;
  }
  if (parsed.username || parsed.password || !parsed.hostname) {
    return DEFAULT_BASE_URL;
  }
  if (parsed.protocol === "http:") {
    const allowInsecure =
      env["NODE_ENV"] === "test" ||
      env["NODE_ENV"] === "development" ||
      env["OWNEVERYTHING_RESEND_ALLOW_INSECURE_HTTP"] === "1";
    if (!isLoopbackHost(parsed.hostname) || !allowInsecure) {
      return DEFAULT_BASE_URL;
    }
  }
  return parsed.toString().replace(/\/+$/, "");
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new ResendTransactionalFailure("empty_response");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE) {
        await reader.cancel();
        throw new ResendTransactionalFailure("response_too_large");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new ResendTransactionalFailure("invalid_response");
  }
}

const SendResponse = z.object({
  id: z.string().min(1).max(998),
});

export function createResendTransactionalOutbound(
  options: ResendTransactionalOptions = {},
): EmailOutbound {
  const base = new URL(options.baseUrl ?? DEFAULT_BASE_URL);
  const fetcher = options.fetch ?? fetch;
  const timeoutMs = options.timeoutMs ?? 15_000;

  return {
    provider: RESEND_TRANSACTIONAL_PROVIDER,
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
          ? {
              "List-Unsubscribe-Post":
                message.headers["List-Unsubscribe-Post"],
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
        throw new ResendTransactionalFailure("request_failed");
      }

      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        const refused = REFUSED[response.status];
        if (refused) return { status: "rejected", code: refused };
        throw new ResendTransactionalFailure(
          response.status >= 500 ? "provider_unavailable" : "provider_error",
        );
      }

      const parsedBody = SendResponse.safeParse(await boundedJson(response));
      if (!parsedBody.success) {
        throw new ResendTransactionalFailure("invalid_response");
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
