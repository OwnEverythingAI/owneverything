import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  getCapabilityBadgeLabel,
  hasCodePanelCapability,
  hasFolderGrant,
  type CapabilityProfile,
  type DriverCapabilities,
  type DriverHealth,
  type EnvironmentKind,
  type OperationState,
  type QueuedInput,
  type ThreadInteraction,
  type ThreadMessage,
  type ThreadRateLimitState,
  type ThreadRecord,
  type ThreadSummary,
  type ThreadTurn,
  type ToolExecution,
} from "../types.ts";
import type { StreamingDeltaState } from "../store/cockpitStore.ts";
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
  readonly rateLimitState: ThreadRateLimitState | null;
  readonly principalMismatchError: string | null;
  readonly draftText: string;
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
    initialText?: string;
  }) => Promise<void>;
  readonly onSendTurn: (text: string, providerId?: string) => Promise<void>;
  readonly onEnqueueFollowUp: (text: string) => Promise<void>;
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
  readonly onOpenExternalUrl: (url: string) => void;
  readonly onOpenRecord: (record: ThreadRecord) => void;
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
  onResolve,
}: {
  readonly interaction: ThreadInteraction;
  readonly opState?: OperationState;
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

  const commandPreview =
    typeof payload["command"] === "string"
      ? payload["command"]
      : typeof payload["commandPreview"] === "string"
        ? payload["commandPreview"]
        : null;
  const previewText =
    typeof payload["preview"] === "string" ? payload["preview"] : null;

  const kvRows: Array<[string, string]> = [];
  if (typeof payload["canonicalAction"] === "string") {
    kvRows.push(["Action", payload["canonicalAction"]]);
  }
  if (typeof payload["viaTool"] === "string") {
    kvRows.push(["Via tool", payload["viaTool"]]);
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

  const inputSummaryRows = formatInputSummary(payload["inputSummary"]);
  const busy = opState?.busy ?? false;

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
              <dd className={k === "Action" || k === "Via tool" || k === "Retry key" ? "mono" : undefined}>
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
  thread,
  messages,
  turns,
  streamingDelta,
  interactions,
  queuedInputs,
  records,
  toolExecutions,
  rateLimitState,
  principalMismatchError,
  draftText,
  contextRailOpen,
  providers,
  providerHealthById,
  grantedFolders,
  operationsByKey,
  onToggleContextRail,
  onCreateThread,
  onSendTurn,
  onEnqueueFollowUp,
  onEditQueuedInput,
  onReorderQueuedInput,
  onCancelQueuedInput,
  onInterruptTurn,
  onResolveInteraction,
  onDraftChange,
  onOpenExternalUrl,
  onOpenRecord,
}: ThreadCanvasProps) {
  const [composerValue, setComposerValue] = useState(draftText);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(
    thread?.providerId ?? providers[0]?.id ?? "codex",
  );
  const [popMenu, setPopMenu] = useState<"model" | "attach" | null>(null);
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState<string>("");
  const chatRef = useRef<HTMLDivElement | null>(null);
  const compRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setComposerValue(draftText);
  }, [thread?.id, draftText]);

  useEffect(() => {
    const firstAvailable = providers.find(
      (p) => providerHealthById[p.id]?.available !== false,
    );
    const preferredId = firstAvailable?.id ?? providers[0]?.id;
    if (thread?.providerId) {
      setSelectedProviderId(thread.providerId);
    } else if (preferredId) {
      setSelectedProviderId((prev) => prev || preferredId);
    }
  }, [thread?.id, thread?.providerId, providers, providerHealthById]);

  useEffect(() => {
    if (chatRef.current) {
      chatRef.current.scrollTop = chatRef.current.scrollHeight;
    }
  }, [thread?.id, messages.length, streamingDelta?.text, interactions.length]);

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

  const isRunning =
    thread?.status === "running" || thread?.status === "accepted";
  const isTurnBusy = thread
    ? (operationsByKey[`thread:send:${thread.id}`]?.busy ?? false)
    : false;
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

  const latestFailedTurn = [...turns]
    .reverse()
    .find((t) => t.status === "failed");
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
  const formattedResetTime = formatResetTimestamp(
    activeRateLimit?.rateLimitResetAt,
  );

  const activeQueued = queuedInputs.filter((q) => q.status === "queued");

  async function handleSubmit() {
    const text = composerValue.trim();
    if (!text) return;
    setComposerValue("");
    if (!thread) {
      await onCreateThread({
        providerId: activeProvider.id,
        initialText: text,
      });
      return;
    }
    if (isRunning || thread.status === "waiting_interaction") {
      await onEnqueueFollowUp(text);
    } else {
      await onSendTurn(text, activeProvider.id);
    }
  }

  const hasGrantedFolder = hasFolderGrant(thread);
  const rawFolderPath =
    hasGrantedFolder &&
    typeof thread?.environmentConfig["folderPath"] === "string"
      ? thread.environmentConfig["folderPath"]
      : hasGrantedFolder &&
          typeof thread?.environmentConfig["cwd"] === "string"
        ? thread.environmentConfig["cwd"]
        : null;
  const folderName = rawFolderPath
    ? rawFolderPath.split("/").filter(Boolean).pop() ?? rawFolderPath
    : null;
  const capabilityLabel = thread
    ? getCapabilityBadgeLabel(thread.executionPolicy.capabilityProfile)
    : null;

  const showCodeMetadata = hasCodePanelCapability(thread);
  const branchName =
    showCodeMetadata && typeof thread?.environmentConfig["branch"] === "string"
      ? thread.environmentConfig["branch"]
      : null;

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
        !streamingDelta &&
        interactions.length === 0 &&
        !hasUnknownOutcome &&
        !activeRateLimit) ? (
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
        <div className="chat" ref={chatRef}>
          {thread.originKind !== "user" && thread.originRef && (
            <div className="origin">
              Started by the automation {thread.originRef}
            </div>
          )}

          {messages.map((msg) => {
            if (msg.role === "user") {
              return (
                <div key={msg.id} className="u">
                  {msg.attachments.length > 0 && (
                    <div className="att">
                      <CockpitIcon name="clip" size={12} />
                      {msg.attachments.map((a) => a.name).join(", ")}
                    </div>
                  )}
                  <div className="bub">{msg.content.text ?? ""}</div>
                </div>
              );
            }

            if (msg.role === "tool_summary") {
              return (
                <ToolStepsRow
                  key={msg.id}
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
              );
            }

            return (
              <div key={msg.id} className="a">
                {msg.content.toolCalls && msg.content.toolCalls.length > 0 && (
                  <ToolStepsRow calls={msg.content.toolCalls} />
                )}
                <SafeMarkdown
                  text={msg.content.text ?? msg.content.preview ?? ""}
                  onOpenExternalUrl={onOpenExternalUrl}
                />
                {msg.content.truncated && (
                  <div className="muted" style={{ marginTop: 4 }}>
                    Output truncated ({msg.content.byteLen ?? 0} bytes stored on
                    disk)
                  </div>
                )}
              </div>
            );
          })}

          {toolExecutions.length > 0 &&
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

          {streamingDelta && streamingDelta.text ? (
            <div className="a">
              <SafeMarkdown
                text={streamingDelta.text}
                onOpenExternalUrl={onOpenExternalUrl}
              />
            </div>
          ) : isRunning ? (
            <div className="stream">
              <span className="spin" aria-hidden="true" />
              Working in {workspaceName}...
            </div>
          ) : null}

          {interactions.map((ix) => {
            const opState = operationsByKey[`interaction:${ix.id}`];
            return (
              <InteractionCard
                key={ix.id}
                interaction={ix}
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
                Check the workspace records below before retrying.
              </p>
              {uncertainExecutions.length > 0 && (
                <dl className="kv">
                  {uncertainExecutions.map((te) => (
                    <div key={te.id} style={{ display: "contents" }}>
                      <dt className="mono">{te.canonicalAction}</dt>
                      <dd className="mono">
                        {te.viaTool} · retryKey {te.retryKey}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </div>
          )}

          {activeRateLimit && (
            <div className="card ratelimit-card" role="status">
              <div className="lab">
                <span>Provider rate limit ({activeRateLimit.errorCode})</span>
              </div>
              <div className="ct">{activeRateLimit.errorMessage}</div>
              {formattedResetTime && (
                <div className="muted">
                  Resets at <strong>{formattedResetTime}</strong>
                </div>
              )}
            </div>
          )}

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
                  key={`${rec.module}:${rec.entity}:${rec.recordId}`}
                  type="button"
                  className="ref"
                  onClick={() => onOpenRecord(rec)}
                >
                  {rec.label}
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

        {sendError && (
          <div
            className="muted"
            style={{ color: "var(--danger)", marginBottom: 6 }}
          >
            {sendError}
          </div>
        )}

        <div className="cbox">
          <textarea
            placeholder={
              isRunning
                ? `Queue a follow-up in ${workspaceName}...`
                : `Ask anything about ${workspaceName}`
            }
            aria-label="Message"
            value={composerValue}
            onChange={(e) => {
              const next = e.target.value;
              setComposerValue(next);
              if (thread) {
                onDraftChange(next);
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                void handleSubmit();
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
              onClick={() =>
                setPopMenu((prev) => (prev === "attach" ? null : "attach"))
              }
            >
              <CockpitIcon name="plus" size={16} />
            </button>

            <button
              type="button"
              className="mp"
              aria-haspopup="menu"
              aria-expanded={popMenu === "model"}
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
              <span>{activeProvider.displayName}</span>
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
                  disabled={isTurnBusy || !composerValue.trim()}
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
                  return (
                    <button
                      key={prov.id}
                      type="button"
                      className="pi"
                      role="menuitem"
                      title={
                        health?.error ??
                        health?.version ??
                        `Capabilities: ${prov.supportedProfiles.join(", ")}`
                      }
                      onClick={() => {
                        setSelectedProviderId(prov.id);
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
                        {unavailable ? (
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
                      {prov.id === activeProvider.id && (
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
              {grantedFolders.length === 0 ? (
                <div
                  className="pi"
                  style={{ color: "var(--faint)", cursor: "default" }}
                >
                  <span className="nm">Grant folders in Settings first</span>
                </div>
              ) : (
                grantedFolders.map((folder) => (
                  <button
                    key={folder}
                    type="button"
                    className="pi"
                    role="menuitem"
                    onClick={() => {
                      setPopMenu(null);
                      void onCreateThread({
                        capabilityProfile: "folder-read",
                        environmentKind: "granted-folder",
                        environmentConfig: { cwd: folder, folderPath: folder },
                        providerId: activeProvider.id,
                      });
                    }}
                  >
                    <span style={{ color: "var(--muted)" }}>
                      <CockpitIcon name="folder" size={14} />
                    </span>
                    <span className="nm">
                      New thread with{" "}
                      {folder.split("/").filter(Boolean).pop() ?? folder}{" "}
                      (read-only)
                    </span>
                  </button>
                ))
              )}
              <div className="pdiv" />
              {grantedFolders.length === 0 ? (
                <button
                  type="button"
                  className="pi"
                  role="menuitem"
                  disabled
                  title="Grant a folder in Settings to enable opt-in code threads"
                >
                  <span style={{ color: "var(--muted)" }}>
                    <CockpitIcon name="branch" size={14} />
                  </span>
                  <span className="nm">
                    Opt-in code thread (grant folder first)
                  </span>
                </button>
              ) : (
                grantedFolders.map((folder) => {
                  const shortName =
                    folder.split("/").filter(Boolean).pop() ?? folder;
                  return (
                    <button
                      key={`code:${folder}`}
                      type="button"
                      className="pi"
                      role="menuitem"
                      title={`Start an opt-in code execution thread in ${folder}`}
                      onClick={() => {
                        setPopMenu(null);
                        void onCreateThread({
                          capabilityProfile: "code-execution",
                          environmentKind: "git-worktree",
                          environmentConfig: { cwd: folder },
                          providerId: activeProvider.id,
                        }).catch(() => {});
                      }}
                    >
                      <span style={{ color: "var(--muted)" }}>
                        <CockpitIcon name="branch" size={14} />
                      </span>
                      <span className="nm">
                        Code thread · {shortName}
                      </span>
                    </button>
                  );
                })
              )}
            </div>
          )}
        </div>

        <div className="meta">
          <span>{workspaceName}</span>
          {folderName && (
            <span>
              <CockpitIcon name="folder" size={12} />
              {folderName}
              {capabilityLabel ? ` (${capabilityLabel})` : ""}
            </span>
          )}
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
    </section>
  );
}
