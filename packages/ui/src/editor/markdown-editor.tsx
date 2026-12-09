import {
  autoUpdate,
  flip,
  FloatingPortal,
  offset,
  shift,
  useFloating,
} from "@floating-ui/react";
import { ChatText } from "@phosphor-icons/react/ChatText";
import { Code } from "@phosphor-icons/react/Code";
import { DotsSixVertical } from "@phosphor-icons/react/DotsSixVertical";
import { LinkSimple } from "@phosphor-icons/react/LinkSimple";
import { Plus } from "@phosphor-icons/react/Plus";
import { TextB } from "@phosphor-icons/react/TextB";
import { TextItalic } from "@phosphor-icons/react/TextItalic";
import { TextStrikethrough } from "@phosphor-icons/react/TextStrikethrough";
import Placeholder from "@tiptap/extension-placeholder";
import { TableKit } from "@tiptap/extension-table";
import TaskItem from "@tiptap/extension-task-item";
import TaskList from "@tiptap/extension-task-list";
import { Markdown } from "@tiptap/markdown";
import { Marked, type marked as globalMarked } from "marked";
import { NodeSelection } from "@tiptap/pm/state";
import {
  EditorContent,
  useEditor,
  type AnyExtension,
  type Editor,
} from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
} from "react";
import { resolvePopoverPortalRoot } from "../popover.tsx";
import { Callout } from "./callout.ts";
import { CodeBlockHighlight } from "./code-block.ts";
import {
  defaultSlashCommands,
  filterSlashCommands,
  slashCommandFromEditor,
  type SlashCommandItem,
} from "./commands.ts";
import {
  captureSelectionAnchor,
  CommentAnchors,
  commentAnchorsPluginKey,
  type CommentAnchorThread,
  type SelectionAnchor,
} from "./comment-anchors.ts";
import { DocumentImage, isAllowedInternalImageSrc } from "./document-image.ts";
import {
  EmbedBlock,
  EmbedPickerDialog,
  type EditorEmbedAdapter,
  type EmbedBlockStorage,
} from "./embed-block.tsx";
import { needsMarkdownSourceEditor } from "./markdown.ts";
import {
  mentionTriggerFromEditor,
  RecordMention,
  type EditorMentionAdapter,
  type EditorMentionItem,
  type RecordMentionStorage,
} from "./record-mention.tsx";
import { TableOfContents } from "./toc.ts";
import { Toggle } from "./toggle.ts";

export interface EditorBubbleAction {
  readonly id: string;
  readonly label: string;
  readonly title?: string | undefined;
  readonly onAction: (context: {
    readonly selectedText: string;
    readonly selectedMarkdown: string;
    readonly from: number;
    readonly to: number;
    readonly editor: Editor;
  }) => void;
}

export function serializeEditorSelectionMarkdown(
  editor: Editor,
  from: number,
  to: number,
): string {
  if (from >= to) return "";
  try {
    const slice = editor.state.doc.slice(from, to);
    const markdownManager = (
      editor as unknown as {
        markdown?: { serialize?: (json: unknown) => string };
      }
    ).markdown;
    if (markdownManager?.serialize) {
      const firstChild = slice.content.firstChild;
      const jsonNodes = slice.content.toJSON() as unknown;
      const docJson = firstChild?.isInline
        ? { type: "doc", content: [{ type: "paragraph", content: jsonNodes }] }
        : { type: "doc", content: jsonNodes };
      const serialized = markdownManager.serialize(docJson);
      if (typeof serialized === "string") {
        return serialized.trim();
      }
    }
  } catch {
    /* Fall back to plain text extraction below. */
  }
  return editor.state.doc.textBetween(from, to, "\n");
}

export interface MarkdownEditorProps {
  value: string;
  onChange?: (markdown: string) => void;
  editable?: boolean;
  label?: string;
  placeholder?: string;
  showToolbar?: boolean;
  bubbleMenu?: boolean;
  blockHandles?: boolean;
  slashCommands?: readonly SlashCommandItem[];
  enableTables?: boolean;
  enableCallouts?: boolean;
  enableToggles?: boolean;
  enableToc?: boolean;
  enableCodeHighlight?: boolean;
  allowInternalImages?: boolean;
  enableEmbeds?: boolean | undefined;
  embedAdapter?: EditorEmbedAdapter | undefined;
  enableRecordMentions?: boolean | undefined;
  mentionAdapter?: EditorMentionAdapter | undefined;
  bubbleActions?: readonly EditorBubbleAction[] | undefined;
  proseClassName?: string;
  onUploadImage?: (file: File) => Promise<{ src: string; alt?: string }>;
  commentThreads?: readonly CommentAnchorThread[];
  activeCommentId?: string | null;
  onStartInlineComment?: (anchor: SelectionAnchor) => void;
  onSelectComment?: (threadId: string) => void;
  onOrphanedAnchorsChange?: (orphanedIds: string[]) => void;
  onBlur?: () => void;
  className?: string;
}

export interface MarkdownEditorExtensionOptions {
  placeholder?: string;
  enableTables?: boolean;
  enableCallouts?: boolean;
  enableToggles?: boolean;
  enableToc?: boolean;
  enableCodeHighlight?: boolean;
  allowInternalImages?: boolean;
  enableCommentAnchors?: boolean;
  enableEmbeds?: boolean | undefined;
  enableRecordMentions?: boolean | undefined;
}

const IMAGE_MIME_RE = /^image\/(png|jpeg|gif|webp|avif)$/i;

export function createMarkdownEditorExtensions(
  options: MarkdownEditorExtensionOptions = {},
): AnyExtension[] {
  const enableTables = options.enableTables ?? true;
  const enableCallouts = options.enableCallouts ?? false;
  const enableToggles = options.enableToggles ?? false;
  const enableToc = options.enableToc ?? false;
  const enableCodeHighlight = options.enableCodeHighlight ?? false;
  const allowInternalImages = options.allowInternalImages ?? false;
  const enableCommentAnchors = options.enableCommentAnchors ?? false;
  const enableEmbeds = options.enableEmbeds ?? false;
  const enableRecordMentions = options.enableRecordMentions ?? false;
  const placeholder =
    options.placeholder ?? "Write something, or type ‘/’ for commands…";

  const extensions: AnyExtension[] = [
    StarterKit.configure({
      heading: { levels: [1, 2, 3] },
      link: {
        openOnClick: false,
        autolink: true,
        defaultProtocol: "https",
        protocols: ["https", "http", "mailto"],
        HTMLAttributes: { rel: "noopener noreferrer", target: "_blank" },
      },
      // Underline has no portable Markdown representation.
      underline: false,
      ...(enableCodeHighlight ? { codeBlock: false } : {}),
    }),
    Markdown.configure({
      marked: new Marked() as unknown as typeof globalMarked,
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    Placeholder.configure({ placeholder }),
  ];

  if (enableTables) {
    extensions.push(
      TableKit.configure({
        table: { resizable: false },
      }),
    );
  }
  if (enableCodeHighlight) {
    extensions.push(CodeBlockHighlight);
  }
  if (enableCallouts) {
    extensions.push(Callout);
  }
  if (enableToggles) {
    extensions.push(Toggle);
  }
  if (enableToc) {
    extensions.push(TableOfContents);
  }
  if (allowInternalImages) {
    extensions.push(DocumentImage);
  }
  if (enableCommentAnchors) {
    extensions.push(CommentAnchors);
  }
  if (enableEmbeds) {
    extensions.push(EmbedBlock);
  }
  if (enableRecordMentions) {
    extensions.push(RecordMention);
  }

  return extensions;
}

interface TopLevelBlockInfo {
  index: number;
  pos: number;
  nodeSize: number;
  top: number;
}

function topLevelBlockOffset(doc: Editor["state"]["doc"], index: number): number {
  let pos = 0;
  for (let i = 0; i < index && i < doc.childCount; i += 1) {
    pos += doc.child(i).nodeSize;
  }
  return pos;
}

function moveTopLevelBlock(
  editor: Editor,
  fromIndex: number,
  targetInsertIndex: number,
): boolean {
  const { state, view } = editor;
  const { doc } = state;
  if (
    fromIndex < 0 ||
    fromIndex >= doc.childCount ||
    targetInsertIndex < 0 ||
    targetInsertIndex > doc.childCount ||
    targetInsertIndex === fromIndex ||
    targetInsertIndex === fromIndex + 1
  ) {
    return false;
  }

  const sourceFrom = topLevelBlockOffset(doc, fromIndex);
  const sourceNode = doc.child(fromIndex);
  const sourceTo = sourceFrom + sourceNode.nodeSize;
  const rawInsertPos = topLevelBlockOffset(doc, targetInsertIndex);

  const tr = state.tr;
  const slice = doc.slice(sourceFrom, sourceTo);
  tr.delete(sourceFrom, sourceTo);
  const mappedInsertPos = tr.mapping.map(rawInsertPos);
  tr.insert(mappedInsertPos, slice.content);
  view.dispatch(tr);
  return true;
}

function duplicateTopLevelBlock(editor: Editor, index: number): boolean {
  const { state, view } = editor;
  const { doc } = state;
  if (index < 0 || index >= doc.childCount) return false;
  const pos = topLevelBlockOffset(doc, index);
  const node = doc.child(index);
  const insertAt = pos + node.nodeSize;
  const tr = state.tr.insert(insertAt, node.copy(node.content));
  view.dispatch(tr);
  return true;
}

function deleteTopLevelBlock(editor: Editor, index: number): boolean {
  const { state, view } = editor;
  const { doc, schema } = state;
  if (index < 0 || index >= doc.childCount) return false;
  const from = topLevelBlockOffset(doc, index);
  const to = from + doc.child(index).nodeSize;
  const tr = state.tr;
  if (doc.childCount === 1) {
    const emptyPara = schema.nodes.paragraph?.create();
    if (!emptyPara) return false;
    tr.replaceWith(from, to, emptyPara);
  } else {
    tr.delete(from, to);
  }
  view.dispatch(tr);
  return true;
}

/** Shared Tiptap Markdown editor with slash commands, bubble menu, block handles, and optional rich extensions. */
export function MarkdownEditor({
  value,
  onChange,
  editable = true,
  label = "Rich text editor",
  placeholder = "Write something, or type ‘/’ for commands…",
  showToolbar = true,
  bubbleMenu = false,
  blockHandles = false,
  slashCommands,
  enableTables = true,
  enableCallouts = false,
  enableToggles = false,
  enableToc = false,
  enableCodeHighlight = false,
  allowInternalImages = false,
  enableEmbeds = false,
  embedAdapter,
  enableRecordMentions = false,
  mentionAdapter,
  bubbleActions,
  proseClassName,
  onUploadImage,
  commentThreads,
  activeCommentId = null,
  onStartInlineComment,
  onSelectComment,
  onOrphanedAnchorsChange,
  onBlur,
  className,
}: MarkdownEditorProps) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const bubbleRef = useRef<HTMLDivElement>(null);

  const canUploadImages = Boolean(allowInternalImages && onUploadImage);
  const canUseEmbeds = Boolean(enableEmbeds && embedAdapter);
  const availableCommands = useMemo(() => {
    const base = slashCommands ?? defaultSlashCommands;
    return filterSlashCommands(base, {
      enableTables,
      enableCallouts,
      enableToggles,
      enableToc,
      allowImages: canUploadImages,
      enableEmbeds: canUseEmbeds,
    });
  }, [
    slashCommands,
    enableTables,
    enableCallouts,
    enableToggles,
    enableToc,
    canUploadImages,
    canUseEmbeds,
  ]);

  const [slash, setSlash] =
    useState<ReturnType<typeof slashCommandFromEditor>>(null);
  const [position, setPosition] = useState({ top: 0, left: 0 });
  const [active, setActive] = useState(0);
  const activeRef = useRef(0);
  const dismissed = useRef<string | null>(null);
  const [embedPickerOpen, setEmbedPickerOpen] = useState(false);

  // @ and [[ mention menu state
  const [mentionMatch, setMentionMatch] =
    useState<ReturnType<typeof mentionTriggerFromEditor>>(null);
  const [mentionItems, setMentionItems] = useState<readonly EditorMentionItem[]>([]);
  const [mentionLoading, setMentionLoading] = useState(false);
  const [mentionPosition, setMentionPosition] = useState({ top: 0, left: 0 });
  const [mentionActive, setMentionActive] = useState(0);
  const mentionActiveRef = useRef(0);
  const mentionDismissed = useRef<string | null>(null);
  const mentionMatchRef = useRef(mentionMatch);
  const mentionItemsRef = useRef(mentionItems);
  mentionMatchRef.current = mentionMatch;
  mentionItemsRef.current = mentionItems;
  const mentionSearchEpochRef = useRef(0);
  const mentionAbortRef = useRef<AbortController | null>(null);
  const mentionTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const enableMentionsRef = useRef(Boolean(enableRecordMentions && mentionAdapter));
  const mentionAdapterRef = useRef(mentionAdapter);
  enableMentionsRef.current = Boolean(enableRecordMentions && mentionAdapter);
  mentionAdapterRef.current = mentionAdapter;
  const [linkOpen, setLinkOpen] = useState(false);
  const [link, setLink] = useState("");
  const [linkError, setLinkError] = useState("");
  const [uploadError, setUploadError] = useState("");
  const [uploadingImage, setUploadingImage] = useState(false);

  // Bubble menu floating state
  const [selectionActive, setSelectionActive] = useState(false);
  const [bubbleFocused, setBubbleFocused] = useState(false);
  const selectionRectRef = useRef<DOMRect>(new DOMRect(0, 0, 0, 0));

  // Block handles state
  const [hoveredBlock, setHoveredBlock] = useState<TopLevelBlockInfo | null>(
    null,
  );
  const [blockMenuOpen, setBlockMenuOpen] = useState(false);
  const [dragState, setDragState] = useState<{
    sourceIndex: number;
    targetIndex: number;
    indicatorTop: number;
  } | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);

  const editorRef = useRef<Editor | null>(null);
  const readyRef = useRef(false);
  const lastSyncedValueRef = useRef(value);
  const onUploadImageRef = useRef(onUploadImage);
  const onStartInlineCommentRef = useRef(onStartInlineComment);
  const onSelectCommentRef = useRef(onSelectComment);
  const onOrphanedAnchorsChangeRef = useRef(onOrphanedAnchorsChange);
  onUploadImageRef.current = onUploadImage;
  onStartInlineCommentRef.current = onStartInlineComment;
  onSelectCommentRef.current = onSelectComment;
  onOrphanedAnchorsChangeRef.current = onOrphanedAnchorsChange;

  const uploadAndInsertImage = useCallback(
    async (file: File, insertPos?: number) => {
      const currentEditor = editorRef.current;
      const uploader = onUploadImageRef.current;
      if (!currentEditor || !uploader || !allowInternalImages) return;
      if (!IMAGE_MIME_RE.test(file.type)) {
        setUploadError(
          "Only PNG, JPEG, GIF, WebP, and AVIF images can be embedded.",
        );
        return;
      }
      setUploadError("");
      setUploadingImage(true);
      try {
        const result = await uploader(file);
        if (!isAllowedInternalImageSrc(result.src)) {
          throw new Error("Invalid internal image path");
        }
        const nodeContent = {
          type: "image",
          attrs: {
            src: result.src.trim(),
            alt: result.alt ?? file.name.replace(/\.[^.]+$/, ""),
          },
        };
        if (typeof insertPos === "number") {
          currentEditor
            .chain()
            .focus()
            .insertContentAt(insertPos, nodeContent)
            .run();
        } else {
          currentEditor.chain().focus().insertContent(nodeContent).run();
        }
      } catch (err) {
        setUploadError(
          err instanceof Error ? err.message : "Unable to upload image",
        );
      } finally {
        setUploadingImage(false);
      }
    },
    [allowInternalImages],
  );

  function choose(currentEditor: Editor, index: number) {
    const match = slashCommandFromEditor(currentEditor, availableCommands);
    const command = match?.items[index];
    if (!match || !command) return;
    currentEditor
      .chain()
      .focus()
      .deleteRange({ from: match.from, to: match.to })
      .run();
    command.run(currentEditor, {
      onRequestImage: () => fileInputRef.current?.click(),
      onRequestEmbed: () => setEmbedPickerOpen(true),
    });
    setSlash(null);
  }

  function chooseMention(currentEditor: Editor, index: number) {
    const match = mentionTriggerFromEditor(currentEditor);
    const item = mentionItemsRef.current[index];
    if (!match || !item) return;
    currentEditor
      .chain()
      .focus()
      .deleteRange({ from: match.from, to: match.to })
      .insertContent([
        {
          type: "recordMention",
          attrs: {
            module: item.reference.module,
            type: item.reference.type,
            id: item.reference.id,
            label: item.title,
            href: item.href,
          },
        },
        { type: "text", text: " " },
      ])
      .run();
    setMentionMatch(null);
    setMentionItems([]);
  }

  const enableCommentAnchors = Boolean(
    commentThreads !== undefined || onStartInlineComment || onSelectComment,
  );

  const extensions = useMemo(
    () =>
      createMarkdownEditorExtensions({
        placeholder,
        enableTables,
        enableCallouts,
        enableToggles,
        enableToc,
        enableCodeHighlight,
        allowInternalImages,
        enableCommentAnchors,
        enableEmbeds,
        enableRecordMentions,
      }),
    [
      placeholder,
      enableTables,
      enableCallouts,
      enableToggles,
      enableToc,
      enableCodeHighlight,
      allowInternalImages,
      enableCommentAnchors,
      enableEmbeds,
      enableRecordMentions,
    ],
  );

  const proseClasses = proseClassName
    ? `oe-editor-prose ${proseClassName}`
    : "oe-editor-prose";

  const editor = useEditor({
    immediatelyRender: false,
    shouldRerenderOnTransaction: true,
    extensions,
    content: value,
    contentType: "markdown",
    editable,
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-label": label,
        "aria-multiline": "true",
        "aria-readonly": String(!editable),
        class: proseClasses,
      },
      handleKeyDown: (view, event) => {
        if (event.isComposing || view.composing) return false;
        const current = view.dom.getAttribute("aria-controls");
        if (!current) return false;
        const cursorKey = `${view.state.selection.from}:${view.state.doc.textContent}`;
        if (event.key === "Escape") {
          if (mentionMatchRef.current) {
            mentionDismissed.current = cursorKey;
            setMentionMatch(null);
            return true;
          }
          dismissed.current = cursorKey;
          setSlash(null);
          return true;
        }
        const match = editorRef.current
          ? slashCommandFromEditor(editorRef.current, availableCommands)
          : null;
        if (match?.items.length) {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            activeRef.current =
              (activeRef.current +
                (event.key === "ArrowDown" ? 1 : -1) +
                match.items.length) %
              match.items.length;
            setActive(activeRef.current);
            return true;
          }
          if (event.key === "Enter" || event.key === "Tab") {
            if (editorRef.current) choose(editorRef.current, activeRef.current);
            return true;
          }
          return false;
        }
        if (mentionMatchRef.current && mentionItemsRef.current.length > 0) {
          const itemsLen = mentionItemsRef.current.length;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            mentionActiveRef.current =
              (mentionActiveRef.current +
                (event.key === "ArrowDown" ? 1 : -1) +
                itemsLen) %
              itemsLen;
            setMentionActive(mentionActiveRef.current);
            return true;
          }
          if (event.key === "Enter" || event.key === "Tab") {
            if (editorRef.current) {
              chooseMention(editorRef.current, mentionActiveRef.current);
            }
            return true;
          }
        }
        return false;
      },
      handlePaste: (_view, event) => {
        const currentEditor = editorRef.current;
        if (!currentEditor) return false;

        if (
          allowInternalImages &&
          onUploadImageRef.current &&
          currentEditor.isEditable &&
          event.clipboardData?.files?.length
        ) {
          const imageFile = Array.from(event.clipboardData.files).find((f) =>
            IMAGE_MIME_RE.test(f.type),
          );
          if (imageFile) {
            event.preventDefault();
            void uploadAndInsertImage(imageFile);
            return true;
          }
        }

        const text = event.clipboardData?.getData("text/plain");
        if (
          currentEditor.isActive("codeBlock") ||
          event.clipboardData?.getData("text/html") ||
          !text
        ) {
          return false;
        }
        event.preventDefault();
        if (
          needsMarkdownSourceEditor(text, {
            allowTables: enableTables,
            allowInternalImages,
            allowToggles: enableToggles,
            allowToc: enableToc,
            allowEmbeds: Boolean(enableEmbeds),
          })
        ) {
          currentEditor.view.dispatch(currentEditor.state.tr.insertText(text));
        } else {
          currentEditor.commands.insertContent(text, {
            contentType: "markdown",
          });
        }
        return true;
      },
      handleDrop: (view, event) => {
        const currentEditor = editorRef.current;
        if (
          !currentEditor ||
          !currentEditor.isEditable ||
          !allowInternalImages ||
          !onUploadImageRef.current ||
          !event.dataTransfer?.files?.length
        ) {
          return false;
        }
        const imageFile = Array.from(event.dataTransfer.files).find((f) =>
          IMAGE_MIME_RE.test(f.type),
        );
        if (!imageFile) return false;
        event.preventDefault();
        const coords = view.posAtCoords({
          left: event.clientX,
          top: event.clientY,
        });
        void uploadAndInsertImage(imageFile, coords?.pos);
        return true;
      },
    },
    onCreate: () => {
      readyRef.current = false;
      queueMicrotask(() => {
        readyRef.current = true;
      });
    },
    onUpdate: ({ editor: nextEditor, transaction }) => {
      if (!readyRef.current || !transaction.docChanged) return;
      const nextMarkdown = nextEditor.getMarkdown();
      lastSyncedValueRef.current = nextMarkdown;
      onChange?.(nextMarkdown);
    },
    onTransaction: ({ editor: nextEditor, transaction }) => {
      if (transaction.docChanged || transaction.selectionSet) {
        const key = `${nextEditor.state.selection.from}:${nextEditor.state.doc.textContent}`;
        let slashActive = false;
        if (dismissed.current !== key) {
          dismissed.current = null;
          const match = slashCommandFromEditor(nextEditor, availableCommands);
          setSlash(match);
          activeRef.current = 0;
          setActive(0);
          if (match) {
            slashActive = true;
            if (root.current) {
              const cursor = nextEditor.view.coordsAtPos(
                nextEditor.state.selection.from,
              );
              const bounds = root.current.getBoundingClientRect();
              setPosition({
                top: cursor.bottom - bounds.top + 8,
                left: Math.max(
                  0,
                  Math.min(cursor.left - bounds.left, bounds.width - 304),
                ),
              });
            }
          }
        } else {
          setSlash(null);
        }

        if (
          !slashActive &&
          enableMentionsRef.current &&
          mentionAdapterRef.current &&
          nextEditor.isEditable
        ) {
          if (mentionDismissed.current !== key) {
            mentionDismissed.current = null;
            const mMatch = mentionTriggerFromEditor(nextEditor);
            setMentionMatch(mMatch);
            if (mMatch && root.current) {
              try {
                const cursor = nextEditor.view.coordsAtPos(
                  nextEditor.state.selection.from,
                );
                const bounds = root.current.getBoundingClientRect();
                setMentionPosition({
                  top: cursor.bottom - bounds.top + 8,
                  left: Math.max(
                    0,
                    Math.min(cursor.left - bounds.left, bounds.width - 304),
                  ),
                });
              } catch {
                /* Ignore transient coords error */
              }
            }
          } else {
            setMentionMatch(null);
          }
        } else {
          setMentionMatch(null);
        }
      }

      if (bubbleMenu && nextEditor.isEditable) {
        const { selection } = nextEditor.state;
        const hasRange =
          nextEditor.isFocused &&
          !(selection instanceof NodeSelection) &&
          !selection.empty;
        setSelectionActive(hasRange);
        if (hasRange) {
          try {
            const start = nextEditor.view.coordsAtPos(selection.from);
            const end = nextEditor.view.coordsAtPos(selection.to);
            const top = Math.min(start.top, end.top);
            const bottom = Math.max(start.bottom, end.bottom);
            const left = Math.min(start.left, end.left);
            const right = Math.max(start.right, end.right);
            selectionRectRef.current = new DOMRect(
              left,
              top,
              Math.max(1, right - left),
              Math.max(1, bottom - top),
            );
          } catch {
            /* Ignore transient pos errors while mounting */
          }
        }
      } else {
        setSelectionActive(false);
      }
    },
    onBlur: ({ event }) => {
      setSlash(null);
      setMentionMatch(null);
      const related = event?.relatedTarget;
      const inBubble =
        related instanceof Node && Boolean(bubbleRef.current?.contains(related));
      if (!inBubble && !linkOpen) {
        setSelectionActive(false);
      }
      onBlur?.();
    },
  });

  editorRef.current = editor;

  useEffect(() => {
    editor?.setEditable(editable, false);
    editor?.view.dom.setAttribute("aria-readonly", String(!editable));
    if (!editable) {
      setSlash(null);
      setMentionMatch(null);
      setEmbedPickerOpen(false);
      setSelectionActive(false);
      setLinkOpen(false);
      setHoveredBlock(null);
      setBlockMenuOpen(false);
    }
  }, [editor, editable]);

  // Task checkboxes are drawn by the editor and stay enabled when it is
  // read-only. Text that cannot be changed must not offer a box to tick.
  useEffect(() => {
    if (!editor || editable) return;
    const root = editor.view.dom;
    const boxes = () =>
      root.querySelectorAll<HTMLInputElement>('li[data-checked] input[type="checkbox"]');
    const lock = () => {
      for (const box of boxes()) if (!box.disabled) box.disabled = true;
    };
    lock();
    const observer = new MutationObserver(lock);
    observer.observe(root, { childList: true, subtree: true });
    return () => {
      observer.disconnect();
      for (const box of boxes()) box.disabled = false;
    };
  }, [editor, editable]);

  useEffect(() => {
    if (!editor || !enableEmbeds) return;
    const storage = (
      editor.storage as unknown as { embedBlock?: EmbedBlockStorage }
    ).embedBlock;
    if (!storage) return;
    storage.adapter = embedAdapter;
    for (const listener of storage.subscribers) {
      listener();
    }
  }, [editor, enableEmbeds, embedAdapter]);

  useEffect(() => {
    if (!editor || !enableRecordMentions) return;
    const storage = (
      editor.storage as unknown as { recordMention?: RecordMentionStorage }
    ).recordMention;
    if (!storage) return;
    storage.adapter = mentionAdapter;
    for (const listener of storage.subscribers) {
      listener();
    }
  }, [editor, enableRecordMentions, mentionAdapter]);

  useEffect(() => {
    clearTimeout(mentionTimerRef.current);
    mentionAbortRef.current?.abort();
    mentionAbortRef.current = null;

    if (!mentionMatch || !enableRecordMentions || !mentionAdapter || !editable) {
      setMentionItems([]);
      setMentionLoading(false);
      return;
    }

    const epoch = ++mentionSearchEpochRef.current;
    const query = mentionMatch.query;
    setMentionLoading(true);

    mentionTimerRef.current = setTimeout(() => {
      const controller = new AbortController();
      mentionAbortRef.current = controller;
      void mentionAdapter
        .search(query, controller.signal)
        .then((items) => {
          if (
            controller.signal.aborted ||
            mentionSearchEpochRef.current !== epoch
          ) {
            return;
          }
          setMentionItems(items);
          setMentionLoading(false);
          mentionActiveRef.current = 0;
          setMentionActive(0);
        })
        .catch(() => {
          if (
            controller.signal.aborted ||
            mentionSearchEpochRef.current !== epoch
          ) {
            return;
          }
          setMentionItems([]);
          setMentionLoading(false);
        });
    }, 150);

    return () => {
      clearTimeout(mentionTimerRef.current);
      mentionAbortRef.current?.abort();
    };
  }, [
    mentionMatch?.trigger,
    mentionMatch?.query,
    enableRecordMentions,
    mentionAdapter,
    editable,
  ]);

  useEffect(() => {
    if (!editor || editor.isFocused) return;
    if (value === lastSyncedValueRef.current) return;
    lastSyncedValueRef.current = value;
    if (editor.getMarkdown() !== value) {
      editor.commands.setContent(value, {
        contentType: "markdown",
        emitUpdate: false,
      });
    }
  }, [editor, value]);

  // Sync CommentAnchors plugin storage cleanly when thread/callback props update.
  useEffect(() => {
    if (!editor || !enableCommentAnchors) return;
    const storage = (
      editor.storage as unknown as {
        commentAnchors?: {
          threads: readonly CommentAnchorThread[];
          activeCommentId: string | null;
          onStartInlineComment?: ((anchor: SelectionAnchor) => void) | undefined;
          onSelectComment?: ((threadId: string) => void) | undefined;
          onOrphanedAnchorsChange?: ((orphanedIds: string[]) => void) | undefined;
        };
      }
    ).commentAnchors;
    if (!storage) return;
    storage.threads = commentThreads ?? [];
    storage.activeCommentId = activeCommentId ?? null;
    storage.onStartInlineComment = (anchor) =>
      onStartInlineCommentRef.current?.(anchor);
    storage.onSelectComment = (threadId) =>
      onSelectCommentRef.current?.(threadId);
    storage.onOrphanedAnchorsChange = (orphanedIds) =>
      onOrphanedAnchorsChangeRef.current?.(orphanedIds);
    editor.view.dispatch(
      editor.state.tr.setMeta(commentAnchorsPluginKey, { refresh: true }),
    );
  }, [editor, enableCommentAnchors, commentThreads, activeCommentId]);

  useEffect(() => {
    if (!editor) return;
    if (slash) {
      editor.view.dom.setAttribute("aria-controls", `${id}-commands`);
      if (slash.items.length) {
        editor.view.dom.setAttribute(
          "aria-activedescendant",
          `${id}-command-${active}`,
        );
      } else {
        editor.view.dom.removeAttribute("aria-activedescendant");
      }
    } else if (mentionMatch && enableRecordMentions && mentionAdapter && editable) {
      editor.view.dom.setAttribute("aria-controls", `${id}-mentions`);
      if (mentionItems.length) {
        editor.view.dom.setAttribute(
          "aria-activedescendant",
          `${id}-mention-${mentionActive}`,
        );
      } else {
        editor.view.dom.removeAttribute("aria-activedescendant");
      }
    } else {
      editor.view.dom.removeAttribute("aria-controls");
      editor.view.dom.removeAttribute("aria-activedescendant");
    }
    root.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: "nearest" });
  }, [
    editor,
    slash,
    active,
    mentionMatch,
    mentionItems.length,
    mentionActive,
    enableRecordMentions,
    mentionAdapter,
    editable,
    id,
  ]);

  useEffect(() => {
    return () => {
      dragCleanupRef.current?.();
    };
  }, []);

  // Bubble menu positioning via @floating-ui/react + resolvePopoverPortalRoot
  const bubbleVisible = Boolean(
    editable &&
      bubbleMenu &&
      editor &&
      (selectionActive || linkOpen || bubbleFocused),
  );

  const {
    refs: bubbleRefs,
    floatingStyles: bubbleFloatingStyles,
    update: updateBubblePosition,
  } = useFloating({
    open: bubbleVisible,
    placement: "top",
    strategy: "fixed",
    middleware: [offset(8), flip(), shift({ padding: 8 })],
    whileElementsMounted: autoUpdate,
  });

  useEffect(() => {
    if (!bubbleVisible) return;
    bubbleRefs.setReference({
      getBoundingClientRect: () => selectionRectRef.current,
    });
    updateBubblePosition();
  }, [bubbleVisible, bubbleRefs, updateBubblePosition, selectionActive, linkOpen]);

  const setBubbleFloatingRef = useCallback(
    (node: HTMLDivElement | null) => {
      bubbleRef.current = node;
      bubbleRefs.setFloating(node);
    },
    [bubbleRefs],
  );

  const bubblePortalRoot = useMemo(
    () => resolvePopoverPortalRoot(root.current),
    [bubbleVisible],
  );

  function applyLink() {
    if (!editor) return;
    try {
      const url = new URL(link.trim());
      if (
        !["https:", "http:", "mailto:"].includes(url.protocol) ||
        (url.protocol === "mailto:" && !url.pathname)
      ) {
        throw new Error("Invalid link");
      }
    } catch {
      setLinkError("Use a valid https://, http://, or mailto: link.");
      return;
    }
    editor
      .chain()
      .focus()
      .extendMarkRange("link")
      .setLink({ href: link.trim() })
      .run();
    setLinkOpen(false);
    setBubbleFocused(false);
  }

  function handleEditorMouseMove(event: React.MouseEvent<HTMLDivElement>) {
    if (!editable || !blockHandles || !editor || !root.current || dragState) {
      return;
    }
    if (blockMenuOpen) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (target.closest(".oe-block-gutter") || target.closest(".oe-block-menu")) {
      return;
    }
    const proseDom = editor.view.dom;
    let blockEl: Element | null = target;
    while (blockEl && blockEl.parentElement !== proseDom) {
      blockEl = blockEl.parentElement;
    }
    if (!blockEl || blockEl.parentElement !== proseDom) return;
    const children = Array.from(proseDom.children);
    const index = children.indexOf(blockEl);
    if (index < 0 || index >= editor.state.doc.childCount) return;

    const rootRect = root.current.getBoundingClientRect();
    const blockRect = blockEl.getBoundingClientRect();
    const pos = topLevelBlockOffset(editor.state.doc, index);
    const nodeSize = editor.state.doc.child(index).nodeSize;
    setHoveredBlock({
      index,
      pos,
      nodeSize,
      top: Math.max(0, blockRect.top - rootRect.top),
    });
  }

  function handleInsertBlockBelow() {
    if (!editor || !hoveredBlock) return;
    const insertPos = hoveredBlock.pos + hoveredBlock.nodeSize;
    editor
      .chain()
      .focus()
      .insertContentAt(insertPos, {
        type: "paragraph",
        content: [{ type: "text", text: "/" }],
      })
      .setTextSelection(insertPos + 2)
      .run();
    setBlockMenuOpen(false);
  }

  function startBlockDragOrMenu(event: React.PointerEvent<HTMLButtonElement>) {
    if (!editor || !hoveredBlock || !root.current) return;
    if (event.button !== 0) return;
    event.preventDefault();
    const sourceIndex = hoveredBlock.index;
    const startY = event.clientY;
    let moved = false;
    let currentTargetIndex = sourceIndex;

    const computeDropTarget = (clientY: number) => {
      if (!root.current) return;
      const rootRect = root.current.getBoundingClientRect();
      const children = Array.from(editor.view.dom.children);
      let chosenIndex = children.length;
      let indicatorTop = 0;

      for (let i = 0; i < children.length; i += 1) {
        const rect = children[i]!.getBoundingClientRect();
        const mid = rect.top + rect.height / 2;
        if (clientY < mid) {
          chosenIndex = i;
          indicatorTop = rect.top - rootRect.top;
          break;
        }
        indicatorTop = rect.bottom - rootRect.top;
      }
      currentTargetIndex = chosenIndex;
      setDragState({
        sourceIndex,
        targetIndex: chosenIndex,
        indicatorTop: Math.max(0, indicatorTop),
      });
    };

    const onMove = (moveEvent: PointerEvent) => {
      if (!moved && Math.abs(moveEvent.clientY - startY) > 5) {
        moved = true;
        setBlockMenuOpen(false);
      }
      if (moved) {
        computeDropTarget(moveEvent.clientY);
      }
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      dragCleanupRef.current = null;
    };

    const onUp = () => {
      cleanup();
      if (moved) {
        moveTopLevelBlock(editor, sourceIndex, currentTargetIndex);
        setDragState(null);
      } else {
        setBlockMenuOpen((prev) => !prev);
      }
    };

    dragCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
  }

  function handleFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (file) {
      void uploadAndInsertImage(file);
    }
  }

  const linkPopoverContent = linkOpen && editable && editor && (
    <div className="oe-editor-link-popover">
      <label>
        Link URL{" "}
        <input
          autoFocus
          type="url"
          value={link}
          placeholder="https://example.com"
          onChange={(event) => setLink(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              setLinkOpen(false);
              setBubbleFocused(false);
              editor.commands.focus();
            }
            if (event.key === "Enter") {
              event.preventDefault();
              applyLink();
            }
          }}
        />
      </label>
      <button type="button" onClick={applyLink}>
        Apply link
      </button>
      <button
        type="button"
        onClick={() => {
          editor.chain().focus().extendMarkRange("link").unsetLink().run();
          setLinkOpen(false);
          setBubbleFocused(false);
        }}
      >
        Remove link
      </button>
      <button
        type="button"
        onClick={() => {
          setLinkOpen(false);
          setBubbleFocused(false);
          editor.commands.focus();
        }}
      >
        Cancel
      </button>
      {linkError && (
        <p className="oe-editor-link-error" role="alert">
          {linkError}
        </p>
      )}
    </div>
  );

  const formattingButtons = editable && editor && (
    <>
      {(
        [
          [
            "Bold",
            <TextB key="icon" size={15} weight="bold" aria-hidden="true" />,
            "bold",
            () => editor.chain().focus().toggleBold().run(),
          ],
          [
            "Italic",
            <TextItalic key="icon" size={15} aria-hidden="true" />,
            "italic",
            () => editor.chain().focus().toggleItalic().run(),
          ],
          [
            "Strikethrough",
            <TextStrikethrough key="icon" size={15} aria-hidden="true" />,
            "strike",
            () => editor.chain().focus().toggleStrike().run(),
          ],
          [
            "Inline code",
            <Code key="icon" size={15} aria-hidden="true" />,
            "code",
            () => editor.chain().focus().toggleCode().run(),
          ],
        ] as const
      ).map(([name, glyph, mark, command]) => (
        <button
          key={name}
          type="button"
          aria-label={name}
          title={name}
          aria-pressed={editor.isActive(mark)}
          onMouseDown={(event) => event.preventDefault()}
          onClick={command}
        >
          {glyph}
        </button>
      ))}
      <button
        type="button"
        aria-label="Add or edit link"
        title="Link"
        aria-expanded={linkOpen}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => {
          setLink(String(editor.getAttributes("link")["href"] ?? ""));
          setLinkError("");
          setLinkOpen((open) => !open);
        }}
      >
        <LinkSimple size={15} aria-hidden="true" />
      </button>
    </>
  );

  const rootClasses = [
    "oe-editor",
    blockHandles && editable ? "has-block-handles" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div
      className={rootClasses}
      ref={root}
      onMouseMove={handleEditorMouseMove}
      onMouseLeave={() => {
        if (!blockMenuOpen && !dragState) {
          setHoveredBlock(null);
        }
      }}
    >
      {canUploadImages && editable && (
        <input
          ref={fileInputRef}
          type="file"
          accept="image/png,image/jpeg,image/gif,image/webp,image/avif"
          className="oe-editor-hidden-file"
          aria-hidden="true"
          tabIndex={-1}
          onChange={handleFileChange}
        />
      )}
      {editable && showToolbar && editor && (
        <div
          className="oe-editor-toolbar"
          role="group"
          aria-label="Text formatting"
        >
          {formattingButtons}
          <span className="oe-editor-toolbar-divider" />
          <select
            aria-label="Insert content"
            value=""
            onChange={(event) => {
              availableCommands[Number(event.target.value)]?.run(editor, {
                onRequestImage: () => fileInputRef.current?.click(),
                onRequestEmbed: () => setEmbedPickerOpen(true),
              });
            }}
          >
            <option value="" disabled>
              Insert…
            </option>
            {availableCommands.map((command, index) => (
              <option key={command.name} value={index}>
                {command.name}
              </option>
            ))}
          </select>
          <span className="oe-editor-toolbar-hint">
            Markdown supported · / commands
          </span>
        </div>
      )}
      {showToolbar && linkPopoverContent}

      {bubbleVisible && editor && (
        <FloatingPortal root={bubblePortalRoot ?? undefined}>
          <div
            ref={setBubbleFloatingRef}
            style={bubbleFloatingStyles}
            className="oe-editor-bubble"
            role="group"
            aria-label="Text formatting"
            onFocusCapture={() => setBubbleFocused(true)}
            onBlurCapture={(event) => {
              const related = event.relatedTarget;
              if (
                !(related instanceof Node) ||
                !bubbleRef.current?.contains(related)
              ) {
                setBubbleFocused(false);
              }
            }}
          >
            <div className="oe-editor-bubble-row">
              {formattingButtons}
              {bubbleActions?.map((action) => (
                <button
                  key={action.id}
                  type="button"
                  aria-label={action.label}
                  title={action.title ?? action.label}
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    const { selection, doc } = editor.state;
                    const from = selection.from;
                    const to = selection.to;
                    action.onAction({
                      selectedText: doc.textBetween(from, to, "\n"),
                      selectedMarkdown: serializeEditorSelectionMarkdown(
                        editor,
                        from,
                        to,
                      ),
                      from,
                      to,
                      editor,
                    });
                  }}
                >
                  {action.label}
                </button>
              ))}
              {onStartInlineComment && (
                <button
                  type="button"
                  aria-label="Add inline comment"
                  title="Comment (⌘/Ctrl+Shift+M)"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    const { selection, doc } = editor.state;
                    const anchor = captureSelectionAnchor(
                      doc,
                      selection.from,
                      selection.to,
                    );
                    if (anchor) onStartInlineComment(anchor);
                  }}
                >
                  <ChatText size={15} aria-hidden="true" />
                  Comment
                </button>
              )}
            </div>
            {linkPopoverContent}
          </div>
        </FloatingPortal>
      )}

      {editable && blockHandles && editor && hoveredBlock && (
        <div
          className="oe-block-gutter"
          style={{ top: hoveredBlock.top }}
          contentEditable={false}
        >
          <button
            type="button"
            className="oe-block-gutter-btn"
            aria-label="Insert block below"
            title="Insert block below"
            onMouseDown={(event) => event.preventDefault()}
            onClick={handleInsertBlockBelow}
          >
            <Plus size={13} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="oe-block-gutter-btn oe-block-drag-handle"
            aria-label="Drag to reorder block"
            aria-expanded={blockMenuOpen}
            title="Drag to reorder or click for block actions"
            onPointerDown={startBlockDragOrMenu}
          >
            <DotsSixVertical size={13} aria-hidden="true" />
          </button>
          {blockMenuOpen && (
            <div
              className="oe-block-menu"
              role="menu"
              aria-label="Block actions"
            >
              <button
                type="button"
                role="menuitem"
                disabled={hoveredBlock.index === 0}
                onClick={() => {
                  moveTopLevelBlock(
                    editor,
                    hoveredBlock.index,
                    hoveredBlock.index - 1,
                  );
                  setBlockMenuOpen(false);
                }}
              >
                Move up
              </button>
              <button
                type="button"
                role="menuitem"
                disabled={hoveredBlock.index >= editor.state.doc.childCount - 1}
                onClick={() => {
                  moveTopLevelBlock(
                    editor,
                    hoveredBlock.index,
                    hoveredBlock.index + 2,
                  );
                  setBlockMenuOpen(false);
                }}
              >
                Move down
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  duplicateTopLevelBlock(editor, hoveredBlock.index);
                  setBlockMenuOpen(false);
                }}
              >
                Duplicate
              </button>
              <button
                type="button"
                role="menuitem"
                className="is-danger"
                onClick={() => {
                  deleteTopLevelBlock(editor, hoveredBlock.index);
                  setBlockMenuOpen(false);
                  setHoveredBlock(null);
                }}
              >
                Delete
              </button>
            </div>
          )}
        </div>
      )}

      {dragState && (
        <div
          className="oe-block-drop-indicator"
          style={{ top: dragState.indicatorTop }}
          aria-hidden="true"
        />
      )}

      {uploadingImage && (
        <p className="oe-editor-upload-status" role="status">
          Uploading image…
        </p>
      )}
      {uploadError && (
        <p className="oe-editor-link-error" role="alert">
          {uploadError}
        </p>
      )}

      <EditorContent editor={editor} />
      {!editor && <p className="oe-editor-loading">Loading editor…</p>}
      {slash && editable && (
        <div className="oe-editor-command-menu" style={position}>
          <div className="oe-editor-command-caption">Insert content</div>
          <div role="listbox" aria-label="Slash commands" id={`${id}-commands`}>
            {slash.items.map((command, index) => (
              <button
                type="button"
                role="option"
                aria-selected={active === index}
                id={`${id}-command-${index}`}
                key={command.name}
                onMouseDown={(event) => event.preventDefault()}
                onMouseMove={() => {
                  if (activeRef.current !== index) {
                    activeRef.current = index;
                    setActive(index);
                  }
                }}
                onClick={() => editor && choose(editor, index)}
              >
                <span className="oe-editor-command-icon" aria-hidden="true">
                  {command.icon}
                </span>
                <span>
                  <strong>{command.name}</strong>
                  <small>{command.hint}</small>
                </span>
              </button>
            ))}
            {!slash.items.length && (
              <p className="oe-combobox-empty" role="status">
                No commands found. Try “heading” or “list”.
              </p>
            )}
          </div>
          <div className="oe-editor-command-footer">
            ↑↓ to browse · Enter to insert · Esc to close
          </div>
        </div>
      )}
      {!slash &&
        mentionMatch &&
        enableRecordMentions &&
        mentionAdapter &&
        editable && (
          <div
            className="oe-editor-command-menu oe-mention-menu"
            style={mentionPosition}
          >
            <div className="oe-editor-command-caption">Link a record</div>
            <div role="listbox" aria-label="Record mentions" id={`${id}-mentions`}>
              {mentionItems.map((item, index) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={mentionActive === index}
                  id={`${id}-mention-${index}`}
                  key={`${item.reference.module}:${item.reference.type}:${item.reference.id}`}
                  onMouseDown={(event) => event.preventDefault()}
                  onMouseMove={() => {
                    if (mentionActiveRef.current !== index) {
                      mentionActiveRef.current = index;
                      setMentionActive(index);
                    }
                  }}
                  onClick={() => editor && chooseMention(editor, index)}
                >
                  <span className="oe-editor-command-icon" aria-hidden="true">
                    {item.moduleTitle.slice(0, 2).toUpperCase()}
                  </span>
                  <span>
                    <strong>{item.title}</strong>
                    <small>
                      {item.moduleTitle} · {item.typeTitle}
                      {item.subtitle ? ` · ${item.subtitle}` : ""}
                    </small>
                  </span>
                </button>
              ))}
              {!mentionItems.length && (
                <p className="oe-combobox-empty" role="status">
                  {mentionLoading
                    ? "Searching records…"
                    : "No matching records found."}
                </p>
              )}
            </div>
            <div className="oe-editor-command-footer">
              ↑↓ to browse · Enter to link · Esc to close
            </div>
          </div>
        )}
      {canUseEmbeds && embedAdapter && (
        <EmbedPickerDialog
          open={embedPickerOpen}
          adapter={embedAdapter}
          onInsert={(attrs) => {
            editor?.chain().focus().insertContent({ type: "embedBlock", attrs }).run();
          }}
          onClose={() => setEmbedPickerOpen(false)}
        />
      )}
    </div>
  );
}
