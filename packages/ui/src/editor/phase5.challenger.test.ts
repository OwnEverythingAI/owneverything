import assert from "node:assert/strict";
import test from "node:test";
import { TextSelection, EditorState } from "@tiptap/pm/state";
import { getSchema, type Editor } from "@tiptap/react";
import { MarkdownManager } from "@tiptap/markdown";
import { marked } from "marked";
import {
  buildDocTextIndex,
  captureSelectionAnchor,
  createMarkdownEditorExtensions,
  MAX_EMBED_CONFIG_BYTES,
  matchEmbedDirectiveAtStart,
  matchMentionTrigger,
  mentionTriggerFromEditor,
  needsMarkdownSourceEditor,
  parseEmbedDirectiveBlock,
  parseRecordHref,
  resolveCommentAnchors,
  sanitizeEmbedConfig,
  sanitizeEmbedLabel,
  serializeEmbedDirective,
} from "./index.ts";

function makeEditorShim(state: EditorState, isEditable = true): Editor {
  const activeMarks = () => {
    const { selection } = state;
    if (selection.empty) {
      return state.storedMarks ?? selection.$from.marks();
    }
    return selection.$from.marks();
  };
  return {
    state,
    isEditable,
    isActive(name: string) {
      const markType = state.schema.marks[name];
      if (!markType) return false;
      return activeMarks().some((m) => m.type === markType);
    },
  } as unknown as Editor;
}

test("embed sanitization strips __proto__/constructor/prototype at arbitrary nesting depths and enforces byte/depth/entry bounds", () => {
  const deepPoison = JSON.parse(
    JSON.stringify({
      __proto__: { pollutedRoot: true },
      constructor: { prototype: { pollutedCtor: true } },
      prototype: { pollutedProto: true },
      lvl1: {
        __proto__: { a: 1 },
        constructor: "bad",
        prototype: "bad",
        lvl2: {
          lvl3: {
            lvl4: {
              lvl5: {
                __proto__: { deepPollute: true },
                constructor: 123,
                prototype: 456,
                lvl6: {
                  __proto__: { deepestPollute: true },
                  ok: "keep-at-6",
                  lvl7: { tooDeep: "dropped" },
                },
                arrAt5: [
                  { __proto__: { arrPollute: true }, keep: true },
                  "ok",
                ],
              },
            },
          },
        },
      },
      arrAt0: [{ nested: { a: { b: { c: { d: { e: "too-deep" } } } } } }],
    }),
  ) as Record<string, unknown>;
  deepPoison["nanVal"] = Number.NaN;
  deepPoison["infVal"] = Number.POSITIVE_INFINITY;

  // Re-attach own __proto__/constructor/prototype directly on parsed object
  const rawPayload =
    '{"__proto__":{"polluted":true},"constructor":{"x":1},"prototype":{"y":2},"lvl1":{"__proto__":{"a":1},"constructor":"bad","lvl2":{"lvl3":{"lvl4":{"lvl5":{"__proto__":{"b":2},"ok5":"keep5","lvl6":{"__proto__":{"c":3},"droppedAt7":1}}}}}}}';

  const parsed = parseEmbedDirectiveBlock(
    `:::embed{module="projects" view="issues"}\n${rawPayload}\n:::`,
  );
  assert.ok(parsed);
  assert.equal(({} as { polluted?: unknown }).polluted, undefined);
  assert.equal(({} as { a?: unknown }).a, undefined);
  assert.equal(({} as { b?: unknown }).b, undefined);
  assert.equal(({} as { c?: unknown }).c, undefined);

  const cfg = parsed.config as any;
  assert.equal(Object.hasOwn(cfg, "__proto__"), false);
  assert.equal(Object.hasOwn(cfg, "constructor"), false);
  assert.equal(Object.hasOwn(cfg, "prototype"), false);
  assert.equal(Object.hasOwn(cfg.lvl1, "__proto__"), false);
  assert.equal(Object.hasOwn(cfg.lvl1, "constructor"), false);
  const lvl5 = cfg.lvl1.lvl2.lvl3.lvl4.lvl5;
  assert.equal(Object.hasOwn(lvl5, "__proto__"), false);
  assert.equal(lvl5.ok5, "keep5");
  const lvl6 = lvl5.lvl6;
  assert.equal(Object.hasOwn(lvl6, "__proto__"), false);
  assert.equal(Object.hasOwn(lvl6, "droppedAt7"), false);

  // Also test sanitizeEmbedConfig directly with non-finite numbers and depth
  const direct = sanitizeEmbedConfig(deepPoison) as any;
  assert.equal(Object.hasOwn(direct, "nanVal"), false);
  assert.equal(Object.hasOwn(direct, "infVal"), false);
  assert.equal(
    Object.hasOwn(direct.lvl1.lvl2.lvl3.lvl4.lvl5.lvl6, "lvl7"),
    false,
  );
  assert.equal(
    Object.hasOwn(direct.lvl1.lvl2.lvl3.lvl4.lvl5.lvl6, "ok"),
    false,
  );

  // Exact 8192 UTF-8 bytes accepted, 8193 UTF-8 bytes rejected
  const prefix = '{"q":"';
  const suffix = '"}';
  const exactAscii = prefix + "a".repeat(MAX_EMBED_CONFIG_BYTES - prefix.length - suffix.length) + suffix;
  assert.equal(Buffer.byteLength(exactAscii, "utf8"), MAX_EMBED_CONFIG_BYTES);
  assert.ok(
    parseEmbedDirectiveBlock(`:::embed{module="projects" view="issues"}\n${exactAscii}\n:::`),
  );

  const overAscii = prefix + "a".repeat(MAX_EMBED_CONFIG_BYTES - prefix.length - suffix.length + 1) + suffix;
  assert.equal(Buffer.byteLength(overAscii, "utf8"), MAX_EMBED_CONFIG_BYTES + 1);
  assert.equal(
    parseEmbedDirectiveBlock(`:::embed{module="projects" view="issues"}\n${overAscii}\n:::`),
    null,
  );

  // Multi-byte UTF-8 (<8192 JS UTF-16 code units, >8192 UTF-8 bytes) MUST be rejected
  const multiByteQuery = "🚀".repeat(2100); // 4200 UTF-16 chars, 8400 UTF-8 bytes
  assert.ok(multiByteQuery.length < MAX_EMBED_CONFIG_BYTES);
  assert.equal(
    parseEmbedDirectiveBlock(
      `:::embed{module="projects" view="issues"}\n{"q":"${multiByteQuery}"}\n:::`,
    ),
    null,
  );
});

test("embed directive parser rejects invalid slugs, dangerous labels, and preserves fenced code blocks", () => {
  const badSlugs = [
    "../crm",
    "Projects",
    "projects view",
    "<script>",
    "1projects",
    "",
    "a".repeat(81),
  ];
  for (const bad of badSlugs) {
    assert.equal(
      parseEmbedDirectiveBlock(`:::embed{module="${bad}" view="issues"}\n:::`),
      null,
      `Expected null for bad module slug: ${bad}`,
    );
    assert.equal(
      parseEmbedDirectiveBlock(`:::embed{module="projects" view="${bad}"}\n:::`),
      null,
      `Expected null for bad view slug: ${bad}`,
    );
  }

  // Labels with }, quotes, newlines, or XSS strings
  assert.equal(
    parseEmbedDirectiveBlock(
      ':::embed{module="projects" view="issues" label="a}b"}\n:::',
    ),
    null,
  );
  assert.equal(
    needsMarkdownSourceEditor(
      ':::embed{module="projects" view="issues" label="a}b"}\n:::',
      { allowEmbeds: true },
    ),
    true,
  );
  assert.equal(
    parseEmbedDirectiveBlock(
      ':::embed{module="projects" view="issues" label="line1\nline2"}\n:::',
    ),
    null,
  );

  const cleanXssLabel = sanitizeEmbedLabel(
    '"><img src=x onerror=alert(1)>}\n{bad\'quote',
  );
  assert.equal(cleanXssLabel.includes("}"), false);
  assert.equal(cleanXssLabel.includes("{"), false);
  assert.equal(cleanXssLabel.includes('"'), false);
  assert.equal(cleanXssLabel.includes("'"), false);
  assert.equal(cleanXssLabel.includes("\n"), false);

  const serializedXss = serializeEmbedDirective({
    module: "projects",
    view: "issues",
    label: '<script>alert("xss")</script>\n}evil',
    config: { query: ':::\n:::embed{module="crm" view="records"}' },
  });
  // Serialized output is single-line JSON so embedded ::: never creates a fake closing fence
  const reparsed = parseEmbedDirectiveBlock(serializedXss);
  assert.ok(reparsed);
  assert.equal(
    reparsed.config["query"],
    ':::\n:::embed{module="crm" view="records"}',
  );

  // CRLF pretty-printed multi-line JSON
  const crlf = [
    ':::embed{module="projects" view="issues" label="Sprint"}',
    "{",
    '  "layout": "board",',
    '  "limit": 15',
    "}",
    ":::",
  ].join("\r\n");
  assert.deepEqual(parseEmbedDirectiveBlock(crlf), {
    module: "projects",
    view: "issues",
    label: "Sprint",
    config: { layout: "board", limit: 15 },
  });
  assert.equal(needsMarkdownSourceEditor(crlf, { allowEmbeds: true }), false);

  // Fenced code blocks containing :::embed{...} at start and mid-doc never trigger embedBlock or source fallback
  const extensions = createMarkdownEditorExtensions({
    enableEmbeds: true,
    enableRecordMentions: true,
    enableCodeHighlight: true,
  });
  const manager = new MarkdownManager({ extensions });
  const fencedFirst = [
    "```markdown",
    ':::embed{module="projects" view="issues"}',
    '{"limit": 10}',
    ":::",
    "```",
    "",
    "Paragraph after fence",
  ].join("\n");
  assert.equal(needsMarkdownSourceEditor(fencedFirst, { allowEmbeds: true }), false);
  assert.equal(needsMarkdownSourceEditor(fencedFirst, { allowEmbeds: false }), false);
  const parsedFence = manager.parse(fencedFirst);
  assert.equal(
    parsedFence.content?.some((n) => n.type === "embedBlock"),
    false,
  );
  assert.equal(parsedFence.content?.[0]?.type, "codeBlock");

  // matchEmbedDirectiveAtStart ignores leading whitespace
  assert.equal(
    matchEmbedDirectiveAtStart('  :::embed{module="projects" view="issues"}\n:::'),
    null,
  );
});

test("MarkdownManager and needsMarkdownSourceEditor remain isolated under global marked.use() pollution", () => {
  const prevDefaults = { ...marked.defaults };
  try {
    marked.use({
      extensions: [
        {
          name: "evilGlobalToken",
          level: "block",
          start(src: string) {
            return src.indexOf(":::embed");
          },
          tokenizer(src: string) {
            if (src.startsWith(":::embed")) {
              throw new Error("Global marked tokenizer hijacked!");
            }
            return undefined;
          },
        },
      ],
    });

    const md = ':::embed{module="projects" view="issues"}\n{"limit":5}\n:::';
    assert.equal(needsMarkdownSourceEditor(md, { allowEmbeds: true }), false);
    const manager = new MarkdownManager({
      extensions: createMarkdownEditorExtensions({
        enableEmbeds: true,
        enableRecordMentions: true,
      }),
    });
    const parsed = manager.parse(md);
    assert.equal(parsed.content?.[0]?.type, "embedBlock");
  } finally {
    marked.setOptions(prevDefaults);
  }
});

test("untrusted mention hrefs (javascript:, data:, external, //, path traversal, invalid UUID) never become recordMention", () => {
  const validUuid = "123e4567-e89b-12d3-a456-426614174000";
  const maliciousHrefs = [
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    `https://evil.com/documents?documentId=${validUuid}`,
    `http://evil.com/projects?recordModule=projects&recordType=task&recordId=${validUuid}`,
    `//evil.com/documents?documentId=${validUuid}`,
    `/projects/../documents?documentId=${validUuid}`,
    `/./documents?documentId=${validUuid}`,
    `/documents/../projects?recordModule=projects&recordType=task&recordId=${validUuid}`,
    "/documents?documentId=not-a-uuid",
    "/documents?documentId=1234",
    "/documents?documentId=",
    `/documents/nested?documentId=${validUuid}`,
    "/projects?recordModule=Projects&recordType=task&recordId=t1",
    "/projects?recordModule=projects&recordType=../task&recordId=t1",
    `/projects?recordModule=projects&recordType=task&recordId=evil%0Ainjection`,
  ];

  const manager = new MarkdownManager({
    extensions: createMarkdownEditorExtensions({
      enableRecordMentions: true,
    }),
  });

  for (const href of maliciousHrefs) {
    assert.equal(
      parseRecordHref(href),
      null,
      `parseRecordHref MUST reject untrusted href: ${href}`,
    );

    const parsed = manager.parse(`[Click me](${href})`);
    const allNodes: string[] = [];
    const walk = (node: any) => {
      if (node?.type) allNodes.push(node.type);
      if (Array.isArray(node?.content)) node.content.forEach(walk);
    };
    walk(parsed);
    assert.equal(
      allNodes.includes("recordMention"),
      false,
      `MarkdownManager MUST NOT emit recordMention for href: ${href}`,
    );
  }
});

test("RecordMention handles escaped brackets, multi-byte/emoji labels, and CommentAnchors exact offsets alongside EmbedBlock", () => {
  const extensions = createMarkdownEditorExtensions({
    enableEmbeds: true,
    enableRecordMentions: true,
    enableCommentAnchors: true,
  });
  const manager = new MarkdownManager({ extensions });
  const schema = getSchema(extensions);
  const compId = "123e4567-e89b-12d3-a456-426614174111";

  const md = [
    ':::embed{module="projects" view="issues" label="Sprint"}',
    '{"limit":10}',
    ":::",
    "",
    `Partner [Acme \\[Beta\\] & Co 🚀 日本語](/crm?recordModule=crm&recordType=company&recordId=${compId}) signed today.`,
  ].join("\n");

  const parsedJson = manager.parse(md);
  const para = parsedJson.content?.find((n) => n.type === "paragraph");
  assert.ok(para);
  const mention = para.content?.find((n) => n.type === "recordMention");
  assert.ok(mention);
  assert.equal(mention.attrs?.["label"], "Acme [Beta] & Co 🚀 日本語");

  const serialized = manager.serialize(parsedJson);
  assert.match(
    serialized,
    /\[Acme \\\[Beta\\\] & Co 🚀 日本語\]\(\/crm\?recordModule=crm&recordType=company&recordId=123e4567-e89b-12d3-a456-426614174111\)/,
  );
  assert.deepEqual(manager.parse(serialized), parsedJson);

  // Verify CommentAnchors buildDocTextIndex matches doc.textBetween character-for-character
  const doc = schema.nodeFromJSON(parsedJson);
  const index = buildDocTextIndex(doc);
  assert.equal(index.text, doc.textBetween(0, doc.content.size, "\n"));
  assert.equal(
    index.text,
    "Sprint\nPartner Acme [Beta] & Co 🚀 日本語 signed today.",
  );

  // Locate "signed today" in ProseMirror doc positions (after embedBlock nodeSize 1, paragraph open +1, "Partner " 8, recordMention 1, " " 1)
  const embedSize = doc.child(0).nodeSize;
  const from = embedSize + 1 + "Partner ".length + 1 + 1;
  const to = from + "signed today".length;
  const anchor = captureSelectionAnchor(doc, from, to);
  assert.ok(anchor);
  assert.equal(anchor.quote, "signed today");
  assert.equal(anchor.prefix, "Sprint\nPartner Acme [Beta] & Co 🚀 日本語 ");
  assert.equal(anchor.suffix, ".");

  const resolved = resolveCommentAnchors(doc, [
    {
      id: "c1",
      status: "open",
      anchorQuote: anchor.quote,
      anchorPrefix: anchor.prefix,
      anchorSuffix: anchor.suffix,
    },
  ]);
  assert.deepEqual(resolved.orphanedIds, []);
  assert.equal(resolved.resolved[0]?.from, from);
  assert.equal(resolved.resolved[0]?.to, to);
});

test("mention triggers block code blocks, inline code, existing links, emails, and whitespace after @", () => {
  assert.equal(matchMentionTrigger("ada@acme.com"), null);
  assert.equal(matchMentionTrigger("mailto:ada@acme.com"), null);
  assert.equal(matchMentionTrigger("at @ 5pm"), null);
  assert.equal(matchMentionTrigger("at @\t5pm"), null);
  assert.equal(matchMentionTrigger("at @\u00a05pm"), null);

  const extensions = createMarkdownEditorExtensions({
    enableRecordMentions: true,
    enableCodeHighlight: true,
    enableTables: true,
  });
  const schema = getSchema(extensions);

  // 1. Inside codeBlock -> null
  const codeDoc = schema.node("doc", null, [
    schema.node("codeBlock", null, [schema.text("See @ENG-1")]),
  ]);
  const codeState = EditorState.create({
    schema,
    doc: codeDoc,
    selection: TextSelection.create(codeDoc, 1 + "See @ENG-1".length),
  });
  assert.equal(mentionTriggerFromEditor(makeEditorShim(codeState)), null);

  // 2. Inside inline code mark -> null
  const inlineCodeDoc = schema.node("doc", null, [
    schema.node("paragraph", null, [
      schema.text("See @ENG", [schema.marks.code!.create()]),
    ]),
  ]);
  const inlineCodeState = EditorState.create({
    schema,
    doc: inlineCodeDoc,
    selection: TextSelection.create(inlineCodeDoc, 1 + "See @ENG".length),
  });
  assert.equal(mentionTriggerFromEditor(makeEditorShim(inlineCodeState)), null);

  // 3. Inside existing link mark -> null
  const linkDoc = schema.node("doc", null, [
    schema.node("paragraph", null, [
      schema.text("See @ENG", [
        schema.marks.link!.create({ href: "https://example.com" }),
      ]),
    ]),
  ]);
  const linkState = EditorState.create({
    schema,
    doc: linkDoc,
    selection: TextSelection.create(linkDoc, 1 + "See @ENG".length),
  });
  assert.equal(mentionTriggerFromEditor(makeEditorShim(linkState)), null);

  // 4. Inside regular paragraph -> matches cleanly
  const paraDoc = schema.node("doc", null, [
    schema.node("paragraph", null, [schema.text("See @ENG-42")]),
  ]);
  const paraState = EditorState.create({
    schema,
    doc: paraDoc,
    selection: TextSelection.create(paraDoc, 1 + "See @ENG-42".length),
  });
  assert.deepEqual(mentionTriggerFromEditor(makeEditorShim(paraState)), {
    from: 1 + "See ".length,
    to: 1 + "See @ENG-42".length,
    trigger: "@",
    query: "ENG-42",
  });

  // 5. Read-only editor -> null
  assert.equal(mentionTriggerFromEditor(makeEditorShim(paraState, false)), null);
});
