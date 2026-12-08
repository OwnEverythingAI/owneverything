import { File } from "@phosphor-icons/react/File";
import { FileText } from "@phosphor-icons/react/FileText";
import { Folder } from "@phosphor-icons/react/Folder";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Plus } from "@phosphor-icons/react/Plus";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useBlocker } from "@tanstack/react-router";
import { z } from "zod";
import { DocumentRecord, DocumentSpace } from "@owneverything/contracts";
import {
  formatDay,
  type ActionClient,
  type ConfirmAction,
  type ModulePageProps,
} from "@owneverything/core/web";
import { CreateEntry } from "./create-entry.tsx";
import { CreateSpace } from "./create-space.tsx";
import { DocumentEditor } from "./document-editor.tsx";
import { Sharing } from "./sharing.tsx";
import {
  SpaceNavigation,
  type DocumentTreeItem,
  type MoveDocumentIntent,
} from "./space-navigation.tsx";
import { type Doc, type Space } from "./web-shared.ts";
import "./page-editor.css";

const LIVE_INVALIDATION_EVENT = "owneverything:invalidation";
const MAX_TREE_DOCS = 500;

export default function Library({
  actions,
  confirm,
  navigation,
  records,
  embedRenderer,
  recordMentions,
  Dialog = "dialog",
}: ModulePageProps & {
  actions: ActionClient;
  confirm: ConfirmAction;
}) {
  const [spaces, setSpaces] = useState<Space[]>([]),
    [spaceId, setSpaceId] = useState(""),
    [rows, setRows] = useState<DocumentTreeItem[]>([]),
    [spaceTreeDocs, setSpaceTreeDocs] = useState<DocumentTreeItem[]>([]),
    [query, setQuery] = useState(""),
    [folder, setFolder] = useState(""),
    [appliedFilter, setAppliedFilter] = useState({ query: "", folder: "" }),
    [selected, setSelected] = useState<Doc | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [more, setMore] = useState(false),
    [access, setAccess] = useState({ write: false, manage: false });
  const [dirty, setDirty] = useState(false);
  const [templates, setTemplates] = useState<DocumentTreeItem[]>([]);
  const [startFromTemplate, setStartFromTemplate] = useState(false);
  const [panel, setPanel] = useState<"space" | "entry" | "sharing" | null>(
    null,
  );
  const panelOpenRef = useRef(panel);
  panelOpenRef.current = panel;
  const panelRef = useRef<HTMLDialogElement>(null);
  function showPanel(value: NonNullable<typeof panel>) {
    setError("");
    setPanel(value);
    panelRef.current?.showModal();
  }
  const linkedDocument = useRef<string | null>(null);
  const [selectionVersion, setSelectionVersion] = useState(0);
  const newPageAttempt = useRef<{ spaceId: string; key: string } | null>(null);
  const spaceIdRef = useRef(spaceId);
  spaceIdRef.current = spaceId;

  async function canLeave() {
    return (
      !dirty ||
      (await confirm({
        title: "Unsaved document changes",
        message: "Discard your unsaved document changes before continuing?",
        confirmLabel: "Discard changes",
        tone: "danger",
        cancelLabel: "Keep editing",
      }))
    );
  }
  useBlocker({
    shouldBlockFn: async ({ current, next }) =>
      dirty && current.pathname !== next.pathname && !(await canLeave()),
    enableBeforeUnload: dirty,
    disabled: !dirty,
  });

  const current = spaces.find((s) => s.id === spaceId);

  const loadSpaces = useCallback(async () => {
    const all: Space[] = [];
    let after: string | undefined;
    for (;;) {
      const batch = z.array(DocumentSpace).parse(
        await actions.execute("documents.space.list", {
          limit: 100,
          ...(after ? { after } : {}),
        }),
      );
      all.push(...batch);
      if (batch.length < 100) break;
      after = batch.at(-1)!.id;
    }
    setSpaces(all);
    return all;
  }, [actions]);

  const loadSpaceTree = useCallback(
    async (id = spaceIdRef.current) => {
      if (!id) {
        setSpaceTreeDocs([]);
        return [];
      }
      const all: DocumentTreeItem[] = [];
      let after: string | undefined;
      while (all.length < MAX_TREE_DOCS) {
        const batch = z.array(DocumentRecord).parse(
          await actions.execute("documents.document.list", {
            spaceId: id,
            query: "",
            limit: 100,
            ...(after ? { after } : {}),
          }),
        );
        all.push(...batch);
        if (batch.length < 100) break;
        after = batch.at(-1)!.id;
      }
      const sliced = all.slice(0, MAX_TREE_DOCS);
      if (spaceIdRef.current === id) {
        setSpaceTreeDocs(sliced);
      }
      return sliced;
    },
    [actions],
  );

  async function list(id = spaceId, after?: string) {
    const batch = z.array(DocumentRecord).parse(
      await actions.execute("documents.document.list", {
        spaceId: id,
        query,
        ...(folder ? { folder } : {}),
        ...(after ? { after } : {}),
        limit: 50,
      }),
    );
    setRows((old) => (after ? [...old, ...batch] : batch));
    setMore(batch.length === 50);
    if (!after) {
      setAppliedFilter({ query, folder });
      const [, tmpl] = await Promise.all([
        loadSpaceTree(id),
        actions.execute("documents.template.list", {
          spaceId: id,
          limit: 100,
        }),
      ]);
      setTemplates(z.array(DocumentRecord).parse(tmpl));
    }
  }

  async function open(id: string) {
    const d = DocumentRecord.extend({ body: z.string() }).parse(
      await actions.execute("documents.document.get", { id }),
    );
    setDirty(false);
    setSelected(d);
    setSelectionVersion((version) => version + 1);
  }

  const handleDocSynced = useCallback(
    (updated: DocumentTreeItem & { body?: string }) => {
      const { body: maybeBody, ...meta } = updated;
      setSelected((prev) =>
        prev && prev.id === updated.id
          ? {
              ...prev,
              ...meta,
              body: maybeBody !== undefined ? maybeBody : prev.body,
            }
          : prev,
      );
      setRows((prev) =>
        prev.map((row) => (row.id === updated.id ? { ...row, ...meta } : row)),
      );
      setSpaceTreeDocs((prev) => {
        const exists = prev.some((item) => item.id === updated.id);
        return exists
          ? prev.map((item) =>
              item.id === updated.id ? { ...item, ...meta } : item,
            )
          : [...prev, meta];
      });
    },
    [],
  );

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Unable to complete action");
    } finally {
      setBusy(false);
    }
  }

  useEffect(() => {
    void run(async () => {
      const all = await loadSpaces();
      const id = new URLSearchParams(window.location.search).get("documentId");
      if (id) {
        const doc = DocumentRecord.parse(
          await actions.execute("documents.document.get", { id }),
        );
        if (!all.some((space) => space.id === doc.spaceId))
          throw new Error(
            "The linked document is unavailable or you no longer have access.",
          );
        linkedDocument.current = id;
        setSpaceId(doc.spaceId);
      } else if (all[0]) setSpaceId(all[0].id);
    });
  }, [actions, loadSpaces]);

  useEffect(() => {
    setSelected(null);
    setRows([]);
    setSpaceTreeDocs([]);
    setTemplates([]);
    setAppliedFilter({ query: "", folder: "" });
    setAccess({ write: false, manage: false });
    if (!spaceId) return;
    void run(async () => {
      const a = z
        .object({ write: z.boolean(), manage: z.boolean() })
        .parse(
          await actions.execute("documents.space.access", { id: spaceId }),
        );
      setAccess(a);
      await list();
      const id = linkedDocument.current;
      if (id) {
        linkedDocument.current = null;
        await open(id);
      }
    });
  }, [spaceId, actions]);

  // Listen to live invalidation events for space/tree updates.
  useEffect(() => {
    const onInvalidation = (event: Event) => {
      const detail = (
        event as CustomEvent<{ module?: string; entity?: string; id?: string }>
      ).detail;
      if (detail?.module !== "documents") return;
      if (detail.entity === "space" && panelOpenRef.current !== "sharing") {
        void loadSpaces().catch(() => undefined);
      }
      if (spaceIdRef.current) {
        void loadSpaceTree(spaceIdRef.current).catch(() => undefined);
      }
    };
    window.addEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
    return () =>
      window.removeEventListener(LIVE_INVALIDATION_EVENT, onInvalidation);
  }, [loadSpaces, loadSpaceTree]);

  const visiblePageIds = useMemo(() => {
    const isFiltered = Boolean(
      appliedFilter.query.trim() || appliedFilter.folder.trim(),
    );
    return isFiltered ? new Set(rows.map((r) => r.id)) : null;
  }, [appliedFilter, rows]);

  const sidebarPages = useMemo(() => {
    const map = new Map<string, DocumentTreeItem>();
    for (const item of spaceTreeDocs) map.set(item.id, item);
    for (const row of rows) {
      if (!map.has(row.id)) map.set(row.id, row);
    }
    return [...map.values()];
  }, [spaceTreeDocs, rows]);

  async function handleSelectDocument(id: string) {
    if (selected?.id === id) {
      navigation?.close();
      return;
    }
    if (await canLeave()) {
      await run(() => open(id));
      navigation?.close();
    }
  }

  async function handleCreateSubPage(parentId: string) {
    if (!(await canLeave())) return;
    await run(async () => {
      const page = DocumentRecord.parse(
        await actions.execute(
          "documents.document.create",
          { spaceId, parentId, title: "Untitled", body: "" },
          crypto.randomUUID(),
        ),
      );
      await list();
      await open(page.id);
      navigation?.close();
    });
  }

  async function handleMoveDocument(intent: MoveDocumentIntent) {
    await run(async () => {
      try {
        const moved = DocumentRecord.parse(
          await actions.execute(
            "documents.document.move",
            intent,
            crypto.randomUUID(),
          ),
        );
        handleDocSynced(moved);
        await loadSpaceTree(spaceId);
      } catch (cause) {
        await loadSpaceTree(spaceId);
        throw cause;
      }
    });
  }

  const spaceNavigation = (
    <SpaceNavigation
      spaces={spaces}
      selected={spaceId}
      busy={busy}
      canCreate={actions.permissions.includes("documents:write")}
      canWrite={access.write}
      pages={sidebarPages}
      visiblePageIds={visiblePageIds}
      selectedDocumentId={selected?.id ?? null}
      create={() => showPanel("space")}
      select={async (id) => {
        if (id !== spaceId) {
          if (!(await canLeave())) return;
          setDirty(false);
          setQuery("");
          setFolder("");
          setSpaceId(id);
        } else if (selected) {
          await closeDocument();
        }
        navigation?.close();
      }}
      onSelectDocument={handleSelectDocument}
      onCreateSubPage={handleCreateSubPage}
      onMoveDocument={handleMoveDocument}
    />
  );

  async function closeDocument() {
    if (!selected || !(await canLeave())) return;
    setDirty(false);
    setSelected(null);
  }

  async function createBlankPage() {
    if (!(await canLeave())) return;
    void run(async () => {
      if (newPageAttempt.current?.spaceId !== spaceId)
        newPageAttempt.current = { spaceId, key: crypto.randomUUID() };
      const page = DocumentRecord.parse(
        await actions.execute(
          "documents.document.create",
          { spaceId, title: "Untitled", body: "" },
          newPageAttempt.current.key,
        ),
      );
      await list();
      await open(page.id);
      newPageAttempt.current = null;
    });
  }

  return (
    <section
      className={`document-workspace document-library-workspace${navigation ? " with-space-navigation" : ""}${selected ? " has-document" : ""}`}
    >
      {navigation ? (
        navigation.render(spaceNavigation)
      ) : (
        <aside className="document-inline-navigation">{spaceNavigation}</aside>
      )}
      {current ? (
        <>
          <header className="view-header document-space-header">
            <div className="view-header-title">
              <h2>{current.name}</h2>
              <span className="view-header-meta">
                {current.visibility === "private"
                  ? "Private space · invited members only"
                  : "Workspace space · shared with all members"}
              </span>
            </div>
            <div className="toolbar-actions document-library-actions">
              {access.manage && current.visibility === "private" && (
                <button
                  className="quiet"
                  disabled={busy}
                  onClick={() => showPanel("sharing")}
                >
                  Manage access
                </button>
              )}
              {access.write && (
                <>
                  {templates.length > 0 && (
                    <button
                      className="quiet"
                      disabled={busy}
                      onClick={() => {
                        setStartFromTemplate(true);
                        showPanel("entry");
                      }}
                    >
                      New from template
                    </button>
                  )}
                  <button
                    className="quiet"
                    disabled={busy}
                    onClick={() => {
                      setStartFromTemplate(false);
                      showPanel("entry");
                    }}
                  >
                    Create a page or upload a file
                  </button>
                  <button
                    className="primary"
                    disabled={busy}
                    onClick={() => void createBlankPage()}
                  >
                    <Plus size={14} weight="bold" aria-hidden="true" />
                    New page
                  </button>
                </>
              )}
            </div>
          </header>
          {error && !panel && (
            <p role="alert" className="form-error document-error">
              {error}
            </p>
          )}
          {selected ? (
            <DocumentEditor
              key={`${selected.id}:${selectionVersion}`}
              doc={selected}
              spaceName={current.name}
              spaceTreeDocs={sidebarPages}
              records={records}
              embedRenderer={embedRenderer}
              recordMentions={recordMentions}
              confirm={confirm}
              onDirtyChange={setDirty}
              onDocSynced={handleDocSynced}
              onOpenDoc={handleSelectDocument}
              onOpenLibrary={closeDocument}
              actions={actions}
              canWrite={access.write}
              busy={busy}
              run={run}
              refresh={async () => {
                await open(selected.id);
                await list();
              }}
            />
          ) : (
            <>
              <form
                className="view-toolbar document-library-toolbar"
                role="search"
                onSubmit={(event) => {
                  event.preventDefault();
                  void run(() => list());
                }}
              >
                <div className="view-toolbar-group">
                  <label className="search document-library-search">
                    <MagnifyingGlass size={14} aria-hidden="true" />
                    <input
                      aria-label="Search documents"
                      placeholder="Search this space…"
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      maxLength={200}
                    />
                  </label>
                  <label className="search document-folder-filter">
                    <Folder size={14} aria-hidden="true" />
                    <input
                      aria-label="Folder filter"
                      value={folder}
                      onChange={(event) => setFolder(event.target.value)}
                      maxLength={200}
                      placeholder="All folders"
                    />
                  </label>
                  <button className="quiet" disabled={busy}>
                    Search
                  </button>
                </div>
                <span className="document-library-count" role="status">
                  Library · {rows.length}
                  {more ? "+" : ""} documents
                </span>
              </form>
              <div className="view-body document-library">
                {!rows.length &&
                  (busy ? (
                    <p className="module-status document-library-status">
                      Loading…
                    </p>
                  ) : (
                    <div className="empty-state">
                      <FileText size={20} aria-hidden="true" />
                      <h3>
                        {appliedFilter.query.trim() ||
                        appliedFilter.folder.trim()
                          ? "No matching documents"
                          : "No documents yet"}
                      </h3>
                      <p>
                        No matching documents. Create a page or change your
                        filters.
                      </p>
                    </div>
                  ))}
                {rows.map((doc) => (
                  <button
                    className="document-row"
                    key={doc.id}
                    disabled={busy}
                    onClick={async () => {
                      if (await canLeave()) void run(() => open(doc.id));
                    }}
                  >
                    <span className="document-row-icon" aria-hidden="true">
                      {doc.icon ? (
                        doc.icon
                      ) : doc.kind === "file" ? (
                        <File size={16} />
                      ) : (
                        <FileText size={16} />
                      )}
                    </span>
                    <strong>{doc.title}</strong>
                    <span className="document-row-meta">
                      {doc.template && (
                        <span className="document-row-tag">Template</span>
                      )}
                      {doc.folder && (
                        <span className="document-row-tag">{doc.folder}</span>
                      )}
                      <span>
                        {doc.kind} · revision {doc.version}
                      </span>
                      <time dateTime={doc.updatedAt}>
                        {formatDay(doc.updatedAt)}
                      </time>
                    </span>
                  </button>
                ))}
                {more && (
                  <div className="document-library-more">
                    <button
                      className="quiet"
                      disabled={busy}
                      onClick={() =>
                        void run(() => list(spaceId, rows.at(-1)!.id))
                      }
                    >
                      Load more documents
                    </button>
                  </div>
                )}
              </div>
            </>
          )}
        </>
      ) : (
        <>
          {error && !panel && (
            <p role="alert" className="form-error document-error">
              {error}
            </p>
          )}
          <div className="document-library-empty">
            <FileText size={20} aria-hidden />
            <h2>
              {busy
                ? "Loading document spaces…"
                : "A home for your team's knowledge"}
            </h2>
            <p>
              Create a workspace space for shared processes, or a private space
              for a smaller group.
            </p>
            {actions.permissions.includes("documents:write") && (
              <button
                className="primary"
                disabled={busy}
                onClick={() => showPanel("space")}
              >
                Create your first space
              </button>
            )}
          </div>
        </>
      )}
      <Dialog
        ref={panelRef}
        className="record-dialog document-action-panel"
        aria-label={
          panel === "space"
            ? "Create space"
            : panel === "sharing"
              ? "Manage space access"
              : "Create a page or upload a file"
        }
        aria-busy={busy}
        onCancel={(event) => {
          if (busy) event.preventDefault();
        }}
        onClose={() => {
          const closedPanel = panelOpenRef.current;
          setPanel(null);
          if (closedPanel === "sharing") {
            void loadSpaces().catch(() => undefined);
          }
        }}
      >
        {panel && (
          <h2>
            {panel === "space"
              ? "Create space"
              : panel === "sharing"
                ? "Manage space access"
                : "Create a page or upload a file"}
          </h2>
        )}
        {panel && error && (
          <p role="alert" className="form-error">
            {error}
          </p>
        )}
        {panel === "space" && (
          <CreateSpace
            actions={actions}
            busy={busy}
            run={async (work) => {
              if (await canLeave()) await run(work);
            }}
            created={async (space) => {
              await loadSpaces();
              setDirty(false);
              setSpaceId(space.id);
              panelRef.current?.close();
              navigation?.close();
            }}
          />
        )}
        {panel === "entry" && current && access.write && (
          <CreateEntry
            key={`${spaceId}:${startFromTemplate}`}
            actions={actions}
            templates={templates}
            startFromTemplate={startFromTemplate}
            spaceId={spaceId}
            busy={busy}
            run={async (work) => {
              if (await canLeave()) await run(work);
            }}
            created={async (id) => {
              await list();
              await open(id);
              panelRef.current?.close();
            }}
          />
        )}
        {panel === "sharing" &&
          current &&
          access.manage &&
          current.visibility === "private" && (
            <Sharing
              key={current.id}
              space={current}
              actions={actions}
              busy={busy}
              run={run}
              changed={loadSpaces}
            />
          )}
      </Dialog>
    </section>
  );
}
