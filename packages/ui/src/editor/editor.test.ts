import assert from "node:assert/strict";
import test from "node:test";
import { getSchema } from "@tiptap/react";
import { MarkdownManager } from "@tiptap/markdown";
import {
  captureSelectionAnchor,
  createMarkdownEditorExtensions,
  defaultSlashCommands,
  filterSlashCommands,
  matchSlashCommand,
  needsMarkdownSourceEditor,
  resolveCommentAnchors,
  tokenizeCode,
} from "./index.ts";

test("matchSlashCommand supports anywhere-in-line triggers, ignores URLs, and filters by capabilities", () => {
  assert.equal(matchSlashCommand("hello"), null);
  assert.equal(matchSlashCommand("https://example.com/path"), null);
  assert.equal(matchSlashCommand("a/b"), null);

  const taskCanvasCommands = filterSlashCommands(defaultSlashCommands, {
    enableTables: true,
  });

  const inlineMatch = matchSlashCommand("hello /table", taskCanvasCommands);
  assert.ok(inlineMatch);
  assert.equal(inlineMatch.query, "table");
  assert.equal(inlineMatch.length, "/table".length);
  assert.deepEqual(
    inlineMatch.items.map((item) => item.name),
    ["Table"],
  );

  const inlineAllMatch = matchSlashCommand("hello /table");
  assert.ok(inlineAllMatch);
  assert.deepEqual(
    inlineAllMatch.items.map((item) => item.name),
    ["Table", "Table of contents"],
  );

  const all = matchSlashCommand("/");
  assert.ok(all);
  assert.equal(all.items.length, defaultSlashCommands.length);

  const headingMatch = matchSlashCommand("/heading 2");
  assert.ok(headingMatch);
  assert.deepEqual(
    headingMatch.items.map((item) => item.name),
    ["Heading 2"],
  );
  assert.equal(
    taskCanvasCommands.some((item) => item.name === "Table"),
    true,
  );
  for (const gated of ["Callout", "Toggle", "Table of contents", "Image"]) {
    assert.equal(
      taskCanvasCommands.some((item) => item.name === gated),
      false,
      `TaskCanvas should not see ${gated}`,
    );
  }

  const docsCommands = filterSlashCommands(defaultSlashCommands, {
    enableTables: true,
    enableCallouts: true,
    enableToggles: true,
    enableToc: true,
    allowImages: true,
  });
  for (const gated of [
    "Table",
    "Callout",
    "Toggle",
    "Table of contents",
    "Image",
  ]) {
    assert.equal(
      docsCommands.some((item) => item.name === gated),
      true,
      `Documents editor should see ${gated}`,
    );
  }
});

test("needsMarkdownSourceEditor enforces strict rules for tables, internal images, toggles, and TOC", () => {
  const tableMd = "| Name | Role |\n| --- | --- |\n| Ada | Engineer |\n";
  assert.equal(needsMarkdownSourceEditor(tableMd), false);
  assert.equal(needsMarkdownSourceEditor(tableMd, { allowTables: false }), true);

  assert.equal(needsMarkdownSourceEditor("<div>raw</div>"), true);
  assert.equal(
    needsMarkdownSourceEditor("![alt](https://example.com/a.png)"),
    true,
  );
  assert.equal(
    needsMarkdownSourceEditor("![alt](https://example.com/a.png)", {
      allowInternalImages: true,
    }),
    true,
  );

  const validImg =
    "![Diagram](/api/document-files/123e4567-e89b-12d3-a456-426614174000)";
  assert.equal(needsMarkdownSourceEditor(validImg), true);
  assert.equal(
    needsMarkdownSourceEditor(validImg, { allowInternalImages: true }),
    false,
  );
  assert.equal(
    needsMarkdownSourceEditor(
      "![Bad](/api/document-files/123e4567-e89b-12d3-a456-426614174000?dl=1)",
      { allowInternalImages: true },
    ),
    true,
  );

  const validToggle =
    "<details>\n<summary>Release notes</summary>\n\n- Shipped **Phase 3**\n\n</details>";
  assert.equal(needsMarkdownSourceEditor(validToggle), true);
  assert.equal(
    needsMarkdownSourceEditor(validToggle, { allowToggles: true }),
    false,
  );

  const unsafeToggleAttr =
    '<details onclick="alert(1)">\n<summary>Bad</summary>\n\nHi\n\n</details>';
  assert.equal(
    needsMarkdownSourceEditor(unsafeToggleAttr, { allowToggles: true }),
    true,
  );

  const unsafeSummaryTag =
    "<details>\n<summary><script>x</script></summary>\n\nHi\n\n</details>";
  assert.equal(
    needsMarkdownSourceEditor(unsafeSummaryTag, { allowToggles: true }),
    true,
  );

  const unsafeInnerImg =
    '<details>\n<summary>Safe title</summary>\n\n<img src="x" onerror="alert(1)">\n\n</details>';
  assert.equal(
    needsMarkdownSourceEditor(unsafeInnerImg, { allowToggles: true }),
    true,
  );

  const compactUnsafeInner =
    "<details>\n<summary>Safe</summary>\n<script>alert(1)</script>\n</details>";
  assert.equal(
    needsMarkdownSourceEditor(compactUnsafeInner, { allowToggles: true }),
    true,
  );

  assert.equal(needsMarkdownSourceEditor("[[toc]]"), true);
  assert.equal(needsMarkdownSourceEditor("[[toc]]", { allowToc: true }), false);

  assert.equal(needsMarkdownSourceEditor("#### Deep heading"), true);
  assert.equal(
    needsMarkdownSourceEditor("### Supported heading\n\n- [x] Done"),
    false,
  );
});

test("GFM table Markdown round-trips through @tiptap/extension-table and @tiptap/markdown", () => {
  const extensions = createMarkdownEditorExtensions({ enableTables: true });
  const manager = new MarkdownManager({ extensions });

  const input = [
    "| Feature | Status | Owner |",
    "| --- | --- | --- |",
    "| Popover | Done | Core |",
    "| DataTable | In Progress | Platform |",
  ].join("\n");

  const parsed = manager.parse(input);
  const tableNode = parsed.content?.find((node) => node.type === "table");
  assert.ok(tableNode, "expected parsed document to contain a table node");
  assert.equal(tableNode.content?.length, 3);

  const serialized = manager.serialize(parsed).trim();
  const reparsed = manager.parse(serialized);
  const reparsedTable = reparsed.content?.find((node) => node.type === "table");

  assert.deepEqual(reparsedTable, tableNode);
});

test("Callouts, toggles, TOC, code blocks, and internal images round-trip cleanly", () => {
  const extensions = createMarkdownEditorExtensions({
    enableTables: true,
    enableCallouts: true,
    enableToggles: true,
    enableToc: true,
    enableCodeHighlight: true,
    allowInternalImages: true,
  });
  const manager = new MarkdownManager({ extensions });

  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  const input = [
    "[[toc]]",
    "",
    "# Architecture",
    "",
    "> [!WARNING]",
    "> Keep **backups** verified.",
    "",
    "> Regular quote stays a blockquote.",
    "",
    "<details>",
    "<summary>Implementation details</summary>",
    "",
    "Inside toggle paragraph.",
    "",
    "</details>",
    "",
    `![Architecture [v1] (draft)](/api/document-files/${uuid})`,
    "",
    "```ts",
    "const ready = true;",
    "```",
  ].join("\n");

  const parsed = manager.parse(input);
  const types = (parsed.content ?? []).map((node) => node.type);
  assert.deepEqual(types, [
    "toc",
    "heading",
    "callout",
    "blockquote",
    "toggle",
    "image",
    "codeBlock",
  ]);

  const calloutNode = parsed.content?.find((node) => node.type === "callout");
  assert.equal(calloutNode?.attrs?.variant, "warning");

  const toggleNode = parsed.content?.find((node) => node.type === "toggle");
  assert.equal(toggleNode?.attrs?.summary, "Implementation details");

  const imageNode = parsed.content?.find((node) => node.type === "image");
  assert.equal(imageNode?.attrs?.src, `/api/document-files/${uuid}`);
  assert.equal(imageNode?.attrs?.alt, "Architecture [v1] (draft)");

  const serialized = manager.serialize(parsed);
  assert.match(serialized, /^\[\[toc\]\]/m);
  assert.match(serialized, /> \[!WARNING\]/);
  assert.match(serialized, /<details>\n<summary>Implementation details<\/summary>/);
  assert.match(
    serialized,
    /!\[Architecture \\\[v1\\\] \\\(draft\\\)\]\(\/api\/document-files\/123e4567-e89b-12d3-a456-426614174000\)/,
  );

  // External images are rejected by DocumentImage parseMarkdown
  const rejected = manager.parse("![Evil](https://example.com/evil.png)");
  assert.equal(
    rejected.content?.some((node) => node.type === "image"),
    false,
  );

  const tokens = tokenizeCode("const x = 'hi'; // comment", "ts");
  assert.equal(tokens.some((t) => t.kind === "keyword"), true);
  assert.equal(tokens.some((t) => t.kind === "string"), true);
  assert.equal(tokens.some((t) => t.kind === "comment"), true);
});

test("resolveCommentAnchors disambiguates repeated quotes with prefix/suffix and detects orphans", () => {
  const extensions = createMarkdownEditorExtensions({ enableCommentAnchors: true });
  const schema = getSchema(extensions);
  const doc = schema.node("doc", null, [
    schema.node("paragraph", null, [schema.text("Alpha target one")]),
    schema.node("paragraph", null, [schema.text("Beta target two")]),
  ]);

  // Capture selection spanning across paragraphs using "\n" block separator
  const crossAnchor = captureSelectionAnchor(doc, 14, 23);
  assert.ok(crossAnchor);
  assert.equal(crossAnchor.quote, "one\nBeta");

  // Disambiguate repeated "target" via prefix/suffix
  const result = resolveCommentAnchors(doc, [
    {
      id: "t1",
      status: "open",
      anchorQuote: "target",
      anchorPrefix: "Beta ",
      anchorSuffix: " two",
    },
    {
      id: "t2",
      status: "open",
      anchorQuote: "one\nBeta",
      anchorPrefix: "Alpha target ",
      anchorSuffix: " target two",
    },
    {
      id: "t3",
      status: "open",
      anchorQuote: "missing passage",
    },
  ]);

  assert.deepEqual(result.orphanedIds, ["t3"]);
  assert.equal(result.resolved.length, 2);

  const betaMatch = result.resolved.find((r) => r.id === "t1")!;
  assert.equal(doc.textBetween(betaMatch.from, betaMatch.to, "\n"), "target");
  assert.equal(
    doc.textBetween(betaMatch.from - 5, betaMatch.to + 4, "\n"),
    "Beta target two",
  );

  const crossMatch = result.resolved.find((r) => r.id === "t2")!;
  assert.equal(doc.textBetween(crossMatch.from, crossMatch.to, "\n"), "one\nBeta");
});
