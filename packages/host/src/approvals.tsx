import "./approvals.css";
import { useEffect, useRef, useState } from "react";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import {
  BatchApproveWorkspaceApprovalsResult,
  PLUGIN_API_VERSION,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceApprovalPendingCount,
  type ActionRiskTier,
  type ApprovalStatus,
  type PluginManifest,
} from "@owneverything/contracts";
import {
  BADGE_REFRESH_EVENT,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { WorkspaceDialog } from "./shell/workspace-dialog.tsx";

export const approvalsManifest: PluginManifest = {
  name: "approvals",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Review and resolve pending agent action approvals",
  entities: [],
  permissions: ["approval:read", "approval:manage"],
  publishes: [],
  subscribes: [],
  actions: [],
};

const PAGE = 50;
export const MAX_BATCH_APPROVE = 50;
const RISK_LABELS: Record<ActionRiskTier, string> = {
  read: "Read",
  internal_write: "Internal write",
  external_effect: "External effect",
  admin: "Admin",
};
const STATUS_LABELS: Record<ApprovalStatus, string> = {
  pending: "Pending",
  approved: "Approved",
  rejected: "Rejected",
};
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "Unable to complete this action";
const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
const short = (id: string) => (id.length > 14 ? `${id.slice(0, 12)}…` : id);

export type StatusFilter = ApprovalStatus | "all";
type RiskFilter = ActionRiskTier | "";

export interface BatchKeyState {
  signature: string;
  key: string;
}

export function batchSelectionSignature(ids: readonly string[]): string {
  return [...ids].sort().join(",");
}

export function nextBatchApproveKey(
  current: BatchKeyState | null,
  ids: readonly string[],
  createKey: () => string = () => crypto.randomUUID(),
): BatchKeyState {
  const signature = batchSelectionSignature(ids);
  if (current && current.signature === signature) return current;
  return { signature, key: createKey() };
}

export function applyResolvedRows(
  rows: readonly WorkspaceApproval[],
  updated: readonly WorkspaceApproval[],
  currentStatus: StatusFilter,
): WorkspaceApproval[] {
  const byId = new Map(updated.map((item) => [item.id, item]));
  if (currentStatus === "pending") {
    return rows.filter((row) => !byId.has(row.id));
  }
  return rows.map((row) => byId.get(row.id) ?? row);
}

export interface ExternalToolApprovalSummary {
  appSlug: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  reason: string | null;
}

export function parseExternalToolApproval(
  row: Pick<WorkspaceApproval, "action" | "input" | "reason">,
): ExternalToolApprovalSummary | null {
  if (row.action !== "workspace.externalTool.invoke") return null;
  if (!row.input || typeof row.input !== "object" || Array.isArray(row.input)) {
    return null;
  }
  const record = row.input as Record<string, unknown>;
  const appSlug =
    typeof record.appSlug === "string" ? record.appSlug.trim() : "";
  const toolName =
    typeof record.toolName === "string" ? record.toolName.trim() : "";
  if (!appSlug || !toolName) return null;
  const rawInput = record.input;
  const toolInput =
    rawInput && typeof rawInput === "object" && !Array.isArray(rawInput)
      ? (rawInput as Record<string, unknown>)
      : {};
  const inputReason =
    typeof record.reason === "string" && record.reason.trim().length > 0
      ? record.reason.trim()
      : null;
  return {
    appSlug,
    toolName,
    toolInput,
    reason: row.reason ?? inputReason,
  };
}

function approvalDisplayLabel(
  row: Pick<WorkspaceApproval, "action" | "input" | "reason">,
): string {
  const externalTool = parseExternalToolApproval(row);
  return externalTool
    ? `External tool: ${externalTool.appSlug} · ${externalTool.toolName}`
    : row.action;
}

function approvalActorLabel(agentId: string): string {
  return agentId.startsWith("personal-ai:") ? "Personal AI" : "Agent";
}

function LiveApprovals({ actions }: { actions: ActionClient }) {
  const canManage = actions.permissions.includes("approval:manage");
  const [status, setStatus] = useState<StatusFilter>("pending");
  const [riskTier, setRiskTier] = useState<RiskFilter>("");
  const [agentFilter, setAgentFilter] = useState("");
  const [rows, setRows] = useState<WorkspaceApproval[]>([]);
  const [nextAfter, setNextAfter] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);

  const [rejecting, setRejecting] = useState<WorkspaceApproval | null>(null);
  const [rejectNote, setRejectNote] = useState("");
  const [rejectError, setRejectError] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState<WorkspaceApproval | null>(null);
  const [editingInput, setEditingInput] = useState(false);
  const [editedInputJson, setEditedInputJson] = useState("");
  const [editApproveNote, setEditApproveNote] = useState("");
  const [editApproveError, setEditApproveError] = useState<string | null>(null);
  const rejectDialog = useRef<HTMLDialogElement>(null);
  const inspectDialog = useRef<HTMLDialogElement>(null);

  const statusRef = useRef<StatusFilter>(status);
  statusRef.current = status;
  const epoch = useRef(0);
  const inspectEpoch = useRef(0);
  const rowKeys = useRef(new Map<string, string>());
  const batchKey = useRef<BatchKeyState | null>(null);

  useEffect(() => {
    batchKey.current = null;
  }, [selected]);

  useEffect(() => {
    void load(undefined, false);
  }, [status, riskTier, agentFilter, refresh]);

  useEffect(() => {
    const dialog = rejectDialog.current;
    if (!dialog) return;
    if (rejecting && !dialog.open) dialog.showModal();
    else if (!rejecting && dialog.open) dialog.close();
  }, [rejecting]);

  useEffect(() => {
    const dialog = inspectDialog.current;
    if (!dialog) return;
    if (inspecting && !dialog.open) dialog.showModal();
    else if (!inspecting && dialog.open) dialog.close();
  }, [inspecting]);

  async function load(after?: string, append = false) {
    const token = ++epoch.current;
    setLoading(true);
    setError("");
    try {
      const trimmedAgent = agentFilter.trim();
      const page = WorkspaceApprovalPage.parse(
        await actions.execute("workspace.approval.list", {
          ...(status !== "all" ? { status } : {}),
          ...(riskTier ? { riskTier } : {}),
          ...(trimmedAgent ? { agentId: trimmedAgent } : {}),
          ...(after ? { after } : {}),
          limit: PAGE,
        }),
      );
      if (token !== epoch.current) return;
      setRows((old) => (append ? [...old, ...page.rows] : page.rows));
      setNextAfter(page.nextAfter);
      if (!append) setSelected(new Set());
    } catch (cause) {
      if (token === epoch.current) setError(errorText(cause));
    } finally {
      if (token === epoch.current) setLoading(false);
    }
  }

  function applyResolved(updated: WorkspaceApproval[]) {
    window.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
    const byId = new Map(updated.map((item) => [item.id, item]));
    setSelected(
      (old) => new Set([...old].filter((id) => !byId.has(id))),
    );
    setRows((old) => applyResolvedRows(old, updated, statusRef.current));
    setInspecting((old) =>
      old && byId.has(old.id) ? byId.get(old.id)! : old,
    );
  }

  async function approveOne(row: WorkspaceApproval) {
    if (loading || pending || !canManage) return;
    setPending(true);
    setError("");
    setNotice("");
    const key = rowKeys.current.get(`approve:${row.id}`) ?? crypto.randomUUID();
    rowKeys.current.set(`approve:${row.id}`, key);
    try {
      const updated = WorkspaceApproval.parse(
        await actions.execute(
          "workspace.approval.approve",
          { id: row.id, expectedVersion: row.version },
          key,
        ),
      );
      rowKeys.current.delete(`approve:${row.id}`);
      applyResolved([updated]);
      setNotice(`Approved ${approvalDisplayLabel(updated)}.`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function confirmReject() {
    if (loading || pending || !canManage || !rejecting) return;
    setPending(true);
    setRejectError(null);
    setNotice("");
    const target = rejecting;
    const key = rowKeys.current.get(`reject:${target.id}`) ?? crypto.randomUUID();
    rowKeys.current.set(`reject:${target.id}`, key);
    const note = rejectNote.trim();
    try {
      const updated = WorkspaceApproval.parse(
        await actions.execute(
          "workspace.approval.reject",
          {
            id: target.id,
            expectedVersion: target.version,
            ...(note ? { note } : {}),
          },
          key,
        ),
      );
      rowKeys.current.delete(`reject:${target.id}`);
      applyResolved([updated]);
      setRejecting(null);
      setRejectNote("");
      setRejectError(null);
      setNotice(`Rejected ${approvalDisplayLabel(updated)}.`);
    } catch (cause) {
      setRejectError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function approveSelected() {
    const ids = [...selected].sort();
    if (loading || pending || !canManage || !ids.length) return;
    setError("");
    setNotice("");
    if (ids.length > MAX_BATCH_APPROVE) {
      batchKey.current = null;
      setError(
        `Select at most ${MAX_BATCH_APPROVE} approvals at once (${ids.length} selected).`,
      );
      return;
    }
    setPending(true);
    const activeBatch = nextBatchApproveKey(batchKey.current, ids);
    batchKey.current = activeBatch;
    try {
      const result = BatchApproveWorkspaceApprovalsResult.parse(
        await actions.execute(
          "workspace.approval.batchApprove",
          { ids },
          activeBatch.key,
        ),
      );
      if (result.approvedCount > 0 || result.failedCount === ids.length) {
        batchKey.current = null;
      }
      const succeeded = result.results
        .filter((item): item is Extract<typeof item, { ok: true }> => item.ok)
        .map((item) => item.approval);
      const failures = result.results.filter(
        (item): item is Extract<typeof item, { ok: false }> => !item.ok,
      );
      if (succeeded.length) applyResolved(succeeded);
      if (failures.length) {
        setError(
          `${failures.length} item(s) could not be approved: ${failures.map((f) => f.message).join("; ")}`,
        );
      }
      if (succeeded.length) {
        setNotice(
          `Approved ${succeeded.length} ${succeeded.length === 1 ? "action" : "actions"}.`,
        );
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function approveEdited() {
    if (loading || pending || !canManage || !inspecting) return;
    setEditApproveError(null);
    let parsedInput: unknown;
    try {
      parsedInput = JSON.parse(editedInputJson);
    } catch {
      setEditApproveError("Input must be valid JSON.");
      return;
    }
    setPending(true);
    setError("");
    setNotice("");
    const target = inspecting;
    const key =
      rowKeys.current.get(`approve:${target.id}`) ?? crypto.randomUUID();
    rowKeys.current.set(`approve:${target.id}`, key);
    const note = editApproveNote.trim();
    try {
      const updated = WorkspaceApproval.parse(
        await actions.execute(
          "workspace.approval.approve",
          {
            id: target.id,
            expectedVersion: target.version,
            input: parsedInput,
            ...(note ? { note } : {}),
          },
          key,
        ),
      );
      rowKeys.current.delete(`approve:${target.id}`);
      applyResolved([updated]);
      setEditingInput(false);
      setEditApproveNote("");
      setEditApproveError(null);
      setNotice(`Approved ${approvalDisplayLabel(updated)} with edited input.`);
    } catch (cause) {
      setEditApproveError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function openDetails(row: WorkspaceApproval) {
    if (loading || pending) return;
    const token = ++inspectEpoch.current;
    setEditingInput(false);
    setEditApproveNote("");
    setEditApproveError(null);
    setEditedInputJson(JSON.stringify(row.input, null, 2));
    setInspecting(row);
    try {
      const fresh = WorkspaceApproval.parse(
        await actions.execute("workspace.approval.get", { id: row.id }),
      );
      if (inspectEpoch.current !== token) return;
      setEditedInputJson(JSON.stringify(fresh.input, null, 2));
      setInspecting(fresh);
    } catch {
      if (inspectEpoch.current !== token) return;
      // Keep the already loaded row visible if refresh fails.
    }
  }

  function closeDetails() {
    inspectEpoch.current += 1;
    setEditingInput(false);
    setEditApproveError(null);
    setEditApproveNote("");
    setInspecting(null);
  }

  const pendingRows = rows.filter((row) => row.status === "pending");
  const hasFilters = Boolean(riskTier || agentFilter.trim());
  const allPendingSelected =
    pendingRows.length > 0 && pendingRows.every((row) => selected.has(row.id));

  return (
    <section className="approval-inbox" aria-label="Approvals inbox">
      <div className="notification-toolbar">
        <div>
          <h2>Agent action approvals</h2>
          <p>
            Review and approve external actions requested by your agents before
            they execute.
          </p>
        </div>
        <button
          className="quiet"
          type="button"
          disabled={loading || pending}
          onClick={() => {
            setNotice("");
            setRefresh((value) => value + 1);
          }}
        >
          Refresh
        </button>
      </div>

      <div className="view-tabs" role="tablist" aria-label="Approval status">
        {(
          [
            ["pending", "Pending"],
            ["approved", "Approved"],
            ["rejected", "Rejected"],
            ["all", "All"],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            role="tab"
            className={`view-tab${status === value ? " active" : ""}`}
            aria-selected={status === value}
            disabled={pending}
            onClick={() => {
              setNotice("");
              setStatus(value);
            }}
          >
            {label}
          </button>
        ))}
      </div>

      <div className="notification-filters approval-filters">
        <label>
          Risk tier
          <select
            value={riskTier}
            disabled={pending}
            onChange={(event) => setRiskTier(event.target.value as RiskFilter)}
          >
            <option value="">All tiers</option>
            <option value="external_effect">External effect</option>
            <option value="admin">Admin</option>
            <option value="internal_write">Internal write</option>
            <option value="read">Read</option>
          </select>
        </label>
        <label>
          Agent ID
          <input
            type="search"
            value={agentFilter}
            placeholder="Filter by agent ID"
            disabled={pending}
            onChange={(event) => setAgentFilter(event.target.value)}
          />
        </label>
        {canManage && pendingRows.length > 0 && (
          <div className="notification-bulk">
            <label className="approval-select-all">
              <input
                type="checkbox"
                checked={allPendingSelected}
                disabled={loading || pending}
                onChange={(event) =>
                  setSelected(
                    event.target.checked
                      ? new Set(pendingRows.map((row) => row.id))
                      : new Set(),
                  )
                }
              />
              Select all pending
            </label>
            {selected.size > 0 && (
              <button
                type="button"
                className="primary"
                disabled={loading || pending}
                onClick={() => void approveSelected()}
              >
                Approve selected ({selected.size})
              </button>
            )}
          </div>
        )}
      </div>

      {notice && (
        <p role="status" className="record-caption">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {!loading &&
        rows.length === 0 &&
        (status === "pending" && !hasFilters ? (
          <div className="empty-state">
            <CheckCircle size={20} aria-hidden />
            <h3>No pending approvals in this workspace</h3>
            <p>
              When an agent tries an action its autonomy policy marks for
              review, it pauses here until an owner approves or rejects it.
            </p>
            <a className="button-link" href="/agents">
              Review agent policies
            </a>
          </div>
        ) : (
          <div className="empty-state">
            <CheckCircle size={20} aria-hidden />
            <h3>No approvals match these filters.</h3>
            <p>Choose another status or clear the tier and agent filters.</p>
          </div>
        ))}

      <ul className="notification-list" aria-label="Approval requests">
        {rows.map((row) => {
          const externalTool = parseExternalToolApproval(row);
          const effectiveReason = externalTool ? externalTool.reason : row.reason;
          const displayLabel = approvalDisplayLabel(row);
          return (
            <li
              key={row.id}
              className={`notification-row approval-row${row.status !== "pending" ? " done" : ""}`}
            >
              {canManage && row.status === "pending" && (
                <input
                  type="checkbox"
                  aria-label={`Select ${displayLabel} (${short(row.id)})`}
                  checked={selected.has(row.id)}
                  disabled={loading || pending}
                  onChange={(event) =>
                    setSelected((old) => {
                      const next = new Set(old);
                      if (event.target.checked) next.add(row.id);
                      else next.delete(row.id);
                      return next;
                    })
                  }
                />
              )}
              <div className="notification-copy approval-copy">
                <div className="approval-header">
                  {externalTool ? (
                    <span className="label-chip label-blue">
                      External tool: {externalTool.appSlug} ·{" "}
                      {externalTool.toolName}
                    </span>
                  ) : (
                    <code>{row.action}</code>
                  )}
                  <span className={`approval-tier tier-${row.riskTier}`}>
                    {RISK_LABELS[row.riskTier]}
                  </span>
                  <span className={`approval-status status-${row.status}`}>
                    {STATUS_LABELS[row.status]}
                  </span>
                  {row.originalInput != null && (
                    <span className="approval-status">Edited</span>
                  )}
                </div>
                <span className="approval-meta">
                  {approvalActorLabel(row.agentId)}{" "}
                  <strong>{row.agentId}</strong>
                  {row.runId ? ` · run ${short(row.runId)}` : ""}
                  {" · "}
                  {when(row.requestedAt)}
                </span>
                {effectiveReason && (
                  <span className="approval-reason">
                    Reason: {effectiveReason}
                  </span>
                )}
                {row.resolvedBy && (
                  <small>
                    {STATUS_LABELS[row.status]} by {row.resolvedBy}
                    {row.resolvedAt ? ` on ${when(row.resolvedAt)}` : ""}
                    {row.resolutionNote ? ` — "${row.resolutionNote}"` : ""}
                    {row.executionReceiptKey
                      ? ` · receipt ${row.executionReceiptKey}`
                      : ""}
                  </small>
                )}
                <details className="approval-payload">
                  <summary>
                    {externalTool ? "Inspect tool input" : "Inspect input"}
                  </summary>
                  <pre>
                    {JSON.stringify(
                      externalTool ? externalTool.toolInput : row.input,
                      null,
                      2,
                    )}
                  </pre>
                </details>
              </div>
              <div className="approval-actions">
                <button
                  type="button"
                  disabled={loading || pending}
                  onClick={() => void openDetails(row)}
                >
                  Details
                </button>
                {canManage && row.status === "pending" && (
                  <>
                    <button
                      type="button"
                      className="primary"
                      disabled={loading || pending}
                      onClick={() => void approveOne(row)}
                    >
                      Approve
                    </button>
                    <button
                      className="danger"
                      type="button"
                      disabled={loading || pending}
                      onClick={() => {
                        setRejectNote("");
                        setRejectError(null);
                        setRejecting(row);
                      }}
                    >
                      Reject
                    </button>
                  </>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {nextAfter && (
        <button
          type="button"
          disabled={loading || pending}
          onClick={() => void load(nextAfter, true)}
        >
          Load more
        </button>
      )}

      <WorkspaceDialog
        ref={rejectDialog}
        aria-labelledby="reject-approval-title"
        aria-busy={pending}
        onClose={() => {
          setRejecting(null);
          setRejectNote("");
          setRejectError(null);
        }}
      >
        {rejecting &&
          (() => {
            const rejectExternalTool = parseExternalToolApproval(rejecting);
            return (
              <div className="approval-dialog">
                <h2 id="reject-approval-title">
                  Reject {approvalDisplayLabel(rejecting)}
                </h2>
                <p className="record-caption">
                  {approvalActorLabel(rejecting.agentId)}{" "}
                  <strong>{rejecting.agentId}</strong> requested{" "}
                  {rejectExternalTool ? (
                    <>
                      external tool{" "}
                      <code>
                        {rejectExternalTool.appSlug} ·{" "}
                        {rejectExternalTool.toolName}
                      </code>
                    </>
                  ) : (
                    <code>{rejecting.action}</code>
                  )}
                  . Rejecting prevents execution.
                </p>
            {rejectError && (
              <p role="alert" className="error">
                {rejectError}
              </p>
            )}
            <label>
              Rejection note (optional)
              <textarea
                rows={3}
                maxLength={500}
                value={rejectNote}
                placeholder="Explain why this action was declined"
                onChange={(event) => setRejectNote(event.target.value)}
              />
            </label>
            <div className="approval-dialog-actions">
              <button
                className="quiet"
                type="button"
                disabled={pending}
                onClick={() => {
                  setRejecting(null);
                  setRejectNote("");
                  setRejectError(null);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className="danger primary"
                disabled={pending}
                onClick={() => void confirmReject()}
              >
                Confirm reject
              </button>
            </div>
          </div>
            );
          })()}
      </WorkspaceDialog>

      <WorkspaceDialog
        ref={inspectDialog}
        aria-labelledby="inspect-approval-title"
        onClose={closeDetails}
      >
        {inspecting &&
          (() => {
            const inspectExternalTool = parseExternalToolApproval(inspecting);
            const inspectReason = inspectExternalTool
              ? inspectExternalTool.reason
              : inspecting.reason;
            return (
              <div className="approval-dialog">
                <h2 id="inspect-approval-title">Approval details</h2>
                {inspectExternalTool && (
                  <div className="approval-header">
                    <span className="label-chip label-blue">
                      External tool: {inspectExternalTool.appSlug} ·{" "}
                      {inspectExternalTool.toolName}
                    </span>
                  </div>
                )}
                <dl className="approval-details-grid">
                  <dt>ID</dt>
                  <dd>
                    <code>{inspecting.id}</code>
                  </dd>
                  <dt>Action</dt>
                  <dd>
                    <code>{inspecting.action}</code>
                  </dd>
                  {inspectExternalTool && (
                    <>
                      <dt>External app</dt>
                      <dd>
                        <code>{inspectExternalTool.appSlug}</code>
                      </dd>
                      <dt>Tool</dt>
                      <dd>
                        <code>{inspectExternalTool.toolName}</code>
                      </dd>
                    </>
                  )}
                  <dt>Risk tier</dt>
                  <dd>{RISK_LABELS[inspecting.riskTier]}</dd>
                  <dt>Status</dt>
                  <dd>{STATUS_LABELS[inspecting.status]}</dd>
                  <dt>{approvalActorLabel(inspecting.agentId)}</dt>
                  <dd>
                    <code>{inspecting.agentId}</code>
                  </dd>
                  <dt>Run</dt>
                  <dd>
                    {inspecting.runId ? <code>{inspecting.runId}</code> : "None"}
                  </dd>
                  <dt>Requested</dt>
                  <dd>{when(inspecting.requestedAt)}</dd>
                  <dt>Reason</dt>
                  <dd>{inspectReason ?? "None"}</dd>
                  <dt>Resolved by</dt>
                  <dd>{inspecting.resolvedBy ?? "Pending"}</dd>
                  <dt>Resolution note</dt>
                  <dd>{inspecting.resolutionNote ?? "None"}</dd>
                  <dt>Receipt key</dt>
                  <dd>
                    {inspecting.executionReceiptKey ? (
                      <code>{inspecting.executionReceiptKey}</code>
                    ) : (
                      "None"
                    )}
                  </dd>
                </dl>
                <div className="approval-payload">
                  <strong>
                    {inspectExternalTool
                      ? inspecting.originalInput != null
                        ? "Executed tool input (edited)"
                        : "Tool input"
                      : inspecting.originalInput != null
                        ? "Executed input (edited)"
                        : "Validated input"}
                  </strong>
                  <pre>
                    {JSON.stringify(
                      inspectExternalTool
                        ? inspectExternalTool.toolInput
                        : inspecting.input,
                      null,
                      2,
                    )}
                  </pre>
                </div>
            {inspecting.originalInput != null && (
              <div className="approval-payload">
                <strong>Original agent input</strong>
                <pre>{JSON.stringify(inspecting.originalInput, null, 2)}</pre>
              </div>
            )}
            {canManage && inspecting.status === "pending" && (
              <div className="approval-payload">
                {!editingInput ? (
                  <div className="approval-dialog-actions">
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => {
                        setEditedInputJson(
                          JSON.stringify(inspecting.input, null, 2),
                        );
                        setEditApproveError(null);
                        setEditingInput(true);
                      }}
                    >
                      Edit input before approving
                    </button>
                  </div>
                ) : (
                  <div className="approval-dialog">
                    {editApproveError && (
                      <p role="alert" className="error">
                        {editApproveError}
                      </p>
                    )}
                    <label>
                      Edited action input (JSON)
                      <textarea
                        rows={8}
                        value={editedInputJson}
                        disabled={pending}
                        onChange={(event) =>
                          setEditedInputJson(event.target.value)
                        }
                      />
                    </label>
                    <label>
                      Approval note (optional)
                      <textarea
                        rows={2}
                        maxLength={500}
                        value={editApproveNote}
                        disabled={pending}
                        placeholder="Summarize why the input was edited"
                        onChange={(event) =>
                          setEditApproveNote(event.target.value)
                        }
                      />
                    </label>
                    <div className="approval-dialog-actions">
                      <button
                        type="button"
                        className="quiet"
                        disabled={pending}
                        onClick={() => {
                          setEditingInput(false);
                          setEditApproveError(null);
                        }}
                      >
                        Cancel edit
                      </button>
                      <button
                        type="button"
                        className="primary"
                        disabled={pending}
                        onClick={() => void approveEdited()}
                      >
                        {pending ? "Approving…" : "Approve with edited input"}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
            </div>
            );
          })()}
      </WorkspaceDialog>
    </section>
  );
}

export function ApprovalsPage({ actions }: ModulePageProps) {
  return (
    <section className="notifications-page" aria-labelledby="approvals-title">
      <h1 id="approvals-title">Approvals</h1>
      {!actions ? (
        <div className="empty-state">
          <CheckCircle size={20} aria-hidden />
          <h3>Agent action approvals</h3>
          <p>Sign in to a configured workspace to review agent approvals.</p>
        </div>
      ) : !actions.permissions.includes("approval:read") ? (
        <div className="empty-state">
          <CheckCircle size={20} aria-hidden />
          <h3>Agent action approvals</h3>
          <p>Only workspace owners can review and resolve agent approvals.</p>
        </div>
      ) : (
        <LiveApprovals actions={actions} />
      )}
    </section>
  );
}

export const webModule: WebModule = {
  manifest: approvalsManifest,
  title: "Approvals",
  description: "Review and resolve pending agent action approvals.",
  viewLabel: "Inbox",
  icon: CheckCircle,
  component: ApprovalsPage,
  badge: {
    label: "pending approvals",
    permission: "approval:read",
    async count(actions) {
      const value = WorkspaceApprovalPendingCount.parse(
        await actions.execute("workspace.approval.count", { limit: 99 }),
      );
      return { value: value.pending, more: value.more };
    },
  },
};
