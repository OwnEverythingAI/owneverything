import { z } from "zod";
import {
  MemoryOutboundPort,
  MemoryReplyText,
  PLUGIN_API_VERSION,
  SlackChannelId,
  SlackTeamId,
  SlackTimestamp,
  type MemoryOutbound,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";

/**
 * Injected by the composition root (ADR 0023); this adapter never reads the
 * environment. The bot token needs only the `chat:write` scope.
 */
export const SlackOutboundConfig = z.strictObject({
  teamId: SlackTeamId,
  botToken: z.string().regex(/^xoxb-[A-Za-z0-9-]{10,250}$/),
});
export type SlackOutboundConfig = z.infer<typeof SlackOutboundConfig> & {
  fetch?: typeof fetch;
  timeoutMs?: number;
};

const ENDPOINT = "https://slack.com/api/chat.postMessage";
const MAX_RESPONSE = 64 * 1024;
/** Slack error codes worth showing the owner. Anything else becomes `provider_error`. */
const KNOWN_CODES = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "msg_too_long",
  "no_text",
  "thread_not_found",
  "restricted_action",
  "restricted_action_read_only_channel",
  "restricted_action_thread_only_channel",
  "restricted_action_non_threadable_channel",
  "team_access_not_granted",
  "ekm_access_denied",
  "missing_scope",
  "not_authed",
  "invalid_auth",
  "account_inactive",
  "token_revoked",
  "token_expired",
  "ratelimited",
  "rate_limited",
  "fatal_error",
  "internal_error",
  "service_unavailable",
  "request_timeout",
  // Adapter-side outcomes.
  "invalid_request",
  "team_mismatch",
  "request_failed",
  "empty_response",
  "response_too_large",
  "invalid_response",
]);

/** A sanitized failure. `code` is from a fixed list; provider text is never echoed. */
export class SlackOutboundFailure extends Error {
  constructor(readonly code: string) {
    super(`Slack reply failed (${code})`);
    this.name = "SlackOutboundFailure";
  }
}
const fail = (code: unknown): never => {
  throw new SlackOutboundFailure(
    typeof code === "string" && KNOWN_CODES.has(code) ? code : "provider_error",
  );
};

/** Slack treats `&`, `<` and `>` as control characters; escape them so approved text posts literally. */
export function escapeSlackText(text: string) {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) return fail("empty_response");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE) {
        await reader.cancel();
        return fail("response_too_large");
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    return fail("invalid_response");
  }
}

export function slackOutbound(
  configuration: SlackOutboundConfig,
): MemoryOutbound {
  const { teamId, botToken } = SlackOutboundConfig.parse({
    teamId: configuration.teamId,
    botToken: configuration.botToken,
  });
  const fetcher = configuration.fetch ?? fetch;
  const timeoutMs = configuration.timeoutMs ?? 15_000;
  return {
    async reply(input) {
      // Only the bound Slack installation, an existing channel and thread, and bounded text.
      if (input.teamId !== teamId) fail("team_mismatch");
      const request = z
        .object({
          channel: SlackChannelId,
          threadTs: SlackTimestamp,
          text: MemoryReplyText,
        })
        .safeParse({
          channel: input.channelId,
          threadTs: input.threadTs,
          text: input.text,
        });
      if (!request.success) return fail("invalid_request");
      const { channel, threadTs } = request.data;
      const text = escapeSlackText(request.data.text);
      const timeout = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await fetcher(ENDPOINT, {
          method: "POST",
          redirect: "error",
          signal: input.signal
            ? AbortSignal.any([input.signal, timeout])
            : timeout,
          headers: {
            Authorization: `Bearer ${botToken}`,
            "Content-Type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({
            channel,
            thread_ts: threadTs,
            text,
            reply_broadcast: false,
            unfurl_links: false,
            unfurl_media: false,
          }),
        });
      } catch {
        // A lost response may still have posted; the caller records it as uncertain.
        return fail("request_failed");
      }
      if (response.status === 429) {
        await response.body?.cancel();
        return fail("ratelimited");
      }
      if (!response.ok) {
        await response.body?.cancel();
        return fail(
          response.status >= 500 ? "service_unavailable" : "provider_error",
        );
      }
      const body = z
        .object({
          ok: z.boolean(),
          error: z.string().max(200).optional(),
          channel: z.string().max(100).optional(),
          ts: z.string().max(100).optional(),
        })
        .safeParse(await boundedJson(response));
      if (!body.success) return fail("invalid_response");
      if (!body.data.ok) return fail(body.data.error);
      const ts = SlackTimestamp.safeParse(body.data.ts);
      if (body.data.channel !== channel || !ts.success)
        return fail("invalid_response");
      return { messageId: ts.data };
    },
  };
}

/**
 * Provides `memory.outbound` with Slack `chat.postMessage` in an existing
 * thread. Without configuration the port stays unprovided and no worker sends.
 */
export function slackOutboundPlugin(
  config?: SlackOutboundConfig,
): ServerPlugin {
  return {
    manifest: {
      name: "memory-slack-outbound",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: "Slack adapter for human-approved Memory thread replies.",
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [MemoryOutboundPort.key],
    },
    install({ ports }) {
      if (config)
        ports.provide(
          "memory-slack-outbound",
          MemoryOutboundPort,
          slackOutbound(config),
        );
    },
  };
}
