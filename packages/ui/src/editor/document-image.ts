import {
  mergeAttributes,
  Node,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type ReactNodeViewProps,
} from "@tiptap/react";
import { createElement } from "react";

export const INTERNAL_DOCUMENT_IMAGE_RE =
  /^\/api\/document-files\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isAllowedInternalImageSrc(src: unknown): src is string {
  return typeof src === "string" && INTERNAL_DOCUMENT_IMAGE_RE.test(src.trim());
}

export function escapeMarkdownImageAlt(alt: string): string {
  return alt
    .replace(/[\r\n]+/g, " ")
    .replace(/([\\\[\]()])/g, "\\$1");
}

function unescapeMarkdownImageAlt(alt: string): string {
  return alt.replace(/\\([\\\[\]()])/g, "$1");
}

function DocumentImageNodeView({
  node,
  editor,
  updateAttributes,
  selected,
}: ReactNodeViewProps) {
  const src = typeof node.attrs.src === "string" ? node.attrs.src : "";
  const alt = typeof node.attrs.alt === "string" ? node.attrs.alt : "";

  if (!isAllowedInternalImageSrc(src)) {
    return createElement(
      NodeViewWrapper,
      { className: "oe-document-image is-invalid", contentEditable: false },
      createElement("p", { className: "oe-document-image-error" }, "Unsupported image source"),
    );
  }

  return createElement(
    NodeViewWrapper,
    {
      className: `oe-document-image${selected ? " is-selected" : ""}`,
      "data-type": "document-image",
      contentEditable: false,
    },
    createElement(
      "figure",
      { className: "oe-document-image-figure" },
      createElement("img", {
        src,
        alt,
        loading: "lazy",
      }),
      editor.isEditable
        ? createElement("input", {
            type: "text",
            className: "oe-document-image-caption",
            "aria-label": "Image caption",
            placeholder: "Add alt text or caption…",
            value: alt,
            onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
            onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
              updateAttributes({ alt: e.target.value }),
          })
        : alt
          ? createElement("figcaption", { className: "oe-document-image-caption-text" }, alt)
          : null,
    ),
  );
}

export const DocumentImage = Node.create({
  name: "image",
  group: "block",
  atom: true,
  draggable: true,
  selectable: true,

  addAttributes() {
    return {
      src: {
        default: null,
        parseHTML: (element) => {
          const src = element.getAttribute("src");
          return isAllowedInternalImageSrc(src) ? src.trim() : null;
        },
        renderHTML: (attributes) =>
          isAllowedInternalImageSrc(attributes.src)
            ? { src: String(attributes.src).trim() }
            : {},
      },
      alt: {
        default: "",
        parseHTML: (element) => element.getAttribute("alt") ?? "",
        renderHTML: (attributes) => ({
          alt: typeof attributes.alt === "string" ? attributes.alt : "",
        }),
      },
    };
  },

  parseHTML() {
    return [
      {
        tag: 'img[data-document-image="true"]',
        getAttrs: (element) => {
          if (!(element instanceof HTMLElement)) return false;
          const src = element.getAttribute("src");
          if (!isAllowedInternalImageSrc(src)) return false;
          return {
            src: src.trim(),
            alt: element.getAttribute("alt") ?? "",
          };
        },
      },
    ];
  },

  renderHTML({ node, HTMLAttributes }) {
    if (!isAllowedInternalImageSrc(node.attrs.src)) {
      return ["span", { "data-type": "document-image-rejected" }];
    }
    return [
      "img",
      mergeAttributes(
        {
          "data-document-image": "true",
          class: "oe-document-image-img",
        },
        HTMLAttributes,
      ),
    ];
  },

  markdownTokenName: "image",

  parseMarkdown(token, helpers) {
    const href = (token as { href?: unknown }).href;
    if (!isAllowedInternalImageSrc(href)) {
      return [];
    }
    const rawAlt = typeof token.text === "string" ? token.text : "";
    return helpers.createNode("image", {
      src: href.trim(),
      alt: unescapeMarkdownImageAlt(rawAlt),
    });
  },

  renderMarkdown(node) {
    const src = node.attrs?.src;
    if (!isAllowedInternalImageSrc(src)) return "";
    const alt = escapeMarkdownImageAlt(
      typeof node.attrs?.alt === "string" ? node.attrs.alt : "",
    );
    return `![${alt}](${src.trim()})`;
  },

  addNodeView() {
    return ReactNodeViewRenderer(DocumentImageNodeView);
  },
});
