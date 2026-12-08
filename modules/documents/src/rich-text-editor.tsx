import type {
  EmbedRenderer,
  RecordMentionProvider,
} from "@owneverything/core/web";
import {
  MarkdownEditor,
  type CommentAnchorThread,
  type EditorBubbleAction,
  type SelectionAnchor,
} from "@owneverything/ui/editor";

export interface RichTextEditorProps {
  value: string;
  onChange?: ((markdown: string) => void) | undefined;
  editable?: boolean | undefined;
  label?: string | undefined;
  onUploadImage?: ((file: File) => Promise<{ src: string; alt?: string }>) | undefined;
  commentThreads?: readonly CommentAnchorThread[] | undefined;
  activeCommentId?: string | null | undefined;
  onStartInlineComment?: ((anchor: SelectionAnchor) => void) | undefined;
  onSelectComment?: ((threadId: string) => void) | undefined;
  onOrphanedAnchorsChange?: ((orphanedIds: string[]) => void) | undefined;
  embedRenderer?: EmbedRenderer | undefined;
  recordMentions?: RecordMentionProvider | undefined;
  bubbleActions?: readonly EditorBubbleAction[] | undefined;
}

/** Markdown is the storage contract; the editor schema is only a browser concern. */
export function RichTextEditor({
  value,
  onChange,
  editable = true,
  label = "Document content",
  onUploadImage,
  commentThreads,
  activeCommentId,
  onStartInlineComment,
  onSelectComment,
  onOrphanedAnchorsChange,
  embedRenderer,
  recordMentions,
  bubbleActions,
}: RichTextEditorProps) {
  return (
    <MarkdownEditor
      className="page-editor"
      proseClassName="page-prose"
      value={value}
      editable={editable}
      label={label}
      showToolbar={false}
      bubbleMenu={true}
      blockHandles={true}
      enableTables={true}
      enableCallouts={true}
      enableToggles={true}
      enableToc={true}
      enableCodeHighlight={true}
      allowInternalImages={true}
      enableEmbeds={true}
      {...(embedRenderer ? { embedAdapter: embedRenderer } : {})}
      enableRecordMentions={Boolean(recordMentions)}
      {...(recordMentions ? { mentionAdapter: recordMentions } : {})}
      {...(bubbleActions?.length ? { bubbleActions } : {})}
      {...(onChange ? { onChange } : {})}
      {...(onUploadImage ? { onUploadImage } : {})}
      {...(commentThreads !== undefined ? { commentThreads } : {})}
      {...(activeCommentId !== undefined ? { activeCommentId } : {})}
      {...(onStartInlineComment ? { onStartInlineComment } : {})}
      {...(onSelectComment ? { onSelectComment } : {})}
      {...(onOrphanedAnchorsChange ? { onOrphanedAnchorsChange } : {})}
    />
  );
}
