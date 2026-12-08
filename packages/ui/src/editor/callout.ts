import { Info } from "@phosphor-icons/react/Info";
import { Lightbulb } from "@phosphor-icons/react/Lightbulb";
import { Megaphone } from "@phosphor-icons/react/Megaphone";
import { Warning } from "@phosphor-icons/react/Warning";
import { WarningOctagon } from "@phosphor-icons/react/WarningOctagon";
import {
  mergeAttributes,
  Node,
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type MarkdownToken,
  type ReactNodeViewProps,
} from "@tiptap/react";
import { createElement } from "react";

export const CALLOUT_VARIANTS = [
  "note",
  "tip",
  "important",
  "warning",
  "caution",
] as const;

export type CalloutVariant = (typeof CALLOUT_VARIANTS)[number];

const VARIANT_LABELS: Record<CalloutVariant, string> = {
  note: "Note",
  tip: "Tip",
  important: "Important",
  warning: "Warning",
  caution: "Caution",
};

const VARIANT_ICONS = {
  note: Info,
  tip: Lightbulb,
  important: Megaphone,
  warning: Warning,
  caution: WarningOctagon,
} as const;

export function normalizeCalloutVariant(value: unknown): CalloutVariant {
  const lower = typeof value === "string" ? value.toLowerCase() : "";
  return (CALLOUT_VARIANTS as readonly string[]).includes(lower)
    ? (lower as CalloutVariant)
    : "note";
}

const ALERT_PREFIX_RE =
  /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\](?:[ \t]*\r?\n|[ \t]+|$)/i;

function CalloutNodeView({
  node,
  editor,
  updateAttributes,
}: ReactNodeViewProps) {
  const variant = normalizeCalloutVariant(node.attrs.variant);
  const Icon = VARIANT_ICONS[variant];

  return createElement(
    NodeViewWrapper,
    {
      className: "oe-callout",
      "data-type": "callout",
      "data-variant": variant,
    },
    createElement(
      "div",
      {
        className: "oe-callout-header",
        contentEditable: false,
      },
      createElement(
        "span",
        { className: "oe-callout-icon", "aria-hidden": true },
        createElement(Icon, { size: 16 }),
      ),
      editor.isEditable
        ? createElement(
            "select",
            {
              className: "oe-callout-variant",
              "aria-label": "Callout type",
              value: variant,
              onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
              onChange: (e: React.ChangeEvent<HTMLSelectElement>) =>
                updateAttributes({ variant: normalizeCalloutVariant(e.target.value) }),
            },
            CALLOUT_VARIANTS.map((item) =>
              createElement(
                "option",
                { key: item, value: item },
                VARIANT_LABELS[item],
              ),
            ),
          )
        : createElement(
            "span",
            { className: "oe-callout-label" },
            VARIANT_LABELS[variant],
          ),
    ),
    createElement(NodeViewContent, { className: "oe-callout-body" }),
  );
}

export const Callout = Node.create({
  name: "callout",
  priority: 200,
  group: "block",
  content: "block+",
  defining: true,

  addAttributes() {
    return {
      variant: {
        default: "note",
        parseHTML: (element) =>
          normalizeCalloutVariant(element.getAttribute("data-variant")),
        renderHTML: (attributes) => ({
          "data-variant": normalizeCalloutVariant(attributes.variant),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="callout"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes({ "data-type": "callout", class: "oe-callout" }, HTMLAttributes),
      0,
    ];
  },

  markdownTokenName: "blockquote",

  parseMarkdown(token, helpers) {
    const childTokens = Array.isArray(token.tokens) ? token.tokens : [];
    if (!childTokens.length) return [];
    const first = childTokens[0];
    if (!first || first.type !== "paragraph") return [];
    const source = String(first.raw ?? first.text ?? "");
    const match = ALERT_PREFIX_RE.exec(source);
    if (!match) return [];

    const variant = normalizeCalloutVariant(match[1]);
    const remainder = source.slice(match[0].length);
    const nextTokens = [...childTokens.slice(1)];
    if (remainder.trim().length > 0) {
      const inlineFn = (
        helpers as unknown as {
          tokenizeInline?: (src: string) => MarkdownToken[];
        }
      ).tokenizeInline;
      nextTokens.unshift({
        ...first,
        raw: remainder,
        text: remainder,
        tokens: inlineFn ? inlineFn(remainder) : [],
      });
    }

    const parsedChildren = nextTokens.length
      ? (helpers.parseBlockChildren?.(nextTokens) ??
        helpers.parseChildren(nextTokens))
      : [{ type: "paragraph", content: [] }];

    return helpers.createNode(
      "callout",
      { variant },
      parsedChildren.length
        ? parsedChildren
        : [{ type: "paragraph", content: [] }],
    );
  },

  renderMarkdown(node, helpers) {
    const variant = normalizeCalloutVariant(node.attrs?.variant).toUpperCase();
    const children = Array.isArray(node.content) ? node.content : [];
    if (!children.length) {
      return `> [!${variant}]`;
    }
    const renderedParts: string[] = [];
    children.forEach((child, index) => {
      const text = helpers.renderChild
        ? helpers.renderChild(child, index)
        : helpers.renderChildren([child]);
      const lines = text.split("\n").map((line) => (line.trim() === "" ? ">" : `> ${line}`));
      renderedParts.push(lines.join("\n"));
    });
    const body = renderedParts.join("\n>\n").trim();
    return body ? `> [!${variant}]\n${body}` : `> [!${variant}]`;
  },

  addNodeView() {
    return ReactNodeViewRenderer(CalloutNodeView);
  },
});
