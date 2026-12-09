import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { z } from "zod";
import {
  DOCUMENT_BODY_MAX_LENGTH,
  DocumentCommentPage,
  DocumentRecord,
  DocumentRevision,
  type DocumentCover,
} from "@owneverything/contracts";
import {
  formatDateTime,
  type ActionClient,
  type ConfirmAction,
  type EmbedRenderer,
  type ModulePageProps,
  type RecordMentionProvider,
  type RecordNavigation,
} from "@owneverything/core/web";
import { Brain } from "@phosphor-icons/react/Brain";
import { ChatCircle } from "@phosphor-icons/react/ChatCircle";
import { DownloadSimple } from "@phosphor-icons/react/DownloadSimple";
import { Keyboard } from "@phosphor-icons/react/Keyboard";
import { ListChecks } from "@phosphor-icons/react/ListChecks";
import {
  AutosaveIndicator,
  createIdempotencyKey,
  Popover,
} from "@owneverything/ui";
import {
  isAllowedInternalImageSrc,
  type EditorBubbleAction,
  type SelectionAnchor,
} from "@owneverything/ui/editor";
import { BacklinkList } from "./backlinks-list.tsx";
import { CommentsPanel } from "./comments-panel.tsx";
import { DocToIssuesDialog, PromoteToMemoryDialog } from "./doc-workflows.tsx";
import { Links } from "./links.tsx";
import { PageEditor } from "./page-editor.tsx";
import type { DocumentTreeItem } from "./space-navigation.tsx";
import {
  type Doc,
  type Revision,
  type Run,
  download,
  fileContent,
} from "./web-shared.ts";

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
const AUTO_SAVE_DEBOUNCE_MS = 2500;

const ICON_PRESETS = [
  "📄",
  "📝",
  "📘",
  "🚀",
  "🧭",
  "💡",
  "✅",
  "🔒",
  "📊",
  "🛠️",
  "🎯",
  "📌",
] as const;

const COVER_COLOR_PRESETS = [
  { label: "Slate", value: "#3b4252" },
  { label: "Cobalt", value: "#3f5cab" },
  { label: "Sage", value: "#2f7d57" },
  { label: "Amber", value: "#9a6410" },
  { label: "Rose", value: "#a1434c" },
] as const;

const COVER_GRADIENT_PRESETS = [
  {
    label: "Dusk",
    value: "linear-gradient(135deg, #3f5cab 0%, #7b5ea7 100%)",
  },
  {
    label: "Forest",
    value: "linear-gradient(135deg, #2f7d57 0%, #3f6d7a 100%)",
  },
  {
    label: "Sunrise",
    value: "linear-gradient(135deg, #b45a3c 0%, #c98f3b 100%)",
  },
] as const;

type SaveStatus = "idle" | "dirty" | "saving" | "saved" | "error";
type CommentThreadItem = z.infer<typeof DocumentCommentPage>["threads"][number];

function hasOpenDialog(): boolean {
  return (
    typeof document !== "undefined" &&
    Boolean(document.querySelector("dialog[open]"))
  );
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : "Unable to save document";
}

function coverStyle(cover: DocumentCover | null): React.CSSProperties | undefined {
  if (!cover || cover.type === "image") return undefined;
  return { background: cover.value };
}

export function DocumentEditor({
  doc,
  spaceName,
  spaceTreeDocs = [],
  actions,
  canWrite,
  busy,
  run,
  refresh,
  onOpenDoc,
  onOpenLibrary,
  onDocSynced,
  onDirtyChange,
  confirm,
  records,
  embedRenderer,
  recordMentions,
  Dialog,
}: {
  doc: Doc;
  spaceName?: string | undefined;
  spaceTreeDocs?: readonly DocumentTreeItem[] | undefined;
  actions: ActionClient;
  canWrite: boolean;
  busy: boolean;
  run: Run;
  refresh: () => Promise<void>;
  onOpenDoc?: ((id: string) => Promise<void>) | undefined;
  /** Leaves the open page for the space's library. */
  onOpenLibrary?: (() => Promise<void>) | undefined;
  onDocSynced?: ((updated: DocumentTreeItem & { body?: string }) => void) | undefined;
  onDirtyChange: (dirty: boolean) => void;
  confirm: ConfirmAction;
  records?: RecordNavigation | undefined;
  embedRenderer?: EmbedRenderer | undefined;
  recordMentions?: RecordMentionProvider | undefined;
  Dialog?: ModulePageProps["Dialog"];
}) {
  const [commentsOpen, setCommentsOpen] = useState(false);
  const [focusRequest, setFocusRequest] = useState(0);
  const [resolveRequest, setResolveRequest] = useState(0);
  const [helpOpen, setHelpOpen] = useState(false);
  const [issuesDialogState, setIssuesDialogState] = useState<{
    open: boolean;
    initialMarkdown?: string | undefined;
  }>({ open: false });
  const [memoryDialogState, setMemoryDialogState] = useState<{
    open: boolean;
    initialMarkdown?: string | undefined;
  }>({ open: false });
  const [openThreads, setOpenThreads] = useState<string>("");
  const [commentThreads, setCommentThreads] = useState<CommentThreadItem[]>([]);
  const [commentRevision, setCommentRevision] = useState(0);
  const [pendingAnchor, setPendingAnchor] = useState<SelectionAnchor | null>(
    null,
  );
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [orphanedThreadIds, setOrphanedThreadIds] = useState<string[]>([]);

  // Latest committed server snapshot & controlled draft state.
  const latestDocRef = useRef<Doc>(doc);
  const [committedDoc, setCommittedDoc] = useState<Doc>(doc);
  const [title, setTitle] = useState(doc.title);
  const [body, setBody] = useState(doc.body);
  const [folder, setFolder] = useState(doc.folder);
  const [template, setTemplate] = useState(doc.template);
  const [companyId, setCompanyId] = useState(doc.companyId ?? "");
  const [projectId, setProjectId] = useState(doc.projectId ?? "");
  const [ticketId, setTicketId] = useState(doc.ticketId ?? "");
  const [icon, setIcon] = useState<string | null>(doc.icon);
  const [cover, setCover] = useState<DocumentCover | null>(doc.cover);

  const titleRef = useRef(title);
  const bodyRef = useRef(body);
  const folderRef = useRef(folder);
  const templateRef = useRef(template);
  const companyIdRef = useRef(companyId);
  const projectIdRef = useRef(projectId);
  const ticketIdRef = useRef(ticketId);
  const iconRef = useRef(icon);
  const coverRef = useRef(cover);
  titleRef.current = title;
  bodyRef.current = body;
  folderRef.current = folder;
  templateRef.current = template;
  companyIdRef.current = companyId;
  projectIdRef.current = projectId;
  ticketIdRef.current = ticketId;
  iconRef.current = icon;
  coverRef.current = cover;

  const [saveStatus, setSaveStatus] = useState<SaveStatus>("idle");
  const saveStatusRef = useRef<SaveStatus>("idle");
  saveStatusRef.current = saveStatus;
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const inFlightCountRef = useRef(0);
  const [error, setError] = useState("");
  const [remoteChanged, setRemoteChanged] = useState(false);

  const queueRef = useRef<Promise<void>>(Promise.resolve());
  const queueEpochRef = useRef(0);
  const debounceTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );
  const pendingSaveRef = useRef<{ fingerprint: string; key: string } | null>(
    null,
  );
  const mountedRef = useRef(true);
  const titleInput = useRef<HTMLTextAreaElement>(null);
  const coverFileInputRef = useRef<HTMLInputElement>(null);

  const [history, setHistory] = useState<Omit<Revision, "body">[]>([]);
  const [preview, setPreview] = useState<Revision | null>(null);
  const [more, setMore] = useState(false);

  // Sync metadata if parent updated `doc` in-place (e.g. via sidebar move).
  useEffect(() => {
    if (
      doc.id === latestDocRef.current.id &&
      doc.version > latestDocRef.current.version
    ) {
      const merged: Doc = { ...latestDocRef.current, ...doc };
      latestDocRef.current = merged;
      setCommittedDoc(merged);
    }
  }, [doc]);

  useEffect(() => {
    if (canWrite && doc.title === "Untitled") {
      titleInput.current?.focus();
      titleInput.current?.select();
    }
  }, []);

  // The title grows with its text instead of truncating or scrolling.
  useLayoutEffect(() => {
    const field = titleInput.current;
    if (!field) return;
    const resize = () => {
      field.style.height = "auto";
      field.style.height = `${field.scrollHeight}px`;
    };
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [title, icon]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      clearTimeout(debounceTimerRef.current);
      queueEpochRef.current += 1;
    };
  }, []);

  const tooLong = body.length > DOCUMENT_BODY_MAX_LENGTH;
  const formDirty =
    title !== committedDoc.title ||
    body !== committedDoc.body ||
    folder !== committedDoc.folder ||
    template !== committedDoc.template ||
    companyId !== (committedDoc.companyId ?? "") ||
    projectId !== (committedDoc.projectId ?? "") ||
    ticketId !== (committedDoc.ticketId ?? "");
  const dirty = formDirty || saveStatus === "error";
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;

  useEffect(() => {
    onDirtyChange(dirty);
  }, [dirty, onDirtyChange]);

  const computeDirtyAgainst = useCallback((saved: Doc) => {
    return (
      titleRef.current !== saved.title ||
      bodyRef.current !== saved.body ||
      folderRef.current !== saved.folder ||
      templateRef.current !== saved.template ||
      companyIdRef.current !== (saved.companyId ?? "") ||
      projectIdRef.current !== (saved.projectId ?? "") ||
      ticketIdRef.current !== (saved.ticketId ?? "")
    );
  }, []);

  const loadComments = useCallback(async () => {
    try {
      const page = DocumentCommentPage.parse(
        await actions.execute("documents.comment.list", {
          documentId: doc.id,
          status: "all",
          limit: 50,
        }),
      );
      if (!mountedRef.current) return;
      setCommentThreads(page.threads);
      const openCount = page.threads.filter((t) => t.status === "open").length;
      setOpenThreads(
        openCount ? `${openCount}${page.nextCursor ? "+" : ""}` : "",
      );
    } catch {
      /* Comment list errors are surfaced inside CommentsPanel if open. */
    }
  }, [actions, doc.id]);

  useEffect(() => {
    void loadComments();
  }, [loadComments, commentRevision]);

  const loadHistory = useCallback(
    async (before?: number) => {
      const rows = z.array(DocumentRevision.omit({ body: true })).parse(
        await actions.execute("documents.revision.list", {
          id: doc.id,
          ...(before ? { before } : {}),
        }),
      );
      if (!mountedRef.current) return;
      setHistory((old) => (before ? [...old, ...rows] : rows));
      setMore(rows.length === 50);
    },
    [actions, doc.id],
  );

  useEffect(() => {
    void loadHistory().catch((e) => setError(String(e)));
  }, [loadHistory, committedDoc.version]);

  const enqueueSave = useCallback(
    async (options: {
      mode: "auto" | "checkpoint";
      patch?: { icon?: string | null; cover?: DocumentCover | null };
    }) => {
      clearTimeout(debounceTimerRef.current);
      if (!canWrite) return;

      const sentTitle = titleRef.current;
      const sentBody = bodyRef.current;
      const sentFolder = folderRef.current;
      const sentTemplate = templateRef.current;
      const sentCompanyId = companyIdRef.current || null;
      const sentProjectId = projectIdRef.current || null;
      const sentTicketId = ticketIdRef.current || null;
      const sentIcon =
        options.patch && "icon" in options.patch
          ? options.patch.icon
          : iconRef.current;
      const sentCover =
        options.patch && "cover" in options.patch
          ? options.patch.cover
          : coverRef.current;

      if (!sentTitle.trim()) {
        if (options.mode === "checkpoint") {
          setError("Document title is required.");
          setSaveStatus("error");
        }
        return;
      }
      if (
        latestDocRef.current.kind === "page" &&
        sentBody.length > DOCUMENT_BODY_MAX_LENGTH
      ) {
        if (options.mode === "checkpoint") {
          setError("Shorten this page to 500,000 characters before saving.");
          setSaveStatus("error");
        }
        return;
      }

      const epoch = queueEpochRef.current;
      inFlightCountRef.current += 1;
      savingRef.current = true;
      setSaving(true);
      setError("");
      setSaveStatus("saving");

      const runSave = queueRef.current
        .catch(() => undefined)
        .then(async () => {
          if (!mountedRef.current || queueEpochRef.current !== epoch) return;
          const base = latestDocRef.current;
          const input = {
            id: base.id,
            expectedVersion: base.version,
            title: sentTitle,
            folder: sentFolder,
            companyId: sentCompanyId,
            projectId: sentProjectId,
            ticketId: sentTicketId,
            icon: sentIcon ?? null,
            cover: sentCover ?? null,
            revisionMode: options.mode,
            ...(base.kind === "page"
              ? { body: sentBody, template: sentTemplate }
              : {}),
          };
          const fingerprint = JSON.stringify(input);
          if (pendingSaveRef.current?.fingerprint !== fingerprint) {
            pendingSaveRef.current = {
              fingerprint,
              key: createIdempotencyKey(),
            };
          }
          const savedRecord = DocumentRecord.parse(
            await actions.execute(
              "documents.document.update",
              input,
              pendingSaveRef.current.key,
            ),
          );
          if (!mountedRef.current || queueEpochRef.current !== epoch) return;
          pendingSaveRef.current = null;

          const savedDoc: Doc = {
            ...savedRecord,
            body: base.kind === "page" ? sentBody : base.body,
          };
          latestDocRef.current = savedDoc;
          setCommittedDoc(savedDoc);
          setRemoteChanged(false);
          setError("");

          if (titleRef.current === sentTitle) setTitle(savedDoc.title);
          if (bodyRef.current === sentBody) setBody(savedDoc.body);
          if (folderRef.current === sentFolder) setFolder(savedDoc.folder);
          if (templateRef.current === sentTemplate)
            setTemplate(savedDoc.template);
          if (companyIdRef.current === (sentCompanyId ?? ""))
            setCompanyId(savedDoc.companyId ?? "");
          if (projectIdRef.current === (sentProjectId ?? ""))
            setProjectId(savedDoc.projectId ?? "");
          if (ticketIdRef.current === (sentTicketId ?? ""))
            setTicketId(savedDoc.ticketId ?? "");
          setIcon(savedDoc.icon);
          setCover(savedDoc.cover);

          const stillDirty = computeDirtyAgainst(savedDoc);
          setSaveStatus(stillDirty ? "dirty" : "saved");
          onDocSynced?.(savedDoc);
        });

      queueRef.current = runSave.catch(() => undefined);
      try {
        await runSave;
      } catch (cause) {
        if (!mountedRef.current || queueEpochRef.current !== epoch) return;
        setError(errorText(cause));
        setSaveStatus("error");
      } finally {
        inFlightCountRef.current = Math.max(0, inFlightCountRef.current - 1);
        const stillSaving = inFlightCountRef.current > 0;
        savingRef.current = stillSaving;
        if (mountedRef.current) setSaving(stillSaving);
      }
    },
    [actions, canWrite, computeDirtyAgainst, onDocSynced],
  );

  const scheduleAutoSave = useCallback(() => {
    clearTimeout(debounceTimerRef.current);
    if (!canWrite) return;
    if (hasOpenDialog()) return;
    if (!titleRef.current.trim()) return;
    if (
      latestDocRef.current.kind === "page" &&
      bodyRef.current.length > DOCUMENT_BODY_MAX_LENGTH
    ) {
      return;
    }
    debounceTimerRef.current = setTimeout(() => {
      if (!mountedRef.current || hasOpenDialog()) return;
      void enqueueSave({ mode: "auto" });
    }, AUTO_SAVE_DEBOUNCE_MS);
  }, [canWrite, enqueueSave]);

  // Dialog-safe auto-save observer: pause while any <dialog open> is open,
  // and reschedule a full 2,500ms window when the last <dialog open> closes.
  useEffect(() => {
    if (typeof document === "undefined" || !canWrite) return;
    let wasDialogOpen = hasOpenDialog();
    const observer = new MutationObserver(() => {
      const nowOpen = hasOpenDialog();
      if (nowOpen) {
        clearTimeout(debounceTimerRef.current);
      } else if (wasDialogOpen && !nowOpen) {
        if (dirtyRef.current && saveStatusRef.current !== "error") {
          scheduleAutoSave();
        }
      }
      wasDialogOpen = nowOpen;
    });
    observer.observe(document.body, {
      attributes: true,
      attributeFilter: ["open"],
      childList: true,
      subtree: true,
    });
    return () => observer.disconnect();
  }, [canWrite, scheduleAutoSave]);

  // Live SSE invalidation listener (never import @owneverything/host).
  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (
        event as CustomEvent<{ module?: string; entity?: string; id?: string }>
      ).detail;
      if (detail?.module !== "documents") return;
      if (detail.entity === "comment" && detail.id === doc.id) {
        void loadComments();
        return;
      }
      if (detail.id && detail.id !== doc.id) return;
      void loadComments();
      if (inFlightCountRef.current > 0) return;
      void actions
        .execute("documents.document.get", { id: doc.id })
        .then((result) => {
          if (!mountedRef.current || inFlightCountRef.current > 0) return;
          const fetched = DocumentRecord.extend({ body: z.string() }).parse(
            result,
          );
          if (fetched.version <= latestDocRef.current.version) return;
          if (!dirtyRef.current && !savingRef.current) {
            latestDocRef.current = fetched;
            setCommittedDoc(fetched);
            setTitle(fetched.title);
            setBody(fetched.body);
            setFolder(fetched.folder);
            setTemplate(fetched.template);
            setCompanyId(fetched.companyId ?? "");
            setProjectId(fetched.projectId ?? "");
            setTicketId(fetched.ticketId ?? "");
            setIcon(fetched.icon);
            setCover(fetched.cover);
            setRemoteChanged(false);
            onDocSynced?.(fetched);
          } else if (dirtyRef.current) {
            setRemoteChanged(true);
            setError(
              "A newer revision was saved remotely while you were editing.",
            );
          }
        })
        .catch(() => undefined);
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () =>
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
  }, [actions, doc.id, loadComments, onDocSynced]);

  // Single-key shortcuts apply only outside text fields and the editor.
  // Capture phase runs before shell/command-palette bubble shortcuts (e.g. "c").
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (
        event.defaultPrevented ||
        event.metaKey ||
        event.ctrlKey ||
        event.altKey ||
        (target instanceof HTMLElement &&
          (target.isContentEditable ||
            ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName))) ||
        (target instanceof HTMLElement && target.closest("dialog"))
      )
        return;
      if (event.key === "c") {
        event.preventDefault();
        setCommentsOpen(true);
        setFocusRequest((n) => n + 1);
      } else if (event.key === "r" && commentsOpen) {
        event.preventDefault();
        setResolveRequest((n) => n + 1);
      } else if (event.key === "?") {
        event.preventDefault();
        setHelpOpen((open) => !open);
      } else if (event.key === "Escape" && helpOpen) setHelpOpen(false);
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [commentsOpen, helpOpen]);

  // Compute breadcrumb ancestry from loaded spaceTreeDocs.
  const breadcrumbs = useMemo(() => {
    const map = new Map(spaceTreeDocs.map((item) => [item.id, item]));
    const trail: DocumentTreeItem[] = [];
    const visited = new Set<string>([committedDoc.id]);
    let currentParent = committedDoc.parentId;
    while (currentParent && !visited.has(currentParent)) {
      visited.add(currentParent);
      const node = map.get(currentParent);
      if (!node) break;
      trail.unshift(node);
      currentParent = node.parentId;
    }
    return trail;
  }, [spaceTreeDocs, committedDoc.id, committedDoc.parentId]);

  const handleUploadFileForDoc = useCallback(
    async (file: File) => {
      const uploaded = DocumentRecord.parse(
        await actions.execute(
          "documents.file.create",
          {
            spaceId: committedDoc.spaceId,
            title: file.name,
            parentId: committedDoc.id,
            file: await fileContent(file),
          },
          createIdempotencyKey(),
        ),
      );
      onDocSynced?.(uploaded);
      return {
        src: `/api/document-files/${uploaded.id}`,
        alt: file.name.replace(/\.[^.]+$/, ""),
      };
    },
    [actions, committedDoc.spaceId, committedDoc.id, onDocSynced],
  );

  async function fileDownload(version: number) {
    const file = z.object({ fileName: z.string(), data: z.string() }).parse(
      await actions.execute("documents.file.download", {
        id: committedDoc.id,
        version,
      }),
    );
    download(
      file.fileName,
      new Blob([Uint8Array.from(atob(file.data), (c) => c.charCodeAt(0))], {
        type: "application/octet-stream",
      }),
    );
  }

  const commentAnchors = useMemo(
    () =>
      commentThreads.map((t) => ({
        id: t.id,
        status: t.status,
        anchorQuote: t.anchorQuote,
        anchorPrefix: t.anchorPrefix,
        anchorSuffix: t.anchorSuffix,
      })),
    [commentThreads],
  );

  const handleStartInlineComment = useCallback((anchor: SelectionAnchor) => {
    setPendingAnchor(anchor);
    setCommentsOpen(true);
    setFocusRequest((n) => n + 1);
  }, []);

  const handleSelectComment = useCallback((threadId: string) => {
    setActiveCommentId(threadId);
    setCommentsOpen(true);
  }, []);

  function markDraftEdited() {
    setSaveStatus("dirty");
    setError("");
    scheduleAutoSave();
  }

  const canCreateIssues =
    actions.permissions.includes("project:read") &&
    actions.permissions.includes("project:write");
  const canPromoteMemory = actions.permissions.includes("memory:write");

  const bubbleActions = useMemo<readonly EditorBubbleAction[]>(() => {
    const items: EditorBubbleAction[] = [];
    if (canCreateIssues) {
      items.push({
        id: "create-issues",
        label: "Create tasks",
        title: "Turn selected text into Projects tasks",
        onAction: ({ selectedMarkdown, selectedText }) => {
          const snippet = selectedMarkdown.trim() || selectedText.trim();
          if (!snippet) return;
          setIssuesDialogState({ open: true, initialMarkdown: snippet });
        },
      });
    }
    if (canPromoteMemory) {
      items.push({
        id: "promote-memory",
        label: "Promote to Memory",
        title: "Save selected text to Memory",
        onAction: ({ selectedMarkdown, selectedText }) => {
          const snippet = selectedMarkdown.trim() || selectedText.trim();
          if (!snippet) return;
          setMemoryDialogState({ open: true, initialMarkdown: snippet });
        },
      });
    }
    return items;
  }, [canCreateIssues, canPromoteMemory]);

  return (
    <article className="document-sheet">
      {/* An editor's title is a field, so the heading is spoken only; a reader's title is the heading. */}
      {canWrite && <h1 className="sr-only">{committedDoc.title}</h1>}
      <div className="document-pagebar">
        {(spaceName || breadcrumbs.length > 0) && (
          <nav className="document-breadcrumbs" aria-label="Page breadcrumbs">
            {spaceName &&
              (onOpenLibrary ? (
                <button
                  type="button"
                  className="document-breadcrumb-link document-breadcrumb-space"
                  title="Back to the space library"
                  onClick={() => void onOpenLibrary()}
                >
                  {spaceName}
                </button>
              ) : (
                <span className="document-breadcrumb-space">{spaceName}</span>
              ))}
            {breadcrumbs.map((crumb) => (
              <span key={crumb.id} className="document-breadcrumb-item">
                <span className="document-breadcrumb-sep" aria-hidden="true">
                  /
                </span>
                <button
                  type="button"
                  className="document-breadcrumb-link"
                  onClick={() => void onOpenDoc?.(crumb.id)}
                >
                  {crumb.icon ? `${crumb.icon} ` : ""}
                  {crumb.title}
                </button>
              </span>
            ))}
            <span className="document-breadcrumb-item">
              <span className="document-breadcrumb-sep" aria-hidden="true">
                /
              </span>
              <span aria-current="page" className="document-breadcrumb-current">
                {icon ? `${icon} ` : ""}
                {title || committedDoc.title}
              </span>
            </span>
          </nav>
        )}
        <div className="document-topbar">
          <span className="document-revision">
            Revision {committedDoc.version}
          </span>
          {canWrite ? (
            <AutosaveIndicator
              className="document-save-state"
              state={saving || busy ? "saving" : dirty ? "dirty" : "idle"}
            />
          ) : (
            <span className="document-save-state" role="status">
              Read only
            </span>
          )}
          <div className="document-topbar-actions">
            {canWrite && committedDoc.kind === "page" && (
              <button
                type="button"
                className="quiet"
                disabled={busy || saving || tooLong}
                onClick={() => void enqueueSave({ mode: "checkpoint" })}
              >
                Save checkpoint
              </button>
            )}
            {committedDoc.kind === "page" && canCreateIssues && (
              <button
                type="button"
                className="icon-button"
                aria-label="Turn into tasks"
                data-tooltip="Turn into tasks"
                disabled={busy}
                onClick={() => setIssuesDialogState({ open: true })}
              >
                <ListChecks size={16} aria-hidden="true" />
              </button>
            )}
            {committedDoc.kind === "page" && canPromoteMemory && (
              <button
                type="button"
                className="icon-button"
                aria-label="Promote to Memory"
                data-tooltip="Promote to Memory"
                disabled={busy}
                onClick={() => setMemoryDialogState({ open: true })}
              >
                <Brain size={16} aria-hidden="true" />
              </button>
            )}
            <button
              type="button"
              className="icon-button"
              aria-label={`Download ${committedDoc.kind === "page" ? "page" : "file"}`}
              data-tooltip={`Download ${committedDoc.kind === "page" ? "page" : "file"}`}
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (committedDoc.kind === "file")
                    await fileDownload(committedDoc.version);
                  else {
                    const latest = DocumentRecord.extend({
                      body: z.string(),
                    }).parse(
                      await actions.execute("documents.document.get", {
                        id: committedDoc.id,
                      }),
                    );
                    download(
                      `${latest.title.replace(/[^a-zA-Z0-9 _-]/g, "_")}.md`,
                      new Blob([latest.body], { type: "text/markdown" }),
                    );
                  }
                })
              }
            >
              <DownloadSimple size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="icon-button keys-hint"
              aria-label="Shortcuts"
              data-tooltip="Keyboard shortcuts (?)"
              aria-expanded={helpOpen}
              aria-controls={`document-shortcuts-${committedDoc.id}`}
              onClick={() => setHelpOpen((open) => !open)}
            >
              <Keyboard size={16} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="quiet document-comments-toggle"
              aria-expanded={commentsOpen}
              aria-controls={`document-comments-${committedDoc.id}`}
              title="Comments (C)"
              onClick={() => setCommentsOpen((open) => !open)}
            >
              <ChatCircle size={16} aria-hidden="true" />
              <span className="document-comments-label">Comments</span>
              {openThreads && (
                <span
                  className="document-count"
                  aria-label={`${openThreads} open`}
                >
                  {openThreads}
                </span>
              )}
            </button>
          </div>
        </div>
      </div>

      {helpOpen && (
        <section
          id={`document-shortcuts-${committedDoc.id}`}
          className="document-shortcuts"
          aria-label="Keyboard shortcuts"
        >
          <dl>
            {(
              [
                ["C", "Open comments and start a thread"],
                ["⌘/Ctrl + Shift + M", "Comment on selected text"],
                ["R", "Resolve or reopen the selected thread"],
                ["?", "Show or hide these shortcuts"],
                ["⌘/Ctrl + Enter", "Post a comment or reply"],
                ["⌘/Ctrl + S", "Save a checkpoint"],
                ["/", "Insert a block anywhere in a paragraph"],
              ] as const
            ).map(([keys, label]) => (
              <div key={keys}>
                <dt>
                  <kbd>{keys}</kbd>
                </dt>
                <dd>{label}</dd>
              </div>
            ))}
          </dl>
          <p className="record-caption">
            C, R and ? work while focus is outside the page text, the title
            and other text fields.
          </p>
        </section>
      )}

      {error && (
        <div role="alert" className="document-alert-bar">
          <span>{error}</span>
          {remoteChanged && (
            <button
              type="button"
              onClick={() => {
                void run(async () => {
                  if (
                    !dirty ||
                    (await confirm({
                      title: "Reload latest revision",
                      message:
                        "Discard your unsaved local edits and load the newer revision?",
                      confirmLabel: "Reload latest",
                      tone: "danger",
                      cancelLabel: "Keep editing",
                    }))
                  ) {
                    await refresh();
                  }
                });
              }}
            >
              Reload latest
            </button>
          )}
        </div>
      )}

      <div className={`document-body${commentsOpen ? " with-comments" : ""}`}>
        <div className="document-main">
          {cover && (
            <div
              className="document-cover"
              style={coverStyle(cover)}
              data-cover-type={cover.type}
            >
              {cover.type === "image" &&
                isAllowedInternalImageSrc(cover.value) && (
                  <img src={cover.value} alt="" />
                )}
            </div>
          )}
          <form
            className="document-canvas"
            onKeyDown={(e) => {
              if ((e.metaKey || e.ctrlKey) && e.key === "s") {
                e.preventDefault();
                if (canWrite && !busy && !saving && !tooLong && dirty) {
                  void enqueueSave({ mode: "checkpoint" });
                }
              }
            }}
            onSubmit={(e) => {
              e.preventDefault();
              if (!canWrite || busy || saving || tooLong || !dirty) return;
              void enqueueSave({ mode: "checkpoint" });
            }}
          >
            {canWrite && committedDoc.kind === "page" && (
              <div className="document-appearance-controls">
                <Popover
                  role="dialog"
                  ariaLabel="Choose page icon"
                  trigger={
                    <button type="button" className="quiet document-meta-btn">
                      {icon ? `Change icon (${icon})` : "Add icon"}
                    </button>
                  }
                >
                  {({ close }) => (
                    <div className="document-picker-panel">
                      <div className="document-icon-grid">
                        {ICON_PRESETS.map((glyph) => (
                          <button
                            key={glyph}
                            type="button"
                            className={`document-icon-option${icon === glyph ? " is-selected" : ""}`}
                            onClick={() => {
                              setIcon(glyph);
                              iconRef.current = glyph;
                              close();
                              void enqueueSave({
                                mode: "auto",
                                patch: { icon: glyph },
                              });
                            }}
                          >
                            {glyph}
                          </button>
                        ))}
                      </div>
                      {icon && (
                        <button
                          type="button"
                          className="quiet"
                          onClick={() => {
                            setIcon(null);
                            iconRef.current = null;
                            close();
                            void enqueueSave({
                              mode: "auto",
                              patch: { icon: null },
                            });
                          }}
                        >
                          Remove icon
                        </button>
                      )}
                    </div>
                  )}
                </Popover>

                <Popover
                  role="dialog"
                  ariaLabel="Choose page cover"
                  trigger={
                    <button type="button" className="quiet document-meta-btn">
                      {cover ? "Change cover" : "Add cover"}
                    </button>
                  }
                >
                  {({ close }) => (
                    <div className="document-picker-panel">
                      <div className="document-cover-group">
                        <span className="document-cover-label">Colors</span>
                        <div className="document-cover-swatches">
                          {COVER_COLOR_PRESETS.map((swatch) => (
                            <button
                              key={swatch.value}
                              type="button"
                              className="document-cover-swatch"
                              aria-label={`${swatch.label} cover`}
                              style={{ background: swatch.value }}
                              onClick={() => {
                                const nextCover: DocumentCover = {
                                  type: "color",
                                  value: swatch.value,
                                };
                                setCover(nextCover);
                                coverRef.current = nextCover;
                                close();
                                void enqueueSave({
                                  mode: "auto",
                                  patch: { cover: nextCover },
                                });
                              }}
                            />
                          ))}
                        </div>
                      </div>
                      <div className="document-cover-group">
                        <span className="document-cover-label">Gradients</span>
                        <div className="document-cover-swatches">
                          {COVER_GRADIENT_PRESETS.map((swatch) => (
                            <button
                              key={swatch.label}
                              type="button"
                              className="document-cover-swatch"
                              aria-label={`${swatch.label} cover`}
                              style={{ background: swatch.value }}
                              onClick={() => {
                                const nextCover: DocumentCover = {
                                  type: "gradient",
                                  value: swatch.value,
                                };
                                setCover(nextCover);
                                coverRef.current = nextCover;
                                close();
                                void enqueueSave({
                                  mode: "auto",
                                  patch: { cover: nextCover },
                                });
                              }}
                            />
                          ))}
                        </div>
                      </div>
                      <div className="document-cover-actions">
                        <input
                          ref={coverFileInputRef}
                          type="file"
                          accept="image/png,image/jpeg,image/gif,image/webp,image/avif"
                          className="oe-editor-hidden-file"
                          onChange={async (event) => {
                            const file = event.target.files?.[0];
                            event.target.value = "";
                            if (!file) return;
                            try {
                              const uploaded = await handleUploadFileForDoc(file);
                              const nextCover: DocumentCover = {
                                type: "image",
                                value: uploaded.src,
                              };
                              setCover(nextCover);
                              coverRef.current = nextCover;
                              close();
                              await enqueueSave({
                                mode: "auto",
                                patch: { cover: nextCover },
                              });
                            } catch (err) {
                              setError(errorText(err));
                            }
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => coverFileInputRef.current?.click()}
                        >
                          Upload cover image
                        </button>
                        {cover && (
                          <button
                            type="button"
                            className="quiet"
                            onClick={() => {
                              setCover(null);
                              coverRef.current = null;
                              close();
                              void enqueueSave({
                                mode: "auto",
                                patch: { cover: null },
                              });
                            }}
                          >
                            Remove cover
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                </Popover>
              </div>
            )}

            <fieldset disabled={busy || !canWrite}>
              <div className="document-title-row">
                {icon && (
                  <span className="document-title-icon" aria-hidden="true">
                    {icon}
                  </span>
                )}
                {canWrite ? (
                  <textarea
                    ref={titleInput}
                    className="document-title"
                    aria-label="Document title"
                    name="title"
                    required
                    rows={1}
                    value={title}
                    maxLength={200}
                    placeholder="Untitled"
                    onKeyDown={(e) => {
                      // A title is one line: Enter saves like any other field.
                      if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                        e.preventDefault();
                        e.currentTarget.form?.requestSubmit();
                      }
                    }}
                    onChange={(e) => {
                      const next = e.target.value.replace(/[\r\n]+/g, " ");
                      setTitle(next);
                      titleRef.current = next;
                      markDraftEdited();
                    }}
                  />
                ) : (
                  <h1 className="document-title">{title}</h1>
                )}
              </div>
              <details className="document-properties">
                <summary>Page properties</summary>
                <label>
                  Document folder
                  <input
                    name="folder"
                    value={folder}
                    maxLength={200}
                    placeholder="No folder"
                    onChange={(e) => {
                      const next = e.target.value;
                      setFolder(next);
                      folderRef.current = next;
                      markDraftEdited();
                    }}
                  />
                </label>
                {canWrite && committedDoc.kind === "page" && (
                  <label className="document-template-flag">
                    <input
                      type="checkbox"
                      name="template"
                      checked={template}
                      onChange={(e) => {
                        const next = e.target.checked;
                        setTemplate(next);
                        templateRef.current = next;
                        markDraftEdited();
                      }}
                    />
                    Offer this page under New from template in this space
                  </label>
                )}
                <div
                  onChange={(e) => {
                    const target = e.target;
                    if (!(target instanceof HTMLSelectElement)) return;
                    if (target.name === "companyId") {
                      setCompanyId(target.value);
                      companyIdRef.current = target.value;
                      markDraftEdited();
                    } else if (target.name === "projectId") {
                      setProjectId(target.value);
                      projectIdRef.current = target.value;
                      markDraftEdited();
                    } else if (target.name === "ticketId") {
                      setTicketId(target.value);
                      ticketIdRef.current = target.value;
                      markDraftEdited();
                    }
                  }}
                >
                  <Links
                    key={`${committedDoc.id}:${committedDoc.companyId ?? ""}:${committedDoc.projectId ?? ""}:${committedDoc.ticketId ?? ""}`}
                    doc={committedDoc}
                    actions={actions}
                  />
                </div>
              </details>
            </fieldset>
            {/* Outside the fieldset: a reader can still follow links and mentions in the page. */}
            {committedDoc.kind === "page" && (
              <PageEditor
                value={body}
                editable={canWrite && !busy}
                onUploadImage={handleUploadFileForDoc}
                commentThreads={commentAnchors}
                activeCommentId={activeCommentId}
                onStartInlineComment={handleStartInlineComment}
                onSelectComment={handleSelectComment}
                onOrphanedAnchorsChange={setOrphanedThreadIds}
                embedRenderer={embedRenderer}
                recordMentions={recordMentions}
                bubbleActions={bubbleActions}
                onChange={(value) => {
                  setBody(value);
                  bodyRef.current = value;
                  markDraftEdited();
                }}
              />
            )}
            <fieldset disabled={busy || !canWrite}>
              <div className="document-editor-footer">
                {committedDoc.kind === "page" && (
                  <span {...(tooLong ? { role: "alert" } : {})}>
                    {body.length.toLocaleString("en-US")} / 500,000 characters
                    {tooLong ? " · Shorten this page before saving." : ""}
                  </span>
                )}
                {canWrite && (
                  <button
                    disabled={!dirty || tooLong || saving || busy}
                    title="Save changes (⌘/Ctrl+S)"
                  >
                    Save changes
                  </button>
                )}
              </div>
            </fieldset>
          </form>

          {committedDoc.kind === "file" && (
            <>
              {canWrite && (
                <form
                  className="document-file-replace"
                  onSubmit={async (e) => {
                    e.preventDefault();
                    const file = new FormData(e.currentTarget).get(
                      "replacement",
                    ) as File;
                    if (
                      dirty &&
                      !(await confirm({
                        title: "Replace file",
                        message:
                          "Discard unsaved properties and replace the file?",
                        confirmLabel: "Replace file",
                        cancelLabel: "Keep editing",
                      }))
                    )
                      return;
                    void run(async () => {
                      await actions.execute(
                        "documents.file.update",
                        {
                          id: committedDoc.id,
                          expectedVersion: latestDocRef.current.version,
                          file: await fileContent(file),
                        },
                        crypto.randomUUID(),
                      );
                      await refresh();
                    });
                  }}
                >
                  <label>
                    Replace file · up to 5 MiB
                    <input name="replacement" type="file" required />
                  </label>
                  <button disabled={busy}>Save file revision</button>
                </form>
              )}
              <p className="record-caption">
                Folder: {committedDoc.folder || "No folder"}
              </p>
            </>
          )}

          <section
            className="document-linked-from"
            aria-labelledby={`linked-from-${committedDoc.id}`}
          >
            <h2 id={`linked-from-${committedDoc.id}`}>Linked from</h2>
            <BacklinkList
              target={{
                module: "documents",
                type: "document",
                ids: [committedDoc.id],
              }}
              actions={actions}
              records={records}
              refresh={committedDoc.version}
              empty="No pages you can open link here yet."
            />
          </section>

          <details className="document-history">
            <summary>Revision history</summary>
            {history.map((r) => (
              <div className="document-revision-row" key={r.version}>
                <span className="document-revision-label">
                  <span>
                    Revision {r.version} ·{" "}
                    <time dateTime={r.updatedAt ?? r.createdAt}>
                      {formatDateTime(r.updatedAt ?? r.createdAt)}
                    </time>
                  </span>
                  <span
                    className={`badge document-revision-badge is-${r.revisionMode}${r.revisionMode === "auto" ? "" : " accent"}`}
                  >
                    {r.revisionMode === "auto" ? "Auto-save" : "Checkpoint"}
                  </span>
                </span>
                {canWrite && r.version !== committedDoc.version && (
                  <button
                    className="quiet"
                    aria-label={`Restore revision ${r.version}`}
                    disabled={busy}
                    onClick={() =>
                      void run(async () => {
                        if (
                          dirty &&
                          !(await confirm({
                            title: "Restore document revision",
                            message:
                              "Discard unsaved changes and restore this revision?",
                            confirmLabel: "Restore revision",
                            cancelLabel: "Keep editing",
                          }))
                        )
                          return;
                        await actions.execute(
                          "documents.revision.restore",
                          {
                            id: committedDoc.id,
                            version: r.version,
                            expectedVersion: latestDocRef.current.version,
                          },
                          crypto.randomUUID(),
                        );
                        await refresh();
                      })
                    }
                  >
                    Restore
                  </button>
                )}
                <button
                  className="quiet"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      if (committedDoc.kind === "file")
                        await fileDownload(r.version);
                      else
                        setPreview(
                          DocumentRevision.parse(
                            await actions.execute("documents.revision.get", {
                              id: committedDoc.id,
                              version: r.version,
                            }),
                          ),
                        );
                    })
                  }
                >
                  {committedDoc.kind === "file" ? "Download" : "View"}
                </button>
              </div>
            ))}
            {more && (
              <button
                className="quiet"
                disabled={busy}
                onClick={() =>
                  void run(() => loadHistory(history.at(-1)!.version))
                }
              >
                Load older revisions
              </button>
            )}
            {preview && (
              <div className="revision-preview">
                <h3>
                  {preview.title} · revision {preview.version}
                </h3>
                <PageEditor
                  key={preview.version}
                  value={preview.body}
                  editable={false}
                  label="Revision content"
                  embedRenderer={embedRenderer}
                  recordMentions={recordMentions}
                />
              </div>
            )}
          </details>
        </div>

        {commentsOpen && (
          <div
            id={`document-comments-${committedDoc.id}`}
            className="document-comments-column"
          >
            <CommentsPanel
              documentId={committedDoc.id}
              actions={actions}
              canWrite={canWrite}
              confirm={confirm}
              focusRequest={focusRequest}
              resolveRequest={resolveRequest}
              pendingAnchor={pendingAnchor}
              onClearPendingAnchor={() => setPendingAnchor(null)}
              activeThreadId={activeCommentId}
              onSelectThread={setActiveCommentId}
              orphanedThreadIds={orphanedThreadIds}
              onChanged={() => setCommentRevision((n) => n + 1)}
              onClose={() => setCommentsOpen(false)}
            />
          </div>
        )}
      </div>

      {committedDoc.kind === "page" && canCreateIssues && (
        <DocToIssuesDialog
          open={issuesDialogState.open}
          onClose={() => setIssuesDialogState({ open: false })}
          actions={actions}
          doc={{
            id: committedDoc.id,
            title: title || committedDoc.title,
            body,
            projectId: projectId || committedDoc.projectId,
          }}
          initialMarkdown={issuesDialogState.initialMarkdown}
          canWrite={canWrite}
          records={records}
          Dialog={Dialog}
          onLinkBackTasks={(tasks) => {
            if (!canWrite || tasks.length === 0) return { linked: false };
            const linksBlock = tasks
              .map(
                (t) =>
                  `- [${t.identifier}: ${t.title.replace(/([\\[\]])/g, "\\$1")}](/projects?recordModule=projects&recordType=task&recordId=${encodeURIComponent(t.id)})`,
              )
              .join("\n");
            const currentBody = bodyRef.current;
            const separator =
              currentBody.trim().length > 0
                ? "\n\n### Linked tasks\n"
                : "### Linked tasks\n";
            const nextBody = `${currentBody.replace(/\s+$/, "")}${separator}${linksBlock}`;
            if (nextBody.length > DOCUMENT_BODY_MAX_LENGTH) {
              return {
                linked: false,
                warning:
                  "Tasks were created, but linking them back would exceed the 500,000 character document limit.",
              };
            }
            bodyRef.current = nextBody;
            setBody(nextBody);
            setSaveStatus("dirty");
            void enqueueSave({ mode: "auto" });
            return { linked: true };
          }}
        />
      )}

      {committedDoc.kind === "page" && canPromoteMemory && (
        <PromoteToMemoryDialog
          open={memoryDialogState.open}
          onClose={() => setMemoryDialogState({ open: false })}
          actions={actions}
          doc={{
            id: committedDoc.id,
            title: title || committedDoc.title,
            body,
            companyId: companyId || committedDoc.companyId,
            projectId: projectId || committedDoc.projectId,
          }}
          initialMarkdown={memoryDialogState.initialMarkdown}
          records={records}
          Dialog={Dialog}
        />
      )}
    </article>
  );
}
