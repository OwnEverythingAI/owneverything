import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AlertRecord,
  AlertSource,
  AlertSummary,
  IngestAlertResult,
} from "@owneverything/contracts";
import { plainTitle, storable } from "./text.ts";

const at = (...codePoints: number[]) => String.fromCodePoint(...codePoints);

test("a task title keeps no control or invisible format characters", () => {
  // Tag characters spell hidden text; the others are invisible or reorder what is shown.
  const hidden = [
    0xe0001, 0xe0049, 0xe0067, 0xe006e, 0xe006f, 0xe0072, 0xe0065, 0xe007f, // tags
    0xe0000, 0xe0010, // unassigned tag-block code points
    0xe0100, 0xe01ef, // supplementary variation selectors
    0x2060, 0x2061, 0x2064, 0x206a, 0x206f, // word joiner, invisible operators, deprecated formats
    0x00ad, 0x061c, 0x180e, 0x200b, 0x200d, 0x200e, 0x202e, 0x2066, 0x2069, 0xfeff,
  ];
  for (const codePoint of hidden)
    assert.equal(
      plainTitle(`Disk${at(codePoint)}full`),
      "Diskfull",
      `U+${codePoint.toString(16).toUpperCase()}`,
    );
  // Control characters, including line breaks and C1 controls, become one space.
  assert.equal(
    plainTitle(`  Error rate${at(7)} above${at(10, 13)}${at(0x85)}threshold${at(0x7f)} `),
    "Error rate above threshold",
  );
  // Visible text, including an emoji outside the basic plane, is kept.
  assert.equal(plainTitle(`API down ${at(0x1f525)}`), `API down ${at(0x1f525)}`);
  // The bound counts code points and never leaves half of a surrogate pair.
  const long = plainTitle(at(0x1f525).repeat(300));
  assert.equal([...long].length, 200);
  assert.equal(storable(long), long);
  assert.equal(plainTitle(at(0x200b, 0xe0041, 9)), "");
});

test("stored sender text has no NUL and no unpaired surrogate", () => {
  const nul = at(0);
  const high = String.fromCharCode(0xd800);
  const low = String.fromCharCode(0xdc00);
  const replacement = at(0xfffd);
  assert.equal(storable(`a${nul}b${nul}`), "ab");
  assert.equal(storable(`x${high}`), `x${replacement}`);
  assert.equal(storable(`${low}x`), `${replacement}x`);
  assert.equal(storable(`${low}${high}`), `${replacement}${replacement}`);
  // A well-formed pair is left alone.
  assert.equal(storable(`${high}${low}`), `${high}${low}`);
  assert.equal(storable("plain text"), "plain text");
});

test("results in the shape from before ADR 0079 still pass output validation", () => {
  // A plugin that overrides these actions may still return the earlier shape.
  assert.equal(
    IngestAlertResult.parse({
      alertId: null,
      applied: false,
      change: null,
      ticketId: null,
    }).taskId,
    null,
  );
  assert.equal(
    AlertSummary.parse({ firing: 2, firingWithoutTicket: 1 }).firingUnlinked,
    0,
  );
  const now = new Date().toISOString();
  const record = AlertRecord.parse({
    id: "4f8c0d1e-5c63-4e1a-9b31-2f7d7f0c2a11",
    sourceId: "0b8c0d1e-5c63-4e1a-9b31-2f7d7f0c2a22",
    fingerprint: "api:error-rate",
    name: "HighErrorRate",
    severity: "critical",
    status: "firing",
    title: "Error rate above threshold",
    summary: "",
    labels: {},
    service: null,
    release: null,
    environment: null,
    url: null,
    firstSeenAt: now,
    lastSeenAt: now,
    observedAt: now,
    resolvedAt: null,
    deliveryCount: 1,
    version: 1,
    ticketIds: [],
  });
  assert.deepEqual(
    [record.taskIds, record.taskSkipped, record.ticketSkipped],
    [[], null, null],
  );
  const source = AlertSource.parse({
    id: "0b8c0d1e-5c63-4e1a-9b31-2f7d7f0c2a22",
    key: "production",
    name: "Production monitoring",
    enabled: true,
    autoTicket: false,
    ticketSeverity: "critical",
    version: 1,
  });
  assert.deepEqual(
    [
      source.autoTask,
      source.taskSeverity,
      source.taskProjectId,
      source.hasSecret,
      source.lastDeliveryAt,
    ],
    [false, "critical", null, false, null],
  );
});
