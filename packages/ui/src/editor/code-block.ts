import { Check } from "@phosphor-icons/react/Check";
import { Copy } from "@phosphor-icons/react/Copy";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, Selection, TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import {
  mergeAttributes,
  Node,
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  textblockTypeInputRule,
  type ReactNodeViewProps,
} from "@tiptap/react";
import { createElement, useEffect, useRef, useState } from "react";

const CODE_LANGUAGES = [
  { value: "", label: "Plain text" },
  { value: "ts", label: "TypeScript" },
  { value: "tsx", label: "TSX" },
  { value: "js", label: "JavaScript" },
  { value: "jsx", label: "JSX" },
  { value: "json", label: "JSON" },
  { value: "sql", label: "SQL" },
  { value: "bash", label: "Bash" },
  { value: "sh", label: "Shell" },
  { value: "py", label: "Python" },
  { value: "css", label: "CSS" },
  { value: "html", label: "HTML" },
  { value: "md", label: "Markdown" },
] as const;

type TokenKind = "comment" | "string" | "keyword" | "number" | "property";

interface HighlightSpan {
  from: number;
  to: number;
  kind: TokenKind;
}

const JS_KEYWORDS =
  /\b(?:as|async|await|break|case|catch|class|const|continue|debugger|default|delete|do|else|enum|export|extends|false|finally|for|from|function|if|implements|import|in|instanceof|interface|let|new|null|of|package|private|protected|public|readonly|return|static|super|switch|this|throw|true|try|type|typeof|undefined|var|void|while|with|yield)\b/g;

const PY_KEYWORDS =
  /\b(?:and|as|assert|async|await|break|class|continue|def|del|elif|else|except|False|finally|for|from|global|if|import|in|is|lambda|None|nonlocal|not|or|pass|raise|return|True|try|while|with|yield)\b/g;

const SQL_KEYWORDS =
  /\b(?:ADD|ALL|ALTER|AND|AS|ASC|BETWEEN|BY|CASE|CHECK|COLUMN|CONSTRAINT|CREATE|DEFAULT|DELETE|DESC|DISTINCT|DROP|ELSE|END|EXISTS|FALSE|FROM|GROUP|HAVING|IF|IN|INDEX|INNER|INSERT|INTO|IS|JOIN|KEY|LEFT|LIKE|LIMIT|NOT|NULL|OFFSET|ON|OR|ORDER|OUTER|PRIMARY|REFERENCES|RETURNING|RIGHT|SELECT|SET|TABLE|THEN|TRUE|UNION|UNIQUE|UPDATE|VALUES|WHEN|WHERE|WITH)\b/gi;

const BASH_KEYWORDS =
  /\b(?:case|do|done|elif|else|esac|export|fi|for|function|if|in|local|readonly|return|then|unset|until|while)\b/g;

function normalizeLang(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const lower = raw.trim().toLowerCase();
  switch (lower) {
    case "typescript":
      return "ts";
    case "javascript":
      return "js";
    case "python":
      return "py";
    case "shell":
    case "zsh":
      return "sh";
    case "markdown":
      return "md";
    default:
      return lower;
  }
}

export function tokenizeCode(text: string, language: string): HighlightSpan[] {
  const lang = normalizeLang(language);
  if (!text || !lang) return [];

  let pattern: RegExp | null = null;
  let rules: Array<{ regex: RegExp; kind: TokenKind }> = [];

  if (lang === "ts" || lang === "tsx" || lang === "js" || lang === "jsx") {
    rules = [
      { regex: /\/\/[^\n]*|\/\*[\s\S]*?\*\//g, kind: "comment" },
      { regex: /`(?:\\[\s\S]|[^`])*`|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, kind: "string" },
      { regex: JS_KEYWORDS, kind: "keyword" },
      { regex: /\b\d+(?:\.\d+)?\b/g, kind: "number" },
    ];
  } else if (lang === "json") {
    rules = [
      { regex: /"(?:\\.|[^"\\])*"(?=\s*:)/g, kind: "property" },
      { regex: /"(?:\\.|[^"\\])*"/g, kind: "string" },
      { regex: /\b(?:true|false|null)\b/g, kind: "keyword" },
      { regex: /-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g, kind: "number" },
    ];
  } else if (lang === "sql") {
    rules = [
      { regex: /--[^\n]*|\/\*[\s\S]*?\*\//g, kind: "comment" },
      { regex: /'(?:''|[^'])*'/g, kind: "string" },
      { regex: SQL_KEYWORDS, kind: "keyword" },
      { regex: /\b\d+(?:\.\d+)?\b/g, kind: "number" },
    ];
  } else if (lang === "bash" || lang === "sh") {
    rules = [
      { regex: /#[^\n]*/g, kind: "comment" },
      { regex: /"(?:\\.|[^"\\])*"|'[^']*'/g, kind: "string" },
      { regex: BASH_KEYWORDS, kind: "keyword" },
      { regex: /\b\d+\b/g, kind: "number" },
    ];
  } else if (lang === "py") {
    rules = [
      { regex: /#[^\n]*/g, kind: "comment" },
      { regex: /"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, kind: "string" },
      { regex: PY_KEYWORDS, kind: "keyword" },
      { regex: /\b\d+(?:\.\d+)?\b/g, kind: "number" },
    ];
  } else if (lang === "css") {
    rules = [
      { regex: /\/\*[\s\S]*?\*\//g, kind: "comment" },
      { regex: /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, kind: "string" },
      { regex: /--[a-zA-Z0-9-]+|\b(?:var|rgb|rgba|hsl|calc|color-mix)\b/g, kind: "keyword" },
      { regex: /#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|ms|s)?\b/g, kind: "number" },
    ];
  } else if (lang === "html") {
    rules = [
      { regex: /<!--[\s\S]*?-->/g, kind: "comment" },
      { regex: /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, kind: "string" },
      { regex: /<\/?[a-zA-Z][\w-]*/g, kind: "keyword" },
    ];
  } else if (lang === "md") {
    rules = [
      { regex: /^#{1,6}\s+[^\n]*/gm, kind: "keyword" },
      { regex: /`[^`\n]+`/g, kind: "string" },
    ];
  } else {
    void pattern;
    return [];
  }

  const candidates: HighlightSpan[] = [];
  for (const rule of rules) {
    const regex = new RegExp(rule.regex.source, rule.regex.flags);
    let match: RegExpExecArray | null;
    while ((match = regex.exec(text)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        continue;
      }
      candidates.push({
        from: match.index,
        to: match.index + match[0].length,
        kind: rule.kind,
      });
    }
  }

  // Sort by start offset, then earlier rule precedence (comment/string win over keywords/numbers).
  const priority: Record<TokenKind, number> = {
    comment: 0,
    string: 1,
    property: 2,
    keyword: 3,
    number: 4,
  };
  candidates.sort((a, b) => a.from - b.from || priority[a.kind] - priority[b.kind]);

  const accepted: HighlightSpan[] = [];
  let cursor = 0;
  for (const span of candidates) {
    if (span.from < cursor) continue;
    accepted.push(span);
    cursor = span.to;
  }
  return accepted;
}

function buildCodeDecorations(doc: ProseMirrorNode): DecorationSet {
  const decorations: Decoration[] = [];
  doc.descendants((node, pos) => {
    if (node.type.name !== "codeBlock") return;
    const lang = typeof node.attrs.language === "string" ? node.attrs.language : "";
    if (!lang) return;
    const text = node.textContent;
    const spans = tokenizeCode(text, lang);
    const startPos = pos + 1;
    for (const span of spans) {
      decorations.push(
        Decoration.inline(startPos + span.from, startPos + span.to, {
          class: `oe-tok-${span.kind}`,
        }),
      );
    }
  });
  return DecorationSet.create(doc, decorations);
}

const codeHighlightKey = new PluginKey<DecorationSet>("oeCodeHighlight");

const backtickInputRegex = /^```([a-zA-Z0-9_-]+)?[\s\n]$/;
const tildeInputRegex = /^~~~([a-zA-Z0-9_-]+)?[\s\n]$/;

function CodeBlockNodeView({
  node,
  editor,
  updateAttributes,
}: ReactNodeViewProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const rawLang = typeof node.attrs.language === "string" ? node.attrs.language : "";
  const normalized = normalizeLang(rawLang);
  const hasKnownLang = CODE_LANGUAGES.some((item) => item.value === normalized);

  useEffect(() => {
    return () => clearTimeout(timerRef.current);
  }, []);

  function handleCopy() {
    const code = node.textContent;
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(code).catch(() => undefined);
    }
    setCopied(true);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => setCopied(false), 2000);
  }

  return createElement(
    NodeViewWrapper,
    {
      className: "oe-code-block",
      "data-type": "code-block",
    },
    createElement(
      "div",
      {
        className: "oe-code-block-bar",
        contentEditable: false,
      },
      editor.isEditable
        ? createElement(
            "select",
            {
              className: "oe-code-block-lang",
              "aria-label": "Code language",
              value: hasKnownLang ? normalized : rawLang,
              onMouseDown: (e: React.MouseEvent) => e.stopPropagation(),
              onChange: (e: React.ChangeEvent<HTMLSelectElement>) =>
                updateAttributes({ language: e.target.value || null }),
            },
            !hasKnownLang && rawLang
              ? createElement("option", { value: rawLang }, rawLang)
              : null,
            CODE_LANGUAGES.map((lang) =>
              createElement(
                "option",
                { key: lang.value || "plain", value: lang.value },
                lang.label,
              ),
            ),
          )
        : createElement(
            "span",
            { className: "oe-code-block-lang-label" },
            CODE_LANGUAGES.find((l) => l.value === normalized)?.label ??
              (rawLang || "Plain text"),
          ),
      createElement(
        "button",
        {
          type: "button",
          className: "oe-code-block-copy",
          "aria-label": copied ? "Copied" : "Copy code",
          onMouseDown: (e: React.MouseEvent) => e.preventDefault(),
          onClick: handleCopy,
        },
        createElement(copied ? Check : Copy, { size: 13, "aria-hidden": true }),
        copied ? "Copied" : "Copy",
      ),
    ),
    createElement(
      "pre",
      null,
      createElement(NodeViewContent, {
        as: "code",
        className: rawLang ? `language-${rawLang}` : undefined,
      }),
    ),
  );
}

export const CodeBlockHighlight = Node.create({
  name: "codeBlock",
  content: "text*",
  marks: "",
  group: "block",
  code: true,
  defining: true,

  addOptions() {
    return {
      languageClassPrefix: "language-",
      exitOnTripleEnter: true,
      exitOnArrowDown: true,
      exitOnArrowUp: true,
      defaultLanguage: null as string | null,
      HTMLAttributes: {} as Record<string, unknown>,
    };
  },

  addAttributes() {
    return {
      language: {
        default: this.options.defaultLanguage,
        parseHTML: (element) => {
          const prefix = this.options.languageClassPrefix;
          if (!prefix) return null;
          const classes = [...(element.firstElementChild?.classList ?? [])];
          const match = classes.find((cls) => cls.startsWith(prefix));
          return match ? match.slice(prefix.length) : null;
        },
        rendered: false,
      },
    };
  },

  parseHTML() {
    return [{ tag: "pre", preserveWhitespace: "full" }];
  },

  renderHTML({ node, HTMLAttributes }) {
    return [
      "pre",
      mergeAttributes(this.options.HTMLAttributes, HTMLAttributes),
      [
        "code",
        {
          class: node.attrs.language
            ? `${this.options.languageClassPrefix}${node.attrs.language}`
            : null,
        },
        0,
      ],
    ];
  },

  markdownTokenName: "code",

  parseMarkdown(token, helpers) {
    const raw = typeof token.raw === "string" ? token.raw : "";
    const codeStyle = (token as { codeBlockStyle?: string }).codeBlockStyle;
    if (
      !raw.startsWith("```") &&
      !raw.startsWith("~~~") &&
      codeStyle !== "indented"
    ) {
      return [];
    }
    const lang = (token as { lang?: string }).lang || null;
    const text = typeof token.text === "string" ? token.text : "";
    return helpers.createNode(
      "codeBlock",
      { language: lang },
      text ? [helpers.createTextNode(text)] : [],
    );
  },

  renderMarkdown(node, helpers) {
    const language =
      typeof node.attrs?.language === "string" ? node.attrs.language : "";
    if (!node.content || node.content.length === 0) {
      return `\`\`\`${language}\n\n\`\`\``;
    }
    return [
      `\`\`\`${language}`,
      helpers.renderChildren(node.content),
      "```",
    ].join("\n");
  },

  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockNodeView);
  },

  addCommands() {
    return {
      setCodeBlock:
        (attributes) =>
        ({ commands }) =>
          commands.setNode(this.name, attributes),
      toggleCodeBlock:
        (attributes) =>
        ({ commands }) =>
          commands.toggleNode(this.name, "paragraph", attributes),
    };
  },

  addKeyboardShortcuts() {
    return {
      "Mod-Alt-c": () => this.editor.commands.toggleCodeBlock(),
      Backspace: () => {
        const { empty, $anchor } = this.editor.state.selection;
        if (!empty || $anchor.parent.type.name !== this.name) return false;
        if ($anchor.pos === 1 || !$anchor.parent.textContent.length) {
          return this.editor.commands.clearNodes();
        }
        return false;
      },
      Enter: ({ editor }) => {
        if (!this.options.exitOnTripleEnter) return false;
        const { state } = editor;
        const { selection } = state;
        const { $from, empty } = selection;
        if (!empty || $from.parent.type !== this.type) return false;
        const isAtEnd = $from.parentOffset === $from.parent.nodeSize - 2;
        const endsWithDoubleNewline = $from.parent.textContent.endsWith("\n\n");
        if (!isAtEnd || !endsWithDoubleNewline) return false;
        return editor
          .chain()
          .command(({ tr }) => {
            tr.delete($from.pos - 2, $from.pos);
            return true;
          })
          .exitCode()
          .run();
      },
      ArrowUp: ({ editor }) => {
        if (!this.options.exitOnArrowUp) return false;
        const { state } = editor;
        const { selection } = state;
        const { $from, empty } = selection;
        if (!empty || $from.parent.type !== this.type) return false;
        if ($from.parentOffset !== 0) return false;
        const before = $from.before();
        if (before > 0) return false;
        return editor.commands.insertDefaultBlock({ pos: before });
      },
      ArrowDown: ({ editor }) => {
        if (!this.options.exitOnArrowDown) return false;
        const { state } = editor;
        const { selection, doc } = state;
        const { $from, empty } = selection;
        if (!empty || $from.parent.type !== this.type) return false;
        if ($from.parentOffset !== $from.parent.nodeSize - 2) return false;
        const after = $from.after();
        if (after === undefined) return false;
        if (doc.nodeAt(after)) {
          return editor.commands.command(({ tr }) => {
            tr.setSelection(Selection.near(doc.resolve(after)));
            return true;
          });
        }
        return editor.commands.exitCode();
      },
    };
  },

  addInputRules() {
    return [
      textblockTypeInputRule({
        find: backtickInputRegex,
        type: this.type,
        getAttributes: (match) => ({ language: match[1] ?? null }),
      }),
      textblockTypeInputRule({
        find: tildeInputRegex,
        type: this.type,
        getAttributes: (match) => ({ language: match[1] ?? null }),
      }),
    ];
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: codeHighlightKey,
        state: {
          init(_config, instance) {
            return buildCodeDecorations(instance.doc);
          },
          apply(tr, oldSet) {
            if (!tr.docChanged) return oldSet;
            return buildCodeDecorations(tr.doc);
          },
        },
        props: {
          decorations(state) {
            return codeHighlightKey.getState(state);
          },
          handlePaste: (view, event) => {
            if (!event.clipboardData) return false;
            if (this.editor.isActive(this.type.name)) return false;
            const text = event.clipboardData.getData("text/plain");
            const vscode = event.clipboardData.getData("vscode-editor-data");
            let language: string | undefined;
            if (vscode) {
              try {
                language = (JSON.parse(vscode) as { mode?: string }).mode;
              } catch {
                language = undefined;
              }
            }
            if (!text || !language) return false;
            const { tr, schema } = view.state;
            const textNode = schema.text(text.replace(/\r\n?/g, "\n"));
            tr.replaceSelectionWith(this.type.create({ language }, textNode));
            if (tr.selection.$from.parent.type !== this.type) {
              tr.setSelection(
                TextSelection.near(
                  tr.doc.resolve(Math.max(0, tr.selection.from - 2)),
                ),
              );
            }
            tr.setMeta("paste", true);
            view.dispatch(tr);
            return true;
          },
        },
      }),
    ];
  },
});
