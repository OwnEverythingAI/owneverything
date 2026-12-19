import { z } from "zod";
import {
  NotificationDeliveryPort,
  PLUGIN_API_VERSION,
  type NotificationDeliveryAdapter,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";
import type { RolePermissions } from "@owneverything/core/auth";
import { slackApprovalCard } from "./slack-approvals.ts";

/** The secret key of a locally configured workspace Slack connection holding a manual bot token. */
export const SLACK_BOT_TOKEN_SECRET = "botToken";
/** The credential key resolved from an OAuth-backed Slack connection via `OAuthBrokerPort`. */
export const SLACK_OAUTH_ACCESS_TOKEN_SECRET = "accessToken";
export const SLACK_API_URL = "https://slack.com/api";

const MAX_RESPONSE = 64 * 1024;
/** Slack bot tokens (`xoxb-`) and rotating OAuth bot tokens (`xoxe.xoxb-`). */
const BotToken = z.string().regex(/^(?:xoxb-|xoxe\.xoxb-)[A-Za-z0-9-]{10,250}$/);
/** A channel (`C`, `G`), a direct message (`D`) or a member (`U`, `W`), who is reached by direct message. */
const Destination = z.string().regex(/^[CGDUW][A-Z0-9]{2,30}$/);
const SlackTs = z.string().regex(/^\d{1,12}\.\d{1,9}$/);
// https://docs.slack.dev/reference/methods/chat.postMessage (success and error responses).
const PostMessageResponse = z.object({
  ok: z.boolean(),
  error: z.string().max(200).optional(),
  channel: z.string().max(100).optional(),
  ts: z.string().max(100).optional(),
});

/** Slack error codes worth recording. Anything else becomes `provider_error`. */
const KNOWN_CODES = new Set([
  "channel_not_found",
  "not_in_channel",
  "is_archived",
  "messages_tab_disabled",
  "invalid_blocks",
  "invalid_blocks_format",
  "msg_too_long",
  "no_text",
  "restricted_action",
  "restricted_action_read_only_channel",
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
]);

/**
 * A call whose outcome is unknown: the request may have reached Slack. `code`
 * is from a fixed list; provider text is never echoed.
 */
export class SlackDeliveryUncertain extends Error {
  readonly code:
    | "request_failed"
    | "service_unavailable"
    | "unexpected_status"
    | "empty_response"
    | "response_too_large"
    | "invalid_response";

  constructor(
    code:
      | "request_failed"
      | "service_unavailable"
      | "unexpected_status"
      | "empty_response"
      | "response_too_large"
      | "invalid_response",
  ) {
    super(`Slack delivery outcome unknown (${code})`);
    this.name = "SlackDeliveryUncertain";
    this.code = code;
  }
}

export interface SlackApprovalDeliveryConfig {
  /**
   * The installation's role map. Members whose current role holds both
   * `approval:read` and `approval:manage` are sent cards directly; viewers
   * never are.
   */
  rolePermissions: RolePermissions;
  /** Absolute URL of the Approvals Inbox, for the card's "Review or edit" link. */
  inboxUrl: string;
  /**
   * Slack Web API base, without a trailing slash. Defaults to
   * `https://slack.com/api`. It must be HTTPS, or HTTP on a loopback address
   * for tests, because the bot token is sent to it.
   */
  apiUrl?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

function apiBase(raw: string | undefined): string {
  const url = new URL(raw ?? SLACK_API_URL);
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (url.protocol === "http:" && loopback))
  )
    throw new Error("Slack API URL must be HTTPS, or HTTP on a loopback address");
  return url.toString().replace(/\/$/, "");
}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new SlackDeliveryUncertain("empty_response");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_RESPONSE) {
        await reader.cancel();
        throw new SlackDeliveryUncertain("response_too_large");
      }
      parts.push(value);
    }
  } catch (error) {
    if (error instanceof SlackDeliveryUncertain) throw error;
    throw new SlackDeliveryUncertain("request_failed");
  } finally {
    reader.releaseLock();
  }
  try {
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } catch {
    throw new SlackDeliveryUncertain("invalid_response");
  }
}

/** Roles that may resolve approvals under this role map; never viewers. */
export function approverRolesOf(
  rolePermissions: RolePermissions,
): Array<"owner" | "editor"> {
  return (["owner", "editor"] as const).filter((role) =>
    ["approval:read", "approval:manage"].every((permission) =>
      rolePermissions[role].includes(permission),
    ),
  );
}

/**
 * The Slack adapter for `notifications.delivery` (ADR 0063). It posts one
 * approval card, built with `slackApprovalCard`, to one channel or member with
 * `chat.postMessage` using either an OAuth `accessToken` resolved via
 * `OAuthBrokerPort` or a manually configured `botToken` on the workspace's
 * Slack connection. The token needs only the `chat:write` scope. Nothing else
 * is called, and no token, request or response text is logged or returned.
 */
export function slackApprovalDelivery(
  config: SlackApprovalDeliveryConfig,
): NotificationDeliveryAdapter {
  const endpoint = `${apiBase(config.apiUrl)}/chat.postMessage`;
  const inboxUrl = new URL(config.inboxUrl).toString();
  const fetcher = config.fetch ?? fetch;
  const timeoutMs = config.timeoutMs ?? 15_000;
  return {
    provider: "slack",
    approverRoles: approverRolesOf(config.rolePermissions),
    async deliver(request) {
      // Refused here, before any request, so nothing can have been posted.
      const token = BotToken.safeParse(
        request.credentials[SLACK_OAUTH_ACCESS_TOKEN_SECRET] ??
          request.credentials[SLACK_BOT_TOKEN_SECRET],
      );
      if (!token.success) return { status: "rejected", code: "invalid_credential" };
      const channel = Destination.safeParse(request.address);
      if (!channel.success)
        return { status: "rejected", code: "invalid_destination" };
      const message = slackApprovalCard(request.approval, {
        inboxUrl,
        kind: request.kind,
      });
      const timeout = AbortSignal.timeout(timeoutMs);
      let response: Response;
      try {
        response = await fetcher(endpoint, {
          method: "POST",
          redirect: "error",
          signal: request.signal
            ? AbortSignal.any([request.signal, timeout])
            : timeout,
          headers: {
            Authorization: `Bearer ${token.data}`,
            "Content-Type": "application/json; charset=utf-8",
          },
          body: JSON.stringify({
            channel: channel.data,
            text: message.text,
            blocks: message.blocks,
            unfurl_links: false,
            unfurl_media: false,
          }),
        });
      } catch {
        // A lost response may still have posted.
        throw new SlackDeliveryUncertain("request_failed");
      }
      if (response.status === 429) {
        // Slack answers 429 instead of handling the call, and says how long
        // to wait. Nothing was posted, so the queue may try again.
        await response.body?.cancel();
        const header = response.headers.get("retry-after")?.trim() ?? "";
        return {
          status: "rejected",
          code: "ratelimited",
          // Seconds, as Slack sends it; anything else is left for the queue's default.
          ...(/^\d{1,6}$/.test(header)
            ? { retryAfterSeconds: Number(header) }
            : {}),
        };
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw new SlackDeliveryUncertain(
          response.status >= 500 ? "service_unavailable" : "unexpected_status",
        );
      }
      const body = PostMessageResponse.safeParse(await boundedJson(response));
      if (!body.success) throw new SlackDeliveryUncertain("invalid_response");
      if (!body.data.ok) {
        const code =
          body.data.error && KNOWN_CODES.has(body.data.error)
            ? body.data.error
            : "provider_error";
        // Slack also reports a rate limit in a 200 answer; treat it the same way.
        return {
          status: "rejected",
          code: code === "rate_limited" ? "ratelimited" : code,
        };
      }
      const ts = SlackTs.safeParse(body.data.ts);
      const conversation = Destination.safeParse(body.data.channel);
      // Slack said it posted but did not say where; that is not a confirmed message.
      if (!ts.success) throw new SlackDeliveryUncertain("invalid_response");
      return {
        status: "sent",
        messageId: ts.data,
        ...(conversation.success ? { conversationId: conversation.data } : {}),
      };
    },
  };
}

/**
 * Provides `notifications.delivery` with Slack approval cards. Without
 * configuration the port stays unprovided, nothing is queued and no worker
 * sends. The bot token is not part of the configuration: the delivery worker
 * reads it from the workspace's own workspace-scoped `slack` connection.
 */
export function slackApprovalDeliveryPlugin(
  config?: SlackApprovalDeliveryConfig,
): ServerPlugin {
  const name = "slack-approval-delivery";
  return {
    manifest: {
      name,
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description:
        "Slack adapter that posts approval cards for pending approvals.",
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [NotificationDeliveryPort.key],
    },
    install({ ports }) {
      if (config)
        ports.provide(name, NotificationDeliveryPort, slackApprovalDelivery(config));
    },
  };
}
