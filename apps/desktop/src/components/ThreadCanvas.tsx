import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { formatIpcError } from "../ipc.ts";
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENTS_PER_TURN,
  MAX_ATTACHMENT_BYTES,
  inferAttachmentMimeType,
  requiresDirectHumanConfirmation,
  type StreamingDeltaState,
} from "../store/cockpitStore.ts";
import {
  BUILTIN_WORKSPACE_ONLY_ENV_ID,
  LOCAL_APPROVAL_MODE_RANK,
  clampLocalApprovalMode,
  formatVetoCountdown,
  getCapabilityBadgeLabel,
  getEnvironmentWritableRepositoryIds,
  hasCodePanelCapability,
  hasFolderGrant,
  resolveEffectiveLocalApprovalMode,
  type ApprovalWithWorkspace,
  type CapabilityProfile,
  type ChildOutcomeSummary,
  type ComposeDraftState,
  type CreateAndSendResult,
  type DelegationBatch,
  type DraftEnvironmentSelection,
  type DraftLinkedRecord,
  type DriverCapabilities,
  type DriverHealth,
  type EnvironmentKind,
  type EnvironmentRuntimeKind,
  type GitRepoInspection,
  type LocalApprovalMode,
  type OperationState,
  type OptimisticUserMessage,
  type ProjectDefaultDismissal,
  type ProjectDefaultEnvironment,
  type ProviderModelDiscoveryEntry,
  type QueuedInput,
  type RememberedComposerDefaults,
  type SpawnChildThreadSpec,
  type ThreadAttachment,
  type ThreadComposerSelection,
  type ThreadInteraction,
  type ThreadMessage,
  type ThreadMessageContent,
  type ThreadRateLimitState,
  type ThreadRecord,
  type ThreadResolutionState,
  type ThreadSummary,
  type ThreadToolCallRecord,
  type ThreadTurn,
  type ToolExecution,
  type WorkspaceEnvironment,
  type WorkspaceRepositoryWithCheckout,
} from "../types.ts";
import {
  ChildOutcomeCard,
  ResolutionBadge,
} from "./ContextRail.tsx";
import { CockpitIcon, providerIconName } from "./Rail.tsx";
import { ModelPicker } from "./ModelPicker.tsx";
import {
  resolvePrimaryRepositoryForThread,
  resolveReferenceRepositoriesForThread,
  resolveWritableRepositoriesForThread,
} from "./Sidebar.tsx";
import { buildTimelineProjection, type TimelineToolStep } from "./timeline.ts";

function SparkIcon({ size = 13 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M8 2.5 9.2 6.8 13.5 8 9.2 9.2 8 13.5 6.8 9.2 2.5 8l4.3-1.2z" />
    </svg>
  );
}

function CloseIcon({ size = 12 }: { readonly size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
    </svg>
  );
}

export interface ThreadCanvasProps {
  readonly workspaceName: string;
  readonly workspaceId: string;
  readonly composeMode?: "draft" | "thread";
  readonly thread: ThreadSummary | null;
  readonly threads?: readonly ThreadSummary[];
  readonly parentThread?: ThreadSummary | null;
  readonly childThreads?: readonly ThreadSummary[];
  readonly workspaceRepositories?: readonly WorkspaceRepositoryWithCheckout[];
  readonly workspaceEnvironments?: readonly WorkspaceEnvironment[];
  readonly projectDefaultEnvironments?: readonly ProjectDefaultEnvironment[];
  readonly projectDefaultDismissals?: readonly ProjectDefaultDismissal[];
  readonly onSetProjectDefault?: (
    projectRecordId: string,
    environmentId: string | null,
  ) => Promise<unknown>;
  readonly onDismissProjectDefaultOffer?: (
    projectRecordId: string,
  ) => Promise<unknown>;
  readonly onCreateEnvironment?: (params: {
    readonly name: string;
    readonly description?: string | null;
    readonly runtimeKind: EnvironmentRuntimeKind;
    readonly primaryRepositoryId?: string | null;
    readonly writableRepositoryIds?: readonly string[];
    readonly referenceRepositoryIds?: readonly string[];
    readonly defaultLocalApprovalMode?: "standard" | "accept-edits";
    readonly maxLocalApprovalMode?: LocalApprovalMode;
  }) => Promise<WorkspaceEnvironment>;
  readonly panelHasChanges?: boolean;
  readonly panelRepoCount?: number;
  readonly requestEditEnvironmentNonce?: number;
  readonly focusComposerNonce?: number;
  readonly onSelectThread?: (threadId: string) => void;
  readonly onOpenPanelTab?: (tab: "subs" | "changes" | "context") => void;
  readonly onOpenChildPeek?: (childThreadId: string) => void;
  readonly onOpenNewSubthread?: () => void;
  readonly onSetThreadLead?: (threadId: string, isLead: boolean) => Promise<void>;
  readonly onSpawnChildBatch?: (params: {
    readonly parentThreadId: string;
    readonly idempotencyKey: string;
    readonly specs: readonly SpawnChildThreadSpec[];
    readonly confirmEscalation?: true;
  }) => Promise<{
    readonly batch: DelegationBatch;
    readonly children: readonly CreateAndSendResult[];
  }>;
  readonly onSetThreadResolution?: (params: {
    readonly threadId: string;
    readonly resolutionState: ThreadResolutionState;
    readonly outcome?: Partial<ChildOutcomeSummary>;
  }) => Promise<void>;
  readonly onOpenReposSettings?: () => void;
  readonly onAddLocalRepo?: () => Promise<
    { readonly repositoryId?: string; readonly folderPath: string } | string | null
  >;
  readonly draftComposer?: ComposeDraftState | null;
  readonly rememberedDefaults?: RememberedComposerDefaults | null;
  readonly draftEscalationConfirmedById?: Readonly<Record<string, boolean>>;
  readonly optimisticSends?: readonly OptimisticUserMessage[];
  readonly messages: readonly ThreadMessage[];
  readonly turns: readonly ThreadTurn[];
  readonly streamingDelta: StreamingDeltaState | null;
  readonly interactions: readonly ThreadInteraction[];
  readonly queuedInputs: readonly QueuedInput[];
  readonly records: readonly ThreadRecord[];
  readonly toolExecutions: readonly ToolExecution[];
  readonly toolCalls?: readonly ThreadToolCallRecord[];
  readonly hasMoreMessages?: boolean;
  readonly loadingOlderMessages?: boolean;
  readonly rateLimitState: ThreadRateLimitState | null;
  readonly principalMismatchError: string | null;
  readonly draftText: string;
  readonly scrollOffset: number;
  readonly snapshotLoaded: boolean;
  readonly unreadCutoffSeq: number | null;
  readonly stagedAttachments: readonly ThreadAttachment[];
  readonly contextRailOpen: boolean;
  readonly providers: readonly DriverCapabilities[];
  readonly providerHealthById: Readonly<Record<string, DriverHealth>>;
  readonly onPreviewProvider?: (id: string) => void;
  readonly providerCatalogs?: Readonly<
    Record<string, ProviderModelDiscoveryEntry>
  >;
  readonly composerSelection?: ThreadComposerSelection | null;
  readonly onSetComposerSelection?: (patch: {
    readonly providerId?: string;
    readonly model?: string | null;
    readonly effort?: string | null;
  }) => void;
  readonly grantedFolders: readonly string[];
  readonly operationsByKey: Readonly<Record<string, OperationState>>;
  readonly onToggleContextRail: () => void;
  readonly onCreateThread: (opts?: {
    capabilityProfile?: CapabilityProfile;
    environmentKind?: EnvironmentKind;
    environmentConfig?: Record<string, unknown>;
    providerId?: string;
    model?: string;
    initialText?: string;
    attachments?: readonly ThreadAttachment[];
  }) => Promise<void>;
  readonly onCreateAndSend?: (input: {
    readonly text: string;
    readonly attachments?: readonly ThreadAttachment[];
    readonly providerId?: string;
    readonly model?: string | null;
    readonly effort?: string | null;
    readonly environmentKind: EnvironmentKind;
    readonly capabilityProfile: CapabilityProfile;
    readonly localApprovalMode: LocalApprovalMode;
    readonly environmentConfig?: Record<string, unknown>;
    readonly environmentSelection?: DraftEnvironmentSelection | null;
    readonly linkedRecords?: readonly DraftLinkedRecord[];
    readonly confirmEscalation?: boolean;
  }) => Promise<void>;
  readonly onUpdateDraftComposer?: (
    patch: Partial<
      Pick<
        ComposeDraftState,
        | "text"
        | "providerId"
        | "model"
        | "effort"
        | "environmentKind"
        | "folderPath"
        | "useWorktree"
        | "localApprovalMode"
        | "environmentSelection"
        | "linkedRecords"
        | "fromProjectDefault"
      >
    >,
  ) => void;
  readonly onConfirmDraftEscalation?: (
    draftId: string,
    confirmed?: boolean,
  ) => void;
  readonly onRetryOptimisticSend?: (clientRequestId: string) => Promise<void>;
  readonly onDismissOptimisticSend?: (clientRequestId: string) => void;
  readonly onUpdateRememberedDefaults?: (
    patch: Partial<
      Pick<
        RememberedComposerDefaults,
        | "providerId"
        | "model"
        | "effort"
        | "environmentKind"
        | "folderPath"
        | "preferWorktree"
        | "localApprovalMode"
        | "autoAcceptEditsOptIn"
        | "environmentSelection"
      >
    >,
  ) => Promise<unknown>;
  readonly onSendTurn: (
    text: string,
    providerId?: string,
    attachments?: readonly ThreadAttachment[],
    model?: string | null,
    localApprovalMode?: LocalApprovalMode,
    effort?: string | null,
  ) => Promise<void>;
  readonly onEnqueueFollowUp: (
    text: string,
    attachments?: readonly ThreadAttachment[],
    modelOverride?: string | null,
    localApprovalMode?: LocalApprovalMode,
    providerId?: string,
    effort?: string | null,
  ) => Promise<void>;
  readonly onAddGrantedFolder: () => Promise<string | null>;
  readonly onInspectGitRepo: (folderPath: string) => Promise<GitRepoInspection>;
  readonly onUpdateThreadEnvironment: (params: {
    readonly capabilityProfile: CapabilityProfile;
    readonly environmentKind: EnvironmentKind;
    readonly localApprovalMode?: LocalApprovalMode;
    readonly environmentConfig?: Record<string, unknown>;
    readonly environmentSelection?: DraftEnvironmentSelection | null;
    readonly confirmEscalation: boolean;
  }) => Promise<void>;
  readonly onEditQueuedInput: (inputId: string, text: string) => Promise<void>;
  readonly onReorderQueuedInput: (orderedIds: readonly string[]) => Promise<void>;
  readonly onCancelQueuedInput: (inputId: string) => Promise<void>;
  readonly onRetargetQueuedInput?: (inputId: string) => Promise<void>;
  readonly onInterruptTurn: () => Promise<void>;
  readonly onResolveInteraction: (
    interactionId: string,
    decision: "approve" | "reject" | "answer",
    input?: Record<string, unknown>,
  ) => Promise<void>;
  readonly onDraftChange: (draftText: string) => void;
  readonly onScrollOffsetChange: (scrollOffset: number) => void;
  readonly onStageAttachment: (file: {
    readonly threadId?: string | null;
    readonly providerId?: string;
    readonly name: string;
    readonly mimeType: string;
    readonly byteLen: number;
    readonly dataBase64: string;
  }) => Promise<{ readonly threadId: string }>;
  readonly onRemoveStagedAttachment: (attachmentId: string) => Promise<void>;
  readonly onOpenExternalUrl: (url: string) => void;
  readonly onOpenRecord: (record: ThreadRecord) => void;
  readonly onOpenSettings?: () => void;
  readonly onViewAutomations?: () => void;
  readonly onLoadFullMessage?: (messageId: string) => Promise<unknown>;
  readonly onLoadOlderMessages?: () => Promise<unknown>;
}

function formatByteSize(bytes: number | undefined): string | null {
  if (typeof bytes !== "number" || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 102.4) / 10} KB`;
  return `${Math.round((bytes / (1024 * 1024)) * 10) / 10} MB`;
}

function readFileAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => {
      reject(reader.error ?? new Error(`Failed to read "${file.name}"`));
    };
    reader.readAsDataURL(file);
  });
}

function isSafeHttpsUrl(raw: string): boolean {
  try {
    const u = new URL(raw);
    return u.protocol === "https:";
  } catch {
    return false;
  }
}

function formatResetTimestamp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return raw;
  return new Date(parsed).toLocaleString();
}

function formatInputSummary(raw: unknown): Array<[string, string]> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  const rows: Array<[string, string]> = [];
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (val === undefined) continue;
    const formatted =
      typeof val === "string"
        ? val
        : typeof val === "number" || typeof val === "boolean" || val === null
          ? String(val)
          : JSON.stringify(val);
    rows.push([key, formatted]);
  }
  return rows;
}

/**
 * Safe inline Markdown renderer: escapes all raw text (never injects HTML),
 * blocks passive remote images (renders image links as plain text/label),
 * and routes `https://` links through `onOpenExternalUrl`.
 */
function renderInlineMarkdown(
  text: string,
  onOpenExternalUrl: (url: string) => void,
  keyPrefix: string,
): ReactNode[] {
  const tokenRe =
    /(!\[[^\]]*\]\([^)]+\)|\[[^\]]+\]\([^)]+\)|`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/g;
  const parts = text.split(tokenRe);
  const nodes: ReactNode[] = [];

  parts.forEach((part, idx) => {
    if (!part) return;
    const key = `${keyPrefix}-${idx}`;

    if (part.startsWith("![")) {
      const m = /^!\[([^\]]*)\]\(([^)]+)\)$/.exec(part);
      if (m) {
        nodes.push(
          <span key={key} className="mono" style={{ color: "var(--muted)" }}>
            [image: {m[1] || "blocked"}]
          </span>,
        );
        return;
      }
    }

    if (part.startsWith("[")) {
      const m = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(part);
      if (m && m[1] !== undefined && m[2] !== undefined) {
        const label = m[1];
        const href = m[2].trim();
        if (isSafeHttpsUrl(href)) {
          nodes.push(
            <button
              key={key}
              type="button"
              className="ref"
              title={href}
              onClick={() => onOpenExternalUrl(href)}
            >
              {label}
            </button>,
          );
        } else {
          nodes.push(<span key={key}>{label}</span>);
        }
        return;
      }
    }

    if (part.startsWith("`") && part.endsWith("`") && part.length >= 2) {
      nodes.push(<code key={key}>{part.slice(1, -1)}</code>);
      return;
    }

    if (part.startsWith("**") && part.endsWith("**") && part.length >= 4) {
      nodes.push(<strong key={key}>{part.slice(2, -2)}</strong>);
      return;
    }

    if (part.startsWith("*") && part.endsWith("*") && part.length >= 2) {
      nodes.push(<em key={key}>{part.slice(1, -1)}</em>);
      return;
    }

    nodes.push(part);
  });

  return nodes;
}

export function SafeMarkdown({
  text,
  onOpenExternalUrl,
}: {
  readonly text: string;
  readonly onOpenExternalUrl: (url: string) => void;
}) {
  const sanitized = text.replace(/<[^>]+>/g, "");
  const lines = sanitized.split(/\r?\n/);
  const blocks: ReactNode[] = [];

  let i = 0;
  let blockKey = 0;

  while (i < lines.length) {
    const line = lines[i] ?? "";

    if (line.trimStart().startsWith("```")) {
      const codeLines: string[] = [];
      i += 1;
      while (
        i < lines.length &&
        !(lines[i] ?? "").trimStart().startsWith("```")
      ) {
        codeLines.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      blocks.push(
        <pre
          key={`b-${blockKey++}`}
          className="cmd"
          style={{ margin: "8px 0 12px" }}
        >
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*[-*]\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ul key={`b-${blockKey++}`}>
          {items.map((item, idx) => (
            <li key={idx}>
              {renderInlineMarkdown(
                item,
                onOpenExternalUrl,
                `li-${blockKey}-${idx}`,
              )}
            </li>
          ))}
        </ul>,
      );
      continue;
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i] ?? "")) {
        items.push((lines[i] ?? "").replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push(
        <ol key={`b-${blockKey++}`}>
          {items.map((item, idx) => (
            <li key={idx}>
              {renderInlineMarkdown(
                item,
                onOpenExternalUrl,
                `ol-${blockKey}-${idx}`,
              )}
            </li>
          ))}
        </ol>,
      );
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (headingMatch && headingMatch[2] !== undefined) {
      blocks.push(
        <p key={`b-${blockKey++}`} style={{ fontWeight: 600 }}>
          {renderInlineMarkdown(
            headingMatch[2],
            onOpenExternalUrl,
            `h-${blockKey}`,
          )}
        </p>,
      );
      i += 1;
      continue;
    }

    const paraLines: string[] = [];
    while (
      i < lines.length &&
      (lines[i] ?? "").trim() !== "" &&
      !(lines[i] ?? "").trimStart().startsWith("```") &&
      !/^\s*[-*]\s+/.test(lines[i] ?? "") &&
      !/^\s*\d+\.\s+/.test(lines[i] ?? "") &&
      !/^#{1,3}\s+/.test(lines[i] ?? "")
    ) {
      paraLines.push(lines[i] ?? "");
      i += 1;
    }

    blocks.push(
      <p key={`b-${blockKey++}`}>
        {renderInlineMarkdown(
          paraLines.join(" "),
          onOpenExternalUrl,
          `p-${blockKey}`,
        )}
      </p>,
    );
  }

  return <>{blocks}</>;
}

export interface CoordinatorBriefItem {
  readonly repoId?: string | null;
  readonly repoTag: string;
  readonly repoName?: string | null;
  readonly useWorktree?: boolean;
  readonly summary: string;
  readonly refs?: readonly string[];
}

export interface CoordinatorBriefBlock {
  readonly items: readonly CoordinatorBriefItem[];
}

export interface SuggestedSubthreadItem {
  readonly id?: string;
  readonly title: string;
  readonly description: string;
  readonly prompt?: string;
  readonly environmentId?: string | null;
  readonly repositoryId?: string | null;
  readonly writableRepositoryIds?: readonly string[];
  readonly repoTag?: string | null;
  readonly repoName?: string | null;
  readonly useWorktree?: boolean;
  readonly branchName?: string | null;
  readonly baseRef?: string | null;
  readonly baseRefsByRepositoryId?: Readonly<Record<string, string>>;
  readonly referenceRepositoryIds?: readonly string[];
  readonly task?: string | null;
  readonly project?: string | null;
  readonly providerId?: string | null;
  readonly model?: string | null;
  readonly effort?: string | null;
  readonly localApprovalMode?: LocalApprovalMode | string | null;
  readonly linkedRecords?: SpawnChildThreadSpec["linkedRecords"];
}

export type AssistantCoordinatorSegment =
  | { readonly kind: "markdown"; readonly text: string }
  | { readonly kind: "brief"; readonly brief: CoordinatorBriefBlock }
  | {
      readonly kind: "suggestions";
      readonly suggestions: readonly SuggestedSubthreadItem[];
    };

export function clampChildBatchApprovalMode(
  requested?: string | null,
): "standard" | "accept-edits" {
  // ADR 0096: child batch subthreads NEVER inherit "full-access".
  return requested === "accept-edits" ? "accept-edits" : "standard";
}

function matchWorkspaceRepo(
  workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[],
  opts: {
    readonly repositoryId?: string | null | undefined;
    readonly repoTag?: string | null | undefined;
    readonly repoName?: string | null | undefined;
  },
): WorkspaceRepositoryWithCheckout | null {
  if (opts.repositoryId) {
    const byId = workspaceRepositories.find(
      (r) => r.repository.id === opts.repositoryId,
    );
    if (byId) return byId;
  }
  if (opts.repoTag) {
    const needle = opts.repoTag.trim().toLowerCase();
    const byTag = workspaceRepositories.find(
      (r) =>
        r.repository.shortTag.toLowerCase() === needle ||
        r.repository.name.toLowerCase() === needle,
    );
    if (byTag) return byTag;
  }
  if (opts.repoName) {
    const needle = opts.repoName.trim().toLowerCase();
    const byName = workspaceRepositories.find(
      (r) => r.repository.name.toLowerCase() === needle,
    );
    if (byName) return byName;
  }
  return null;
}

export interface ResolvedSubthreadItemPlan {
  readonly spec: SpawnChildThreadSpec | null;
  readonly invalidReason: string | null;
  readonly environmentName: string | null;
  readonly writableLabels: readonly string[];
  readonly referenceTags: readonly string[];
  readonly hasWritableRepo: boolean;
  readonly isWorktree: boolean;
  readonly clampedMode: "standard" | "accept-edits";
  readonly fullAccessBlocked: boolean;
  readonly providerId?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly resolvedPrompt: string;
}

export function resolveSubthreadItemPlan(params: {
  readonly item: SuggestedSubthreadItem;
  readonly index: number;
  readonly workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[];
  readonly workspaceEnvironments?: readonly WorkspaceEnvironment[];
  readonly defaultProviderId?: string | null | undefined;
  readonly safeBatchPrefix: string;
}): ResolvedSubthreadItemPlan {
  const {
    item,
    index,
    workspaceRepositories,
    workspaceEnvironments = [],
    defaultProviderId,
    safeBatchPrefix,
  } = params;

  const rawEnvId =
    typeof item.environmentId === "string" && item.environmentId.trim()
      ? item.environmentId.trim()
      : null;
  const rawWritableIds = (item.writableRepositoryIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const rawRefIds = (item.referenceRepositoryIds ?? [])
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  const providerId =
    typeof item.providerId === "string" && item.providerId.trim()
      ? item.providerId.trim()
      : (defaultProviderId ?? undefined);
  const model =
    typeof item.model === "string" && item.model.trim()
      ? item.model.trim()
      : undefined;
  const effort =
    typeof item.effort === "string" && item.effort.trim()
      ? item.effort.trim()
      : undefined;
  const resolvedPrompt = (
    item.prompt ??
    item.description ??
    item.title
  ).trim();
  const fullAccessBlocked = item.localApprovalMode === "full-access";
  const clientRequestId = `${safeBatchPrefix || "batch"}-${index}-${(item.id ?? "sub").replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 20)}`;

  const isEntryWorktreeEligible = (e: WorkspaceRepositoryWithCheckout): boolean =>
    e.repository.kind === "git" ||
    (e.repository.kind === "folder" && (e.nestedRepositoryIds?.length ?? 0) > 0);

  if (rawEnvId) {
    const hasExplicitRepoFields =
      Boolean(item.repositoryId?.trim()) ||
      Boolean(item.repoTag?.trim()) ||
      Boolean(item.repoName?.trim()) ||
      rawWritableIds.length > 0 ||
      rawRefIds.length > 0;
    const matchedEnv = workspaceEnvironments.find(
      (e) => e.id === rawEnvId && !e.archivedAt,
    );
    if (hasExplicitRepoFields) {
      return {
        spec: null,
        invalidReason:
          "Cannot combine environmentId with explicit repository fields",
        environmentName: matchedEnv?.name ?? rawEnvId,
        writableLabels: [],
        referenceTags: [],
        hasWritableRepo: false,
        isWorktree: false,
        clampedMode: "standard",
        fullAccessBlocked,
        providerId,
        resolvedPrompt,
      };
    }
    if (!matchedEnv) {
      return {
        spec: null,
        invalidReason: `Environment '${rawEnvId}' was not found or is archived`,
        environmentName: rawEnvId,
        writableLabels: [],
        referenceTags: [],
        hasWritableRepo: false,
        isWorktree: false,
        clampedMode: "standard",
        fullAccessBlocked,
        providerId,
        resolvedPrompt,
      };
    }

    const envWritableIds =
      matchedEnv.runtimeKind === "scratch"
        ? []
        : [...getEnvironmentWritableRepositoryIds(matchedEnv)];
    const writableEntries = envWritableIds
      .map(
        (id) =>
          workspaceRepositories.find((r) => r.repository.id === id) ?? null,
      )
      .filter((r): r is WorkspaceRepositoryWithCheckout => Boolean(r));
    const writableLabels = envWritableIds.map((id) => {
      const hit = workspaceRepositories.find((r) => r.repository.id === id);
      return hit?.repository.name ?? id;
    });
    const referenceTags = matchedEnv.referenceRepositoryIds.map((id) => {
      const refEntry = workspaceRepositories.find(
        (r) => r.repository.id === id,
      );
      return refEntry?.repository.shortTag ?? id;
    });
    const hasWritableRepo = envWritableIds.length > 0;
    const desiredWorktree =
      matchedEnv.runtimeKind === "scratch"
        ? false
        : item.useWorktree !== undefined
          ? Boolean(item.useWorktree)
          : matchedEnv.runtimeKind === "git-worktree";
    const worktreeEligible =
      writableEntries.length === envWritableIds.length &&
      writableEntries.every(isEntryWorktreeEligible);
    if (hasWritableRepo && desiredWorktree && !worktreeEligible) {
      return {
        spec: null,
        invalidReason:
          "Worktree isolation is unavailable for one or more repositories in this environment",
        environmentName: matchedEnv.name,
        writableLabels,
        referenceTags,
        hasWritableRepo,
        isWorktree: true,
        clampedMode: "standard",
        fullAccessBlocked,
        providerId,
        resolvedPrompt,
      };
    }
    const requestedMode =
      item.localApprovalMode !== undefined
        ? clampChildBatchApprovalMode(item.localApprovalMode)
        : matchedEnv.defaultLocalApprovalMode;
    const clampedMode: "standard" | "accept-edits" =
      hasWritableRepo &&
      requestedMode === "accept-edits" &&
      matchedEnv.maxLocalApprovalMode !== "standard"
        ? "accept-edits"
        : "standard";

    const spec: SpawnChildThreadSpec = {
      clientRequestId,
      title: item.title.trim() || `Subthread ${index + 1}`,
      prompt: resolvedPrompt,
      ...(providerId ? { providerId } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      environmentId: matchedEnv.id,
      ...(item.useWorktree !== undefined
        ? { useWorktree: Boolean(item.useWorktree) }
        : {}),
      ...(desiredWorktree && item.branchName?.trim()
        ? { branchName: item.branchName.trim() }
        : {}),
      ...(desiredWorktree && item.baseRef?.trim()
        ? { baseRef: item.baseRef.trim() }
        : {}),
      ...(desiredWorktree && item.baseRefsByRepositoryId
        ? { baseRefsByRepositoryId: item.baseRefsByRepositoryId }
        : {}),
      localApprovalMode: clampedMode,
      ...(item.linkedRecords && item.linkedRecords.length > 0
        ? { linkedRecords: item.linkedRecords }
        : {}),
    };
    return {
      spec,
      invalidReason: null,
      environmentName: matchedEnv.name,
      writableLabels,
      referenceTags,
      hasWritableRepo,
      isWorktree: Boolean(hasWritableRepo && desiredWorktree),
      clampedMode,
      fullAccessBlocked,
      providerId,
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      resolvedPrompt,
    };
  }

  const matchedRepo = matchWorkspaceRepo(workspaceRepositories, {
    repositoryId: item.repositoryId,
    repoTag: item.repoTag,
    repoName: item.repoName,
  });
  const resolvedPrimaryId =
    matchedRepo?.repository.id ??
    (item.repositoryId ? item.repositoryId : null) ??
    rawWritableIds[0] ??
    null;
  const resolvedWritableIds =
    rawWritableIds.length > 0
      ? Array.from(
          new Set(
            resolvedPrimaryId
              ? [resolvedPrimaryId, ...rawWritableIds]
              : rawWritableIds,
          ),
        )
      : resolvedPrimaryId
        ? [resolvedPrimaryId]
        : [];
  const writableEntries = resolvedWritableIds
    .map(
      (id) =>
        workspaceRepositories.find((r) => r.repository.id === id) ?? null,
    )
    .filter((r): r is WorkspaceRepositoryWithCheckout => Boolean(r));
  const writableLabels = resolvedWritableIds.map((id) => {
    const hit = workspaceRepositories.find((r) => r.repository.id === id);
    return hit?.repository.name ?? id;
  });
  const hasWritableRepo = resolvedWritableIds.length > 0;
  const worktreeEligible =
    writableEntries.length > 0
      ? writableEntries.length === resolvedWritableIds.length &&
        writableEntries.every(isEntryWorktreeEligible)
      : true;
  const writableSet = new Set(resolvedWritableIds);
  const filteredRefIds = rawRefIds.filter((id) => !writableSet.has(id));
  const referenceTags = filteredRefIds.map((id) => {
    const refEntry = workspaceRepositories.find(
      (r) => r.repository.id === id,
    );
    return refEntry?.repository.shortTag ?? id;
  });

  // Never silently downgrade an explicitly requested multi-repo isolated worktree
  // to direct writable checkouts when any member is ineligible for worktrees.
  if (
    resolvedWritableIds.length > 1 &&
    item.useWorktree === true &&
    !worktreeEligible
  ) {
    return {
      spec: null,
      invalidReason:
        "Worktree isolation was requested, but one or more selected targets are plain folders without Git repositories",
      environmentName: null,
      writableLabels,
      referenceTags,
      hasWritableRepo,
      isWorktree: true,
      clampedMode: "standard",
      fullAccessBlocked,
      providerId,
      resolvedPrompt,
    };
  }

  const useWorktree = Boolean(
    hasWritableRepo && worktreeEligible && (item.useWorktree ?? true),
  );
  // If a single non-Git folder requested worktree isolation and fell back to direct
  // checkout, clamp approval mode to 'standard' (both preview and submission match).
  const clampedMode =
    hasWritableRepo && !(item.useWorktree === true && !useWorktree)
      ? clampChildBatchApprovalMode(item.localApprovalMode)
      : "standard";

  const spec: SpawnChildThreadSpec = {
    clientRequestId,
    title: item.title.trim() || `Subthread ${index + 1}`,
    prompt: resolvedPrompt,
    ...(providerId ? { providerId } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(resolvedPrimaryId ? { repositoryId: resolvedPrimaryId } : {}),
    ...(resolvedWritableIds.length > 1
      ? { writableRepositoryIds: resolvedWritableIds }
      : {}),
    useWorktree,
    ...(useWorktree && item.branchName?.trim()
      ? { branchName: item.branchName.trim() }
      : {}),
    ...(useWorktree && item.baseRef?.trim()
      ? { baseRef: item.baseRef.trim() }
      : {}),
    ...(useWorktree && item.baseRefsByRepositoryId
      ? { baseRefsByRepositoryId: item.baseRefsByRepositoryId }
      : {}),
    ...(filteredRefIds.length > 0
      ? { referenceRepositoryIds: filteredRefIds }
      : {}),
    localApprovalMode: clampedMode,
    ...(item.linkedRecords && item.linkedRecords.length > 0
      ? { linkedRecords: item.linkedRecords }
      : {}),
  };

  return {
    spec,
    invalidReason: null,
    environmentName: null,
    writableLabels,
    referenceTags,
    hasWritableRepo,
    isWorktree: useWorktree,
    clampedMode,
    fullAccessBlocked,
    providerId,
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    resolvedPrompt,
  };
}

export function buildConfirmedChildBatchSpecs(params: {
  readonly suggestions: readonly SuggestedSubthreadItem[];
  readonly selectedIndices: readonly boolean[];
  readonly workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[];
  readonly workspaceEnvironments?: readonly WorkspaceEnvironment[];
  readonly defaultProviderId?: string | null;
  readonly batchKey: string;
}): SpawnChildThreadSpec[] {
  const {
    suggestions,
    selectedIndices,
    workspaceRepositories,
    workspaceEnvironments = [],
    defaultProviderId,
    batchKey,
  } = params;
  const safeBatchPrefix = batchKey.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32);
  const specs: SpawnChildThreadSpec[] = [];

  suggestions.forEach((item, idx) => {
    if (!selectedIndices[idx]) return;
    const plan = resolveSubthreadItemPlan({
      item,
      index: idx,
      workspaceRepositories,
      workspaceEnvironments,
      defaultProviderId,
      safeBatchPrefix,
    });
    if (plan.spec) {
      specs.push(plan.spec);
    }
  });

  return specs;
}

function normalizeBriefBlock(raw: unknown): CoordinatorBriefBlock | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const rawItems = Array.isArray(obj["items"])
    ? obj["items"]
    : Array.isArray(raw)
      ? raw
      : null;
  if (!rawItems) return null;
  const items: CoordinatorBriefItem[] = [];
  for (const entry of rawItems) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const summary = typeof rec["summary"] === "string" ? rec["summary"].trim() : "";
    const repoTag =
      typeof rec["repoTag"] === "string"
        ? rec["repoTag"].trim()
        : typeof rec["repo"] === "string"
          ? rec["repo"].trim()
          : "";
    if (!summary || !repoTag) continue;
    items.push({
      repoTag,
      summary,
      ...(typeof rec["repoId"] === "string" ? { repoId: rec["repoId"] } : {}),
      ...(typeof rec["repoName"] === "string"
        ? { repoName: rec["repoName"] }
        : {}),
      ...(typeof rec["useWorktree"] === "boolean"
        ? { useWorktree: rec["useWorktree"] }
        : {}),
      ...(Array.isArray(rec["refs"])
        ? {
            refs: rec["refs"].filter(
              (r): r is string => typeof r === "string" && r.trim().length > 0,
            ),
          }
        : {}),
    });
  }
  return items.length > 0 ? { items } : null;
}

function normalizeSuggestedItems(
  raw: unknown,
): readonly SuggestedSubthreadItem[] | null {
  if (!raw) return null;
  const rawList = Array.isArray(raw)
    ? raw
    : typeof raw === "object" && Array.isArray((raw as Record<string, unknown>)["suggestions"])
      ? ((raw as Record<string, unknown>)["suggestions"] as unknown[])
      : typeof raw === "object" && Array.isArray((raw as Record<string, unknown>)["items"])
        ? ((raw as Record<string, unknown>)["items"] as unknown[])
        : null;
  if (!rawList) return null;
  const out: SuggestedSubthreadItem[] = [];
  for (const entry of rawList) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const title = typeof rec["title"] === "string" ? rec["title"].trim() : "";
    if (!title) continue;
    const description =
      typeof rec["description"] === "string"
        ? rec["description"].trim()
        : typeof rec["desc"] === "string"
          ? rec["desc"].trim()
          : "";
    out.push({
      title,
      description,
      ...(typeof rec["id"] === "string" ? { id: rec["id"] } : {}),
      ...(typeof rec["prompt"] === "string" ? { prompt: rec["prompt"] } : {}),
      ...(typeof rec["environmentId"] === "string" && rec["environmentId"].trim()
        ? { environmentId: rec["environmentId"].trim() }
        : {}),
      ...(typeof rec["repositoryId"] === "string"
        ? { repositoryId: rec["repositoryId"] }
        : {}),
      ...(Array.isArray(rec["writableRepositoryIds"])
        ? {
            writableRepositoryIds: rec["writableRepositoryIds"].filter(
              (s): s is string => typeof s === "string" && s.trim().length > 0,
            ),
          }
        : {}),
      ...(typeof rec["repoTag"] === "string"
        ? { repoTag: rec["repoTag"] }
        : typeof rec["repo"] === "string"
          ? { repoTag: rec["repo"] }
          : {}),
      ...(typeof rec["repoName"] === "string"
        ? { repoName: rec["repoName"] }
        : {}),
      ...(typeof rec["useWorktree"] === "boolean"
        ? { useWorktree: rec["useWorktree"] }
        : {}),
      ...(typeof rec["branchName"] === "string"
        ? { branchName: rec["branchName"] }
        : typeof rec["branch"] === "string"
          ? { branchName: rec["branch"] }
          : {}),
      ...(typeof rec["baseRef"] === "string" ? { baseRef: rec["baseRef"] } : {}),
      ...(Array.isArray(rec["referenceRepositoryIds"])
        ? {
            referenceRepositoryIds: rec["referenceRepositoryIds"].filter(
              (s): s is string => typeof s === "string" && s.trim().length > 0,
            ),
          }
        : {}),
      ...(typeof rec["task"] === "string" ? { task: rec["task"] } : {}),
      ...(typeof rec["project"] === "string" ? { project: rec["project"] } : {}),
      ...(typeof rec["providerId"] === "string"
        ? { providerId: rec["providerId"] }
        : typeof rec["prov"] === "string"
          ? { providerId: rec["prov"] }
          : {}),
      ...(typeof rec["model"] === "string" && rec["model"].trim()
        ? { model: rec["model"].trim() }
        : {}),
      ...(typeof rec["effort"] === "string" && rec["effort"].trim()
        ? { effort: rec["effort"].trim() }
        : {}),
      ...(typeof rec["localApprovalMode"] === "string"
        ? { localApprovalMode: rec["localApprovalMode"] }
        : {}),
      ...(Array.isArray(rec["linkedRecords"])
        ? {
            linkedRecords:
              rec["linkedRecords"] as SpawnChildThreadSpec["linkedRecords"],
          }
        : {}),
    });
  }
  return out.length > 0 ? out : null;
}

export function parseAssistantCoordinatorSegments(
  text: string,
  content?: ThreadMessageContent | null,
): readonly AssistantCoordinatorSegment[] {
  const segments: AssistantCoordinatorSegment[] = [];
  const fenceRe = /```(oe-brief|oe-subthreads|json)\s*\n([\s\S]*?)```/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = fenceRe.exec(text)) !== null) {
    const lang = match[1];
    const body = match[2] ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue;
    }

    let brief: CoordinatorBriefBlock | null = null;
    let suggestions: readonly SuggestedSubthreadItem[] | null = null;

    if (lang === "oe-brief") {
      brief = normalizeBriefBlock(parsed);
    } else if (lang === "oe-subthreads") {
      suggestions = normalizeSuggestedItems(parsed);
    } else if (lang === "json" && parsed && typeof parsed === "object") {
      const obj = parsed as Record<string, unknown>;
      if (obj["type"] === "oe_brief" || obj["brief"]) {
        brief = normalizeBriefBlock(obj["brief"] ?? obj);
      }
      if (
        obj["type"] === "oe_suggested_subthreads" ||
        obj["suggestions"]
      ) {
        suggestions = normalizeSuggestedItems(obj["suggestions"] ?? obj);
      }
    }

    if (!brief && !suggestions) {
      continue;
    }

    const before = text.slice(lastIndex, match.index).trim();
    if (before) {
      segments.push({ kind: "markdown", text: before });
    }
    if (brief) {
      segments.push({ kind: "brief", brief });
    }
    if (suggestions) {
      segments.push({ kind: "suggestions", suggestions });
    }
    lastIndex = match.index + match[0].length;
  }

  const tail = text.slice(lastIndex).trim();
  if (tail) {
    segments.push({ kind: "markdown", text: tail });
  }

  if (content) {
    const structuredBrief = normalizeBriefBlock(content["coordinatorBrief"]);
    if (
      structuredBrief &&
      !segments.some((s) => s.kind === "brief")
    ) {
      segments.push({ kind: "brief", brief: structuredBrief });
    }
    const structuredSuggestions = normalizeSuggestedItems(
      content["suggestedSubthreads"],
    );
    if (
      structuredSuggestions &&
      !segments.some((s) => s.kind === "suggestions")
    ) {
      segments.push({
        kind: "suggestions",
        suggestions: structuredSuggestions,
      });
    }
  }

  return segments;
}

export function CoordinatorBriefCard({
  brief,
  workspaceRepositories,
}: {
  readonly brief: CoordinatorBriefBlock;
  readonly workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[];
}) {
  return (
    <div className="card brief">
      {brief.items.map((item, idx) => {
        const matched = matchWorkspaceRepo(workspaceRepositories, {
          repositoryId: item.repoId,
          repoTag: item.repoTag,
          repoName: item.repoName,
        });
        const displayRepo =
          matched?.repository.shortTag ?? item.repoName ?? item.repoTag;
        return (
          <div key={`${displayRepo}-${idx}`} className="br">
            <span className="rtag">
              {item.useWorktree && (
                <CockpitIcon name="branch" size={9} strokeWidth={1.5} />
              )}
              {displayRepo}
            </span>
            <span className="br-t">
              {item.summary}
              {item.refs && item.refs.length > 0 && (
                <>
                  {" "}
                  {item.refs.map((ref) => (
                    <span key={ref} className="tk" style={{ marginLeft: 4 }}>
                      {ref}
                    </span>
                  ))}
                </>
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}

function formatSugProviderLabel(providerId: string | null | undefined): string {
  if (providerId === "claude") return "Claude Code";
  if (providerId === "codex") return "Codex";
  if (providerId === "gemini") return "Gemini";
  if (providerId === "agy") return "Antigravity";
  return providerId ?? "Agent";
}

function normalizeRepoIdList(ids: readonly string[] | undefined): string[] {
  if (!ids || ids.length === 0) return [];
  return Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean))).sort();
}

function getChildPrimaryBranch(child: ThreadSummary): string | null {
  const rootBranch = child.environmentRoots?.find(
    (r) => r.role === "primary",
  )?.worktreeBranch;
  if (typeof rootBranch === "string" && rootBranch.trim()) {
    return rootBranch.trim();
  }
  const cfgBranchName = child.environmentConfig["branchName"];
  if (typeof cfgBranchName === "string" && cfgBranchName.trim()) {
    return cfgBranchName.trim();
  }
  const cfgBranch = child.environmentConfig["branch"];
  if (typeof cfgBranch === "string" && cfgBranch.trim()) {
    return cfgBranch.trim();
  }
  return null;
}

function getChildReferenceRepoIds(child: ThreadSummary): {
  readonly known: boolean;
  readonly ids: string[];
} {
  if (Array.isArray(child.environmentRoots)) {
    const ids = child.environmentRoots
      .filter((r) => r.role === "reference")
      .map((r) => r.repositoryId)
      .filter((id): id is string => typeof id === "string");
    return { known: true, ids: normalizeRepoIdList(ids) };
  }
  if (Array.isArray(child.environmentConfig["referenceRepositoryIds"])) {
    const ids = (
      child.environmentConfig["referenceRepositoryIds"] as unknown[]
    ).filter((v): v is string => typeof v === "string");
    return { known: true, ids: normalizeRepoIdList(ids) };
  }
  return { known: false, ids: [] };
}

function scoreSuggestionChildMatch(
  item: SuggestedSubthreadItem,
  child: ThreadSummary,
  workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[],
): number | null {
  if (child.archivedAt) return null;
  if (child.title.trim().toLowerCase() !== item.title.trim().toLowerCase()) {
    return null;
  }

  const matchedRepo = matchWorkspaceRepo(workspaceRepositories, {
    repositoryId: item.repositoryId,
    repoTag: item.repoTag,
    repoName: item.repoName,
  });
  const targetRepoId = matchedRepo?.repository.id ?? item.repositoryId ?? null;
  const childPrimary = resolvePrimaryRepositoryForThread(
    child,
    workspaceRepositories,
  );
  const childRepoId =
    childPrimary?.repository.id ??
    (typeof child.environmentConfig["repositoryId"] === "string"
      ? child.environmentConfig["repositoryId"]
      : null);

  if (targetRepoId) {
    if (childRepoId !== targetRepoId) return null;
    if (child.environmentKind === "workspace-only") return null;
    if (item.useWorktree !== undefined || matchedRepo !== null) {
      const expectedWorktree = Boolean(
        (matchedRepo ? matchedRepo.repository.kind === "git" : true) &&
          (item.useWorktree ?? true),
      );
      const childIsWorktree = child.environmentKind === "git-worktree";
      if (childIsWorktree !== expectedWorktree) return null;
    }
  } else {
    if (childRepoId) return null;
  }

  let score = 100;

  const itemProvider = item.providerId?.trim() || null;
  if (itemProvider && child.providerId) {
    if (child.providerId !== itemProvider) return null;
    score += 20;
  } else if (itemProvider && !child.providerId) {
    score -= 5;
  }

  const itemModel = item.model?.trim() || null;
  const childModel = child.model?.trim() || null;
  if (itemModel) {
    if (!childModel || childModel !== itemModel) return null;
    score += 15;
  } else if (childModel) {
    score -= 5;
  }

  const itemEffort = item.effort?.trim().toLowerCase() || null;
  const childEffort = child.effort?.trim().toLowerCase() || null;
  if (itemEffort) {
    if (!childEffort || childEffort !== itemEffort) return null;
    score += 10;
  } else if (childEffort) {
    score -= 5;
  }

  const itemBranch = item.branchName?.trim() || null;
  const childBranch = getChildPrimaryBranch(child);
  if (itemBranch && childBranch) {
    if (childBranch !== itemBranch) return null;
    score += 20;
  } else if (itemBranch && !childBranch) {
    score -= 5;
  } else if (!itemBranch && childBranch && !childBranch.startsWith("oe/")) {
    score -= 5;
  }

  const expectedRefs = normalizeRepoIdList(
    (item.referenceRepositoryIds ?? []).filter((id) => id !== targetRepoId),
  );
  const childRefs = getChildReferenceRepoIds(child);
  if (childRefs.known) {
    const refsEqual =
      expectedRefs.length === childRefs.ids.length &&
      expectedRefs.every((id, i) => id === childRefs.ids[i]);
    if (item.referenceRepositoryIds !== undefined) {
      if (!refsEqual) return null;
      if (expectedRefs.length > 0) score += 20;
    } else if (childRefs.ids.length > 0) {
      return null;
    }
  } else if (expectedRefs.length > 0) {
    score -= 5;
  }

  const itemTask = item.task?.trim().toLowerCase() || null;
  const childExplicit = child.explicitRecords ?? [];
  if (itemTask) {
    if (childExplicit.length > 0) {
      const taskHit = childExplicit.some(
        (rec) =>
          rec.recordId.toLowerCase() === itemTask ||
          rec.label.toLowerCase() === itemTask,
      );
      if (!taskHit) return null;
      score += 20;
    } else {
      score -= 5;
    }
  } else if (childExplicit.length > 0 && !item.linkedRecords?.length) {
    score -= 5;
  }

  if (
    item.linkedRecords &&
    item.linkedRecords.length > 0 &&
    childExplicit.length > 0
  ) {
    const anyLinkedHit = item.linkedRecords.some((req) =>
      childExplicit.some(
        (rec) =>
          rec.recordId === req.recordId &&
          rec.module === req.module &&
          rec.entity === req.entity,
      ),
    );
    if (!anyLinkedHit) return null;
    score += 15;
  }

  if (item.localApprovalMode && child.executionPolicy?.localApprovalMode) {
    const expectedMode = targetRepoId
      ? clampChildBatchApprovalMode(item.localApprovalMode)
      : "standard";
    if (child.executionPolicy.localApprovalMode !== expectedMode) return null;
    score += 10;
  }

  const itemPrompt = (item.prompt ?? item.description ?? item.title).trim();
  const childPrompt = child.originPrompt?.trim() || "";
  if (childPrompt && itemPrompt) {
    if (childPrompt !== itemPrompt) return null;
    score += 50;
  }

  if (item.id && child.originRef === item.id) {
    score += 25;
  }

  return score;
}

function matchBestSuggestionChildPairs(params: {
  readonly indices: readonly number[];
  readonly suggestions: readonly SuggestedSubthreadItem[];
  readonly candidates: readonly ThreadSummary[];
  readonly workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[];
}): Array<{ readonly idx: number; readonly child: ThreadSummary }> {
  const { indices, suggestions, candidates, workspaceRepositories } = params;
  const scored: Array<{
    readonly idx: number;
    readonly child: ThreadSummary;
    readonly childPos: number;
    readonly score: number;
  }> = [];

  for (const idx of indices) {
    const item = suggestions[idx];
    if (!item) continue;
    for (let cPos = 0; cPos < candidates.length; cPos += 1) {
      const child = candidates[cPos]!;
      const score = scoreSuggestionChildMatch(
        item,
        child,
        workspaceRepositories,
      );
      if (score !== null) {
        scored.push({ idx, child, childPos: cPos, score });
      }
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score || a.idx - b.idx || a.childPos - b.childPos,
  );

  const usedIndices = new Set<number>();
  const usedChildren = new Set<string>();
  const matches: Array<{ readonly idx: number; readonly child: ThreadSummary }> =
    [];

  for (const pair of scored) {
    if (usedIndices.has(pair.idx) || usedChildren.has(pair.child.id)) continue;
    usedIndices.add(pair.idx);
    usedChildren.add(pair.child.id);
    matches.push({ idx: pair.idx, child: pair.child });
  }

  return matches;
}

function findStartedChildForSuggestion(
  item: SuggestedSubthreadItem,
  workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[],
  childThreads: readonly ThreadSummary[],
): ThreadSummary | null {
  let best: ThreadSummary | null = null;
  let bestScore = -Infinity;
  for (const child of childThreads) {
    const score = scoreSuggestionChildMatch(
      item,
      child,
      workspaceRepositories,
    );
    if (score !== null && score > bestScore) {
      bestScore = score;
      best = child;
    }
  }
  return best;
}

export function correlateBatchChildrenToSuggestions(params: {
  readonly suggestions: readonly SuggestedSubthreadItem[];
  readonly selectedIndices: readonly boolean[];
  readonly specs: readonly SpawnChildThreadSpec[];
  readonly batch: DelegationBatch;
  readonly createdChildren: readonly ThreadSummary[];
  readonly workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[];
}): Record<number, ThreadSummary> {
  const {
    suggestions,
    selectedIndices,
    specs,
    batch,
    createdChildren,
    workspaceRepositories,
  } = params;
  const out: Record<number, ThreadSummary> = {};
  const consumedChildIds = new Set<string>();
  const selectedOrigIndices = suggestions
    .map((_, idx) => idx)
    .filter((idx) => Boolean(selectedIndices[idx]));

  // 1. Exact clientRequestId -> perChildStatus.threadId correlation when present
  if (batch.perChildStatus) {
    selectedOrigIndices.forEach((origIdx, specPos) => {
      const spec = specs[specPos];
      if (!spec) return;
      const entry = batch.perChildStatus?.[spec.clientRequestId];
      if (!entry?.threadId) return;
      if (entry.status === "failed") return;
      const hit = createdChildren.find(
        (c) => c.id === entry.threadId && !consumedChildIds.has(c.id),
      );
      if (hit) {
        out[origIdx] = hit;
        consumedChildIds.add(hit.id);
      }
    });
  }

  // 2. Fallback global best-score matching across discriminating attributes — never positional
  const unassignedIndices = selectedOrigIndices.filter(
    (origIdx) => !out[origIdx],
  );
  if (unassignedIndices.length > 0) {
    const remaining = createdChildren.filter(
      (c) => !consumedChildIds.has(c.id),
    );
    const bestPairs = matchBestSuggestionChildPairs({
      indices: unassignedIndices,
      suggestions,
      candidates: remaining,
      workspaceRepositories,
    });
    for (const pair of bestPairs) {
      out[pair.idx] = pair.child;
      consumedChildIds.add(pair.child.id);
    }
  }

  return out;
}

export function resolveStartedChildrenForSuggestions(params: {
  readonly suggestions: readonly SuggestedSubthreadItem[];
  readonly workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[];
  readonly childThreads: readonly ThreadSummary[];
  readonly startedByIndex?: Readonly<Record<number, ThreadSummary>>;
}): (ThreadSummary | null)[] {
  const {
    suggestions,
    workspaceRepositories,
    childThreads,
    startedByIndex = {},
  } = params;
  const consumedChildIds = new Set<string>();
  const resolved: (ThreadSummary | null)[] = suggestions.map(() => null);

  for (let idx = 0; idx < suggestions.length; idx += 1) {
    const explicit = startedByIndex[idx];
    if (!explicit) continue;
    const live =
      childThreads.find((c) => c.id === explicit.id && !c.archivedAt) ??
      explicit;
    if (live.archivedAt || consumedChildIds.has(live.id)) continue;
    resolved[idx] = live;
    consumedChildIds.add(live.id);
  }

  const unassignedIndices = suggestions
    .map((_, idx) => idx)
    .filter((idx) => !resolved[idx]);
  if (unassignedIndices.length > 0) {
    const remaining = childThreads.filter(
      (c) => !c.archivedAt && !consumedChildIds.has(c.id),
    );
    const bestPairs = matchBestSuggestionChildPairs({
      indices: unassignedIndices,
      suggestions,
      candidates: remaining,
      workspaceRepositories,
    });
    for (const pair of bestPairs) {
      resolved[pair.idx] = pair.child;
      consumedChildIds.add(pair.child.id);
    }
  }

  return resolved;
}

export function SuggestedSubthreadsCard({
  cardKey,
  parentThread,
  suggestions,
  workspaceRepositories,
  workspaceEnvironments = [],
  childThreads,
  defaultProviderId,
  disabled = false,
  onSpawnChildBatch,
  onOpenChildPeek,
}: {
  readonly cardKey: string;
  readonly parentThread: ThreadSummary;
  readonly suggestions: readonly SuggestedSubthreadItem[];
  readonly workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[];
  readonly workspaceEnvironments?: readonly WorkspaceEnvironment[];
  readonly childThreads: readonly ThreadSummary[];
  readonly defaultProviderId?: string | null;
  readonly disabled?: boolean;
  readonly onSpawnChildBatch?: ThreadCanvasProps["onSpawnChildBatch"];
  readonly onOpenChildPeek?: (childThreadId: string) => void;
}) {
  const [startedByIndex, setStartedByIndex] = useState<
    Readonly<Record<number, ThreadSummary>>
  >({});

  const effectiveStarted = useMemo(
    () =>
      resolveStartedChildrenForSuggestions({
        suggestions,
        workspaceRepositories,
        childThreads,
        startedByIndex,
      }),
    [suggestions, workspaceRepositories, childThreads, startedByIndex],
  );

  const resolvedPlans = useMemo(
    () =>
      suggestions.map((item, idx) =>
        resolveSubthreadItemPlan({
          item,
          index: idx,
          workspaceRepositories,
          workspaceEnvironments,
          defaultProviderId: defaultProviderId ?? parentThread.providerId,
          safeBatchPrefix: "preview",
        }),
      ),
    [
      suggestions,
      workspaceRepositories,
      workspaceEnvironments,
      defaultProviderId,
      parentThread.providerId,
    ],
  );

  const [selected, setSelected] = useState<boolean[]>(() =>
    effectiveStarted.map((c, idx) => !c && resolvedPlans[idx]?.invalidReason === null),
  );
  const [launching, setLaunching] = useState(false);
  const [batchError, setBatchError] = useState<string | null>(null);

  // Sync selection array length and uncheck rows that are now started or invalid
  useEffect(() => {
    setSelected((prev) =>
      suggestions.map((_, idx) =>
        effectiveStarted[idx] || resolvedPlans[idx]?.invalidReason !== null
          ? false
          : prev[idx] !== undefined
            ? prev[idx]!
            : true,
      ),
    );
  }, [suggestions.length, effectiveStarted, resolvedPlans]);
  const unstartedIndices = suggestions
    .map((_, idx) => idx)
    .filter((idx) => !effectiveStarted[idx]);
  const selectedUnstarted = selected.map(
    (isChecked, idx) =>
      Boolean(isChecked) &&
      !effectiveStarted[idx] &&
      resolvedPlans[idx]?.invalidReason === null,
  );
  const selectedCount = selectedUnstarted.filter(Boolean).length;
  const startedList = effectiveStarted.filter(
    (c): c is ThreadSummary => c !== null,
  );
  const anyRequestedFullAccess =
    parentThread.executionPolicy.localApprovalMode === "full-access" ||
    suggestions.some((s) => s.localApprovalMode === "full-access");

  async function handleStartBatch() {
    if (
      launching ||
      disabled ||
      selectedCount === 0 ||
      !onSpawnChildBatch
    ) {
      return;
    }
    setBatchError(null);
    setLaunching(true);
    const launchIdempotencyKey = `sug-${cardKey.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 18)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
    try {
      const specs = buildConfirmedChildBatchSpecs({
        suggestions,
        selectedIndices: selectedUnstarted,
        workspaceRepositories,
        workspaceEnvironments,
        defaultProviderId: defaultProviderId ?? parentThread.providerId,
        batchKey: launchIdempotencyKey,
      });
      const res = await onSpawnChildBatch({
        parentThreadId: parentThread.id,
        idempotencyKey: launchIdempotencyKey,
        specs,
        confirmEscalation: true,
      });
      const created = res.children.map((c) => c.thread);
      const correlated = correlateBatchChildrenToSuggestions({
        suggestions,
        selectedIndices: selectedUnstarted,
        specs,
        batch: res.batch,
        createdChildren: created,
        workspaceRepositories,
      });
      if (Object.keys(correlated).length > 0) {
        setStartedByIndex((prev) => ({
          ...prev,
          ...correlated,
        }));
      }
      if (res.batch.status === "partial" || res.batch.status === "failed") {
        setBatchError(
          res.batch.status === "failed"
            ? "Could not start the selected subthreads."
            : `Started ${created.length} of ${specs.length} subthreads; remaining items stay selectable to retry.`,
        );
      }
    } catch (err) {
      setBatchError(formatIpcError(err, "Failed to start subthreads"));
    } finally {
      setLaunching(false);
    }
  }

  return (
    <div className={unstartedIndices.length === 0 ? "card sug started" : "card sug"}>
      <div className="lab">
        {unstartedIndices.length === 0
          ? `Started ${startedList.length} subthread${startedList.length === 1 ? "" : "s"}`
          : startedList.length > 0
            ? `Suggested subthreads (${startedList.length} started · ${unstartedIndices.length} remaining)`
            : "Suggested subthreads"}
      </div>
      {startedList.length > 0 && (
        <div className="sug-started-list" style={{ marginBottom: unstartedIndices.length > 0 ? 8 : 0 }}>
          {startedList.map((child) => {
            const live =
              childThreads.find((c) => c.id === child.id) ?? child;
            const matched = resolvePrimaryRepositoryForThread(
              live,
              workspaceRepositories,
            );
            const isWt = live.environmentKind === "git-worktree";
            return (
              <button
                key={`started-${live.id}`}
                type="button"
                className="subref"
                onClick={() => onOpenChildPeek?.(live.id)}
              >
                <span className="elb" aria-hidden="true" />
                <span className="st">
                  {live.status === "running" ? (
                    <span className="spin" aria-label="Running" />
                  ) : live.status === "waiting_interaction" ||
                    live.pendingInteractionCount > 0 ? (
                    <span className="ind w" aria-label="Needs you" />
                  ) : live.resolutionState === "resolved" ? (
                    <span className="okc" aria-label="Resolved">
                      <CockpitIcon name="check" size={12} strokeWidth={1.7} />
                    </span>
                  ) : (
                    <span className="ind o" aria-label="Open" />
                  )}
                </span>
                <span className="tt">{live.title}</span>
                {matched && (
                  <span className="rtag">
                    {isWt && (
                      <CockpitIcon name="branch" size={9} strokeWidth={1.5} />
                    )}
                    {matched.repository.shortTag}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
      {suggestions.map((item, idx) => {
        if (effectiveStarted[idx]) return null;
        const plan = resolvedPlans[idx]!;
        const isInvalid = plan.invalidReason !== null;
        const isSelected = Boolean(selectedUnstarted[idx]) && !isInvalid;
        const repoLabel =
          plan.writableLabels.length > 0 ? plan.writableLabels.join(", ") : null;
        const hasRepo = plan.hasWritableRepo;
        const isWorktree = plan.isWorktree;
        const clampedMode = plan.clampedMode;
        const fullAccessBlocked = plan.fullAccessBlocked;
        const provId = plan.providerId;
        const resolvedPrompt = plan.resolvedPrompt;
        const refTags = plan.referenceTags;

        return (
          <button
            key={`${item.id ?? item.title}-${idx}`}
            type="button"
            className={`sug-row ${isSelected ? "" : "off"}`}
            aria-pressed={isSelected}
            disabled={launching || disabled || isInvalid}
            onClick={() => {
              if (isInvalid) return;
              setSelected((prev) =>
                prev.map((v, i) => (i === idx ? !v : v)),
              );
            }}
          >
            <span className={`ck ${isSelected ? "on" : ""}`}>
              <CockpitIcon name="check" size={11} strokeWidth={2} />
            </span>
            <span className="sug-b">
              <span className="sug-t">{item.title}</span>
              {item.description && (
                <span className="sug-d">{item.description}</span>
              )}
              <span className="sug-prompt" title={resolvedPrompt}>
                <span className="faint">Prompt:</span> {resolvedPrompt}
              </span>
              {isInvalid && (
                <span
                  className="tk warn"
                  role="alert"
                  style={{ marginBottom: 4 }}
                >
                  Unavailable: {plan.invalidReason}
                </span>
              )}
              <span className="sug-m">
                {plan.environmentName && (
                  <span className="tk">Env: {plan.environmentName}</span>
                )}
                {repoLabel ? (
                  <span className="rtag">
                    {isWorktree && (
                      <CockpitIcon name="branch" size={9} strokeWidth={1.5} />
                    )}
                    {repoLabel}
                  </span>
                ) : refTags.length > 0 ? (
                  <span className="tk">Reference only (0 primary)</span>
                ) : (
                  <span className="tk">Workspace only</span>
                )}
                {hasRepo && (
                  <span
                    className={`tk ${!isWorktree ? "warn" : ""}`}
                    title={
                      isWorktree
                        ? "Isolated Git worktree"
                        : "Runs directly in shared checkout without worktree isolation"
                    }
                  >
                    {isWorktree
                      ? item.branchName?.trim()
                        ? `Worktree (${item.branchName.trim()})`
                        : "Worktree (oe/<threadId>)"
                      : "Direct checkout"}
                  </span>
                )}
                {isWorktree && item.baseRef?.trim() && (
                  <span className="tk">base {item.baseRef.trim()}</span>
                )}
                {refTags.map((tag) => (
                  <span key={tag} className="rtag">
                    {tag}
                    <span className="k">ro</span>
                  </span>
                ))}
                {item.task && <span className="tk">{item.task}</span>}
                {provId && (
                  <span className="prov">
                    <CockpitIcon
                      name={providerIconName(provId)}
                      size={12}
                    />
                    {formatSugProviderLabel(provId)}
                    {plan.model ? ` · ${plan.model}` : ""}
                    {plan.effort ? ` · ${plan.effort}` : ""}
                  </span>
                )}
                <span className="tk">
                  {clampedMode === "accept-edits" ? "Accept edits" : "Standard"}
                  {fullAccessBlocked ? " (full-access blocked)" : ""}
                </span>
              </span>
            </span>
          </button>
        );
      })}
      {batchError && (
        <div
          className="muted"
          role="alert"
          style={{ color: "var(--danger)", padding: "6px 8px 0" }}
        >
          {batchError}
        </div>
      )}
      {unstartedIndices.length > 0 && (
        <div className="acts">
          <button
            type="button"
            className="btn p"
            disabled={
              launching ||
              disabled ||
              selectedCount === 0 ||
              !onSpawnChildBatch
            }
            onClick={() => void handleStartBatch()}
          >
            {launching
              ? "Starting…"
              : `Start ${selectedCount} subthread${selectedCount === 1 ? "" : "s"}`}
          </button>
          <span className="hint">
            {anyRequestedFullAccess
              ? "Confirming specs above · Full access is never inherited"
              : "Confirming exact specs above · commands still ask"}
          </span>
        </div>
      )}
    </div>
  );
}

function ToolStepsRow({
  calls,
}: {
  readonly calls: readonly TimelineToolStep[];
}) {
  const [expanded, setExpanded] = useState(false);
  if (calls.length === 0) return null;

  return (
    <div>
      <button
        type="button"
        className="trow"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span className="cv">
          <CockpitIcon name="cr" size={12} />
        </span>
        <span style={{ whiteSpace: "nowrap", flex: "none" }}>
          Used {calls.length} tool{calls.length > 1 ? "s" : ""}
        </span>
        {!expanded && (
          <span className="tn">
            {" "}
            · {calls.map((c) => c.name).join(", ")}
          </span>
        )}
      </button>
      {expanded && (
        <div className="tlist">
          {calls.map((c, idx) => (
            <div key={c.id ?? `${c.name}-${idx}`}>
              <code>{c.name}</code>
              {c.inputSummary ? ` · ${c.inputSummary}` : ""}
              {c.outputSummary ? ` → ${c.outputSummary}` : ""}
              {c.status ? <span className="x">{c.status}</span> : null}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function InteractionCard({
  interaction,
  opState,
  disabled = false,
  onResolve,
}: {
  readonly interaction: ThreadInteraction;
  readonly opState?: OperationState;
  readonly disabled?: boolean;
  readonly onResolve: (
    interactionId: string,
    decision: "approve" | "reject" | "answer",
    input?: Record<string, unknown>,
  ) => Promise<void>;
}) {
  const [answerText, setAnswerText] = useState("");
  const payload = interaction.payload ?? {};
  const vetoExpiresAtStr =
    typeof payload["vetoExpiresAt"] === "string" &&
    payload["vetoExpiresAt"].trim()
      ? payload["vetoExpiresAt"].trim()
      : typeof payload["autoRunsAt"] === "string" &&
          payload["autoRunsAt"].trim()
        ? payload["autoRunsAt"].trim()
        : null;
  const isPendingVetoLink =
    interaction.status === "pending" &&
    interaction.kind === "workspace_approval_link" &&
    (payload["approvalStatus"] === "pending_veto" || vetoExpiresAtStr !== null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!isPendingVetoLink || !vetoExpiresAtStr) return;
    setNowMs(Date.now());
    const timer = setInterval(() => {
      setNowMs(Date.now());
    }, 1_000);
    return () => clearInterval(timer);
  }, [isPendingVetoLink, vetoExpiresAtStr]);

  if (interaction.status !== "pending") {
    const decision =
      interaction.resolution &&
      typeof interaction.resolution["decision"] === "string"
        ? interaction.resolution["decision"]
        : interaction.status;
    const resolutionTag =
      interaction.resolution &&
      typeof interaction.resolution["resolution"] === "string"
        ? interaction.resolution["resolution"]
        : null;
    const scope =
      interaction.resolution &&
      typeof interaction.resolution["scope"] === "string"
        ? ` (${interaction.resolution["scope"]})`
        : "";
    const isPositive = decision === "approve" || decision === "answer";
    const statusLabel =
      interaction.status === "expired"
        ? "Expired"
        : resolutionTag === "veto_elapsed"
          ? "Auto-executed (veto elapsed)"
          : resolutionTag === "vetoed" || decision === "veto"
            ? "Vetoed"
            : `${decision}${scope}`;
    return (
      <div className="done">
        {isPositive && <CockpitIcon name="check" size={14} />}
        <span>
          <b>{interaction.title}</b> · {statusLabel}
        </span>
      </div>
    );
  }

  const vetoCountdown = isPendingVetoLink
    ? formatVetoCountdown(vetoExpiresAtStr, nowMs)
    : null;
  const humanOnlyApproval =
    interaction.kind === "workspace_approval_link" &&
    requiresDirectHumanConfirmation(
      payload as unknown as ApprovalWithWorkspace["approval"],
    );
  const label =
    interaction.kind === "workspace_approval_link"
      ? isPendingVetoLink
        ? vetoCountdown
          ? `Auto-runs soon · ${vetoCountdown}`
          : "Auto-runs soon"
        : "Needs your approval"
      : interaction.kind === "desktop_confirmation"
        ? "Confirm before executing"
        : interaction.kind === "provider_permission"
          ? "Permission requested"
          : "Needs your input";

  const inputObj =
    payload["input"] &&
    typeof payload["input"] === "object" &&
    !Array.isArray(payload["input"])
      ? (payload["input"] as Record<string, unknown>)
      : null;
  const pickStr = (v: unknown): string | null =>
    typeof v === "string" && v.trim() ? v : null;

  const commandPreview =
    pickStr(payload["command"]) ??
    pickStr(payload["commandPreview"]) ??
    pickStr(inputObj?.["command"]);
  const filePath =
    pickStr(payload["filePath"]) ??
    pickStr(payload["file_path"]) ??
    pickStr(payload["path"]) ??
    pickStr(inputObj?.["file_path"]) ??
    pickStr(inputObj?.["path"]) ??
    pickStr(inputObj?.["notebook_path"]);
  const patternVal =
    pickStr(payload["pattern"]) ?? pickStr(inputObj?.["pattern"]);
  const urlVal = pickStr(payload["url"]) ?? pickStr(inputObj?.["url"]);
  const reasonVal = pickStr(payload["reason"]);
  const toolLabel = pickStr(payload["toolName"]) ?? pickStr(payload["tool"]);
  const previewText = pickStr(payload["preview"]);

  const kvRows: Array<[string, string]> = [];
  if (typeof payload["canonicalAction"] === "string") {
    kvRows.push(["Action", payload["canonicalAction"]]);
  }
  if (typeof payload["viaTool"] === "string") {
    kvRows.push(["Via tool", payload["viaTool"]]);
  } else if (toolLabel) {
    kvRows.push(["Tool", toolLabel]);
  }
  if (filePath) {
    kvRows.push(["File", filePath]);
  }
  if (patternVal) {
    kvRows.push(["Pattern", patternVal]);
  }
  if (urlVal) {
    kvRows.push(["URL", urlVal]);
  }
  if (reasonVal) {
    kvRows.push(["Reason", reasonVal]);
  }
  if (isPendingVetoLink && vetoExpiresAtStr) {
    kvRows.push([
      "Auto-runs",
      vetoCountdown ? `${vetoCountdown} (${vetoExpiresAtStr})` : vetoExpiresAtStr,
    ]);
  }
  if (typeof payload["riskTier"] === "string") {
    kvRows.push(["Risk tier", payload["riskTier"]]);
  }
  if (typeof payload["retryKey"] === "string") {
    kvRows.push(["Retry key", `${payload["retryKey"]} · sends at most once`]);
  }
  if (typeof payload["recipient"] === "string") {
    kvRows.push(["To", payload["recipient"]]);
  }
  if (typeof payload["summary"] === "string") {
    kvRows.push(["Details", payload["summary"]]);
  }

  const inputSummaryRows = formatInputSummary(
    payload["inputSummary"] ?? inputObj,
  );
  const busy = disabled || (opState?.busy ?? false);

  return (
    <div className="card">
      <div className="lab">
        <span>{label}</span>
      </div>
      <div className="ct">{interaction.title}</div>

      {commandPreview && <div className="cmd">{commandPreview}</div>}

      {kvRows.length > 0 && (
        <dl className="kv">
          {kvRows.map(([k, v]) => (
            <div key={k} style={{ display: "contents" }}>
              <dt>{k}</dt>
              <dd
                className={
                  k === "Action" ||
                  k === "Via tool" ||
                  k === "Tool" ||
                  k === "File" ||
                  k === "Pattern" ||
                  k === "URL" ||
                  k === "Retry key"
                    ? "mono"
                    : undefined
                }
              >
                {v}
              </dd>
            </div>
          ))}
        </dl>
      )}

      {inputSummaryRows.length > 0 && (
        <div className="prev" style={{ marginTop: 10 }}>
          <div className="muted" style={{ marginBottom: 4 }}>
            Input summary
          </div>
          <dl className="kv">
            {inputSummaryRows.map(([k, v]) => (
              <div key={k} style={{ display: "contents" }}>
                <dt className="mono">{k}</dt>
                <dd className="mono">{v}</dd>
              </div>
            ))}
          </dl>
        </div>
      )}

      {previewText && <div className="prev">{previewText}</div>}

      {interaction.kind === "user_question" && (
        <div style={{ marginTop: 10 }}>
          <input
            type="text"
            className="inline-input"
            placeholder="Type your response..."
            value={answerText}
            disabled={busy}
            onChange={(e) => setAnswerText(e.target.value)}
          />
        </div>
      )}

      {opState?.error && (
        <div className="muted" style={{ color: "var(--danger)", marginTop: 8 }}>
          {opState.error}
        </div>
      )}

      <div className="acts">
        {interaction.kind === "provider_permission" ? (
          <>
            <button
              type="button"
              className="btn p"
              disabled={busy}
              onClick={() =>
                void onResolve(interaction.id, "approve", { scope: "once" })
              }
            >
              Allow once
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() =>
                void onResolve(interaction.id, "approve", { scope: "session" })
              }
            >
              Allow for session
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void onResolve(interaction.id, "reject")}
            >
              Deny
            </button>
          </>
        ) : interaction.kind === "desktop_confirmation" ? (
          <>
            <button
              type="button"
              className="btn p"
              disabled={busy}
              onClick={() => void onResolve(interaction.id, "approve")}
            >
              Confirm and execute
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void onResolve(interaction.id, "reject")}
            >
              Cancel
            </button>
            <span className="hint">Nothing has been dispatched yet.</span>
          </>
        ) : interaction.kind === "user_question" ? (
          <>
            <button
              type="button"
              className="btn p"
              disabled={busy || !answerText.trim()}
              onClick={() =>
                void onResolve(interaction.id, "answer", {
                  answer: answerText.trim(),
                })
              }
            >
              Submit
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void onResolve(interaction.id, "reject")}
            >
              Cancel
            </button>
          </>
        ) : isPendingVetoLink ? (
          <>
            <button
              type="button"
              className="btn p"
              disabled={busy}
              onClick={() => void onResolve(interaction.id, "approve")}
            >
              Run now
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void onResolve(interaction.id, "reject")}
            >
              Cancel / Veto
            </button>
            <span className="hint">
              {humanOnlyApproval
                ? "Direct human confirmation is required in the workspace app to run now."
                : "Auto-executes when the veto window expires unless vetoed."}
            </span>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn p"
              disabled={busy}
              onClick={() => void onResolve(interaction.id, "approve")}
            >
              Approve
            </button>
            <button
              type="button"
              className="btn"
              disabled={busy}
              onClick={() => void onResolve(interaction.id, "reject")}
            >
              Reject
            </button>
            <span className="hint">
              {humanOnlyApproval
                ? "Direct human confirmation is required in the workspace app."
                : "Only you can approve this."}
            </span>
          </>
        )}
      </div>
    </div>
  );
}

export function ThreadCanvas({
  workspaceName,
  workspaceId,
  composeMode = "thread",
  thread,
  threads = [],
  parentThread = null,
  childThreads = [],
  workspaceRepositories = [],
  workspaceEnvironments = [],
  projectDefaultEnvironments = [],
  projectDefaultDismissals = [],
  onSetProjectDefault,
  onDismissProjectDefaultOffer,
  onCreateEnvironment,
  panelHasChanges = false,
  panelRepoCount = 0,
  requestEditEnvironmentNonce = 0,
  focusComposerNonce = 0,
  onSelectThread,
  onOpenPanelTab,
  onOpenChildPeek,
  onOpenNewSubthread,
  onSetThreadLead,
  onSpawnChildBatch,
  onSetThreadResolution,
  onOpenReposSettings,
  onAddLocalRepo,
  draftComposer = null,
  rememberedDefaults = null,
  draftEscalationConfirmedById = {},
  optimisticSends = [],
  messages,
  turns,
  streamingDelta,
  interactions,
  queuedInputs,
  records,
  toolExecutions,
  toolCalls = [],
  hasMoreMessages = false,
  loadingOlderMessages = false,
  rateLimitState,
  principalMismatchError,
  draftText,
  scrollOffset,
  snapshotLoaded,
  unreadCutoffSeq,
  stagedAttachments,
  contextRailOpen,
  providers,
  providerHealthById,
  onPreviewProvider,
  providerCatalogs = {},
  composerSelection = null,
  onSetComposerSelection,
  grantedFolders,
  operationsByKey,
  onToggleContextRail,
  onCreateThread,
  onCreateAndSend,
  onUpdateDraftComposer,
  onConfirmDraftEscalation,
  onRetryOptimisticSend,
  onDismissOptimisticSend,
  onUpdateRememberedDefaults,
  onSendTurn,
  onEnqueueFollowUp,
  onAddGrantedFolder,
  onInspectGitRepo,
  onUpdateThreadEnvironment,
  onEditQueuedInput,
  onReorderQueuedInput,
  onCancelQueuedInput,
  onRetargetQueuedInput,
  onInterruptTurn,
  onResolveInteraction,
  onDraftChange,
  onScrollOffsetChange,
  onStageAttachment,
  onRemoveStagedAttachment,
  onOpenExternalUrl,
  onOpenRecord,
  onOpenSettings,
  onViewAutomations,
  onLoadFullMessage,
  onLoadOlderMessages,
}: ThreadCanvasProps) {
  const effectiveThreadProviderId =
    thread &&
    typeof thread.environmentConfig["providerId"] === "string" &&
    thread.environmentConfig["providerId"].trim()
      ? thread.environmentConfig["providerId"]
      : thread?.providerId;
  const activeDraftText = thread
    ? draftText
    : (draftComposer?.text ?? draftText);
  const activeStagedAttachments = thread
    ? stagedAttachments
    : (draftComposer?.attachments ?? stagedAttachments);
  const [composerValue, setComposerValue] = useState(activeDraftText);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(
    composerSelection?.providerId ||
      effectiveThreadProviderId ||
      draftComposer?.providerId ||
      rememberedDefaults?.providerId ||
      providers[0]?.id ||
      "codex",
  );
  const [selectedModel, setSelectedModel] = useState<string | null>(
    thread
      ? (composerSelection ? composerSelection.model : (thread.model ?? null))
      : (draftComposer?.model ?? rememberedDefaults?.model ?? null),
  );
  const [selectedEffort, setSelectedEffort] = useState<string | null>(
    thread
      ? (composerSelection
          ? composerSelection.effort
          : (thread.effort ?? null))
      : (draftComposer?.effort ?? rememberedDefaults?.effort ?? null),
  );
  const [loadingBlobId, setLoadingBlobId] = useState<string | null>(null);
  const composerTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const prevFocusComposerNonceRef = useRef(focusComposerNonce);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [popMenu, setPopMenu] = useState<
    "model" | "attach" | "permission" | "env" | "worktree" | null
  >(null);
  const [topbarMenuOpen, setTopbarMenuOpen] = useState(false);
  const topbarMenuRef = useRef<HTMLDivElement | null>(null);
  const [envModalOpen, setEnvModalOpen] = useState(false);
  const [envAttachKind, setEnvAttachKind] = useState<
    "workspace-only" | "local-folder"
  >("workspace-only");
  const [envWritableRepoIds, setEnvWritableRepoIds] = useState<readonly string[]>(
    [],
  );
  const envPrimaryRepoId: string | null = envWritableRepoIds[0] ?? null;
  const setEnvPrimaryRepoId = (nextId: string | null) => {
    setEnvWritableRepoIds(nextId ? [nextId] : []);
  };
  const [envRefRepoIds, setEnvRefRepoIds] = useState<readonly string[]>([]);
  const [envSelectedEnvironmentId, setEnvSelectedEnvironmentId] = useState<
    string | null
  >(null);
  const [envSaveAsNamed, setEnvSaveAsNamed] = useState(false);
  const [envSaveName, setEnvSaveName] = useState("");
  const [envSaveMaxMode, setEnvSaveMaxMode] =
    useState<LocalApprovalMode>("full-access");
  const [envFolder, setEnvFolder] = useState<string>("");
  const [envUseWorktree, setEnvUseWorktree] = useState<boolean>(false);
  const [envTouchedWt, setEnvTouchedWt] = useState<boolean>(false);
  const [envBranchName, setEnvBranchName] = useState<string>("");
  const [envBaseRef, setEnvBaseRef] = useState<string>("HEAD");
  const [envApprovalMode, setEnvApprovalMode] =
    useState<LocalApprovalMode>("standard");
  const [draftWorktreeConfig, setDraftWorktreeConfig] = useState<{
    readonly branchName?: string;
    readonly baseRef?: string;
  }>({});
  const [draftFullAccessConfirmed, setDraftFullAccessConfirmed] =
    useState(false);
  const [localConfirmedDraftIds, setLocalConfirmedDraftIds] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const [draftSubmitConfirmOpen, setDraftSubmitConfirmOpen] = useState(false);
  const [draftSubmitConfirmBusy, setDraftSubmitConfirmBusy] = useState(false);
  const [pendingDraftSubmit, setPendingDraftSubmit] = useState<{
    readonly rawValue: string;
    readonly text: string;
    readonly attachments?: readonly ThreadAttachment[];
    readonly providerId: string;
    readonly model: string | null;
    readonly effort: string | null;
    readonly environmentKind: EnvironmentKind;
    readonly capabilityProfile: CapabilityProfile;
    readonly localApprovalMode: LocalApprovalMode;
    readonly environmentConfig?: Record<string, unknown>;
    readonly environmentSelection?: DraftEnvironmentSelection | null;
    readonly linkedRecords?: readonly DraftLinkedRecord[];
  } | null>(null);
  const [fullAccessConfirmOpen, setFullAccessConfirmOpen] = useState(false);
  const [fullAccessBusy, setFullAccessBusy] = useState(false);
  const [fullAccessError, setFullAccessError] = useState<string | null>(null);
  const [repoInspection, setRepoInspection] =
    useState<GitRepoInspection | null>(null);
  const [repoInspecting, setRepoInspecting] = useState(false);
  const [repoInspectError, setRepoInspectError] = useState<string | null>(null);
  const [pendingEscalationConfirm, setPendingEscalationConfirm] =
    useState(false);
  const [envBusy, setEnvBusy] = useState(false);
  const [envError, setEnvError] = useState<string | null>(null);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState<string>("");
  const [attachError, setAttachError] = useState<string | null>(null);
  const [permError, setPermError] = useState<string | null>(null);
  const [dragActive, setDragActive] = useState(false);
  const [offerEnv, setOfferEnv] = useState<WorkspaceEnvironment | null>(null);
  const [savedOfferState, setSavedOfferState] = useState<{
    readonly projectRecordId: string;
    readonly projectLabel: string;
    readonly envName: string;
    readonly previousDefaultEnvId: string | null;
  } | null>(null);
  const [localDismissedProjects, setLocalDismissedProjects] = useState<
    Readonly<Record<string, boolean>>
  >({});
  const savedOfferTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const chatRef = useRef<HTMLDivElement | null>(null);
  const compRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const restoredThreadRef = useRef<string | null>(null);
  const prevThreadIdRef = useRef<string | undefined>(thread?.id);
  const prevDraftTextPropRef = useRef<string>(activeDraftText);
  const wasNearBottomRef = useRef<boolean>(true);
  const suppressScrollRef = useRef<boolean>(false);

  useEffect(() => {
    const prevId = prevThreadIdRef.current;
    const prevPropText = prevDraftTextPropRef.current;
    prevThreadIdRef.current = thread?.id;
    prevDraftTextPropRef.current = activeDraftText;
    if (prevId !== thread?.id || prevPropText !== activeDraftText) {
      setComposerValue(activeDraftText);
    }
  }, [thread?.id, activeDraftText]);

  useEffect(() => {
    setAttachError(null);
    setPermError(null);
    setTopbarMenuOpen(false);
    restoredThreadRef.current = null;
    wasNearBottomRef.current = true;
    setDraftFullAccessConfirmed(false);
    setDraftSubmitConfirmOpen(false);
    setPendingDraftSubmit(null);
    setOfferEnv(null);
    setSavedOfferState(null);
    if (savedOfferTimerRef.current !== null) {
      clearTimeout(savedOfferTimerRef.current);
      savedOfferTimerRef.current = null;
    }
  }, [thread?.id, workspaceId, draftComposer?.draftId]);

  useEffect(() => {
    setLocalDismissedProjects({});
  }, [workspaceId]);

  useEffect(() => {
    return () => {
      if (savedOfferTimerRef.current !== null) {
        clearTimeout(savedOfferTimerRef.current);
        savedOfferTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!topbarMenuOpen) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (
        topbarMenuRef.current &&
        !topbarMenuRef.current.contains(ev.target as Node)
      ) {
        setTopbarMenuOpen(false);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") setTopbarMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [topbarMenuOpen]);

  useEffect(() => {
    if (thread) {
      if (composerSelection) {
        if (composerSelection.providerId) {
          setSelectedProviderId(composerSelection.providerId);
        }
        setSelectedModel(composerSelection.model);
        setSelectedEffort(composerSelection.effort);
        return;
      }
      if (effectiveThreadProviderId) {
        setSelectedProviderId(effectiveThreadProviderId);
      }
      setSelectedModel(thread.model ?? null);
      setSelectedEffort(thread.effort ?? null);
      return;
    }
    if (draftComposer?.providerId) {
      setSelectedProviderId(draftComposer.providerId);
      setSelectedModel(draftComposer.model ?? null);
      setSelectedEffort(draftComposer.effort ?? null);
      return;
    }
    if (rememberedDefaults?.providerId) {
      setSelectedProviderId(rememberedDefaults.providerId);
      setSelectedModel(rememberedDefaults.model ?? null);
      setSelectedEffort(rememberedDefaults.effort ?? null);
      return;
    }
    const firstAvailable = providers.find(
      (p) => providerHealthById[p.id]?.available !== false,
    );
    const preferredId = firstAvailable?.id ?? providers[0]?.id;
    if (preferredId) {
      setSelectedProviderId(preferredId);
    }
    setSelectedModel(null);
    setSelectedEffort(null);
  }, [thread?.id, workspaceId]);

  useEffect(() => {
    if (
      composerSelection?.providerId ||
      effectiveThreadProviderId ||
      draftComposer?.providerId
    ) {
      return;
    }
    const firstAvailable = providers.find(
      (p) => providerHealthById[p.id]?.available !== false,
    );
    const preferredId = firstAvailable?.id ?? providers[0]?.id;
    if (preferredId) {
      setSelectedProviderId((prev) => prev || preferredId);
    }
  }, [
    thread?.id,
    composerSelection?.providerId,
    effectiveThreadProviderId,
    draftComposer?.providerId,
    providers,
    providerHealthById,
  ]);

  useEffect(() => {
    const el = chatRef.current;
    if (!el || !thread || !snapshotLoaded) return;

    if (restoredThreadRef.current !== thread.id) {
      restoredThreadRef.current = thread.id;
      suppressScrollRef.current = true;
      if (scrollOffset > 0) {
        const maxTop = Math.max(0, el.scrollHeight - el.clientHeight);
        el.scrollTop = Math.min(scrollOffset, maxTop);
        wasNearBottomRef.current =
          el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
      } else {
        el.scrollTop = el.scrollHeight;
        wasNearBottomRef.current = true;
      }
      requestAnimationFrame(() => {
        suppressScrollRef.current = false;
      });
      return;
    }

    if (wasNearBottomRef.current) {
      suppressScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
      requestAnimationFrame(() => {
        suppressScrollRef.current = false;
      });
    }
  }, [
    thread?.id,
    snapshotLoaded,
    scrollOffset,
    messages.length,
    streamingDelta?.answerText,
    streamingDelta?.reasoningText,
    interactions.length,
    toolCalls.length,
  ]);

  useEffect(() => {
    if (!popMenu) return;
    const onPointerDown = (ev: PointerEvent) => {
      if (compRef.current && !compRef.current.contains(ev.target as Node)) {
        setPopMenu(null);
      }
    };
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape" && popMenu !== "model") setPopMenu(null);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [popMenu]);

  const preferredDefaultProviderId =
    providers.find((p) => providerHealthById[p.id]?.available !== false)?.id ??
    providers[0]?.id ??
    "codex";
  const effectiveSelectedProviderId = thread
    ? composerSelection
      ? composerSelection.providerId ||
        effectiveThreadProviderId ||
        preferredDefaultProviderId
      : selectedProviderId ||
        effectiveThreadProviderId ||
        preferredDefaultProviderId
    : draftComposer?.providerId ??
      rememberedDefaults?.providerId ??
      (selectedProviderId || preferredDefaultProviderId);
  const effectiveSelectedModel: string | null = thread
    ? composerSelection
      ? composerSelection.model
      : selectedModel
    : draftComposer
      ? draftComposer.model
      : rememberedDefaults
        ? rememberedDefaults.model
        : selectedModel;
  const effectiveSelectedEffort: string | null = thread
    ? composerSelection
      ? composerSelection.effort
      : selectedEffort
    : draftComposer
      ? draftComposer.effort
      : rememberedDefaults
        ? rememberedDefaults.effort
        : selectedEffort;

  const activeProvider =
    providers.find((p) => p.id === effectiveSelectedProviderId) ??
    providers[0] ?? {
      id: effectiveSelectedProviderId || "codex",
      displayName: effectiveSelectedProviderId || "Codex",
      supportedProfiles: ["business"] as const,
      streaming: true,
      durableResume: true,
      cooperativeInterrupt: true,
      steerWhileRunning: false,
      compaction: false,
      supportsMcpHttp: true,
    };

  function updateComposerSelection(patch: {
    readonly providerId?: string;
    readonly model?: string | null;
    readonly effort?: string | null;
  }) {
    const prevProv = activeProvider.id;
    const nextProv = patch.providerId ?? prevProv;
    const providerChanged = nextProv !== prevProv;
    const nextModel =
      patch.model !== undefined
        ? patch.model
        : providerChanged
          ? null
          : effectiveSelectedModel;
    const nextEffort =
      patch.effort !== undefined
        ? patch.effort
        : providerChanged
          ? null
          : effectiveSelectedEffort;

    setSelectedProviderId(nextProv);
    setSelectedModel(nextModel);
    setSelectedEffort(nextEffort);

    if (thread) {
      onSetComposerSelection?.({
        ...(patch.providerId !== undefined ? { providerId: nextProv } : {}),
        ...(patch.model !== undefined || providerChanged
          ? { model: nextModel }
          : {}),
        ...(patch.effort !== undefined || providerChanged
          ? { effort: nextEffort }
          : {}),
      });
      return;
    }

    onUpdateDraftComposer?.({
      providerId: nextProv,
      model: nextModel,
      effort: nextEffort,
    });
    void onUpdateRememberedDefaults?.({
      providerId: nextProv,
      model: nextModel,
      effort: nextEffort,
    });
  }

  const isRunning = thread?.status === "running";
  const isRevoked = Boolean(principalMismatchError);
  const isTurnBusy =
    submitting ||
    (thread
      ? (operationsByKey[`thread:send:${thread.id}`]?.busy ?? false) ||
        (operationsByKey[`queue:${thread.id}`]?.busy ?? false)
      : (operationsByKey[`thread:create:${workspaceId}`]?.busy ?? false));
  const sendError = thread
    ? (operationsByKey[`thread:send:${thread.id}`]?.error ?? null)
    : (operationsByKey[`thread:create:${workspaceId}`]?.error ?? null);
  const sendErrorCode = thread
    ? (operationsByKey[`thread:send:${thread.id}`]?.errorCode ?? null)
    : (operationsByKey[`thread:create:${workspaceId}`]?.errorCode ?? null);

  const timeline = buildTimelineProjection({
    thread,
    messages,
    turns,
    streamingDelta,
    interactions,
    records,
    toolExecutions,
    toolCalls,
    optimisticSends,
    unreadCutoffSeq,
    rateLimitState,
    principalMismatchError,
  });
  const {
    rows: timelineRows,
    latestFailedTurn,
    activeRateLimit,
  } = timeline;
  const formattedResetTime = formatResetTimestamp(
    activeRateLimit?.rateLimitResetAt,
  );

  const activeQueued = queuedInputs.filter((q) => q.status === "queued");
  const attachmentSaveBusy = thread
    ? (operationsByKey[`attachment:save:${thread.id}`]?.busy ?? false)
    : (operationsByKey[`attachment:save:__draft__:${workspaceId}`]?.busy ??
        false);
  const alternateHealthyProvider =
    providers.find(
      (p) =>
        p.id !== activeProvider.id &&
        providerHealthById[p.id]?.available !== false,
    ) ?? null;

  function handleChatScroll() {
    const el = chatRef.current;
    if (!el || !thread || !snapshotLoaded || suppressScrollRef.current) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distanceFromBottom <= 48;
    wasNearBottomRef.current = nearBottom;
    onScrollOffsetChange(nearBottom ? 0 : el.scrollTop);
  }

  async function handleFilesSelected(files: FileList | readonly File[]) {
    if (isRevoked) return;
    const list = Array.from(files);
    if (list.length === 0) return;
    setAttachError(null);
    let currentCount = activeStagedAttachments.length;
    let targetThreadId: string | null = thread?.id ?? null;

    for (const file of list) {
      if (currentCount >= MAX_ATTACHMENTS_PER_TURN) {
        setAttachError(
          `Up to ${MAX_ATTACHMENTS_PER_TURN} files can be attached per message.`,
        );
        break;
      }
      if (file.size > MAX_ATTACHMENT_BYTES) {
        setAttachError(`"${file.name}" exceeds the 5 MiB limit.`);
        continue;
      }
      const mimeType = inferAttachmentMimeType(file.name, file.type);
      if (!ALLOWED_ATTACHMENT_MIME_TYPES.has(mimeType)) {
        setAttachError(
          `Unsupported file type for "${file.name}". Allowed: PNG, JPEG, WebP, GIF, PDF, TXT, MD, CSV, JSON.`,
        );
        continue;
      }
      try {
        const dataBase64 = await readFileAsBase64(file);
        const staged = await onStageAttachment({
          threadId: targetThreadId,
          providerId: activeProvider.id,
          name: file.name,
          mimeType,
          byteLen: file.size,
          dataBase64,
        });
        if (!targetThreadId && staged.threadId) {
          targetThreadId = staged.threadId;
        }
        currentCount += 1;
      } catch (err) {
        setAttachError(
          formatIpcError(err, `Failed to attach "${file.name}"`),
        );
      }
    }
  }

  const activeWorkspaceRepos = workspaceRepositories.filter(
    (r) => !r.repository.archivedAt,
  );
  const effectiveEnvironments = useMemo<readonly WorkspaceEnvironment[]>(() => {
    const active = workspaceEnvironments.filter((e) => !e.archivedAt);
    if (active.length > 0) return active;
    const builtin: WorkspaceEnvironment = {
      id: BUILTIN_WORKSPACE_ONLY_ENV_ID,
      workspaceConnectionId: workspaceId,
      memberId: "",
      source: "builtin",
      name: "Business data only",
      description: "OwnEverything data only — no local files or commands",
      runtimeKind: "scratch",
      primaryRepositoryId: null,
      referenceRepositoryIds: [],
      defaultLocalApprovalMode: "standard",
      maxLocalApprovalMode: "standard",
      workspaceAuthorityOverride: null,
      archivedAt: null,
      createdAt: "1970-01-01T00:00:00.000Z",
      updatedAt: "1970-01-01T00:00:00.000Z",
    };
    const repoEnvs: WorkspaceEnvironment[] = activeWorkspaceRepos.map(
      (entry) => ({
        id: `repo:${entry.repository.id}`,
        workspaceConnectionId: workspaceId,
        memberId: "",
        source: "repo",
        name: entry.repository.name,
        description:
          entry.repository.kind === "git"
            ? "Isolated Git worktree for this repository"
            : "Local folder checkout",
        runtimeKind:
          entry.repository.kind === "git" ? "git-worktree" : "local-folder",
        primaryRepositoryId: entry.repository.id,
        referenceRepositoryIds: [],
        defaultLocalApprovalMode: "standard",
        maxLocalApprovalMode: "full-access",
        workspaceAuthorityOverride: null,
        archivedAt: null,
        createdAt: entry.repository.createdAt,
        updatedAt: entry.repository.updatedAt,
      }),
    );
    return [builtin, ...repoEnvs];
  }, [workspaceEnvironments, activeWorkspaceRepos, workspaceId]);
  const customEnvironments = effectiveEnvironments.filter(
    (e) => e.source === "custom",
  );
  const repoEnvironments = effectiveEnvironments.filter(
    (e) => e.source === "repo",
  );
  const builtinEnvironment =
    effectiveEnvironments.find((e) => e.id === BUILTIN_WORKSPACE_ONLY_ENV_ID) ??
    effectiveEnvironments[0] ??
    null;

  const effectiveDraftSelection: DraftEnvironmentSelection | null =
    draftComposer?.environmentSelection ?? null;
  const effectiveDraftEnvKind: EnvironmentKind =
    draftComposer?.environmentKind ?? "workspace-only";
  const effectiveDraftFolder: string | null =
    effectiveDraftEnvKind === "workspace-only"
      ? null
      : (draftComposer?.folderPath ?? null);
  const effectiveDraftMode: LocalApprovalMode =
    effectiveDraftEnvKind === "workspace-only"
      ? "standard"
      : (draftComposer?.localApprovalMode ?? "standard");

  const effectiveEnvKind: EnvironmentKind = thread
    ? thread.environmentKind
    : effectiveDraftEnvKind;
  const effectiveIsZeroPrimary: boolean = thread
    ? thread.environmentKind !== "workspace-only" &&
      (thread.environmentConfig["zeroPrimary"] === true ||
        (!resolvePrimaryRepositoryForThread(thread, activeWorkspaceRepos) &&
          resolveReferenceRepositoriesForThread(thread, activeWorkspaceRepos)
            .length > 0))
    : effectiveDraftEnvKind !== "workspace-only" &&
      effectiveDraftSelection?.mode === "repos" &&
      effectiveDraftSelection.primaryRepositoryId === null &&
      effectiveDraftSelection.referenceRepositoryIds.length > 0;
  const effectiveProfile: CapabilityProfile = thread
    ? thread.executionPolicy.capabilityProfile
    : effectiveIsZeroPrimary
      ? "folder-read"
      : resolveEffectiveLocalApprovalMode(
          effectiveDraftEnvKind,
          effectiveDraftMode,
        ).capabilityProfile;
  const effectiveApprovalMode: LocalApprovalMode = thread
    ? (thread.executionPolicy.localApprovalMode ??
      clampLocalApprovalMode(thread.executionPolicy.capabilityProfile, "standard"))
    : effectiveIsZeroPrimary
      ? "standard"
      : clampLocalApprovalMode(effectiveProfile, effectiveDraftMode);

  const effectiveWritableRepos: readonly WorkspaceRepositoryWithCheckout[] =
    thread
      ? resolveWritableRepositoriesForThread(thread, activeWorkspaceRepos)
      : effectiveDraftSelection?.mode === "repos"
        ? (
            effectiveDraftSelection.writableRepositoryIds &&
            effectiveDraftSelection.writableRepositoryIds.length > 0
              ? effectiveDraftSelection.writableRepositoryIds
              : effectiveDraftSelection.primaryRepositoryId
                ? [effectiveDraftSelection.primaryRepositoryId]
                : []
          )
            .map((id) =>
              activeWorkspaceRepos.find((r) => r.repository.id === id),
            )
            .filter((r): r is WorkspaceRepositoryWithCheckout => Boolean(r))
        : [];
  const effectivePrimaryRepo: WorkspaceRepositoryWithCheckout | null =
    effectiveWritableRepos[0] ?? null;
  const effectiveReferenceRepos: readonly WorkspaceRepositoryWithCheckout[] =
    thread
      ? resolveReferenceRepositoriesForThread(thread, activeWorkspaceRepos)
      : effectiveDraftSelection?.mode === "repos"
        ? effectiveDraftSelection.referenceRepositoryIds
            .map((id) =>
              activeWorkspaceRepos.find((r) => r.repository.id === id),
            )
            .filter((r): r is WorkspaceRepositoryWithCheckout => Boolean(r))
        : [];

  const explicitEnvironmentId: string | null = thread
    ? typeof thread.environmentConfig["environmentId"] === "string" &&
      thread.environmentConfig["environmentId"].trim()
      ? thread.environmentConfig["environmentId"].trim()
      : null
    : typeof effectiveDraftSelection?.environmentId === "string" &&
        effectiveDraftSelection.environmentId.trim()
      ? effectiveDraftSelection.environmentId.trim()
      : null;

  const activeNamedEnvironment: WorkspaceEnvironment | null = useMemo(() => {
    if (explicitEnvironmentId) {
      const exact = effectiveEnvironments.find(
        (e) => e.id === explicitEnvironmentId,
      );
      if (exact) return exact;
    }
    if (effectiveEnvKind === "workspace-only") {
      return (
        effectiveEnvironments.find(
          (e) => e.id === BUILTIN_WORKSPACE_ONLY_ENV_ID,
        ) ?? null
      );
    }
    if (effectivePrimaryRepo && effectiveReferenceRepos.length === 0) {
      return (
        effectiveEnvironments.find(
          (e) => e.id === `repo:${effectivePrimaryRepo.repository.id}`,
        ) ?? null
      );
    }
    return null;
  }, [
    explicitEnvironmentId,
    effectiveEnvironments,
    effectiveEnvKind,
    effectivePrimaryRepo,
    effectiveReferenceRepos.length,
  ]);

  const effectiveMaxApprovalMode: LocalApprovalMode =
    effectiveEnvKind === "workspace-only" || effectiveIsZeroPrimary
      ? "standard"
      : (activeNamedEnvironment?.maxLocalApprovalMode ?? "full-access");

  const supportedApprovalModes: readonly LocalApprovalMode[] =
    activeProvider.supportedApprovalModes &&
    activeProvider.supportedApprovalModes.length > 0
      ? activeProvider.supportedApprovalModes
      : activeProvider.supportedProfiles.includes("code-execution")
        ? ["standard", "accept-edits", "full-access"]
        : activeProvider.supportedProfiles.includes("folder-write")
          ? ["standard", "accept-edits"]
          : ["standard"];

  const showPermissionPill =
    effectiveEnvKind !== "workspace-only" &&
    (effectivePrimaryRepo !== null ||
      effectiveReferenceRepos.length > 0 ||
      Boolean(
        thread
          ? thread.environmentConfig["cwd"] ||
              thread.environmentConfig["folderPath"] ||
              thread.environmentConfig["repoDir"]
          : effectiveDraftFolder,
      )) &&
    supportedApprovalModes.length > 1;

  function formatApprovalModeCompact(mode: LocalApprovalMode): string {
    switch (mode) {
      case "full-access":
        return "Full";
      case "accept-edits":
        return "Edits";
      case "standard":
      default:
        return "Standard";
    }
  }

  function formatApprovalModeLabel(mode: LocalApprovalMode): string {
    switch (mode) {
      case "full-access":
        return "Full access";
      case "accept-edits":
        return "Accept edits";
      case "standard":
      default:
        return "Standard";
    }
  }

  const currentDraftId =
    draftComposer?.draftId ?? `__local_draft__:${workspaceId}`;
  const activeProject = useMemo<{
    readonly recordId: string;
    readonly label: string;
  } | null>(() => {
    const sourceRecords = thread
      ? [...(thread.explicitRecords ?? []), ...records]
      : (draftComposer?.linkedRecords ?? []);
    const projRec = sourceRecords.find(
      (rec) =>
        rec.entity === "project" &&
        (rec.linkRole === "primary" || rec.linkRole === "linked"),
    );
    return projRec
      ? { recordId: projRec.recordId, label: projRec.label }
      : null;
  }, [thread, records, draftComposer?.linkedRecords]);

  useEffect(() => {
    setOfferEnv(null);
    setSavedOfferState(null);
  }, [activeProject?.recordId]);

  const currentProjectDefault = useMemo(() => {
    if (!activeProject) return null;
    return (
      projectDefaultEnvironments.find(
        (d) => d.projectRecordId === activeProject.recordId,
      ) ?? null
    );
  }, [activeProject, projectDefaultEnvironments]);

  const isProjectOfferDismissed = useMemo(() => {
    if (!activeProject) return false;
    const dismissalKey = `${workspaceId}::${activeProject.recordId}`;
    if (localDismissedProjects[dismissalKey]) return true;
    return projectDefaultDismissals.some(
      (d) => d.projectRecordId === activeProject.recordId,
    );
  }, [activeProject, localDismissedProjects, projectDefaultDismissals, workspaceId]);

  const priorDefaultEnv = useMemo(() => {
    if (!currentProjectDefault) return null;
    return (
      effectiveEnvironments.find(
        (e) => e.id === currentProjectDefault.environmentId,
      ) ?? null
    );
  }, [currentProjectDefault, effectiveEnvironments]);

  const suggestedProjectEnv = useMemo<WorkspaceEnvironment | null>(() => {
    if (
      thread ||
      !activeProject ||
      effectiveEnvKind !== "workspace-only" ||
      currentProjectDefault
    ) {
      return null;
    }
    const matching = threads
      .filter((t) => {
        if (t.archivedAt || t.environmentKind === "workspace-only") return false;
        const explicit = t.explicitRecords ?? [];
        return explicit.some(
          (rec) =>
            rec.entity === "project" &&
            rec.recordId === activeProject.recordId &&
            (rec.linkRole === "primary" || rec.linkRole === "linked"),
        );
      })
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    for (const candidate of matching) {
      const envId =
        typeof candidate.environmentConfig["environmentId"] === "string" &&
        candidate.environmentConfig["environmentId"].trim()
          ? candidate.environmentConfig["environmentId"].trim()
          : null;
      if (envId && envId !== BUILTIN_WORKSPACE_ONLY_ENV_ID) {
        const hit = effectiveEnvironments.find((e) => e.id === envId);
        if (hit) return hit;
      }
      const primary = resolvePrimaryRepositoryForThread(
        candidate,
        activeWorkspaceRepos,
      );
      if (primary) {
        const repoEnv = effectiveEnvironments.find(
          (e) => e.id === `repo:${primary.repository.id}`,
        );
        if (repoEnv) return repoEnv;
      }
    }
    return null;
  }, [
    thread,
    activeProject,
    effectiveEnvKind,
    currentProjectDefault,
    threads,
    effectiveEnvironments,
    activeWorkspaceRepos,
  ]);

  const effectiveEnvId =
    activeNamedEnvironment?.id ?? explicitEnvironmentId ?? null;

  const projectDefaultFingerprintMatches = Boolean(
    currentProjectDefault &&
      (currentProjectDefault.consentedAuthorityFingerprint !== undefined ||
      currentProjectDefault.currentAuthorityFingerprint !== undefined
        ? Boolean(
            currentProjectDefault.consentedAuthorityFingerprint &&
              currentProjectDefault.currentAuthorityFingerprint &&
              currentProjectDefault.consentedAuthorityFingerprint ===
                currentProjectDefault.currentAuthorityFingerprint,
          )
        : true),
  );

  const isFromProjectDefault = Boolean(
    !thread &&
      activeProject &&
      effectiveEnvKind !== "workspace-only" &&
      currentProjectDefault &&
      draftComposer?.fromProjectDefault === true &&
      effectiveEnvId !== null &&
      currentProjectDefault.environmentId === effectiveEnvId &&
      projectDefaultFingerprintMatches,
  );

  const isProjectDefaultConsented = Boolean(
    !thread &&
      activeProject &&
      effectiveEnvKind !== "workspace-only" &&
      effectiveApprovalMode !== "full-access" &&
      currentProjectDefault &&
      draftComposer?.fromProjectDefault === true &&
      effectiveEnvId !== null &&
      currentProjectDefault.environmentId === effectiveEnvId &&
      projectDefaultFingerprintMatches,
  );

  const isDraftEscalationConfirmed = Boolean(
    draftEscalationConfirmedById[currentDraftId] ||
      localConfirmedDraftIds[currentDraftId] ||
      isProjectDefaultConsented,
  );
  function markDraftEscalationConfirmed(draftId = currentDraftId) {
    onConfirmDraftEscalation?.(draftId, true);
    setLocalConfirmedDraftIds((prev) =>
      prev[draftId] ? prev : { ...prev, [draftId]: true },
    );
  }
  function clearDraftEscalationConfirmed(draftId = currentDraftId) {
    onConfirmDraftEscalation?.(draftId, false);
    setLocalConfirmedDraftIds((prev) => {
      if (!prev[draftId]) return prev;
      const next = { ...prev };
      delete next[draftId];
      return next;
    });
  }

  function maybeOfferProjectDefault(
    nextEnv: WorkspaceEnvironment,
    previousEnvId: string | null,
  ) {
    if (!activeProject) return;
    if (
      nextEnv.id === BUILTIN_WORKSPACE_ONLY_ENV_ID ||
      nextEnv.runtimeKind === "scratch" ||
      currentProjectDefault?.environmentId === nextEnv.id
    ) {
      setOfferEnv(null);
      return;
    }
    if (isProjectOfferDismissed || previousEnvId === nextEnv.id) {
      return;
    }
    setSavedOfferState(null);
    setOfferEnv(nextEnv);
  }

  async function handleRememberProjectDefault() {
    if (!activeProject || !offerEnv) return;
    const prevDefaultId = currentProjectDefault?.environmentId ?? null;
    const envToSave = offerEnv;
    setOfferEnv(null);
    try {
      await onSetProjectDefault?.(activeProject.recordId, envToSave.id);
      if (!thread) {
        onUpdateDraftComposer?.({ fromProjectDefault: true });
      }
      setSavedOfferState({
        projectRecordId: activeProject.recordId,
        projectLabel: activeProject.label,
        envName: envToSave.name,
        previousDefaultEnvId: prevDefaultId,
      });
      if (savedOfferTimerRef.current !== null) {
        clearTimeout(savedOfferTimerRef.current);
      }
      savedOfferTimerRef.current = setTimeout(() => {
        savedOfferTimerRef.current = null;
        setSavedOfferState(null);
      }, 5000);
    } catch (err) {
      setPermError(formatIpcError(err, "Failed to save project default"));
    }
  }

  async function handleUndoProjectDefault() {
    if (!savedOfferState) return;
    const undoTarget = savedOfferState;
    setSavedOfferState(null);
    if (savedOfferTimerRef.current !== null) {
      clearTimeout(savedOfferTimerRef.current);
      savedOfferTimerRef.current = null;
    }
    try {
      await onSetProjectDefault?.(
        undoTarget.projectRecordId,
        undoTarget.previousDefaultEnvId,
      );
      if (!thread) {
        const currentEnvId =
          activeNamedEnvironment?.id ?? explicitEnvironmentId ?? null;
        onUpdateDraftComposer?.({
          fromProjectDefault: Boolean(
            undoTarget.previousDefaultEnvId &&
              currentEnvId &&
              undoTarget.previousDefaultEnvId === currentEnvId,
          ),
        });
      }
    } catch (err) {
      setPermError(formatIpcError(err, "Failed to undo project default"));
    }
  }

  function handleDismissProjectOffer() {
    if (!activeProject) return;
    const dismissalKey = `${workspaceId}::${activeProject.recordId}`;
    setOfferEnv(null);
    setLocalDismissedProjects((prev) => ({
      ...prev,
      [dismissalKey]: true,
    }));
    void onDismissProjectDefaultOffer?.(activeProject.recordId)?.catch(
      () => {},
    );
  }

  async function handleDay1AddFolderOrRepo() {
    setPermError(null);
    try {
      const added = onAddLocalRepo
        ? await onAddLocalRepo()
        : await onAddGrantedFolder();
      if (added) {
        setPopMenu("env");
      }
    } catch (err) {
      setPermError(
        formatIpcError(err, "Failed to add local folder or repo"),
      );
    }
  }

  async function executeDraftCreateAndSend(submitPayload: {
    readonly rawValue: string;
    readonly text: string;
    readonly attachments?: readonly ThreadAttachment[];
    readonly providerId: string;
    readonly model: string | null;
    readonly effort: string | null;
    readonly environmentKind: EnvironmentKind;
    readonly capabilityProfile: CapabilityProfile;
    readonly localApprovalMode: LocalApprovalMode;
    readonly environmentConfig?: Record<string, unknown>;
    readonly environmentSelection?: DraftEnvironmentSelection | null;
    readonly linkedRecords?: readonly DraftLinkedRecord[];
    readonly confirmEscalation: boolean;
  }) {
    if (!onCreateAndSend) return;
    await onCreateAndSend({
      text: submitPayload.text,
      ...(submitPayload.attachments
        ? { attachments: submitPayload.attachments }
        : {}),
      providerId: submitPayload.providerId,
      model: submitPayload.model,
      effort: submitPayload.effort,
      environmentKind: submitPayload.environmentKind,
      capabilityProfile: submitPayload.capabilityProfile,
      localApprovalMode: submitPayload.localApprovalMode,
      ...(submitPayload.environmentConfig
        ? { environmentConfig: submitPayload.environmentConfig }
        : {}),
      ...(submitPayload.environmentSelection !== undefined
        ? { environmentSelection: submitPayload.environmentSelection }
        : {}),
      ...(submitPayload.linkedRecords && submitPayload.linkedRecords.length > 0
        ? { linkedRecords: submitPayload.linkedRecords }
        : {}),
      ...(submitPayload.confirmEscalation ? { confirmEscalation: true } : {}),
    });
    setComposerValue((cur: string) =>
      cur === submitPayload.rawValue ? "" : cur,
    );
  }

  async function handleSubmit() {
    if (submittingRef.current || isTurnBusy || isRevoked) return;
    const rawValue = composerValue;
    const text = rawValue.trim();
    if (!text) return;
    const attachmentsToSend =
      activeStagedAttachments.length > 0 ? activeStagedAttachments : undefined;
    if (!thread && onCreateAndSend) {
      const envKind = effectiveDraftEnvKind;
      const isZeroPrimaryDraft =
        envKind !== "workspace-only" &&
        effectiveDraftSelection?.mode === "repos" &&
        effectiveDraftSelection.primaryRepositoryId === null &&
        effectiveDraftSelection.referenceRepositoryIds.length > 0;
      const resolved = isZeroPrimaryDraft
        ? {
            capabilityProfile: "folder-read" as const,
            localApprovalMode: "standard" as const,
          }
        : resolveEffectiveLocalApprovalMode(envKind, effectiveDraftMode);
      const draftEnvId =
        typeof effectiveDraftSelection?.environmentId === "string" &&
        effectiveDraftSelection.environmentId.trim()
          ? effectiveDraftSelection.environmentId.trim()
          : undefined;
      const envConfig = isZeroPrimaryDraft
        ? {
            zeroPrimary: true,
            cwd: "",
            referenceRepositoryIds: [
              ...effectiveDraftSelection!.referenceRepositoryIds,
            ],
            ...(draftEnvId ? { environmentId: draftEnvId } : {}),
          }
        : envKind !== "workspace-only" && effectiveDraftFolder
          ? {
              cwd: effectiveDraftFolder,
              folderPath: effectiveDraftFolder,
              ...(draftEnvId ? { environmentId: draftEnvId } : {}),
              ...(effectivePrimaryRepo
                ? { repositoryId: effectivePrimaryRepo.repository.id }
                : {}),
              ...(effectiveReferenceRepos.length > 0
                ? {
                    referenceRepositoryIds: effectiveReferenceRepos.map(
                      (r) => r.repository.id,
                    ),
                  }
                : {}),
              ...(envKind === "git-worktree"
                ? {
                    repoDir: effectiveDraftFolder,
                    ...(draftWorktreeConfig.branchName
                      ? { branchName: draftWorktreeConfig.branchName }
                      : {}),
                    ...(draftWorktreeConfig.baseRef
                      ? { baseRef: draftWorktreeConfig.baseRef }
                      : {}),
                  }
                : {}),
            }
          : draftEnvId
            ? { environmentId: draftEnvId }
            : undefined;
      if (
        resolved.localApprovalMode === "full-access" &&
        !draftFullAccessConfirmed
      ) {
        setFullAccessError(null);
        setFullAccessConfirmOpen(true);
        return;
      }
      if (
        resolved.capabilityProfile !== "business" &&
        !isDraftEscalationConfirmed
      ) {
        setPendingDraftSubmit({
          rawValue,
          text,
          ...(attachmentsToSend ? { attachments: attachmentsToSend } : {}),
          providerId: activeProvider.id,
          model: effectiveSelectedModel,
          effort: effectiveSelectedEffort,
          environmentKind: envKind,
          capabilityProfile: resolved.capabilityProfile,
          localApprovalMode: resolved.localApprovalMode,
          ...(envConfig ? { environmentConfig: envConfig } : {}),
          ...(effectiveDraftSelection !== null
            ? { environmentSelection: effectiveDraftSelection }
            : {}),
          ...(draftComposer?.linkedRecords &&
          draftComposer.linkedRecords.length > 0
            ? { linkedRecords: draftComposer.linkedRecords }
            : {}),
        });
        setDraftSubmitConfirmOpen(true);
        return;
      }
      submittingRef.current = true;
      setSubmitting(true);
      setAttachError(null);
      wasNearBottomRef.current = true;
      try {
        await executeDraftCreateAndSend({
          rawValue,
          text,
          ...(attachmentsToSend ? { attachments: attachmentsToSend } : {}),
          providerId: activeProvider.id,
          model: effectiveSelectedModel,
          effort: effectiveSelectedEffort,
          environmentKind: envKind,
          capabilityProfile: resolved.capabilityProfile,
          localApprovalMode: resolved.localApprovalMode,
          ...(envConfig ? { environmentConfig: envConfig } : {}),
          ...(effectiveDraftSelection !== null
            ? { environmentSelection: effectiveDraftSelection }
            : {}),
          ...(draftComposer?.linkedRecords &&
          draftComposer.linkedRecords.length > 0
            ? { linkedRecords: draftComposer.linkedRecords }
            : {}),
          confirmEscalation: resolved.capabilityProfile !== "business",
        });
      } catch {
        setComposerValue((prev: string) => (prev ? prev : rawValue));
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    setAttachError(null);
    wasNearBottomRef.current = true;
    try {
      if (!thread) {
        await onCreateThread({
          providerId: activeProvider.id,
          ...(effectiveSelectedModel ? { model: effectiveSelectedModel } : {}),
          initialText: text,
          ...(attachmentsToSend ? { attachments: attachmentsToSend } : {}),
        });
      } else if (isRunning || thread.status === "waiting_interaction") {
        await onEnqueueFollowUp(
          text,
          attachmentsToSend,
          effectiveSelectedModel ?? null,
          effectiveApprovalMode,
          activeProvider.id,
          effectiveSelectedEffort ?? null,
        );
      } else {
        await onSendTurn(
          text,
          activeProvider.id,
          attachmentsToSend,
          effectiveSelectedModel ?? null,
          effectiveApprovalMode,
          effectiveSelectedEffort ?? null,
        );
      }
      setComposerValue((cur: string) => (cur === rawValue ? "" : cur));
    } catch {
      setComposerValue((prev: string) => (prev ? prev : rawValue));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  const hasGrantedFolder = thread
    ? hasFolderGrant(thread)
    : effectiveDraftEnvKind === "granted-folder";
  const showCodeMetadata = thread
    ? hasCodePanelCapability(thread)
    : effectiveDraftEnvKind === "git-worktree";
  const rawFolderPath = thread
    ? (hasGrantedFolder || showCodeMetadata) &&
      typeof thread.environmentConfig["repoDir"] === "string"
      ? thread.environmentConfig["repoDir"]
      : (hasGrantedFolder || showCodeMetadata) &&
          typeof thread.environmentConfig["folderPath"] === "string"
        ? thread.environmentConfig["folderPath"]
        : (hasGrantedFolder || showCodeMetadata) &&
            typeof thread.environmentConfig["cwd"] === "string"
          ? thread.environmentConfig["cwd"]
          : null
    : effectiveDraftFolder;
  const folderName = rawFolderPath
    ? rawFolderPath.split("/").filter(Boolean).pop() ?? rawFolderPath
    : null;
  const capabilityLabel =
    effectiveEnvKind !== "workspace-only"
      ? effectiveEnvKind === "git-worktree"
        ? `worktree · ${formatApprovalModeCompact(effectiveApprovalMode)}`
        : (getCapabilityBadgeLabel(effectiveProfile) ??
            formatApprovalModeCompact(effectiveApprovalMode))
      : null;

  const branchName = thread
    ? showCodeMetadata
      ? typeof thread.environmentConfig["branchName"] === "string"
        ? thread.environmentConfig["branchName"]
        : typeof thread.environmentConfig["branch"] === "string"
          ? thread.environmentConfig["branch"]
          : null
      : null
    : effectiveDraftEnvKind === "git-worktree" && draftWorktreeConfig.branchName
      ? draftWorktreeConfig.branchName
      : null;

  function resolveProviderForProfile(profile: CapabilityProfile): string {
    if (activeProvider.supportedProfiles.includes(profile)) {
      return activeProvider.id;
    }
    const compatible =
      providers.find(
        (p) =>
          p.supportedProfiles.includes(profile) &&
          providerHealthById[p.id]?.available !== false,
      ) ?? providers.find((p) => p.supportedProfiles.includes(profile));
    return compatible?.id ?? activeProvider.id;
  }

  const PROFILE_RANK: Record<CapabilityProfile, number> = {
    business: 0,
    "folder-read": 1,
    "folder-write": 2,
    "code-execution": 3,
  };

  async function probeFolderForModal(folderPath: string) {
    if (!folderPath) {
      setRepoInspection(null);
      setRepoInspectError(null);
      return;
    }
    setRepoInspecting(true);
    setRepoInspectError(null);
    try {
      const info = await onInspectGitRepo(folderPath);
      setRepoInspection(info);
      setEnvBaseRef(info.currentBranch ?? "HEAD");
      if (!info.isGitRepo) {
        setEnvUseWorktree(false);
      }
    } catch (err) {
      setRepoInspection(null);
      setRepoInspectError(
        formatIpcError(err, "Failed to inspect folder"),
      );
    } finally {
      setRepoInspecting(false);
    }
  }

  function openEnvironmentModal(opts?: {
    readonly forceAttach?: boolean;
    readonly folder?: string;
    readonly useWorktree?: boolean;
  }) {
    const initialAttachKind: "workspace-only" | "local-folder" =
      opts?.forceAttach || effectiveEnvKind !== "workspace-only"
        ? "local-folder"
        : "workspace-only";
    const initialWritableRepoIds: string[] = opts?.folder
      ? (() => {
          const hit = activeWorkspaceRepos.find((r) =>
            r.checkouts.some((c) => c.canonicalPath === opts.folder),
          );
          return hit ? [hit.repository.id] : [];
        })()
      : effectiveWritableRepos.map((r) => r.repository.id);
    const initialPrimaryRepoId = initialWritableRepoIds[0] ?? null;
    const initialRefIds =
      !opts?.folder &&
      thread?.activeEnvironmentSelection?.mode === "repos"
        ? [...thread.activeEnvironmentSelection.referenceRepositoryIds]
        : effectiveReferenceRepos.map((r) => r.repository.id);
    const initialFolder =
      opts?.folder ??
      (initialPrimaryRepoId
        ? (activeWorkspaceRepos.find(
            (r) => r.repository.id === initialPrimaryRepoId,
          )?.activeCheckout?.canonicalPath ?? rawFolderPath ?? "")
        : (rawFolderPath ?? ""));
    const initialUseWorktree =
      opts?.useWorktree ??
      (thread
        ? thread.environmentKind === "git-worktree"
        : Boolean(
            draftComposer?.useWorktree ?? effectiveEnvKind === "git-worktree",
          ));
    const initialMode: LocalApprovalMode =
      initialAttachKind === "workspace-only"
        ? "standard"
        : effectiveApprovalMode;

    setEnvAttachKind(initialAttachKind);
    setEnvWritableRepoIds(initialWritableRepoIds);
    setEnvRefRepoIds(initialRefIds);
    setEnvSelectedEnvironmentId(
      opts?.folder ? null : (explicitEnvironmentId ?? null),
    );
    setEnvSaveAsNamed(false);
    setEnvSaveName("");
    setEnvSaveMaxMode("full-access");
    setEnvFolder(initialFolder);
    setEnvUseWorktree(initialUseWorktree);
    setEnvTouchedWt(false);
    setEnvBranchName(
      !thread && draftWorktreeConfig.branchName
        ? draftWorktreeConfig.branchName
        : "",
    );
    setEnvBaseRef(
      !thread && draftWorktreeConfig.baseRef
        ? draftWorktreeConfig.baseRef
        : "HEAD",
    );
    setEnvApprovalMode(initialMode);
    setPendingEscalationConfirm(false);
    setEnvError(null);
    setEnvModalOpen(true);
    if (initialAttachKind === "local-folder" && initialFolder) {
      void probeFolderForModal(initialFolder);
    } else {
      setRepoInspection(null);
      setRepoInspectError(null);
    }
  }

  const prevEditEnvNonceRef = useRef(requestEditEnvironmentNonce);
  useEffect(() => {
    if (requestEditEnvironmentNonce !== prevEditEnvNonceRef.current) {
      prevEditEnvNonceRef.current = requestEditEnvironmentNonce;
      if (requestEditEnvironmentNonce > 0) {
        openEnvironmentModal();
      }
    }
  }, [requestEditEnvironmentNonce]);

  async function handleGrantFolderInline() {
    setEnvError(null);
    try {
      if (onAddLocalRepo) {
        const res = await onAddLocalRepo();
        if (res) {
          const pickedPath = typeof res === "string" ? res : res.folderPath;
          const pickedRepoId =
            typeof res === "string" ? undefined : res.repositoryId;
          setEnvAttachKind("local-folder");
          if (pickedRepoId) {
            setEnvPrimaryRepoId(pickedRepoId);
            setEnvRefRepoIds((prev) => prev.filter((id) => id !== pickedRepoId));
          }
          setEnvFolder(pickedPath);
          void probeFolderForModal(pickedPath);
        }
        return;
      }
      const picked = await onAddGrantedFolder();
      if (picked) {
        setEnvFolder(picked);
        setEnvAttachKind("local-folder");
        void probeFolderForModal(picked);
      }
    } catch (err) {
      setEnvError(
        formatIpcError(err, "Failed to grant folder"),
      );
    }
  }

  function formatEnvironmentSummaryBadge(env: WorkspaceEnvironment): string {
    if (env.source === "builtin" || env.runtimeKind === "scratch") {
      return "No local files";
    }
    const prim = env.primaryRepositoryId
      ? activeWorkspaceRepos.find(
          (r) => r.repository.id === env.primaryRepositoryId,
        )
      : null;
    const refCount = env.referenceRepositoryIds.length;
    if (!prim) {
      return refCount === 1 ? "1 repo · ro" : `${refCount} repos · ro`;
    }
    const modeTag =
      env.runtimeKind === "git-worktree" && prim.repository.kind === "git"
        ? "wt"
        : "local";
    if (env.source === "repo") {
      return env.runtimeKind === "git-worktree" ? "worktree" : "folder";
    }
    return `${prim.repository.shortTag} · ${modeTag}${refCount > 0 ? ` +${refCount} ro` : ""}`;
  }

  async function applyNamedEnvironmentSelection(
    env: WorkspaceEnvironment,
    overrides?: { readonly useWorktree?: boolean },
  ) {
    const previousEnvId = activeNamedEnvironment?.id ?? explicitEnvironmentId;
    setPermError(null);
    setPopMenu(null);
    if (env.runtimeKind === "scratch" || env.id === BUILTIN_WORKSPACE_ONLY_ENV_ID) {
      const wsSelection: DraftEnvironmentSelection = {
        mode: "workspace",
        environmentId: env.id,
        primaryRepositoryId: null,
        worktree: false,
        referenceRepositoryIds: [],
      };
      if (!thread) {
        onUpdateDraftComposer?.({
          environmentKind: "workspace-only",
          folderPath: null,
          useWorktree: false,
          localApprovalMode: "standard",
          environmentSelection: wsSelection,
          fromProjectDefault: false,
        });
        setDraftWorktreeConfig({});
        setDraftFullAccessConfirmed(false);
        clearDraftEscalationConfirmed();
        setOfferEnv(null);
        return;
      }
      if (
        thread.environmentKind === "workspace-only" &&
        explicitEnvironmentId === env.id
      ) {
        return;
      }
      setEnvBusy(true);
      try {
        await onUpdateThreadEnvironment({
          capabilityProfile: "business",
          environmentKind: "workspace-only",
          localApprovalMode: "standard",
          environmentConfig: { environmentId: env.id },
          environmentSelection: wsSelection,
          confirmEscalation: false,
        });
        setOfferEnv(null);
      } catch (err) {
        setPermError(formatIpcError(err, "Failed to switch environment"));
      } finally {
        setEnvBusy(false);
      }
      return;
    }

    const envWritableIds = getEnvironmentWritableRepositoryIds(env);
    const writableEntries = envWritableIds
      .map(
        (id) =>
          activeWorkspaceRepos.find((r) => r.repository.id === id) ?? null,
      )
      .filter((r): r is WorkspaceRepositoryWithCheckout => Boolean(r));
    if (envWritableIds.length > writableEntries.length) {
      setPermError(
        `One or more repositories for "${env.name}" are no longer registered in this workspace.`,
      );
      return;
    }
    const primEntry = writableEntries[0] ?? null;
    const primaryCheckoutPath =
      primEntry?.activeCheckout?.canonicalPath ??
      primEntry?.checkouts[0]?.canonicalPath ??
      null;
    const missingCheckout = writableEntries.find(
      (e) => !(e.activeCheckout?.canonicalPath ?? e.checkouts[0]?.canonicalPath),
    );
    if (missingCheckout) {
      setPermError(
        `"${missingCheckout.repository.name}" has no valid local checkout on this device.`,
      );
      return;
    }

    const worktreeEligible =
      writableEntries.length > 0 &&
      writableEntries.every(
        (e) =>
          e.repository.kind === "git" ||
          (e.repository.kind === "folder" &&
            (e.nestedRepositoryIds?.length ?? 0) > 0),
      );
    const wantsWorktree =
      overrides?.useWorktree !== undefined
        ? overrides.useWorktree
        : env.runtimeKind === "git-worktree";
    if (writableEntries.length > 0 && wantsWorktree && !worktreeEligible) {
      setPermError(
        `Cannot start isolated Git worktrees for "${env.name}": no eligible Git repositories were found. Refresh repositories or switch to direct checkout explicitly.`,
      );
      return;
    }
    const useWt = Boolean(writableEntries.length > 0 && wantsWorktree);
    const nextEnvKind: EnvironmentKind = useWt
      ? "git-worktree"
      : "granted-folder";
    const isZeroPrimary =
      writableEntries.length === 0 && env.referenceRepositoryIds.length > 0;
    const requestedMode: LocalApprovalMode = isZeroPrimary
      ? "standard"
      : LOCAL_APPROVAL_MODE_RANK[env.defaultLocalApprovalMode] <=
          LOCAL_APPROVAL_MODE_RANK[env.maxLocalApprovalMode]
        ? env.defaultLocalApprovalMode
        : env.maxLocalApprovalMode;
    const resolved = isZeroPrimary
      ? {
          capabilityProfile: "folder-read" as const,
          localApprovalMode: "standard" as const,
        }
      : resolveEffectiveLocalApprovalMode(nextEnvKind, requestedMode);

    const nextSelection: DraftEnvironmentSelection = {
      mode: "repos",
      environmentId: env.id,
      primaryRepositoryId: primEntry?.repository.id ?? null,
      writableRepositoryIds: writableEntries.map((e) => e.repository.id),
      worktree: useWt,
      referenceRepositoryIds: [...env.referenceRepositoryIds],
    };
    const nextEnvConfig: Record<string, unknown> = isZeroPrimary
      ? {
          zeroPrimary: true,
          cwd: "",
          environmentId: env.id,
          referenceRepositoryIds: [...env.referenceRepositoryIds],
        }
      : {
          cwd: primaryCheckoutPath ?? "",
          environmentId: env.id,
          ...(useWt
            ? { repoDir: primaryCheckoutPath ?? "" }
            : { folderPath: primaryCheckoutPath ?? "" }),
          ...(primEntry ? { repositoryId: primEntry.repository.id } : {}),
          ...(writableEntries.length > 1
            ? {
                writableRepositoryIds: writableEntries.map(
                  (e) => e.repository.id,
                ),
              }
            : {}),
          ...(env.referenceRepositoryIds.length > 0
            ? { referenceRepositoryIds: [...env.referenceRepositoryIds] }
            : {}),
        };

    if (!thread) {
      const compatibleProvider = resolveProviderForProfile(
        resolved.capabilityProfile,
      );
      onUpdateDraftComposer?.({
        environmentKind: nextEnvKind,
        folderPath: isZeroPrimary ? null : primaryCheckoutPath,
        useWorktree: useWt,
        localApprovalMode: resolved.localApprovalMode,
        environmentSelection: nextSelection,
        fromProjectDefault: false,
        ...(compatibleProvider !== activeProvider.id
          ? { providerId: compatibleProvider, model: null, effort: null }
          : {}),
      });
      if (compatibleProvider !== activeProvider.id) {
        setSelectedProviderId(compatibleProvider);
        setSelectedModel(null);
        setSelectedEffort(null);
      }
      setDraftWorktreeConfig({});
      setDraftFullAccessConfirmed(false);
      clearDraftEscalationConfirmed();
      if (activeProject === null) {
        void onUpdateRememberedDefaults?.({
          environmentKind: nextEnvKind,
          folderPath: isZeroPrimary ? null : primaryCheckoutPath,
          preferWorktree: useWt,
          localApprovalMode:
            resolved.localApprovalMode === "accept-edits"
              ? "accept-edits"
              : "standard",
          autoAcceptEditsOptIn: resolved.localApprovalMode === "accept-edits",
          environmentSelection: nextSelection,
          ...(compatibleProvider !== activeProvider.id
            ? { providerId: compatibleProvider, model: null, effort: null }
            : {}),
        });
      } else {
        maybeOfferProjectDefault(env, previousEnvId);
      }
      return;
    }

    const curFolder =
      typeof thread.environmentConfig["repoDir"] === "string"
        ? thread.environmentConfig["repoDir"]
        : typeof thread.environmentConfig["folderPath"] === "string"
          ? thread.environmentConfig["folderPath"]
          : typeof thread.environmentConfig["cwd"] === "string"
            ? thread.environmentConfig["cwd"]
            : "";
    const curRefSet = new Set(
      effectiveReferenceRepos.map((r) => r.repository.id),
    );
    const refsAdded = env.referenceRepositoryIds.some(
      (id) => !curRefSet.has(id),
    );
    const curWritableSet = new Set(
      effectiveWritableRepos.map((r) => r.repository.id),
    );
    const writablesAdded = writableEntries.some(
      (e) => !curWritableSet.has(e.repository.id),
    );
    const needsConfirm =
      PROFILE_RANK[resolved.capabilityProfile] >
        PROFILE_RANK[thread.executionPolicy.capabilityProfile] ||
      LOCAL_APPROVAL_MODE_RANK[resolved.localApprovalMode] >
        LOCAL_APPROVAL_MODE_RANK[
          thread.executionPolicy.localApprovalMode ?? "standard"
        ] ||
      (!isZeroPrimary && Boolean(primaryCheckoutPath) && primaryCheckoutPath !== curFolder) ||
      nextEnvKind !== thread.environmentKind ||
      writablesAdded ||
      refsAdded;

    if (needsConfirm) {
      setEnvAttachKind("local-folder");
      setEnvWritableRepoIds(writableEntries.map((e) => e.repository.id));
      setEnvRefRepoIds([...env.referenceRepositoryIds]);
      setEnvSelectedEnvironmentId(env.id);
      setEnvSaveAsNamed(false);
      setEnvSaveName("");
      setEnvFolder(primaryCheckoutPath ?? "");
      setEnvUseWorktree(useWt);
      setEnvTouchedWt(true);
      setEnvBranchName("");
      setEnvBaseRef("HEAD");
      setEnvApprovalMode(resolved.localApprovalMode);
      setEnvError(null);
      setPendingEscalationConfirm(true);
      setEnvModalOpen(true);
      return;
    }

    setEnvBusy(true);
    try {
      await onUpdateThreadEnvironment({
        capabilityProfile: resolved.capabilityProfile,
        environmentKind: nextEnvKind,
        localApprovalMode: resolved.localApprovalMode,
        environmentConfig: nextEnvConfig,
        environmentSelection: nextSelection,
        confirmEscalation: false,
      });
      maybeOfferProjectDefault(env, previousEnvId);
    } catch (err) {
      setPermError(formatIpcError(err, "Failed to update environment"));
    } finally {
      setEnvBusy(false);
    }
  }

  function computeEnvironmentSelection(): {
    capabilityProfile: CapabilityProfile;
    environmentKind: EnvironmentKind;
    localApprovalMode: LocalApprovalMode;
    environmentConfig: Record<string, unknown>;
    environmentSelection: DraftEnvironmentSelection;
  } {
    if (envAttachKind === "workspace-only") {
      return {
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        localApprovalMode: "standard",
        environmentConfig: { environmentId: BUILTIN_WORKSPACE_ONLY_ENV_ID },
        environmentSelection: {
          mode: "workspace",
          environmentId: BUILTIN_WORKSPACE_ONLY_ENV_ID,
          primaryRepositoryId: null,
          worktree: false,
          referenceRepositoryIds: [],
        },
      };
    }

    const selectedWritableRepos = envWritableRepoIds
      .map(
        (id) =>
          activeWorkspaceRepos.find((r) => r.repository.id === id) ?? null,
      )
      .filter((r): r is WorkspaceRepositoryWithCheckout => Boolean(r));
    const selectedWritableSet = new Set(
      selectedWritableRepos.map((r) => r.repository.id),
    );
    const coveredNestedChildIds = new Set<string>();
    for (const w of selectedWritableRepos) {
      if (w.repository.kind === "folder") {
        for (const cid of w.nestedRepositoryIds ?? []) {
          coveredNestedChildIds.add(cid);
        }
      }
    }
    const selectedPrimaryRepo = selectedWritableRepos[0] ?? null;
    const filteredRefIds = envRefRepoIds.filter(
      (id) =>
        !selectedWritableSet.has(id) &&
        !coveredNestedChildIds.has(id) &&
        activeWorkspaceRepos.some((r) => r.repository.id === id),
    );
    const matchingEnvId =
      envSelectedEnvironmentId &&
      envSelectedEnvironmentId !== BUILTIN_WORKSPACE_ONLY_ENV_ID
        ? envSelectedEnvironmentId
        : selectedWritableRepos.length === 1 &&
            selectedPrimaryRepo &&
            filteredRefIds.length === 0
          ? `repo:${selectedPrimaryRepo.repository.id}`
          : undefined;

    if (selectedPrimaryRepo) {
      const primaryPath =
        selectedPrimaryRepo.activeCheckout?.canonicalPath ??
        selectedPrimaryRepo.checkouts[0]?.canonicalPath ??
        envFolder;
      const worktreeEligible = selectedWritableRepos.every(
        (e) =>
          e.repository.kind === "git" ||
          (e.repository.kind === "folder" &&
            (e.nestedRepositoryIds?.length ?? 0) > 0),
      );
      const useWt = Boolean(envUseWorktree && worktreeEligible);
      const nextEnvKind: EnvironmentKind = useWt
        ? "git-worktree"
        : "granted-folder";
      const resolved = resolveEffectiveLocalApprovalMode(
        nextEnvKind,
        envApprovalMode,
      );
      const writableIds = selectedWritableRepos.map((r) => r.repository.id);
      return {
        capabilityProfile: resolved.capabilityProfile,
        environmentKind: nextEnvKind,
        localApprovalMode: resolved.localApprovalMode,
        environmentConfig: {
          cwd: primaryPath,
          ...(matchingEnvId ? { environmentId: matchingEnvId } : {}),
          ...(useWt
            ? {
                repoDir: primaryPath,
                ...(envBranchName.trim()
                  ? { branchName: envBranchName.trim() }
                  : {}),
                ...(envBaseRef.trim() ? { baseRef: envBaseRef.trim() } : {}),
              }
            : { folderPath: primaryPath }),
          repositoryId: selectedPrimaryRepo.repository.id,
          ...(writableIds.length > 1
            ? { writableRepositoryIds: writableIds }
            : {}),
          ...(filteredRefIds.length > 0
            ? { referenceRepositoryIds: filteredRefIds }
            : {}),
        },
        environmentSelection: {
          mode: "repos",
          ...(matchingEnvId ? { environmentId: matchingEnvId } : {}),
          primaryRepositoryId: selectedPrimaryRepo.repository.id,
          writableRepositoryIds: writableIds,
          worktree: useWt,
          ...(useWt && envBranchName.trim()
            ? { branchName: envBranchName.trim() }
            : {}),
          ...(useWt && envBaseRef.trim() ? { baseRef: envBaseRef.trim() } : {}),
          referenceRepositoryIds: filteredRefIds,
        },
      };
    }

    if (filteredRefIds.length > 0 && !envFolder) {
      return {
        capabilityProfile: "folder-read",
        environmentKind: "granted-folder",
        localApprovalMode: "standard",
        environmentConfig: {
          zeroPrimary: true,
          cwd: "",
          ...(matchingEnvId ? { environmentId: matchingEnvId } : {}),
          referenceRepositoryIds: filteredRefIds,
        },
        environmentSelection: {
          mode: "repos",
          ...(matchingEnvId ? { environmentId: matchingEnvId } : {}),
          primaryRepositoryId: null,
          worktree: false,
          referenceRepositoryIds: filteredRefIds,
        },
      };
    }

    const useWt = Boolean(envUseWorktree && repoInspection?.isGitRepo);
    const nextEnvKind: EnvironmentKind = useWt
      ? "git-worktree"
      : "granted-folder";
    const resolved = resolveEffectiveLocalApprovalMode(
      nextEnvKind,
      envApprovalMode,
    );
    if (useWt) {
      return {
        capabilityProfile: resolved.capabilityProfile,
        environmentKind: "git-worktree",
        localApprovalMode: resolved.localApprovalMode,
        environmentConfig: {
          cwd: envFolder,
          repoDir: envFolder,
          ...(envBranchName.trim()
            ? { branchName: envBranchName.trim() }
            : {}),
          ...(envBaseRef.trim() ? { baseRef: envBaseRef.trim() } : {}),
          ...(filteredRefIds.length > 0
            ? { referenceRepositoryIds: filteredRefIds }
            : {}),
        },
        environmentSelection: {
          mode: "repos",
          primaryRepositoryId: null,
          worktree: true,
          ...(envBranchName.trim() ? { branchName: envBranchName.trim() } : {}),
          ...(envBaseRef.trim() ? { baseRef: envBaseRef.trim() } : {}),
          referenceRepositoryIds: filteredRefIds,
        },
      };
    }
    return {
      capabilityProfile: resolved.capabilityProfile,
      environmentKind: "granted-folder",
      localApprovalMode: resolved.localApprovalMode,
      environmentConfig: {
        cwd: envFolder,
        folderPath: envFolder,
        ...(filteredRefIds.length > 0
          ? { referenceRepositoryIds: filteredRefIds }
          : {}),
      },
      environmentSelection: {
        mode: "repos",
        primaryRepositoryId: null,
        worktree: false,
        referenceRepositoryIds: filteredRefIds,
      },
    };
  }

  function requiresEscalationConfirmation(): boolean {
    const selection = computeEnvironmentSelection();
    if (selection.localApprovalMode === "full-access") {
      return true;
    }
    if (!thread) {
      if (selection.capabilityProfile === "business") {
        return false;
      }
      return (
        !isDraftEscalationConfirmed ||
        selection.environmentKind !== effectiveDraftEnvKind ||
        (Boolean(envFolder) && envFolder !== (effectiveDraftFolder ?? "")) ||
        JSON.stringify(selection.environmentSelection) !==
          JSON.stringify(effectiveDraftSelection)
      );
    }
    const curRank = PROFILE_RANK[thread.executionPolicy.capabilityProfile];
    const nextRank = PROFILE_RANK[selection.capabilityProfile];
    if (nextRank > curRank) return true;
    const curModeRank =
      LOCAL_APPROVAL_MODE_RANK[
        thread.executionPolicy.localApprovalMode ?? "standard"
      ];
    if (
      LOCAL_APPROVAL_MODE_RANK[selection.localApprovalMode] > curModeRank
    ) {
      return true;
    }
    if (selection.environmentKind !== "workspace-only") {
      const curFolder =
        typeof thread.environmentConfig["repoDir"] === "string"
          ? thread.environmentConfig["repoDir"]
          : typeof thread.environmentConfig["folderPath"] === "string"
            ? thread.environmentConfig["folderPath"]
            : typeof thread.environmentConfig["cwd"] === "string"
              ? thread.environmentConfig["cwd"]
              : "";
      const nextPrimaryCwd =
        typeof selection.environmentConfig["cwd"] === "string"
          ? selection.environmentConfig["cwd"]
          : "";
      if (nextPrimaryCwd && nextPrimaryCwd !== curFolder) return true;
      if (selection.environmentKind !== thread.environmentKind) return true;
      const curWritableIds = effectiveWritableRepos
        .map((r) => r.repository.id)
        .join(",");
      const nextWritableIds = (
        selection.environmentSelection.writableRepositoryIds ?? []
      ).join(",");
      if (curWritableIds !== nextWritableIds) return true;
      const curRefIds = effectiveReferenceRepos
        .map((r) => r.repository.id)
        .join(",");
      const nextRefIds =
        selection.environmentSelection.referenceRepositoryIds.join(",");
      if (curRefIds !== nextRefIds) return true;
    }
    return false;
  }

  async function applyLocalApprovalModeSelection(
    nextMode: LocalApprovalMode,
    confirmedFullAccess = false,
  ) {
    setPermError(null);
    if (nextMode === "full-access" && !confirmedFullAccess) {
      setFullAccessError(null);
      setFullAccessConfirmOpen(true);
      return;
    }
    if (!thread) {
      const compatibleProvider =
        nextMode !== "standard" &&
        !(activeProvider.supportedApprovalModes ?? ["standard"]).includes(
          nextMode,
        )
          ? resolveProviderForProfile(
              nextMode === "full-access" ? "code-execution" : "folder-write",
            )
          : activeProvider.id;
      onUpdateDraftComposer?.({
        localApprovalMode: nextMode,
        ...(compatibleProvider !== activeProvider.id
          ? { providerId: compatibleProvider, model: null, effort: null }
          : {}),
      });
      if (compatibleProvider !== activeProvider.id) {
        setSelectedProviderId(compatibleProvider);
        setSelectedModel(null);
        setSelectedEffort(null);
      }
      if (nextMode === "full-access") {
        setDraftFullAccessConfirmed(true);
        markDraftEscalationConfirmed();
      } else {
        setDraftFullAccessConfirmed(false);
        if (nextMode === "accept-edits") {
          markDraftEscalationConfirmed();
        }
        void onUpdateRememberedDefaults?.({
          localApprovalMode: nextMode,
          autoAcceptEditsOptIn: nextMode === "accept-edits",
          ...(compatibleProvider !== activeProvider.id
            ? { providerId: compatibleProvider, model: null, effort: null }
            : {}),
        });
      }
      return;
    }

    const nextEnv = resolveEffectiveLocalApprovalMode(
      thread.environmentKind,
      nextMode,
    );
    try {
      await onUpdateThreadEnvironment({
        capabilityProfile: nextEnv.capabilityProfile,
        environmentKind: thread.environmentKind,
        environmentConfig: thread.environmentConfig,
        ...(thread.activeEnvironmentSelection
          ? { environmentSelection: thread.activeEnvironmentSelection }
          : {}),
        localApprovalMode: nextEnv.localApprovalMode,
        confirmEscalation: true,
      });
    } catch (err) {
      const msg = formatIpcError(err, "Failed to update permission mode");
      if (confirmedFullAccess) {
        throw err;
      }
      setPermError(msg);
    }
  }

  async function handleSwitchToAcceptEdits() {
    await applyLocalApprovalModeSelection("accept-edits");
  }

  async function submitEnvironmentModal(confirmed = false) {
    setEnvError(null);
    const hasReposSelected =
      Boolean(envPrimaryRepoId) || envRefRepoIds.length > 0 || Boolean(envFolder);
    if (envAttachKind === "local-folder" && !hasReposSelected) {
      setEnvError(
        activeWorkspaceRepos.length > 0
          ? "Pick a primary repository or enable at least one read-only repo."
          : "Select or grant a local folder first.",
      );
      return;
    }
    if (envAttachKind === "local-folder" && envSaveAsNamed) {
      if (!envSaveName.trim()) {
        setEnvError("Enter a name to save this environment.");
        return;
      }
      if (
        !envPrimaryRepoId &&
        envRefRepoIds.length === 0
      ) {
        setEnvError(
          "Register a local repository in Settings → Repos & folders before saving a named environment.",
        );
        return;
      }
    }
    let selection = computeEnvironmentSelection();
    const needsConfirm = requiresEscalationConfirmation();
    if (needsConfirm && !confirmed) {
      setPendingEscalationConfirm(true);
      return;
    }

    if (
      envAttachKind === "local-folder" &&
      envSaveAsNamed &&
      onCreateEnvironment
    ) {
      setEnvBusy(true);
      try {
        const isZeroPrimarySave = !envPrimaryRepoId;
        const maxMode: LocalApprovalMode = isZeroPrimarySave
          ? "standard"
          : envSaveMaxMode;
        const defaultMode: "standard" | "accept-edits" =
          isZeroPrimarySave ||
          selection.localApprovalMode === "standard" ||
          maxMode === "standard"
            ? "standard"
            : "accept-edits";
        const createdEnv = await onCreateEnvironment({
          name: envSaveName.trim(),
          runtimeKind:
            selection.environmentKind === "git-worktree"
              ? "git-worktree"
              : "local-folder",
          primaryRepositoryId: envPrimaryRepoId,
          writableRepositoryIds:
            selection.environmentSelection.writableRepositoryIds ??
            (envPrimaryRepoId ? [envPrimaryRepoId] : []),
          referenceRepositoryIds: selection.environmentSelection.referenceRepositoryIds,
          defaultLocalApprovalMode: defaultMode,
          maxLocalApprovalMode: maxMode,
        });
        const clampedMode =
          LOCAL_APPROVAL_MODE_RANK[selection.localApprovalMode] <=
          LOCAL_APPROVAL_MODE_RANK[createdEnv.maxLocalApprovalMode]
            ? selection.localApprovalMode
            : createdEnv.maxLocalApprovalMode;
        const resolvedMode = isZeroPrimarySave
          ? {
              capabilityProfile: "folder-read" as const,
              localApprovalMode: "standard" as const,
            }
          : resolveEffectiveLocalApprovalMode(
              selection.environmentKind,
              clampedMode,
            );
        selection = {
          ...selection,
          capabilityProfile: resolvedMode.capabilityProfile,
          localApprovalMode: resolvedMode.localApprovalMode,
          environmentConfig: {
            ...selection.environmentConfig,
            environmentId: createdEnv.id,
          },
          environmentSelection: {
            ...selection.environmentSelection,
            environmentId: createdEnv.id,
          },
        };
      } catch (err) {
        setEnvError(formatIpcError(err, "Failed to save named environment"));
        setEnvBusy(false);
        return;
      } finally {
        setEnvBusy(false);
      }
    }

    const selectedPrimaryPath =
      typeof selection.environmentConfig["cwd"] === "string" &&
      selection.environmentConfig["cwd"]
        ? selection.environmentConfig["cwd"]
        : null;

    if (!thread) {
      const chosenProviderId = resolveProviderForProfile(
        selection.capabilityProfile,
      );
      const nextDraftPatch = {
        environmentKind: selection.environmentKind,
        folderPath:
          selection.environmentKind === "workspace-only"
            ? null
            : selectedPrimaryPath,
        useWorktree: selection.environmentKind === "git-worktree",
        localApprovalMode: selection.localApprovalMode,
        environmentSelection: selection.environmentSelection,
        fromProjectDefault: false,
        ...(chosenProviderId !== activeProvider.id
          ? { providerId: chosenProviderId, model: null, effort: null }
          : {}),
      };
      onUpdateDraftComposer?.(nextDraftPatch);
      if (chosenProviderId !== activeProvider.id) {
        setSelectedProviderId(chosenProviderId);
        setSelectedModel(null);
        setSelectedEffort(null);
      }
      if (selection.environmentKind === "git-worktree") {
        setDraftWorktreeConfig({
          ...(envBranchName.trim() ? { branchName: envBranchName.trim() } : {}),
          ...(envBaseRef.trim() ? { baseRef: envBaseRef.trim() } : {}),
        });
      } else {
        setDraftWorktreeConfig({});
      }
      clearDraftEscalationConfirmed();
      if (selection.localApprovalMode === "full-access") {
        setDraftFullAccessConfirmed(true);
      } else {
        setDraftFullAccessConfirmed(false);
        if (activeProject === null) {
          void onUpdateRememberedDefaults?.({
            environmentKind: selection.environmentKind,
            folderPath:
              selection.environmentKind === "workspace-only"
                ? null
                : selectedPrimaryPath,
            preferWorktree: selection.environmentKind === "git-worktree",
            localApprovalMode: selection.localApprovalMode,
            autoAcceptEditsOptIn: selection.localApprovalMode === "accept-edits",
            environmentSelection: selection.environmentSelection,
            ...(chosenProviderId !== activeProvider.id
              ? { providerId: chosenProviderId, model: null, effort: null }
              : {}),
          });
        }
      }
      if (activeProject && selection.environmentSelection.environmentId) {
        const matched = effectiveEnvironments.find(
          (e) => e.id === selection.environmentSelection.environmentId,
        );
        if (matched) {
          maybeOfferProjectDefault(
            matched,
            activeNamedEnvironment?.id ?? explicitEnvironmentId,
          );
        }
      }
      setEnvModalOpen(false);
      setPendingEscalationConfirm(false);
      return;
    }

    setEnvBusy(true);
    try {
      await onUpdateThreadEnvironment({
        capabilityProfile: selection.capabilityProfile,
        environmentKind: selection.environmentKind,
        localApprovalMode: selection.localApprovalMode,
        environmentConfig: selection.environmentConfig,
        environmentSelection: selection.environmentSelection,
        confirmEscalation: confirmed || needsConfirm,
      });
      if (activeProject && selection.environmentSelection.environmentId) {
        const matched = effectiveEnvironments.find(
          (e) => e.id === selection.environmentSelection.environmentId,
        );
        if (matched) {
          maybeOfferProjectDefault(
            matched,
            activeNamedEnvironment?.id ?? explicitEnvironmentId,
          );
        }
      }
      setEnvModalOpen(false);
      setPendingEscalationConfirm(false);
    } catch (err) {
      setEnvError(
        formatIpcError(err, "Failed to update environment"),
      );
    } finally {
      setEnvBusy(false);
    }
  }

  const activeChildren = childThreads.filter((c) => !c.archivedAt);
  const explicitTopbarRecord =
    records.find(
      (r) =>
        (r.linkRole === "primary" || r.linkRole === "linked") &&
        r.entity === "task",
    ) ??
    records.find((r) => r.linkRole === "primary" || r.linkRole === "linked") ??
    null;

  const rememberedLastUsed = (() => {
    if (!rememberedDefaults) return null;
    const sel = rememberedDefaults.environmentSelection;
    if (sel?.mode === "repos") {
      const prim = sel.primaryRepositoryId
        ? activeWorkspaceRepos.find(
            (r) => r.repository.id === sel.primaryRepositoryId,
          ) ?? null
        : null;
      const refs = sel.referenceRepositoryIds
        .map((id) => activeWorkspaceRepos.find((r) => r.repository.id === id))
        .filter((r): r is WorkspaceRepositoryWithCheckout => Boolean(r));
      if (!prim && refs.length === 0) return null;
      const label = prim
        ? `${prim.repository.name}${sel.worktree && prim.repository.kind === "git" ? " (wt)" : ""}${
            refs.length > 0 ? ` +${refs.length} ro` : ""
          }`
        : refs.length === 1
          ? `${refs[0]!.repository.name} (read-only)`
          : `${refs.length} repos (read-only)`;
      const folderPath =
        prim?.activeCheckout?.canonicalPath ??
        prim?.checkouts[0]?.canonicalPath ??
        rememberedDefaults.folderPath ??
        null;
      const envKind: EnvironmentKind =
        prim && sel.worktree && prim.repository.kind === "git"
          ? "git-worktree"
          : "granted-folder";
      const pillKind: "git" | "folder" =
        prim?.repository.kind === "git" ? "git" : "folder";
      const isSelected =
        effectiveDraftEnvKind !== "workspace-only" &&
        JSON.stringify(effectiveDraftSelection) === JSON.stringify(sel);
      return {
        label,
        kind: pillKind,
        isSelected,
        apply: () => {
          if (isSelected) {
            onUpdateDraftComposer?.({
              environmentKind: "workspace-only",
              folderPath: null,
              useWorktree: false,
              localApprovalMode: "standard",
              environmentSelection: null,
            });
            return;
          }
          const targetProfile: CapabilityProfile = !prim
            ? "folder-read"
            : resolveEffectiveLocalApprovalMode(
                envKind,
                rememberedDefaults.localApprovalMode,
              ).capabilityProfile;
          const compatibleProvider = resolveProviderForProfile(targetProfile);
          onUpdateDraftComposer?.({
            environmentKind: envKind,
            folderPath,
            useWorktree: envKind === "git-worktree",
            localApprovalMode: !prim
              ? "standard"
              : rememberedDefaults.localApprovalMode,
            environmentSelection: sel,
            ...(compatibleProvider !== activeProvider.id
              ? { providerId: compatibleProvider, model: null, effort: null }
              : {}),
          });
          if (compatibleProvider !== activeProvider.id) {
            setSelectedProviderId(compatibleProvider);
            setSelectedModel(null);
            setSelectedEffort(null);
          }
        },
      };
    }
    if (
      rememberedDefaults.environmentKind !== "workspace-only" &&
      rememberedDefaults.folderPath
    ) {
      const base =
        rememberedDefaults.folderPath.split("/").filter(Boolean).pop() ??
        rememberedDefaults.folderPath;
      const isSelected =
        effectiveDraftEnvKind === rememberedDefaults.environmentKind &&
        effectiveDraftFolder === rememberedDefaults.folderPath;
      return {
        label: `${base}${rememberedDefaults.preferWorktree ? " (wt)" : ""}`,
        kind: (rememberedDefaults.environmentKind === "git-worktree"
          ? "git"
          : "folder") as "git" | "folder",
        isSelected,
        apply: () => {
          if (isSelected) {
            onUpdateDraftComposer?.({
              environmentKind: "workspace-only",
              folderPath: null,
              useWorktree: false,
              localApprovalMode: "standard",
              environmentSelection: null,
            });
            return;
          }
          onUpdateDraftComposer?.({
            environmentKind: rememberedDefaults.environmentKind,
            folderPath: rememberedDefaults.folderPath,
            useWorktree: rememberedDefaults.preferWorktree,
            localApprovalMode: rememberedDefaults.localApprovalMode,
          });
        },
      };
    }
    return null;
  })();

  const modalSelection = envModalOpen ? computeEnvironmentSelection() : null;
  const modalHasReferenceRepos =
    envAttachKind === "local-folder" && envRefRepoIds.length > 0;
  const modalShowHonestBanner =
    modalSelection !== null &&
    modalHasReferenceRepos &&
    modalSelection.capabilityProfile === "code-execution";
  const modalIsZeroPrimary =
    envAttachKind === "local-folder" &&
    activeWorkspaceRepos.length > 0 &&
    !envPrimaryRepoId;

  useEffect(() => {
    const nonceChanged =
      focusComposerNonce !== prevFocusComposerNonceRef.current;
    prevFocusComposerNonceRef.current = focusComposerNonce;
    if ((!nonceChanged && thread) || isRevoked || envModalOpen) return;
    if (typeof window === "undefined") return;
    const rafId = window.requestAnimationFrame(() => {
      composerTextareaRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [focusComposerNonce, thread?.id, isRevoked, envModalOpen]);

  return (
    <section className="main" aria-label="Conversation">
      <header className="topbar">
        <h2>
          {thread ? (
            <>
              {parentThread && (
                <>
                  <button
                    type="button"
                    className="crumb"
                    onClick={() => onSelectThread?.(parentThread.id)}
                  >
                    {parentThread.title}
                  </button>
                  <span className="crumb"> › </span>
                </>
              )}
              {thread.title}
            </>
          ) : activeProject ? (
            <>
              <span className="crumb">{activeProject.label} / </span>
              New thread
            </>
          ) : (
            "New thread"
          )}
        </h2>
        {thread?.isLead && <span className="badge">Lead</span>}
        {thread?.parentThreadId && (
          <ResolutionBadge
            resolutionState={thread.resolutionState ?? "open"}
          />
        )}
        {thread && explicitTopbarRecord && (
          <button
            type="button"
            className="tchip"
            title={`${explicitTopbarRecord.entity} · ${explicitTopbarRecord.label}`}
            onClick={() => onOpenRecord(explicitTopbarRecord)}
          >
            {explicitTopbarRecord.label}
          </button>
        )}
        {thread && (
          <div className="topbar-more-wrap" ref={topbarMenuRef}>
            <button
              type="button"
              className={`ib topbar-more-btn ${topbarMenuOpen ? "on" : ""}`}
              aria-label="Thread actions"
              aria-haspopup="menu"
              aria-expanded={topbarMenuOpen}
              title="Thread actions"
              disabled={isRevoked}
              onClick={() => setTopbarMenuOpen((prev) => !prev)}
            >
              <CockpitIcon name="more" size={15} />
            </button>
            {topbarMenuOpen && (
              <div
                className="pop topbar-menu"
                role="menu"
                aria-label="Thread actions"
              >
                {!thread.parentThreadId && onOpenNewSubthread && (
                  <button
                    type="button"
                    className="pi"
                    role="menuitem"
                    disabled={isRevoked}
                    onClick={() => {
                      setTopbarMenuOpen(false);
                      onOpenNewSubthread();
                    }}
                  >
                    <span style={{ color: "var(--muted)" }}>
                      <CockpitIcon name="subthread" size={14} />
                    </span>
                    <span className="nm">New subthread…</span>
                  </button>
                )}
                {!thread.parentThreadId && onSetThreadLead && (
                  <button
                    type="button"
                    className="pi"
                    role="menuitemcheckbox"
                    aria-checked={Boolean(thread.isLead)}
                    disabled={
                      isRevoked ||
                      Boolean(
                        operationsByKey[`thread:setLead:${thread.id}`]?.busy,
                      )
                    }
                    onClick={() => {
                      setTopbarMenuOpen(false);
                      void onSetThreadLead(thread.id, !thread.isLead);
                    }}
                  >
                    <span className="nm">
                      {thread.isLead
                        ? "Unset Lead coordinator"
                        : "Make Lead coordinator"}
                    </span>
                    {thread.isLead && (
                      <span className="ck">
                        <CockpitIcon name="check" size={13} />
                      </span>
                    )}
                  </button>
                )}
                {thread.parentThreadId && onSetThreadResolution && (
                  <button
                    type="button"
                    className="pi"
                    role="menuitem"
                    disabled={
                      isRevoked ||
                      Boolean(
                        operationsByKey[`thread:setResolution:${thread.id}`]
                          ?.busy,
                      )
                    }
                    onClick={() => {
                      setTopbarMenuOpen(false);
                      void onSetThreadResolution({
                        threadId: thread.id,
                        resolutionState:
                          thread.resolutionState === "resolved"
                            ? "reopened"
                            : "resolved",
                        ...(thread.childOutcome
                          ? { outcome: thread.childOutcome }
                          : {}),
                      });
                    }}
                  >
                    <span className="nm">
                      {thread.resolutionState === "resolved"
                        ? "Reopen subthread"
                        : "Mark resolved"}
                    </span>
                  </button>
                )}
                <div className="pdiv" />
                <button
                  type="button"
                  className="pi"
                  role="menuitem"
                  disabled={isRevoked}
                  onClick={() => {
                    setTopbarMenuOpen(false);
                    openEnvironmentModal();
                  }}
                >
                  <span style={{ color: "var(--muted)" }}>
                    <CockpitIcon name="folder" size={14} />
                  </span>
                  <span className="nm">Change environment…</span>
                </button>
              </div>
            )}
          </div>
        )}
        <span className="sp" />
        {thread && !contextRailOpen && thread.isLead && (
          <button
            type="button"
            className="pchip"
            onClick={() => {
              onOpenPanelTab?.("subs");
              onToggleContextRail();
            }}
          >
            Subthreads <span className="n">{activeChildren.length}</span>
          </button>
        )}
        {thread && !contextRailOpen && !thread.isLead && panelHasChanges && (
          <button
            type="button"
            className="pchip"
            onClick={() => {
              onOpenPanelTab?.("changes");
              onToggleContextRail();
            }}
          >
            Changes
            {panelRepoCount > 0 && (
              <span className="n">
                {panelRepoCount} {panelRepoCount === 1 ? "repo" : "repos"}
              </span>
            )}
          </button>
        )}
        {thread && (
          <button
            type="button"
            className="ib"
            aria-pressed={contextRailOpen}
            aria-label="Thread context"
            title="Thread context"
            onClick={onToggleContextRail}
          >
            <CockpitIcon name="panel" size={16} />
          </button>
        )}
      </header>

      {timelineRows.length === 0 &&
      activeChildren.length === 0 &&
      !(thread?.parentThreadId && thread?.childOutcome) &&
      !sendError ? (
        <div className="empty">
          {!thread ? (
            activeProject ? (
              <div className="em">
                <CockpitIcon
                  name="threads"
                  size={24}
                  strokeWidth={1.1}
                />
                <div className="em-t">New thread in {activeProject.label}</div>
                <div>
                  {effectiveDraftEnvKind === "workspace-only" ? (
                    "Starts with business data only. Pick a repo below when you need code."
                  ) : (
                    <>
                      Ready in{" "}
                      <b>
                        {activeNamedEnvironment?.name ??
                          effectivePrimaryRepo?.repository.name ??
                          folderName ??
                          "selected environment"}
                      </b>
                      . Send when you’re ready, with no extra setup step.
                    </>
                  )}
                </div>
              </div>
            ) : (
              <div className="em">
                <CockpitIcon
                  name="threads"
                  size={24}
                  strokeWidth={1.1}
                />
                <div className="em-t">New thread in {workspaceName}</div>
                <div>
                  Starts with Business data only — switch environments below
                  anytime.
                </div>
                <div className="em-c">
                  {rememberedLastUsed && (
                    <button
                      type="button"
                      className={`meta-env-btn lg ${rememberedLastUsed.isSelected ? "sel" : ""}`}
                      aria-pressed={rememberedLastUsed.isSelected}
                      onClick={rememberedLastUsed.apply}
                    >
                      <CockpitIcon
                        name={rememberedLastUsed.kind === "git" ? "branch" : "folder"}
                        size={12}
                      />
                      <span>{rememberedLastUsed.label}</span>
                      <span className="x">last used</span>
                    </button>
                  )}
                  <button
                    type="button"
                    className="meta-env-btn lg"
                    onClick={() => setPopMenu("env")}
                  >
                    Choose environment…
                  </button>
                </div>
                {effectiveDraftEnvKind !== "workspace-only" && (
                  <div className="em-n">
                    You confirm local access once when you send. Full access is
                    never remembered.
                  </div>
                )}
              </div>
            )
          ) : (
            <div>
              <CockpitIcon
                name={providerIconName(activeProvider.id)}
                size={22}
                strokeWidth={1.1}
              />
              <b>What should we work on?</b>
              Anything you ask here stays in {workspaceName}.
            </div>
          )}
        </div>
      ) : (
        <div className="chat" ref={chatRef} onScroll={handleChatScroll}>
          {hasMoreMessages && onLoadOlderMessages && (
            <div className="load-more-row">
              <button
                type="button"
                className="btn small"
                disabled={loadingOlderMessages}
                onClick={() => void onLoadOlderMessages()}
              >
                {loadingOlderMessages
                  ? "Loading earlier messages..."
                  : "Load earlier messages"}
              </button>
            </div>
          )}

          {timelineRows.map((row) => {
            switch (row.kind) {
              case "origin":
                return (
                  <div key={row.id} className="origin">
                    <span>
                      {row.originKind === "agent_run"
                        ? `Started by agent run${row.originRef ? ` · ${row.originRef}` : ""}`
                        : `Started by automation · ${row.originRef ?? "Scheduled run"}`}
                    </span>
                    {onViewAutomations && (
                      <button
                        type="button"
                        className="ref"
                        onClick={onViewAutomations}
                      >
                        View in Automations
                      </button>
                    )}
                  </div>
                );

              case "unread_divider":
                return (
                  <div
                    key={row.id}
                    className="unread-divider"
                    role="separator"
                    aria-label="New messages"
                  >
                    <span>New messages</span>
                  </div>
                );

              case "user_message": {
                if (row.optimistic) {
                  const opt = row.optimistic;
                  return (
                    <div
                      key={row.id}
                      className={`u optimistic ${opt.status}`}
                    >
                      {opt.attachments.length > 0 && (
                        <div className="att">
                          {opt.attachments.map((a) => {
                            const sz = formatByteSize(a.byteLen);
                            return (
                              <span key={a.id} className="att-chip">
                                <CockpitIcon name="clip" size={12} />
                                <span>{a.name}</span>
                                {sz && <span className="att-sz">{sz}</span>}
                              </span>
                            );
                          })}
                        </div>
                      )}
                      <div className="bub">{opt.text}</div>
                      <div
                        className="opt-status"
                        role={opt.status === "unconfirmed" ? "alert" : "status"}
                      >
                        {opt.status === "unconfirmed" ? (
                          <span className="actions-inline">
                            <span>
                              {opt.errorMessage ??
                                "Could not confirm delivery — check thread before retrying"}
                            </span>
                            {onRetryOptimisticSend && (
                              <button
                                type="button"
                                className="btn small"
                                disabled={isRevoked || isTurnBusy}
                                onClick={() =>
                                  void onRetryOptimisticSend(
                                    opt.clientRequestId,
                                  ).catch(() => {})
                                }
                              >
                                Retry
                              </button>
                            )}
                            {onDismissOptimisticSend && (
                              <button
                                type="button"
                                className="btn small"
                                disabled={isRevoked}
                                onClick={() =>
                                  onDismissOptimisticSend(opt.clientRequestId)
                                }
                              >
                                Dismiss
                              </button>
                            )}
                          </span>
                        ) : (
                          "Sending..."
                        )}
                      </div>
                    </div>
                  );
                }
                const msg = row.message;
                if (!msg) return null;
                return (
                  <div key={row.id} className="u">
                    {msg.attachments.length > 0 && (
                      <div className="att">
                        {msg.attachments.map((a) => {
                          const sz = formatByteSize(a.byteLen);
                          return (
                            <span key={a.id} className="att-chip">
                              <CockpitIcon name="clip" size={12} />
                              <span>{a.name}</span>
                              {sz && <span className="att-sz">{sz}</span>}
                            </span>
                          );
                        })}
                      </div>
                    )}
                    <div className="bub">{msg.content.text ?? ""}</div>
                  </div>
                );
              }

              case "tool_steps":
                return <ToolStepsRow key={row.id} calls={row.calls} />;

              case "assistant_turn": {
                const msg = row.message;
                const matchingDelta = row.streamingDelta ?? null;
                const mergedReasoning = msg
                  ? matchingDelta
                    ? `${msg.content.reasoning ?? ""}${matchingDelta.reasoningText}`
                    : (msg.content.reasoning ?? "")
                  : (matchingDelta?.reasoningText ?? "");
                const mergedText = msg
                  ? matchingDelta
                    ? `${msg.content.text ?? msg.content.preview ?? ""}${matchingDelta.answerText}`
                    : (msg.content.text ?? msg.content.preview ?? "")
                  : (matchingDelta?.answerText ?? "");
                return (
                  <div key={row.id} className="a">
                    {mergedReasoning && (
                      <details
                        className="reasoning-block"
                        open={Boolean(matchingDelta?.reasoningText)}
                      >
                        <summary>
                          {matchingDelta?.reasoningText ? "Thinking" : "Reasoning"}
                        </summary>
                        <div className="reasoning-body">
                          <SafeMarkdown
                            text={mergedReasoning}
                            onOpenExternalUrl={onOpenExternalUrl}
                          />
                        </div>
                      </details>
                    )}
                    {msg?.content.toolCalls &&
                      msg.content.toolCalls.length > 0 && (
                        <ToolStepsRow calls={msg.content.toolCalls} />
                      )}
                    {mergedText ||
                    msg?.content["coordinatorBrief"] ||
                    msg?.content["suggestedSubthreads"] ? (
                      thread?.isLead && !thread?.parentThreadId ? (
                        parseAssistantCoordinatorSegments(
                          mergedText,
                          msg?.content ?? null,
                        ).map((seg, segIdx) => {
                          if (seg.kind === "brief") {
                            return (
                              <CoordinatorBriefCard
                                key={`${row.id}-brief-${segIdx}`}
                                brief={seg.brief}
                                workspaceRepositories={activeWorkspaceRepos}
                              />
                            );
                          }
                          if (seg.kind === "suggestions" && thread) {
                            return (
                              <SuggestedSubthreadsCard
                                key={`${row.id}-sug-${segIdx}`}
                                cardKey={`${row.id}-${segIdx}`}
                                parentThread={thread}
                                suggestions={seg.suggestions}
                                workspaceRepositories={activeWorkspaceRepos}
                                workspaceEnvironments={effectiveEnvironments}
                                childThreads={activeChildren}
                                defaultProviderId={activeProvider.id}
                                disabled={isRevoked}
                                {...(onSpawnChildBatch
                                  ? { onSpawnChildBatch }
                                  : {})}
                                {...(onOpenChildPeek
                                  ? { onOpenChildPeek }
                                  : {})}
                              />
                            );
                          }
                          return (
                            <SafeMarkdown
                              key={`${row.id}-md-${segIdx}`}
                              text={seg.kind === "markdown" ? seg.text : ""}
                              onOpenExternalUrl={onOpenExternalUrl}
                            />
                          );
                        })
                      ) : (
                        <SafeMarkdown
                          text={mergedText}
                          onOpenExternalUrl={onOpenExternalUrl}
                        />
                      )
                    ) : (matchingDelta || !msg) && row.isRunning ? (
                      <div className="stream">
                        <span className="spin" aria-hidden="true" />
                        Starting / Working in {workspaceName}...
                      </div>
                    ) : null}
                    {msg &&
                      (msg.content.truncated ||
                        msg.content.reasoningTruncated) && (
                        <div
                          className="muted"
                          style={{
                            marginTop: 6,
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            flexWrap: "wrap",
                          }}
                        >
                          <span>
                            Output truncated (
                            {msg.content.byteLen ??
                              msg.content.reasoningByteLen ??
                              0}{" "}
                            bytes stored on disk)
                          </span>
                          {onLoadFullMessage && (
                            <button
                              type="button"
                              className="btn small"
                              disabled={loadingBlobId === msg.id}
                              onClick={() => {
                                setLoadingBlobId(msg.id);
                                void onLoadFullMessage(msg.id).finally(() => {
                                  setLoadingBlobId((cur) =>
                                    cur === msg.id ? null : cur,
                                  );
                                });
                              }}
                            >
                              {loadingBlobId === msg.id
                                ? "Loading..."
                                : "Load full message"}
                            </button>
                          )}
                        </div>
                      )}
                  </div>
                );
              }

              case "streaming_placeholder":
                return (
                  <div key={row.id} className="stream">
                    <span className="spin" aria-hidden="true" />
                    Starting / Working in {workspaceName}...
                  </div>
                );

              case "interaction": {
                const ix = row.interaction;
                const opState = operationsByKey[`interaction:${ix.id}`];
                return (
                  <InteractionCard
                    key={row.id}
                    interaction={ix}
                    disabled={isRevoked}
                    {...(opState ? { opState } : {})}
                    onResolve={onResolveInteraction}
                  />
                );
              }

              case "recovery": {
                if (row.recoveryKind === "unknown_outcome") {
                  const uncertainExecutions = row.uncertainExecutions ?? [];
                  const recList = row.records ?? [];
                  return (
                    <div key={row.id} className="card recovery-card" role="alert">
                      <div className="lab">
                        <span>Crash recovery · uncertain outcome</span>
                      </div>
                      <div className="ct">
                        An external action may have completed before interruption
                      </div>
                      <p className="muted" style={{ marginBottom: 8 }}>
                        OwnEverything never automatically repeats unverified
                        mutations. Inspect the affected workspace records before
                        taking any action.
                      </p>
                      {uncertainExecutions.length > 0 && (
                        <dl className="kv">
                          {uncertainExecutions.map((te) => (
                            <div key={te.id} style={{ display: "contents" }}>
                              <dt className="mono">{te.canonicalAction}</dt>
                              <dd className="mono">
                                {te.viaTool} · retryKey {te.retryKey}
                                {te.errorMessage ? ` · ${te.errorMessage}` : ""}
                              </dd>
                            </div>
                          ))}
                        </dl>
                      )}
                      {recList.length > 0 && (
                        <div className="acts" style={{ marginTop: 10 }}>
                          {recList.map((rec) => (
                            <button
                              key={`unknown-${rec.workspaceId}:${rec.module}:${rec.entity}:${rec.recordId}`}
                              type="button"
                              className="btn small"
                              onClick={() => onOpenRecord(rec)}
                            >
                              Inspect {rec.entity}: {rec.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                }

                if (row.recoveryKind === "failed") {
                  const failed = row.failedTurn;
                  if (!failed) return null;
                  const canOfferAcceptEdits = Boolean(
                    thread &&
                      effectiveEnvKind !== "workspace-only" &&
                      effectiveApprovalMode === "standard" &&
                      supportedApprovalModes.includes("accept-edits") &&
                      /folder-read|write|read-only|permission|POLICY_DENIED/i.test(
                        `${failed.errorCode ?? ""} ${failed.errorMessage ?? ""}`,
                      ),
                  );
                  return (
                    <div key={row.id} className="card recovery-card" role="alert">
                      <div className="lab">
                        <span>
                          Turn failed
                          {failed.errorCode ? ` (${failed.errorCode})` : ""}
                        </span>
                      </div>
                      <div className="ct">
                        {failed.errorMessage ??
                          "The turn failed before completing."}
                      </div>
                      {canOfferAcceptEdits && (
                        <div className="acts" style={{ marginTop: 10 }}>
                          <button
                            type="button"
                            className="btn p"
                            disabled={isRevoked}
                            onClick={() => void handleSwitchToAcceptEdits()}
                          >
                            Switch to Accept edits
                          </button>
                        </div>
                      )}
                    </div>
                  );
                }

                if (row.recoveryKind === "rate_limit") {
                  const rl = row.rateLimitState;
                  if (!rl) return null;
                  if (row.isRateLimitWarning) {
                    return (
                      <div
                        key={row.id}
                        className="card ratelimit-warning-card"
                        role="status"
                      >
                        <div className="lab">
                          <span>
                            Approaching usage limit
                            {rl.limitLabel ? ` · ${rl.limitLabel}` : ""}
                          </span>
                        </div>
                        <div className="ct">{rl.errorMessage}</div>
                        <div className="muted">
                          {typeof rl.utilization === "number"
                            ? `${Math.round(rl.utilization * 100)}% used`
                            : null}
                          {typeof rl.utilization === "number" &&
                          formattedResetTime
                            ? " · "
                            : null}
                          {formattedResetTime
                            ? `Resets at ${formattedResetTime}`
                            : null}
                        </div>
                      </div>
                    );
                  }
                  return (
                    <div
                      key={row.id}
                      className="card ratelimit-card"
                      role="alert"
                    >
                      <div className="lab">
                        <span>Provider rate limit ({rl.errorCode})</span>
                      </div>
                      <div className="ct">{rl.errorMessage}</div>
                      {formattedResetTime && (
                        <div className="muted">
                          Resets at <strong>{formattedResetTime}</strong>
                        </div>
                      )}
                      {alternateHealthyProvider && (
                        <div className="acts" style={{ marginTop: 10 }}>
                          <button
                            type="button"
                            className="btn p"
                            onClick={() =>
                              updateComposerSelection({
                                providerId: alternateHealthyProvider.id,
                                model: null,
                                effort: null,
                              })
                            }
                          >
                            Switch provider ({alternateHealthyProvider.displayName})
                          </button>
                        </div>
                      )}
                    </div>
                  );
                }

                if (row.recoveryKind === "principal_mismatch") {
                  return (
                    <div key={row.id} className="card recovery-card" role="alert">
                      <div className="lab">
                        <span>Principal mismatch (PRINCIPAL_MISMATCH)</span>
                      </div>
                      <div className="ct">
                        This thread is bound to a different workspace credential
                      </div>
                      <p className="muted" style={{ marginBottom: 0 }}>
                        {row.principalMismatchError}
                      </p>
                    </div>
                  );
                }
                return null;
              }

              case "record_chips":
                return (
                  <div key={row.id} className="meta-refs">
                    {row.records.map((rec) => (
                      <button
                        key={`${rec.workspaceId}:${rec.module}:${rec.entity}:${rec.recordId}`}
                        type="button"
                        className="ref chip"
                        title={`${rec.entity} · ${rec.label}`}
                        onClick={() => onOpenRecord(rec)}
                      >
                        <span className="ref-entity">{rec.entity}</span>
                        <span>{rec.label}</span>
                      </button>
                    ))}
                  </div>
                );
            }
          })}

          {thread?.parentThreadId && thread.childOutcome && (
            <ChildOutcomeCard
              thread={thread}
              busy={
                operationsByKey[`thread:setResolution:${thread.id}`]?.busy ??
                false
              }
              error={
                operationsByKey[`thread:setResolution:${thread.id}`]?.error ??
                null
              }
              {...(onSetThreadResolution ? { onSetThreadResolution } : {})}
            />
          )}

          {thread &&
            (() => {
              const startedSuggestionIds = new Set<string>();
              if (thread.isLead && !thread.parentThreadId) {
                for (const m of messages) {
                  if (m.role !== "assistant") continue;
                  const txt = m.content.text ?? m.content.preview ?? "";
                  const segs = parseAssistantCoordinatorSegments(
                    txt,
                    m.content,
                  );
                  for (const seg of segs) {
                    if (seg.kind !== "suggestions") continue;
                    const resolvedHits = resolveStartedChildrenForSuggestions({
                      suggestions: seg.suggestions,
                      workspaceRepositories: activeWorkspaceRepos,
                      childThreads: activeChildren,
                    });
                    for (const hit of resolvedHits) {
                      if (hit) startedSuggestionIds.add(hit.id);
                    }
                  }
                }
              }
              const rollupChildren = activeChildren.filter(
                (c) => !startedSuggestionIds.has(c.id),
              );
              if (rollupChildren.length === 0) return null;
              return (
                <div className="child-rollups" aria-label="Subthread updates">
                  {rollupChildren.map((child) => {
                const hasOutcome =
                  Boolean(child.childOutcome) ||
                  child.resolutionState === "resolved" ||
                  child.resolutionState === "reopened";
                const childRepo = resolvePrimaryRepositoryForThread(
                  child,
                  activeWorkspaceRepos,
                );
                const isWt = child.environmentKind === "git-worktree";
                if (hasOutcome) {
                  return (
                    <button
                      key={`roll-${child.id}`}
                      type="button"
                      className="done"
                      onClick={() =>
                        onOpenChildPeek
                          ? onOpenChildPeek(child.id)
                          : onSelectThread?.(child.id)
                      }
                    >
                      {child.resolutionState === "reopened" ? (
                        <span className="ind w" aria-hidden="true" />
                      ) : (
                        <CockpitIcon
                          name="check"
                          size={14}
                          strokeWidth={1.6}
                        />
                      )}
                      <span>
                        ↳ <b>{child.title}</b>{" "}
                        {child.childOutcome?.summary
                          ? child.childOutcome.summary
                          : child.resolutionState === "resolved"
                            ? "resolved."
                            : "reopened."}
                      </span>
                      <ResolutionBadge
                        resolutionState={child.resolutionState ?? "open"}
                      />
                    </button>
                  );
                }
                return (
                  <button
                    key={`subref-${child.id}`}
                    type="button"
                    className="subref"
                    title="Open in panel"
                    onClick={() =>
                      onOpenChildPeek
                        ? onOpenChildPeek(child.id)
                        : onSelectThread?.(child.id)
                    }
                  >
                    <span className="elb" aria-hidden="true" />
                    <span className="st">
                      {child.status === "running" ? (
                        <span className="spin" aria-label="Running" />
                      ) : child.status === "waiting_interaction" ||
                        child.pendingInteractionCount > 0 ? (
                        <span className="ind w" aria-label="Needs you" />
                      ) : (
                        <span className="ind o" aria-label="Open" />
                      )}
                    </span>
                    <span className="tt">{child.title}</span>
                    {childRepo && (
                      <span className="rtag">
                        {isWt && (
                          <CockpitIcon
                            name="branch"
                            size={9}
                            strokeWidth={1.5}
                          />
                        )}
                        {childRepo.repository.shortTag}
                      </span>
                    )}
                  </button>
                );
              })}
                </div>
              );
            })()}
        </div>
      )}

      <div className="comp" ref={compRef}>
        {savedOfferState ? (
          <div className="env-offer saved" role="status">
            <CockpitIcon name="check" size={13} />
            <span className="tx">
              Saved. New <b>{savedOfferState.projectLabel}</b> threads start in{" "}
              <b>{savedOfferState.envName}</b>.
            </span>
            <button
              type="button"
              className="lnk"
              onClick={() => void handleUndoProjectDefault()}
            >
              Undo
            </button>
          </div>
        ) : (
          activeProject &&
          offerEnv &&
          offerEnv.id !== currentProjectDefault?.environmentId &&
          !isProjectOfferDismissed && (
            <div className="env-offer" role="status">
              <span className="ic">
                <SparkIcon size={13} />
              </span>
              <span className="tx">
                {priorDefaultEnv ? (
                  <>
                    Use <b>{offerEnv.name}</b> instead of {priorDefaultEnv.name}{" "}
                    for <b>{activeProject.label}</b>?
                  </>
                ) : (
                  <>
                    Always use <b>{offerEnv.name}</b> for{" "}
                    <b>{activeProject.label}</b>?
                  </>
                )}
              </span>
              <button
                type="button"
                className="btn small"
                onClick={() => void handleRememberProjectDefault()}
              >
                {priorDefaultEnv ? "Update" : "Remember"}
              </button>
              <button
                type="button"
                className="x"
                aria-label="Dismiss"
                onClick={handleDismissProjectOffer}
              >
                <CloseIcon size={12} />
              </button>
            </div>
          )
        )}
        {activeQueued.length > 0 && (
          <div className="queue-pills" aria-label="Queued follow-ups">
            {activeQueued.map((item, idx) => {
              const isEnvMismatch = Boolean(
                (thread &&
                  item.originatingEnvironmentRevisionId !== undefined &&
                  thread.activeEnvironmentRevisionId !== undefined &&
                  (item.originatingEnvironmentRevisionId ?? null) !==
                    (thread.activeEnvironmentRevisionId ?? null)) ||
                  (idx === 0 && sendErrorCode === "ENVIRONMENT_CHANGED"),
              );
              return (
              <div key={item.id} className="qpill">
                {editingQueueId === item.id ? (
                  <form
                    className="qpill-edit"
                    onSubmit={(e) => {
                      e.preventDefault();
                      const nextText = editingQueueText.trim();
                      if (!nextText) return;
                      void onEditQueuedInput(item.id, nextText).then(() =>
                        setEditingQueueId(null),
                      );
                    }}
                  >
                    <input
                      type="text"
                      value={editingQueueText}
                      onChange={(e) => setEditingQueueText(e.target.value)}
                      autoFocus
                    />
                    <button type="submit" className="btn p">
                      Save
                    </button>
                    <button
                      type="button"
                      className="btn"
                      onClick={() => setEditingQueueId(null)}
                    >
                      Cancel
                    </button>
                  </form>
                ) : (
                  <>
                    <span className="qpill-tag">
                      {isEnvMismatch ? "Env changed" : "Queued"}
                    </span>
                    <span className="qpill-text">{item.text}</span>
                    {isEnvMismatch && onRetargetQueuedInput && (
                      <button
                        type="button"
                        className="qpill-act"
                        disabled={isRevoked}
                        onClick={() => void onRetargetQueuedInput(item.id)}
                      >
                        Retarget to current environment
                      </button>
                    )}
                    <button
                      type="button"
                      className="qpill-act"
                      title="Edit follow-up"
                      disabled={isRevoked}
                      onClick={() => {
                        setEditingQueueId(item.id);
                        setEditingQueueText(item.text);
                      }}
                    >
                      Edit
                    </button>
                    {idx > 0 && (
                      <button
                        type="button"
                        className="qpill-act"
                        title="Move up"
                        disabled={isRevoked}
                        onClick={() => {
                          const ids = activeQueued.map((q) => q.id);
                          const copy = ids.slice();
                          const prevItem = copy[idx - 1];
                          const currItem = copy[idx];
                          if (prevItem !== undefined && currItem !== undefined) {
                            copy[idx - 1] = currItem;
                            copy[idx] = prevItem;
                            void onReorderQueuedInput(copy);
                          }
                        }}
                      >
                        ↑
                      </button>
                    )}
                    {idx < activeQueued.length - 1 && (
                      <button
                        type="button"
                        className="qpill-act"
                        title="Move down"
                        disabled={isRevoked}
                        onClick={() => {
                          const ids = activeQueued.map((q) => q.id);
                          const copy = ids.slice();
                          const nextItem = copy[idx + 1];
                          const currItem = copy[idx];
                          if (nextItem !== undefined && currItem !== undefined) {
                            copy[idx + 1] = currItem;
                            copy[idx] = nextItem;
                            void onReorderQueuedInput(copy);
                          }
                        }}
                      >
                        ↓
                      </button>
                    )}
                    <button
                      type="button"
                      className="qpill-act"
                      title={isEnvMismatch ? "Cancel" : "Cancel queued follow-up"}
                      aria-label="Cancel queued follow-up"
                      disabled={isRevoked}
                      onClick={() => void onCancelQueuedInput(item.id)}
                    >
                      {isEnvMismatch ? "Cancel" : "×"}
                    </button>
                  </>
                )}
              </div>
              );
            })}
          </div>
        )}

        {(sendError || attachError || permError) && (
          <div
            className="muted"
            style={{
              color: "var(--danger)",
              marginBottom: 6,
              display: "flex",
              alignItems: "center",
              gap: 8,
              flexWrap: "wrap",
            }}
            role="alert"
          >
            <span>{attachError ?? permError ?? sendError}</span>
            {thread &&
              !attachError &&
              sendErrorCode === "ENVIRONMENT_CHANGED" &&
              activeQueued[0] && (
                <>
                  {onRetargetQueuedInput && (
                    <button
                      type="button"
                      className="btn small p"
                      disabled={isRevoked}
                      onClick={() =>
                        void onRetargetQueuedInput(activeQueued[0]!.id)
                      }
                    >
                      Retarget to current environment
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn small"
                    disabled={isRevoked}
                    onClick={() =>
                      void onCancelQueuedInput(activeQueued[0]!.id)
                    }
                  >
                    Cancel
                  </button>
                </>
              )}
            {!attachError &&
              (sendErrorCode === "MULTI_ROOT_REQUIRES_WORKTREE" ||
                (sendError &&
                  /MULTI_ROOT_REQUIRES_WORKTREE/i.test(sendError))) && (
                <button
                  type="button"
                  className="btn small p"
                  disabled={isRevoked}
                  onClick={() => {
                    if (!thread) {
                      const nextSel = effectiveDraftSelection
                        ? { ...effectiveDraftSelection, worktree: true }
                        : null;
                      onUpdateDraftComposer?.({
                        environmentKind: "git-worktree",
                        useWorktree: true,
                        ...(nextSel ? { environmentSelection: nextSel } : {}),
                      });
                    } else {
                      openEnvironmentModal({
                        forceAttach: true,
                        useWorktree: true,
                      });
                    }
                  }}
                >
                  Switch to isolated worktrees
                </button>
              )}
            {thread &&
              !attachError &&
              sendError &&
              !isRunning &&
              thread.status !== "waiting_interaction" &&
              effectiveEnvKind !== "workspace-only" &&
              effectiveApprovalMode === "standard" &&
              supportedApprovalModes.includes("accept-edits") &&
              /folder-read|write|read-only|POLICY_DENIED/i.test(sendError) && (
                <button
                  type="button"
                  className="btn small"
                  disabled={isRevoked}
                  onClick={() => void handleSwitchToAcceptEdits()}
                >
                  Switch to Accept edits
                </button>
              )}
          </div>
        )}

        <input
          ref={fileInputRef}
          type="file"
          multiple
          accept="image/png,image/jpeg,image/webp,image/gif,application/pdf,text/plain,text/markdown,text/csv,application/json,.md,.csv,.json,.txt,.pdf,.png,.jpg,.jpeg,.webp,.gif"
          style={{ display: "none" }}
          onChange={(e) => {
            if (e.target.files) {
              void handleFilesSelected(e.target.files);
            }
            e.target.value = "";
          }}
        />

        <div
          className={`cbox ${dragActive ? "drag" : ""}`}
          onDragOver={(e) => {
            if (isRevoked) return;
            e.preventDefault();
            setDragActive(true);
          }}
          onDragLeave={(e) => {
            if (e.currentTarget === e.target) {
              setDragActive(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            setDragActive(false);
            if (!isRevoked && e.dataTransfer?.files?.length) {
              void handleFilesSelected(e.dataTransfer.files);
            }
          }}
        >
          {activeStagedAttachments.length > 0 && (
            <div className="staged-atts" aria-label="Staged attachments">
              {activeStagedAttachments.map((att) => {
                const sz = formatByteSize(att.byteLen);
                return (
                  <span key={att.id} className="staged-chip">
                    <CockpitIcon name="clip" size={12} />
                    <span className="staged-name" title={att.name}>
                      {att.name}
                    </span>
                    {sz && <span className="att-sz">{sz}</span>}
                    <button
                      type="button"
                      className="staged-rm"
                      aria-label={`Remove ${att.name}`}
                      disabled={isRevoked}
                      onClick={() => void onRemoveStagedAttachment(att.id)}
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
          )}

          <textarea
            ref={composerTextareaRef}
            placeholder={
              isRevoked
                ? "Workspace credential changed — messaging disabled"
                : activeStagedAttachments.length > 0
                  ? `Add a message about ${activeStagedAttachments.length === 1 ? "this attachment" : "these attachments"}...`
                  : isRunning
                    ? `Queue a follow-up in ${workspaceName}...`
                    : `Ask anything about ${workspaceName}`
            }
            aria-label="Message"
            disabled={isRevoked}
            value={composerValue}
            onChange={(e) => {
              const next = e.target.value;
              setComposerValue(next);
              if (thread) {
                onDraftChange(next);
              } else {
                onUpdateDraftComposer?.({ text: next });
              }
            }}
            onPaste={(e) => {
              if (isRevoked) return;
              const files = e.clipboardData?.files;
              if (files && files.length > 0) {
                const plain = e.clipboardData?.getData("text/plain") ?? "";
                if (!plain) {
                  e.preventDefault();
                }
                void handleFilesSelected(files);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                if (!isTurnBusy && !isRevoked) {
                  void handleSubmit();
                }
              }
            }}
          />

          <div className="crow">
            <button
              type="button"
              className="ib"
              aria-label="Attach folder or option"
              title="Attach file, start subthread, or change environment"
              aria-expanded={popMenu === "attach"}
              disabled={isRevoked}
              onClick={() =>
                setPopMenu((prev) => (prev === "attach" ? null : "attach"))
              }
            >
              <CockpitIcon name="plus" size={16} />
            </button>

            <ModelPicker
              open={popMenu === "model"}
              onOpenChange={(nextOpen) =>
                setPopMenu(nextOpen ? "model" : null)
              }
              disabled={isRevoked}
              providers={providers}
              activeProvider={activeProvider}
              providerHealthById={providerHealthById}
              providerCatalogs={providerCatalogs}
              {...(onPreviewProvider ? { onPreviewProvider } : {})}
              effectiveProfile={effectiveProfile}
              selectedModel={effectiveSelectedModel}
              selectedEffort={effectiveSelectedEffort}
              onSelect={updateComposerSelection}
              {...(onOpenSettings ? { onOpenSettings } : {})}
            />

            {showPermissionPill && (
              <button
                type="button"
                className="mp perm-pill"
                aria-haspopup="menu"
                aria-expanded={popMenu === "permission"}
                aria-label="Permission mode"
                title={
                  isRunning || thread?.status === "waiting_interaction"
                    ? "Finish or pause the active turn before changing permission mode"
                    : `Local approval mode: ${formatApprovalModeLabel(effectiveApprovalMode)}`
                }
                disabled={
                  isRevoked ||
                  isRunning ||
                  thread?.status === "waiting_interaction"
                }
                onClick={() =>
                  setPopMenu((prev) =>
                    prev === "permission" ? null : "permission",
                  )
                }
              >
                <span>{formatApprovalModeCompact(effectiveApprovalMode)}</span>
                <CockpitIcon name="chev" size={12} />
              </button>
            )}

            <span className="sp" />

            {isRunning && !composerValue.trim() ? (
              <button
                type="button"
                className="send"
                aria-label="Stop"
                title="Stop current turn"
                disabled={isRevoked}
                onClick={() => void onInterruptTurn()}
              >
                <CockpitIcon name="stop" size={14} />
              </button>
            ) : (
              <div
                style={{
                  display: "inline-flex",
                  gap: 6,
                  alignItems: "center",
                }}
              >
                {isRunning && (
                  <button
                    type="button"
                    className="ib"
                    aria-label="Stop"
                    title="Stop current turn"
                    disabled={isRevoked}
                    onClick={() => void onInterruptTurn()}
                  >
                    <CockpitIcon name="stop" size={14} />
                  </button>
                )}
                <button
                  type="button"
                  className="send"
                  aria-label={isRunning ? "Queue follow-up" : "Send"}
                  title={isRunning ? "Queue follow-up" : "Send"}
                  disabled={isRevoked || isTurnBusy || !composerValue.trim()}
                  onClick={() => void handleSubmit()}
                >
                  <CockpitIcon name="up" size={15} strokeWidth={1.6} />
                </button>
              </div>
            )}
          </div>

          {popMenu === "permission" && showPermissionPill && (
            <div
              className="pop permission"
              role="menu"
              aria-label="Permission mode"
            >
              {(
                [
                  {
                    id: "standard",
                    label: "Standard",
                    desc:
                      effectiveEnvKind === "git-worktree"
                        ? "Reads allowed; asks before edits and commands in worktree"
                        : "Read-only in attached folder; asks before switching to edits",
                  },
                  {
                    id: "accept-edits",
                    label: "Accept edits",
                    desc: "Auto-accepts file edits inside attached folder/worktree (never .git)",
                  },
                  {
                    id: "full-access",
                    label: "Full access",
                    desc: "Auto-accepts edits & local commands; workspace external actions still require approval",
                  },
                ] as const
              )
                .filter((opt) => supportedApprovalModes.includes(opt.id))
                .map((opt) => {
                  const exceedsCeiling =
                    LOCAL_APPROVAL_MODE_RANK[opt.id] >
                    LOCAL_APPROVAL_MODE_RANK[effectiveMaxApprovalMode];
                  const disabledOpt =
                    (effectiveIsZeroPrimary && opt.id !== "standard") ||
                    exceedsCeiling;
                  return (
                  <button
                    key={opt.id}
                    type="button"
                    className="pi perm-item"
                    role="menuitemradio"
                    aria-checked={effectiveApprovalMode === opt.id}
                    disabled={disabledOpt}
                    onClick={() => {
                      setPopMenu(null);
                      void applyLocalApprovalModeSelection(opt.id);
                    }}
                  >
                    <div className="perm-copy">
                      <span className="nm">{opt.label}</span>
                      <span className="sub">
                        {exceedsCeiling
                          ? `Capped by ${activeNamedEnvironment?.name ?? "environment"}`
                          : opt.desc}
                      </span>
                    </div>
                    {effectiveApprovalMode === opt.id && (
                      <span className="ck">
                        <CockpitIcon name="check" size={13} />
                      </span>
                    )}
                  </button>
                  );
                })}
            </div>
          )}

          {popMenu === "attach" && (
            <div
              className="pop attach"
              role="menu"
              aria-label="Thread options"
            >
              <button
                type="button"
                className="pi"
                role="menuitem"
                disabled={attachmentSaveBusy}
                onClick={() => {
                  setPopMenu(null);
                  fileInputRef.current?.click();
                }}
              >
                <span style={{ color: "var(--muted)" }}>
                  <CockpitIcon name="clip" size={14} />
                </span>
                <span className="nm">Attach file...</span>
              </button>
              {thread && !thread.parentThreadId && onOpenNewSubthread && (
                <button
                  type="button"
                  className="pi"
                  role="menuitem"
                  disabled={isRevoked}
                  onClick={() => {
                    setPopMenu(null);
                    onOpenNewSubthread();
                  }}
                >
                  <span style={{ color: "var(--muted)" }}>
                    <CockpitIcon name="subthread" size={14} />
                  </span>
                  <span className="nm">New subthread…</span>
                </button>
              )}
              <button
                type="button"
                className="pi"
                role="menuitem"
                onClick={() => {
                  setPopMenu(null);
                  openEnvironmentModal();
                }}
              >
                <span style={{ color: "var(--muted)" }}>
                  <CockpitIcon name="folder" size={14} />
                </span>
                <span className="nm">
                  {thread
                    ? "Change thread environment…"
                    : "Choose environment & folder…"}
                </span>
              </button>
              <button
                type="button"
                className="pi"
                role="menuitem"
                onClick={() => {
                  setPopMenu(null);
                  void onAddGrantedFolder().then((picked) => {
                    if (picked) {
                      if (!thread && onUpdateDraftComposer) {
                        const compatibleProvider =
                          resolveProviderForProfile("folder-read");
                        const providerChanged =
                          compatibleProvider !== activeProvider.id;
                        onUpdateDraftComposer({
                          environmentKind: "granted-folder",
                          folderPath: picked,
                          useWorktree: false,
                          localApprovalMode: "standard",
                          fromProjectDefault: false,
                          ...(providerChanged
                            ? { providerId: compatibleProvider, model: null, effort: null }
                            : {}),
                        });
                        clearDraftEscalationConfirmed();
                        if (providerChanged) {
                          setSelectedProviderId(compatibleProvider);
                          setSelectedModel(null);
                          setSelectedEffort(null);
                        }
                        setDraftFullAccessConfirmed(false);
                        void onUpdateRememberedDefaults?.({
                          environmentKind: "granted-folder",
                          folderPath: picked,
                          preferWorktree: false,
                          localApprovalMode: "standard",
                          autoAcceptEditsOptIn: false,
                          ...(providerChanged
                            ? { providerId: compatibleProvider, model: null, effort: null }
                            : {}),
                        });
                      } else {
                        openEnvironmentModal({
                          forceAttach: true,
                          folder: picked,
                        });
                      }
                    }
                  });
                }}
              >
                <span style={{ color: "var(--muted)" }}>
                  <CockpitIcon name="plus" size={14} />
                </span>
                <span className="nm">Grant folder…</span>
              </button>
              <div className="pdiv" />
              {grantedFolders.length === 0 ? (
                <div
                  className="pi"
                  style={{ color: "var(--faint)", cursor: "default" }}
                >
                  <span className="nm">No granted folders yet</span>
                </div>
              ) : (
                grantedFolders.map((folder) => {
                  const shortName =
                    folder.split("/").filter(Boolean).pop() ?? folder;
                  return (
                    <div key={folder}>
                      <button
                        type="button"
                        className="pi"
                        role="menuitem"
                        onClick={() => {
                          setPopMenu(null);
                          if (!thread && onUpdateDraftComposer) {
                            const compatibleProvider =
                              resolveProviderForProfile("folder-read");
                            const providerChanged =
                              compatibleProvider !== activeProvider.id;
                            onUpdateDraftComposer({
                              environmentKind: "granted-folder",
                              folderPath: folder,
                              useWorktree: false,
                              localApprovalMode: "standard",
                              fromProjectDefault: false,
                              ...(providerChanged
                                ? {
                                    providerId: compatibleProvider,
                                    model: null,
                                    effort: null,
                                  }
                                : {}),
                            });
                            clearDraftEscalationConfirmed();
                            if (providerChanged) {
                              setSelectedProviderId(compatibleProvider);
                              setSelectedModel(null);
                              setSelectedEffort(null);
                            }
                            setDraftFullAccessConfirmed(false);
                            void onUpdateRememberedDefaults?.({
                              environmentKind: "granted-folder",
                              folderPath: folder,
                              preferWorktree: false,
                              localApprovalMode: "standard",
                              autoAcceptEditsOptIn: false,
                              ...(providerChanged
                                ? {
                                    providerId: compatibleProvider,
                                    model: null,
                                    effort: null,
                                  }
                                : {}),
                            });
                          } else {
                            openEnvironmentModal({
                              forceAttach: true,
                              folder,
                              useWorktree: false,
                            });
                          }
                        }}
                      >
                        <span style={{ color: "var(--muted)" }}>
                          <CockpitIcon name="folder" size={14} />
                        </span>
                        <span className="nm">
                          {shortName}
                        </span>
                      </button>
                      <button
                        type="button"
                        className="pi"
                        role="menuitem"
                        onClick={() => {
                          setPopMenu(null);
                          openEnvironmentModal({
                            forceAttach: true,
                            folder,
                            useWorktree: true,
                          });
                        }}
                      >
                        <span style={{ color: "var(--muted)" }}>
                          <CockpitIcon name="branch" size={14} />
                        </span>
                        <span className="nm">
                          Worktree · {shortName}…
                        </span>
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          )}
        </div>

        <div className="meta-wrap">
          <div className="meta">
            <button
              type="button"
              className="meta-trigger"
              aria-haspopup="menu"
              aria-expanded={popMenu === "env"}
              aria-label="Thread environment"
              title="Switch thread environment"
              disabled={
                isRevoked ||
                envBusy ||
                isRunning ||
                thread?.status === "waiting_interaction"
              }
              onClick={() =>
                setPopMenu((prev) => (prev === "env" ? null : "env"))
              }
            >
              <CockpitIcon
                name={
                  effectiveEnvKind === "workspace-only"
                    ? "home"
                    : effectivePrimaryRepo?.repository.kind === "git"
                      ? "branch"
                      : "folder"
                }
                size={12}
              />
              {effectiveEnvKind === "workspace-only" ? (
                <>
                  <span className="meta-env-name">{workspaceName}</span>
                  <span className="meta-env-sub">· Business data only</span>
                </>
              ) : activeNamedEnvironment?.source === "custom" ? (
                <>
                  <span className="meta-env-name">
                    {activeNamedEnvironment.name}
                  </span>
                  {effectiveReferenceRepos.length > 0 && (
                    <span className="meta-env-sub">
                      +{effectiveReferenceRepos.length} ro
                    </span>
                  )}
                </>
              ) : effectivePrimaryRepo ? (
                <>
                  <span className="meta-env-name">
                    {effectivePrimaryRepo.repository.name}
                  </span>
                  {effectiveReferenceRepos.length > 0 && (
                    <span className="meta-env-sub">
                      +{effectiveReferenceRepos.length} ro
                    </span>
                  )}
                </>
              ) : effectiveReferenceRepos.length > 0 ? (
                <>
                  <span className="meta-env-name">
                    {effectiveReferenceRepos.length === 1
                      ? effectiveReferenceRepos[0]!.repository.name
                      : `${effectiveReferenceRepos.length} repos`}
                  </span>
                  <span className="meta-env-sub">ro</span>
                </>
              ) : folderName ? (
                <>
                  <span className="meta-env-name">{folderName}</span>
                  {capabilityLabel && (
                    <span className="meta-env-sub">· {capabilityLabel}</span>
                  )}
                </>
              ) : (
                <>
                  <span className="meta-env-name">{workspaceName}</span>
                  <span className="meta-env-sub">· Business data only</span>
                </>
              )}
              <CockpitIcon name="chev" size={11} />
            </button>

            {effectiveEnvKind !== "workspace-only" &&
              effectivePrimaryRepo?.repository.kind === "git" && (
                <button
                  type="button"
                  className="meta-trigger"
                  aria-haspopup="menu"
                  aria-expanded={popMenu === "worktree"}
                  aria-label="Execution mode"
                  title="Switch between isolated Git worktree and local checkout"
                  disabled={
                    isRevoked ||
                    envBusy ||
                    isRunning ||
                    thread?.status === "waiting_interaction"
                  }
                  onClick={() =>
                    setPopMenu((prev) =>
                      prev === "worktree" ? null : "worktree",
                    )
                  }
                >
                  <CockpitIcon
                    name={
                      effectiveEnvKind === "git-worktree" ? "branch" : "folder"
                    }
                    size={12}
                  />
                  <span>
                    {effectiveEnvKind === "git-worktree"
                      ? "Worktree"
                      : "Local checkout"}
                  </span>
                  <CockpitIcon name="chev" size={11} />
                </button>
              )}

            {(branchName ||
              (effectiveEnvKind !== "workspace-only" &&
                effectivePrimaryRepo?.repository.kind === "git")) && (
              <span className="meta-br">
                <CockpitIcon name="branch" size={12} />
                <span className="mono" style={{ fontSize: "11px" }}>
                  {branchName ??
                    effectivePrimaryRepo?.activeCheckout?.currentBranch ??
                    (effectiveEnvKind === "git-worktree" ? "worktree" : "HEAD")}
                </span>
              </span>
            )}

            {isFromProjectDefault && (
              <span
                className="from-default"
                title="Pre-selected from the project default"
              >
                <CockpitIcon name="check" size={11} />
                Project default
              </span>
            )}

            {suggestedProjectEnv && (
              <button
                type="button"
                className="sugg-chip"
                title="Suggested from repos already used in this project"
                onClick={() =>
                  void applyNamedEnvironmentSelection(suggestedProjectEnv)
                }
              >
                <SparkIcon size={11} />
                <b>{suggestedProjectEnv.name}</b> · used in this project
              </button>
            )}
          </div>

          {popMenu === "env" && (
            <div
              className="pop env-picker"
              role="menu"
              aria-label="Choose environment"
            >
              <div className="pop-sec">Environment</div>
              {builtinEnvironment && (
                <button
                  type="button"
                  className="pi env-item"
                  role="menuitemradio"
                  aria-checked={effectiveEnvKind === "workspace-only"}
                  onClick={() =>
                    void applyNamedEnvironmentSelection(builtinEnvironment)
                  }
                >
                  <span style={{ color: "var(--muted)", flex: "none" }}>
                    <CockpitIcon name="home" size={13} />
                  </span>
                  <div className="env-item-copy">
                    <span className="nm">Business data only</span>
                    <span className="sub">
                      {workspaceName} data · no local files
                    </span>
                  </div>
                  {effectiveEnvKind === "workspace-only" && (
                    <span className="ck">
                      <CockpitIcon name="check" size={13} />
                    </span>
                  )}
                </button>
              )}

              {customEnvironments.length > 0 && (
                <>
                  <div className="pdiv" />
                  <div className="pop-sec">Saved environments</div>
                  {customEnvironments.map((env) => {
                    const isSelected = activeNamedEnvironment?.id === env.id;
                    return (
                      <button
                        key={env.id}
                        type="button"
                        className="pi env-item"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        onClick={() => void applyNamedEnvironmentSelection(env)}
                      >
                        <span style={{ color: "var(--muted)", flex: "none" }}>
                          <CockpitIcon
                            name={
                              env.runtimeKind === "git-worktree"
                                ? "branch"
                                : "folder"
                            }
                            size={13}
                          />
                        </span>
                        <div className="env-item-copy">
                          <span className="nm">{env.name}</span>
                          <span className="sub">
                            {formatEnvironmentSummaryBadge(env)}
                          </span>
                        </div>
                        {isSelected && (
                          <span className="ck">
                            <CockpitIcon name="check" size={13} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </>
              )}

              {repoEnvironments.length > 0 && (
                <>
                  <div className="pdiv" />
                  <div className="pop-sec">Repositories</div>
                  {repoEnvironments.map((env) => {
                    const isSelected = activeNamedEnvironment?.id === env.id;
                    const repoEntry = activeWorkspaceRepos.find(
                      (r) => r.repository.id === env.primaryRepositoryId,
                    );
                    const hasValidCheckout = Boolean(
                      repoEntry?.activeCheckout ?? repoEntry?.checkouts[0],
                    );
                    return (
                      <button
                        key={env.id}
                        type="button"
                        className="pi"
                        role="menuitemradio"
                        aria-checked={isSelected}
                        disabled={!hasValidCheckout}
                        onClick={() => void applyNamedEnvironmentSelection(env)}
                      >
                        <span style={{ color: "var(--muted)", flex: "none" }}>
                          <CockpitIcon
                            name={
                              env.runtimeKind === "git-worktree"
                                ? "branch"
                                : "folder"
                            }
                            size={13}
                          />
                        </span>
                        <span className="nm">{env.name}</span>
                        <span className="sub">
                          {hasValidCheckout
                            ? formatEnvironmentSummaryBadge(env)
                            : "no checkout"}
                        </span>
                        {isSelected && (
                          <span className="ck">
                            <CockpitIcon name="check" size={13} />
                          </span>
                        )}
                      </button>
                    );
                  })}
                </>
              )}

              <div className="pdiv" />
              {customEnvironments.length === 0 &&
              repoEnvironments.length === 0 ? (
                <button
                  type="button"
                  className="pi"
                  role="menuitem"
                  onClick={() => {
                    void handleDay1AddFolderOrRepo();
                  }}
                >
                  <span style={{ color: "var(--muted)", flex: "none" }}>
                    <CockpitIcon name="plus" size={13} />
                  </span>
                  <span className="nm">Add local folder or repo…</span>
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="pi"
                    role="menuitem"
                    onClick={() => {
                      void handleDay1AddFolderOrRepo();
                    }}
                  >
                    <span style={{ color: "var(--muted)", flex: "none" }}>
                      <CockpitIcon name="plus" size={13} />
                    </span>
                    <span className="nm">Add local folder or repo…</span>
                  </button>
                  <button
                    type="button"
                    className="pi"
                    role="menuitem"
                    onClick={() => {
                      setPopMenu(null);
                      openEnvironmentModal({ forceAttach: true });
                    }}
                  >
                    <span style={{ color: "var(--muted)", flex: "none" }}>
                      <CockpitIcon name="plus" size={13} />
                    </span>
                    <span className="nm">Customize / New environment…</span>
                  </button>
                  {onOpenReposSettings && (
                    <button
                      type="button"
                      className="pi"
                      role="menuitem"
                      onClick={() => {
                        setPopMenu(null);
                        onOpenReposSettings();
                      }}
                    >
                      <span style={{ color: "var(--muted)", flex: "none" }}>
                        <CockpitIcon name="settings" size={13} />
                      </span>
                      <span className="nm">Manage repos &amp; environments…</span>
                    </button>
                  )}
                </>
              )}
            </div>
          )}

          {popMenu === "worktree" &&
            effectivePrimaryRepo?.repository.kind === "git" && (
              <div
                className="pop worktree-picker"
                role="menu"
                aria-label="Execution mode"
              >
                <button
                  type="button"
                  className="pi env-item"
                  role="menuitemradio"
                  aria-checked={effectiveEnvKind === "git-worktree"}
                  onClick={() => {
                    const targetEnv =
                      activeNamedEnvironment ??
                      repoEnvironments.find(
                        (e) =>
                          e.primaryRepositoryId ===
                          effectivePrimaryRepo.repository.id,
                      );
                    if (targetEnv) {
                      void applyNamedEnvironmentSelection(targetEnv, {
                        useWorktree: true,
                      });
                    }
                  }}
                >
                  <div className="env-item-copy">
                    <span className="nm">Isolated Git worktree</span>
                    <span className="sub">
                      Dedicated branch; keeps your main checkout clean
                    </span>
                  </div>
                  {effectiveEnvKind === "git-worktree" && (
                    <span className="ck">
                      <CockpitIcon name="check" size={13} />
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  className="pi env-item"
                  role="menuitemradio"
                  aria-checked={effectiveEnvKind === "granted-folder"}
                  onClick={() => {
                    const targetEnv =
                      activeNamedEnvironment ??
                      repoEnvironments.find(
                        (e) =>
                          e.primaryRepositoryId ===
                          effectivePrimaryRepo.repository.id,
                      );
                    if (targetEnv) {
                      void applyNamedEnvironmentSelection(targetEnv, {
                        useWorktree: false,
                      });
                    }
                  }}
                >
                  <div className="env-item-copy">
                    <span className="nm">Local checkout</span>
                    <span className="sub">
                      Works directly on{" "}
                      {effectivePrimaryRepo.activeCheckout?.currentBranch ??
                        "current branch"}
                    </span>
                  </div>
                  {effectiveEnvKind === "granted-folder" && (
                    <span className="ck">
                      <CockpitIcon name="check" size={13} />
                    </span>
                  )}
                </button>
                <div className="pdiv" />
                <button
                  type="button"
                  className="pi"
                  role="menuitem"
                  onClick={() => {
                    setPopMenu(null);
                    openEnvironmentModal({ forceAttach: true, useWorktree: true });
                  }}
                >
                  <span className="nm">Branch &amp; base ref options…</span>
                </button>
              </div>
            )}
        </div>
      </div>

      {envModalOpen && (
          <div
            className="modal-backdrop"
            role="dialog"
            aria-modal="true"
            aria-label="Thread environment"
          >
            <div className="modal-card">
              <div
                className="actions-inline"
                style={{ justifyContent: "space-between", marginBottom: 12 }}
              >
                <h2 style={{ margin: 0 }}>
                  {pendingEscalationConfirm
                    ? "Confirm capability escalation"
                    : thread
                      ? "Thread Environment"
                      : "New Thread Environment"}
                </h2>
                <button
                  type="button"
                  className="btn"
                  disabled={envBusy}
                  onClick={() => {
                    setPendingEscalationConfirm(false);
                    setEnvModalOpen(false);
                  }}
                >
                  Close
                </button>
              </div>

              {pendingEscalationConfirm ? (
                <div className="row-list">
                  <div className="card recovery-card" style={{ margin: 0 }}>
                    <div className="lab">
                      <span>Privilege or folder change</span>
                    </div>
                    <div className="ct">
                      Grant{" "}
                      <code>{computeEnvironmentSelection().capabilityProfile}</code>{" "}
                      ({computeEnvironmentSelection().environmentKind} ·{" "}
                      {formatApprovalModeLabel(
                        computeEnvironmentSelection().localApprovalMode,
                      )}
                      )
                    </div>
                    <p className="muted" style={{ marginBottom: 0 }}>
                      {computeEnvironmentSelection().localApprovalMode ===
                      "full-access"
                        ? "Full access allows automatic edits and local commands under your OS user account / driver sandbox boundaries. External workspace actions (sending emails, CRM/billing writes, approvals) still require explicit approval."
                        : "Changing capabilities or folders closes the current model session and starts a fresh session with your conversation summary so lower-privilege sessions never carry over."}
                    </p>
                  </div>
                  {envError && (
                    <div className="muted" style={{ color: "var(--danger)" }}>
                      {envError}
                    </div>
                  )}
                  <div className="acts">
                    <button
                      type="button"
                      className="btn"
                      disabled={envBusy}
                      onClick={() => setPendingEscalationConfirm(false)}
                    >
                      Back
                    </button>
                    <button
                      type="button"
                      className="btn p"
                      disabled={envBusy}
                      onClick={() => void submitEnvironmentModal(true)}
                    >
                      {envBusy ? "Applying..." : "Confirm escalation"}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="row-list">
                  <div
                    className="env-modes"
                    role="radiogroup"
                    aria-label="Environment mode"
                  >
                    <button
                      type="button"
                      role="radio"
                      aria-checked={envAttachKind === "workspace-only"}
                      className={`env-mode-card ${envAttachKind === "workspace-only" ? "on" : ""}`}
                      onClick={() => {
                        setEnvAttachKind("workspace-only");
                        setEnvSelectedEnvironmentId(
                          BUILTIN_WORKSPACE_ONLY_ENV_ID,
                        );
                        setEnvSaveAsNamed(false);
                        setEnvApprovalMode("standard");
                        setEnvError(null);
                        setRepoInspection(null);
                        setRepoInspectError(null);
                      }}
                    >
                      <strong>Business data only</strong>
                      <span className="muted">
                        OwnEverything data only — no local files or commands.
                      </span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={envAttachKind === "local-folder"}
                      className={`env-mode-card ${envAttachKind === "local-folder" ? "on" : ""}`}
                      onClick={() => {
                        setEnvAttachKind("local-folder");
                        setEnvSelectedEnvironmentId(null);
                        setEnvError(null);
                        if (envFolder) {
                          void probeFolderForModal(envFolder);
                        }
                      }}
                    >
                      <strong>Local repos &amp; folders</strong>
                      <span className="muted">
                        One primary to work in, plus optional read-only repos.
                      </span>
                    </button>
                  </div>

                  {envAttachKind === "local-folder" && (
                    <>
                      {activeWorkspaceRepos.length > 0 ? (
                        <>
                          <div className="fl">
                            <span>
                              Repos in {workspaceName} · {activeWorkspaceRepos.length}
                            </span>
                          </div>
                          {envFolder &&
                            !activeWorkspaceRepos.some((entry) =>
                              entry.checkouts.some(
                                (c) => c.canonicalPath === envFolder,
                              ),
                            ) && (
                              <div
                                className="card"
                                style={{
                                  margin: "0 0 8px",
                                  padding: "8px 10px",
                                }}
                              >
                                <div className="actions-inline" style={{ justifyContent: "space-between" }}>
                                  <div>
                                    <div className="ct" style={{ margin: 0, fontSize: 12 }}>
                                      Legacy folder attached
                                    </div>
                                    <div className="mono faint" style={{ fontSize: 11 }}>
                                      {envFolder}
                                    </div>
                                  </div>
                                  <button
                                    type="button"
                                    className="btn small"
                                    onClick={() => setEnvFolder("")}
                                  >
                                    Clear
                                  </button>
                                </div>
                              </div>
                            )}
                          {(() => {
                            const writableEntries = envWritableRepoIds
                              .map((id) =>
                                activeWorkspaceRepos.find(
                                  (e) => e.repository.id === id,
                                ),
                              )
                              .filter(
                                (e): e is WorkspaceRepositoryWithCheckout =>
                                  Boolean(e),
                              );
                            const coveredByParent = new Map<string, string>();
                            for (const w of writableEntries) {
                              if (w.repository.kind !== "folder") continue;
                              for (const cid of w.nestedRepositoryIds ?? []) {
                                if (!coveredByParent.has(cid)) {
                                  coveredByParent.set(cid, w.repository.name);
                                }
                              }
                            }
                            const worktreeEligible =
                              writableEntries.length > 0 &&
                              writableEntries.every(
                                (e) =>
                                  e.repository.kind === "git" ||
                                  (e.repository.kind === "folder" &&
                                    (e.nestedRepositoryIds?.length ?? 0) > 0),
                              );
                            const expandedGitCount = writableEntries.reduce(
                              (sum, e) =>
                                sum +
                                (e.repository.kind === "git"
                                  ? 1
                                  : (e.nestedRepositoryIds?.length ?? 0)),
                              0,
                            );
                            const hasWritableParentFolder = writableEntries.some(
                              (e) => e.repository.kind === "folder",
                            );
                            const existingBranch =
                              thread?.environmentKind === "git-worktree" &&
                              typeof thread.environmentConfig["branchName"] ===
                                "string" &&
                              thread.environmentConfig["branchName"].trim()
                                ? thread.environmentConfig["branchName"].trim()
                                : null;
                            const defaultAutoBranchPreview =
                              existingBranch ?? "oe/<auto-from-first-message>";
                            const previewBranch =
                              envBranchName.trim() || defaultAutoBranchPreview;
                            const primaryCheckout =
                              writableEntries[0]?.activeCheckout ??
                              writableEntries[0]?.checkouts[0] ??
                              null;
                            const curBranch =
                              primaryCheckout?.currentBranch ?? "current HEAD";

                            return (
                              <>
                                <div className="erl">
                                  {activeWorkspaceRepos.map((entry) => {
                                    const r = entry.repository;
                                    const checkout =
                                      entry.activeCheckout ??
                                      entry.checkouts[0] ??
                                      null;
                                    const coveredBy =
                                      coveredByParent.get(r.id) ?? null;
                                    const isWritable =
                                      !coveredBy &&
                                      envWritableRepoIds.includes(r.id);
                                    const isPrimary =
                                      isWritable && envPrimaryRepoId === r.id;
                                    const isRef =
                                      !coveredBy &&
                                      !isWritable &&
                                      envRefRepoIds.includes(r.id);
                                    const isGit = r.kind === "git";
                                    const nestedCount =
                                      entry.nestedRepositoryIds?.length ?? 0;

                                    return (
                                      <div key={r.id}>
                                        <div
                                          className={`er ${
                                            isWritable ? "prim" : ""
                                          } ${
                                            !isWritable && !isRef && !coveredBy
                                              ? "off"
                                              : ""
                                          }`}
                                        >
                                          <div className="er-b">
                                            <div className="er-n">
                                              <span className="mono">
                                                {r.name}
                                              </span>
                                              {isPrimary &&
                                                writableEntries.length > 1 &&
                                                !envUseWorktree && (
                                                  <span className="badge acc">
                                                    Start dir
                                                  </span>
                                                )}
                                              {!isGit && nestedCount > 0 && (
                                                <span className="badge">
                                                  Folder · {nestedCount} Git{" "}
                                                  {nestedCount === 1
                                                    ? "repo"
                                                    : "repos"}
                                                </span>
                                              )}
                                            </div>
                                            <div className="er-s">
                                              {isGit && checkout
                                                ? `${
                                                    checkout.currentBranch ??
                                                    "detached"
                                                  } · ${
                                                    checkout.headSha?.slice(
                                                      0,
                                                      7,
                                                    ) ?? "git"
                                                  } · ${
                                                    checkout.dirtyFileCount
                                                  } uncommitted`
                                                : isGit
                                                  ? "Git repository"
                                                  : nestedCount > 0
                                                    ? `${nestedCount} nested Git ${
                                                        nestedCount === 1
                                                          ? "repository"
                                                          : "repositories"
                                                      } detected`
                                                    : "Folder · no Git"}
                                            </div>
                                          </div>
                                          {coveredBy ? (
                                            <span className="er-inc">
                                              Included via {coveredBy}
                                            </span>
                                          ) : (
                                            <div
                                              className="seg sm"
                                              role="group"
                                              aria-label={`Access for ${r.name}`}
                                            >
                                              <button
                                                type="button"
                                                className={
                                                  !isWritable && !isRef
                                                    ? "on"
                                                    : ""
                                                }
                                                aria-pressed={
                                                  !isWritable && !isRef
                                                }
                                                onClick={() => {
                                                  setEnvSelectedEnvironmentId(
                                                    null,
                                                  );
                                                  setEnvWritableRepoIds(
                                                    (prev) => {
                                                      const next = prev.filter(
                                                        (id) => id !== r.id,
                                                      );
                                                      if (next.length === 0) {
                                                        setEnvFolder("");
                                                        setEnvUseWorktree(false);
                                                        setEnvApprovalMode(
                                                          "standard",
                                                        );
                                                      }
                                                      return next;
                                                    },
                                                  );
                                                  setEnvRefRepoIds((prev) =>
                                                    prev.filter(
                                                      (id) => id !== r.id,
                                                    ),
                                                  );
                                                }}
                                              >
                                                Off
                                              </button>
                                              <button
                                                type="button"
                                                className={isRef ? "on" : ""}
                                                aria-pressed={isRef}
                                                onClick={() => {
                                                  setEnvSelectedEnvironmentId(
                                                    null,
                                                  );
                                                  setEnvWritableRepoIds(
                                                    (prev) => {
                                                      const next = prev.filter(
                                                        (id) => id !== r.id,
                                                      );
                                                      if (next.length === 0) {
                                                        setEnvFolder("");
                                                        setEnvUseWorktree(false);
                                                        setEnvApprovalMode(
                                                          "standard",
                                                        );
                                                      }
                                                      return next;
                                                    },
                                                  );
                                                  setEnvRefRepoIds((prev) =>
                                                    prev.includes(r.id)
                                                      ? prev
                                                      : [...prev, r.id],
                                                  );
                                                }}
                                              >
                                                Read-only
                                              </button>
                                              <button
                                                type="button"
                                                className={
                                                  isWritable ? "on wr" : ""
                                                }
                                                aria-pressed={isWritable}
                                                onClick={() => {
                                                  setEnvSelectedEnvironmentId(
                                                    null,
                                                  );
                                                  const childSet = new Set(
                                                    !isGit
                                                      ? (entry.nestedRepositoryIds ??
                                                          [])
                                                      : [],
                                                  );
                                                  setEnvRefRepoIds((prev) =>
                                                    prev.filter(
                                                      (id) =>
                                                        id !== r.id &&
                                                        !childSet.has(id),
                                                    ),
                                                  );
                                                  setEnvWritableRepoIds(
                                                    (prev) => {
                                                      const cleaned =
                                                        prev.filter(
                                                          (id) =>
                                                            !childSet.has(id),
                                                        );
                                                      const next =
                                                        cleaned.includes(r.id)
                                                          ? cleaned
                                                          : [...cleaned, r.id];
                                                      if (next.length === 1) {
                                                        setEnvFolder(
                                                          checkout?.canonicalPath ??
                                                            "",
                                                        );
                                                        if (!envTouchedWt) {
                                                          setEnvUseWorktree(
                                                            isGit,
                                                          );
                                                        }
                                                      } else if (
                                                        !isGit &&
                                                        nestedCount === 0
                                                      ) {
                                                        setEnvUseWorktree(false);
                                                      }
                                                      return next;
                                                    },
                                                  );
                                                }}
                                              >
                                                Writable
                                              </button>
                                            </div>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  })}
                                </div>

                                {worktreeEligible && (
                                  <div
                                    className="er-x prim"
                                    style={{ marginTop: 8 }}
                                  >
                                    <div
                                      className="actions-inline"
                                      style={{
                                        width: "100%",
                                        justifyContent: "space-between",
                                        flexWrap: "wrap",
                                      }}
                                    >
                                      <button
                                        type="button"
                                        className="ckl"
                                        aria-pressed={envUseWorktree}
                                        onClick={() => {
                                          setEnvTouchedWt(true);
                                          setEnvUseWorktree((prev) => !prev);
                                        }}
                                      >
                                        <span
                                          className={`ck ${
                                            envUseWorktree ? "on" : ""
                                          }`}
                                        >
                                          <CockpitIcon
                                            name="check"
                                            size={11}
                                            strokeWidth={2}
                                          />
                                        </span>
                                        <span>
                                          {expandedGitCount > 1
                                            ? `Use isolated Git worktrees (${expandedGitCount} repos)`
                                            : "Use isolated Git worktree"}
                                        </span>
                                      </button>
                                      <span
                                        className="mono"
                                        style={{ fontSize: 11 }}
                                      >
                                        {envUseWorktree
                                          ? `${curBranch} → ${previewBranch}`
                                          : expandedGitCount > 1
                                            ? "edits checkouts directly"
                                            : `edits ${curBranch} in your checkout`}
                                      </span>
                                    </div>
                                    {hasWritableParentFolder && (
                                      <div
                                        className="muted"
                                        style={{
                                          fontSize: 11.5,
                                          marginTop: 4,
                                        }}
                                      >
                                        {envUseWorktree
                                          ? `Creates coordinated worktrees for all ${expandedGitCount} Git repositories in a bundle. Loose non-repo files in the parent folder are only editable in direct-folder mode.`
                                          : `Runs directly inside the parent folder with all ${expandedGitCount} nested Git repositories visible in Changes.`}
                                      </div>
                                    )}
                                    {envUseWorktree && (
                                      <div
                                        className="onboarding-grid"
                                        style={{ width: "100%", marginTop: 6 }}
                                      >
                                        <label className="field-label">
                                          Branch name (optional)
                                          <input
                                            type="text"
                                            placeholder={
                                              defaultAutoBranchPreview
                                            }
                                            value={envBranchName}
                                            onChange={(e) =>
                                              setEnvBranchName(e.target.value)
                                            }
                                          />
                                        </label>
                                        <label className="field-label">
                                          Base ref
                                          <input
                                            type="text"
                                            placeholder="HEAD"
                                            value={envBaseRef}
                                            onChange={(e) =>
                                              setEnvBaseRef(e.target.value)
                                            }
                                          />
                                        </label>
                                      </div>
                                    )}
                                  </div>
                                )}

                                {writableEntries.length > 1 &&
                                  (!worktreeEligible || !envUseWorktree) && (
                                    <div style={{ marginTop: 8 }}>
                                      <label className="field-label">
                                        Starting directory (cwd)
                                        <select
                                          value={envPrimaryRepoId ?? ""}
                                          onChange={(e) => {
                                            const nextPrimary = e.target.value;
                                            setEnvSelectedEnvironmentId(null);
                                            setEnvWritableRepoIds((prev) => [
                                              nextPrimary,
                                              ...prev.filter(
                                                (id) => id !== nextPrimary,
                                              ),
                                            ]);
                                            const hit =
                                              activeWorkspaceRepos.find(
                                                (r) =>
                                                  r.repository.id ===
                                                  nextPrimary,
                                              );
                                            setEnvFolder(
                                              hit?.activeCheckout
                                                ?.canonicalPath ?? "",
                                            );
                                          }}
                                        >
                                          {writableEntries.map((entry) => (
                                            <option
                                              key={entry.repository.id}
                                              value={entry.repository.id}
                                            >
                                              {entry.repository.name}
                                            </option>
                                          ))}
                                        </select>
                                      </label>
                                    </div>
                                  )}

                                {writableEntries.length > 0 &&
                                  !worktreeEligible && (
                                    <div
                                      className="er-x prim"
                                      style={{ marginTop: 6 }}
                                    >
                                      Plain folder without Git repositories — no
                                      worktree isolation available.
                                    </div>
                                  )}

                                {writableEntries.length === 0 && (
                                  <div className="perm-d">
                                    {envRefRepoIds.length > 0
                                      ? "Read-only mode. The thread runs in a scratch folder and can only read the repos marked Read-only."
                                      : "Nothing attached yet. Mark one or more repos Writable or Read-only."}
                                  </div>
                                )}
                              </>
                            );
                          })()}
                        </>
                      ) : (
                        <>
                          <div
                            className="actions-inline"
                            style={{
                              justifyContent: "space-between",
                              marginTop: 6,
                            }}
                          >
                            <label className="field-label" style={{ flex: 1 }}>
                              Granted local folder
                              <select
                                value={envFolder}
                                onChange={(e) => {
                                  const next = e.target.value;
                                  setEnvFolder(next);
                                  if (next) {
                                    void probeFolderForModal(next);
                                  } else {
                                    setRepoInspection(null);
                                    setRepoInspectError(null);
                                  }
                                }}
                              >
                                <option value="">Select a folder…</option>
                                {grantedFolders.map((f) => (
                                  <option key={f} value={f}>
                                    {f}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <button
                              type="button"
                              className="btn"
                              style={{ marginTop: 18 }}
                              onClick={() => void handleGrantFolderInline()}
                            >
                              + Add local folder
                            </button>
                          </div>

                          {repoInspecting && (
                            <div className="muted">Inspecting folder…</div>
                          )}
                          {repoInspectError && (
                            <div
                              className="muted"
                              style={{ color: "var(--danger)" }}
                            >
                              {repoInspectError}
                            </div>
                          )}

                          {repoInspection && (
                            <div
                              className="card"
                              style={{
                                margin: "4px 0",
                                padding: "10px 12px",
                              }}
                            >
                              {!repoInspection.isGitRepo ? (
                                <div className="muted">
                                  Selected folder is not a Git repository. Local
                                  folder mode will run directly inside{" "}
                                  <code>{envFolder}</code>.
                                </div>
                              ) : (
                                <div className="row-list">
                                  <div
                                    className="actions-inline"
                                    style={{ justifyContent: "space-between" }}
                                  >
                                    <span
                                      className="mono"
                                      style={{ fontSize: 12 }}
                                    >
                                      {repoInspection.currentBranch ??
                                        "detached"}{" "}
                                      ·{" "}
                                      {repoInspection.headSha?.slice(0, 7) ??
                                        ""}
                                    </span>
                                    <span className="badge">
                                      {repoInspection.dirtyFileCount}{" "}
                                      uncommitted
                                    </span>
                                  </div>
                                  <label className="toggle-row">
                                    <input
                                      type="checkbox"
                                      checked={envUseWorktree}
                                      onChange={(e) =>
                                        setEnvUseWorktree(e.target.checked)
                                      }
                                    />
                                    <span>Use isolated Git worktree</span>
                                  </label>
                                  {envUseWorktree && (
                                    <div className="onboarding-grid">
                                      <label className="field-label">
                                        Branch name (optional)
                                        <input
                                          type="text"
                                          placeholder={
                                            thread
                                              ? `oe/${thread.id}-<suffix>`
                                              : "oe/<threadId>"
                                          }
                                          value={envBranchName}
                                          onChange={(e) =>
                                            setEnvBranchName(e.target.value)
                                          }
                                        />
                                      </label>
                                      <label className="field-label">
                                        Base ref
                                        <select
                                          value={envBaseRef}
                                          onChange={(e) =>
                                            setEnvBaseRef(e.target.value)
                                          }
                                        >
                                          <option value="HEAD">HEAD</option>
                                          {repoInspection.branches.map((b) => (
                                            <option key={b} value={b}>
                                              {b}
                                            </option>
                                          ))}
                                        </select>
                                      </label>
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          )}
                        </>
                      )}

                      {supportedApprovalModes.length > 1 && (
                        <>
                          <div className="fl">
                            <span>Permission mode</span>
                          </div>
                          <div className="seg" role="group" aria-label="Permission mode">
                            {(
                              [
                                ["standard", "Standard"],
                                ["accept-edits", "Accept edits"],
                                ["full-access", "Full access"],
                              ] as const
                            )
                              .filter(([id]) =>
                                supportedApprovalModes.includes(id),
                              )
                              .map(([id, label]) => {
                                const dis =
                                  modalIsZeroPrimary && id !== "standard";
                                const currentMode = modalIsZeroPrimary
                                  ? "standard"
                                  : envApprovalMode;
                                return (
                                  <button
                                    key={id}
                                    type="button"
                                    className={currentMode === id ? "on" : ""}
                                    aria-pressed={currentMode === id}
                                    disabled={dis}
                                    onClick={() => setEnvApprovalMode(id)}
                                  >
                                    {label}
                                  </button>
                                );
                              })}
                          </div>
                          <div className="perm-d">
                            {(modalIsZeroPrimary
                              ? "standard"
                              : envApprovalMode) === "standard"
                              ? "Ask before edits and commands."
                              : envApprovalMode === "accept-edits"
                                ? "Edit files in the primary repo without asking. Commands still ask."
                                : "Run edits and commands without asking. Confirmed each time and never remembered. External actions still need approval."}
                          </div>
                        </>
                      )}

                      {modalShowHonestBanner && (
                        <div className="honest" role="note">
                          <svg
                            width="14"
                            height="14"
                            viewBox="0 0 16 16"
                            fill="none"
                            aria-hidden="true"
                          >
                            <circle
                              cx="8"
                              cy="8"
                              r="6.25"
                              stroke="currentColor"
                              strokeWidth="1.25"
                            />
                            <path
                              d="M8 7.2v4.1M8 4.8h.01"
                              stroke="currentColor"
                              strokeWidth="1.35"
                              strokeLinecap="round"
                            />
                          </svg>
                          <span>
                            {activeProvider.shellSandboxEnforced === true
                              ? "Reference tools read only the attached repos; Codex's OS sandbox prevents writes outside your writable repos/worktrees and protects attached .git directories (with temp-dir and Full-access escalation caveats)."
                              : `Read-only is enforced on file tools. ${activeProvider.displayName} runs shell commands as your OS user, so treat read-only here as a guardrail and not a sandbox.`}
                          </span>
                        </div>
                      )}

                      {onCreateEnvironment &&
                        activeWorkspaceRepos.length > 0 &&
                        (envPrimaryRepoId || envRefRepoIds.length > 0) && (
                          <div className="env-save-box">
                            <button
                              type="button"
                              className="ckl"
                              aria-pressed={envSaveAsNamed}
                              onClick={() =>
                                setEnvSaveAsNamed((prev) => !prev)
                              }
                            >
                              <span
                                className={`ck ${envSaveAsNamed ? "on" : ""}`}
                              >
                                <CockpitIcon
                                  name="check"
                                  size={11}
                                  strokeWidth={2}
                                />
                              </span>
                              <span>Save as reusable environment</span>
                            </button>
                            {envSaveAsNamed && (
                              <div className="onboarding-grid" style={{ marginTop: 8 }}>
                                <label className="field-label">
                                  Environment name
                                  <input
                                    type="text"
                                    placeholder="e.g. Full-stack release"
                                    value={envSaveName}
                                    onChange={(e) =>
                                      setEnvSaveName(e.target.value)
                                    }
                                  />
                                </label>
                                <label className="field-label">
                                  Max permission ceiling
                                  <select
                                    value={
                                      modalIsZeroPrimary
                                        ? "standard"
                                        : envSaveMaxMode
                                    }
                                    disabled={modalIsZeroPrimary}
                                    onChange={(e) =>
                                      setEnvSaveMaxMode(
                                        e.target.value as LocalApprovalMode,
                                      )
                                    }
                                  >
                                    <option value="standard">Standard</option>
                                    <option value="accept-edits">
                                      Accept edits
                                    </option>
                                    <option value="full-access">
                                      Full access
                                    </option>
                                  </select>
                                </label>
                              </div>
                            )}
                          </div>
                        )}

                      {(activeWorkspaceRepos.length > 0 || onOpenReposSettings) && (
                        <div className="env-links">
                          {activeWorkspaceRepos.length > 0 && (
                            <button
                              type="button"
                              className="lnk"
                              onClick={() => void handleGrantFolderInline()}
                            >
                              + Add local folder
                            </button>
                          )}
                          {onOpenReposSettings && (
                            <button
                              type="button"
                              className="lnk"
                              onClick={() => {
                                setEnvModalOpen(false);
                                onOpenReposSettings();
                              }}
                            >
                              Manage
                            </button>
                          )}
                        </div>
                      )}
                    </>
                  )}

                  {envError && (
                    <div className="muted" style={{ color: "var(--danger)" }}>
                      {envError}
                    </div>
                  )}

                  <div className="modal-f">
                    {modalSelection && (
                      <div className="res">
                        {envAttachKind === "workspace-only"
                          ? "Business data only · no local files"
                          : modalIsZeroPrimary
                            ? "Read-only reference repos · Standard permissions"
                            : `${
                                modalSelection.environmentKind === "git-worktree"
                                  ? "Isolated Git worktree"
                                  : "Local folder"
                              } · ${formatApprovalModeLabel(
                                modalSelection.localApprovalMode,
                              )}`}
                      </div>
                    )}
                    <button
                      type="button"
                      className="btn"
                      disabled={envBusy}
                      onClick={() => setEnvModalOpen(false)}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="btn p"
                      disabled={
                        envBusy ||
                        (envAttachKind === "local-folder" &&
                          ((activeWorkspaceRepos.length > 0 &&
                            !envPrimaryRepoId &&
                            envRefRepoIds.length === 0 &&
                            !envFolder) ||
                            (activeWorkspaceRepos.length === 0 &&
                              (!envFolder || repoInspecting))))
                      }
                      onClick={() => void submitEnvironmentModal(false)}
                    >
                      {envBusy
                        ? "Saving..."
                        : thread
                          ? "Apply environment"
                          : "Use environment"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

      {fullAccessConfirmOpen && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm Full access"
        >
          <div className="modal-card">
            <div
              className="actions-inline"
              style={{ justifyContent: "space-between", marginBottom: 12 }}
            >
              <h2 style={{ margin: 0 }}>Confirm Full access</h2>
              <button
                type="button"
                className="btn"
                disabled={fullAccessBusy}
                onClick={() => setFullAccessConfirmOpen(false)}
              >
                Close
              </button>
            </div>
            <div className="row-list">
              <div className="card recovery-card" style={{ margin: 0 }}>
                <div className="lab">
                  <span>Local OS execution boundary</span>
                </div>
                <div className="ct">
                  Auto-accept local edits and commands in{" "}
                  <code>{folderName ?? "the attached folder"}</code>
                </div>
                <p className="muted" style={{ marginBottom: 6 }}>
                  {activeProvider.displayName} will run file edits and local
                  commands under your local OS user / sandbox boundaries without
                  asking per step. Full access is never saved as your default
                  for future threads.
                </p>
                <p className="muted" style={{ marginBottom: 0 }}>
                  Workspace external actions (sending emails, updating CRM or
                  billing, deleting records, and approvals) still require your
                  explicit approval.
                </p>
              </div>
              {fullAccessError && (
                <div className="muted" style={{ color: "var(--danger)" }}>
                  {fullAccessError}
                </div>
              )}
              <div className="acts">
                <button
                  type="button"
                  className="btn"
                  disabled={fullAccessBusy}
                  onClick={() => setFullAccessConfirmOpen(false)}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn p"
                  disabled={fullAccessBusy}
                  onClick={() => {
                    setFullAccessBusy(true);
                    setFullAccessError(null);
                    void applyLocalApprovalModeSelection("full-access", true)
                      .then(() => {
                        setFullAccessConfirmOpen(false);
                      })
                      .catch((err) => {
                        setFullAccessError(
                          formatIpcError(err, "Failed to enable Full access"),
                        );
                      })
                      .finally(() => {
                        setFullAccessBusy(false);
                      });
                  }}
                >
                  {fullAccessBusy ? "Applying..." : "Confirm Full access"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {draftSubmitConfirmOpen && pendingDraftSubmit && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label="Confirm local folder access"
        >
          <div className="modal-card">
            <div
              className="actions-inline"
              style={{ justifyContent: "space-between", marginBottom: 12 }}
            >
              <h2 style={{ margin: 0 }}>Confirm local folder access</h2>
              <button
                type="button"
                className="btn"
                disabled={draftSubmitConfirmBusy}
                onClick={() => {
                  setDraftSubmitConfirmOpen(false);
                  setPendingDraftSubmit(null);
                }}
              >
                Close
              </button>
            </div>
            <div className="row-list">
              <div className="card recovery-card" style={{ margin: 0 }}>
                <div className="lab">
                  <span>Saved default environment</span>
                </div>
                <div className="ct">
                  Grant{" "}
                  <code>{pendingDraftSubmit.capabilityProfile}</code> (
                  {pendingDraftSubmit.environmentKind} ·{" "}
                  {formatApprovalModeLabel(
                    pendingDraftSubmit.localApprovalMode,
                  )}
                  )
                </div>
                <p className="muted" style={{ marginBottom: 0 }}>
                  This new thread inherited{" "}
                  <code>{folderName ?? "a granted local folder"}</code> from your
                  saved defaults or draft. Confirm to create the thread with
                  local folder access, or switch back to Workspace only.
                </p>
              </div>
              <div className="acts">
                <button
                  type="button"
                  className="btn"
                  disabled={draftSubmitConfirmBusy}
                  onClick={() => {
                    setDraftSubmitConfirmOpen(false);
                    setPendingDraftSubmit(null);
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  className="btn"
                  disabled={draftSubmitConfirmBusy}
                  onClick={() => {
                    onUpdateDraftComposer?.({
                      environmentKind: "workspace-only",
                      folderPath: null,
                      useWorktree: false,
                      localApprovalMode: "standard",
                      environmentSelection: null,
                      fromProjectDefault: false,
                    });
                    setDraftWorktreeConfig({});
                    setDraftFullAccessConfirmed(false);
                    clearDraftEscalationConfirmed();
                    setDraftSubmitConfirmOpen(false);
                    setPendingDraftSubmit(null);
                  }}
                >
                  Switch to Workspace only
                </button>
                <button
                  type="button"
                  className="btn p"
                  disabled={draftSubmitConfirmBusy}
                  onClick={() => {
                    const submitData = pendingDraftSubmit;
                    markDraftEscalationConfirmed();
                    setDraftSubmitConfirmBusy(true);
                    submittingRef.current = true;
                    setSubmitting(true);
                    setAttachError(null);
                    wasNearBottomRef.current = true;
                    void executeDraftCreateAndSend({
                      ...submitData,
                      confirmEscalation: true,
                    })
                      .then(() => {
                        setDraftSubmitConfirmOpen(false);
                        setPendingDraftSubmit(null);
                      })
                      .catch(() => {
                        setDraftSubmitConfirmOpen(false);
                        setPendingDraftSubmit(null);
                        setComposerValue((prev: string) =>
                          prev ? prev : submitData.rawValue,
                        );
                      })
                      .finally(() => {
                        setDraftSubmitConfirmBusy(false);
                        submittingRef.current = false;
                        setSubmitting(false);
                      });
                  }}
                >
                  {draftSubmitConfirmBusy ? "Sending..." : "Confirm & send"}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
