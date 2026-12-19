import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENTS_PER_TURN,
  MAX_ATTACHMENT_BYTES,
  inferAttachmentMimeType,
  type StreamingDeltaState,
} from "../store/cockpitStore.ts";
import {
  LOCAL_APPROVAL_MODE_RANK,
  clampLocalApprovalMode,
  getCapabilityBadgeLabel,
  hasCodePanelCapability,
  hasFolderGrant,
  resolveEffectiveLocalApprovalMode,
  type CapabilityProfile,
  type ComposeDraftState,
  type DriverCapabilities,
  type DriverHealth,
  type DriverModelOption,
  type DriverReasoningEffortOption,
  type EnvironmentKind,
  type GitRepoInspection,
  type LocalApprovalMode,
  type OperationState,
  type OptimisticUserMessage,
  type ProviderModelDiscoveryEntry,
  type QueuedInput,
  type RememberedComposerDefaults,
  type ThreadAttachment,
  type ThreadComposerSelection,
  type ThreadInteraction,
  type ThreadMessage,
  type ThreadRateLimitState,
  type ThreadRecord,
  type ThreadSummary,
  type ThreadToolCallRecord,
  type ThreadTurn,
  type ToolExecution,
} from "../types.ts";
import { CockpitIcon, providerIconName } from "./Rail.tsx";
import { buildTimelineProjection, type TimelineToolStep } from "./timeline.ts";

export interface ThreadCanvasProps {
  readonly workspaceName: string;
  readonly workspaceId: string;
  readonly composeMode?: "draft" | "thread";
  readonly thread: ThreadSummary | null;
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
      >
    >,
  ) => void;
  readonly onConfirmDraftEscalation?: (draftId: string) => void;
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
    readonly confirmEscalation: boolean;
  }) => Promise<void>;
  readonly onEditQueuedInput: (inputId: string, text: string) => Promise<void>;
  readonly onReorderQueuedInput: (orderedIds: readonly string[]) => Promise<void>;
  readonly onCancelQueuedInput: (inputId: string) => Promise<void>;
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

function SafeMarkdown({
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

  if (interaction.status !== "pending") {
    const decision =
      interaction.resolution &&
      typeof interaction.resolution["decision"] === "string"
        ? interaction.resolution["decision"]
        : interaction.status;
    const scope =
      interaction.resolution &&
      typeof interaction.resolution["scope"] === "string"
        ? ` (${interaction.resolution["scope"]})`
        : "";
    const isPositive = decision === "approve" || decision === "answer";
    return (
      <div className="done">
        {isPositive && <CockpitIcon name="check" size={14} />}
        <span>
          <b>{interaction.title}</b> ·{" "}
          {interaction.status === "expired"
            ? "Expired"
            : `${decision}${scope}`}
        </span>
      </div>
    );
  }

  const payload = interaction.payload ?? {};
  const label =
    interaction.kind === "workspace_approval_link"
      ? "Needs your approval"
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
            <span className="hint">Only you can approve this.</span>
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
  onInterruptTurn,
  onResolveInteraction,
  onDraftChange,
  onScrollOffsetChange,
  onStageAttachment,
  onRemoveStagedAttachment,
  onOpenExternalUrl,
  onOpenRecord,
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
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [popMenu, setPopMenu] = useState<
    "model" | "effort" | "attach" | "permission" | null
  >(null);
  const [envModalOpen, setEnvModalOpen] = useState(false);
  const [envAttachKind, setEnvAttachKind] = useState<
    "workspace-only" | "local-folder"
  >("workspace-only");
  const [envFolder, setEnvFolder] = useState<string>("");
  const [envUseWorktree, setEnvUseWorktree] = useState<boolean>(false);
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
    restoredThreadRef.current = null;
    wasNearBottomRef.current = true;
    setDraftFullAccessConfirmed(false);
    setDraftSubmitConfirmOpen(false);
    setPendingDraftSubmit(null);
  }, [thread?.id, workspaceId]);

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
      if (ev.key === "Escape") setPopMenu(null);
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

  const activeCatalog = providerCatalogs[activeProvider.id];
  const activeProviderHealth =
    activeCatalog?.health ?? providerHealthById[activeProvider.id];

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
          err instanceof Error ? err.message : `Failed to attach "${file.name}"`,
        );
      }
    }
  }

  const effectiveDraftEnvKind: EnvironmentKind =
    draftComposer?.environmentKind ??
    rememberedDefaults?.environmentKind ??
    "workspace-only";
  const effectiveDraftFolder: string | null =
    effectiveDraftEnvKind === "workspace-only"
      ? null
      : (draftComposer?.folderPath ?? rememberedDefaults?.folderPath ?? null);
  const rawRememberedMode: LocalApprovalMode =
    rememberedDefaults?.localApprovalMode ?? "standard";
  const effectiveDraftMode: LocalApprovalMode =
    effectiveDraftEnvKind === "workspace-only"
      ? "standard"
      : (draftComposer?.localApprovalMode ?? rawRememberedMode);

  const effectiveEnvKind: EnvironmentKind = thread
    ? thread.environmentKind
    : effectiveDraftEnvKind;
  const effectiveProfile: CapabilityProfile = thread
    ? thread.executionPolicy.capabilityProfile
    : resolveEffectiveLocalApprovalMode(
        effectiveDraftEnvKind,
        effectiveDraftMode,
      ).capabilityProfile;
  const effectiveApprovalMode: LocalApprovalMode = thread
    ? (thread.executionPolicy.localApprovalMode ??
      clampLocalApprovalMode(thread.executionPolicy.capabilityProfile, "standard"))
    : clampLocalApprovalMode(effectiveProfile, effectiveDraftMode);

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
  const isDraftEscalationConfirmed = Boolean(
    draftEscalationConfirmedById[currentDraftId] ||
      localConfirmedDraftIds[currentDraftId],
  );
  function markDraftEscalationConfirmed(draftId = currentDraftId) {
    onConfirmDraftEscalation?.(draftId);
    setLocalConfirmedDraftIds((prev) =>
      prev[draftId] ? prev : { ...prev, [draftId]: true },
    );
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
      const resolved = resolveEffectiveLocalApprovalMode(
        envKind,
        effectiveDraftMode,
      );
      const envConfig =
        envKind !== "workspace-only" && effectiveDraftFolder
          ? {
              cwd: effectiveDraftFolder,
              folderPath: effectiveDraftFolder,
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

  const activeDiscoveredModels: readonly DriverModelOption[] =
    activeCatalog?.models && activeCatalog.models.length > 0
      ? activeCatalog.models
      : (activeProvider.models ?? []);

  const activeModelOption: DriverModelOption | null =
    (effectiveSelectedModel
      ? activeDiscoveredModels.find((m) => m.id === effectiveSelectedModel)
      : null) ?? null;

  const rawAvailableEfforts: readonly DriverReasoningEffortOption[] =
    activeModelOption?.supportedReasoningEfforts &&
    activeModelOption.supportedReasoningEfforts.length > 0
      ? activeModelOption.supportedReasoningEfforts
      : activeCatalog?.reasoningLevels &&
          activeCatalog.reasoningLevels.length > 0
        ? activeCatalog.reasoningLevels
        : (activeProvider.supportedReasoningEfforts ?? []);

  const availableEfforts: readonly DriverReasoningEffortOption[] =
    activeModelOption?.supportsEffort === false ? [] : rawAvailableEfforts;

  const activeEffortOption: DriverReasoningEffortOption | null =
    (effectiveSelectedEffort
      ? availableEfforts.find((e) => e.value === effectiveSelectedEffort)
      : null) ?? null;

  const showEffortPill = availableEfforts.length > 0;

  function getProviderReadinessBadge(
    prov: DriverCapabilities,
    health: DriverHealth | undefined,
    catalog: ProviderModelDiscoveryEntry | undefined,
    profileSupported: boolean,
  ): {
    readonly label: string;
    readonly tone: "warn" | "danger";
  } | null {
    if (!profileSupported) {
      return { label: "workspace-only threads", tone: "warn" };
    }
    if (health?.installed === false || health?.errorCode === "BINARY_MISSING") {
      return { label: "not installed", tone: "danger" };
    }
    if (health?.protocolCompatible === false) {
      return { label: "incompatible", tone: "danger" };
    }
    if (
      health?.authenticated === false ||
      health?.authStatus === "unauthenticated" ||
      health?.authStatus === "expired" ||
      health?.errorCode === "UNAUTHENTICATED"
    ) {
      return {
        label:
          prov.id === "byok"
            ? "sign in required · add key in Settings"
            : "sign in required",
        tone: "warn",
      };
    }
    if (
      catalog?.source === "fallback" ||
      health?.discoveryStatus === "fallback" ||
      catalog?.stale
    ) {
      return { label: "offline / cached", tone: "warn" };
    }
    if (health && (!health.available || health.usable === false)) {
      return { label: "unavailable", tone: "warn" };
    }
    return null;
  }

  const activeProviderReadinessBadge = getProviderReadinessBadge(
    activeProvider,
    activeProviderHealth,
    activeCatalog,
    activeProvider.supportedProfiles.includes(effectiveProfile),
  );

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
        err instanceof Error ? err.message : "Failed to inspect folder",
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
    const initialFolder =
      opts?.folder ??
      (rawFolderPath || grantedFolders[0]) ??
      "";
    const initialUseWorktree =
      opts?.useWorktree ??
      (thread
        ? thread.environmentKind === "git-worktree"
        : Boolean(
            draftComposer?.useWorktree ??
              rememberedDefaults?.preferWorktree ??
              effectiveEnvKind === "git-worktree",
          ));
    const initialMode: LocalApprovalMode =
      initialAttachKind === "workspace-only"
        ? "standard"
        : effectiveApprovalMode;

    setEnvAttachKind(initialAttachKind);
    setEnvFolder(initialFolder);
    setEnvUseWorktree(initialUseWorktree);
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

  async function handleGrantFolderInline() {
    setEnvError(null);
    try {
      const picked = await onAddGrantedFolder();
      if (picked) {
        setEnvFolder(picked);
        setEnvAttachKind("local-folder");
        void probeFolderForModal(picked);
      }
    } catch (err) {
      setEnvError(
        err instanceof Error ? err.message : "Failed to grant folder",
      );
    }
  }

  function computeEnvironmentSelection(): {
    capabilityProfile: CapabilityProfile;
    environmentKind: EnvironmentKind;
    localApprovalMode: LocalApprovalMode;
    environmentConfig: Record<string, unknown>;
  } {
    if (envAttachKind === "workspace-only") {
      return {
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        localApprovalMode: "standard",
        environmentConfig: {},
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
        (Boolean(envFolder) && envFolder !== (effectiveDraftFolder ?? ""))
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
      if (envFolder && envFolder !== curFolder) return true;
      if (selection.environmentKind !== thread.environmentKind) return true;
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
        localApprovalMode: nextEnv.localApprovalMode,
        confirmEscalation: true,
      });
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : "Failed to update permission mode";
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
    if (envAttachKind === "local-folder" && !envFolder) {
      setEnvError("Select or grant a local folder first.");
      return;
    }
    const selection = computeEnvironmentSelection();
    const needsConfirm = requiresEscalationConfirmation();
    if (needsConfirm && !confirmed) {
      setPendingEscalationConfirm(true);
      return;
    }

    if (!thread) {
      const chosenProviderId = resolveProviderForProfile(
        selection.capabilityProfile,
      );
      const nextDraftPatch = {
        environmentKind: selection.environmentKind,
        folderPath:
          selection.environmentKind === "workspace-only" ? null : envFolder,
        useWorktree: selection.environmentKind === "git-worktree",
        localApprovalMode: selection.localApprovalMode,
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
      if (selection.capabilityProfile !== "business") {
        markDraftEscalationConfirmed();
      }
      if (selection.localApprovalMode === "full-access") {
        setDraftFullAccessConfirmed(true);
      } else {
        setDraftFullAccessConfirmed(false);
        void onUpdateRememberedDefaults?.({
          environmentKind: selection.environmentKind,
          folderPath:
            selection.environmentKind === "workspace-only" ? null : envFolder,
          preferWorktree: selection.environmentKind === "git-worktree",
          localApprovalMode: selection.localApprovalMode,
          autoAcceptEditsOptIn: selection.localApprovalMode === "accept-edits",
          ...(chosenProviderId !== activeProvider.id
            ? { providerId: chosenProviderId, model: null, effort: null }
            : {}),
        });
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
        confirmEscalation: confirmed || needsConfirm,
      });
      setEnvModalOpen(false);
      setPendingEscalationConfirm(false);
    } catch (err) {
      setEnvError(
        err instanceof Error ? err.message : "Failed to update environment",
      );
    } finally {
      setEnvBusy(false);
    }
  }

  return (
    <section className="main" aria-label="Conversation">
      <header className="topbar">
        <h2>{thread ? thread.title : workspaceName}</h2>
        <span className="sp" />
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

      {timelineRows.length === 0 && !sendError ? (
        <div className="empty">
          <div>
            <CockpitIcon
              name={providerIconName(activeProvider.id)}
              size={22}
              strokeWidth={1.1}
            />
            <b>What should we work on?</b>
            Anything you ask here stays in {workspaceName}.
          </div>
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
                    {mergedText ? (
                      <SafeMarkdown
                        text={mergedText}
                        onOpenExternalUrl={onOpenExternalUrl}
                      />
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
        </div>
      )}

      <div className="comp" ref={compRef}>
        {activeQueued.length > 0 && (
          <div className="queue-pills" aria-label="Queued follow-ups">
            {activeQueued.map((item, idx) => (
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
                    <span className="qpill-tag">Queued</span>
                    <span className="qpill-text">{item.text}</span>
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
                      title="Cancel queued follow-up"
                      aria-label="Cancel queued follow-up"
                      disabled={isRevoked}
                      onClick={() => void onCancelQueuedInput(item.id)}
                    >
                      ×
                    </button>
                  </>
                )}
              </div>
            ))}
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
              title="Attach folder or option"
              aria-expanded={popMenu === "attach"}
              disabled={isRevoked}
              onClick={() =>
                setPopMenu((prev) => (prev === "attach" ? null : "attach"))
              }
            >
              <CockpitIcon name="plus" size={16} />
            </button>

            <button
              type="button"
              className="ib"
              aria-label="Attach file"
              title="Attach file (max 5 MiB)"
              disabled={isRevoked || attachmentSaveBusy}
              onClick={() => fileInputRef.current?.click()}
            >
              <CockpitIcon name="clip" size={15} />
            </button>

            <button
              type="button"
              className="mp"
              aria-haspopup="menu"
              aria-expanded={popMenu === "model"}
              disabled={isRevoked}
              title={
                activeProviderHealth?.error
                  ? `${activeProvider.displayName}: ${activeProviderHealth.error}`
                  : activeProviderHealth?.version ?? activeProvider.displayName
              }
              onClick={() =>
                setPopMenu((prev) => (prev === "model" ? null : "model"))
              }
            >
              <CockpitIcon
                name={providerIconName(activeProvider.id)}
                size={14}
              />
              <span>
                {activeModelOption
                  ? `${activeProvider.displayName} · ${activeModelOption.label}`
                  : effectiveSelectedModel
                    ? `${activeProvider.displayName} · ${effectiveSelectedModel}`
                    : activeProvider.displayName}
              </span>
              {activeProviderReadinessBadge && (
                <span className="prov-warn">
                  {activeProviderReadinessBadge.label}
                </span>
              )}
              <CockpitIcon name="chev" size={12} />
            </button>

            {showEffortPill && (
              <button
                type="button"
                className="mp effort-pill"
                aria-haspopup="menu"
                aria-expanded={popMenu === "effort"}
                aria-label="Reasoning effort"
                title={
                  activeEffortOption?.description ??
                  `Reasoning effort: ${activeEffortOption ? activeEffortOption.label : "Default"}`
                }
                disabled={isRevoked}
                onClick={() =>
                  setPopMenu((prev) => (prev === "effort" ? null : "effort"))
                }
              >
                <span>
                  {activeEffortOption
                    ? `Effort · ${activeEffortOption.label}`
                    : "Effort · Default"}
                </span>
                <CockpitIcon name="chev" size={12} />
              </button>
            )}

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

          {popMenu === "model" && (
            <div className="pop model" role="menu" aria-label="Select provider">
              {(providers.length > 0 ? providers : [activeProvider]).map(
                (prov, provIdx) => {
                  const catalog = providerCatalogs[prov.id];
                  const health = catalog?.health ?? providerHealthById[prov.id];
                  const profileSupported =
                    prov.supportedProfiles.includes(effectiveProfile);
                  const badge = getProviderReadinessBadge(
                    prov,
                    health,
                    catalog,
                    profileSupported,
                  );
                  const discoveredModels: readonly DriverModelOption[] =
                    catalog?.models && catalog.models.length > 0
                      ? catalog.models
                      : (prov.models ?? []);
                  const hasReadyModel =
                    prov.id !== "byok" ||
                    discoveredModels.some((m) => m.ready);
                  const grouped = new Map<string, DriverModelOption[]>();
                  for (const m of discoveredModels) {
                    const list = grouped.get(m.provider) ?? [];
                    list.push(m);
                    grouped.set(m.provider, list);
                  }
                  const showSubProviderHeaders =
                    grouped.size > 1 || prov.id === "byok";
                  const defaultModelLabel =
                    catalog?.defaultModel ?? prov.defaultModel ?? null;

                  return (
                    <div key={prov.id}>
                      {provIdx > 0 && <div className="pdiv" />}
                      <div className="shead model-shead">
                        <span>{prov.displayName}</span>
                        {badge && (
                          <span className={`prov-badge ${badge.tone}`}>
                            {badge.label}
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        className="pi"
                        role="menuitem"
                        disabled={!profileSupported || !hasReadyModel}
                        title={
                          !profileSupported
                            ? `${prov.displayName} does not support ${effectiveProfile}`
                            : !hasReadyModel
                              ? "Add API key in Settings"
                              : defaultModelLabel
                                ? `Provider default (${defaultModelLabel})`
                                : `Use ${prov.displayName} default model`
                        }
                        onClick={() => {
                          updateComposerSelection({
                            providerId: prov.id,
                            model: null,
                            effort: null,
                          });
                          setPopMenu(null);
                        }}
                      >
                        <span style={{ color: "var(--muted)" }}>
                          <CockpitIcon
                            name={providerIconName(prov.id)}
                            size={14}
                          />
                        </span>
                        <span className="nm">
                          Default
                          {defaultModelLabel ? (
                            <>
                              {" "}
                              <span className="sub">· {defaultModelLabel}</span>
                            </>
                          ) : null}
                        </span>
                        {prov.id === activeProvider.id &&
                          effectiveSelectedModel === null && (
                            <span className="ck">
                              <CockpitIcon name="check" size={13} />
                            </span>
                          )}
                      </button>
                      {Array.from(grouped.entries()).map(
                        ([groupName, models]) => (
                          <div key={`${prov.id}:${groupName}`}>
                            {showSubProviderHeaders && (
                              <div
                                className="muted"
                                style={{
                                  fontSize: 10.5,
                                  padding: "2px 10px",
                                  textTransform: "uppercase",
                                }}
                              >
                                {groupName}
                              </div>
                            )}
                            {models.map((m) => {
                              const disabled =
                                !profileSupported ||
                                (prov.id === "byok" && !m.ready);
                              const isSelected =
                                activeProvider.id === prov.id &&
                                effectiveSelectedModel === m.id;
                              const modelSupportsCurrentEffort =
                                effectiveSelectedEffort !== null &&
                                m.supportsEffort !== false &&
                                (!m.supportedReasoningEfforts ||
                                  m.supportedReasoningEfforts.length === 0 ||
                                  m.supportedReasoningEfforts.some(
                                    (e) => e.value === effectiveSelectedEffort,
                                  ));
                              const nextEffort =
                                prov.id !== activeProvider.id
                                  ? null
                                  : modelSupportsCurrentEffort
                                    ? effectiveSelectedEffort
                                    : null;
                              return (
                                <button
                                  key={m.id}
                                  type="button"
                                  className="pi"
                                  role="menuitem"
                                  disabled={disabled}
                                  title={
                                    !profileSupported
                                      ? `${prov.displayName} does not support ${effectiveProfile}`
                                      : !m.ready
                                        ? "Add API key in Settings"
                                        : m.description ?? m.id
                                  }
                                  onClick={() => {
                                    updateComposerSelection({
                                      providerId: prov.id,
                                      model: m.id,
                                      effort: nextEffort,
                                    });
                                    setPopMenu(null);
                                  }}
                                >
                                  <span style={{ color: "var(--muted)" }}>
                                    <CockpitIcon
                                      name={providerIconName(prov.id)}
                                      size={14}
                                    />
                                  </span>
                                  <span className="nm">
                                    {m.label}
                                    {prov.id === "byok" && !m.ready && (
                                      <>
                                        {" "}
                                        <span className="sub">· no key</span>
                                      </>
                                    )}
                                    {m.source === "fallback" && (
                                      <>
                                        {" "}
                                        <span className="sub">· cached</span>
                                      </>
                                    )}
                                  </span>
                                  {isSelected && (
                                    <span className="ck">
                                      <CockpitIcon name="check" size={13} />
                                    </span>
                                  )}
                                </button>
                              );
                            })}
                          </div>
                        ),
                      )}
                    </div>
                  );
                },
              )}
            </div>
          )}

          {popMenu === "effort" && showEffortPill && (
            <div
              className="pop effort"
              role="menu"
              aria-label="Reasoning effort"
            >
              <button
                type="button"
                className="pi perm-item"
                role="menuitemradio"
                aria-checked={effectiveSelectedEffort === null}
                onClick={() => {
                  updateComposerSelection({ effort: null });
                  setPopMenu(null);
                }}
              >
                <div className="perm-copy">
                  <span className="nm">Default</span>
                  <span className="sub">Use model / provider default effort</span>
                </div>
                {effectiveSelectedEffort === null && (
                  <span className="ck">
                    <CockpitIcon name="check" size={13} />
                  </span>
                )}
              </button>
              {availableEfforts.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className="pi perm-item"
                  role="menuitemradio"
                  aria-checked={effectiveSelectedEffort === opt.value}
                  onClick={() => {
                    updateComposerSelection({ effort: opt.value });
                    setPopMenu(null);
                  }}
                >
                  <div className="perm-copy">
                    <span className="nm">{opt.label}</span>
                    {opt.description && (
                      <span className="sub">{opt.description}</span>
                    )}
                  </div>
                  {effectiveSelectedEffort === opt.value && (
                    <span className="ck">
                      <CockpitIcon name="check" size={13} />
                    </span>
                  )}
                </button>
              ))}
            </div>
          )}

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
                .map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    className="pi perm-item"
                    role="menuitemradio"
                    aria-checked={effectiveApprovalMode === opt.id}
                    onClick={() => {
                      setPopMenu(null);
                      void applyLocalApprovalModeSelection(opt.id);
                    }}
                  >
                    <div className="perm-copy">
                      <span className="nm">{opt.label}</span>
                      <span className="sub">{opt.desc}</span>
                    </div>
                    {effectiveApprovalMode === opt.id && (
                      <span className="ck">
                        <CockpitIcon name="check" size={13} />
                      </span>
                    )}
                  </button>
                ))}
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
                          ...(providerChanged
                            ? { providerId: compatibleProvider, model: null, effort: null }
                            : {}),
                        });
                        markDraftEscalationConfirmed();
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
                              ...(providerChanged
                                ? {
                                    providerId: compatibleProvider,
                                    model: null,
                                    effort: null,
                                  }
                                : {}),
                            });
                            markDraftEscalationConfirmed();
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

        <div className="meta">
          <span>{workspaceName}</span>
          <button
            type="button"
            className="meta-env-btn"
            title="Configure thread environment & local folder access"
            disabled={isRevoked}
            onClick={() => openEnvironmentModal()}
          >
            {folderName ? (
              <>
                <CockpitIcon name="folder" size={12} />
                <span>
                  {folderName}
                  {capabilityLabel ? ` (${capabilityLabel})` : ""}
                </span>
              </>
            ) : (
              <span>Workspace only</span>
            )}
          </button>
          {branchName && (
            <span>
              <CockpitIcon name="branch" size={12} />
              <span className="mono" style={{ fontSize: "11px" }}>
                {branchName}
              </span>
            </span>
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
                        setEnvApprovalMode("standard");
                        setEnvError(null);
                        setRepoInspection(null);
                        setRepoInspectError(null);
                      }}
                    >
                      <strong>Workspace only</strong>
                      <span className="muted">
                        OwnEverything workspace data only, isolated scratch folder
                      </span>
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={envAttachKind === "local-folder"}
                      className={`env-mode-card ${envAttachKind === "local-folder" ? "on" : ""}`}
                      onClick={() => {
                        setEnvAttachKind("local-folder");
                        setEnvError(null);
                        const targetFolder = envFolder || grantedFolders[0] || "";
                        if (targetFolder) {
                          setEnvFolder(targetFolder);
                          void probeFolderForModal(targetFolder);
                        }
                      }}
                    >
                      <strong>Attach folder / repo…</strong>
                      <span className="muted">
                        Scope one granted local folder or Git repository
                      </span>
                    </button>
                  </div>

                  {envAttachKind === "local-folder" && (
                    <>
                      <div
                        className="actions-inline"
                        style={{ justifyContent: "space-between", marginTop: 6 }}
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
                          Grant folder…
                        </button>
                      </div>

                      {repoInspecting && (
                        <div className="muted">Inspecting folder…</div>
                      )}
                      {repoInspectError && (
                        <div className="muted" style={{ color: "var(--danger)" }}>
                          {repoInspectError}
                        </div>
                      )}

                      {repoInspection && (
                        <div
                          className="card"
                          style={{ margin: "4px 0", padding: "10px 12px" }}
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
                                <span className="mono" style={{ fontSize: 12 }}>
                                  {repoInspection.currentBranch ?? "detached"} ·{" "}
                                  {repoInspection.headSha?.slice(0, 7) ?? ""}
                                </span>
                                <span className="badge">
                                  {repoInspection.dirtyFileCount} uncommitted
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
                                      placeholder="oe/<threadId>"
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

                      {supportedApprovalModes.length > 1 && (
                        <label className="field-label">
                          Permission mode
                          <select
                            value={envApprovalMode}
                            onChange={(e) =>
                              setEnvApprovalMode(
                                e.target.value as LocalApprovalMode,
                              )
                            }
                          >
                            {supportedApprovalModes.includes("standard") && (
                              <option value="standard">
                                Standard (ask before edits/commands)
                              </option>
                            )}
                            {supportedApprovalModes.includes("accept-edits") && (
                              <option value="accept-edits">
                                Accept edits (auto-accept contained file edits)
                              </option>
                            )}
                            {supportedApprovalModes.includes("full-access") && (
                              <option value="full-access">
                                Full access (auto-accept edits & local commands)
                              </option>
                            )}
                          </select>
                        </label>
                      )}
                    </>
                  )}

                  {envError && (
                    <div className="muted" style={{ color: "var(--danger)" }}>
                      {envError}
                    </div>
                  )}

                  <div className="acts" style={{ marginTop: 6 }}>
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
                          (!envFolder || repoInspecting))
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
                          err instanceof Error
                            ? err.message
                            : "Failed to enable Full access",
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
                    });
                    setDraftWorktreeConfig({});
                    setDraftFullAccessConfirmed(false);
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
