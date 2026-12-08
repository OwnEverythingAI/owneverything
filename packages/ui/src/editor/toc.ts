import {
  mergeAttributes,
  Node,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  useEditorState,
  type ReactNodeViewProps,
} from "@tiptap/react";
import { createElement } from "react";

interface TocHeading {
  level: number;
  text: string;
  pos: number;
}

function TocNodeView({ editor }: ReactNodeViewProps) {
  const headings = useEditorState({
    editor,
    selector: (ctx) => {
      const items: TocHeading[] = [];
      ctx.editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "heading") {
          const level = Number(node.attrs.level ?? 1);
          if (level >= 1 && level <= 3) {
            items.push({
              level,
              text: node.textContent.trim(),
              pos,
            });
          }
        }
      });
      return items;
    },
  });

  function scrollToHeading(pos: number) {
    try {
      const domNode = editor.view.nodeDOM(pos);
      if (domNode instanceof HTMLElement) {
        domNode.scrollIntoView({ behavior: "smooth", block: "start" });
        return;
      }
      const domAt = editor.view.domAtPos(pos + 1);
      const element =
        domAt.node instanceof HTMLElement
          ? domAt.node
          : domAt.node.parentElement;
      element?.scrollIntoView({ behavior: "smooth", block: "start" });
    } catch {
      /* Ignore out-of-range positions if doc changed concurrently. */
    }
  }

  return createElement(
    NodeViewWrapper,
    {
      className: "oe-toc",
      "data-type": "toc",
      contentEditable: false,
    },
    createElement(
      "nav",
      { "aria-label": "Table of contents" },
      createElement("div", { className: "oe-toc-title" }, "Table of contents"),
      headings.length === 0
        ? createElement(
            "p",
            { className: "oe-toc-empty" },
            "Add headings to populate the table of contents.",
          )
        : createElement(
            "ul",
            { className: "oe-toc-list" },
            headings.map((heading, index) =>
              createElement(
                "li",
                {
                  key: `${heading.pos}:${index}`,
                  "data-level": heading.level,
                },
                createElement(
                  "button",
                  {
                    type: "button",
                    className: "oe-toc-link",
                    onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
                    onClick: () => scrollToHeading(heading.pos),
                  },
                  heading.text || "Untitled heading",
                ),
              ),
            ),
          ),
    ),
  );
}

export const TableOfContents = Node.create({
  name: "toc",
  group: "block",
  atom: true,
  selectable: true,

  parseHTML() {
    return [{ tag: 'div[data-type="toc"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes({ "data-type": "toc", class: "oe-toc" }, HTMLAttributes),
    ];
  },

  markdownTokenName: "toc",

  markdownTokenizer: {
    name: "toc",
    level: "block",
    start(src: string) {
      const match = /\[\[?toc\]?\]/i.exec(src);
      return match ? match.index : -1;
    },
    tokenize(src: string) {
      const match = /^(?:\[\[toc\]\]|\[toc\])[ \t]*(?:\r?\n|$)/i.exec(src);
      if (!match) return undefined;
      return {
        type: "toc",
        raw: match[0],
      };
    },
  },

  parseMarkdown(_token, helpers) {
    return helpers.createNode("toc");
  },

  renderMarkdown() {
    return "[[toc]]";
  },

  addNodeView() {
    return ReactNodeViewRenderer(TocNodeView);
  },
});
