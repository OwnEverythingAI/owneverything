import assert from "node:assert/strict";
import test from "node:test";
import { MarkdownManager } from "@tiptap/markdown";
import { getSchema } from "@tiptap/react";
import {
  captureSelectionAnchor,
  createMarkdownEditorExtensions,
  needsMarkdownSourceEditor,
  resolveCommentAnchors,
} from "./index.ts";

test("resolveCommentAnchors disambiguates overlapping occurrences of the same quote using prefix/suffix", () => {
  const extensions = createMarkdownEditorExtensions({
    enableCommentAnchors: true,
  });
  const schema = getSchema(extensions);
  const doc = schema.node("doc", null, [
    schema.node("paragraph", null, [schema.text("See foo foo foo bar")]),
  ]);

  // Select the second overlapping "foo foo" at ProseMirror positions [9, 16)
  const anchor = captureSelectionAnchor(doc, 9, 16);
  assert.ok(anchor);
  assert.equal(anchor.quote, "foo foo");
  assert.equal(anchor.prefix, "See foo ");
  assert.equal(anchor.suffix, " bar");

  const result = resolveCommentAnchors(doc, [
    {
      id: "t-overlap",
      status: "open",
      anchorQuote: anchor.quote,
      anchorPrefix: anchor.prefix,
      anchorSuffix: anchor.suffix,
    },
  ]);

  assert.deepEqual(result.orphanedIds, []);
  assert.equal(result.resolved.length, 1);
  assert.equal(result.resolved[0]!.from, 9);
  assert.equal(result.resolved[0]!.to, 16);
});

test("needsMarkdownSourceEditor routes linked internal images to source mode instead of silently dropping the outer link", () => {
  const uuid = "123e4567-e89b-12d3-a456-426614174000";
  const linkedImageMd = `[![Diagram](/api/document-files/${uuid})](https://example.com)`;

  const extensions = createMarkdownEditorExtensions({
    allowInternalImages: true,
  });
  const manager = new MarkdownManager({ extensions });
  const roundTripped = manager.serialize(manager.parse(linkedImageMd)).trim();

  // Because DocumentImage is a block atom and drops the wrapping link during rich parse/serialize,
  // needsMarkdownSourceEditor MUST return true so the link is not silently discarded.
  assert.notEqual(roundTripped, linkedImageMd);
  assert.equal(
    needsMarkdownSourceEditor(linkedImageMd, {
      allowTables: true,
      allowInternalImages: true,
      allowToggles: true,
      allowToc: true,
    }),
    true,
  );
});
