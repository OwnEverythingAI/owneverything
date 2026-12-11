import { z } from "zod";
import {
  CaptureMemoryMessage,
  SlackChannelId,
  SlackTeamId,
  SlackTimestamp,
} from "@owneverything/contracts";
import { verifyTimestampedHmac, type ActionRuntime } from "@owneverything/core";

const SlackBotUserId = z.string().regex(/^[UW][A-Z0-9]{2,30}$/);

/**
 * The host supplies the workspace and the signing secret, never a workspace
 * selected by incoming JSON. The signature is the authentication. `teamId`
 * and `appId`, when set, also restrict the endpoint to that Slack team and
 * app, exactly as `POST /api/slack/interactions` treats them. A workspace
 * whose Slack webhooks are verified and re-signed by a forwarding control
 * plane is configured with the signing secret alone.
 *
 * `botUserId` names the app's own bot user. When it is not set, the bot is
 * read from the signed event's `authorizations` (see `botUserOf`). When
 * neither identifies it, a `member_left_channel` changes nothing and is
 * logged: capture is never paused on a departure that may be a person's.
 */
export const SlackCaptureConfig = z.strictObject({
  organizationId: z.string().min(1).max(200),
  teamId: SlackTeamId.optional(),
  appId: z
    .string()
    .regex(/^A[A-Z0-9]{2,30}$/)
    .optional(),
  botUserId: SlackBotUserId.optional(),
  signingSecret: z.string().min(16),
});
const message = z.object({
  ts: SlackTimestamp,
  thread_ts: SlackTimestamp.optional(),
  user: z.string().max(100).optional(),
  text: z.string().max(40000).default(""),
  edited: z.object({ ts: SlackTimestamp }).optional(),
  bot_id: z.string().optional(),
  subtype: z.string().optional(),
});
const envelope = z.object({
  type: z.literal("event_callback"),
  team_id: SlackTeamId,
  api_app_id: z.string(),
  event_id: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  event: z.object({ type: z.string() }).passthrough(),
  // https://docs.slack.dev/apis/events-api/ ("authorizations" in the callback
  // envelope): one installation the event is visible to. Entries this adapter
  // cannot read are ignored, never rejected.
  authorizations: z.array(z.unknown()).max(20).optional().catch(undefined),
});
const botAuthorization = z.looseObject({
  team_id: z.string(),
  user_id: SlackBotUserId,
  is_bot: z.literal(true),
});

/**
 * The app's own bot user for one signed event: the configured ID, or else the
 * bot installation Slack names in the event's `authorizations` for the same
 * team. Null when neither identifies it.
 */
export function botUserOf(
  configured: string | undefined,
  teamId: string,
  authorizations: readonly unknown[] | undefined,
): string | null {
  if (configured) return configured;
  for (const entry of authorizations ?? []) {
    const parsed = botAuthorization.safeParse(entry);
    if (parsed.success && parsed.data.team_id === teamId)
      return parsed.data.user_id;
  }
  return null;
}

export function normalizeSlackMessage(
  teamId: string,
  value: unknown,
): z.infer<typeof CaptureMemoryMessage> | null {
  const outer = z
    .object({
      type: z.literal("message"),
      channel: SlackChannelId,
      subtype: z.string().optional(),
      event_ts: SlackTimestamp.optional(),
    })
    .passthrough()
    .safeParse(value);
  if (!outer.success) return null;
  const e = outer.data;
  if (e.subtype === "message_deleted") {
    const deletion = z
      .object({
        deleted_ts: SlackTimestamp,
        event_ts: SlackTimestamp,
        previous_message: z
          .object({ thread_ts: SlackTimestamp.optional() })
          .optional(),
      })
      .parse(value);
    return CaptureMemoryMessage.parse({
      teamId,
      channelId: e.channel,
      ts: deletion.deleted_ts,
      rootTs: deletion.previous_message?.thread_ts ?? deletion.deleted_ts,
      revision: deletion.event_ts,
      authorId: null,
      text: "",
      deleted: true,
    });
  }
  if (
    e.subtype &&
    !["message_changed", "file_share", "thread_broadcast"].includes(e.subtype)
  )
    return null;
  const m = message.parse(e.subtype === "message_changed" ? e.message : value);
  if (
    m.bot_id ||
    (m.subtype && !["file_share", "thread_broadcast"].includes(m.subtype))
  )
    return null;
  return CaptureMemoryMessage.parse({
    teamId,
    channelId: e.channel,
    ts: m.ts,
    rootTs: m.thread_ts ?? m.ts,
    revision:
      m.edited?.ts ??
      (e.subtype === "message_changed"
        ? SlackTimestamp.parse(e.event_ts)
        : m.ts),
    authorId: m.user ?? null,
    text: m.text,
    deleted: false,
  });
}

/** Authenticate exact bytes before parsing, bound the stream, then acknowledge only durable writes. */
export function createSlackCaptureHandler(
  runtime: Pick<ActionRuntime, "execute">,
  configuration: z.input<typeof SlackCaptureConfig>,
  now = () => Date.now(),
) {
  const config = SlackCaptureConfig.parse(configuration);
  const principal = {
    organizationId: config.organizationId,
    actor: { kind: "service" as const, id: "memory.slack" },
    permissions: ["memory:capture"],
  };
  return async (request: Request): Promise<Response> => {
    const reply = (status: number, body: object) =>
      Response.json(body, { status, headers: { "Cache-Control": "no-store" } });
    if (request.method !== "POST")
      return reply(405, { error: "POST required" });
    const timestamp = request.headers.get("x-slack-request-timestamp");
    const signature = request.headers.get("x-slack-signature");
    // Refuse a malformed or replayed signature before reading the body.
    if (
      !/^\d{10}$/.test(timestamp ?? "") ||
      Math.abs(now() / 1000 - Number(timestamp)) > 300 ||
      !/^v0=[a-f0-9]{64}$/.test(signature ?? "")
    )
      return reply(401, { error: "Invalid Slack signature" });
    if (!request.headers.get("content-type")?.startsWith("application/json"))
      return reply(415, { error: "JSON required" });
    const reader = request.body?.getReader();
    if (!reader) return reply(400, { error: "Body required" });
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      for (;;) {
        const part = await reader.read();
        if (part.done) break;
        size += part.value.length;
        if (size > 256 * 1024) {
          await reader.cancel();
          return reply(413, { error: "Request too large" });
        }
        chunks.push(part.value);
      }
    } catch {
      return reply(400, { error: "Unable to read request" });
    } finally {
      reader.releaseLock();
    }
    const raw = Buffer.concat(chunks);
    if (
      !verifyTimestampedHmac({
        scheme: "v0",
        secret: config.signingSecret,
        timestamp,
        signature,
        rawBody: raw,
        nowMs: now(),
      })
    )
      return reply(401, { error: "Invalid Slack signature" });
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      return reply(400, { error: "Invalid JSON" });
    }
    const challenge = z
      .object({
        type: z.literal("url_verification"),
        challenge: z.string().min(1).max(1000),
      })
      .safeParse(parsed);
    if (challenge.success)
      return reply(200, { challenge: challenge.data.challenge });
    const event = envelope.safeParse(parsed);
    if (!event.success) return reply(400, { error: "Invalid Slack event" });
    const { team_id, api_app_id, event_id, event: e } = event.data;
    // The signature already authenticated the request; a configured team or
    // app narrows it further, as on the interactions endpoint.
    if (
      (config.teamId && config.teamId !== team_id) ||
      (config.appId && config.appId !== api_app_id)
    )
      return reply(403, { error: "Slack installation mismatch" });
    const botUserId = botUserOf(
      config.botUserId,
      team_id,
      event.data.authorizations,
    );
    try {
      const disconnected = ["app_uninstalled", "tokens_revoked"].includes(
        e.type,
      );
      const channelLost =
        [
          "channel_unshared",
          "channel_deleted",
          "channel_archive",
          "group_archive",
          "group_deleted",
          "channel_id_changed",
        ].includes(e.type) ||
        // Once the bot leaves a channel no correction or deletion arrives, so
        // capture stops. Only a departure known to be the bot's does that.
        (e.type === "member_left_channel" &&
          botUserId !== null &&
          e.user === botUserId);
      if (e.type === "member_left_channel" && botUserId === null) {
        // Nothing identifies this app's bot user, so this may or may not be
        // the bot leaving. Disconnecting would pause capture and withdraw
        // every approved brief in the channel each time a person leaves, so
        // capture is left as it is. If it was the bot, Slack now stops
        // sending that channel's edits and deletions, so a person must hear
        // of it: the channel's capture owner is notified in the app, at most
        // once a day per channel, and the operator is told what to set.
        console.warn(
          `Slack capture: a member left channel ${typeof e.channel === "string" ? e.channel.slice(0, 40) : "(unknown)"} in team ${team_id}, and the app's bot user could not be identified from the event. Capture was not changed. Set the bot user ID (OWNEVERYTHING_SLACK_BOT_USER_ID in the reference app) so a bot removal pauses the channel.`,
        );
        const channel = SlackChannelId.safeParse(e.channel);
        if (channel.success)
          await runtime.execute(
            "memory.source.attention",
            { teamId: team_id, channelId: channel.data },
            principal,
            `slack:${team_id}:${event_id}`,
          );
        return reply(200, { ok: true });
      }
      if (disconnected || channelLost) {
        await runtime.execute(
          "memory.source.disconnect",
          {
            teamId: team_id,
            channelId: disconnected
              ? null
              : SlackChannelId.parse(e.old_channel_id ?? e.channel),
          },
          principal,
          `slack:${team_id}:${event_id}`,
        );
      } else if (e.type === "message") {
        const normalized = normalizeSlackMessage(team_id, e);
        // Bot posts carry `bot_id` and are already dropped; a message
        // authored by this app's own bot user is never captured either.
        if (normalized && (botUserId === null || normalized.authorId !== botUserId))
          await runtime.execute(
            "memory.message.capture",
            normalized,
            principal,
            `slack:${team_id}:${event_id}`,
          );
      }
      return reply(200, { ok: true });
    } catch (error) {
      // Never echo provider payloads, private message text or database errors.
      return reply(error instanceof z.ZodError ? 400 : 503, {
        error: "Slack event could not be captured",
      });
    }
  };
}
