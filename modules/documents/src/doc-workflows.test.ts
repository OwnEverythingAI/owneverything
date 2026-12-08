import assert from "node:assert/strict";
import test from "node:test";
import { MarkdownManager } from "@tiptap/markdown";
import { createMarkdownEditorExtensions } from "@owneverything/ui/editor";
import { extractActionableItemsFromMarkdown } from "./doc-workflows.tsx";

test("extractActionableItemsFromMarkdown strips fenced code, embed directives, and TOC before extraction", () => {
  const md = [
    "[[toc]]",
    "",
    "# Sprint Plan",
    "",
    ':::embed{module="projects" view="issues" label="Existing"}',
    "{",
    '  "layout": "list",',
    '  "limit": 20',
    "}",
    ":::",
    "",
    "```markdown",
    "- [ ] Fake task inside code fence",
    "- Fake bullet inside code fence",
    "```",
    "",
    "~~~",
    "- [ ] Fake task inside tilde fence",
    "~~~",
    "",
    "- [ ] Ship live embeds",
    "- [x] Already completed item",
    "* [ ] Wire mention chips",
    "- Plain bullet ignored when unchecked tasks exist",
  ].join("\n");

  assert.deepEqual(extractActionableItemsFromMarkdown(md), [
    "Ship live embeds",
    "Wire mention chips",
  ]);
});

test("extractActionableItemsFromMarkdown returns empty when only checked tasks exist, and falls back to bullets/lines otherwise", () => {
  assert.deepEqual(
    extractActionableItemsFromMarkdown("- [x] Done one\n- [x] Done two"),
    [],
  );

  // Fallback to plain bullet / ordered list items
  assert.deepEqual(
    extractActionableItemsFromMarkdown(
      [
        "# Release Checklist",
        "",
        "1. Verify **database** migrations",
        "2. Check [API snapshot](/documents?documentId=123e4567-e89b-12d3-a456-426614174000)",
        "- Publish `release` notes",
      ].join("\n"),
    ),
    [
      "Verify database migrations",
      "Check API snapshot",
      "Publish release notes",
    ],
  );

  // Fallback to non-empty lines/sentences stripping headings, blockquotes, and callout tags
  assert.deepEqual(
    extractActionableItemsFromMarkdown(
      [
        "## Follow-up Actions",
        "",
        "> [!WARNING]",
        "> Rotate webhook secrets before Friday. Notify security team.",
        "",
        "Schedule architecture review",
      ].join("\n"),
    ),
    [
      "Follow-up Actions",
      "Rotate webhook secrets before Friday.",
      "Notify security team.",
      "Schedule architecture review",
    ],
  );

  assert.deepEqual(extractActionableItemsFromMarkdown("   \n[[toc]]\n"), []);
});

test("extractActionableItemsFromMarkdown enforces max 25 items and 200 char title clamp", () => {
  const longTitle = "A".repeat(260);
  const items = Array.from({ length: 35 }, (_, i) => `- [ ] Task ${i + 1} ${longTitle}`);
  const extracted = extractActionableItemsFromMarkdown(items.join("\n"));

  assert.equal(extracted.length, 25);
  for (const title of extracted) {
    assert.ok(title.length <= 200);
    assert.equal(title.length, 200);
  }
});

test("extractActionableItemsFromMarkdown is immune to Tiptap MarkdownManager initializing custom tokenizers", () => {
  new MarkdownManager({
    extensions: createMarkdownEditorExtensions({
      enableTables: true,
      enableCallouts: true,
      enableToggles: true,
      enableToc: true,
      enableCodeHighlight: true,
      allowInternalImages: true,
      enableEmbeds: true,
      enableRecordMentions: true,
    }),
  });

  const md = [
    "Overview paragraph",
    "",
    "- [ ] Unchecked item one",
    "- [x] Checked item skipped",
    "- [ ] Unchecked item two",
  ].join("\n");

  assert.deepEqual(extractActionableItemsFromMarkdown(md), [
    "Unchecked item one",
    "Unchecked item two",
  ]);
});
