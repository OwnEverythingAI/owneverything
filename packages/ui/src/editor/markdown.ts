import { Marked, type Token, type Tokens } from "marked";
import { isAllowedInternalImageSrc } from "./document-image.ts";
import { matchEmbedDirectiveAtStart } from "./embed-block.tsx";
import { matchToggleBlockAtStart } from "./toggle.ts";

export interface NeedsSourceEditorOptions {
  allowTables?: boolean;
  allowInternalImages?: boolean;
  allowToggles?: boolean;
  allowToc?: boolean;
  allowEmbeds?: boolean;
}

const sourceScanMarked = new Marked();

const TOGGLE_OPEN_WRAPPER_RE =
  /^<details>[ \t]*(?:\r?\n)?[ \t]*<summary>[^\n<>]*<\/summary>[ \t]*(?:\r?\n)*$/;
const TOGGLE_CLOSE_WRAPPER_RE = /^<\/details>[ \t]*(?:\r?\n)*$/;

function containsImageToken(tokens: readonly Token[] | undefined): boolean {
  if (!tokens?.length) return false;
  for (const token of tokens) {
    if (token.type === "image") return true;
    const nested = (token as { tokens?: Token[] }).tokens;
    if (nested && containsImageToken(nested)) return true;
  }
  return false;
}

function hasUnsupportedInlineTokens(
  tokens: readonly Token[] | undefined,
  options: Required<NeedsSourceEditorOptions>,
): boolean {
  if (!tokens?.length) return false;
  for (const token of tokens) {
    if (token.type === "html") return true;
    if (token.type === "image") {
      const href = (token as Tokens.Image).href;
      if (!options.allowInternalImages || !isAllowedInternalImageSrc(href)) {
        return true;
      }
    }
    if (token.type === "link") {
      const linkTokens = (token as Tokens.Link).tokens;
      if (
        containsImageToken(linkTokens) ||
        hasUnsupportedInlineTokens(linkTokens, options)
      ) {
        return true;
      }
      continue;
    }
    const nested = (token as { tokens?: Token[] }).tokens;
    if (nested && hasUnsupportedInlineTokens(nested, options)) {
      return true;
    }
  }
  return false;
}

function hasUnsupportedBlockTokens(
  tokens: readonly Token[],
  options: Required<NeedsSourceEditorOptions>,
): boolean {
  let openToggles = 0;

  for (const token of tokens) {
    if (token.type === "html") {
      if (!options.allowToggles) return true;
      const raw = token.raw ?? "";
      const trimmed = raw.trim();
      if (TOGGLE_OPEN_WRAPPER_RE.test(raw)) {
        openToggles += 1;
        continue;
      }
      if (TOGGLE_CLOSE_WRAPPER_RE.test(raw)) {
        if (openToggles === 0) return true;
        openToggles -= 1;
        continue;
      }
      const singleToggle = matchToggleBlockAtStart(raw.trimStart());
      if (singleToggle && singleToggle.raw.trim() === trimmed) {
        if (needsMarkdownSourceEditor(singleToggle.inner, options)) {
          return true;
        }
        continue;
      }
      return true;
    }

    if (token.type === "image") {
      const href = (token as Tokens.Image).href;
      if (!options.allowInternalImages || !isAllowedInternalImageSrc(href)) {
        return true;
      }
      continue;
    }

    if (token.type === "table") {
      if (!options.allowTables) return true;
      const tableToken = token as Tokens.Table;
      for (const cell of tableToken.header) {
        if (hasUnsupportedInlineTokens(cell.tokens, options)) return true;
      }
      for (const row of tableToken.rows) {
        for (const cell of row) {
          if (hasUnsupportedInlineTokens(cell.tokens, options)) return true;
        }
      }
      continue;
    }

    if (token.type === "heading") {
      const heading = token as Tokens.Heading;
      if (heading.depth > 3) return true;
      if (hasUnsupportedInlineTokens(heading.tokens, options)) return true;
      continue;
    }

    if (token.type === "paragraph") {
      const para = token as Tokens.Paragraph;
      if (
        !options.allowToc &&
        /^(?:\[\[toc\]\]|\[toc\])$/i.test((para.text ?? "").trim())
      ) {
        return true;
      }
      const inlineTokens = para.tokens ?? [];
      if (
        inlineTokens.length > 1 &&
        inlineTokens.some((item) => item.type === "image")
      ) {
        return true;
      }
      if (hasUnsupportedInlineTokens(inlineTokens, options)) return true;
      continue;
    }

    if (token.type === "blockquote") {
      const quote = token as Tokens.Blockquote;
      if (hasUnsupportedBlockTokens(quote.tokens ?? [], options)) return true;
      continue;
    }

    if (token.type === "list") {
      const list = token as Tokens.List;
      for (const item of list.items) {
        if (hasUnsupportedBlockTokens(item.tokens ?? [], options)) return true;
      }
      continue;
    }

    if (token.type === "text") {
      const nested = (token as Tokens.Text).tokens;
      if (nested && hasUnsupportedInlineTokens(nested, options)) return true;
    }
  }

  return openToggles !== 0;
}

/**
 * Pre-scans raw Markdown outside fenced code blocks for `:::embed{...}` directives.
 * Returns `{ unsupported: true }` if any malformed directive is found or if
 * embeds are disabled; otherwise returns `{ unsupported: false, stripped }`
 * with valid embed blocks replaced by blank lines so `marked.lexer` does not
 * misinterpret directive JSON as arbitrary block tokens.
 */
function scanEmbedDirectives(
  markdown: string,
  allowEmbeds: boolean,
): { unsupported: boolean; stripped: string } {
  let out = "";
  let offset = 0;
  let fence: { char: string; length: number } | null = null;

  while (offset < markdown.length) {
    const nlIndex = markdown.indexOf("\n", offset);
    const lineEnd = nlIndex === -1 ? markdown.length : nlIndex + 1;
    const line = markdown.slice(offset, lineEnd);
    const lineNoEol = line.replace(/\r?\n$/, "");

    if (fence) {
      out += line;
      const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(lineNoEol);
      if (
        closeMatch &&
        closeMatch[1]![0] === fence.char &&
        closeMatch[1]!.length >= fence.length
      ) {
        fence = null;
      }
      offset = lineEnd;
      continue;
    }

    const openFenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(lineNoEol);
    if (openFenceMatch) {
      const marker = openFenceMatch[1]!;
      const char = marker[0]!;
      const rest = lineNoEol.slice(openFenceMatch[0].length);
      if (char !== "`" || !rest.includes("`")) {
        fence = { char, length: marker.length };
      }
      out += line;
      offset = lineEnd;
      continue;
    }

    if (/^[ \t]*:::embed(?:\{|\s|$)/.test(lineNoEol)) {
      const remaining = markdown.slice(offset);
      const matched = matchEmbedDirectiveAtStart(remaining);
      if (!matched || !allowEmbeds) {
        return { unsupported: true, stripped: markdown };
      }
      out += "\n";
      offset += matched.raw.length;
      continue;
    }

    out += line;
    offset = lineEnd;
  }

  return { unsupported: false, stripped: out };
}

/** Never silently discard Markdown constructs outside the rich editor's schema. */
export function needsMarkdownSourceEditor(
  markdown: string,
  options: NeedsSourceEditorOptions = {},
): boolean {
  const resolved: Required<NeedsSourceEditorOptions> = {
    allowTables: options.allowTables ?? true,
    allowInternalImages: options.allowInternalImages ?? false,
    allowToggles: options.allowToggles ?? false,
    allowToc: options.allowToc ?? false,
    allowEmbeds: options.allowEmbeds ?? false,
  };
  const embedScan = scanEmbedDirectives(markdown, resolved.allowEmbeds);
  if (embedScan.unsupported) return true;
  const tokens = sourceScanMarked.lexer(embedScan.stripped);
  return hasUnsupportedBlockTokens(tokens, resolved);
}
