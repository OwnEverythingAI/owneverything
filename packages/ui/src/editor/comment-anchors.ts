import { Extension } from "@tiptap/react";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

export interface CommentAnchorThread {
  id: string;
  status: "open" | "resolved";
  anchorQuote: string | null;
  anchorPrefix?: string | null;
  anchorSuffix?: string | null;
}

export interface SelectionAnchor {
  quote: string;
  prefix: string;
  suffix: string;
}

export interface ResolvedCommentAnchor {
  id: string;
  status: "open" | "resolved";
  from: number;
  to: number;
}

export interface ResolveCommentAnchorsResult {
  resolved: ResolvedCommentAnchor[];
  orphanedIds: string[];
}

export interface DocTextIndex {
  text: string;
  positions: number[];
}

const CONTEXT_LENGTH = 64;
const MAX_QUOTE_LENGTH = 1000;

/**
 * Builds a character-to-ProseMirror-position index matching
 * `doc.textBetween(0, doc.content.size, "\n")` character-for-character.
 */
export function buildDocTextIndex(doc: ProseMirrorNode): DocTextIndex {
  let text = "";
  const positions: number[] = [];
  let first = true;

  doc.nodesBetween(0, doc.content.size, (node, pos) => {
    const leafText =
      !node.isText && node.isLeaf && node.type.spec.leafText
        ? node.type.spec.leafText(node)
        : "";
    const nodeText = node.isText ? (node.text ?? "") : leafText;

    if (node.isBlock && ((node.isLeaf && nodeText) || node.isTextblock)) {
      if (first) {
        first = false;
      } else {
        text += "\n";
        positions.push(-1);
      }
    }

    if (nodeText) {
      text += nodeText;
      for (let i = 0; i < nodeText.length; i += 1) {
        positions.push(node.isText ? pos + i : pos);
      }
    }
  });

  return { text, positions };
}

/**
 * Captures `{ quote, prefix, suffix }` using `"\n"` consistently as the block separator.
 */
export function captureSelectionAnchor(
  doc: ProseMirrorNode,
  from: number,
  to: number,
): SelectionAnchor | null {
  if (from >= to) return null;
  const rawQuote = doc.textBetween(from, to, "\n");
  if (!rawQuote.trim()) return null;
  const quote =
    rawQuote.length > MAX_QUOTE_LENGTH
      ? rawQuote.slice(0, MAX_QUOTE_LENGTH)
      : rawQuote;
  const prefix = doc.textBetween(0, from, "\n").slice(-CONTEXT_LENGTH);
  const suffix = doc
    .textBetween(to, doc.content.size, "\n")
    .slice(0, CONTEXT_LENGTH);
  return { quote, prefix, suffix };
}

function commonSuffixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let score = 0;
  for (let i = 1; i <= max; i += 1) {
    if (a[a.length - i] === b[b.length - i]) score += 1;
    else break;
  }
  return score;
}

function commonPrefixLength(a: string, b: string): number {
  const max = Math.min(a.length, b.length);
  let score = 0;
  for (let i = 0; i < max; i += 1) {
    if (a[i] === b[i]) score += 1;
    else break;
  }
  return score;
}

function mapTextRangeToDoc(
  positions: number[],
  startIdx: number,
  endIdx: number,
): { from: number; to: number } | null {
  let from = -1;
  let to = -1;
  for (let i = startIdx; i < endIdx; i += 1) {
    const pos = positions[i]!;
    if (pos >= 0) {
      if (from === -1) from = pos;
      to = pos + 1;
    }
  }
  if (from === -1 || to <= from) return null;
  return { from, to };
}

/**
 * Resolves quote+prefix+suffix comment anchors against a ProseMirror document
 * using `"\n"` consistently as the block separator.
 */
export function resolveCommentAnchors(
  doc: ProseMirrorNode,
  threads: readonly CommentAnchorThread[],
): ResolveCommentAnchorsResult {
  const anchored = threads.filter(
    (t): t is CommentAnchorThread & { anchorQuote: string } =>
      typeof t.anchorQuote === "string" && t.anchorQuote.length > 0,
  );
  if (!anchored.length) {
    return { resolved: [], orphanedIds: [] };
  }

  const { text, positions } = buildDocTextIndex(doc);
  const resolved: ResolvedCommentAnchor[] = [];
  const orphanedIds: string[] = [];

  for (const thread of anchored) {
    const quote = thread.anchorQuote;
    const candidates: number[] = [];
    let searchFrom = 0;
    while (searchFrom <= text.length - quote.length) {
      const idx = text.indexOf(quote, searchFrom);
      if (idx === -1) break;
      candidates.push(idx);
      searchFrom = idx + 1;
    }

    if (!candidates.length) {
      orphanedIds.push(thread.id);
      continue;
    }

    let bestIndex = candidates[0]!;
    if (candidates.length > 1) {
      const prefix = thread.anchorPrefix ?? "";
      const suffix = thread.anchorSuffix ?? "";
      let bestScore = -1;
      for (const candidate of candidates) {
        const beforeSlice = prefix
          ? text.slice(Math.max(0, candidate - prefix.length), candidate)
          : "";
        const afterSlice = suffix
          ? text.slice(
              candidate + quote.length,
              candidate + quote.length + suffix.length,
            )
          : "";
        const score =
          (prefix ? commonSuffixLength(beforeSlice, prefix) : 0) +
          (suffix ? commonPrefixLength(afterSlice, suffix) : 0);
        if (score > bestScore) {
          bestScore = score;
          bestIndex = candidate;
        }
      }
    }

    const mapped = mapTextRangeToDoc(
      positions,
      bestIndex,
      bestIndex + quote.length,
    );
    if (!mapped) {
      orphanedIds.push(thread.id);
      continue;
    }

    resolved.push({
      id: thread.id,
      status: thread.status,
      from: mapped.from,
      to: mapped.to,
    });
  }

  return { resolved, orphanedIds };
}

export const commentAnchorsPluginKey = new PluginKey<DecorationSet>(
  "oeCommentAnchors",
);

export interface CommentAnchorsStorage {
  threads: readonly CommentAnchorThread[];
  activeCommentId: string | null;
  lastOrphanedKey: string;
  onStartInlineComment?: ((anchor: SelectionAnchor) => void) | undefined;
  onSelectComment?: ((threadId: string) => void) | undefined;
  onOrphanedAnchorsChange?: ((orphanedIds: string[]) => void) | undefined;
}

function buildDecorationsAndNotify(
  doc: ProseMirrorNode,
  storage: CommentAnchorsStorage,
): DecorationSet {
  const { resolved, orphanedIds } = resolveCommentAnchors(doc, storage.threads);
  const nextKey = [...orphanedIds].sort().join(",");
  if (nextKey !== storage.lastOrphanedKey) {
    storage.lastOrphanedKey = nextKey;
    storage.onOrphanedAnchorsChange?.(orphanedIds);
  }

  const decorations: Decoration[] = [];
  for (const item of resolved) {
    // Show open threads plus only the currently selected resolved thread.
    if (item.status !== "open" && item.id !== storage.activeCommentId) {
      continue;
    }
    const isActive = item.id === storage.activeCommentId;
    decorations.push(
      Decoration.inline(item.from, item.to, {
        class: `oe-comment-highlight${isActive ? " is-active" : ""}`,
        "data-thread-id": item.id,
      }),
    );
  }

  return DecorationSet.create(doc, decorations);
}

export const CommentAnchors = Extension.create<Record<string, never>, CommentAnchorsStorage>({
  name: "commentAnchors",

  addStorage() {
    return {
      threads: [],
      activeCommentId: null,
      lastOrphanedKey: "",
      onStartInlineComment: undefined,
      onSelectComment: undefined,
      onOrphanedAnchorsChange: undefined,
    };
  },

  addKeyboardShortcuts() {
    return {
      "Mod-Shift-m": () => {
        const { selection, doc } = this.editor.state;
        if (selection.empty) return false;
        const anchor = captureSelectionAnchor(doc, selection.from, selection.to);
        if (!anchor || !this.storage.onStartInlineComment) return false;
        this.storage.onStartInlineComment(anchor);
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    const storage = this.storage;
    return [
      new Plugin({
        key: commentAnchorsPluginKey,
        state: {
          init(_config, instance) {
            return buildDecorationsAndNotify(instance.doc, storage);
          },
          apply(tr, oldSet) {
            if (tr.docChanged || tr.getMeta(commentAnchorsPluginKey)) {
              return buildDecorationsAndNotify(tr.doc, storage);
            }
            return oldSet;
          },
        },
        props: {
          decorations(state) {
            return commentAnchorsPluginKey.getState(state);
          },
          handleClick(_view, _pos, event) {
            const target = event.target;
            if (!(target instanceof Element)) return false;
            const threadEl = target.closest("[data-thread-id]");
            const threadId = threadEl?.getAttribute("data-thread-id");
            if (!threadId || !storage.onSelectComment) return false;
            storage.onSelectComment(threadId);
            return false;
          },
        },
      }),
    ];
  },
});
