import { createHash, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { MailAddress } from "@owneverything/contracts";
import { ActionError, type ActionRuntime } from "@owneverything/core";
import { getWorkspace } from "@owneverything/host/server";

export const INBOX_GMAIL_PUSH_ACTOR = "inbox.push";
export const MAX_GMAIL_PUSH_BYTES = 256 * 1024;

const answer = (status: number, body: object) =>
  Response.json(body, { status, headers: { "Cache-Control": "no-store" } });

const PubSubEnvelope = z.object({
  message: z.object({
    data: z.string().min(1),
    messageId: z.string().min(1).max(1000),
  }),
});

const GmailPushData = z.object({
  emailAddress: MailAddress,
  historyId: z.union([
    z.string().regex(/^\d{1,40}$/),
    z.number().int().nonnegative().transform((n) => String(n)),
  ]),
});

const NotifyPushResult = z.object({
  matched: z.number().int().nonnegative(),
  triggered: z.number().int().nonnegative(),
});

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

function extractPushTokens(request: Request): string[] {
  const tokens: string[] = [];
  const auth = request.headers.get("authorization");
  if (auth) {
    const match = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (match?.[1]) tokens.push(match[1].trim());
  }
  try {
    const url = new URL(request.url, "http://localhost");
    const token = url.searchParams.get("token");
    if (token && !tokens.includes(token)) tokens.push(token);
  } catch {
    // ignore malformed URL
  }
  return tokens;
}

function decodeBase64Json(encoded: string): unknown {
  const compact = encoded.replace(/\s+/g, "");
  if (!compact || !/^[A-Za-z0-9+/=_-]+$/.test(compact)) {
    throw new Error("Invalid base64");
  }
  const normalized = compact.replace(/-/g, "+").replace(/_/g, "/");
  if (normalized.length % 4 === 1) {
    throw new Error("Invalid base64 length");
  }
  const text = Buffer.from(normalized, "base64").toString("utf8");
  return JSON.parse(text);
}

export interface InboxGmailPushOptions {
  runtime: Pick<ActionRuntime, "execute">;
  organizationId: string;
  pushSecret?: string;
  verifyToken?: (
    token: string | null,
    request: Request,
  ) => boolean | Promise<boolean>;
}

/**
 * Authenticated Gmail Pub/Sub push notification handler for
 * `POST /api/inbox/gmail/push`.
 */
export function createInboxGmailPushHandler(
  options: InboxGmailPushOptions,
) {
  return async (request: Request): Promise<Response> => {
    if (request.method !== "POST") {
      return answer(405, { error: "POST required" });
    }

    const tokens = extractPushTokens(request);
    if (options.verifyToken) {
      let ok = false;
      const candidates = tokens.length > 0 ? tokens : [null];
      for (const candidate of candidates) {
        try {
          if (await options.verifyToken(candidate, request)) {
            ok = true;
            break;
          }
        } catch {
          // try remaining candidate tokens
        }
      }
      if (!ok) {
        return answer(401, { error: "Unauthorized" });
      }
    } else {
      const secret = options.pushSecret?.trim();
      if (!secret) {
        return answer(503, { error: "Gmail push endpoint is not configured" });
      }
      if (!tokens.some((token) => constantTimeTokenMatch(token, secret))) {
        return answer(401, { error: "Unauthorized" });
      }
    }

    const declared = Number(request.headers.get("content-length") ?? "0");
    if (Number.isFinite(declared) && declared > MAX_GMAIL_PUSH_BYTES) {
      return answer(413, { error: "Request too large" });
    }

    let raw: Buffer;
    const reader = request.body?.getReader();
    if (!reader) {
      raw = Buffer.alloc(0);
    } else {
      const chunks: Uint8Array[] = [];
      let size = 0;
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.length;
          if (size > MAX_GMAIL_PUSH_BYTES) {
            await reader.cancel();
            return answer(413, { error: "Request too large" });
          }
          chunks.push(part.value);
        }
      } catch {
        return answer(400, { error: "Unable to read request" });
      } finally {
        reader.releaseLock();
      }
      raw = Buffer.concat(chunks);
    }

    let body: unknown;
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      return answer(400, { error: "Invalid JSON" });
    }

    const envelope = PubSubEnvelope.safeParse(body);
    if (!envelope.success) {
      return answer(400, { error: "Invalid Pub/Sub envelope" });
    }

    let decoded: unknown;
    try {
      decoded = decodeBase64Json(envelope.data.message.data);
    } catch {
      return answer(400, { error: "Invalid Pub/Sub message data" });
    }

    const notification = GmailPushData.safeParse(decoded);
    if (!notification.success) {
      return answer(400, { error: "Invalid Gmail push payload" });
    }

    const retryKey = `inbox.gmail.push:${createHash("sha256").update(envelope.data.message.messageId).digest("hex")}`;

    try {
      const result = NotifyPushResult.parse(
        await options.runtime.execute(
          "inbox.gmail.notifyPush",
          {
            emailAddress: notification.data.emailAddress,
            historyId: notification.data.historyId,
          },
          {
            organizationId: options.organizationId,
            actor: { kind: "service", id: INBOX_GMAIL_PUSH_ACTOR },
            permissions: ["inbox:run"],
            allowedActions: ["inbox.gmail.notifyPush"],
          },
          retryKey,
        ),
      );
      return answer(200, { ok: true, ...result });
    } catch (error) {
      if (error instanceof ActionError) {
        if (error.code === "CONFLICT") {
          return answer(409, { error: error.message });
        }
        return answer(202, {
          ok: false,
          acknowledged: true,
          reason: error.code,
        });
      }
      return answer(503, { error: "Push notification could not be recorded; retry" });
    }
  };
}

export async function handleInboxGmailPush(request: Request): Promise<Response> {
  const workspace = getWorkspace();
  if (!workspace) {
    return answer(503, { error: "Workspace is not configured" });
  }
  const pushSecret =
    process.env["OWNEVERYTHING_INBOX_GMAIL_PUSH_SECRET"]?.trim();
  return createInboxGmailPushHandler({
    runtime: workspace.platform.runtime,
    organizationId: workspace.config.organizationId,
    ...(pushSecret ? { pushSecret } : {}),
  })(request);
}
