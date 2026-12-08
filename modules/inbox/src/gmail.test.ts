import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { gmailProvider, parseGoogleMessage, replyMime } from "./gmail.ts";
import type { InboxCursor } from "@owneverything/contracts";
const full: InboxCursor = {
  phase: "full",
  historyId: null,
  pageToken: null,
  baseline: null,
};
const message = (id = "m1", fields: object = {}) => ({
  id,
  threadId: "t1",
  internalDate: "1793404800000",
  labelIds: ["INBOX"],
  payload: {
    mimeType: "text/plain",
    headers: [
      { name: "From", value: "Customer <customer@example.test>" },
      { name: "To", value: "support@example.test" },
      { name: "Subject", value: "Onboarding" },
      { name: "Message-ID", value: "<original@example.test>" },
    ],
    body: { data: Buffer.from("Please help").toString("base64url") },
  },
  ...fields,
});
function provider(route: (url: URL, init: RequestInit) => Response) {
  return gmailProvider({
    clientId: "client",
    clientSecret: "secret",
    fetch: async (input, init) => {
      const url = new URL(String(input));
      if (url.hostname === "oauth2.googleapis.com")
        return Response.json({ access_token: "access" });
      if (url.pathname.endsWith("/profile"))
        return Response.json({
          emailAddress: "support@example.test",
          historyId: "100",
        });
      assert.equal(
        new Headers(init?.headers).get("authorization"),
        "Bearer access",
      );
      return route(url, init ?? {});
    },
  });
}
const input = {
  refreshToken: "refresh",
  expectedEmail: "support@example.test",
  since: "2026-10-01T00:00:00.000Z",
  cursor: full,
};
test("initial sync checkpoints the original baseline only after the final page", async () => {
  const p = provider((url) =>
    url.pathname.endsWith("/messages")
      ? Response.json(
          url.searchParams.has("pageToken")
            ? { messages: [{ id: "m2" }] }
            : { messages: [{ id: "m1" }], nextPageToken: "page2" },
        )
      : Response.json(message(url.pathname.split("/").at(-1))),
  );
  const a = await p.sync(input);
  assert.equal(a.complete, false);
  assert.deepEqual(a.cursor, {
    phase: "full",
    historyId: null,
    pageToken: "page2",
    baseline: "100",
  });
  const b = await p.sync({ ...input, cursor: a.cursor });
  assert.equal(b.cursor.historyId, "100");
  assert.equal(b.complete, true);
});
test("history preserves its start cursor through pagination and honors deletions", async () => {
  const p = provider((url) => {
    assert.equal(url.searchParams.get("startHistoryId"), "90");
    return Response.json({
      historyId: "150",
      nextPageToken: "next",
      history: [{ messagesDeleted: [{ message: { id: "gone" } }] }],
    });
  });
  const result = await p.sync({
    ...input,
    cursor: {
      phase: "history",
      historyId: "90",
      pageToken: null,
      baseline: null,
    },
  });
  assert.equal(result.cursor.historyId, "90");
  assert.deepEqual(result.deletedIds, ["gone"]);
});
test("expired history resets retained content before a bounded full resync", async () => {
  const p = provider((url) =>
    url.pathname.endsWith("/history")
      ? new Response("expired", { status: 404 })
      : url.pathname.endsWith("/messages")
        ? Response.json({ messages: [] })
        : Response.json(message()),
  );
  const result = await p.sync({
    ...input,
    cursor: {
      phase: "history",
      historyId: "1",
      pageToken: null,
      baseline: null,
    },
  });
  assert.equal(result.reset, true);
  assert.equal(result.cursor.historyId, "100");
});
test("history does not newly capture spam, trash or messages before the capture date", async () => {
  const p = provider((url) =>
    url.pathname.endsWith("/history")
      ? Response.json({
          historyId: "101",
          history: [
            {
              messagesAdded: ["spam", "trash", "old", "valid"].map((id) => ({
                message: { id },
              })),
            },
          ],
        })
      : Response.json(
          message(
            url.pathname.split("/").at(-1),
            url.pathname.endsWith("spam")
              ? { labelIds: ["SPAM"] }
              : url.pathname.endsWith("trash")
                ? { labelIds: ["TRASH"] }
                : url.pathname.endsWith("old")
                  ? { internalDate: "1000" }
                  : {},
          ),
        ),
  );
  const result = await p.sync({
    ...input,
    cursor: {
      phase: "history",
      historyId: "90",
      pageToken: null,
      baseline: null,
    },
  });
  assert.deepEqual(
    result.messages.map((m) => m.id),
    ["valid"],
  );
});
test("provider failures never silently advance a partial page", async () => {
  const p = provider((url) =>
    url.pathname.endsWith("/messages")
      ? Response.json({ messages: [{ id: "m1" }] })
      : new Response("secret error", { status: 503 }),
  );
  await assert.rejects(p.sync(input), /Google request failed/);
});
test("MIME is plain text, folds unicode subjects, and rejects header injection", () => {
  const data = {
    authorize: async () => true,
    refreshToken: "r",
    expectedEmail: "support@example.test",
    threadId: "t",
    replyId: randomUUID(),
    to: "customer@example.test",
    subject: "界".repeat(300) + "\r\nBcc: hidden@example.test",
    body: "Hi\r\nthere",
    inReplyTo: "<original@example.test>",
  };
  const mime = replyMime(data);
  assert.ok(mime.includes("Content-Transfer-Encoding: base64"));
  assert.ok(!mime.includes("\r\nBcc:"));
  for (const line of mime.split("\r\n")) assert.ok(line.length < 998);
  const words = mime.match(/=\?UTF-8\?B\?[^?]+\?=/g)!;
  assert.ok(words.every((w) => w.length <= 75));
  assert.equal(
    words
      .map((w) => Buffer.from(w.slice(10, -2), "base64").toString())
      .join(""),
    data.subject.replace(/[\r\n]/g, " "),
  );
  assert.throws(() =>
    replyMime({ ...data, to: "a@example.test\r\nBcc: b@example.test" }),
  );
  assert.throws(() =>
    replyMime({ ...data, inReplyTo: "<x>\r\nBcc: b@example.test" }),
  );
});
test("HTML messages are never rendered as active content", () => {
  const parsed = parseGoogleMessage(
    message("html", {
      payload: {
        mimeType: "text/html",
        body: {
          data: Buffer.from("<script>alert(1)</script>").toString("base64url"),
        },
      },
    }),
  );
  assert.match(parsed.text, /No plain-text body/);
});

test("Revocation during token/profile reads prevents the final external send", async () => {
  let allowed = true,
    sends = 0;
  const p = gmailProvider({
    clientId: "client",
    clientSecret: "secret",
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith("/token"))
        return Response.json({ access_token: "access" });
      if (url.endsWith("/profile")) {
        allowed = false;
        return Response.json({
          emailAddress: "support@example.test",
          historyId: "1",
        });
      }
      sends++;
      return Response.json({ id: "sent" });
    },
  });
  const result = await p.send({
    refreshToken: "r",
    expectedEmail: "support@example.test",
    threadId: "t",
    replyId: randomUUID(),
    to: "customer@example.test",
    subject: "Reply",
    body: "Reviewed",
    inReplyTo: null,
    authorize: async () => allowed,
  });
  assert.equal(result, null);
  assert.equal(sends, 0);
});
