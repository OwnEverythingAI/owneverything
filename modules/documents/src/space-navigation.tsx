import {
  DndContext,
  PointerSensor,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type DragMoveEvent,
} from "@dnd-kit/core";
import { CaretDown } from "@phosphor-icons/react/CaretDown";
import { CaretRight } from "@phosphor-icons/react/CaretRight";
import { DotsThree } from "@phosphor-icons/react/DotsThree";
import { Books } from "@phosphor-icons/react/Books";
import { File } from "@phosphor-icons/react/File";
import { FileText } from "@phosphor-icons/react/FileText";
import { LockSimple } from "@phosphor-icons/react/LockSimple";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Plus } from "@phosphor-icons/react/Plus";
import { PushPin } from "@phosphor-icons/react/PushPin";
import { Popover } from "@owneverything/ui";
import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { z } from "zod";
import type { DocumentRecord } from "@owneverything/contracts";
import type { Space } from "./web-shared.ts";

export type DocumentTreeItem = z.infer<typeof DocumentRecord>;

export interface MoveDocumentIntent {
  id: string;
  expectedVersion: number;
  parentId: string | null;
  beforeId?: string;
  afterId?: string;
}

const PINNED_STORAGE_KEY = "owneverything.documents.pinned";

function readPinnedIds(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(PINNED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function writePinnedIds(ids: string[]) {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(PINNED_STORAGE_KEY, JSON.stringify(ids));
  } catch {
    /* Ignore storage quota or private mode failures. */
  }
}

export function sortTreeSiblings(
  items: readonly DocumentTreeItem[],
): DocumentTreeItem[] {
  return [...items].sort((a, b) => {
    if (a.position < b.position) return -1;
    if (a.position > b.position) return 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

function isDescendant(
  candidateId: string,
  ancestorId: string,
  byId: ReadonlyMap<string, DocumentTreeItem>,
): boolean {
  let current: string | null = candidateId;
  const visited = new Set<string>();
  while (current) {
    if (current === ancestorId) return true;
    if (visited.has(current)) return false;
    visited.add(current);
    current = byId.get(current)?.parentId ?? null;
  }
  return false;
}

type DropZoneMode = "before" | "inside" | "after";

function TreePageRow({
  item,
  depth,
  hasChildren,
  isExpanded,
  isSelected,
  isPinned,
  canWrite,
  busy,
  siblings,
  moveTargets,
  dropMode,
  onToggleExpand,
  onSelect,
  onTogglePin,
  onCreateSubPage,
  onMove,
}: {
  item: DocumentTreeItem;
  depth: number;
  hasChildren: boolean;
  isExpanded: boolean;
  isSelected: boolean;
  isPinned: boolean;
  canWrite: boolean;
  busy: boolean;
  siblings: readonly DocumentTreeItem[];
  moveTargets: readonly DocumentTreeItem[];
  dropMode: DropZoneMode | null;
  onToggleExpand: () => void;
  onSelect: () => void;
  onTogglePin: () => void;
  onCreateSubPage: () => void;
  onMove: (intent: MoveDocumentIntent) => Promise<void>;
}) {
  const {
    attributes,
    listeners,
    setNodeRef: setDragRef,
    isDragging,
  } = useDraggable({
    id: item.id,
    disabled: !canWrite || busy,
  });
  const { setNodeRef: setDropRef } = useDroppable({
    id: item.id,
    disabled: !canWrite || busy,
  });

  const siblingIndex = siblings.findIndex((s) => s.id === item.id);
  const prevSibling = siblingIndex > 0 ? siblings[siblingIndex - 1] : undefined;
  const nextSibling =
    siblingIndex >= 0 && siblingIndex < siblings.length - 1
      ? siblings[siblingIndex + 1]
      : undefined;

  return (
    <div
      ref={(node) => {
        setDragRef(node);
        setDropRef(node);
      }}
      data-doc-id={item.id}
      className={[
        "document-tree-row",
        isSelected ? "is-selected" : "",
        isDragging ? "is-dragging" : "",
        dropMode ? `is-drop-${dropMode}` : "",
      ]
        .filter(Boolean)
        .join(" ")}
      style={{ ["--depth" as string]: depth }}
    >
      {hasChildren ? (
        <button
          type="button"
          className="document-tree-chevron"
          aria-expanded={isExpanded}
          aria-label={
            isExpanded
              ? `Collapse sub-pages of ${item.title}`
              : `Expand sub-pages of ${item.title}`
          }
          onClick={onToggleExpand}
        >
          {isExpanded ? (
            <CaretDown size={12} aria-hidden="true" />
          ) : (
            <CaretRight size={12} aria-hidden="true" />
          )}
        </button>
      ) : (
        <span className="document-tree-spacer" aria-hidden="true" />
      )}
      <button
        type="button"
        className="document-tree-link"
        aria-current={isSelected ? "page" : undefined}
        // A reader cannot drag: without these the link is a plain button, not a disabled draggable.
        {...(canWrite ? { ...attributes, ...listeners } : {})}
        // Busy controls stay focusable, so the keyboard keeps its place while a page loads.
        aria-disabled={busy}
        onClick={busy ? undefined : onSelect}
      >
        <span className="document-tree-icon" aria-hidden="true">
          {item.icon ? (
            item.icon
          ) : item.kind === "file" ? (
            <File size={16} />
          ) : (
            <FileText size={16} />
          )}
        </span>
        <span className="document-tree-title">{item.title}</span>
      </button>
      <div className="document-tree-row-actions">
        <button
          type="button"
          className={`document-tree-action${isPinned ? " is-pinned" : ""}`}
          aria-pressed={isPinned}
          aria-label={
            isPinned ? `Unpin ${item.title}` : `Pin ${item.title}`
          }
          title={isPinned ? "Unpin page" : "Pin page"}
          onClick={onTogglePin}
        >
          <PushPin size={14} aria-hidden="true" />
        </button>
        {canWrite && item.kind === "page" && (
          <button
            type="button"
            className="document-tree-action"
            aria-label={`New sub-page under ${item.title}`}
            title="New sub-page"
            aria-disabled={busy}
            onClick={busy ? undefined : onCreateSubPage}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        )}
        {canWrite && (
          <Popover
            role="menu"
            align="end"
            ariaLabel={`Page actions for ${item.title}`}
            disabled={busy}
            trigger={
              <button
                type="button"
                className="document-tree-action"
                aria-label={`Move ${item.title}`}
                title="Move page"
                aria-disabled={busy}
              >
                <DotsThree size={16} weight="bold" aria-hidden="true" />
              </button>
            }
          >
            {({ close }) => (
              <div className="document-tree-menu">
                <button
                  type="button"
                  role="menuitem"
                  disabled={!prevSibling}
                  aria-disabled={busy}
                  onClick={() => {
                    if (!prevSibling || busy) return;
                    close();
                    void onMove({
                      id: item.id,
                      expectedVersion: item.version,
                      parentId: item.parentId,
                      beforeId: prevSibling.id,
                    });
                  }}
                >
                  Move up
                </button>
                <button
                  type="button"
                  role="menuitem"
                  disabled={!nextSibling}
                  aria-disabled={busy}
                  onClick={() => {
                    if (!nextSibling || busy) return;
                    close();
                    void onMove({
                      id: item.id,
                      expectedVersion: item.version,
                      parentId: item.parentId,
                      afterId: nextSibling.id,
                    });
                  }}
                >
                  Move down
                </button>
                {item.parentId !== null && (
                  <button
                    type="button"
                    role="menuitem"
                    aria-disabled={busy}
                    onClick={() => {
                      if (busy) return;
                      close();
                      void onMove({
                        id: item.id,
                        expectedVersion: item.version,
                        parentId: null,
                      });
                    }}
                  >
                    Move to root
                  </button>
                )}
                {moveTargets.length > 0 && (
                  <div className="document-tree-menu-group">
                    <span className="document-tree-menu-label">
                      Move into parent
                    </span>
                    {moveTargets.slice(0, 12).map((target) => (
                      <button
                        key={target.id}
                        type="button"
                        role="menuitem"
                        aria-disabled={busy}
                        onClick={() => {
                          if (busy) return;
                          close();
                          void onMove({
                            id: item.id,
                            expectedVersion: item.version,
                            parentId: target.id,
                          });
                        }}
                      >
                        {target.icon ? `${target.icon} ` : ""}
                        {target.title}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </Popover>
        )}
      </div>
    </div>
  );
}

export function SpaceNavigation({
  spaces,
  loaded = true,
  selected,
  busy,
  canCreate,
  canWrite = false,
  pages = [],
  visiblePageIds,
  selectedDocumentId = null,
  select,
  create,
  onSelectDocument,
  onCreateSubPage,
  onMoveDocument,
}: {
  spaces: Space[];
  /** False while the spaces are loading or could not be loaded: nothing is claimed about them. */
  loaded?: boolean;
  selected: string;
  busy: boolean;
  canCreate: boolean;
  canWrite?: boolean;
  pages?: readonly DocumentTreeItem[];
  visiblePageIds?: ReadonlySet<string> | null;
  selectedDocumentId?: string | null;
  select(id: string): Promise<void>;
  create(): void;
  onSelectDocument?: (id: string) => Promise<void>;
  onCreateSubPage?: (parentId: string) => Promise<void>;
  onMoveDocument?: (intent: MoveDocumentIntent) => Promise<void>;
}) {
  const [query, setQuery] = useState("");
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => readPinnedIds());
  const [pinnedOpen, setPinnedOpen] = useState(true);
  const [pagesOpen, setPagesOpen] = useState(true);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [dropTarget, setDropTarget] = useState<{
    id: string;
    mode: DropZoneMode;
  } | null>(null);

  const matching = spaces.filter((space) =>
    space.name.toLowerCase().includes(query.trim().toLowerCase()),
  );

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
  );

  // Build effective tree: when search/folder filters hide a parent, promote matching children to root.
  const { byId, childrenByParent, effectiveRootKey } = useMemo(() => {
    const map = new Map<string, DocumentTreeItem>();
    for (const page of pages) {
      map.set(page.id, page);
    }
    const visibleSet = visiblePageIds ?? null;
    const filtered = visibleSet
      ? pages.filter((p) => visibleSet.has(p.id))
      : [...pages];
    const filteredIds = new Set(filtered.map((p) => p.id));

    const buckets = new Map<string, DocumentTreeItem[]>();
    const ROOT_KEY = "__root__";
    for (const page of filtered) {
      const parentVisible =
        page.parentId &&
        map.has(page.parentId) &&
        (!visibleSet || filteredIds.has(page.parentId));
      const key = parentVisible ? page.parentId! : ROOT_KEY;
      const list = buckets.get(key) ?? [];
      list.push(page);
      buckets.set(key, list);
    }
    for (const [key, list] of buckets) {
      buckets.set(key, sortTreeSiblings(list));
    }
    return {
      byId: map,
      childrenByParent: buckets,
      effectiveRootKey: ROOT_KEY,
    };
  }, [pages, visiblePageIds]);

  // Auto-expand ancestors of the selected document
  useEffect(() => {
    if (!selectedDocumentId) return;
    const toExpand: string[] = [];
    let current = byId.get(selectedDocumentId)?.parentId ?? null;
    const visited = new Set<string>();
    while (current && !visited.has(current)) {
      visited.add(current);
      toExpand.push(current);
      current = byId.get(current)?.parentId ?? null;
    }
    if (toExpand.length) {
      setExpanded((prev) => {
        const next = { ...prev };
        let changed = false;
        for (const id of toExpand) {
          if (next[id] !== true) {
            next[id] = true;
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }
  }, [selectedDocumentId, byId]);

  const pinnedPages = useMemo(
    () =>
      pinnedIds
        .map((id) => byId.get(id))
        .filter((doc): doc is DocumentTreeItem => Boolean(doc)),
    [pinnedIds, byId],
  );

  function togglePin(docId: string) {
    setPinnedIds((prev) => {
      const next = prev.includes(docId)
        ? prev.filter((id) => id !== docId)
        : [...prev, docId];
      writePinnedIds(next);
      return next;
    });
  }

  function computeDropZone(event: DragMoveEvent): {
    id: string;
    mode: DropZoneMode;
  } | null {
    const over = event.over;
    if (!over) return null;
    const overId = String(over.id);
    const activeId = String(event.active.id);
    if (overId === activeId) return null;
    if (overId === "__root__") {
      return { id: overId, mode: "after" };
    }
    if (isDescendant(overId, activeId, byId)) {
      return null;
    }
    const rect = over.rect;
    const activeRect = event.active.rect.current.translated;
    if (!rect || !activeRect) {
      return { id: overId, mode: "after" };
    }
    const centerY = activeRect.top + activeRect.height / 2;
    const ratio = (centerY - rect.top) / Math.max(1, rect.height);
    const overDoc = byId.get(overId);
    if (overDoc?.kind === "page" && ratio >= 0.3 && ratio <= 0.7) {
      return { id: overId, mode: "inside" };
    }
    return { id: overId, mode: ratio < 0.5 ? "before" : "after" };
  }

  function handleDragEnd(event: DragEndEvent) {
    const zone = dropTarget;
    setDropTarget(null);
    if (!onMoveDocument || !canWrite || busy) return;
    const activeId = String(event.active.id);
    const activeDoc = byId.get(activeId);
    if (!activeDoc || !event.over) return;

    const overId = String(event.over.id);
    if (overId === activeId) return;

    if (overId === "__root__") {
      void onMoveDocument({
        id: activeDoc.id,
        expectedVersion: activeDoc.version,
        parentId: null,
      });
      return;
    }

    if (isDescendant(overId, activeId, byId)) return;
    const targetDoc = byId.get(overId);
    if (!targetDoc) return;

    const mode = zone?.id === overId ? zone.mode : "after";
    if (mode === "inside" && targetDoc.kind === "page") {
      setExpanded((prev) => ({ ...prev, [targetDoc.id]: true }));
      void onMoveDocument({
        id: activeDoc.id,
        expectedVersion: activeDoc.version,
        parentId: targetDoc.id,
      });
    } else if (mode === "before") {
      void onMoveDocument({
        id: activeDoc.id,
        expectedVersion: activeDoc.version,
        parentId: targetDoc.parentId,
        beforeId: targetDoc.id,
      });
    } else {
      void onMoveDocument({
        id: activeDoc.id,
        expectedVersion: activeDoc.version,
        parentId: targetDoc.parentId,
        afterId: targetDoc.id,
      });
    }
  }

  function renderTreeBranch(
    parentKey: string,
    depth: number,
    ancestors: Set<string>,
  ): ReactNode {
    const siblings = childrenByParent.get(parentKey) ?? [];
    return siblings.map((item) => {
      if (ancestors.has(item.id)) return null;
      const children = childrenByParent.get(item.id) ?? [];
      const hasChildren = children.length > 0;
      const isExpanded = expanded[item.id] ?? false;
      const moveTargets = pages.filter(
        (candidate) =>
          candidate.kind === "page" &&
          candidate.id !== item.id &&
          candidate.id !== item.parentId &&
          !isDescendant(candidate.id, item.id, byId),
      );
      const nextAncestors = new Set(ancestors);
      nextAncestors.add(item.id);

      return (
        <div key={item.id} className="document-tree-branch">
          <TreePageRow
            item={item}
            depth={depth}
            hasChildren={hasChildren}
            isExpanded={isExpanded}
            isSelected={selectedDocumentId === item.id}
            isPinned={pinnedIds.includes(item.id)}
            canWrite={canWrite}
            busy={busy}
            siblings={siblings}
            moveTargets={moveTargets}
            dropMode={dropTarget?.id === item.id ? dropTarget.mode : null}
            onToggleExpand={() =>
              setExpanded((prev) => ({
                ...prev,
                [item.id]: !(prev[item.id] ?? false),
              }))
            }
            onSelect={() => {
              if (onSelectDocument) void onSelectDocument(item.id);
            }}
            onTogglePin={() => togglePin(item.id)}
            onCreateSubPage={() => {
              if (onCreateSubPage) {
                setExpanded((prev) => ({ ...prev, [item.id]: true }));
                void onCreateSubPage(item.id);
              }
            }}
            onMove={async (intent) => {
              if (onMoveDocument) await onMoveDocument(intent);
            }}
          />
          {hasChildren && isExpanded && (
            <div className="document-tree-children" role="group">
              {renderTreeBranch(item.id, depth + 1, nextAncestors)}
            </div>
          )}
        </div>
      );
    });
  }

  const rootDroppable = useDroppable({
    id: "__root__",
    disabled: !canWrite || busy,
  });

  return (
    <nav
      className="document-space-navigation"
      aria-label="Document spaces"
      aria-busy={busy}
    >
      <label className="search document-space-search">
        <MagnifyingGlass size={14} aria-hidden="true" />
        <input
          type="search"
          aria-label="Find a document space"
          placeholder="Find a space…"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      </label>
      <div className="side-nav-label document-space-navigation-heading">
        <span>
          Spaces{" "}
          {loaded && <span className="side-nav-count">{spaces.length}</span>}
        </span>
        {canCreate && (
          <button
            type="button"
            className="side-nav-add"
            aria-label="New space"
            title="New space"
            aria-disabled={busy}
            onClick={busy ? undefined : create}
          >
            <Plus size={14} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="document-space-list side-nav-group">
        {matching.map((space) => (
          <button
            key={space.id}
            className={`side-nav-item${space.id === selected ? " selected" : ""}`}
            aria-current={space.id === selected ? "page" : undefined}
            aria-label={`${space.name} · ${space.visibility}`}
            aria-disabled={busy}
            onClick={busy ? undefined : () => void select(space.id)}
          >
            {space.visibility === "private" ? (
              <LockSimple size={16} aria-hidden="true" />
            ) : (
              <Books size={16} aria-hidden="true" />
            )}
            <span>{space.name}</span>
            {space.visibility === "private" && (
              <small className="side-nav-count">Private</small>
            )}
          </button>
        ))}
        {loaded && !matching.length && (
          <p className="document-space-empty">
            {spaces.length ? "No matching spaces." : "No accessible spaces yet."}
          </p>
        )}
      </div>

      {selected && pages.length > 0 && onSelectDocument && (
        <div className="document-tree-sections">
          {pinnedPages.length > 0 && (
            <section
              className="document-tree-section"
              aria-label="Pinned pages"
            >
              <button
                type="button"
                className="document-tree-section-toggle"
                aria-expanded={pinnedOpen}
                onClick={() => setPinnedOpen((open) => !open)}
              >
                {pinnedOpen ? (
                  <CaretDown size={12} aria-hidden="true" />
                ) : (
                  <CaretRight size={12} aria-hidden="true" />
                )}
                <span>Favorites</span>
                <small className="side-nav-count">{pinnedPages.length}</small>
              </button>
              {pinnedOpen && (
                <div className="document-tree-list">
                  {pinnedPages.map((page) => (
                    <div
                      key={`pin:${page.id}`}
                      className={`document-tree-row${selectedDocumentId === page.id ? " is-selected" : ""}`}
                    >
                      <button
                        type="button"
                        className="document-tree-link"
                        aria-current={
                          selectedDocumentId === page.id ? "page" : undefined
                        }
                        aria-disabled={busy}
                        onClick={
                          busy ? undefined : () => void onSelectDocument(page.id)
                        }
                      >
                        <span className="document-tree-icon" aria-hidden="true">
                          {page.icon ? page.icon : <FileText size={16} />}
                        </span>
                        <span className="document-tree-title">
                          {page.title}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="document-tree-action is-pinned"
                        aria-label={`Unpin ${page.title}`}
                        onClick={() => togglePin(page.id)}
                      >
                        <PushPin size={14} aria-hidden="true" />
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </section>
          )}

          <section className="document-tree-section" aria-label="Space pages">
            <button
              type="button"
              className="document-tree-section-toggle"
              aria-expanded={pagesOpen}
              onClick={() => setPagesOpen((open) => !open)}
            >
              {pagesOpen ? (
                <CaretDown size={12} aria-hidden="true" />
              ) : (
                <CaretRight size={12} aria-hidden="true" />
              )}
              <span>Pages</span>
              <small className="side-nav-count">{pages.length}</small>
            </button>
            {pagesOpen && (
              <DndContext
                sensors={sensors}
                onDragMove={(event) => setDropTarget(computeDropZone(event))}
                onDragCancel={() => setDropTarget(null)}
                onDragEnd={handleDragEnd}
              >
                <div className="document-tree-list" role="tree">
                  {renderTreeBranch(effectiveRootKey, 0, new Set())}
                </div>
                {canWrite && (
                  <div
                    ref={rootDroppable.setNodeRef}
                    className={`document-tree-root-drop${dropTarget?.id === "__root__" ? " is-active" : ""}`}
                  >
                    {dropTarget ? "Drop here to move to root" : ""}
                  </div>
                )}
              </DndContext>
            )}
          </section>
        </div>
      )}
    </nav>
  );
}
