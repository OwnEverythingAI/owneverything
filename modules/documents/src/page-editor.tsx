import { lazy, Suspense } from "react";
import type {
  EmbedRenderer,
  RecordMentionProvider,
} from "@owneverything/core/web";
import type {
  CommentAnchorThread,
  EditorBubbleAction,
  SelectionAnchor,
} from "@owneverything/ui/editor";
import { Owen } from "@owneverything/ui";

const Editor = lazy(() =>
  import("./page-editor-content.tsx").then((module) => ({
    default: module.PageEditor,
  })),
);

export interface PageEditorProps {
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

export function PageEditor(props: PageEditorProps) {
  return (
    <Suspense fallback={<p><Owen state="spin" className="oe-owen-inline" />Loading page…</p>}>
      <Editor {...props} />
    </Suspense>
  );
}
