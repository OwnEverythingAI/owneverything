import { useEffect, useMemo, useRef, useState } from "react";
import { Marked, type Token, type Tokens } from "marked";
import { z } from "zod";
import {
  MemoryEntry,
  MemoryEntryKind,
  MemoryScopeKind,
  ProjectCycle,
  ProjectRecord,
  TaskPriority,
  TaskRecord,
} from "@owneverything/contracts";
import type { ActionClient, RecordNavigation } from "@owneverything/core/web";
import { createIdempotencyKey, useToast } from "@owneverything/ui";
import type { Doc } from "./web-shared.ts";

const workflowMarked = new Marked();

const MAX_EXTRACTED_ITEMS = 25;
const MAX_TASK_TITLE_LEN = 200;
const MAX_TASK_DESC_LEN = 4000;
const MAX_MEMORY_TITLE_LEN = 200;
const MAX_MEMORY_BODY_LEN = 20_000;

function useOptionalToast() {
  try {
    return useToast();
  } catch {
    return null;
  }
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[((?:\\.|[^\]\\])+)\]\([^)]+\)/g, (_, label: string) =>
      label.replace(/\\([\\[\]])/g, "$1"),
    )
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/__([^_]+)__/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/_([^_]+)_/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

function stripDirectivesAndCode(markdown: string): string {
  const lines = markdown.split(/\r?\n/);
  const kept: string[] = [];
  let fence: { char: string; length: number } | null = null;
  let inEmbed = false;

  for (const line of lines) {
    if (fence) {
      const closeMatch = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (
        closeMatch &&
        closeMatch[1]![0] === fence.char &&
        closeMatch[1]!.length >= fence.length
      ) {
        fence = null;
      }
      continue;
    }

    const openFenceMatch = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line);
    if (openFenceMatch) {
      const marker = openFenceMatch[1]!;
      const char = marker[0]!;
      const rest = line.slice(openFenceMatch[0].length);
      if (char !== "`" || !rest.includes("`")) {
        fence = { char, length: marker.length };
        continue;
      }
    }

    if (inEmbed) {
      if (/^[ \t]*:::[ \t]*$/.test(line)) {
        inEmbed = false;
      }
      continue;
    }

    if (/^[ \t]*:::embed(?:\{|\s|$)/.test(line)) {
      inEmbed = true;
      continue;
    }

    if (/^[ \t]*(?:\[\[toc\]\]|\[toc\])[ \t]*$/i.test(line)) {
      continue;
    }

    kept.push(line);
  }

  return kept.join("\n");
}

function extractListItemLabel(item: Tokens.ListItem): string {
  const parts: string[] = [];
  for (const token of item.tokens ?? []) {
    if (token.type === "list" || token.type === "checkbox") continue;
    if ("text" in token && typeof token.text === "string") {
      parts.push(token.text);
    } else if ("raw" in token && typeof token.raw === "string") {
      parts.push(token.raw);
    }
  }
  const combined = parts.length > 0 ? parts.join(" ") : item.text;
  const cleaned = stripInlineMarkdown(combined);
  return item.task ? cleaned.replace(/^\[[ xX]\]\s*/, "") : cleaned;
}

/**
 * Pure extractor turning a Markdown selection or document body into bounded
 * actionable task titles (unchecked checklists -> list items -> lines/sentences).
 */
export function extractActionableItemsFromMarkdown(markdown: string): string[] {
  const stripped = stripDirectivesAndCode(markdown);
  if (!stripped.trim()) return [];

  const tokens = workflowMarked.lexer(stripped);
  const uncheckedTasks: string[] = [];
  const plainListItems: string[] = [];
  let hasTaskItems = false;

  const walk = (list: readonly Token[]) => {
    for (const token of list) {
      if (token.type === "list") {
        const listToken = token as Tokens.List;
        for (const item of listToken.items) {
          const text = extractListItemLabel(item).slice(0, MAX_TASK_TITLE_LEN).trim();
          if (item.task) {
            hasTaskItems = true;
            if (!item.checked && text) {
              uncheckedTasks.push(text);
            }
          } else if (text) {
            plainListItems.push(text);
          }
          if (item.tokens?.length) {
            walk(item.tokens);
          }
        }
        continue;
      }
      if ("tokens" in token && Array.isArray(token.tokens)) {
        walk(token.tokens as Token[]);
      }
    }
  };

  walk(tokens);

  if (uncheckedTasks.length > 0) {
    return uncheckedTasks.slice(0, MAX_EXTRACTED_ITEMS);
  }
  if (plainListItems.length > 0) {
    return plainListItems.slice(0, MAX_EXTRACTED_ITEMS);
  }
  if (hasTaskItems) {
    return [];
  }

  const fallbackItems: string[] = [];
  for (const rawLine of stripped.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    if (/^(?:---+|___+|\*\*\*+)$/.test(line)) continue;
    if (/^<\/?(?:details|summary)[^>]*>$/i.test(line)) continue;
    line = line
      .replace(/^#{1,6}\s+/, "")
      .replace(/^(?:>\s*)+/, "")
      .replace(/^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*/i, "")
      .trim();
    if (!line) continue;

    const sentences = line
      .split(/(?<=[.!?])\s+/)
      .map((s) => stripInlineMarkdown(s).slice(0, MAX_TASK_TITLE_LEN).trim())
      .filter(Boolean);
    for (const sentence of sentences) {
      fallbackItems.push(sentence);
      if (fallbackItems.length >= MAX_EXTRACTED_ITEMS) {
        return fallbackItems;
      }
    }
  }

  return fallbackItems.slice(0, MAX_EXTRACTED_ITEMS);
}

interface DraftIssueRow {
  readonly key: string;
  include: boolean;
  title: string;
  description: string;
  priority: z.infer<typeof TaskPriority>;
  idempotencyKey: string;
  created?: { id: string; identifier: string; title: string } | undefined;
  error?: string | undefined;
}

function makeDraftRow(title: string): DraftIssueRow {
  return {
    key: createIdempotencyKey(),
    include: true,
    title: title.slice(0, MAX_TASK_TITLE_LEN),
    description: "",
    priority: "medium",
    idempotencyKey: createIdempotencyKey(),
  };
}

function formatErrorMessage(cause: unknown, fallback: string): string {
  const msg = cause instanceof Error ? cause.message : fallback;
  if (/not enabled/i.test(msg)) {
    return `${msg} Enable the app in Workspace Catalog to use this workflow.`;
  }
  return msg;
}

export interface DocToIssuesDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly actions: ActionClient;
  readonly doc: Pick<Doc, "id" | "title" | "body" | "projectId">;
  readonly initialMarkdown?: string | undefined;
  readonly canWrite: boolean;
  readonly records?: RecordNavigation | undefined;
  readonly onLinkBackTasks?:
    | ((
        tasks: readonly { id: string; identifier: string; title: string }[],
      ) => { linked: boolean; warning?: string })
    | undefined;
}

export function DocToIssuesDialog({
  open,
  onClose,
  actions,
  doc,
  initialMarkdown,
  canWrite,
  records,
  onLinkBackTasks,
}: DocToIssuesDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const toast = useOptionalToast();

  const [projects, setProjects] = useState<Array<z.infer<typeof ProjectRecord>>>(
    [],
  );
  const [cycles, setCycles] = useState<Array<z.infer<typeof ProjectCycle>>>([]);
  const [projectId, setProjectId] = useState("");
  const [cycleId, setCycleId] = useState("");
  const [rows, setRows] = useState<DraftIssueRow[]>([]);
  const [linkBack, setLinkBack] = useState(canWrite);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitSummary, setSubmitSummary] = useState("");
  const [submitError, setSubmitError] = useState("");
  const [warning, setWarning] = useState("");
  const wasOpenRef = useRef(false);
  const lastDocIdRef = useRef<string | null>(null);
  const latestInitRef = useRef({
    body: doc.body,
    projectId: doc.projectId,
    initialMarkdown,
    canWrite,
  });
  latestInitRef.current = {
    body: doc.body,
    projectId: doc.projectId,
    initialMarkdown,
    canWrite,
  };

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (!open) {
      wasOpenRef.current = false;
      lastDocIdRef.current = null;
      if (el.open && typeof el.close === "function") {
        el.close();
      }
      return;
    }

    if (!el.open && typeof el.showModal === "function") {
      el.showModal();
    }

    const shouldInit = !wasOpenRef.current || lastDocIdRef.current !== doc.id;
    wasOpenRef.current = true;
    lastDocIdRef.current = doc.id;
    if (!shouldInit) return;

    const {
      body: currentBody,
      projectId: currentProjectId,
      initialMarkdown: currentInitialMarkdown,
      canWrite: currentCanWrite,
    } = latestInitRef.current;
    const source = currentInitialMarkdown ?? currentBody;
    const extracted = extractActionableItemsFromMarkdown(source);
    setRows(extracted.map((title) => makeDraftRow(title)));
    setLinkBack(currentCanWrite);
    setCycleId("");
    setLoadError("");
    setSubmitSummary("");
    setSubmitError("");
    setWarning("");
    setLoading(true);

    let cancelled = false;
    void Promise.all([
      actions.execute("projects.project.list", { limit: 100 }),
      actions.execute("projects.cycle.list", { limit: 100 }).catch(() => []),
    ])
      .then(([rawProjects, rawCycles]) => {
        if (cancelled) return;
        const parsedProjects = z.array(ProjectRecord).parse(rawProjects);
        const parsedCycles = z.array(ProjectCycle).parse(rawCycles);
        setProjects(parsedProjects);
        setCycles(parsedCycles);
        const preferred =
          (currentProjectId &&
            parsedProjects.find((p) => p.id === currentProjectId)?.id) ||
          parsedProjects[0]?.id ||
          "";
        setProjectId(preferred);
      })
      .catch((cause) => {
        if (!cancelled) {
          setLoadError(
            formatErrorMessage(cause, "Unable to load Projects workspace."),
          );
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, actions, doc.id]);

  const pendingRows = useMemo(
    () => rows.filter((r) => r.include && !r.created && r.title.trim().length > 0),
    [rows],
  );
  const createdRows = useMemo(
    () => rows.filter((r) => Boolean(r.created)),
    [rows],
  );

  async function handleCreate() {
    if (!projectId || pendingRows.length === 0 || submitting) return;
    setSubmitting(true);
    setSubmitError("");
    setSubmitSummary("");
    setWarning("");

    const newlyCreated: Array<{ id: string; identifier: string; title: string }> =
      [];
    const rowResults = new Map<
      string,
      { created?: { id: string; identifier: string; title: string }; error?: string }
    >();

    for (const row of pendingRows) {
      try {
        const created = TaskRecord.parse(
          await actions.execute(
            "projects.task.create",
            {
              projectId,
              title: row.title.trim().slice(0, MAX_TASK_TITLE_LEN),
              ...(row.description.trim()
                ? { description: row.description.trim().slice(0, MAX_TASK_DESC_LEN) }
                : {}),
              priority: row.priority,
              ...(cycleId ? { cycleId } : {}),
              references: [{ module: "documents", type: "document", id: doc.id }],
            },
            row.idempotencyKey,
          ),
        );
        const summary = {
          id: created.id,
          identifier: created.identifier,
          title: created.title,
        };
        newlyCreated.push(summary);
        rowResults.set(row.key, { created: summary });
      } catch (cause) {
        rowResults.set(row.key, {
          error: formatErrorMessage(cause, "Unable to create issue."),
        });
      }
    }

    setRows((prev) =>
      prev.map((row) => {
        const res = rowResults.get(row.key);
        if (!res) return row;
        if (res.created) {
          return { ...row, created: res.created, error: undefined };
        }
        return { ...row, error: res.error };
      }),
    );

    const attempted = pendingRows.length;
    const succeeded = newlyCreated.length;
    const failed = attempted - succeeded;

    if (succeeded > 0 && linkBack && canWrite && onLinkBackTasks) {
      const linkOutcome = onLinkBackTasks(newlyCreated);
      if (linkOutcome.warning) {
        setWarning(linkOutcome.warning);
      }
    }

    if (failed > 0) {
      setSubmitSummary(`Created ${succeeded} of ${attempted} issues`);
      setSubmitError(
        `${failed} issue${failed === 1 ? "" : "s"} failed. Review errors below and retry.`,
      );
      if (succeeded > 0) {
        toast?.push({
          variant: "warning",
          title: `Created ${succeeded} of ${attempted} issues`,
          description: "Some items failed and remain ready to retry.",
        });
      }
    } else if (succeeded > 0) {
      setSubmitSummary(
        `Created ${succeeded} issue${succeeded === 1 ? "" : "s"}.`,
      );
      const first = newlyCreated[0]!;
      toast?.push({
        variant: "success",
        title: `Created ${succeeded} issue${succeeded === 1 ? "" : "s"}`,
        description:
          succeeded === 1
            ? `${first.identifier}: ${first.title}`
            : `First issue: ${first.identifier}`,
        ...(records
          ? {
              action: {
                label: `Open ${first.identifier}`,
                onClick: () =>
                  records.open({
                    module: "projects",
                    type: "task",
                    id: first.id,
                  }),
              },
            }
          : {}),
      });
    }

    setSubmitting(false);
  }

  return (
    <dialog
      ref={dialogRef}
      className="record-dialog doc-workflow-dialog"
      aria-labelledby="doc-to-issues-title"
      onCancel={(e) => {
        if (submitting) {
          e.preventDefault();
          return;
        }
        onClose();
      }}
    >
      <div className="doc-workflow-panel">
        <div className="doc-workflow-header">
          <div>
            <h2 id="doc-to-issues-title">Turn into issues</h2>
            <p className="record-caption">
              Create linked Projects issues from {initialMarkdown ? "your selection" : "this page"}.
            </p>
          </div>
          <button
            type="button"
            className="quiet"
            disabled={submitting}
            onClick={onClose}
          >
            Close
          </button>
        </div>

        {loading && <p role="status">Loading projects…</p>}
        {loadError && (
          <p role="alert" className="doc-workflow-alert">
            {loadError}
          </p>
        )}

        {!loading && !loadError && projects.length === 0 && (
          <div className="doc-workflow-empty" role="status">
            <strong>Create a project first</strong>
            <p>No projects are available in this workspace yet.</p>
          </div>
        )}

        {!loading && !loadError && projects.length > 0 && (
          <>
            <div className="doc-workflow-controls">
              <label>
                Target project
                <select
                  aria-label="Target project"
                  value={projectId}
                  disabled={submitting}
                  onChange={(e) => setProjectId(e.target.value)}
                >
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.key} · {p.name}
                    </option>
                  ))}
                </select>
              </label>
              {cycles.length > 0 && (
                <label>
                  Cycle (optional)
                  <select
                    aria-label="Target cycle"
                    value={cycleId}
                    disabled={submitting}
                    onChange={(e) => setCycleId(e.target.value)}
                  >
                    <option value="">No cycle</option>
                    {cycles.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} ({c.status})
                      </option>
                    ))}
                  </select>
                </label>
              )}
            </div>

            {rows.length === 0 ? (
              <div className="doc-workflow-empty" role="status">
                <p>
                  No unchecked checklist items or actionable lines were found.
                  Add an issue below to create it manually.
                </p>
                <button
                  type="button"
                  onClick={() => setRows([makeDraftRow("")])}
                >
                  Add issue item
                </button>
              </div>
            ) : (
              <div className="doc-workflow-rows" role="list" aria-label="Extracted issue drafts">
                {rows.map((row, idx) => (
                  <div
                    key={row.key}
                    role="listitem"
                    className={`doc-workflow-row${row.created ? " is-created" : ""}`}
                  >
                    <div className="doc-workflow-row-head">
                      <input
                        type="checkbox"
                        aria-label={`Include issue ${idx + 1}`}
                        checked={row.include}
                        disabled={submitting || Boolean(row.created)}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((item) =>
                              item.key === row.key
                                ? { ...item, include: e.target.checked }
                                : item,
                            ),
                          )
                        }
                      />
                      <input
                        type="text"
                        aria-label={`Issue ${idx + 1} title`}
                        placeholder="Issue title"
                        maxLength={MAX_TASK_TITLE_LEN}
                        value={row.title}
                        disabled={submitting || Boolean(row.created)}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((item) =>
                              item.key === row.key
                                ? { ...item, title: e.target.value }
                                : item,
                            ),
                          )
                        }
                      />
                      <select
                        aria-label={`Issue ${idx + 1} priority`}
                        value={row.priority}
                        disabled={submitting || Boolean(row.created)}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((item) =>
                              item.key === row.key
                                ? {
                                    ...item,
                                    priority: e.target.value as z.infer<
                                      typeof TaskPriority
                                    >,
                                  }
                                : item,
                            ),
                          )
                        }
                      >
                        <option value="none">No priority</option>
                        <option value="low">Low</option>
                        <option value="medium">Medium</option>
                        <option value="high">High</option>
                        <option value="urgent">Urgent</option>
                      </select>
                      {row.created && records && (
                        <button
                          type="button"
                          onClick={() =>
                            records.open({
                              module: "projects",
                              type: "task",
                              id: row.created!.id,
                            })
                          }
                        >
                          Open {row.created.identifier}
                        </button>
                      )}
                    </div>
                    {!row.created && (
                      <input
                        type="text"
                        className="doc-workflow-row-desc"
                        aria-label={`Issue ${idx + 1} description`}
                        placeholder="Optional description…"
                        maxLength={MAX_TASK_DESC_LEN}
                        value={row.description}
                        disabled={submitting}
                        onChange={(e) =>
                          setRows((prev) =>
                            prev.map((item) =>
                              item.key === row.key
                                ? { ...item, description: e.target.value }
                                : item,
                            ),
                          )
                        }
                      />
                    )}
                    {row.error && (
                      <p role="alert" className="doc-workflow-row-error">
                        {row.error}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}

            {rows.length > 0 && rows.length < MAX_EXTRACTED_ITEMS && (
              <div>
                <button
                  type="button"
                  className="quiet"
                  disabled={submitting}
                  onClick={() => setRows((prev) => [...prev, makeDraftRow("")])}
                >
                  + Add another issue
                </button>
              </div>
            )}

            <label className="doc-workflow-checkbox">
              <input
                type="checkbox"
                checked={linkBack && canWrite}
                disabled={!canWrite || submitting}
                onChange={(e) => setLinkBack(e.target.checked)}
              />
              <span>Link created issues back into document</span>
            </label>
          </>
        )}

        {submitSummary && (
          <p role="status" className="doc-workflow-status">
            {submitSummary}
          </p>
        )}
        {warning && (
          <p role="status" className="doc-workflow-alert">
            {warning}
          </p>
        )}
        {submitError && (
          <p role="alert" className="doc-workflow-alert">
            {submitError}
          </p>
        )}

        {createdRows.length > 0 && pendingRows.length === 0 && !submitError && (
          <div className="doc-workflow-created-list">
            {createdRows.map(
              (r) =>
                r.created && (
                  <div key={r.key} className="doc-workflow-created-item">
                    <span>
                      {r.created.identifier}: {r.created.title}
                    </span>
                    {records && (
                      <button
                        type="button"
                        onClick={() =>
                          records.open({
                            module: "projects",
                            type: "task",
                            id: r.created!.id,
                          })
                        }
                      >
                        Open
                      </button>
                    )}
                  </div>
                ),
            )}
          </div>
        )}

        <div className="dialog-actions">
          <button
            type="button"
            className="quiet"
            disabled={submitting}
            onClick={onClose}
          >
            {createdRows.length > 0 && pendingRows.length === 0 ? "Done" : "Cancel"}
          </button>
          <button
            type="button"
            className="primary"
            disabled={
              loading ||
              Boolean(loadError) ||
              projects.length === 0 ||
              !projectId ||
              pendingRows.length === 0 ||
              submitting
            }
            onClick={() => void handleCreate()}
          >
            {submitting
              ? "Creating…"
              : submitError && pendingRows.length > 0
                ? `Retry ${pendingRows.length} failed`
                : `Create ${pendingRows.length} issue${pendingRows.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>
    </dialog>
  );
}

function inferMemoryTitle(
  docTitle: string,
  initialMarkdown?: string,
): string {
  if (initialMarkdown) {
    const headingMatch = /^#{1,6}\s+(.+)$/m.exec(initialMarkdown);
    if (headingMatch?.[1]) {
      const clean = stripInlineMarkdown(headingMatch[1]).slice(
        0,
        MAX_MEMORY_TITLE_LEN,
      );
      if (clean) return clean;
    }
  }
  return docTitle.slice(0, MAX_MEMORY_TITLE_LEN);
}

export interface PromoteToMemoryDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly actions: ActionClient;
  readonly doc: Pick<Doc, "id" | "title" | "body" | "companyId" | "projectId">;
  readonly initialMarkdown?: string | undefined;
  readonly records?: RecordNavigation | undefined;
}

export function PromoteToMemoryDialog({
  open,
  onClose,
  actions,
  doc,
  initialMarkdown,
  records,
}: PromoteToMemoryDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const toast = useOptionalToast();

  const [kind, setKind] = useState<z.infer<typeof MemoryEntryKind>>("decision");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [scopeKind, setScopeKind] =
    useState<z.infer<typeof MemoryScopeKind>>("workspace");
  const [scopeId, setScopeId] = useState("");
  const [tagsText, setTagsText] = useState("");
  const [companyOptions, setCompanyOptions] = useState<
    Array<{ id: string; label: string }>
  >([]);
  const [projectOptions, setProjectOptions] = useState<
    Array<{ id: string; label: string }>
  >([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const attemptRef = useRef<{ fingerprint: string; key: string } | null>(null);
  const wasOpenRef = useRef(false);
  const lastDocIdRef = useRef<string | null>(null);
  const latestInitRef = useRef({
    title: doc.title,
    body: doc.body,
    companyId: doc.companyId,
    projectId: doc.projectId,
    initialMarkdown,
  });
  latestInitRef.current = {
    title: doc.title,
    body: doc.body,
    companyId: doc.companyId,
    projectId: doc.projectId,
    initialMarkdown,
  };

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (!open) {
      wasOpenRef.current = false;
      lastDocIdRef.current = null;
      if (el.open && typeof el.close === "function") {
        el.close();
      }
      return;
    }

    if (!el.open && typeof el.showModal === "function") {
      el.showModal();
    }

    const shouldInit = !wasOpenRef.current || lastDocIdRef.current !== doc.id;
    wasOpenRef.current = true;
    lastDocIdRef.current = doc.id;
    if (!shouldInit) return;

    const {
      title: currentTitle,
      body: currentBody,
      companyId: currentCompanyId,
      projectId: currentProjectId,
      initialMarkdown: currentInitialMarkdown,
    } = latestInitRef.current;

    setKind("decision");
    setTitle(inferMemoryTitle(currentTitle, currentInitialMarkdown));
    setBody(
      (currentInitialMarkdown ?? currentBody).trim().slice(0, MAX_MEMORY_BODY_LEN),
    );
    if (currentCompanyId) {
      setScopeKind("customer");
      setScopeId(currentCompanyId);
    } else if (currentProjectId) {
      setScopeKind("project");
      setScopeId(currentProjectId);
    } else {
      setScopeKind("workspace");
      setScopeId("");
    }
    setTagsText("");
    setError("");
    attemptRef.current = null;

    let cancelled = false;
    void Promise.all([
      actions
        .execute("documents.link.list", { kind: "company", limit: 100 })
        .then((v) =>
          z.array(z.object({ id: z.string(), label: z.string() })).parse(v),
        )
        .catch(() => []),
      actions
        .execute("documents.link.list", { kind: "project", limit: 100 })
        .then((v) =>
          z.array(z.object({ id: z.string(), label: z.string() })).parse(v),
        )
        .catch(() => []),
    ]).then(([companies, projects]) => {
      if (cancelled) return;
      setCompanyOptions(companies);
      setProjectOptions(projects);
    });
    return () => {
      cancelled = true;
    };
  }, [open, actions, doc.id]);

  const trimmedTitle = title.trim();
  const trimmedBody = body.trim();
  const scopeOptions =
    scopeKind === "customer"
      ? companyOptions
      : scopeKind === "project"
        ? projectOptions
        : [];
  const selectedScopeOption = scopeOptions.find((o) => o.id === scopeId);
  const scopeInvalid =
    (scopeKind === "customer" || scopeKind === "project") && !scopeId.trim();

  async function handleSubmit(event: React.FormEvent) {
    event.preventDefault();
    if (!trimmedTitle || !trimmedBody || scopeInvalid || saving) return;
    setSaving(true);
    setError("");

    const parsedTags = Array.from(
      new Set(
        tagsText
          .split(",")
          .map((t) => t.trim())
          .filter((t) => t.length >= 1 && t.length <= 60),
      ),
    ).slice(0, 30);

    const payload = {
      kind,
      title: trimmedTitle.slice(0, MAX_MEMORY_TITLE_LEN),
      body: trimmedBody.slice(0, MAX_MEMORY_BODY_LEN),
      scopeKind,
      scopeId: scopeKind === "workspace" ? null : scopeId.trim(),
      scopeLabel:
        scopeKind === "workspace"
          ? null
          : (selectedScopeOption?.label ?? null),
      tags: parsedTags,
      sourceKind: "manual" as const,
      sourceRef: `/documents?documentId=${doc.id}`,
      changeNote: `Promoted from document: ${doc.title}`.slice(0, 500),
    };

    const fingerprint = JSON.stringify(payload);
    if (attemptRef.current?.fingerprint !== fingerprint) {
      attemptRef.current = { fingerprint, key: createIdempotencyKey() };
    }

    try {
      const entry = MemoryEntry.parse(
        await actions.execute(
          "memory.entry.create",
          payload,
          attemptRef.current.key,
        ),
      );
      attemptRef.current = null;
      toast?.push({
        variant: "success",
        title: "Promoted to Business Memory",
        description: entry.title,
        ...(records
          ? {
              action: {
                label: "Open in Memory",
                onClick: () =>
                  records.open({
                    module: "memory",
                    type: "entry",
                    id: entry.id,
                  }),
              },
            }
          : {}),
      });
      onClose();
    } catch (cause) {
      setError(formatErrorMessage(cause, "Unable to promote to Memory."));
    } finally {
      setSaving(false);
    }
  }

  return (
    <dialog
      ref={dialogRef}
      className="record-dialog doc-workflow-dialog"
      aria-labelledby="promote-memory-title"
      onCancel={(e) => {
        if (saving) {
          e.preventDefault();
          return;
        }
        onClose();
      }}
    >
      <form className="doc-workflow-panel" onSubmit={(e) => void handleSubmit(e)}>
        <div className="doc-workflow-header">
          <div>
            <h2 id="promote-memory-title">Promote to Business Memory</h2>
            <p className="record-caption">
              Save durable knowledge linked back to {doc.title}.
            </p>
          </div>
          <button
            type="button"
            className="quiet"
            disabled={saving}
            onClick={onClose}
          >
            Close
          </button>
        </div>

        <div className="doc-workflow-controls">
          <label>
            Entry kind
            <select
              aria-label="Entry kind"
              value={kind}
              disabled={saving}
              onChange={(e) =>
                setKind(e.target.value as z.infer<typeof MemoryEntryKind>)
              }
            >
              <option value="fact">Fact</option>
              <option value="decision">Decision</option>
              <option value="playbook">Playbook</option>
              <option value="learning">Learning</option>
            </select>
          </label>
          <label>
            Scope
            <select
              aria-label="Memory scope"
              value={scopeKind}
              disabled={saving}
              onChange={(e) => {
                const nextScope = e.target.value as z.infer<
                  typeof MemoryScopeKind
                >;
                setScopeKind(nextScope);
                if (nextScope === "workspace") {
                  setScopeId("");
                } else if (nextScope === "customer") {
                  setScopeId(doc.companyId ?? companyOptions[0]?.id ?? "");
                } else {
                  setScopeId(doc.projectId ?? projectOptions[0]?.id ?? "");
                }
              }}
            >
              <option value="workspace">Workspace</option>
              <option value="customer">Customer</option>
              <option value="project">Project</option>
            </select>
          </label>
        </div>

        {scopeKind !== "workspace" && (
          <label className="doc-workflow-field">
            {scopeKind === "customer" ? "Customer" : "Project"}
            {scopeOptions.length > 0 ? (
              <select
                aria-label={
                  scopeKind === "customer" ? "Target customer" : "Target project"
                }
                value={scopeId}
                disabled={saving}
                onChange={(e) => setScopeId(e.target.value)}
              >
                <option value="">Select {scopeKind}…</option>
                {scopeId &&
                  !scopeOptions.some((o) => o.id === scopeId) && (
                    <option value={scopeId}>{scopeId}</option>
                  )}
                {scopeOptions.map((o) => (
                  <option key={o.id} value={o.id}>
                    {o.label}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type="text"
                aria-label={
                  scopeKind === "customer" ? "Customer ID" : "Project ID"
                }
                value={scopeId}
                disabled={saving}
                placeholder={`Enter ${scopeKind} ID`}
                onChange={(e) => setScopeId(e.target.value)}
              />
            )}
          </label>
        )}

        <label className="doc-workflow-field">
          Title
          <input
            type="text"
            aria-label="Memory title"
            required
            maxLength={MAX_MEMORY_TITLE_LEN}
            value={title}
            disabled={saving}
            onChange={(e) => setTitle(e.target.value)}
          />
        </label>

        <label className="doc-workflow-field">
          Content
          <textarea
            aria-label="Memory body"
            required
            rows={7}
            maxLength={MAX_MEMORY_BODY_LEN}
            value={body}
            disabled={saving}
            onChange={(e) => setBody(e.target.value)}
          />
          <small className="record-caption">
            {body.length.toLocaleString()} / 20,000 characters
          </small>
        </label>

        <label className="doc-workflow-field">
          Tags (comma-separated)
          <input
            type="text"
            aria-label="Memory tags"
            placeholder="onboarding, architecture, sla"
            value={tagsText}
            disabled={saving}
            onChange={(e) => setTagsText(e.target.value)}
          />
        </label>

        {error && (
          <p role="alert" className="doc-workflow-alert">
            {error}
          </p>
        )}

        <div className="dialog-actions">
          <button
            type="button"
            className="quiet"
            disabled={saving}
            onClick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="primary"
            disabled={saving || !trimmedTitle || !trimmedBody || scopeInvalid}
          >
            {saving ? "Saving…" : "Save to Memory"}
          </button>
        </div>
      </form>
    </dialog>
  );
}
