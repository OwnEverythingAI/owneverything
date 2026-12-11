import assert from "node:assert/strict";
import { test } from "node:test";
import { TicketMessagePage } from "@owneverything/contracts";
import { replySubject, isInternetMessageId } from "./email.ts";
import { messagesForAgents } from "./messages.ts";

const row = {
  id: "6f0c9f3e-52a4-4a4e-8a0e-2e3f8f8d9b01",
  ticketId: "6f0c9f3e-52a4-4a4e-8a0e-2e3f8f8d9b02",
  direction: "inbound" as const,
  status: "received" as const,
  from: "Jane Doe <jane@example.com>",
  to: "support@example.test",
  subject: "Question",
  body: "x".repeat(3000),
  truncated: false,
  hasAttachments: false,
  version: 1,
  createdBy: { kind: "service" as const, id: "support.email.inbound" },
  approvedBy: null,
  approvedAt: null,
  sentAt: "2026-12-10T10:00:00.000Z",
  providerMessageId: "<abc@mail.example.com>",
  error: null,
  createdAt: "2026-12-10T10:00:01.000Z",
  updatedAt: "2026-12-10T10:00:01.000Z",
};
const page = TicketMessagePage.parse({
  rows: [row, { ...row, id: row.ticketId, body: "Short." }],
  total: 12,
  nextOffset: 2,
});

test("an AI client reads ten concise messages by default, each with a bounded text", () => {
  assert.deepEqual(messagesForAgents.defaults, { limit: 10 });
  const concise = messagesForAgents.present!(page, {
    detail: "concise",
    input: {},
  }) as { rows: Record<string, unknown>[]; total: number; nextOffset: number };
  assert.equal(concise.total, 12);
  assert.equal(concise.nextOffset, 2);
  const [long, short] = concise.rows;
  // The ID and version a reply action needs, and no null fields.
  assert.deepEqual(Object.keys(long!).sort(), [
    "body",
    "bodyCut",
    "createdAt",
    "direction",
    "from",
    "id",
    "sentAt",
    "status",
    "subject",
    "to",
    "version",
  ]);
  assert.equal((long!["body"] as string).length, 800);
  assert.equal(long!["bodyCut"], true);
  assert.equal(short!["body"], "Short.");
  assert.equal("bodyCut" in short!, false);
  // The declared schema describes what is returned.
  messagesForAgents.output!.parse(concise);
  assert.ok(JSON.stringify(concise).length < 2500);
});

test("a detailed result is the action's own page", () => {
  assert.equal(
    messagesForAgents.present!(page, { detail: "detailed", input: {} }),
    page,
  );
  messagesForAgents.output!.parse(page);
});

test("reply subjects carry one Re: on one line", () => {
  assert.equal(replySubject("Question"), "Re: Question");
  assert.equal(replySubject("RE: Question"), "RE: Question");
  assert.equal(replySubject("Two\r\nlines"), "Re: Two lines");
  assert.equal(replySubject("  "), "Re: Your request");
  assert.equal(replySubject("x".repeat(500)).length, 200);
});

test("only a bracketed Message-ID counts as one", () => {
  assert.equal(isInternetMessageId("<abc@mail.example.com>"), true);
  assert.equal(isInternetMessageId("msg_123"), false);
  assert.equal(isInternetMessageId("<a b@c>"), false);
});
