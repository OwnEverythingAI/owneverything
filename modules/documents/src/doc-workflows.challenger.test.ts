import assert from "node:assert/strict";
import test from "node:test";
import { marked } from "marked";
import { extractActionableItemsFromMarkdown } from "./doc-workflows.tsx";

test("extractActionableItemsFromMarkdown is immune to global marked.use({ gfm: false }) and broken global extensions", () => {
  const prevDefaults = { ...marked.defaults };
  try {
    marked.use({
      gfm: false,
      extensions: [
        {
          name: "poisonList",
          level: "block",
          start(src: string) {
            return src.indexOf("- [ ]");
          },
          tokenizer(src: string) {
            if (src.startsWith("- [ ]")) {
              throw new Error("Global marked polluted!");
            }
            return undefined;
          },
        },
      ],
    });

    const md = [
      "- [ ] First unchecked task",
      "- [x] Completed task",
      "- [ ] Second unchecked task",
    ].join("\n");
    assert.deepEqual(extractActionableItemsFromMarkdown(md), [
      "First unchecked task",
      "Second unchecked task",
    ]);
  } finally {
    marked.setOptions(prevDefaults);
  }
});

test("extractActionableItemsFromMarkdown ignores - [ ] lines inside nested :::embed blocks, TOC, and fenced code, while extracting nested tasks and unescaping mention labels", () => {
  const md = [
    "[[toc]]",
    "[TOC]",
    "",
    ':::embed{module="projects" view="issues" label="Sprint"}',
    "{",
    '  "query": "- [ ] Fake embed task in JSON",',
    "  - [ ] Raw fake checklist inside embed body",
    "}",
    ":::",
    "",
    "```markdown",
    "- [ ] Fake task inside backtick fence",
    ':::embed{module="crm" view="records"}',
    ":::",
    "```",
    "",
    "~~~",
    "- [ ] Fake task inside tilde fence",
    "~~~",
    "",
    "- [x] Completed parent task",
    "  - [ ] Nested unchecked child task",
    "- [ ] Call [Acme \\[Beta\\] & Co](/crm?recordModule=crm&recordType=company&recordId=123e4567-e89b-12d3-a456-426614174000)",
  ].join("\n");

  assert.deepEqual(extractActionableItemsFromMarkdown(md), [
    "Nested unchecked child task",
    "Call Acme [Beta] & Co",
  ]);
});

test("extractActionableItemsFromMarkdown enforces 25-item cap and 200-char clamp across checklists, plain lists, and fallback sentences", () => {
  const longText = "Z".repeat(250);

  // Plain list fallback
  const plainList = Array.from(
    { length: 30 },
    (_, i) => `- Bullet ${i + 1} ${longText}`,
  ).join("\n");
  const plainExtracted = extractActionableItemsFromMarkdown(plainList);
  assert.equal(plainExtracted.length, 25);
  assert.ok(plainExtracted.every((t) => t.length === 200));

  // Sentence / line fallback with headings, blockquotes, horizontal rules, details, and callouts
  const fallbackMd = [
    "[[toc]]",
    "---",
    "<details>",
    "<summary>Notes</summary>",
    "> [!NOTE]",
    ...Array.from(
      { length: 30 },
      (_, i) => `> Line ${i + 1} ${longText}.`,
    ),
    "</details>",
  ].join("\n");
  const fallbackExtracted = extractActionableItemsFromMarkdown(fallbackMd);
  assert.equal(fallbackExtracted.length, 25);
  assert.ok(fallbackExtracted.every((t) => t.length <= 200));
  assert.equal(
    fallbackExtracted.some((t) => t.includes("[!NOTE]") || t.includes("<details>")),
    false,
  );
});
