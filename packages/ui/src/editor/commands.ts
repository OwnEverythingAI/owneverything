import type { Editor } from "@tiptap/react";

export interface SlashCommandRunContext {
  onRequestImage?: () => void;
  onRequestEmbed?: () => void;
}

export interface SlashCommandItem {
  name: string;
  hint: string;
  icon: string;
  keywords: string;
  requiresTable?: boolean;
  requiresCallout?: boolean;
  requiresToggle?: boolean;
  requiresToc?: boolean;
  requiresImage?: boolean;
  requiresEmbed?: boolean;
  run: (editor: Editor, context?: SlashCommandRunContext) => void;
}

export interface SlashCommandCapabilities {
  enableTables?: boolean;
  enableCallouts?: boolean;
  enableToggles?: boolean;
  enableToc?: boolean;
  allowImages?: boolean;
  enableEmbeds?: boolean;
}

export interface SlashCommandMatch {
  query: string;
  length: number;
  items: SlashCommandItem[];
}

export const defaultSlashCommands: readonly SlashCommandItem[] = [
  {
    name: "Text",
    hint: "Start with plain text",
    icon: "T",
    keywords: "paragraph",
    run: (editor) => editor.chain().focus().setParagraph().run(),
  },
  {
    name: "Heading 1",
    hint: "A big section heading",
    icon: "H1",
    keywords: "title",
    run: (editor) => editor.chain().focus().setHeading({ level: 1 }).run(),
  },
  {
    name: "Heading 2",
    hint: "A medium section heading",
    icon: "H2",
    keywords: "subtitle",
    run: (editor) => editor.chain().focus().setHeading({ level: 2 }).run(),
  },
  {
    name: "Heading 3",
    hint: "A small section heading",
    icon: "H3",
    keywords: "subtitle",
    run: (editor) => editor.chain().focus().setHeading({ level: 3 }).run(),
  },
  {
    name: "Bullet list",
    hint: "Collect a few ideas",
    icon: "•",
    keywords: "unordered",
    run: (editor) => editor.chain().focus().toggleBulletList().run(),
  },
  {
    name: "Numbered list",
    hint: "Put things in order",
    icon: "1.",
    keywords: "ordered",
    run: (editor) => editor.chain().focus().toggleOrderedList().run(),
  },
  {
    name: "To-do list",
    hint: "Keep track of what’s done",
    icon: "☑",
    keywords: "task checklist checkbox",
    run: (editor) => editor.chain().focus().toggleTaskList().run(),
  },
  {
    name: "Quote",
    hint: "Make a passage stand out",
    icon: "“",
    keywords: "blockquote",
    run: (editor) => editor.chain().focus().toggleBlockquote().run(),
  },
  {
    name: "Callout",
    hint: "Highlight a note, tip, or warning",
    icon: "!",
    keywords: "alert note tip warning caution info",
    requiresCallout: true,
    run: (editor) => {
      if (!editor.chain().focus().wrapIn("callout", { variant: "note" }).run()) {
        editor
          .chain()
          .focus()
          .insertContent({
            type: "callout",
            attrs: { variant: "note" },
            content: [{ type: "paragraph" }],
          })
          .run();
      }
    },
  },
  {
    name: "Toggle",
    hint: "Collapsible section for details",
    icon: "▸",
    keywords: "details collapse accordion",
    requiresToggle: true,
    run: (editor) =>
      editor
        .chain()
        .focus()
        .insertContent({
          type: "toggle",
          attrs: { summary: "Toggle" },
          content: [{ type: "paragraph" }],
        })
        .run(),
  },
  {
    name: "Code block",
    hint: "Code with a little breathing room",
    icon: "<>",
    keywords: "pre snippet",
    run: (editor) => editor.chain().focus().toggleCodeBlock().run(),
  },
  {
    name: "Table",
    hint: "Insert a 3×3 markdown table",
    icon: "⊞",
    keywords: "grid rows columns",
    requiresTable: true,
    run: (editor) =>
      editor
        .chain()
        .focus()
        .insertTable({ rows: 3, cols: 3, withHeaderRow: true })
        .run(),
  },
  {
    name: "Table of contents",
    hint: "Live outline of page headings",
    icon: "≡",
    keywords: "toc outline index",
    requiresToc: true,
    run: (editor) =>
      editor.chain().focus().insertContent({ type: "toc" }).run(),
  },
  {
    name: "Image",
    hint: "Upload an image to this page",
    icon: "▣",
    keywords: "picture photo upload attachment",
    requiresImage: true,
    run: (_editor, context) => {
      context?.onRequestImage?.();
    },
  },
  {
    name: "Embed view",
    hint: "Insert a live Projects or CRM view",
    icon: "⊞",
    keywords: "embed live projects crm board list view",
    requiresEmbed: true,
    run: (_editor, context) => context?.onRequestEmbed?.(),
  },
  {
    name: "Divider",
    hint: "Separate two sections",
    icon: "—",
    keywords: "horizontal rule",
    run: (editor) => editor.chain().focus().setHorizontalRule().run(),
  },
];

export function filterSlashCommands(
  commands: readonly SlashCommandItem[],
  capabilities: SlashCommandCapabilities,
): SlashCommandItem[] {
  const enableTables = capabilities.enableTables ?? true;
  const enableCallouts = capabilities.enableCallouts ?? false;
  const enableToggles = capabilities.enableToggles ?? false;
  const enableToc = capabilities.enableToc ?? false;
  const allowImages = capabilities.allowImages ?? false;
  const enableEmbeds = capabilities.enableEmbeds ?? false;

  return commands.filter((command) => {
    if (command.requiresTable && !enableTables) return false;
    if (command.requiresCallout && !enableCallouts) return false;
    if (command.requiresToggle && !enableToggles) return false;
    if (command.requiresToc && !enableToc) return false;
    if (command.requiresImage && !allowImages) return false;
    if (command.requiresEmbed && !enableEmbeds) return false;
    return true;
  });
}

export function matchSlashCommand(
  textBeforeCursor: string,
  commands: readonly SlashCommandItem[] = defaultSlashCommands,
): SlashCommandMatch | null {
  const match = /(?:^|\s)\/([\w -]*)$/.exec(textBeforeCursor);
  if (!match) return null;
  const rawQuery = match[1] ?? "";
  const query = rawQuery.toLowerCase();
  return {
    query,
    length: 1 + rawQuery.length,
    items: commands.filter((command) =>
      `${command.name} ${command.keywords}`.toLowerCase().includes(query),
    ),
  };
}

export function slashCommandFromEditor(
  editor: Editor,
  commands: readonly SlashCommandItem[] = defaultSlashCommands,
): {
  from: number;
  to: number;
  query: string;
  items: SlashCommandItem[];
} | null {
  const { selection } = editor.state;
  if (
    !editor.isEditable ||
    !selection.empty ||
    selection.$from.parent.type.name !== "paragraph"
  ) {
    return null;
  }
  const text = selection.$from.parent.textBetween(
    0,
    selection.$from.parentOffset,
    "\n",
  );
  const matched = matchSlashCommand(text, commands);
  if (!matched) return null;
  return {
    from: selection.from - matched.length,
    to: selection.from,
    query: matched.query,
    items: matched.items,
  };
}
