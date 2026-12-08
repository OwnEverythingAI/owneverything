import { CaretDown } from "@phosphor-icons/react/CaretDown";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import {
  mergeAttributes,
  Node,
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type ReactNodeViewProps,
} from "@tiptap/react";
import { createElement, useState } from "react";

const TOGGLE_OPEN_RE =
  /^<details>[ \t]*(?:\r?\n)?[ \t]*<summary>([^\n<>]*)<\/summary>[ \t]*(?:\r?\n)?/;
const DETAILS_TAG_RE = /<\/?details\b[^>]*>/gi;

function decodeSummaryEntities(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function encodeSummaryEntities(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export interface ParsedToggleSlice {
  raw: string;
  summary: string;
  inner: string;
}

/**
 * Matches a single attribute-free `<details><summary>...</summary>...</details>`
 * block starting at index 0 of `src`, balancing nested `<details>` tags.
 */
export function matchToggleBlockAtStart(src: string): ParsedToggleSlice | null {
  const openMatch = TOGGLE_OPEN_RE.exec(src);
  if (!openMatch) return null;

  const summary = decodeSummaryEntities(openMatch[1] ?? "");
  const bodyStart = openMatch[0].length;
  DETAILS_TAG_RE.lastIndex = bodyStart;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = DETAILS_TAG_RE.exec(src)) !== null) {
    const tag = match[0].toLowerCase();
    if (tag.startsWith("</details")) {
      depth -= 1;
      if (depth === 0) {
        const inner = src.slice(bodyStart, match.index);
        let end = match.index + match[0].length;
        const trailing = /^[ \t]*(?:\r?\n|$)/.exec(src.slice(end));
        if (trailing) {
          end += trailing[0].length;
        }
        return {
          raw: src.slice(0, end),
          summary,
          inner,
        };
      }
    } else if (tag === "<details>") {
      depth += 1;
    } else {
      // Nested <details ...> with attributes is not safe.
      return null;
    }
  }
  return null;
}

function ToggleNodeView({
  node,
  editor,
  updateAttributes,
}: ReactNodeViewProps) {
  const [isOpen, setIsOpen] = useState(true);
  const summary = typeof node.attrs.summary === "string" ? node.attrs.summary : "Toggle";

  return createElement(
    NodeViewWrapper,
    {
      className: `oe-toggle${isOpen ? " is-open" : ""}`,
      "data-type": "toggle",
    },
    createElement(
      "div",
      {
        className: "oe-toggle-header",
        contentEditable: false,
      },
      createElement(
        "button",
        {
          type: "button",
          className: "oe-toggle-chevron",
          "aria-expanded": isOpen,
          "aria-label": isOpen ? "Collapse toggle" : "Expand toggle",
          onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
          onClick: () => setIsOpen((prev) => !prev),
        },
        createElement(isOpen ? CaretDown : CaretRight, { size: 14 }),
      ),
      editor.isEditable
        ? createElement("input", {
            type: "text",
            className: "oe-toggle-summary-input",
            "aria-label": "Toggle title",
            value: summary,
            placeholder: "Toggle",
            onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              updateAttributes({ summary: e.target.value }),
          })
        : createElement(
            "span",
            { className: "oe-toggle-summary-text" },
            summary || "Toggle",
          ),
    ),
    createElement(
      "div",
      {
        className: "oe-toggle-content",
        hidden: !isOpen,
      },
      createElement(NodeViewContent, { className: "oe-toggle-body" }),
    ),
  );
}

export const Toggle = Node.create({
  name: "toggle",
  group: "block",
  content: "block+",
  defining: true,

  addAttributes() {
    return {
      summary: {
        default: "Toggle",
        parseHTML: (element) =>
          element.querySelector("summary")?.textContent ?? "Toggle",
        renderHTML: () => ({}),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'details:not([onclick])' }];
  },

  renderHTML({ node, HTMLAttributes }) {
    const summary =
      typeof node.attrs.summary === "string" && node.attrs.summary.length > 0
        ? node.attrs.summary
        : "Toggle";
    return [
      "details",
      mergeAttributes({ "data-type": "toggle", class: "oe-toggle" }, HTMLAttributes),
      ["summary", {}, summary],
      ["div", { class: "oe-toggle-body" }, 0],
    ];
  },

  markdownTokenName: "toggle",

  markdownTokenizer: {
    name: "toggle",
    level: "block",
    start(src: string) {
      return src.indexOf("<details>");
    },
    tokenize(src: string, _tokens, helpers) {
      const matched = matchToggleBlockAtStart(src);
      if (!matched) return undefined;
      const trimmedInner = matched.inner.trim();
      const tokens = trimmedInner ? helpers.blockTokens(trimmedInner) : [];
      return {
        type: "toggle",
        raw: matched.raw,
        summary: matched.summary,
        tokens,
      };
    },
  },

  parseMarkdown(token, helpers) {
    const childTokens = Array.isArray(token.tokens) ? token.tokens : [];
    const parsedChildren = childTokens.length
      ? (helpers.parseBlockChildren?.(childTokens) ??
        helpers.parseChildren(childTokens))
      : [{ type: "paragraph", content: [] }];
    return helpers.createNode(
      "toggle",
      {
        summary:
          typeof (token as { summary?: unknown }).summary === "string"
            ? (token as { summary: string }).summary
            : "Toggle",
      },
      parsedChildren.length
        ? parsedChildren
        : [{ type: "paragraph", content: [] }],
    );
  },

  renderMarkdown(node, helpers) {
    const summary = encodeSummaryEntities(
      typeof node.attrs?.summary === "string" ? node.attrs.summary : "Toggle",
    );
    const children = Array.isArray(node.content) ? node.content : [];
    const body = children.length
      ? helpers.renderChildren(children, "\n\n").trim()
      : "";
    return body
      ? `<details>\n<summary>${summary}</summary>\n\n${body}\n\n</details>`
      : `<details>\n<summary>${summary}</summary>\n\n</details>`;
  },

  addNodeView() {
    return ReactNodeViewRenderer(ToggleNodeView);
  },
});
