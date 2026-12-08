import { needsMarkdownSourceEditor } from "@owneverything/ui/editor";

/** Never silently discard Markdown constructs outside the rich editor's schema. */
export function needsSourceEditor(markdown: string): boolean {
  return needsMarkdownSourceEditor(markdown, {
    allowTables: true,
    allowInternalImages: true,
    allowToggles: true,
    allowToc: true,
    allowEmbeds: true,
  });
}
