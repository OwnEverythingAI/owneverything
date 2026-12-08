import assert from "node:assert/strict";
import test from "node:test";
import { getSchema } from "@tiptap/react";
import { MarkdownManager } from "@tiptap/markdown";
import {
  buildDocTextIndex,
  captureSelectionAnchor,
  createMarkdownEditorExtensions,
  defaultSlashCommands,
  filterSlashCommands,
  MAX_EMBED_CONFIG_BYTES,
  matchMentionTrigger,
  matchSlashCommand,
  needsMarkdownSourceEditor,
  parseEmbedDirectiveBlock,
  parseRecordHref,
  resolveCommentAnchors,
  sanitizeEmbedConfig,
  serializeEmbedDirective,
} from "./index.ts";

test("parseEmbedDirectiveBlock, serializeEmbedDirective, and sanitizeEmbedConfig handle single/multi-line JSON, >8KB, and prototype pollution", () => {
  // Single-line JSON
  const single = parseEmbedDirectiveBlock(
    ':::embed{module="projects" view="issues" label="Active Sprint"}\n{"limit":10,"layout":"board"}\n:::',
  );
  assert.deepEqual(single, {
    module: "projects",
    view: "issues",
    label: "Active Sprint",
    config: { limit: 10, layout: "board" },
  });

  // Multi-line pretty-printed JSON
  const multi = parseEmbedDirectiveBlock(
    [
      ':::embed{module="crm" view="records"}',
      "{",
      '  "entity": "deal",',
      '  "stageKey": "qualified",',
      '  "limit": 15',
      "}",
      ":::",
    ].join("\n"),
  );
  assert.deepEqual(multi, {
    module: "crm",
    view: "records",
    label: "",
    config: { entity: "deal", stageKey: "qualified", limit: 15 },
  });

  // Empty config
  const empty = parseEmbedDirectiveBlock(
    ':::embed{module="projects" view="issues"}\n:::',
  );
  assert.deepEqual(empty, {
    module: "projects",
    view: "issues",
    label: "",
    config: {},
  });
  assert.equal(
    serializeEmbedDirective({ module: "projects", view: "issues", config: {} }),
    ':::embed{module="projects" view="issues"}\n:::',
  );

  // Deterministic sorted-key single-line serialization
  const serialized = serializeEmbedDirective({
    module: "projects",
    view: "issues",
    label: 'Sprint "Q4"\nBoard',
    config: { zKey: 1, aKey: { d: 2, b: 3 } },
  });
  assert.equal(
    serialized,
    ':::embed{module="projects" view="issues" label="Sprint Q4 Board"}\n{"aKey":{"b":3,"d":2},"zKey":1}\n:::',
  );
  assert.deepEqual(parseEmbedDirectiveBlock(serialized), {
    module: "projects",
    view: "issues",
    label: "Sprint Q4 Board",
    config: { aKey: { b: 3, d: 2 }, zKey: 1 },
  });

  // Prototype pollution keys stripped and Object.prototype untouched
  const pollutedInput =
    ':::embed{module="projects" view="issues"}\n{"__proto__":{"pwned":true},"constructor":{"bad":1},"prototype":{"bad":2},"limit":5}\n:::';
  const sanitizedParsed = parseEmbedDirectiveBlock(pollutedInput);
  assert.ok(sanitizedParsed);
  assert.equal(({} as { pwned?: unknown }).pwned, undefined);
  assert.equal(Object.hasOwn(sanitizedParsed.config, "__proto__"), false);
  assert.equal(Object.hasOwn(sanitizedParsed.config, "constructor"), false);
  assert.equal(Object.hasOwn(sanitizedParsed.config, "prototype"), false);
  assert.deepEqual(sanitizedParsed.config, { limit: 5 });

  const directSanitized = sanitizeEmbedConfig(
    JSON.parse('{"__proto__":{"pwned":true},"constructor":1,"ok":"yes"}'),
  );
  assert.equal(Object.hasOwn(directSanitized, "__proto__"), false);
  assert.equal(Object.hasOwn(directSanitized, "constructor"), false);
  assert.equal(directSanitized["ok"], "yes");

  // Oversized JSON (> 8 KiB) rejected
  const hugeValue = "x".repeat(MAX_EMBED_CONFIG_BYTES + 10);
  assert.equal(
    parseEmbedDirectiveBlock(
      `:::embed{module="projects" view="issues"}\n{"query":"${hugeValue}"}\n:::`,
    ),
    null,
  );

  // Invalid slugs / non-object JSON / invalid JSON rejected
  assert.equal(
    parseEmbedDirectiveBlock(':::embed{module="../evil" view="issues"}\n:::'),
    null,
  );
  assert.equal(
    parseEmbedDirectiveBlock(':::embed{module="projects" view="issues"}\n[1,2,3]\n:::'),
    null,
  );
  assert.equal(
    parseEmbedDirectiveBlock(':::embed{module="projects" view="issues"}\n{bad json\n:::'),
    null,
  );
});

test("needsMarkdownSourceEditor handles allowEmbeds, multi-line/malformed directives, and fenced code immunity", () => {
  const validMulti = [
    "# Roadmap",
    "",
    ':::embed{module="projects" view="issues" label="Sprint"}',
    "{",
    '  "layout": "board",',
    '  "limit": 12',
    "}",
    ":::",
  ].join("\n");

  assert.equal(needsMarkdownSourceEditor(validMulti), true);
  assert.equal(
    needsMarkdownSourceEditor(validMulti, { allowEmbeds: false }),
    true,
  );
  assert.equal(
    needsMarkdownSourceEditor(validMulti, { allowEmbeds: true }),
    false,
  );

  // Malformed / oversized / unclosed directives always force source editor
  assert.equal(
    needsMarkdownSourceEditor(
      ':::embed{module="projects" view="issues"}\n{not json}\n:::',
      { allowEmbeds: true },
    ),
    true,
  );
  assert.equal(
    needsMarkdownSourceEditor(
      `:::embed{module="projects" view="issues"}\n{"q":"${"a".repeat(MAX_EMBED_CONFIG_BYTES)}"}\n:::`,
      { allowEmbeds: true },
    ),
    true,
  );
  assert.equal(
    needsMarkdownSourceEditor(
      ':::embed{module="projects" view="issues"}\n{"layout":"list"}',
      { allowEmbeds: true },
    ),
    true,
  );

  // Fenced code immunity: malformed or embed syntax inside fenced code stays rich-editable
  const fencedMd = [
    "# Docs",
    "",
    "```markdown",
    ':::embed{module="projects" view="issues"}',
    "{not valid json inside code fence",
    ":::",
    "```",
    "",
    "~~~",
    ':::embed{module="bad/slug" view="bad"}',
    "~~~",
  ].join("\n");
  assert.equal(
    needsMarkdownSourceEditor(fencedMd, { allowEmbeds: false }),
    false,
  );
  assert.equal(
    needsMarkdownSourceEditor(fencedMd, { allowEmbeds: true }),
    false,
  );
});

test("parseRecordHref validates canonical workspace paths and rejects external or unsafe URLs", () => {
  const docUuid = "123E4567-E89B-12D3-A456-426614174000";
  assert.deepEqual(parseRecordHref(`/documents?documentId=${docUuid}`), {
    module: "documents",
    type: "document",
    id: docUuid.toLowerCase(),
  });
  assert.deepEqual(
    parseRecordHref(
      "/projects?recordModule=projects&recordType=task&recordId=task-42",
    ),
    {
      module: "projects",
      type: "task",
      id: "task-42",
    },
  );
  assert.deepEqual(
    parseRecordHref(
      `/crm?recordModule=crm&recordType=custom-record&recordId=${docUuid}`,
    ),
    {
      module: "crm",
      type: "custom-record",
      id: docUuid.toLowerCase(),
    },
  );

  // Rejects external, protocol-relative, script/data URLs, and malformed IDs
  for (const rejected of [
    "https://example.com/documents?documentId=123e4567-e89b-12d3-a456-426614174000",
    "http://localhost/projects?recordModule=projects&recordType=task&recordId=t1",
    "//evil.example/projects?recordModule=projects&recordType=task&recordId=t1",
    "javascript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "/documents?documentId=not-a-uuid",
    "/projects?recordModule=../bad&recordType=task&recordId=1",
    "/projects?recordModule=projects&recordType=task&recordId=",
  ]) {
    assert.equal(parseRecordHref(rejected), null, `Expected null for ${rejected}`);
  }
});

test("EmbedBlock and RecordMention round-trip through MarkdownManager while keeping external links and code literal", () => {
  const extensions = createMarkdownEditorExtensions({
    enableTables: true,
    enableCodeHighlight: true,
    enableEmbeds: true,
    enableRecordMentions: true,
  });
  const manager = new MarkdownManager({ extensions });
  const docUuid = "123e4567-e89b-12d3-a456-426614174000";
  const taskUuid = "223e4567-e89b-12d3-a456-426614174000";

  const input = [
    `See [\\[BUG\\] Fix \\\\ Auth](/projects?recordModule=projects&recordType=task&recordId=${taskUuid}) and [Spec](/documents?documentId=${docUuid}).`,
    "",
    "External [Docs](https://example.com/docs) and inline code `[/projects?recordModule=projects&recordType=task&recordId=123](/projects?recordModule=projects&recordType=task&recordId=123)` stay literal.",
    "",
    ':::embed{module="projects" view="issues" label="Sprint Board"}',
    "{",
    '  "layout": "board",',
    '  "limit": 10',
    "}",
    ":::",
    "",
    "```md",
    `[Literal](/documents?documentId=${docUuid})`,
    ":::embed{module=\"projects\" view=\"issues\"}",
    ":::",
    "```",
  ].join("\n");

  const parsed = manager.parse(input);
  const firstPara = parsed.content?.[0];
  assert.equal(firstPara?.type, "paragraph");
  const mentionNodes = (firstPara?.content ?? []).filter(
    (node) => node.type === "recordMention",
  );
  assert.equal(mentionNodes.length, 2);
  assert.deepEqual(mentionNodes[0]?.attrs, {
    module: "projects",
    type: "task",
    id: taskUuid,
    label: "[BUG] Fix \\ Auth",
    href: `/projects?recordModule=projects&recordType=task&recordId=${taskUuid}`,
  });
  assert.deepEqual(mentionNodes[1]?.attrs, {
    module: "documents",
    type: "document",
    id: docUuid,
    label: "Spec",
    href: `/documents?documentId=${docUuid}`,
  });

  // External link stays a link mark (not recordMention); inline code stays text with code mark
  const secondPara = parsed.content?.[1];
  assert.equal(secondPara?.type, "paragraph");
  const secondTypes = (secondPara?.content ?? []).map((n) => n.type);
  assert.equal(secondTypes.includes("recordMention"), false);
  const externalLinkNode = (secondPara?.content ?? []).find((n) =>
    n.marks?.some((m) => m.type === "link"),
  );
  assert.equal(externalLinkNode?.text, "Docs");
  const inlineCodeNode = (secondPara?.content ?? []).find((n) =>
    n.marks?.some((m) => m.type === "code"),
  );
  assert.ok(inlineCodeNode?.text?.includes("recordModule=projects"));

  // Embed block parsed with normalized config
  const embedNode = parsed.content?.find((n) => n.type === "embedBlock");
  assert.ok(embedNode);
  assert.deepEqual(embedNode.attrs, {
    module: "projects",
    view: "issues",
    label: "Sprint Board",
    config: { layout: "board", limit: 10 },
  });

  // Fenced code block remains literal codeBlock
  const codeNode = parsed.content?.find((n) => n.type === "codeBlock");
  assert.ok(codeNode);

  // Serialize -> parse is lossless & idempotent
  const serialized = manager.serialize(parsed);
  assert.match(
    serialized,
    /\[\\\[BUG\\\] Fix \\\\ Auth\]\(\/projects\?recordModule=projects&recordType=task&recordId=223e4567-e89b-12d3-a456-426614174000\)/,
  );
  assert.match(
    serialized,
    /:::embed\{module="projects" view="issues" label="Sprint Board"\}\n\{"layout":"board","limit":10\}\n:::/,
  );

  const reparsed = manager.parse(serialized);
  assert.deepEqual(reparsed, parsed);
});

test("RecordMention renderText preserves CommentAnchors buildDocTextIndex character offsets", () => {
  const extensions = createMarkdownEditorExtensions({
    enableCommentAnchors: true,
    enableRecordMentions: true,
  });
  const schema = getSchema(extensions);
  const doc = schema.node("doc", null, [
    schema.node("paragraph", null, [
      schema.text("See "),
      schema.node("recordMention", {
        module: "projects",
        type: "task",
        id: "t-1",
        label: "ENG-42 Auth",
        href: "/projects?recordModule=projects&recordType=task&recordId=t-1",
      }),
      schema.text(" for rollout plan."),
    ]),
  ]);

  const expectedText = "See ENG-42 Auth for rollout plan.";
  assert.equal(doc.textBetween(0, doc.content.size, "\n"), expectedText);
  const index = buildDocTextIndex(doc);
  assert.equal(index.text, expectedText);

  // "rollout plan" starts after "See " (4) + recordMention (nodeSize 1) + " for " (5) inside paragraph (+1)
  const from = 1 + 4 + 1 + 5;
  const to = from + "rollout plan".length;
  const anchor = captureSelectionAnchor(doc, from, to);
  assert.ok(anchor);
  assert.equal(anchor.quote, "rollout plan");
  assert.equal(anchor.prefix, "See ENG-42 Auth for ");
  assert.equal(anchor.suffix, ".");

  const resolved = resolveCommentAnchors(doc, [
    {
      id: "thread-1",
      status: "open",
      anchorQuote: anchor.quote,
      anchorPrefix: anchor.prefix,
      anchorSuffix: anchor.suffix,
    },
  ]);
  assert.deepEqual(resolved.orphanedIds, []);
  assert.equal(resolved.resolved.length, 1);
  assert.equal(resolved.resolved[0]?.from, from);
  assert.equal(resolved.resolved[0]?.to, to);
  assert.equal(
    doc.textBetween(resolved.resolved[0]!.from, resolved.resolved[0]!.to, "\n"),
    "rollout plan",
  );
});

test("matchMentionTrigger ignores emails and whitespace after @ while matching @ and [[ cleanly", () => {
  assert.equal(matchMentionTrigger("ada@acme.com"), null);
  assert.equal(matchMentionTrigger("Email me at a@b.co"), null);
  assert.equal(matchMentionTrigger("at @ 5pm"), null);
  assert.equal(matchMentionTrigger("hello world"), null);
  assert.equal(matchMentionTrigger("[[closed]"), null);

  assert.deepEqual(matchMentionTrigger("@"), {
    trigger: "@",
    query: "",
    length: 1,
  });
  assert.deepEqual(matchMentionTrigger("Assign @ENG-12"), {
    trigger: "@",
    query: "ENG-12",
    length: 7,
  });
  assert.deepEqual(matchMentionTrigger("Link @Acme Corp"), {
    trigger: "@",
    query: "Acme Corp",
    length: 10,
  });
  assert.deepEqual(matchMentionTrigger("[["), {
    trigger: "[[",
    query: "",
    length: 2,
  });
  assert.deepEqual(matchMentionTrigger("Check [[Q4 Roadmap"), {
    trigger: "[[",
    query: "Q4 Roadmap",
    length: 12,
  });
});

test("/embed slash command is gated on enableEmbeds capability", () => {
  const withoutEmbeds = filterSlashCommands(defaultSlashCommands, {
    enableTables: true,
    enableEmbeds: false,
  });
  assert.equal(
    withoutEmbeds.some((c) => c.name === "Embed view"),
    false,
  );

  const withEmbeds = filterSlashCommands(defaultSlashCommands, {
    enableTables: true,
    enableEmbeds: true,
  });
  assert.equal(
    withEmbeds.some((c) => c.name === "Embed view"),
    true,
  );

  const match = matchSlashCommand("/embed", withEmbeds);
  assert.ok(match);
  assert.deepEqual(
    match.items.map((c) => c.name),
    ["Embed view"],
  );
});
