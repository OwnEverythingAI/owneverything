import assert from "node:assert/strict";
import test from "node:test";
import type { StudioDraftRecord } from "@owneverything/contracts";
import {
  buildExportFilename,
  exportDraft,
  splitXThreadParts,
} from "./export.ts";

function makeDraft(
  overrides: Partial<StudioDraftRecord> = {},
): StudioDraftRecord {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    campaignId: "22222222-2222-4222-8222-222222222222",
    channel: "linkedin",
    format: "post",
    title: "Q4 Launch Playbook",
    bodyText: "Main draft body text.",
    bodyJson: {
      hook: "Here is what worked in our Q4 launch.",
      sections: [
        "First, align messaging directly with verified customer interviews.",
        "Second, instrument every link back to a capture form.",
      ],
      cta: "Read the full breakdown below.",
      hashtags: ["growth", "#b2b"],
      notes: "Internal review note",
    },
    memoryRefs: [
      {
        kind: "entry",
        id: "33333333-3333-4333-8333-333333333333",
        title: "Q4 Win-Loss Learning",
        excerpt: "Buyers asked for deterministic attribution.",
        version: 2,
        capturedAt: "2026-12-01T10:00:00Z",
      },
    ],
    utmLinkId: "44444444-4444-4444-8444-444444444444",
    utmUrl:
      "https://example.com/p/f/demo?utm_source=linkedin&utm_medium=social&utm_campaign=q4-launch",
    scheduledFor: "2026-12-20T15:00:00Z",
    timeZone: "America/New_York",
    status: "ready_for_export",
    externalKey: null,
    batchTag: null,
    exportedAt: null,
    version: 3,
    createdBy: "user_1",
    updatedBy: "user_1",
    createdAt: "2026-12-10T10:00:00Z",
    updatedAt: "2026-12-12T10:00:00Z",
    ...overrides,
  };
}

test("buildExportFilename sanitizes path separators, control chars, dots, and length", () => {
  assert.equal(
    buildExportFilename("../../etc/passwd\u0000\u0007", "x", "channel_text"),
    "etc-passwd.x.txt",
  );
  assert.equal(
    buildExportFilename("   ...///   ", "shorts_script", "markdown"),
    "draft.shorts_script.md",
  );
  const longTitle = "Very Long Campaign Title ".repeat(10);
  const filename = buildExportFilename(longTitle, "reddit", "json");
  assert.ok(filename.endsWith(".reddit.json"));
  const stem = filename.slice(0, filename.length - ".reddit.json".length);
  assert.ok(stem.length <= 64);
  assert.match(stem, /^[a-z0-9-]+$/);
});

test("splitXThreadParts accounts for multi-digit k/N prefixes and wraps long paragraphs & URLs within <= 280 chars", () => {
  const longParagraph = Array.from({ length: 14 }, (_, idx) =>
    `Insight ${idx + 1}: ${"word ".repeat(38).trim()}`,
  );
  const overlongUrl = `https://example.com/very/long/landing/page/${"segment-".repeat(40)}end`;
  const parts = splitXThreadParts([...longParagraph, overlongUrl], 280);

  assert.ok(parts.length >= 12, `Expected >= 12 parts, got ${parts.length}`);
  const total = parts.length;
  for (let i = 0; i < total; i++) {
    const part = parts[i]!;
    assert.ok(
      part.length <= 280,
      `Part ${i + 1} exceeded 280 chars (${part.length}): ${part}`,
    );
    assert.ok(
      part.startsWith(`${i + 1}/${total} `),
      `Part ${i + 1} missing prefix ${i + 1}/${total}: ${part}`,
    );
  }
});

test("splitXThreadParts converges cleanly across 9 -> 10 power-of-10 boundary", () => {
  // Craft 9 segments near ~270 chars plus a 10th trigger so total crosses 10
  const segments = Array.from(
    { length: 10 },
    (_, idx) => `Point ${idx + 1}: ${"a".repeat(260)}`,
  );
  const parts = splitXThreadParts(segments, 280);
  assert.ok(parts.length >= 10);
  for (const [idx, part] of parts.entries()) {
    assert.ok(part.length <= 280);
    assert.ok(part.startsWith(`${idx + 1}/${parts.length} `));
  }
});

test("exportDraft produces deterministic markdown, json, and channel_text exports", () => {
  const draft = makeDraft();

  const md1 = exportDraft(draft, "markdown");
  const md2 = exportDraft(draft, "markdown");
  assert.deepEqual(md1, md2);
  assert.equal(md1.filename, "q4-launch-playbook.linkedin.md");
  assert.equal(md1.mimeType, "text/markdown; charset=utf-8");
  assert.equal(md1.characterCount, md1.content.length);
  assert.ok(md1.content.includes("# Q4 Launch Playbook"));
  assert.ok(md1.content.includes("[entry] Q4 Win-Loss Learning (v2)"));
  assert.ok(md1.content.includes("#growth #b2b"));

  const jsonRes = exportDraft(draft, "json");
  assert.equal(jsonRes.filename, "q4-launch-playbook.linkedin.json");
  assert.equal(jsonRes.mimeType, "application/json; charset=utf-8");
  const parsed = JSON.parse(jsonRes.content) as Record<string, unknown>;
  assert.equal(parsed["schemaVersion"], 1);
  assert.equal(parsed["channel"], "linkedin");
  assert.equal(parsed["utmUrl"], draft.utmUrl);

  const threadDraft = makeDraft({
    channel: "x",
    format: "thread",
    bodyJson: {
      hook: "Thread hook about growth loops.",
      sections: [
        "Step 1: Ground every post in verified customer memory.",
        "Step 2: Measure with normalized UTM links.",
      ],
      cta: "Try the demo:",
      hashtags: ["growth"],
    },
  });
  const textRes = exportDraft(threadDraft, "channel_text");
  assert.equal(textRes.filename, "q4-launch-playbook.x.txt");
  assert.equal(textRes.mimeType, "text/plain; charset=utf-8");
  assert.ok(Array.isArray(textRes.threadParts));
  assert.ok((textRes.threadParts?.length ?? 0) >= 4);
  for (const part of textRes.threadParts ?? []) {
    assert.ok(part.length <= 280);
  }
});
