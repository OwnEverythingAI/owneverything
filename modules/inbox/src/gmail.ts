import { z } from "zod";
import {
  InboxProviderPort,
  InboxSyncPage,
  ProviderMail,
  MailAddress,
  PLUGIN_API_VERSION,
  type InboxProvider,
  type InboxCursor,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";
import {
  GoogleFailure,
  googleJson,
  googleProfile,
  googleToken,
  type GoogleConfig,
} from "./google-http.ts";
import { cleanMessageId, parseReferences } from "./routing.ts";
const Item = z.object({ id: z.string().min(1).max(200) });
const SendItem = Item.extend({
  threadId: z.string().min(1).max(200).optional(),
});
const Part = z.object({
  mimeType: z.string().optional(),
  filename: z.string().optional(),
  body: z
    .object({
      data: z.string().optional(),
      attachmentId: z.string().optional(),
    })
    .optional(),
  parts: z.array(z.unknown()).max(100).optional(),
  headers: z
    .array(z.object({ name: z.string(), value: z.string() }))
    .max(200)
    .optional(),
});
export function parseGoogleMessage(
  value: unknown,
): z.infer<typeof ProviderMail> {
  const m = z
    .object({
      id: z.string(),
      threadId: z.string(),
      internalDate: z.string().regex(/^\d+$/),
      labelIds: z.array(z.string()).optional(),
      payload: Part,
    })
    .parse(value);
  const headers = m.payload.headers ?? [];
  const header = (name: string) =>
    headers.find((h) => h.name.toLowerCase() === name)?.value ?? "";
  const texts: string[] = [];
  let attachments = false,
    parts = 0;
  function walk(value: unknown, depth = 0) {
    if (depth > 12 || ++parts > 150)
      throw new Error("Message nesting exceeds limit");
    const p = Part.parse(value);
    if (p.filename || p.body?.attachmentId) attachments = true;
    if (p.mimeType === "text/plain" && !p.filename && p.body?.data) {
      texts.push(Buffer.from(p.body.data, "base64url").toString("utf8"));
    }
    for (const child of p.parts ?? []) walk(child, depth + 1);
  }
  walk(m.payload);
  return ProviderMail.parse({
    id: m.id,
    threadId: m.threadId,
    from: header("from").slice(0, 1000),
    to: header("to").slice(0, 4000),
    subject: header("subject")
      .replace(/[\r\n]/g, " ")
      .slice(0, 998),
    text:
      texts.join("\n\n").length > 50000
        ? texts.join("\n\n").slice(0, 49920) +
          "\n[Message truncated. Open the original in Gmail for the complete text.]"
        : texts.join("\n\n") ||
          "[No plain-text body. Open the original message in Gmail.]",
    sentAt: new Date(Number(m.internalDate)).toISOString(),
    internetMessageId: /^<[^<>\r\n]{1,900}>$/.test(header("message-id"))
      ? header("message-id")
      : null,
    inReplyTo: cleanMessageId(header("in-reply-to")),
    references: parseReferences(header("references")),
    outbound: m.labelIds?.includes("SENT") ?? false,
    hasAttachments: attachments,
  });
}
export function replyMime(input: Parameters<InboxProvider["send"]>[0]) {
  const from = MailAddress.parse(input.expectedEmail),
    to = MailAddress.parse(input.to);
  const chunks: string[] = [];
  let chunk = "";
  for (const char of input.subject.replace(/[\r\n]/g, " ")) {
    if (Buffer.byteLength(chunk + char) > 42) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  if (chunk || !chunks.length) chunks.push(chunk);
  const subject = chunks
    .map((value) => `=?UTF-8?B?${Buffer.from(value).toString("base64")}?=`)
    .join("\r\n ");
  const messageId = z.uuid().parse(input.replyId);
  if (input.inReplyTo && !/^<[^<>\r\n]{1,900}>$/.test(input.inReplyTo))
    throw new Error("Invalid reply reference");
  const body =
    Buffer.from(input.body)
      .toString("base64")
      .match(/.{1,76}/g)
      ?.join("\r\n") ?? "";
  return [
    `From: ${from}`,
    `To: ${to}`,
    `Subject: ${subject}`,
    `Message-ID: <inbox.${messageId}@owneverything.invalid>`,
    ...(input.inReplyTo
      ? [`In-Reply-To: ${input.inReplyTo}`, `References: ${input.inReplyTo}`]
      : []),
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64",
    "",
    body,
  ].join("\r\n");
}
export function gmailProvider(config: GoogleConfig): InboxProvider {
  async function session(
    refreshToken: string,
    expectedEmail: string,
    signal: AbortSignal,
  ) {
    const token = await googleToken(
      config,
      { grant_type: "refresh_token", refresh_token: refreshToken },
      signal,
    );
    const profile = await googleProfile(config, token.access_token, signal);
    if (profile.emailAddress.toLowerCase() !== expectedEmail.toLowerCase())
      throw new Error("Connected mailbox changed");
    const get = (path: string, init: RequestInit = {}) =>
      googleJson(
        config.fetch ?? fetch,
        `https://gmail.googleapis.com/gmail/v1/users/me/${path}`,
        {
          ...init,
          headers: {
            Authorization: `Bearer ${token.access_token}`,
            "Content-Type": "application/json",
          },
        },
        signal,
      );
    return { profile, get };
  }
  return {
    async sync(input) {
      const signal = AbortSignal.timeout(120000);
      const { profile, get } = await session(
        input.refreshToken,
        input.expectedEmail,
        signal,
      );
      let cursor = { ...input.cursor };
      let reset = false;
      async function full() {
        const baseline = cursor.baseline ?? profile.historyId;
        const params = new URLSearchParams({
          maxResults: "20",
          q: `after:${Math.floor(Date.parse(input.since) / 1000)}`,
          includeSpamTrash: "false",
          ...(cursor.pageToken ? { pageToken: cursor.pageToken } : {}),
        });
        const page = z
          .object({
            messages: z.array(Item).max(100).optional(),
            nextPageToken: z.string().optional(),
          })
          .parse(await get(`messages?${params}`));
        return {
          ids: (page.messages ?? []).map((m) => m.id),
          deletedIds: [] as string[],
          complete: !page.nextPageToken,
          cursor: {
            phase: page.nextPageToken
              ? ("full" as const)
              : ("history" as const),
            pageToken: page.nextPageToken ?? null,
            historyId: page.nextPageToken ? null : baseline,
            baseline: page.nextPageToken ? baseline : null,
          },
        };
      }
      let page: {
        ids: string[];
        deletedIds: string[];
        complete: boolean;
        cursor: InboxCursor;
      };
      if (cursor.phase === "full" || !cursor.historyId) page = await full();
      else {
        try {
          const params = new URLSearchParams({
            maxResults: "20",
            startHistoryId: cursor.historyId,
            ...(cursor.pageToken ? { pageToken: cursor.pageToken } : {}),
          });
          const h = z
            .object({
              historyId: z.string(),
              nextPageToken: z.string().optional(),
              history: z
                .array(
                  z.object({
                    messagesAdded: z
                      .array(z.object({ message: Item }))
                      .optional(),
                    messagesDeleted: z
                      .array(z.object({ message: Item }))
                      .optional(),
                  }),
                )
                .max(100)
                .optional(),
            })
            .parse(await get(`history?${params}`));
          const ids = [
              ...new Set(
                (h.history ?? []).flatMap((v) =>
                  (v.messagesAdded ?? []).map((x) => x.message.id),
                ),
              ),
            ],
            deletedIds = [
              ...new Set(
                (h.history ?? []).flatMap((v) =>
                  (v.messagesDeleted ?? []).map((x) => x.message.id),
                ),
              ),
            ];
          if (ids.length > 100 || deletedIds.length > 1000)
            throw new Error("History page exceeds limit");
          page = {
            ids,
            deletedIds,
            complete: !h.nextPageToken,
            cursor: {
              phase: "history",
              pageToken: h.nextPageToken ?? null,
              historyId: h.nextPageToken ? cursor.historyId : h.historyId,
              baseline: null,
            },
          };
        } catch (error) {
          if (!(error instanceof GoogleFailure) || error.status !== 404)
            throw error;
          cursor = {
            phase: "full",
            pageToken: null,
            historyId: null,
            baseline: null,
          };
          reset = true;
          page = await full();
        }
      }
      const messages: z.infer<typeof ProviderMail>[] = [];
      const deleted = new Set(page.deletedIds);
      for (let offset = 0; offset < page.ids.length; offset += 5) {
        await Promise.all(
          page.ids
            .slice(offset, offset + 5)
            .filter((id) => !deleted.has(id))
            .map(async (id) => {
              try {
                const raw = await get(
                  `messages/${encodeURIComponent(id)}?format=full`,
                );
                const meta = z
                  .object({
                    labelIds: z.array(z.string()).optional(),
                    internalDate: z.string(),
                  })
                  .parse(raw);
                if (
                  !(meta.labelIds ?? []).some(
                    (label) => label === "SPAM" || label === "TRASH",
                  ) &&
                  Number(meta.internalDate) >= Date.parse(input.since)
                )
                  messages.push(parseGoogleMessage(raw));
              } catch (error) {
                if (error instanceof GoogleFailure && error.status === 404)
                  deleted.add(id);
                else throw error;
              }
            }),
        );
      }
      return InboxSyncPage.parse({
        messages,
        deletedIds: [...deleted],
        cursor: page.cursor,
        complete: page.complete,
        reset,
      });
    },
    async send(input) {
      const raw = Buffer.from(replyMime(input)).toString("base64url");
      const { get } = await session(
        input.refreshToken,
        input.expectedEmail,
        AbortSignal.timeout(60000),
      );
      if (!(await input.authorize())) return null;
      const parsed = SendItem.parse(
        await get("messages/send", {
          method: "POST",
          body: JSON.stringify(
            input.threadId ? { raw, threadId: input.threadId } : { raw },
          ),
        }),
      );
      return {
        id: parsed.id,
        threadId: parsed.threadId ?? null,
      };
    },
    async watch(input) {
      const { get } = await session(
        input.refreshToken,
        input.expectedEmail,
        AbortSignal.timeout(30000),
      );
      const res = z
        .object({
          historyId: z.string().min(1),
          expiration: z.union([z.string(), z.number()]),
        })
        .parse(
          await get("watch", {
            method: "POST",
            body: JSON.stringify({
              topicName: input.topicName,
              labelIds: ["SPAM", "TRASH"],
              labelFilterBehavior: "exclude",
            }),
          }),
        );
      const expMs = Number(res.expiration);
      if (!Number.isFinite(expMs)) {
        throw new Error("Invalid watch expiration");
      }
      return {
        historyId: res.historyId,
        expiration: new Date(expMs).toISOString(),
      };
    },
  };
}
export function gmailInboxPlugin(config?: GoogleConfig): ServerPlugin {
  return {
    manifest: {
      name: "inbox-gmail",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: "Gmail synchronization and reviewed reply adapter.",
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [InboxProviderPort.key],
    },
    install({ ports }) {
      if (config?.clientId && config.clientSecret)
        ports.provide("inbox-gmail", InboxProviderPort, gmailProvider(config));
    },
  };
}
