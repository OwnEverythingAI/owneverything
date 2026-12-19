import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ALLOWED_ATTACHMENT_MIME_TYPES,
  MAX_ATTACHMENTS_PER_TURN,
  MAX_ATTACHMENT_BYTES,
  inferAttachmentMimeType,
  type StreamingDeltaState,
} from "../store/cockpitStore.ts";
import {
  getCapabilityBadgeLabel,
  hasCodePanelCapability,
  hasFolderGrant,
  type CapabilityProfile,
  type DriverCapabilities,
  type DriverHealth,
  type DriverModelOption,
  type EnvironmentKind,
  type GitRepoInspection,
  type OperationState,
  type QueuedInput,
  type ThreadAttachment,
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

export interface ThreadCanvasProps {
  readonly workspaceName: string;
  readonly workspaceId: string;
  readonly thread: ThreadSummary | null;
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
  readonly onSendTurn: (
    text: string,
    providerId?: string,
    attachments?: readonly ThreadAttachment[],
    model?: string,
  ) => Promise<void>;
  readonly onEnqueueFollowUp: (
    text: string,
    attachments?: readonly ThreadAttachment[],
    modelOverride?: string,
  ) => Promise<void>;
  readonly onAddGrantedFolder: () => Promise<string | null>;
  readonly onInspectGitRepo: (folderPath: string) => Promise<GitRepoInspection>;
  readonly onUpdateThreadEnvironment: (params: {
    readonly capabilityProfile: CapabilityProfile;
    readonly environmentKind: EnvironmentKind;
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
  readonly calls: readonly {
    readonly id?: string;
    readonly name: string;
    readonly inputSummary?: string;
    readonly outputSummary?: string;
    readonly status?: string;
    readonly riskTier?: string;
  }[];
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
  thread,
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
  grantedFolders,
  operationsByKey,
  onToggleContextRail,
  onCreateThread,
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
  const [composerValue, setComposerValue] = useState(draftText);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(
    effectiveThreadProviderId ?? providers[0]?.id ?? "codex",
  );
  const [selectedModel, setSelectedModel] = useState<string | null>(
    thread?.model ?? null,
  );
  const [loadingBlobId, setLoadingBlobId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [popMenu, setPopMenu] = useState<"model" | "attach" | null>(null);
  const [envModalOpen, setEnvModalOpen] = useState(false);
  const [envProfile, setEnvProfile] = useState<CapabilityProfile>("business");
  const [envFolder, setEnvFolder] = useState<string>("");
  const [envUseWorktree, setEnvUseWorktree] = useState<boolean>(true);
  const [envBranchName, setEnvBranchName] = useState<string>("");
  const [envBaseRef, setEnvBaseRef] = useState<string>("HEAD");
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
  const [dragActive, setDragActive] = useState(false);
  const chatRef = useRef<HTMLDivElement | null>(null);
  const compRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const restoredThreadRef = useRef<string | null>(null);
  const prevThreadIdRef = useRef<string | undefined>(thread?.id);
  const wasNearBottomRef = useRef<boolean>(true);
  const suppressScrollRef = useRef<boolean>(false);

  useEffect(() => {
    const prevId = prevThreadIdRef.current;
    prevThreadIdRef.current = thread?.id;
    if (prevId === undefined && thread?.id !== undefined && draftText === "") {
      return;
    }
    setComposerValue(draftText);
  }, [thread?.id, draftText]);

  useEffect(() => {
    setAttachError(null);
    restoredThreadRef.current = null;
    wasNearBottomRef.current = true;
  }, [thread?.id]);

  useEffect(() => {
    if (effectiveThreadProviderId) {
      setSelectedProviderId(effectiveThreadProviderId);
    }
    setSelectedModel(thread?.model ?? null);
  }, [thread?.id, effectiveThreadProviderId, thread?.model]);

  useEffect(() => {
    if (effectiveThreadProviderId) return;
    const firstAvailable = providers.find(
      (p) => providerHealthById[p.id]?.available !== false,
    );
    const preferredId = firstAvailable?.id ?? providers[0]?.id;
    if (preferredId) {
      setSelectedProviderId((prev) => prev || preferredId);
    }
  }, [thread?.id, effectiveThreadProviderId, providers, providerHealthById]);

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

  const activeProvider =
    providers.find((p) => p.id === selectedProviderId) ??
    providers[0] ?? {
      id: selectedProviderId || "codex",
      displayName: selectedProviderId || "Codex",
      supportedProfiles: ["business"] as const,
      streaming: true,
      durableResume: true,
      cooperativeInterrupt: true,
      steerWhileRunning: false,
      compaction: false,
      supportsMcpHttp: true,
    };

  const activeProviderHealth = providerHealthById[activeProvider.id];

  const isRunning = thread?.status === "running";
  const isRevoked = Boolean(principalMismatchError);
  const isTurnBusy =
    submitting ||
    (thread
      ? (operationsByKey[`thread:send:${thread.id}`]?.busy ?? false) ||
        (operationsByKey[`queue:${thread.id}`]?.busy ?? false)
      : (operationsByKey[`thread:create:${workspaceId}`]?.busy ?? false));
  const sendError = thread
    ? operationsByKey[`thread:send:${thread.id}`]?.error
    : null;

  const uncertainExecutions = toolExecutions.filter(
    (te) => te.status === "unknown_outcome",
  );
  const hasUnknownOutcome =
    thread?.status === "unknown_outcome" ||
    uncertainExecutions.length > 0 ||
    turns.some((t) => t.status === "unknown_outcome");

  const orderedTurns = [...turns].sort((a, b) => a.turnSeq - b.turnSeq);
  let latestFailedTurn: ThreadTurn | null = null;
  for (let i = orderedTurns.length - 1; i >= 0; i -= 1) {
    const t = orderedTurns[i];
    if (!t) continue;
    if (t.status !== "failed") break;
    latestFailedTurn = t;
    break;
  }
  const activeRateLimit: ThreadRateLimitState | null =
    rateLimitState ??
    (latestFailedTurn &&
    (latestFailedTurn.errorCode === "RATE_LIMITED" ||
      latestFailedTurn.rateLimitResetAt)
      ? {
          errorCode: latestFailedTurn.errorCode ?? "RATE_LIMITED",
          errorMessage:
            latestFailedTurn.errorMessage ?? "Provider rate limit reached",
          rateLimitResetAt: latestFailedTurn.rateLimitResetAt,
        }
      : null);
  const isFailedRateLimit = Boolean(
    latestFailedTurn &&
      activeRateLimit &&
      (latestFailedTurn.errorCode === "RATE_LIMITED" ||
        latestFailedTurn.rateLimitResetAt !== null),
  );
  const formattedResetTime = formatResetTimestamp(
    activeRateLimit?.rateLimitResetAt,
  );

  const activeQueued = queuedInputs.filter((q) => q.status === "queued");
  const attachmentSaveBusy = thread
    ? (operationsByKey[`attachment:save:${thread.id}`]?.busy ?? false)
    : false;
  const alternateHealthyProvider =
    providers.find(
      (p) =>
        p.id !== activeProvider.id &&
        providerHealthById[p.id]?.available !== false,
    ) ?? null;
  const firstUnreadIdx =
    unreadCutoffSeq !== null
      ? messages.findIndex((m) => {
          if (typeof m.eventSeq === "number") {
            return m.eventSeq > unreadCutoffSeq;
          }
          if (m.turnId) {
            const turnIdx = turns.findIndex((t) => t.id === m.turnId);
            if (turnIdx >= 0) {
              const lastReadTurnId = [...messages]
                .reverse()
                .find(
                  (prev) =>
                    typeof prev.eventSeq === "number" &&
                    prev.eventSeq <= unreadCutoffSeq,
                )?.turnId;
              if (lastReadTurnId) {
                const readTurnIdx = turns.findIndex(
                  (t) => t.id === lastReadTurnId,
                );
                if (readTurnIdx >= 0) return turnIdx > readTurnIdx;
              }
            }
          }
          return false;
        })
      : -1;

  const coveredToolCallIds = new Set<string>();
  for (const m of messages) {
    for (const tc of m.content.toolCalls ?? []) {
      if (tc.id) coveredToolCallIds.add(tc.id);
    }
  }
  const unrenderedToolCalls = toolCalls.filter(
    (tc) => !coveredToolCallIds.has(tc.toolCallId),
  );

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
    let currentCount = stagedAttachments.length;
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

  async function handleSubmit() {
    if (submittingRef.current || isTurnBusy || isRevoked) return;
    const rawValue = composerValue;
    const text = rawValue.trim();
    if (!text) return;
    submittingRef.current = true;
    setSubmitting(true);
    setAttachError(null);
    wasNearBottomRef.current = true;
    const attachmentsToSend =
      stagedAttachments.length > 0 ? stagedAttachments : undefined;
    try {
      if (!thread) {
        await onCreateThread({
          providerId: activeProvider.id,
          ...(selectedModel ? { model: selectedModel } : {}),
          initialText: text,
          ...(attachmentsToSend ? { attachments: attachmentsToSend } : {}),
        });
      } else if (isRunning || thread.status === "waiting_interaction") {
        await onEnqueueFollowUp(
          text,
          attachmentsToSend,
          selectedModel ?? undefined,
        );
      } else {
        await onSendTurn(
          text,
          activeProvider.id,
          attachmentsToSend,
          selectedModel ?? undefined,
        );
      }
      setComposerValue((cur) => (cur === rawValue ? "" : cur));
    } catch {
      setComposerValue((prev) => (prev ? prev : rawValue));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  const effectiveProfile: CapabilityProfile =
    thread?.executionPolicy.capabilityProfile ?? "business";
  const hasGrantedFolder = hasFolderGrant(thread);
  const showCodeMetadata = hasCodePanelCapability(thread);
  const rawFolderPath =
    (hasGrantedFolder || showCodeMetadata) &&
    typeof thread?.environmentConfig["repoDir"] === "string"
      ? thread.environmentConfig["repoDir"]
      : (hasGrantedFolder || showCodeMetadata) &&
          typeof thread?.environmentConfig["folderPath"] === "string"
        ? thread.environmentConfig["folderPath"]
        : (hasGrantedFolder || showCodeMetadata) &&
            typeof thread?.environmentConfig["cwd"] === "string"
          ? thread.environmentConfig["cwd"]
          : null;
  const folderName = rawFolderPath
    ? rawFolderPath.split("/").filter(Boolean).pop() ?? rawFolderPath
    : null;
  const capabilityLabel = thread
    ? getCapabilityBadgeLabel(thread.executionPolicy.capabilityProfile)
    : null;

  const branchName = showCodeMetadata
    ? typeof thread?.environmentConfig["branchName"] === "string"
      ? thread.environmentConfig["branchName"]
      : typeof thread?.environmentConfig["branch"] === "string"
        ? thread.environmentConfig["branch"]
        : null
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

  const activeModelOption: DriverModelOption | null =
    (selectedModel
      ? activeProvider.models?.find((m) => m.id === selectedModel)
      : null) ?? null;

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

  function openEnvironmentModal(presetProfile?: CapabilityProfile) {
    const initialProfile =
      presetProfile ?? thread?.executionPolicy.capabilityProfile ?? "business";
    const initialFolder =
      (typeof thread?.environmentConfig["repoDir"] === "string"
        ? thread.environmentConfig["repoDir"]
        : typeof thread?.environmentConfig["folderPath"] === "string"
          ? thread.environmentConfig["folderPath"]
          : typeof thread?.environmentConfig["cwd"] === "string"
            ? thread.environmentConfig["cwd"]
            : grantedFolders[0]) ?? "";
    setEnvProfile(initialProfile);
    setEnvFolder(initialFolder);
    setEnvUseWorktree(
      thread?.environmentKind === "git-worktree" ||
        initialProfile === "code-execution",
    );
    setEnvBranchName("");
    setEnvBaseRef("HEAD");
    setPendingEscalationConfirm(false);
    setEnvError(null);
    setEnvModalOpen(true);
    if (initialFolder && initialProfile === "code-execution") {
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
        if (envProfile === "business") {
          setEnvProfile("folder-read");
        }
        if (envProfile === "code-execution") {
          void probeFolderForModal(picked);
        } else {
          setRepoInspection(null);
          setRepoInspectError(null);
        }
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
    environmentConfig: Record<string, unknown>;
  } {
    if (envProfile === "business") {
      return {
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        environmentConfig: {},
      };
    }
    if (
      envProfile === "code-execution" &&
      envUseWorktree &&
      repoInspection?.isGitRepo
    ) {
      return {
        capabilityProfile: "code-execution",
        environmentKind: "git-worktree",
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
      capabilityProfile: envProfile,
      environmentKind: "granted-folder",
      environmentConfig: {
        cwd: envFolder,
        folderPath: envFolder,
      },
    };
  }

  function requiresEscalationConfirmation(): boolean {
    if (!thread) return false;
    const curRank = PROFILE_RANK[thread.executionPolicy.capabilityProfile];
    const nextRank = PROFILE_RANK[envProfile];
    if (nextRank > curRank) return true;
    if (envProfile !== "business") {
      const curFolder =
        typeof thread.environmentConfig["repoDir"] === "string"
          ? thread.environmentConfig["repoDir"]
          : typeof thread.environmentConfig["cwd"] === "string"
            ? thread.environmentConfig["cwd"]
            : "";
      if (envFolder && envFolder !== curFolder) return true;
      const nextKind = computeEnvironmentSelection().environmentKind;
      if (nextKind !== thread.environmentKind) return true;
    }
    return false;
  }

  async function submitEnvironmentModal(confirmed = false) {
    setEnvError(null);
    if (envProfile !== "business" && !envFolder) {
      setEnvError("Select or grant a local folder first.");
      return;
    }
    const selection = computeEnvironmentSelection();

    if (!thread) {
      setEnvBusy(true);
      try {
        const chosenProviderId = resolveProviderForProfile(
          selection.capabilityProfile,
        );
        const includeModel =
          chosenProviderId === activeProvider.id ? selectedModel : null;
        await onCreateThread({
          capabilityProfile: selection.capabilityProfile,
          environmentKind: selection.environmentKind,
          environmentConfig: selection.environmentConfig,
          providerId: chosenProviderId,
          ...(includeModel ? { model: includeModel } : {}),
        });
        setEnvModalOpen(false);
      } catch (err) {
        setEnvError(
          err instanceof Error ? err.message : "Failed to create thread",
        );
      } finally {
        setEnvBusy(false);
      }
      return;
    }

    const needsConfirm = requiresEscalationConfirmation();
    if (needsConfirm && !confirmed) {
      setPendingEscalationConfirm(true);
      return;
    }

    setEnvBusy(true);
    try {
      await onUpdateThreadEnvironment({
        capabilityProfile: selection.capabilityProfile,
        environmentKind: selection.environmentKind,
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

      {!thread ||
      (messages.length === 0 &&
        turns.length === 0 &&
        !isRunning &&
        !streamingDelta &&
        interactions.length === 0 &&
        toolCalls.length === 0 &&
        toolExecutions.length === 0 &&
        !hasUnknownOutcome &&
        !activeRateLimit &&
        !sendError &&
        !principalMismatchError) ? (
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

          {(thread.originKind === "automation" ||
            thread.originKind === "schedule" ||
            thread.originKind === "agent_run" ||
            (thread.originKind !== "user" && thread.originRef)) && (
            <div className="origin">
              <span>
                {thread.originKind === "agent_run"
                  ? `Started by agent run${thread.originRef ? ` · ${thread.originRef}` : ""}`
                  : `Started by automation · ${thread.originRef ?? "Scheduled run"}`}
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
          )}

          {messages.map((msg, msgIdx) => {
            const dividerNode =
              msgIdx === firstUnreadIdx ? (
                <div
                  key={`unread-divider-${msg.id}`}
                  className="unread-divider"
                  role="separator"
                  aria-label="New messages"
                >
                  <span>New messages</span>
                </div>
              ) : null;

            if (msg.role === "user") {
              return (
                <div key={msg.id}>
                  {dividerNode}
                  <div className="u">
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
                </div>
              );
            }

            if (msg.role === "tool_summary") {
              return (
                <div key={msg.id}>
                  {dividerNode}
                  <ToolStepsRow
                    calls={
                      msg.content.toolCalls ?? [
                        {
                          name: "tool",
                          outputSummary:
                            msg.content.preview ?? msg.content.text ?? "",
                        },
                      ]
                    }
                  />
                </div>
              );
            }

            const matchingDelta =
              streamingDelta &&
              !msg.finalized &&
              msg.id === streamingDelta.messageId
                ? streamingDelta
                : null;
            const mergedReasoning = matchingDelta
              ? `${msg.content.reasoning ?? ""}${matchingDelta.reasoningText}`
              : (msg.content.reasoning ?? "");
            const mergedText = matchingDelta
              ? `${msg.content.text ?? msg.content.preview ?? ""}${matchingDelta.answerText}`
              : (msg.content.text ?? msg.content.preview ?? "");

            return (
              <div key={msg.id}>
                {dividerNode}
                <div className="a">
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
                  {msg.content.toolCalls && msg.content.toolCalls.length > 0 && (
                    <ToolStepsRow calls={msg.content.toolCalls} />
                  )}
                  {mergedText ? (
                    <SafeMarkdown
                      text={mergedText}
                      onOpenExternalUrl={onOpenExternalUrl}
                    />
                  ) : matchingDelta && isRunning ? (
                    <div className="stream">
                      <span className="spin" aria-hidden="true" />
                      Starting / Working in {workspaceName}...
                    </div>
                  ) : null}
                  {(msg.content.truncated || msg.content.reasoningTruncated) && (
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
              </div>
            );
          })}

          {unrenderedToolCalls.length > 0 && (
            <ToolStepsRow
              calls={unrenderedToolCalls.map((tc) => {
                const inputPairs = formatInputSummary(tc.inputSummary);
                const inputStr =
                  inputPairs.length > 0
                    ? inputPairs.map(([k, v]) => `${k}=${v}`).join(", ")
                    : undefined;
                const outputStr = tc.error ?? tc.output;
                return {
                  id: tc.toolCallId,
                  name: tc.canonicalAction ?? tc.toolName,
                  ...(inputStr ? { inputSummary: inputStr } : {}),
                  ...(outputStr ? { outputSummary: outputStr } : {}),
                  status: tc.status,
                  ...(tc.riskTier ? { riskTier: tc.riskTier } : {}),
                };
              })}
            />
          )}

          {toolExecutions.length > 0 &&
            unrenderedToolCalls.length === 0 &&
            messages.every(
              (m) => m.role !== "tool_summary" && !m.content.toolCalls?.length,
            ) && (
              <ToolStepsRow
                calls={toolExecutions.map((te) => ({
                  id: te.id,
                  name: te.canonicalAction,
                  status: te.status,
                  riskTier: te.riskTier,
                }))}
              />
            )}

          {(() => {
            const streamingMergedIntoMessage =
              streamingDelta !== null &&
              messages.some(
                (m) => !m.finalized && m.id === streamingDelta.messageId,
              );
            if (streamingMergedIntoMessage) {
              return null;
            }
            if (
              streamingDelta &&
              (streamingDelta.reasoningText || streamingDelta.answerText)
            ) {
              return (
                <div className="a">
                  {streamingDelta.reasoningText && (
                    <details className="reasoning-block" open>
                      <summary>Thinking</summary>
                      <div className="reasoning-body">
                        <SafeMarkdown
                          text={streamingDelta.reasoningText}
                          onOpenExternalUrl={onOpenExternalUrl}
                        />
                      </div>
                    </details>
                  )}
                  {streamingDelta.answerText ? (
                    <SafeMarkdown
                      text={streamingDelta.answerText}
                      onOpenExternalUrl={onOpenExternalUrl}
                    />
                  ) : isRunning ? (
                    <div className="stream">
                      <span className="spin" aria-hidden="true" />
                      Starting / Working in {workspaceName}...
                    </div>
                  ) : null}
                </div>
              );
            }
            if (isRunning) {
              return (
                <div className="stream">
                  <span className="spin" aria-hidden="true" />
                  Starting / Working in {workspaceName}...
                </div>
              );
            }
            return null;
          })()}

          {interactions.map((ix) => {
            const opState = operationsByKey[`interaction:${ix.id}`];
            return (
              <InteractionCard
                key={ix.id}
                interaction={ix}
                disabled={isRevoked}
                {...(opState ? { opState } : {})}
                onResolve={onResolveInteraction}
              />
            );
          })}

          {hasUnknownOutcome && (
            <div className="card recovery-card" role="alert">
              <div className="lab">
                <span>Crash recovery · uncertain outcome</span>
              </div>
              <div className="ct">
                An external action may have completed before interruption
              </div>
              <p className="muted" style={{ marginBottom: 8 }}>
                OwnEverything never automatically repeats unverified mutations.
                Inspect the affected workspace records before taking any action.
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
              {records.length > 0 && (
                <div className="acts" style={{ marginTop: 10 }}>
                  {records.map((rec) => (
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
          )}

          {latestFailedTurn && !isFailedRateLimit && (
            <div className="card recovery-card" role="alert">
              <div className="lab">
                <span>
                  Turn failed
                  {latestFailedTurn.errorCode
                    ? ` (${latestFailedTurn.errorCode})`
                    : ""}
                </span>
              </div>
              <div className="ct">
                {latestFailedTurn.errorMessage ??
                  "The turn failed before completing."}
              </div>
            </div>
          )}

          {activeRateLimit &&
            (activeRateLimit.status === "allowed_warning" ? (
              <div className="card ratelimit-warning-card" role="status">
                <div className="lab">
                  <span>
                    Approaching usage limit
                    {activeRateLimit.limitLabel
                      ? ` · ${activeRateLimit.limitLabel}`
                      : ""}
                  </span>
                </div>
                <div className="ct">{activeRateLimit.errorMessage}</div>
                <div className="muted">
                  {typeof activeRateLimit.utilization === "number"
                    ? `${Math.round(activeRateLimit.utilization * 100)}% used`
                    : null}
                  {typeof activeRateLimit.utilization === "number" &&
                  formattedResetTime
                    ? " · "
                    : null}
                  {formattedResetTime
                    ? `Resets at ${formattedResetTime}`
                    : null}
                </div>
              </div>
            ) : (
              <div className="card ratelimit-card" role="alert">
                <div className="lab">
                  <span>Provider rate limit ({activeRateLimit.errorCode})</span>
                </div>
                <div className="ct">{activeRateLimit.errorMessage}</div>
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
                        setSelectedProviderId(alternateHealthyProvider.id)
                      }
                    >
                      Switch provider ({alternateHealthyProvider.displayName})
                    </button>
                  </div>
                )}
              </div>
            ))}

          {principalMismatchError && (
            <div className="card recovery-card" role="alert">
              <div className="lab">
                <span>Principal mismatch (PRINCIPAL_MISMATCH)</span>
              </div>
              <div className="ct">
                This thread is bound to a different workspace credential
              </div>
              <p className="muted" style={{ marginBottom: 0 }}>
                {principalMismatchError}
              </p>
            </div>
          )}

          {records.length > 0 && (
            <div className="meta-refs">
              {records.map((rec) => (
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
          )}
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

        {(sendError || attachError) && (
          <div
            className="muted"
            style={{ color: "var(--danger)", marginBottom: 6 }}
            role="alert"
          >
            {attachError ?? sendError}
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
          {stagedAttachments.length > 0 && (
            <div className="staged-atts" aria-label="Staged attachments">
              {stagedAttachments.map((att) => {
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
                : stagedAttachments.length > 0
                  ? `Add a message about ${stagedAttachments.length === 1 ? "this attachment" : "these attachments"}...`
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
                  : activeProvider.displayName}
              </span>
              {activeProviderHealth && !activeProviderHealth.available && (
                <span className="prov-warn">Unavailable</span>
              )}
              <CockpitIcon name="chev" size={12} />
            </button>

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
                (prov) => {
                  const health = providerHealthById[prov.id];
                  const unavailable = health && !health.available;
                  const profileSupported =
                    prov.supportedProfiles.includes(effectiveProfile);
                  const hasModels = Boolean(prov.models && prov.models.length > 0);
                  if (hasModels && prov.models) {
                    const grouped = new Map<string, DriverModelOption[]>();
                    for (const m of prov.models) {
                      const list = grouped.get(m.provider) ?? [];
                      list.push(m);
                      grouped.set(m.provider, list);
                    }
                    return (
                      <div key={prov.id}>
                        <div className="pdiv" />
                        <div className="shead" style={{ padding: "4px 10px" }}>
                          {prov.displayName}
                          {!profileSupported
                            ? " · workspace-only threads"
                            : unavailable
                              ? " · add key in Settings"
                              : ""}
                        </div>
                        {Array.from(grouped.entries()).map(([groupName, models]) => (
                          <div key={`${prov.id}:${groupName}`}>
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
                            {models.map((m) => {
                              const disabled = !profileSupported || !m.ready;
                              const isSelected =
                                activeProvider.id === prov.id &&
                                selectedModel === m.id;
                              return (
                                <button
                                  key={m.id}
                                  type="button"
                                  className="pi"
                                  role="menuitem"
                                  disabled={disabled}
                                  title={
                                    !profileSupported
                                      ? `${prov.displayName} only supports workspace-only threads`
                                      : !m.ready
                                        ? "Add API key in Settings"
                                        : m.id
                                  }
                                  onClick={() => {
                                    setSelectedProviderId(prov.id);
                                    setSelectedModel(m.id);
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
                                    {!m.ready && (
                                      <>
                                        {" "}
                                        <span className="sub">· no key</span>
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
                        ))}
                      </div>
                    );
                  }
                  return (
                    <button
                      key={prov.id}
                      type="button"
                      className="pi"
                      role="menuitem"
                      disabled={!profileSupported}
                      title={
                        !profileSupported
                          ? `${prov.displayName} does not support ${effectiveProfile}`
                          : health?.error ??
                            health?.version ??
                            `Capabilities: ${prov.supportedProfiles.join(", ")}`
                      }
                      onClick={() => {
                        setSelectedProviderId(prov.id);
                        setSelectedModel(null);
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
                        {prov.displayName}
                        {!profileSupported ? (
                          <>
                            {" "}
                            <span className="sub">· unsupported</span>
                          </>
                        ) : unavailable ? (
                          <>
                            {" "}
                            <span className="sub">· unavailable</span>
                          </>
                        ) : health?.version ? (
                          <>
                            {" "}
                            <span className="sub">· ready</span>
                          </>
                        ) : null}
                      </span>
                      {prov.id === activeProvider.id && !selectedModel && (
                        <span className="ck">
                          <CockpitIcon name="check" size={13} />
                        </span>
                      )}
                    </button>
                  );
                },
              )}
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
                      openEnvironmentModal("folder-read");
                      setEnvFolder(picked);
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
                          void onCreateThread({
                            capabilityProfile: "folder-read",
                            environmentKind: "granted-folder",
                            environmentConfig: {
                              cwd: folder,
                              folderPath: folder,
                            },
                            providerId: resolveProviderForProfile("folder-read"),
                          });
                        }}
                      >
                        <span style={{ color: "var(--muted)" }}>
                          <CockpitIcon name="folder" size={14} />
                        </span>
                        <span className="nm">
                          {shortName} (read-only)
                        </span>
                      </button>
                      <button
                        type="button"
                        className="pi"
                        role="menuitem"
                        onClick={() => {
                          setPopMenu(null);
                          openEnvironmentModal("code-execution");
                          setEnvFolder(folder);
                          void probeFolderForModal(folder);
                        }}
                      >
                        <span style={{ color: "var(--muted)" }}>
                          <CockpitIcon name="branch" size={14} />
                        </span>
                        <span className="nm">
                          Code &amp; Worktree · {shortName}…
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
                      ({computeEnvironmentSelection().environmentKind})
                    </div>
                    <p className="muted" style={{ marginBottom: 0 }}>
                      Changing capabilities or folders closes the current model
                      session and starts a fresh session with your conversation
                      summary so lower-privilege sessions never carry over.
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
                  <div className="env-modes" role="radiogroup" aria-label="Capability mode">
                    {(
                      [
                        {
                          id: "business",
                          title: "Workspace only",
                          desc: "Business data only, isolated scratch folder",
                        },
                        {
                          id: "folder-read",
                          title: "Folder read",
                          desc: "Read-only access to one granted local folder",
                        },
                        {
                          id: "folder-write",
                          title: "Folder write",
                          desc: "Read & edit files inside one granted folder",
                        },
                        {
                          id: "code-execution",
                          title: "Code & Worktree",
                          desc: "Git diff inspector, isolated worktree & scoped commands",
                        },
                      ] as const
                    ).map((mode) => (
                      <button
                        key={mode.id}
                        type="button"
                        role="radio"
                        aria-checked={envProfile === mode.id}
                        className={`env-mode-card ${envProfile === mode.id ? "on" : ""}`}
                        onClick={() => {
                          setEnvProfile(mode.id);
                          setEnvError(null);
                          if (mode.id === "code-execution" && envFolder) {
                            void probeFolderForModal(envFolder);
                          } else {
                            setRepoInspection(null);
                            setRepoInspectError(null);
                          }
                        }}
                      >
                        <strong>{mode.title}</strong>
                        <span className="muted">{mode.desc}</span>
                      </button>
                    ))}
                  </div>

                  {envProfile !== "business" && (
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
                              if (envProfile === "code-execution" && next) {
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

                      {envProfile === "code-execution" && repoInspection && (
                        <div className="card" style={{ margin: "4px 0", padding: "10px 12px" }}>
                          {!repoInspection.isGitRepo ? (
                            <div className="muted" style={{ color: "var(--warn)" }}>
                              Selected folder is not inside a Git repository. You
                              can still run directly in the granted folder without
                              a worktree.
                            </div>
                          ) : (
                            <div className="row-list">
                              <div className="actions-inline" style={{ justifyContent: "space-between" }}>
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
                                <span>
                                  Create isolated git worktree (recommended)
                                </span>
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
                        (envProfile !== "business" && !envFolder) ||
                        (envProfile === "code-execution" && repoInspecting)
                      }
                      onClick={() => void submitEnvironmentModal(false)}
                    >
                      {envBusy
                        ? "Saving..."
                        : thread
                          ? "Apply environment"
                          : "Create thread"}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
    </section>
  );
}
