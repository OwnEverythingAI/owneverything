import { createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import {
  CaptureMemoryMessage,
  SlackChannelId,
  SlackTeamId,
  SlackTimestamp,
} from "@owneverything/contracts";
import type { ActionRuntime } from "@owneverything/core";

/** The host supplies one installation binding, never a workspace selected by incoming JSON. */
export const SlackCaptureConfig = z.strictObject({
  organizationId: z.string().min(1).max(200),
  teamId: SlackTeamId,
  appId: z.string().regex(/^A[A-Z0-9]{2,30}$/),
  botUserId: z.string().regex(/^U[A-Z0-9]{2,30}$/),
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
});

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
    const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
    const signature = request.headers.get("x-slack-signature") ?? "";
    if (
      !/^\d{10}$/.test(timestamp) ||
      Math.abs(now() / 1000 - Number(timestamp)) > 300 ||
      !/^v0=[a-f0-9]{64}$/.test(signature)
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
    const expected = `v0=${createHmac("sha256", config.signingSecret).update(`v0:${timestamp}:`).update(raw).digest("hex")}`;
    if (!timingSafeEqual(Buffer.from(signature), Buffer.from(expected)))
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
    if (team_id !== config.teamId || api_app_id !== config.appId)
      return reply(403, { error: "Slack installation mismatch" });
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
        (e.type === "member_left_channel" && e.user === config.botUserId);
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
        if (normalized)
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
