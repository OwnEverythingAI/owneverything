import "./approvals.css";
import { Fragment, useEffect, useRef, useState } from "react";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { FunnelSimple } from "@phosphor-icons/react/FunnelSimple";
import { Hourglass } from "@phosphor-icons/react/Hourglass";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { SlackLogo } from "@phosphor-icons/react/SlackLogo";
import { Tray } from "@phosphor-icons/react/Tray";
import { XCircle } from "@phosphor-icons/react/XCircle";
import {
  BatchApproveWorkspaceApprovalsResult,
  BatchRejectWorkspaceApprovalsResult,
  PLUGIN_API_VERSION,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceApprovalPendingCount,
  WorkspaceMember,
  type ActionRiskTier,
  type ApprovalStatus,
  type PluginManifest,
  type RequesterKind,
} from "@owneverything/contracts";
import {
  BADGE_REFRESH_EVENT,
  errorText,
  formatDateTime,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import { Avatar } from "@owneverything/ui";
import { SlackApprovalSettings } from "./approvals-slack.tsx";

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
const short = (id: string) => (id.length > 14 ? `${id.slice(0, 12)}…` : id);

export type StatusFilter = ApprovalStatus | "all";
type RiskFilter = ActionRiskTier | "";
type RequesterKindFilter = RequesterKind | "";

const REQUESTER_LABELS: Record<RequesterKind, string> = {
  user: "User",
  personal_ai: "Personal AI",
  automation: "Automation",
  agent: "Agent",
};

export function approvalRequesterLabel(
  row: Pick<WorkspaceApproval, "agentId" | "requesterKind">,
): string {
  if (row.requesterKind) return REQUESTER_LABELS[row.requesterKind];
  if (row.agentId.startsWith("personal-ai:")) return "Personal AI";
  if (row.agentId.startsWith("user:")) return "User";
  return row.agentId.startsWith("automation:") ? "Automation" : "Agent";
}

export function buildBatchApproveInput(
  items: readonly WorkspaceApproval[],
  note?: string,
) {
  const ids = items.map((item) => item.id).sort();
  const expectedVersions: Record<string, number> = {};
  const expectedContentVersions: Record<string, number> = {};
  for (const item of items) {
    expectedVersions[item.id] = item.version;
    expectedContentVersions[item.id] = item.contentVersion ?? 1;
  }
  const trimmed = note?.trim();
  return {
    ids,
    expectedVersions,
    expectedContentVersions,
    ...(trimmed ? { note: trimmed } : {}),
  };
}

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



const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max)}…` : text;

/**
 * One line of a request's input for the list: every top-level key, each with
 * its value cut short. Input can come from a third party's event payload, so
 * one long value must not push the other keys out of view. The review panel
 * shows all of it.
 */
export function inputPreview(
  row: Pick<WorkspaceApproval, "action" | "input" | "reason">,
): string {
  const input = parseExternalToolApproval(row)?.toolInput ?? row.input;
  if (!input || typeof input !== "object" || Array.isArray(input))
    return clip(JSON.stringify(input) ?? "", 160);
  return Object.entries(input as Record<string, unknown>)
    .map(
      ([key, value]) =>
        `${clip(key, 40)}: ${clip(JSON.stringify(value) ?? "null", 32)}`,
    )
    .join(", ");
}

const VIEWS = [
  ["pending", "Pending", "Pending approvals", Hourglass],
  ["approved", "Approved", "Approved", CheckCircle],
  ["rejected", "Rejected", "Rejected", XCircle],
  ["all", "All", "All approvals", Tray],
] as const;
const TIER_TONE: Record<ActionRiskTier, string> = {
  read: "",
  internal_write: "",
  external_effect: " warn",
  admin: " warn",
};
const STATUS_TONE: Record<ApprovalStatus, string> = {
  pending: "",
  approved: " success",
  rejected: " danger",
};

async function countPending(actions: ActionClient) {
  const value = WorkspaceApprovalPendingCount.parse(
    await actions.execute("workspace.approval.count", { limit: 99 }),
  );
  return { value: value.pending, more: value.more };
}

/**
 * What the requested action says approving will do (ADR 0080): the record, a
 * few facts and the start of any text that leaves the workspace. Everything
 * is rendered as plain text.
 */
function ApprovalSummaryView({
  summary,
  records,
}: {
  summary: NonNullable<WorkspaceApproval["summary"]>;
  records: ModulePageProps["records"];
}) {
  const record = summary.record;
  return (
    <section className="approvals-payload" aria-label="What approving will do">
      <h3>What approving will do</h3>
      {summary.warning && (
        <p className="notice warn" role="note">
          {summary.warning}
        </p>
      )}
      <dl className="record-properties">
        {summary.fields.map((field) => (
          <Fragment key={field.label}>
            <dt>{field.label}</dt>
            <dd>{field.value}</dd>
          </Fragment>
        ))}
      </dl>
      {summary.excerpt !== null && (
        <>
          <pre tabIndex={0} className="approvals-excerpt">
            {summary.excerpt}
          </pre>
          {summary.excerptCut && (
            <p className="record-caption">
              This is the start of the text. Open the record to read all of it.
            </p>
          )}
        </>
      )}
      {record &&
        (records ? (
          <button
            type="button"
            className="quiet"
            onClick={() => records.open(record)}
          >
            Open the {record.type}
          </button>
        ) : (
          <a
            className="text-link"
            href={`/${record.module}/${record.type}/${record.id}`}
          >
            Open the {record.type}
          </a>
        ))}
    </section>
  );
}

/** The settings view beside the request lists: linking Slack (ADR 0063). */
const SLACK_VIEW = "slack";

export function batchApprovalMissingRequiredPreview(
  items: readonly WorkspaceApproval[],
  failedIds: ReadonlySet<string> = new Set(),
): boolean {
  return items.some(
    (item) =>
      failedIds.has(item.id) || (item.externalSend === true && !item.renderedPreview),
  );
}

function LiveApprovals({
  actions,
  viewState,
  navigation,
  records,
  confirm,
  Dialog = "dialog",
}: ModulePageProps & { actions: ActionClient }) {
  const canManage = actions.permissions.includes("approval:manage");
  const [localView, setLocalView] = useState<unknown>("pending");
  const requested = viewState ? viewState.value["view"] : localView;
  const slackView = requested === SLACK_VIEW;
  const [status, , title] =
    VIEWS.find(([value]) => value === requested) ?? VIEWS[0];
  const [riskTier, setRiskTier] = useState<RiskFilter>("");
  const [requesterKindFilter, setRequesterKindFilter] =
    useState<RequesterKindFilter>("");
  const [batchFilter, setBatchFilter] = useState("");
  const batchIdFilter = batchFilter.trim();
  const [batches, setBatches] = useState<
    Array<{ id: string; label: string | null }>
  >([]);
  const [agentFilter, setAgentFilter] = useState("");
  const agentId = agentFilter.trim();
  // The list action matches one exact agent ID, so the field suggests the IDs seen so far.
  const [agents, setAgents] = useState<string[]>([]);
  const [rows, setRows] = useState<WorkspaceApproval[]>([]);
  const [nextAfter, setNextAfter] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [batchReviewOpen, setBatchReviewOpen] = useState(false);
  const [batchPreviewFailedIds, setBatchPreviewFailedIds] = useState<
    ReadonlySet<string>
  >(new Set());
  const [batchReviewLoading, setBatchReviewLoading] = useState(false);
  const [batchReviewItems, setBatchReviewItems] = useState<
    WorkspaceApproval[]
  >([]);
  const [batchNote, setBatchNote] = useState("");
  const [batchDialogError, setBatchDialogError] = useState<string | null>(null);
  const batchDialog = useRef<HTMLDialogElement>(null);
  // Whether the opened request was read again, and whether the reviewer said
  // they checked it another way when what it will do could not be shown.
  const [details, setDetails] = useState<"loading" | "loaded" | "failed">(
    "loading",
  );
  const [acknowledged, setAcknowledged] = useState(false);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [refresh, setRefresh] = useState(0);
  const [pendingCount, setPendingCount] = useState<{
    value: number;
    more: boolean;
  } | null>(null);
  // A resolved request carries the resolver's ID only; this gives it a name.
  const [memberNames, setMemberNames] = useState<Map<string, string>>(
    () => new Map(),
  );

  const [inspecting, setInspecting] = useState<WorkspaceApproval | null>(null);
  const [mode, setMode] = useState<"review" | "edit" | "reject">("review");
  // The form a cancel came back from, so focus returns to the button that opened it.
  const [cancelled, setCancelled] = useState<"edit" | "reject" | null>(null);
  const [editedInputJson, setEditedInputJson] = useState("");
  const [note, setNote] = useState("");
  const [dialogError, setDialogError] = useState<string | null>(null);
  const detailDialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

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
  }, [status, riskTier, requesterKindFilter, batchIdFilter, agentId, refresh]);

  useEffect(() => {
    let live = true;
    const count = () =>
      void countPending(actions)
        .then((value) => {
          if (live) setPendingCount(value);
        })
        .catch(() => undefined);
    count();
    window.addEventListener(BADGE_REFRESH_EVENT, count);
    return () => {
      live = false;
      window.removeEventListener(BADGE_REFRESH_EVENT, count);
    };
  }, [actions, refresh]);

  useEffect(() => {
    if (!actions.permissions.includes("member:read")) return;
    let live = true;
    void (async () => {
      const names = new Map<string, string>();
      let after: string | undefined;
      for (;;) {
        const batch = WorkspaceMember.array().parse(
          await actions.execute("workspace.member.list", {
            limit: 100,
            ...(after ? { after } : {}),
          }),
        );
        for (const member of batch) names.set(member.id, member.name);
        if (batch.length < 100) break;
        after = batch.at(-1)!.id;
      }
      if (live) setMemberNames(names);
    })().catch(() => undefined);
    return () => {
      live = false;
    };
  }, [actions]);

  useEffect(() => {
    const dialog = detailDialog.current;
    if (!dialog) return;
    if (inspecting && !dialog.open) dialog.showModal();
    else if (!inspecting && dialog.open) dialog.close();
  }, [inspecting]);

  useEffect(() => {
    const dialog = batchDialog.current;
    if (!dialog) return;
    if (batchReviewOpen && !dialog.open) dialog.showModal();
    else if (!batchReviewOpen && dialog.open) dialog.close();
  }, [batchReviewOpen]);

  async function load(after?: string, append = false) {
    const token = ++epoch.current;
    setLoading(true);
    setError("");
    try {
      const page = WorkspaceApprovalPage.parse(
        await actions.execute("workspace.approval.list", {
          ...(status !== "all" ? { status } : {}),
          ...(riskTier ? { riskTier } : {}),
          ...(requesterKindFilter ? { requesterKind: requesterKindFilter } : {}),
          ...(batchIdFilter ? { batchId: batchIdFilter } : {}),
          ...(agentId ? { agentId } : {}),
          ...(after ? { after } : {}),
          limit: PAGE,
        }),
      );
      if (token !== epoch.current) return;
      setRows((old) => (append ? [...old, ...page.rows] : page.rows));
      setNextAfter(page.nextAfter);
      setAgents((old) =>
        [...new Set([...old, ...page.rows.map((row) => row.agentId)])].sort(),
      );
      setBatches((old) => {
        const seen = new Map(old.map((b) => [b.id, b.label]));
        for (const row of page.rows) {
          if (row.batchId) seen.set(row.batchId, row.batchLabel ?? null);
        }
        return [...seen.entries()].map(([id, label]) => ({ id, label }));
      });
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
  }

  /** Save pending draft edits without approving yet (re-fingerprints and bumps contentVersion). */
  async function saveDraftEdits() {
    const target = inspecting;
    if (loading || pending || !canManage || !target) return;
    setDialogError(null);
    let parsedInput: unknown;
    try {
      parsedInput = JSON.parse(editedInputJson);
    } catch {
      setDialogError("Input must be valid JSON.");
      return;
    }
    setPending(true);
    setError("");
    setNotice("");
    const trimmed = note.trim();
    try {
      const updated = WorkspaceApproval.parse(
        await actions.execute(
          "workspace.approval.edit",
          {
            id: target.id,
            expectedVersion: target.version,
            input: parsedInput,
            ...(trimmed ? { note: trimmed } : {}),
          },
          crypto.randomUUID(),
        ),
      );
      const nextRow: WorkspaceApproval = {
        ...updated,
        ...(updated.summary === undefined &&
        updated.summaryUnavailable === undefined &&
        target.summary !== undefined
          ? { summary: target.summary }
          : {}),
        ...(updated.renderedPreview === undefined &&
        target.renderedPreview !== undefined
          ? { renderedPreview: target.renderedPreview }
          : {}),
      };
      setRows((old) => old.map((r) => (r.id === nextRow.id ? nextRow : r)));
      setInspecting(nextRow);
      setEditedInputJson(JSON.stringify(nextRow.input, null, 2));
      setMode("review");
      setNote("");
      setNotice(
        `Saved draft edit (v${nextRow.contentVersion ?? 1}) for ${approvalDisplayLabel(nextRow)}.`,
      );
    } catch (cause) {
      setDialogError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  /** Approve the request in the review panel, as requested or with edited input. */
  async function approve(edited: boolean) {
    const target = inspecting;
    if (loading || pending || !canManage || !target) return;
    setDialogError(null);
    let parsedInput: unknown;
    if (edited) {
      try {
        parsedInput = JSON.parse(editedInputJson);
      } catch {
        setDialogError("Input must be valid JSON.");
        return;
      }
    }
    setPending(true);
    setError("");
    setNotice("");
    const key =
      rowKeys.current.get(`approve:${target.id}`) ?? crypto.randomUUID();
    rowKeys.current.set(`approve:${target.id}`, key);
    const trimmed = note.trim();
    try {
      const updated = WorkspaceApproval.parse(
        await actions.execute(
          "workspace.approval.approve",
          {
            id: target.id,
            expectedVersion: target.version,
            ...(edited
              ? { input: parsedInput, ...(trimmed ? { note: trimmed } : {}) }
              : {}),
          },
          key,
        ),
      );
      rowKeys.current.delete(`approve:${target.id}`);
      applyResolved([updated]);
      closeDetails();
      setNotice(
        `Approved ${approvalDisplayLabel(updated)}${edited ? " with edited input" : ""}.`,
      );
    } catch (cause) {
      setDialogError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function confirmReject() {
    const target = inspecting;
    if (loading || pending || !canManage || !target) return;
    setPending(true);
    setDialogError(null);
    setNotice("");
    const key = rowKeys.current.get(`reject:${target.id}`) ?? crypto.randomUUID();
    rowKeys.current.set(`reject:${target.id}`, key);
    const trimmed = note.trim();
    try {
      const updated = WorkspaceApproval.parse(
        await actions.execute(
          "workspace.approval.reject",
          {
            id: target.id,
            expectedVersion: target.version,
            ...(trimmed ? { note: trimmed } : {}),
          },
          key,
        ),
      );
      rowKeys.current.delete(`reject:${target.id}`);
      applyResolved([updated]);
      closeDetails();
      setNotice(`Rejected ${approvalDisplayLabel(updated)}.`);
    } catch (cause) {
      setDialogError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function openBatchReview() {
    const ids = [...selected].sort();
    if (loading || pending || !canManage || !ids.length) return;
    setError("");
    setNotice("");
    setBatchDialogError(null);
    if (ids.length > MAX_BATCH_APPROVE) {
      batchKey.current = null;
      setError(
        `Select at most ${MAX_BATCH_APPROVE} approvals at once (${ids.length} selected).`,
      );
      return;
    }
    const selectedRows = rows.filter((row) => selected.has(row.id));
    setBatchReviewItems(selectedRows);
    setBatchPreviewFailedIds(new Set());
    setBatchDialogError(null);
    setBatchNote("");
    setBatchReviewOpen(true);
    setBatchReviewLoading(true);
    try {
      const failedIds = new Set<string>();
      const detailed = await Promise.all(
        selectedRows.map(async (row) => {
          if (row.renderedPreview) return row;
          try {
            const loaded = WorkspaceApproval.parse(
              await actions.execute("workspace.approval.get", { id: row.id }),
            );
            if (loaded.externalSend && !loaded.renderedPreview) {
              failedIds.add(row.id);
            }
            return loaded;
          } catch {
            failedIds.add(row.id);
            return row;
          }
        }),
      );
      setBatchPreviewFailedIds(failedIds);
      setBatchReviewItems(detailed);
    } finally {
      setBatchReviewLoading(false);
    }
  }

  async function approveSelected() {
    const items = batchReviewItems.length
      ? batchReviewItems
      : rows.filter((row) => selected.has(row.id));
    const ids = items.map((item) => item.id).sort();
    if (loading || pending || !canManage || !ids.length) return;
    const missingRequiredPreview = batchApprovalMissingRequiredPreview(
      items,
      batchPreviewFailedIds,
    );
    if (missingRequiredPreview) {
      setBatchDialogError(
        "Rendered preview could not be loaded for one or more external send approvals. Open individually or retry before approving.",
      );
      return;
    }
    setError("");
    setNotice("");
    setBatchDialogError(null);
    if (ids.length > MAX_BATCH_APPROVE) {
      batchKey.current = null;
      setBatchDialogError(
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
          buildBatchApproveInput(items, batchNote),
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
          `${failures.length} ${failures.length === 1 ? "request" : "requests"} could not be approved: ${failures.map((f) => f.message).join("; ")}`,
        );
      }
      if (succeeded.length) {
        setNotice(
          `Approved ${succeeded.length} ${succeeded.length === 1 ? "action" : "actions"}.`,
        );
      }
      setBatchReviewOpen(false);
    } catch (cause) {
      setBatchDialogError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function rejectSelected() {
    const items = rows.filter((row) => selected.has(row.id));
    const ids = items.map((item) => item.id).sort();
    if (loading || pending || !canManage || !ids.length) return;
    setError("");
    setNotice("");
    if (ids.length > MAX_BATCH_APPROVE) {
      setError(
        `Select at most ${MAX_BATCH_APPROVE} approvals at once (${ids.length} selected).`,
      );
      return;
    }
    setPending(true);
    try {
      const expectedVersions = Object.fromEntries(
        items.map((item) => [item.id, item.version]),
      );
      const result = BatchRejectWorkspaceApprovalsResult.parse(
        await actions.execute(
          "workspace.approval.batchReject",
          { ids, expectedVersions },
          crypto.randomUUID(),
        ),
      );
      const succeeded = result.results
        .filter((item): item is Extract<typeof item, { ok: true }> => item.ok)
        .map((item) => item.approval);
      const failures = result.results.filter(
        (item): item is Extract<typeof item, { ok: false }> => !item.ok,
      );
      if (succeeded.length) applyResolved(succeeded);
      if (failures.length) {
        setError(
          `${failures.length} ${failures.length === 1 ? "request" : "requests"} could not be rejected: ${failures.map((f) => f.message).join("; ")}`,
        );
      }
      if (succeeded.length) {
        setNotice(
          `Rejected ${succeeded.length} ${succeeded.length === 1 ? "action" : "actions"}.`,
        );
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function openDetails(row: WorkspaceApproval) {
    if (loading || pending) return;
    const token = ++inspectEpoch.current;
    setMode("review");
    setCancelled(null);
    setNote("");
    setDialogError(null);
    setEditedInputJson(JSON.stringify(row.input, null, 2));
    setInspecting(row);
    setDetails("loading");
    setAcknowledged(false);
    try {
      const fresh = WorkspaceApproval.parse(
        await actions.execute("workspace.approval.get", { id: row.id }),
      );
      if (inspectEpoch.current !== token) return;
      setEditedInputJson(JSON.stringify(fresh.input, null, 2));
      setInspecting(fresh);
      setDetails("loaded");
    } catch {
      if (inspectEpoch.current !== token) return;
      // Keep the already loaded row visible, and say that it is all there is.
      setDetails("failed");
    }
  }

  function closeDetails() {
    inspectEpoch.current += 1;
    setMode("review");
    setCancelled(null);
    setDialogError(null);
    setNote("");
    setInspecting(null);
  }

  function cancelForm() {
    if (mode !== "review") setCancelled(mode);
    setMode("review");
    setDialogError(null);
  }

  function show(view: StatusFilter | typeof SLACK_VIEW) {
    setNotice("");
    if (viewState) viewState.replace(view === "pending" ? {} : { view });
    else setLocalView(view);
    navigation?.close();
  }

  const pendingRows = rows.filter((row) => row.status === "pending");
  const hasFilters = Boolean(
    riskTier || requesterKindFilter || batchIdFilter || agentId,
  );
  // Every row of the Pending view is pending, so the column would only repeat itself.
  const showStatus = status !== "pending";
  // A request whose action describes itself is read before it is approved,
  // so it is never part of a batch.
  const batchRows = pendingRows.filter((row) => !row.reviewIndividually);
  const selectable = canManage && pendingRows.length > 0;
  const allPendingSelected =
    batchRows.length > 0 && batchRows.every((row) => selected.has(row.id));
  // What the opened request will do is unknown: its description could not be
  // built, or the request could not be read again.
  const unseen = Boolean(
    inspecting?.status === "pending" &&
      (details === "failed" ||
        (details === "loaded" &&
          inspecting.reviewIndividually &&
          !inspecting.summary)),
  );
  const approveBlocked =
    (details === "loading" && Boolean(inspecting?.reviewIndividually)) ||
    (unseen && !acknowledged);
  const external = inspecting ? parseExternalToolApproval(inspecting) : null;
  const reason = external ? external.reason : inspecting?.reason;
  const resolver = inspecting?.resolvedBy
    ? memberNames.get(inspecting.resolvedBy)
    : undefined;

  const nav = (
    <nav aria-label="Approvals views">
      <div className="side-nav-group">
        <p className="side-nav-label">Requests</p>
        {VIEWS.map(([value, label, , Icon]) => (
          <button
            key={value}
            type="button"
            className="side-nav-item"
            aria-current={!slackView && status === value ? "page" : undefined}
            disabled={pending}
            onClick={() => show(value)}
          >
            <Icon size={16} aria-hidden />
            <span>{label}</span>
            {value === "pending" && pendingCount && pendingCount.value > 0 && (
              <span className="side-nav-count">
                {pendingCount.value}
                {pendingCount.more ? "+" : ""}
              </span>
            )}
          </button>
        ))}
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Settings</p>
        <button
          type="button"
          className="side-nav-item"
          aria-current={slackView ? "page" : undefined}
          disabled={pending}
          onClick={() => show(SLACK_VIEW)}
        >
          <SlackLogo size={16} aria-hidden />
          <span>Slack</span>
        </button>
      </div>
    </nav>
  );

  if (slackView)
    return (
      <section className="module-page approvals-page" aria-label="Approvals">
        {navigation?.render(nav)}
        <header className="view-header">
          <div className="view-header-title">
            <h1>Approve from Slack</h1>
          </div>
        </header>
        <div className="view-body reading narrow">
          <SlackApprovalSettings
            actions={actions}
            {...(confirm ? { confirm } : {})}
          />
        </div>
      </section>
    );

  return (
    <section className="module-page approvals-page" aria-label="Approvals">
      {navigation?.render(nav)}
      <header className="view-header">
        <div className="view-header-title">
          <h1 ref={heading} tabIndex={-1}>
            {title}
          </h1>
          {!loading && !error && (
            <span className="count">
              {rows.length}
              {nextAfter ? "+" : ""}
            </span>
          )}
        </div>
        <div className="toolbar-actions">
          <button
            className="quiet"
            type="button"
            aria-disabled={loading || pending}
            aria-busy={loading}
            onClick={() => {
              if (loading || pending) return;
              setNotice("");
              setRefresh((value) => value + 1);
            }}
          >
            Refresh
          </button>
        </div>
      </header>
      <div className="view-toolbar">
        <div className="view-toolbar-group">
          <label className="search">
            <MagnifyingGlass size={14} aria-hidden />
            <input
              type="search"
              aria-label="Agent ID"
              list="approvals-agents"
              value={agentFilter}
              placeholder="Filter by agent ID"
              disabled={pending}
              onChange={(event) => setAgentFilter(event.target.value)}
            />
            <datalist id="approvals-agents">
              {agents.map((id) => (
                <option key={id} value={id} />
              ))}
            </datalist>
          </label>
          <select
            aria-label="Requester kind"
            className={`quiet${requesterKindFilter ? " is-active" : ""}`}
            value={requesterKindFilter}
            disabled={pending}
            onChange={(event) =>
              setRequesterKindFilter(event.target.value as RequesterKindFilter)
            }
          >
            <option value="">Any requester</option>
            <option value="user">User</option>
            <option value="personal_ai">Personal AI</option>
            <option value="automation">Automation</option>
            <option value="agent">Agent</option>
          </select>
          {batches.length > 0 && (
            <select
              aria-label="Batch"
              className={`quiet${batchIdFilter ? " is-active" : ""}`}
              value={batchFilter}
              disabled={pending}
              onChange={(event) => setBatchFilter(event.target.value)}
            >
              <option value="">Any batch</option>
              {batches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.label ? `${b.label} (${short(b.id)})` : short(b.id)}
                </option>
              ))}
            </select>
          )}
          <select
            aria-label="Risk tier"
            className={`quiet${riskTier ? " is-active" : ""}`}
            value={riskTier}
            disabled={pending}
            onChange={(event) => setRiskTier(event.target.value as RiskFilter)}
          >
            <option value="">Any risk tier</option>
            <option value="external_effect">External effect</option>
            <option value="admin">Admin</option>
            <option value="internal_write">Internal write</option>
            <option value="read">Read</option>
          </select>
        </div>
      </div>
      {selected.size > 0 && (
        <div
          className="work-queue-selection"
          role="group"
          aria-label="Selected approvals"
        >
          <button
            type="button"
            className="primary"
            disabled={loading || pending}
            onClick={() => void openBatchReview()}
          >
            Review &amp; Approve selected ({selected.size})
          </button>
          <button
            type="button"
            className="danger"
            disabled={loading || pending}
            onClick={() => void rejectSelected()}
          >
            Reject selected ({selected.size})
          </button>
          <button
            type="button"
            className="quiet"
            disabled={pending}
            onClick={() => setSelected(new Set())}
          >
            Clear selection
          </button>
          <span>Up to {MAX_BATCH_APPROVE} at once</span>
        </div>
      )}
      {notice && (
        <p role="status" className="notice success">
          {notice}
        </p>
      )}
      {error && (
        <p role="alert" className="notice danger">
          {error}
        </p>
      )}
      <div className="view-body" aria-busy={loading}>
        {rows.length > 0 && (
          <table
            className={`list-table approvals-table${showStatus ? " approvals-resolved" : ""}`}
            aria-label="Approval requests"
          >
            <thead>
              <tr>
                {selectable && (
                  <th className="select-col">
                    <input
                      type="checkbox"
                      aria-label="Select all pending"
                      checked={allPendingSelected}
                      disabled={loading || pending || !batchRows.length}
                      onChange={(event) =>
                        setSelected(
                          event.target.checked
                            ? new Set(batchRows.map((row) => row.id))
                            : new Set(),
                        )
                      }
                    />
                  </th>
                )}
                <th>Action</th>
                <th className="approvals-tier">Risk tier</th>
                <th className="approvals-input">Input</th>
                <th className="approvals-agent">Requester</th>
                <th className="approvals-requested">Requested</th>
                {showStatus && <th>Status</th>}
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const displayLabel = approvalDisplayLabel(row);
                return (
                  <tr
                    key={row.id}
                    className={selected.has(row.id) ? "selected" : undefined}
                  >
                    {selectable && (
                      <td className="select-col">
                        {row.status === "pending" && row.reviewIndividually && (
                          <span
                            className="sr-only"
                            title="Open this request to approve it"
                          >
                            Reviewed individually
                          </span>
                        )}
                        {row.status === "pending" && !row.reviewIndividually && (
                          <label>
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
                          </label>
                        )}
                      </td>
                    )}
                    <td className="approvals-action" title={displayLabel}>
                      <button
                        type="button"
                        className="record-link"
                        disabled={loading || pending}
                        onClick={() => void openDetails(row)}
                      >
                        <span
                          className={
                            displayLabel === row.action
                              ? "approvals-mono"
                              : undefined
                          }
                        >
                          {displayLabel}
                        </span>
                      </button>
                      {(row.batchLabel || row.batchId) && (
                        <span className="badge approvals-batch">
                          {row.batchLabel || `Batch ${short(row.batchId!)}`}
                        </span>
                      )}
                    </td>
                    <td className="approvals-tier">
                      <span className={`badge${TIER_TONE[row.riskTier]}`}>
                        {RISK_LABELS[row.riskTier]}
                      </span>
                    </td>
                    <td className="approvals-input" title={inputPreview(row)}>
                      {inputPreview(row)}
                    </td>
                    <td
                      className="approvals-agent"
                      title={row.requesterId || row.agentId}
                    >
                      <span className="badge">
                        {approvalRequesterLabel(row)}
                      </span>{" "}
                      <span>{row.requesterId || row.agentId}</span>
                    </td>
                    <td className="approvals-requested">
                      <time dateTime={row.requestedAt}>
                        {formatDateTime(row.requestedAt)}
                      </time>
                    </td>
                    {showStatus && (
                      <td>
                        <span className={`badge${STATUS_TONE[row.status]}`}>
                          {STATUS_LABELS[row.status]}
                        </span>
                        {row.originalInput != null && (
                          <span className="badge approvals-edited">Edited</span>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {loading && rows.length === 0 && (
          <p role="status" className="module-status">
            Loading approvals…
          </p>
        )}
        {!loading && !error && rows.length === 0 && (
          <div className="empty-state">
            {hasFilters ? (
              <>
                <FunnelSimple size={20} aria-hidden />
                <h2>No approvals match these filters</h2>
                <p>Clear the risk tier and agent filters to see more.</p>
                <button
                  type="button"
                  className="quiet"
                  onClick={() => {
                    setRiskTier("");
                    setRequesterKindFilter("");
                    setBatchFilter("");
                    setAgentFilter("");
                  }}
                >
                  Clear filters
                </button>
              </>
            ) : status === "pending" ? (
              <>
                <CheckCircle size={20} aria-hidden />
                <h2>No pending approvals</h2>
                <p>
                  When an agent tries an action its autonomy policy marks for
                  review, it waits here until someone with approval access
                  approves or rejects it.
                </p>
                <a className="button-link" href="/agents">
                  Review agent policies
                </a>
              </>
            ) : (
              <>
                <CheckCircle size={20} aria-hidden />
                <h2>
                  {status === "approved"
                    ? "Nothing approved yet"
                    : status === "rejected"
                      ? "Nothing rejected yet"
                      : "No approval requests yet"}
                </h2>
                <p>
                  Requests appear here with who resolved them and the input
                  that ran.
                </p>
              </>
            )}
          </div>
        )}
      </div>
      {rows.length > 0 && (
        <div className="view-footer">
          <span className="numeric">
            {rows.length}
            {nextAfter ? "+" : ""} {rows.length === 1 ? "request" : "requests"}
          </span>
          {nextAfter && (
            <button
              type="button"
              className="quiet"
              disabled={loading || pending}
              onClick={() => void load(nextAfter, true)}
            >
              Load more
            </button>
          )}
        </div>
      )}

      <Dialog
        ref={detailDialog}
        aria-label="Approval details"
        aria-busy={pending}
        onClose={() => {
          closeDetails();
          // The row is gone once resolved, so focus has nowhere to return to.
          if (document.activeElement === document.body) heading.current?.focus();
        }}
      >
        {inspecting && (
          <>
            <header className="approvals-review-heading">
              <h2>{approvalDisplayLabel(inspecting)}</h2>
              <p>
                <span className={`badge${TIER_TONE[inspecting.riskTier]}`}>
                  {RISK_LABELS[inspecting.riskTier]}
                </span>
                <span className={`badge${STATUS_TONE[inspecting.status]}`}>
                  {STATUS_LABELS[inspecting.status]}
                </span>
                {inspecting.originalInput != null && (
                  <span className="badge">Edited</span>
                )}
              </p>
            </header>
            <dl className="record-properties">
              <dt>{approvalRequesterLabel(inspecting)}</dt>
              <dd>
                <code>{inspecting.requesterId || inspecting.agentId}</code>
              </dd>
              {(inspecting.batchLabel || inspecting.batchId) && (
                <>
                  <dt>Batch</dt>
                  <dd>
                    {inspecting.batchLabel ? `${inspecting.batchLabel} ` : ""}
                    {inspecting.batchId && <code>{inspecting.batchId}</code>}
                  </dd>
                </>
              )}
              <dt>Content version</dt>
              <dd>
                <code>v{inspecting.contentVersion ?? 1}</code>
              </dd>
              {inspecting.runId && (
                <>
                  <dt>Run</dt>
                  <dd>
                    <code>{inspecting.runId}</code>
                  </dd>
                </>
              )}
              <dt>Requested</dt>
              <dd>
                <time dateTime={inspecting.requestedAt}>
                  {formatDateTime(inspecting.requestedAt)}
                </time>
              </dd>
              {reason && (
                <>
                  <dt>Reason</dt>
                  <dd>{reason}</dd>
                </>
              )}
              {external && (
                <>
                  <dt>Action</dt>
                  <dd>
                    <code>{inspecting.action}</code>
                  </dd>
                  <dt>External app</dt>
                  <dd>
                    <code>{external.appSlug}</code>
                  </dd>
                  <dt>Tool</dt>
                  <dd>
                    <code>{external.toolName}</code>
                  </dd>
                </>
              )}
              {inspecting.resolvedBy && (
                <>
                  <dt>Resolved by</dt>
                  <dd>
                    {resolver ? (
                      <>
                        <Avatar
                          name={resolver}
                          size={18}
                          className="approvals-avatar"
                        />
                        {resolver}
                      </>
                    ) : (
                      <code>{inspecting.resolvedBy}</code>
                    )}
                    {inspecting.resolvedAt && (
                      <>
                        {" · "}
                        <time dateTime={inspecting.resolvedAt}>
                          {formatDateTime(inspecting.resolvedAt)}
                        </time>
                      </>
                    )}
                  </dd>
                </>
              )}
              {inspecting.resolutionNote && (
                <>
                  <dt>Resolution note</dt>
                  <dd>{inspecting.resolutionNote}</dd>
                </>
              )}
              {inspecting.executionReceiptKey && (
                <>
                  <dt>Receipt key</dt>
                  <dd>
                    <code>{inspecting.executionReceiptKey}</code>
                  </dd>
                </>
              )}
              <dt>ID</dt>
              <dd>
                <code>{inspecting.id}</code>
              </dd>
            </dl>
            {inspecting.summary && (
              <ApprovalSummaryView
                summary={inspecting.summary}
                records={records}
              />
            )}
            {inspecting.renderedPreview && (
              <section
                className="approvals-payload"
                aria-label="Rendered outbound preview"
              >
                <h3>Message preview</h3>
                <dl className="record-properties">
                  <dt>From</dt>
                  <dd>{inspecting.renderedPreview.sender}</dd>
                  <dt>To</dt>
                  <dd>{inspecting.renderedPreview.recipient}</dd>
                  <dt>Subject</dt>
                  <dd>{inspecting.renderedPreview.subject}</dd>
                </dl>
                <pre tabIndex={0} className="approvals-excerpt">
                  {inspecting.renderedPreview.body}
                </pre>
              </section>
            )}
            <section className="approvals-payload">
              <h3>
                {external
                  ? inspecting.originalInput != null
                    ? "Executed tool input (edited)"
                    : "Tool input"
                  : inspecting.originalInput != null
                    ? "Executed input (edited)"
                    : "Validated input"}
              </h3>
              <pre tabIndex={0}>
                {JSON.stringify(
                  external ? external.toolInput : inspecting.input,
                  null,
                  2,
                )}
              </pre>
            </section>
            {inspecting.originalInput != null && (
              <section className="approvals-payload">
                <h3>Original agent input</h3>
                <pre tabIndex={0}>
                  {JSON.stringify(inspecting.originalInput, null, 2)}
                </pre>
              </section>
            )}
            {dialogError && (
              <p role="alert" className="notice danger">
                {dialogError}
              </p>
            )}
            {canManage && unseen && (
              <div className="notice warn" role="note">
                <p>
                  {details === "failed"
                    ? "This request could not be read again, so what approving will do is not shown and what you see may be out of date."
                    : "What approving this request will do could not be shown."}{" "}
                  Check the record it names before you approve.
                </p>
                <label>
                  <input
                    type="checkbox"
                    checked={acknowledged}
                    disabled={pending}
                    onChange={(event) => setAcknowledged(event.target.checked)}
                  />{" "}
                  I checked this request another way
                </label>
              </div>
            )}
            {canManage &&
              inspecting.status === "pending" &&
              (mode === "edit" ? (
                <fieldset className="record-fields approvals-resolve">
                  <label>
                    Edited action input (JSON)
                    <textarea
                      className="approvals-json"
                      autoFocus
                      rows={8}
                      value={editedInputJson}
                      disabled={pending}
                      onChange={(event) =>
                        setEditedInputJson(event.target.value)
                      }
                    />
                  </label>
                  <label>
                    Approval note
                    <textarea
                      rows={2}
                      maxLength={500}
                      value={note}
                      disabled={pending}
                      placeholder="Summarize why the input was edited"
                      onChange={(event) => setNote(event.target.value)}
                    />
                  </label>
                  <div className="dialog-actions">
                    <button
                      type="button"
                      className="quiet"
                      disabled={pending}
                      onClick={cancelForm}
                    >
                      Cancel edit
                    </button>
                    <button
                      type="button"
                      disabled={pending}
                      onClick={() => void saveDraftEdits()}
                    >
                      {pending ? "Saving…" : "Save draft edits"}
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={pending || approveBlocked}
                      onClick={() => void approve(true)}
                    >
                      {pending ? "Approving…" : "Approve with edited input"}
                    </button>
                  </div>
                </fieldset>
              ) : mode === "reject" ? (
                <fieldset className="record-fields approvals-resolve">
                  <label>
                    Rejection note
                    <textarea
                      autoFocus
                      rows={3}
                      maxLength={500}
                      value={note}
                      disabled={pending}
                      placeholder="Explain why this action was declined"
                      onChange={(event) => setNote(event.target.value)}
                    />
                  </label>
                  <p className="record-caption">
                    Rejecting prevents the action from running.
                  </p>
                  <div className="dialog-actions">
                    <button
                      type="button"
                      className="quiet"
                      disabled={pending}
                      onClick={cancelForm}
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
                </fieldset>
              ) : (
                <div className="dialog-actions">
                  <button
                    type="button"
                    className="danger"
                    autoFocus={cancelled === "reject"}
                    disabled={pending}
                    onClick={() => {
                      setNote("");
                      setDialogError(null);
                      setMode("reject");
                    }}
                  >
                    Reject
                  </button>
                  <button
                    type="button"
                    autoFocus={cancelled === "edit"}
                    disabled={pending}
                    onClick={() => {
                      setEditedInputJson(
                        JSON.stringify(inspecting.input, null, 2),
                      );
                      setNote("");
                      setDialogError(null);
                      setMode("edit");
                    }}
                  >
                    Edit input before approving
                  </button>
                  <button
                    type="button"
                    className="primary"
                    disabled={pending || approveBlocked}
                    onClick={() => void approve(false)}
                  >
                    Approve
                  </button>
                </div>
              ))}
          </>
        )}
      </Dialog>

      <Dialog
        ref={batchDialog}
        aria-label="Batch review and approve"
        aria-busy={pending || batchReviewLoading}
        onClose={() => {
          setBatchReviewOpen(false);
          setBatchDialogError(null);
        }}
      >
        <header className="approvals-review-heading">
          <h2>Review {batchReviewItems.length} selected approvals</h2>
        </header>
        {batchReviewLoading && (
          <p role="status" className="module-status">
            Loading full previews…
          </p>
        )}
        <div className="approvals-batch-preview-list">
          {batchReviewItems.map((item) => (
            <article key={item.id} className="approvals-batch-preview-item">
              <header>
                <strong>{approvalDisplayLabel(item)}</strong>{" "}
                <span className="badge">{approvalRequesterLabel(item)}</span>{" "}
                <span>{item.requesterId || item.agentId}</span>{" "}
                <span className="badge">v{item.contentVersion ?? 1}</span>
                {item.batchLabel && (
                  <span className="badge approvals-batch">
                    {item.batchLabel}
                  </span>
                )}
              </header>
              {item.renderedPreview ? (
                <div className="approvals-payload">
                  <dl className="record-properties">
                    <dt>From</dt>
                    <dd>{item.renderedPreview.sender}</dd>
                    <dt>To</dt>
                    <dd>{item.renderedPreview.recipient}</dd>
                    <dt>Subject</dt>
                    <dd>{item.renderedPreview.subject}</dd>
                  </dl>
                  <pre tabIndex={0} className="approvals-excerpt">
                    {item.renderedPreview.body}
                  </pre>
                </div>
              ) : batchPreviewFailedIds.has(item.id) || item.externalSend ? (
                <p role="alert" className="notice danger">
                  Rendered preview unavailable for this external send approval.
                  Review and retry before confirming.
                </p>
              ) : item.summary ? (
                <ApprovalSummaryView summary={item.summary} records={records} />
              ) : (
                <div className="approvals-payload">
                  <pre tabIndex={0}>{JSON.stringify(item.input, null, 2)}</pre>
                </div>
              )}
            </article>
          ))}
        </div>
        <fieldset className="record-fields approvals-resolve">
          <label>
            Batch approval note (optional)
            <textarea
              rows={2}
              maxLength={500}
              value={batchNote}
              disabled={pending}
              placeholder="Optional note recorded on every approved item"
              onChange={(event) => setBatchNote(event.target.value)}
            />
          </label>
        </fieldset>
        {batchDialogError && (
          <p role="alert" className="notice danger">
            {batchDialogError}
          </p>
        )}
        <div className="dialog-actions">
          <button
            type="button"
            className="quiet"
            disabled={pending}
            onClick={() => setBatchReviewOpen(false)}
          >
            Cancel
          </button>
          <button
            type="button"
            className="primary"
            disabled={
              pending ||
              batchReviewLoading ||
              batchReviewItems.length === 0 ||
              batchApprovalMissingRequiredPreview(
                batchReviewItems,
                batchPreviewFailedIds,
              )
            }
            onClick={() => void approveSelected()}
          >
            {pending
              ? "Approving…"
              : `Confirm & approve (${batchReviewItems.length})`}
          </button>
        </div>
      </Dialog>
    </section>
  );
}

export function ApprovalsPage(props: ModulePageProps) {
  const { actions } = props;
  if (!actions)
    return (
      <section className="module-page" aria-labelledby="approvals-title">
        <div className="page-heading">
          <div>
            <h1 id="approvals-title">Approvals</h1>
            <p>
              Actions an agent's autonomy policy marks for review wait here
              until someone with approval access approves or rejects them.
            </p>
          </div>
        </div>
        <div className="empty-state">
          <CheckCircle size={20} aria-hidden />
          <h2>This preview has no approval requests</h2>
          <p>Sign in to a configured workspace to review agent approvals.</p>
        </div>
      </section>
    );
  if (!actions.permissions.includes("approval:read"))
    return (
      <section className="module-page" aria-labelledby="approvals-title">
        {props.navigation?.render(
          <nav className="side-nav-group" aria-label="Approvals views">
            <a className="side-nav-item" href="/approvals" aria-current="page">
              <CheckCircle size={16} aria-hidden />
              <span>Requests</span>
            </a>
          </nav>,
        )}
        <div className="view-body">
          <div className="empty-state page-message">
            <CheckCircle size={20} aria-hidden />
            <h1 id="approvals-title">You do not have approval access</h1>
            <p>
              Your role in this workspace does not include reviewing and
              resolving agent approvals.
            </p>
          </div>
        </div>
      </section>
    );
  return <LiveApprovals {...props} actions={actions} />;
}

export const webModule: WebModule = {
  manifest: approvalsManifest,
  title: "Approvals",
  description: "Review and resolve pending agent action approvals.",
  viewLabel: "Requests",
  icon: CheckCircle,
  component: ApprovalsPage,
  layout: "workspace",
  badge: {
    label: "pending approvals",
    permission: "approval:read",
    count: countPending,
  },
};
