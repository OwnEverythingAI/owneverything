import "./approvals.css";
import { Fragment, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  defaultStringifySearch,
  useRouter,
  type AnyRouter,
} from "@tanstack/react-router";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { Clock } from "@phosphor-icons/react/Clock";
import { FunnelSimple } from "@phosphor-icons/react/FunnelSimple";
import { Hourglass } from "@phosphor-icons/react/Hourglass";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { SlidersHorizontal } from "@phosphor-icons/react/SlidersHorizontal";
import { SlackLogo } from "@phosphor-icons/react/SlackLogo";
import { Tray } from "@phosphor-icons/react/Tray";
import { UserCheck } from "@phosphor-icons/react/UserCheck";
import { XCircle } from "@phosphor-icons/react/XCircle";
import { z } from "zod";
import {
  ApprovalPolicyCatalogResult,
  ApprovalRenderedPreview,
  BatchApproveWorkspaceApprovalsResult,
  BatchRejectWorkspaceApprovalsResult,
  CreateMemoryEntry,
  PLUGIN_API_VERSION,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceApprovalPendingCount,
  WorkspaceMember,
  type ActionRiskTier,
  type ApprovalStatus,
  type MemoryEntryKind,
  type MemoryScopeKind,
  type PluginManifest,
  type RequesterKind,
  type TrustGrantActor,
  type TrustGrantPinnedScope,
} from "@owneverything/contracts";
import {
  BADGE_REFRESH_EVENT,
  errorText,
  formatDateTime,
  formatPendingApprovalNotice,
  parsePendingApprovalOutcome,
  type ActionClient,
  type ModulePageProps,
  type PendingApprovalOutcomeDescriptor,
  type WebModule,
} from "@owneverything/core/web";
import { Avatar } from "@owneverything/ui";
import {
  ApprovalPolicyPanel,
  DECIDING_LAYER_LABELS,
  type TrustGrantPrefill,
} from "./approvals-policy.tsx";
import { SlackApprovalSettings } from "./approvals-slack.tsx";
import { replaceViewState } from "./view-state.ts";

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
export const STATUS_LABELS: Record<ApprovalStatus, string> = {
  pending: "Pending",
  pending_veto: "Auto-runs soon",
  approved: "Approved",
  rejected: "Rejected",
  vetoed: "Vetoed",
  expired: "Expired",
};
const short = (id: string) => (id.length > 14 ? `${id.slice(0, 12)}…` : id);

export type StatusFilter = ApprovalStatus | "all";
export type ApprovalViewTab = "needs_me" | StatusFilter;
/** The settings/policy views beside the request lists. */
export const POLICY_VIEW = "policy";
export const SLACK_VIEW = "slack";
export type ApprovalPanelView =
  | ApprovalViewTab
  | typeof POLICY_VIEW
  | typeof SLACK_VIEW;

export const ALL_APPROVAL_VIEWS: readonly ApprovalPanelView[] = [
  "needs_me",
  "pending",
  "pending_veto",
  "approved",
  "rejected",
  "vetoed",
  "expired",
  "all",
  POLICY_VIEW,
  SLACK_VIEW,
];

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

function isValidApprovalPanelView(value: unknown): value is ApprovalPanelView {
  return (
    typeof value === "string" &&
    (ALL_APPROVAL_VIEWS as readonly string[]).includes(value)
  );
}

export function resolveRequestedApprovalView(
  viewStateValue: Readonly<Record<string, unknown>> | undefined,
  search: string,
  routerSearch?: Readonly<Record<string, unknown>>,
): ApprovalPanelView {
  if (search) {
    const params = new URLSearchParams(
      search.startsWith("?") ? search.slice(1) : search,
    );
    const topLevelView = params.get("view");
    if (isValidApprovalPanelView(topLevelView)) return topLevelView;
  }
  const fromRouterSearch = routerSearch?.["view"];
  if (isValidApprovalPanelView(fromRouterSearch)) return fromRouterSearch;
  const fromViewState = viewStateValue?.["view"];
  if (isValidApprovalPanelView(fromViewState)) return fromViewState;
  return "pending";
}

export function resolveDeepLinkedApprovalId(
  search: string,
  viewStateValue?: Readonly<Record<string, unknown>>,
  routerSearch?: Readonly<Record<string, unknown>>,
): string | null {
  if (search) {
    const params = new URLSearchParams(
      search.startsWith("?") ? search.slice(1) : search,
    );
    const rawId = params.get("id");
    if (rawId && z.uuid().safeParse(rawId).success) return rawId;
  }
  const fromRouter = routerSearch?.["id"];
  if (typeof fromRouter === "string" && z.uuid().safeParse(fromRouter).success) {
    return fromRouter;
  }
  const fromState = viewStateValue?.["id"];
  if (typeof fromState === "string" && z.uuid().safeParse(fromState).success) {
    return fromState;
  }
  return null;
}

export function buildApprovalNavigationSearch(
  currentSearch: Record<string, unknown>,
  view: ApprovalPanelView,
  inspectingId: string | null,
): Record<string, unknown> {
  const nextViewState: Record<string, unknown> = {};
  if (view !== "pending") nextViewState["view"] = view;
  if (inspectingId) nextViewState["id"] = inspectingId;

  const updated = replaceViewState(currentSearch, "approvals", nextViewState);
  if (view !== "pending") updated["view"] = view;
  else delete updated["view"];
  if (inspectingId) updated["id"] = inspectingId;
  else delete updated["id"];
  return updated;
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

export function buildMemoryEntryFromApproval(input: {
  approvalId: string;
  kind: MemoryEntryKind;
  title: string;
  humanGuidance: string;
  scopeKind: MemoryScopeKind;
  tagsText: string;
}) {
  const tags = input.tagsText
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean)
    .slice(0, 30);

  return CreateMemoryEntry.safeParse({
    kind: input.kind,
    title: input.title,
    body: input.humanGuidance,
    scopeKind: input.scopeKind,
    tags,
    sourceKind: "manual",
    sourceRef: `approval:${input.approvalId}`,
  });
}

export type SaveApprovalMemoryOutcome =
  | { kind: "saved" }
  | {
      kind: "pending_approval";
      pendingApproval: PendingApprovalOutcomeDescriptor;
    };

export async function saveApprovalMemoryEntry(
  actions: ActionClient,
  input: z.infer<typeof CreateMemoryEntry>,
  idempotencyKey: string = crypto.randomUUID(),
): Promise<SaveApprovalMemoryOutcome> {
  const result = await actions.execute(
    "memory.entry.create",
    input,
    idempotencyKey,
  );
  const pendingApproval = parsePendingApprovalOutcome(result);
  if (pendingApproval) {
    return { kind: "pending_approval", pendingApproval };
  }
  return { kind: "saved" };
}

export function MemoryCaptureOutcomeNotice({
  successMessage,
  pendingApproval,
}: {
  successMessage: string;
  pendingApproval: PendingApprovalOutcomeDescriptor | null;
}) {
  if (pendingApproval) {
    return (
      <div className="notice warn" role="status">
        <span>
          {formatPendingApprovalNotice(pendingApproval)}{" "}
          <a href={pendingApproval.approvalUrl}>Review in Approvals</a>
        </span>
      </div>
    );
  }
  if (successMessage) {
    return (
      <p role="status" className="notice success">
        {successMessage}
      </p>
    );
  }
  return null;
}

export async function saveApprovalDraftEdit(
  actions: ActionClient,
  target: Pick<WorkspaceApproval, "id" | "version">,
  input: unknown,
  note?: string,
  idempotencyKey: string = crypto.randomUUID(),
): Promise<{ saved: WorkspaceApproval; refreshed: WorkspaceApproval | null }> {
  const trimmed = note?.trim();
  const updated = WorkspaceApproval.parse(
    await actions.execute(
      "workspace.approval.edit",
      {
        id: target.id,
        expectedVersion: target.version,
        input,
        ...(trimmed ? { note: trimmed } : {}),
      },
      idempotencyKey,
    ),
  );
  // Do NOT carry forward stale target.summary or target.renderedPreview!
  const saved: WorkspaceApproval = {
    ...updated,
    summary: updated.summary ?? null,
    renderedPreview: updated.renderedPreview ?? null,
  };
  if (
    updated.summary === undefined ||
    updated.renderedPreview === undefined
  ) {
    try {
      const fresh = WorkspaceApproval.parse(
        await actions.execute("workspace.approval.get", { id: updated.id }),
      );
      return { saved, refreshed: fresh };
    } catch {
      return { saved, refreshed: null };
    }
  }
  return { saved, refreshed: null };
}

export async function vetoWorkspaceApproval(
  actions: ActionClient,
  target: Pick<WorkspaceApproval, "id" | "version">,
  note?: string,
  idempotencyKey: string = crypto.randomUUID(),
): Promise<WorkspaceApproval> {
  const trimmed = note?.trim();
  return WorkspaceApproval.parse(
    await actions.execute(
      "workspace.approval.veto",
      {
        id: target.id,
        expectedVersion: target.version,
        ...(trimmed ? { note: trimmed } : {}),
      },
      idempotencyKey,
    ),
  );
}

export async function runNowWorkspaceApproval(
  actions: ActionClient,
  target: Pick<WorkspaceApproval, "id" | "version">,
  note?: string,
  idempotencyKey: string = crypto.randomUUID(),
): Promise<WorkspaceApproval> {
  const trimmed = note?.trim();
  return WorkspaceApproval.parse(
    await actions.execute(
      "workspace.approval.runNow",
      {
        id: target.id,
        expectedVersion: target.version,
        ...(trimmed ? { note: trimmed } : {}),
      },
      idempotencyKey,
    ),
  );
}

const DEFAULT_GRANTABLE_ACTIONS = new Set(["broadcasts.campaign.schedule"]);

export function canCreateTrustGrantFromApproval(
  row: WorkspaceApproval,
  grantableActions: ReadonlySet<string> = DEFAULT_GRANTABLE_ACTIONS,
): boolean {
  if (row.status !== "approved") return false;
  if (!grantableActions.has(row.action)) return false;
  return buildTrustGrantPrefillFromApproval(row) !== null;
}

export function buildTrustGrantPrefillFromApproval(
  approval: WorkspaceApproval,
): TrustGrantPrefill | null {
  const decision = approval.policyDecision;
  const facts = decision?.factsSnapshot ?? {};
  const rawScheduleId =
    decision?.requesterScheduleId ??
    (typeof facts["scheduleId"] === "string" ? facts["scheduleId"] : undefined);
  const scheduleId = rawScheduleId?.trim() || undefined;
  const rawScheduleHash =
    decision?.requesterScheduleDefinitionHash ??
    (typeof facts["scheduleDefinitionHash"] === "string"
      ? facts["scheduleDefinitionHash"]
      : undefined);
  const scheduleDefinitionHash =
    rawScheduleHash && rawScheduleHash.trim().length >= 16
      ? rawScheduleHash.trim()
      : undefined;
  const triggerKindRaw = decision?.requesterTriggerKind ?? facts["triggerKind"];
  const triggerKind =
    triggerKindRaw === "cron" ||
    triggerKindRaw === "manual" ||
    triggerKindRaw === "resumed"
      ? triggerKindRaw
      : undefined;
  const rawAutomationHash =
    decision?.requesterAutomationDefinitionHash ??
    (typeof facts["automationDefinitionHash"] === "string"
      ? facts["automationDefinitionHash"]
      : typeof facts["definitionHash"] === "string"
        ? facts["definitionHash"]
        : undefined);
  const automationDefinitionHash =
    rawAutomationHash && rawAutomationHash.trim().length >= 16
      ? rawAutomationHash.trim()
      : undefined;

  const isScheduleOrigin =
    approval.originKind === "schedule" || Boolean(scheduleId);
  if (isScheduleOrigin && (!scheduleId || !scheduleDefinitionHash)) {
    return null;
  }

  let actor: TrustGrantActor;
  if (
    approval.requesterKind === "personal_ai" ||
    approval.agentId.startsWith("personal-ai:")
  ) {
    const tokenId = approval.agentId.startsWith("personal-ai:")
      ? approval.agentId.slice("personal-ai:".length)
      : approval.requesterId || approval.agentId;
    if (!tokenId.trim()) return null;
    actor = { kind: "personal_ai", tokenId: tokenId.trim() };
  } else if (
    approval.requesterKind === "automation" ||
    approval.agentId.startsWith("automation:")
  ) {
    if (isScheduleOrigin && scheduleId && scheduleDefinitionHash) {
      actor = { kind: "schedule", scheduleId, scheduleDefinitionHash };
    } else {
      if (!automationDefinitionHash) {
        return null;
      }
      const ruleId = approval.agentId.startsWith("automation:")
        ? approval.agentId.slice("automation:".length)
        : approval.requesterId || approval.agentId;
      if (!ruleId.trim()) return null;
      actor = {
        kind: "automation_rule",
        ruleId: ruleId.trim(),
        definitionHash: automationDefinitionHash,
      };
    }
  } else if (isScheduleOrigin && scheduleId && scheduleDefinitionHash) {
    actor = {
      kind: "agent",
      agentId: approval.agentId,
      scheduleId,
      scheduleDefinitionHash,
      ...(triggerKind ? { triggerKind } : {}),
    };
  } else {
    actor = {
      kind: "agent",
      agentId: approval.agentId,
    };
  }

  const audienceDefinitionHash =
    typeof facts["audienceDefinitionHash"] === "string" &&
    facts["audienceDefinitionHash"].trim().length >= 16
      ? facts["audienceDefinitionHash"].trim()
      : undefined;
  const senderIds = Array.isArray(facts["senderIds"])
    ? facts["senderIds"].filter(
        (id): id is string => typeof id === "string" && id.trim().length > 0,
      )
    : typeof facts["senderId"] === "string" && facts["senderId"].trim().length > 0
      ? [facts["senderId"].trim()]
      : undefined;

  if (approval.action === "broadcasts.campaign.schedule") {
    if (!audienceDefinitionHash || !senderIds || senderIds.length === 0) {
      return null;
    }
  }

  const recipientCountRaw = facts["recipientCount"];
  const maxRecipientsPerExecution =
    typeof recipientCountRaw === "number" &&
    Number.isSafeInteger(recipientCountRaw) &&
    recipientCountRaw >= 1
      ? recipientCountRaw
      : undefined;

  const allowedRecipientScope =
    approval.action === "broadcasts.campaign.schedule"
      ? "pinned_audience"
      : facts["recipientScope"] === "workspace_members"
        ? "workspace_members"
        : audienceDefinitionHash
          ? "pinned_audience"
          : undefined;

  const pinnedScope: TrustGrantPinnedScope = {
    ...(audienceDefinitionHash ? { audienceDefinitionHash } : {}),
    ...(senderIds && senderIds.length > 0 ? { senderIds } : {}),
    ...(allowedRecipientScope ? { allowedRecipientScope } : {}),
  };

  return {
    name: `Trust grant for ${approval.action}`.slice(0, 120),
    action: approval.action,
    actor,
    ...(maxRecipientsPerExecution !== undefined
      ? { budget: { maxRecipientsPerExecution } }
      : {}),
    pinnedScope,
    sourceApprovalId: approval.id,
  };
}

export function canRequestRedraft(
  row: Pick<WorkspaceApproval, "status" | "requesterKind" | "redraftAttempt">,
): boolean {
  return (
    row.status === "pending" &&
    row.requesterKind === "agent" &&
    (row.redraftAttempt ?? 0) < 2
  );
}

export function buildRedraftRejectInput(
  target: Pick<WorkspaceApproval, "id" | "version">,
  redraftFeedback: string,
  note?: string,
) {
  const trimmedFeedback = redraftFeedback.trim().slice(0, 1000);
  const trimmedNote = note?.trim().slice(0, 500);
  return {
    id: target.id,
    expectedVersion: target.version,
    requestRedraft: true as const,
    ...(trimmedFeedback ? { redraftFeedback: trimmedFeedback } : {}),
    ...(trimmedNote ? { note: trimmedNote } : {}),
  };
}

interface KeyboardNavTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  getAttribute?(name: string): string | null;
  closest?(selector: string): unknown;
}

function isInteractiveOrEditableNode(
  node: unknown,
  key: string | undefined,
): boolean {
  if (!node || typeof node !== "object") return false;
  const el = node as KeyboardNavTargetLike;
  const tag = typeof el.tagName === "string" ? el.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (el.isContentEditable) return true;
  const ceAttr = el.getAttribute?.("contenteditable");
  if (ceAttr === "" || ceAttr === "true" || ceAttr === "plaintext-only") {
    return true;
  }
  if (
    el.closest?.(
      'input, textarea, select, [contenteditable="true"], [contenteditable=""], [contenteditable="plaintext-only"], [role="dialog"], dialog',
    )
  ) {
    return true;
  }
  if (key === "Enter") {
    if (tag === "BUTTON" || tag === "A" || tag === "SUMMARY") return true;
    if (el.closest?.('button, a, [role="button"], [role="link"], summary')) {
      return true;
    }
  }
  return false;
}

export function isKeyboardNavSuppressed(
  event: {
    defaultPrevented?: boolean;
    metaKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    key?: string;
    target?: unknown;
  },
  activeElement?: unknown,
): boolean {
  if (event.defaultPrevented) return true;
  if (event.metaKey || event.ctrlKey || event.altKey) return true;
  if (isInteractiveOrEditableNode(event.target, event.key)) return true;
  if (isInteractiveOrEditableNode(activeElement, event.key)) return true;
  return false;
}

export function nextApprovalSelectionIndex(
  currentIndex: number,
  totalCount: number,
  key: "j" | "k",
): number {
  if (totalCount <= 0) return -1;
  if (key === "j") {
    if (currentIndex < 0) return 0;
    return Math.min(totalCount - 1, currentIndex + 1);
  }
  if (currentIndex < 0) return totalCount - 1;
  return Math.max(0, currentIndex - 1);
}

export function applyResolvedRows(
  rows: readonly WorkspaceApproval[],
  updated: readonly WorkspaceApproval[],
  currentView: ApprovalViewTab,
): WorkspaceApproval[] {
  const byId = new Map(updated.map((item) => [item.id, item]));
  if (
    currentView === "pending" ||
    currentView === "needs_me" ||
    currentView === "pending_veto"
  ) {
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
  ["needs_me", "Needs me", "Needs my approval", UserCheck],
  ["pending", "Pending", "Pending approvals", Hourglass],
  ["pending_veto", "Veto window", "Veto window approvals", Clock],
  ["approved", "Approved", "Approved", CheckCircle],
  ["rejected", "Rejected", "Rejected", XCircle],
  ["vetoed", "Vetoed", "Vetoed", XCircle],
  ["expired", "Expired", "Expired approvals", Clock],
  ["all", "All", "All approvals", Tray],
] as const;

const TIER_TONE: Record<ActionRiskTier, string> = {
  read: "",
  internal_write: "",
  external_effect: " warn",
  admin: " warn",
};
export const STATUS_TONE: Record<ApprovalStatus, string> = {
  pending: "",
  pending_veto: " warn",
  approved: " success",
  rejected: " danger",
  vetoed: " danger",
  expired: " warn",
};

async function countPending(actions: ActionClient) {
  const value = WorkspaceApprovalPendingCount.parse(
    await actions.execute("workspace.approval.count", { limit: 99 }),
  );
  return { value: value.pending, more: value.more };
}

async function countNeedsMe(actions: ActionClient) {
  const value = WorkspaceApprovalPendingCount.parse(
    await actions.execute("workspace.approval.count", {
      needsMe: true,
      limit: 99,
    }),
  );
  return { value: value.pending, more: value.more };
}

export function formatExpiryCountdown(
  expiresAt: string,
  nowMs: number = Date.now(),
): string {
  const targetMs = Date.parse(expiresAt);
  if (!Number.isFinite(targetMs)) return expiresAt;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "Expired";
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) return `Expires in ${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) {
    return minutes > 0
      ? `Expires in ${hours}h ${minutes}m`
      : `Expires in ${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `Expires in ${days}d ${remHours}h` : `Expires in ${days}d`;
}

export function formatVetoCountdown(
  vetoExpiresAt: string,
  nowMs: number = Date.now(),
): string {
  const targetMs = Date.parse(vetoExpiresAt);
  if (!Number.isFinite(targetMs)) return vetoExpiresAt;
  const diffMs = targetMs - nowMs;
  if (diffMs <= 0) return "Auto-running soon";
  const totalMinutes = Math.ceil(diffMs / 60_000);
  if (totalMinutes < 60) return `Auto-runs in ${totalMinutes}m`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours < 24) {
    return minutes > 0
      ? `Auto-runs in ${hours}h ${minutes}m`
      : `Auto-runs in ${hours}h`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0
    ? `Auto-runs in ${days}d ${remHours}h`
    : `Auto-runs in ${days}d`;
}

export function VetoWindowNotice({
  approval,
  nowMs = Date.now(),
}: {
  approval: Pick<WorkspaceApproval, "status" | "vetoExpiresAt">;
  nowMs?: number;
}) {
  if (approval.status !== "pending_veto") return null;
  const formattedTime = approval.vetoExpiresAt
    ? formatDateTime(approval.vetoExpiresAt)
    : "scheduled deadline";
  return (
    <div className="notice warn approvals-veto-banner" role="note">
      <p>
        <strong>
          Auto-runs at{" "}
          {approval.vetoExpiresAt ? (
            <time dateTime={approval.vetoExpiresAt}>{formattedTime}</time>
          ) : (
            formattedTime
          )}{" "}
          unless cancelled
        </strong>
        {approval.vetoExpiresAt
          ? ` (${formatVetoCountdown(approval.vetoExpiresAt, nowMs)})`
          : ""}
        . You can cancel (veto) this request, edit its input for manual review,
        or run it immediately as a human confirmation.
      </p>
    </div>
  );
}

export function ApprovalPolicyBadges({
  approval,
  nowMs = Date.now(),
  compact = false,
}: {
  approval: WorkspaceApproval;
  nowMs?: number;
  compact?: boolean;
}) {
  const trace = approval.policyDecision ?? null;
  const requiredRole =
    approval.requiredApproverRole ?? trace?.requiredApproverRole ?? null;
  const requireFourEyes = Boolean(
    approval.requireFourEyes || trace?.requireFourEyes,
  );
  const matchedChecks = trace?.matchedExtraCheckIds ?? [];
  const hasAny =
    Boolean(trace) ||
    requiredRole === "owner_only" ||
    requireFourEyes ||
    (approval.status === "pending" && Boolean(approval.expiresAt)) ||
    (approval.status === "pending_veto" && Boolean(approval.vetoExpiresAt));
  if (!hasAny) return null;

  return (
    <div
      className={
        compact ? "approvals-policy-badges" : "approvals-policy-detail-badges"
      }
    >
      {trace && (
        <span
          className="badge"
          title={`Deciding layer: ${trace.decidingLayer}`}
        >
          {DECIDING_LAYER_LABELS[trace.decidingLayer]}
        </span>
      )}
      {matchedChecks.length > 0 && (
        <span
          className="badge warn"
          title={`Matched extra checks: ${matchedChecks.join(", ")}`}
        >
          {compact && matchedChecks.length > 1
            ? `${matchedChecks.length} extra checks`
            : `Check: ${matchedChecks.join(", ")}`}
        </span>
      )}
      {requiredRole === "owner_only" && (
        <span className="badge warn">Owner only</span>
      )}
      {requireFourEyes && <span className="badge">Four-eyes</span>}
      {approval.status === "pending_veto" && approval.vetoExpiresAt && (
        <span className="badge warn" title={formatDateTime(approval.vetoExpiresAt)}>
          <time dateTime={approval.vetoExpiresAt}>
            {formatVetoCountdown(approval.vetoExpiresAt, nowMs)}
          </time>
        </span>
      )}
      {approval.status === "pending" && approval.expiresAt && (
        <span className="badge" title={formatDateTime(approval.expiresAt)}>
          <time dateTime={approval.expiresAt}>
            {formatExpiryCountdown(approval.expiresAt, nowMs)}
          </time>
        </span>
      )}
    </div>
  );
}

const STRICT_EMAIL_CSP_META =
  `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">`;
const META_TAG_RE =
  /<meta(?=\s|\/|>)(?:(?:[^>"']|"[^"]*"|'[^']*')*>|[^>]*>)/gi;
const BASE_TAG_RE =
  /<base(?=\s|\/|>)(?:(?:[^>"']|"[^"]*"|'[^']*')*>|[^>]*>)/gi;
const CSP_HTTP_EQUIV_RE =
  /\bhttp-equiv\s*=\s*(?:"\s*content-security-policy(?:-report-only)?\s*"|'\s*content-security-policy(?:-report-only)?\s*'|content-security-policy(?:-report-only)?(?=\s|\/|>|$))/i;

/**
 * Neutralize attacker-supplied CSP/base tags in email HTML and wrap inside a
 * clean document whose `<head>` leads with a strict Content-Security-Policy.
 */
export function buildSandboxedEmailSrcDoc(rawHtml: string): string {
  let sanitized = rawHtml;
  let previous: string;
  do {
    previous = sanitized;
    sanitized = sanitized
      .replace(BASE_TAG_RE, "")
      .replace(META_TAG_RE, (tag) => (CSP_HTTP_EQUIV_RE.test(tag) ? "" : tag));
  } while (sanitized !== previous);

  return `<!doctype html><html><head>${STRICT_EMAIL_CSP_META}</head><body>${sanitized}</body></html>`;
}

/**
 * Strict CSP sandboxed preview for rendered outbound messages.
 * HTML bodies are ALWAYS rendered inside `<iframe sandbox="" referrerPolicy="no-referrer" />`
 * (never `allow-scripts` or `allow-same-origin`), with an optional plain-text toggle.
 */
export function RenderedPreviewBody({
  preview,
}: {
  preview: z.infer<typeof ApprovalRenderedPreview>;
}) {
  const [showPlainText, setShowPlainText] = useState(false);
  const hasTextBody = Boolean(preview.textBody && preview.textBody.trim().length > 0);

  useEffect(() => {
    setShowPlainText(false);
  }, [preview.body, preview.bodyFormat, preview.textBody]);

  if (preview.bodyFormat === "html") {
    return (
      <>
        <div className="approvals-preview-header">
          <span className="record-caption">
            {showPlainText ? "Plain-text fallback" : "Sandboxed HTML preview"}
          </span>
          <button
            type="button"
            className="quiet"
            onClick={() => setShowPlainText((prev) => !prev)}
          >
            {showPlainText ? "Show rendered" : "View plain text"}
          </button>
        </div>
        {showPlainText ? (
          hasTextBody ? (
            <pre tabIndex={0} className="approvals-excerpt">
              {preview.textBody}
            </pre>
          ) : (
            <p className="record-caption">
              No plain-text fallback was provided for this HTML message.
            </p>
          )
        ) : (
          <iframe
            className="approvals-html-preview"
            sandbox=""
            referrerPolicy="no-referrer"
            srcDoc={buildSandboxedEmailSrcDoc(preview.body)}
            title="Email HTML preview"
          />
        )}
      </>
    );
  }

  if (hasTextBody) {
    return (
      <>
        <div className="approvals-preview-header">
          <span className="record-caption">
            {showPlainText ? "Plain-text alternative" : "Rendered preview"}
          </span>
          <button
            type="button"
            className="quiet"
            onClick={() => setShowPlainText((prev) => !prev)}
          >
            {showPlainText ? "Show rendered" : "View plain text"}
          </button>
        </div>
        <pre tabIndex={0} className="approvals-excerpt">
          {showPlainText ? preview.textBody : preview.body}
        </pre>
      </>
    );
  }

  return (
    <pre tabIndex={0} className="approvals-excerpt">
      {preview.body}
    </pre>
  );
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatDiffValue(value: unknown): string {
  if (value === undefined) return "(unset)";
  if (typeof value === "string") return value;
  return JSON.stringify(value, null, 2) ?? String(value);
}

export interface InputDiffEntry {
  key: string;
  beforeText: string;
  afterText: string;
  changed: boolean;
}

export function computeInputDiff(
  before: unknown,
  after: unknown,
): InputDiffEntry[] {
  if (isPlainRecord(before) && isPlainRecord(after)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])];
    return keys
      .map((key) => {
        const beforeText = formatDiffValue(before[key]);
        const afterText = formatDiffValue(after[key]);
        return {
          key,
          beforeText,
          afterText,
          changed: beforeText !== afterText,
        };
      })
      .filter((entry) => entry.changed);
  }
  const beforeText = formatDiffValue(before);
  const afterText = formatDiffValue(after);
  if (beforeText === afterText) return [];
  return [{ key: "input", beforeText, afterText, changed: true }];
}

export function applyEditedApprovalFields(
  baseInput: unknown,
  fieldUpdates: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const base = isPlainRecord(baseInput) ? { ...baseInput } : {};
  for (const [key, value] of Object.entries(fieldUpdates)) {
    if (key === "expectedVersion") continue;
    base[key] = value;
  }
  return base;
}

function InputDiffView({
  title,
  before,
  after,
}: {
  title: string;
  before: unknown;
  after: unknown;
}) {
  const entries = computeInputDiff(before, after);
  if (entries.length === 0) return null;
  return (
    <section className="approvals-payload" aria-label={title}>
      <h3>{title}</h3>
      <div className="approvals-diff-list">
        {entries.map((entry) => (
          <div key={entry.key} className="approvals-diff-item">
            <header>
              <code className="approvals-mono">{entry.key}</code>
            </header>
            <div className="approvals-diff-grid">
              <div className="approvals-diff-pane approvals-diff-before">
                <small>Before</small>
                <pre tabIndex={0}>{entry.beforeText}</pre>
              </div>
              <div className="approvals-diff-pane approvals-diff-after">
                <small>After</small>
                <pre tabIndex={0}>{entry.afterText}</pre>
              </div>
            </div>
          </div>
        ))}
      </div>
    </section>
  );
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
  const router = useRouter({ warn: false }) as AnyRouter | undefined;
  const canManage = actions.permissions.includes("approval:manage");
  const canWriteMemory = actions.permissions.includes("memory:write");

  const routerSearch = (
    router as
      | { state?: { location?: { search?: Record<string, unknown> } } }
      | undefined
  )?.state?.location?.search;
  const initialWindowSearch =
    typeof window !== "undefined" ? window.location.search : "";
  const [localView, setLocalView] = useState<ApprovalPanelView>(() =>
    resolveRequestedApprovalView(
      viewState?.value,
      initialWindowSearch,
      routerSearch,
    ),
  );

  const liveSearch =
    typeof window !== "undefined" ? window.location.search : "";
  const requested = useMemo(
    () =>
      viewState
        ? resolveRequestedApprovalView(
            viewState.value,
            liveSearch,
            routerSearch,
          )
        : localView,
    [viewState, liveSearch, routerSearch, localView],
  );
  const policyView = requested === POLICY_VIEW;
  const slackView = requested === SLACK_VIEW;
  const [activeTab, , title] =
    VIEWS.find(([value]) => value === requested) ?? VIEWS[1];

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
  const [needsMeCount, setNeedsMeCount] = useState<{
    value: number;
    more: boolean;
  } | null>(null);
  const [memberNames, setMemberNames] = useState<Map<string, string>>(
    () => new Map(),
  );
  const [editableFieldsByAction, setEditableFieldsByAction] = useState<
    Map<string, readonly string[]>
  >(() => new Map());
  const [grantableActions, setGrantableActions] = useState<Set<string>>(
    () => new Set(DEFAULT_GRANTABLE_ACTIONS),
  );
  const [trustGrantPrefill, setTrustGrantPrefill] =
    useState<TrustGrantPrefill | null>(null);
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const [nowMs, setNowMs] = useState(() => Date.now());

  const [inspecting, setInspecting] = useState<WorkspaceApproval | null>(null);
  const [mode, setMode] = useState<
    "review" | "edit" | "reject" | "redraft" | "veto" | "run_now"
  >("review");
  const [cancelled, setCancelled] = useState<
    "edit" | "reject" | "redraft" | "veto" | "run_now" | null
  >(null);
  const [editedInputJson, setEditedInputJson] = useState("");
  const [editEditorMode, setEditEditorMode] = useState<"structured" | "json">(
    "structured",
  );
  const [note, setNote] = useState("");
  const [redraftFeedback, setRedraftFeedback] = useState("");
  const [focusedRowId, setFocusedRowId] = useState<string | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);

  // Explicit human-confirmed Business Memory capture
  const [memoryOpen, setMemoryOpen] = useState(false);
  const [memoryKind, setMemoryKind] = useState<MemoryEntryKind>("decision");
  const [memoryScopeKind, setMemoryScopeKind] =
    useState<MemoryScopeKind>("workspace");
  const [memoryTitle, setMemoryTitle] = useState("");
  const [memoryBody, setMemoryBody] = useState("");
  const [memoryTagsText, setMemoryTagsText] = useState("approval-guidance");
  const [memorySaving, setMemorySaving] = useState(false);
  const [memoryError, setMemoryError] = useState("");
  const [memorySuccess, setMemorySuccess] = useState("");
  const [memoryPendingApproval, setMemoryPendingApproval] =
    useState<PendingApprovalOutcomeDescriptor | null>(null);

  const detailDialog = useRef<HTMLDialogElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  const activeTabRef = useRef<ApprovalViewTab>(activeTab);
  activeTabRef.current = activeTab;
  const epoch = useRef(0);
  const inspectEpoch = useRef(0);
  const rowKeys = useRef(new Map<string, string>());
  const batchKey = useRef<BatchKeyState | null>(null);
  const lastDeepLinkedId = useRef<string | null>(null);

  function syncUrlAndViewState(
    nextView: ApprovalPanelView,
    inspectingId: string | null,
  ) {
    if (router) {
      const current = router.state.location;
      const nextSearch = buildApprovalNavigationSearch(
        current.search,
        nextView,
        inspectingId,
      );
      const stringify =
        router.options.stringifySearch ?? defaultStringifySearch;
      void router.navigate({
        href:
          current.pathname +
          stringify(nextSearch) +
          (current.hash ? `#${current.hash.replace(/^#/, "")}` : ""),
        replace: true,
      });
      return;
    }

    if (viewState) {
      const nextState: Record<string, unknown> = {};
      if (nextView !== "pending") nextState["view"] = nextView;
      if (inspectingId) nextState["id"] = inspectingId;
      viewState.replace(nextState);
    }

    if (typeof window !== "undefined") {
      const url = new URL(window.location.href);
      if (nextView !== "pending") url.searchParams.set("view", nextView);
      else url.searchParams.delete("view");
      if (inspectingId) url.searchParams.set("id", inspectingId);
      else url.searchParams.delete("id");
      window.history.replaceState(null, "", url.pathname + url.search + url.hash);
    }
  }

  useEffect(() => {
    batchKey.current = null;
  }, [selected]);

  useEffect(() => {
    if (policyView || slackView) return;
    void load(undefined, false);
  }, [
    activeTab,
    policyView,
    slackView,
    riskTier,
    requesterKindFilter,
    batchIdFilter,
    agentId,
    refresh,
  ]);

  useEffect(() => {
    let live = true;
    const count = () => {
      void countPending(actions)
        .then((value) => {
          if (live) setPendingCount(value);
        })
        .catch(() => undefined);
      void countNeedsMe(actions)
        .then((value) => {
          if (live) setNeedsMeCount(value);
        })
        .catch(() => undefined);
    };
    count();
    window.addEventListener(BADGE_REFRESH_EVENT, count);
    return () => {
      live = false;
      window.removeEventListener(BADGE_REFRESH_EVENT, count);
    };
  }, [actions, refresh]);

  useEffect(() => {
    let live = true;
    void actions
      .execute("workspace.approval.policy.catalog", {})
      .then((raw) => {
        if (!live) return;
        const parsed = ApprovalPolicyCatalogResult.safeParse(raw);
        if (!parsed.success) return;
        const map = new Map<string, readonly string[]>();
        const grantable = new Set<string>();
        for (const action of parsed.data.actions) {
          map.set(action.name, action.editableApprovalFields);
          if (action.allowPolicyGrant) grantable.add(action.name);
        }
        setEditableFieldsByAction(map);
        setGrantableActions(grantable);
        setCatalogLoaded(true);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [actions]);

  useEffect(() => {
    const hasVetoItems =
      inspecting?.status === "pending_veto" ||
      rows.some((row) => row.status === "pending_veto");
    if (!hasVetoItems) return;
    setNowMs(Date.now());
    const timer = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [inspecting?.status, rows]);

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

  // Sync top-level URL query params (?view=... & ?id=...) on mount and popstate.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleLocation = () => {
      const params = new URLSearchParams(window.location.search);
      const topView = params.get("view");
      if (isValidApprovalPanelView(topView)) {
        setLocalView(topView);
        if (viewState && viewState.value["view"] !== topView) {
          syncUrlAndViewState(
            topView,
            resolveDeepLinkedApprovalId(window.location.search, viewState.value),
          );
        }
      }
      const deepId = resolveDeepLinkedApprovalId(
        window.location.search,
        viewState?.value,
      );
      if (deepId && deepId !== lastDeepLinkedId.current) {
        lastDeepLinkedId.current = deepId;
        void openDetailsById(deepId);
      }
    };
    handleLocation();
    window.addEventListener("popstate", handleLocation);
    return () => window.removeEventListener("popstate", handleLocation);
  }, [actions]);

  useEffect(() => {
    if (focusedRowId && !rows.some((row) => row.id === focusedRowId)) {
      setFocusedRowId(null);
    }
  }, [focusedRowId, rows]);

  useEffect(() => {
    if (typeof window === "undefined" || policyView || slackView) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (inspecting || batchReviewOpen) return;
      if (event.key !== "j" && event.key !== "k" && event.key !== "Enter") {
        return;
      }
      if (isKeyboardNavSuppressed(event, document.activeElement)) return;
      if (rows.length === 0) return;

      if (event.key === "j" || event.key === "k") {
        event.preventDefault();
        const currentIndex = focusedRowId
          ? rows.findIndex((row) => row.id === focusedRowId)
          : -1;
        const nextIndex = nextApprovalSelectionIndex(
          currentIndex,
          rows.length,
          event.key,
        );
        const nextRow = nextIndex >= 0 ? rows[nextIndex] : undefined;
        if (nextRow) setFocusedRowId(nextRow.id);
        return;
      }

      if (event.key === "Enter" && focusedRowId) {
        const target = rows.find((row) => row.id === focusedRowId);
        if (!target) return;
        event.preventDefault();
        void openDetails(target);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [policyView, slackView, inspecting, batchReviewOpen, rows, focusedRowId]);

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
          ...(activeTab === "needs_me"
            ? { needsMe: true }
            : activeTab !== "all"
              ? { status: activeTab }
              : {}),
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
    setRows((old) => applyResolvedRows(old, updated, activeTabRef.current));
  }

  function resetMemoryCapture() {
    setMemoryOpen(false);
    setMemoryError("");
    setMemorySuccess("");
    setMemoryPendingApproval(null);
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
    const refreshToken = ++inspectEpoch.current;
    try {
      const { saved, refreshed } = await saveApprovalDraftEdit(
        actions,
        target,
        parsedInput,
        note,
      );
      setRows((old) => old.map((r) => (r.id === saved.id ? saved : r)));
      setInspecting(saved);
      setEditedInputJson(JSON.stringify(saved.input, null, 2));
      setMode("review");
      setNote("");
      setNotice(
        `Saved draft edit (v${saved.contentVersion ?? 1}) for ${approvalDisplayLabel(saved)}.`,
      );
      if (refreshed && inspectEpoch.current === refreshToken) {
        setRows((old) =>
          old.map((r) => (r.id === refreshed.id ? refreshed : r)),
        );
        setInspecting(refreshed);
        setEditedInputJson(JSON.stringify(refreshed.input, null, 2));
      }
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

  async function confirmRedraft() {
    const target = inspecting;
    if (loading || pending || !canManage || !target || !canRequestRedraft(target)) {
      return;
    }
    setPending(true);
    setDialogError(null);
    setNotice("");
    const key =
      rowKeys.current.get(`redraft:${target.id}`) ?? crypto.randomUUID();
    rowKeys.current.set(`redraft:${target.id}`, key);
    try {
      const updated = WorkspaceApproval.parse(
        await actions.execute(
          "workspace.approval.reject",
          buildRedraftRejectInput(target, redraftFeedback, note),
          key,
        ),
      );
      rowKeys.current.delete(`redraft:${target.id}`);
      applyResolved([updated]);
      closeDetails();
      setNotice(
        `Requested agent redraft for ${approvalDisplayLabel(updated)}.`,
      );
    } catch (cause) {
      setDialogError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function confirmVeto() {
    const target = inspecting;
    if (loading || pending || !canManage || !target) return;
    setPending(true);
    setDialogError(null);
    setNotice("");
    const key = rowKeys.current.get(`veto:${target.id}`) ?? crypto.randomUUID();
    rowKeys.current.set(`veto:${target.id}`, key);
    try {
      const updated = await vetoWorkspaceApproval(actions, target, note, key);
      rowKeys.current.delete(`veto:${target.id}`);
      applyResolved([updated]);
      closeDetails();
      setNotice(`Cancelled (vetoed) ${approvalDisplayLabel(updated)}.`);
    } catch (cause) {
      setDialogError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function quickVetoRow(row: WorkspaceApproval) {
    if (loading || pending || !canManage) return;
    setPending(true);
    setError("");
    setNotice("");
    const key = rowKeys.current.get(`veto:${row.id}`) ?? crypto.randomUUID();
    rowKeys.current.set(`veto:${row.id}`, key);
    try {
      const updated = await vetoWorkspaceApproval(
        actions,
        row,
        "Vetoed in Approvals Inbox",
        key,
      );
      rowKeys.current.delete(`veto:${row.id}`);
      applyResolved([updated]);
      setNotice(`Cancelled (vetoed) ${approvalDisplayLabel(updated)}.`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  async function confirmRunNow() {
    const target = inspecting;
    if (loading || pending || !canManage || !target) return;
    setPending(true);
    setDialogError(null);
    setNotice("");
    const key =
      rowKeys.current.get(`runNow:${target.id}`) ?? crypto.randomUUID();
    rowKeys.current.set(`runNow:${target.id}`, key);
    try {
      const updated = await runNowWorkspaceApproval(actions, target, note, key);
      rowKeys.current.delete(`runNow:${target.id}`);
      applyResolved([updated]);
      closeDetails();
      setNotice(`Executed ${approvalDisplayLabel(updated)} immediately.`);
    } catch (cause) {
      setDialogError(errorText(cause));
    } finally {
      setPending(false);
    }
  }

  function startTrustGrantFromApproval(row: WorkspaceApproval) {
    const prefill = buildTrustGrantPrefillFromApproval(row);
    if (!prefill) return;
    setTrustGrantPrefill(prefill);
    if (inspecting) {
      inspectEpoch.current += 1;
      lastDeepLinkedId.current = null;
      setInspecting(null);
    }
    setNotice("");
    setLocalView(POLICY_VIEW);
    syncUrlAndViewState(POLICY_VIEW, null);
    navigation?.close();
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

  async function openDetailsById(id: string) {
    const token = ++inspectEpoch.current;
    setMode("review");
    setCancelled(null);
    setNote("");
    setDialogError(null);
    resetMemoryCapture();
    setDetails("loading");
    setAcknowledged(false);
    try {
      const fresh = WorkspaceApproval.parse(
        await actions.execute("workspace.approval.get", { id }),
      );
      if (inspectEpoch.current !== token) return;
      lastDeepLinkedId.current = fresh.id;
      setEditedInputJson(JSON.stringify(fresh.input, null, 2));
      setEditEditorMode("structured");
      setInspecting(fresh);
      setDetails("loaded");
    } catch (cause) {
      if (inspectEpoch.current !== token) return;
      setError(errorText(cause));
    }
  }

  async function openDetails(
    row: WorkspaceApproval,
    initialMode: "review" | "veto" | "run_now" = "review",
  ) {
    if (loading || pending) return;
    const token = ++inspectEpoch.current;
    lastDeepLinkedId.current = row.id;
    setMode(initialMode);
    setCancelled(null);
    setNote("");
    setDialogError(null);
    resetMemoryCapture();
    setEditedInputJson(JSON.stringify(row.input, null, 2));
    setEditEditorMode("structured");
    setInspecting(row);
    setDetails("loading");
    setAcknowledged(false);
    syncUrlAndViewState(requested, row.id);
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
    lastDeepLinkedId.current = null;
    setMode("review");
    setCancelled(null);
    setDialogError(null);
    setNote("");
    setRedraftFeedback("");
    resetMemoryCapture();
    setInspecting(null);
    syncUrlAndViewState(requested, null);
  }

  function cancelForm() {
    if (mode !== "review") setCancelled(mode);
    setMode("review");
    setDialogError(null);
  }

  function show(view: ApprovalPanelView) {
    setNotice("");
    setLocalView(view);
    syncUrlAndViewState(view, inspecting?.id ?? null);
    navigation?.close();
  }

  function openMemoryForm() {
    if (!inspecting || !canWriteMemory) return;
    // Prefill ONLY from the human's note/guidance — NEVER auto-save AI drafts!
    const humanNote = note.trim() || inspecting.resolutionNote?.trim() || "";
    setMemoryKind("decision");
    setMemoryScopeKind("workspace");
    setMemoryTitle(`Approval guidance: ${approvalDisplayLabel(inspecting)}`.slice(0, 200));
    setMemoryBody(humanNote);
    setMemoryTagsText("approval-guidance");
    setMemoryError("");
    setMemorySuccess("");
    setMemoryPendingApproval(null);
    setMemoryOpen(true);
  }

  async function submitMemoryEntry(event: FormEvent) {
    event.preventDefault();
    if (!inspecting || !canWriteMemory || memorySaving) return;
    setMemoryError("");
    setMemorySuccess("");
    setMemoryPendingApproval(null);

    const parsed = buildMemoryEntryFromApproval({
      approvalId: inspecting.id,
      kind: memoryKind,
      title: memoryTitle,
      humanGuidance: memoryBody,
      scopeKind: memoryScopeKind,
      tagsText: memoryTagsText,
    });
    if (!parsed.success) {
      setMemoryError(
        parsed.error.issues[0]?.message ??
          "Title and guidance body are required.",
      );
      return;
    }

    setMemorySaving(true);
    try {
      const outcome = await saveApprovalMemoryEntry(actions, parsed.data);
      if (outcome.kind === "pending_approval") {
        setMemoryPendingApproval(outcome.pendingApproval);
        setMemoryOpen(false);
      } else {
        setMemorySuccess("Saved guidance to Business Memory.");
        setMemoryOpen(false);
      }
    } catch (cause) {
      setMemoryError(errorText(cause));
    } finally {
      setMemorySaving(false);
    }
  }

  const pendingRows = rows.filter((row) => row.status === "pending");
  const hasFilters = Boolean(
    riskTier || requesterKindFilter || batchIdFilter || agentId,
  );
  // Needs-me and Pending views hold only pending rows, so the Status column would repeat itself.
  const showStatus = activeTab !== "pending" && activeTab !== "needs_me";
  // A request whose action describes itself is read before it is approved,
  // so it is never part of a batch.
  const batchRows = pendingRows.filter((row) => !row.reviewIndividually);
  const selectable = canManage && pendingRows.length > 0;
  const allPendingSelected =
    batchRows.length > 0 && batchRows.every((row) => selected.has(row.id));
  // What the opened request will do is unknown: its description could not be
  // built, or the request could not be read again.
  const unseen = Boolean(
    (inspecting?.status === "pending" ||
      inspecting?.status === "pending_veto") &&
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

  const editableFields = useMemo(() => {
    if (!inspecting) return [];
    const fields = editableFieldsByAction.get(inspecting.action) ?? [];
    return fields.filter((field) => field !== "expectedVersion");
  }, [inspecting, editableFieldsByAction]);

  const parsedEditedInput = useMemo(() => {
    try {
      return { ok: true as const, value: JSON.parse(editedInputJson) as unknown };
    } catch {
      return { ok: false as const, value: null };
    }
  }, [editedInputJson]);

  const canUseStructuredEditor = Boolean(
    inspecting &&
      editableFields.length > 0 &&
      isPlainRecord(inspecting.input) &&
      parsedEditedInput.ok &&
      isPlainRecord(parsedEditedInput.value),
  );

  const nav = (
    <nav aria-label="Approvals views">
      <div className="side-nav-group">
        <p className="side-nav-label">Requests</p>
        {VIEWS.map(([value, label, , Icon]) => {
          const badge =
            value === "needs_me"
              ? needsMeCount
              : value === "pending"
                ? pendingCount
                : null;
          return (
            <button
              key={value}
              type="button"
              className="side-nav-item"
              aria-current={
                !policyView && !slackView && activeTab === value
                  ? "page"
                  : undefined
              }
              disabled={pending}
              onClick={() => show(value)}
            >
              <Icon size={16} aria-hidden />
              <span>{label}</span>
              {badge && badge.value > 0 && (
                <span className="side-nav-count">
                  {badge.value}
                  {badge.more ? "+" : ""}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Settings</p>
        <button
          type="button"
          className="side-nav-item"
          aria-current={policyView ? "page" : undefined}
          disabled={pending}
          onClick={() => show(POLICY_VIEW)}
        >
          <SlidersHorizontal size={16} aria-hidden />
          <span>Policy</span>
        </button>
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

  if (policyView)
    return (
      <section className="module-page approvals-page" aria-label="Approvals">
        {navigation?.render(nav)}
        <header className="view-header">
          <div className="view-header-title">
            <h1 ref={heading} tabIndex={-1}>
              Approval policy
            </h1>
          </div>
        </header>
        <div className="view-body reading">
          <ApprovalPolicyPanel
            actions={actions}
            Dialog={Dialog}
            {...(confirm ? { confirm } : {})}
            prefillTrustGrant={trustGrantPrefill}
            onPrefillConsumed={() => setTrustGrantPrefill(null)}
            onChanged={() => setRefresh((value) => value + 1)}
          />
        </div>
      </section>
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
            onClick={() => show(POLICY_VIEW)}
          >
            Insights &amp; Replay
          </button>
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
                const rowClasses = [
                  selected.has(row.id) ? "selected" : "",
                  focusedRowId === row.id ? "approvals-row-focused" : "",
                ]
                  .filter(Boolean)
                  .join(" ");
                return (
                  <tr
                    key={row.id}
                    className={rowClasses || undefined}
                    data-focused={focusedRowId === row.id ? "true" : undefined}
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
                      {(row.redraftAttempt ?? 0) > 0 && (
                        <span className="badge">
                          Redraft #{row.redraftAttempt}
                        </span>
                      )}
                      <ApprovalPolicyBadges approval={row} nowMs={nowMs} compact />
                      {row.status === "pending_veto" && (
                        <div className="approvals-veto-row-meta">
                          <span className="record-caption">
                            Auto-runs at{" "}
                            {row.vetoExpiresAt
                              ? formatDateTime(row.vetoExpiresAt)
                              : "scheduled deadline"}{" "}
                            unless cancelled
                          </span>
                          {canManage && (
                            <span className="approvals-veto-row-actions">
                              <button
                                type="button"
                                className="quiet danger"
                                disabled={loading || pending}
                                onClick={() => void quickVetoRow(row)}
                              >
                                Cancel / Veto
                              </button>
                              <button
                                type="button"
                                className="quiet"
                                disabled={loading || pending}
                                onClick={() => void openDetails(row, "run_now")}
                              >
                                Run Now
                              </button>
                            </span>
                          )}
                        </div>
                      )}
                      {canCreateTrustGrantFromApproval(row, grantableActions) && (
                        <div className="approvals-veto-row-meta">
                          <button
                            type="button"
                            className="quiet"
                            disabled={loading || pending}
                            onClick={() => startTrustGrantFromApproval(row)}
                          >
                            Create trust grant from this…
                          </button>
                        </div>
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
            ) : activeTab === "needs_me" ? (
              <>
                <UserCheck size={20} aria-hidden />
                <h2>Nothing waiting on you</h2>
                <p>
                  Pending requests that match your role, four-eyes rules, and
                  direct confirmation requirements appear here.
                </p>
              </>
            ) : activeTab === "pending" ? (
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
            ) : activeTab === "pending_veto" ? (
              <>
                <Clock size={20} aria-hidden />
                <h2>No active veto windows</h2>
                <p>
                  Actions running under a veto-window trust grant appear here
                  until they execute automatically or are cancelled.
                </p>
              </>
            ) : (
              <>
                <CheckCircle size={20} aria-hidden />
                <h2>
                  {activeTab === "approved"
                    ? "Nothing approved yet"
                    : activeTab === "rejected"
                      ? "Nothing rejected yet"
                      : activeTab === "vetoed"
                        ? "Nothing vetoed yet"
                        : activeTab === "expired"
                          ? "Nothing expired yet"
                          : "No approval requests yet"}
                </h2>
                <p>
                  {activeTab === "expired"
                    ? "Pending requests whose approval window elapses appear here."
                    : activeTab === "vetoed"
                      ? "Veto-window executions cancelled before auto-run appear here."
                      : "Requests appear here with who resolved them and the input that ran."}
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
                {(inspecting.redraftAttempt ?? 0) > 0 && (
                  <span className="badge">
                    Redraft #{inspecting.redraftAttempt}
                  </span>
                )}
                {inspecting.originalInput != null && (
                  <span className="badge">Edited</span>
                )}
              </p>
            </header>
            <ApprovalPolicyBadges approval={inspecting} nowMs={nowMs} />
            <VetoWindowNotice approval={inspecting} nowMs={nowMs} />
            {canCreateTrustGrantFromApproval(inspecting, grantableActions) && (
              <div className="approvals-veto-row-meta">
                <button
                  type="button"
                  className="quiet"
                  disabled={pending}
                  onClick={() => startTrustGrantFromApproval(inspecting)}
                >
                  Create trust grant from this…
                </button>
              </div>
            )}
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
              {inspecting.policyDecision && (
                <>
                  <dt>Policy layer</dt>
                  <dd>
                    {DECIDING_LAYER_LABELS[inspecting.policyDecision.decidingLayer]}{" "}
                    (<code>{inspecting.policyDecision.decidingLayer}</code>)
                  </dd>
                </>
              )}
              {inspecting.expiresAt && (
                <>
                  <dt>Expires</dt>
                  <dd>
                    <time dateTime={inspecting.expiresAt}>
                      {formatDateTime(inspecting.expiresAt)}
                    </time>
                  </dd>
                </>
              )}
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
              {inspecting.redraftFeedback && (
                <>
                  <dt>Redraft feedback</dt>
                  <dd>
                    <pre className="approvals-excerpt">
                      {inspecting.redraftFeedback}
                    </pre>
                  </dd>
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
                <RenderedPreviewBody preview={inspecting.renderedPreview} />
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
              <>
                <InputDiffView
                  title="Input changes"
                  before={inspecting.originalInput}
                  after={inspecting.input}
                />
                <section className="approvals-payload">
                  <h3>Original agent input</h3>
                  <pre tabIndex={0}>
                    {JSON.stringify(inspecting.originalInput, null, 2)}
                  </pre>
                </section>
              </>
            )}

            <MemoryCaptureOutcomeNotice
              successMessage={memorySuccess}
              pendingApproval={memoryPendingApproval}
            />

            {canWriteMemory && (
              <div className="approvals-memory-trigger">
                {!memoryOpen ? (
                  <button
                    type="button"
                    className="quiet"
                    disabled={pending || memorySaving}
                    onClick={openMemoryForm}
                  >
                    Save to Business Memory
                  </button>
                ) : (
                  <form
                    className="approvals-memory-panel"
                    onSubmit={(event) => void submitMemoryEntry(event)}
                  >
                    <h3>Save guidance to Business Memory</h3>
                    <p className="record-caption">
                      Only the human guidance you confirm below is saved—AI
                      drafts are never saved automatically.
                    </p>
                    <fieldset className="record-fields" disabled={memorySaving}>
                      <div className="record-field-pair">
                        <label>
                          Entry kind
                          <select
                            value={memoryKind}
                            onChange={(event) =>
                              setMemoryKind(
                                event.target.value as MemoryEntryKind,
                              )
                            }
                          >
                            <option value="decision">Decision</option>
                            <option value="fact">Fact</option>
                            <option value="playbook">Playbook</option>
                            <option value="learning">Learning</option>
                          </select>
                        </label>
                        <label>
                          Scope
                          <select
                            value={memoryScopeKind}
                            onChange={(event) =>
                              setMemoryScopeKind(
                                event.target.value as MemoryScopeKind,
                              )
                            }
                          >
                            <option value="workspace">Workspace</option>
                            <option value="customer">Customer</option>
                            <option value="project">Project</option>
                          </select>
                        </label>
                      </div>
                      <label>
                        Title
                        <input
                          type="text"
                          required
                          maxLength={200}
                          value={memoryTitle}
                          onChange={(event) =>
                            setMemoryTitle(event.target.value)
                          }
                        />
                      </label>
                      <label>
                        Human guidance
                        <textarea
                          required
                          rows={3}
                          maxLength={20000}
                          placeholder="Write the rule, preference, or guidance you want agents to remember"
                          value={memoryBody}
                          onChange={(event) =>
                            setMemoryBody(event.target.value)
                          }
                        />
                      </label>
                      <label>
                        Tags (comma-separated)
                        <input
                          type="text"
                          value={memoryTagsText}
                          onChange={(event) =>
                            setMemoryTagsText(event.target.value)
                          }
                        />
                      </label>
                    </fieldset>
                    {memoryError && (
                      <p role="alert" className="notice danger">
                        {memoryError}
                      </p>
                    )}
                    <div className="dialog-actions">
                      <button
                        type="button"
                        className="quiet"
                        disabled={memorySaving}
                        onClick={() => setMemoryOpen(false)}
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        className="primary"
                        disabled={memorySaving}
                      >
                        {memorySaving ? "Saving…" : "Save memory entry"}
                      </button>
                    </div>
                  </form>
                )}
              </div>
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
              (inspecting.status === "pending" ||
                inspecting.status === "pending_veto") &&
              (mode === "edit" ? (
                <fieldset className="record-fields approvals-resolve">
                  <div className="approvals-edit-header">
                    <h3>Edit approval input</h3>
                    {canUseStructuredEditor && (
                      <button
                        type="button"
                        className="quiet"
                        disabled={pending}
                        onClick={() =>
                          setEditEditorMode((prev) =>
                            prev === "structured" ? "json" : "structured",
                          )
                        }
                      >
                        {editEditorMode === "structured"
                          ? "Raw JSON"
                          : "Structured fields"}
                      </button>
                    )}
                  </div>
                  {inspecting.status === "pending_veto" && (
                    <p className="notice warn" role="note">
                      Saving draft edits converts this veto-window approval to
                      manual review (<code>pending</code>) so it will not
                      auto-run until approved.
                    </p>
                  )}
                  {catalogLoaded && editableFields.length === 0 && (
                    <p className="record-caption">
                      This action has no allowlisted editable fields declared in
                      the catalog.
                    </p>
                  )}
                  {canUseStructuredEditor &&
                  editEditorMode === "structured" &&
                  parsedEditedInput.ok &&
                  isPlainRecord(parsedEditedInput.value) ? (
                    <div className="record-fields">
                      {editableFields.map((fieldKey) => {
                        const draftRecord = parsedEditedInput.value as Record<
                          string,
                          unknown
                        >;
                        const fieldVal = draftRecord[fieldKey];
                        const isLongText =
                          fieldKey === "body" ||
                          fieldKey === "bodyHtml" ||
                          fieldKey === "text" ||
                          fieldKey === "html" ||
                          fieldKey === "description" ||
                          fieldKey === "message" ||
                          fieldKey === "notes" ||
                          fieldKey === "reason";
                        const updateField = (nextValue: unknown) => {
                          const updatedObj = applyEditedApprovalFields(
                            draftRecord,
                            { [fieldKey]: nextValue },
                          );
                          setEditedInputJson(
                            JSON.stringify(updatedObj, null, 2),
                          );
                        };
                        if (typeof fieldVal === "boolean") {
                          return (
                            <label key={fieldKey} className="checkbox-label">
                              <input
                                type="checkbox"
                                checked={fieldVal}
                                disabled={pending}
                                onChange={(event) =>
                                  updateField(event.target.checked)
                                }
                              />
                              <span>{fieldKey}</span>
                            </label>
                          );
                        }
                        if (typeof fieldVal === "number") {
                          return (
                            <label key={fieldKey}>
                              {fieldKey}
                              <input
                                type="number"
                                value={String(fieldVal)}
                                disabled={pending}
                                onChange={(event) => {
                                  const num = Number(event.target.value);
                                  updateField(
                                    Number.isFinite(num)
                                      ? num
                                      : event.target.value,
                                  );
                                }}
                              />
                            </label>
                          );
                        }
                        if (
                          fieldVal !== null &&
                          typeof fieldVal === "object"
                        ) {
                          return (
                            <label key={fieldKey}>
                              {fieldKey} (JSON)
                              <textarea
                                className="approvals-json"
                                rows={4}
                                value={JSON.stringify(fieldVal, null, 2)}
                                disabled={pending}
                                onChange={(event) => {
                                  try {
                                    updateField(JSON.parse(event.target.value));
                                  } catch {
                                    // Keep editing via raw JSON fallback if partially typed.
                                  }
                                }}
                              />
                            </label>
                          );
                        }
                        if (isLongText) {
                          return (
                            <label key={fieldKey}>
                              {fieldKey}
                              <textarea
                                rows={5}
                                value={
                                  typeof fieldVal === "string" ? fieldVal : ""
                                }
                                disabled={pending}
                                onChange={(event) =>
                                  updateField(event.target.value)
                                }
                              />
                            </label>
                          );
                        }
                        return (
                          <label key={fieldKey}>
                            {fieldKey}
                            <input
                              type="text"
                              value={
                                fieldVal == null ? "" : String(fieldVal)
                              }
                              disabled={pending}
                              onChange={(event) =>
                                updateField(event.target.value)
                              }
                            />
                          </label>
                        );
                      })}
                    </div>
                  ) : (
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
                  )}
                  {parsedEditedInput.ok && (
                    <InputDiffView
                      title="Pending edit diff"
                      before={inspecting.input}
                      after={parsedEditedInput.value}
                    />
                  )}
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
                  <div className="dialog-actions approvals-detail-actions">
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
              ) : mode === "redraft" ? (
                <fieldset className="record-fields approvals-resolve">
                  <label>
                    Redraft feedback for agent
                    <textarea
                      autoFocus
                      rows={3}
                      maxLength={1000}
                      value={redraftFeedback}
                      disabled={pending}
                      placeholder="Explain what the agent should revise in the next draft"
                      onChange={(event) =>
                        setRedraftFeedback(event.target.value)
                      }
                    />
                  </label>
                  <label>
                    Resolution note (optional)
                    <textarea
                      rows={2}
                      maxLength={500}
                      value={note}
                      disabled={pending}
                      placeholder="Optional note on the approval record"
                      onChange={(event) => setNote(event.target.value)}
                    />
                  </label>
                  <p className="record-caption">
                    Rejects this draft and requests a revised agent draft (up to
                    2 redraft attempts).
                  </p>
                  <div className="dialog-actions approvals-detail-actions">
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
                      className="primary"
                      disabled={pending}
                      onClick={() => void confirmRedraft()}
                    >
                      {pending ? "Requesting…" : "Confirm Request Redraft"}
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
                  <div className="dialog-actions approvals-detail-actions">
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
              ) : mode === "veto" ? (
                <fieldset className="record-fields approvals-resolve">
                  <label>
                    Cancellation / veto note (optional)
                    <textarea
                      autoFocus
                      rows={3}
                      maxLength={500}
                      value={note}
                      disabled={pending}
                      placeholder="Explain why this scheduled execution was cancelled"
                      onChange={(event) => setNote(event.target.value)}
                    />
                  </label>
                  <p className="record-caption">
                    Cancelling (vetoing) prevents the action from auto-running.
                  </p>
                  <div className="dialog-actions approvals-detail-actions">
                    <button
                      type="button"
                      className="quiet"
                      disabled={pending}
                      onClick={cancelForm}
                    >
                      Back
                    </button>
                    <button
                      type="button"
                      className="danger primary"
                      disabled={pending}
                      onClick={() => void confirmVeto()}
                    >
                      {pending ? "Cancelling…" : "Confirm Cancel / Veto"}
                    </button>
                  </div>
                </fieldset>
              ) : mode === "run_now" ? (
                <fieldset className="record-fields approvals-resolve">
                  <p className="notice warn" role="note">
                    Confirm human execution: running now executes this action
                    immediately instead of waiting for{" "}
                    {inspecting.vetoExpiresAt
                      ? formatDateTime(inspecting.vetoExpiresAt)
                      : "the veto window to expire"}
                    .
                  </p>
                  <label>
                    Confirmation note (optional)
                    <textarea
                      autoFocus
                      rows={2}
                      maxLength={500}
                      value={note}
                      disabled={pending}
                      placeholder="Optional note recorded on immediate execution"
                      onChange={(event) => setNote(event.target.value)}
                    />
                  </label>
                  <div className="dialog-actions approvals-detail-actions">
                    <button
                      type="button"
                      className="quiet"
                      disabled={pending}
                      onClick={cancelForm}
                    >
                      Back
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={pending || approveBlocked}
                      onClick={() => void confirmRunNow()}
                    >
                      {pending ? "Running…" : "Confirm Run Now"}
                    </button>
                  </div>
                </fieldset>
              ) : inspecting.status === "pending_veto" ? (
                <div className="dialog-actions approvals-detail-actions">
                  <button
                    type="button"
                    className="danger"
                    autoFocus={cancelled === "veto"}
                    disabled={pending}
                    onClick={() => {
                      setNote("");
                      setDialogError(null);
                      setMode("veto");
                    }}
                  >
                    Cancel / Veto
                  </button>
                  <button
                    type="button"
                    autoFocus={cancelled === "edit"}
                    disabled={pending}
                    onClick={() => {
                      setEditedInputJson(
                        JSON.stringify(inspecting.input, null, 2),
                      );
                      setEditEditorMode("structured");
                      setNote("");
                      setDialogError(null);
                      setMode("edit");
                    }}
                  >
                    Edit input (moves to manual review)
                  </button>
                  <button
                    type="button"
                    className="primary"
                    autoFocus={cancelled === "run_now"}
                    disabled={pending || approveBlocked}
                    onClick={() => {
                      setNote("");
                      setDialogError(null);
                      setMode("run_now");
                    }}
                  >
                    Run Now
                  </button>
                </div>
              ) : (
                <div className="dialog-actions approvals-detail-actions">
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
                  {canRequestRedraft(inspecting) && (
                    <button
                      type="button"
                      autoFocus={cancelled === "redraft"}
                      disabled={pending}
                      onClick={() => {
                        setRedraftFeedback("");
                        setNote("");
                        setDialogError(null);
                        setMode("redraft");
                      }}
                    >
                      Request Redraft
                    </button>
                  )}
                  <button
                    type="button"
                    autoFocus={cancelled === "edit"}
                    disabled={pending}
                    onClick={() => {
                      setEditedInputJson(
                        JSON.stringify(inspecting.input, null, 2),
                      );
                      setEditEditorMode("structured");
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
                  <RenderedPreviewBody preview={item.renderedPreview} />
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
