import { useEffect, useId, useMemo, useRef, useState } from "react";
import { z } from "zod";
import {
  AgentProfile,
  AgentRun,
  CrmEnrichmentJob,
} from "@owneverything/contracts";
import { errorText, type ActionClient, type ModulePageProps } from "@owneverything/core/web";
import { createIdempotencyKey, Owen } from "@owneverything/ui";
import { recordCount } from "./web-data.ts";

export const MAX_ENRICH_BATCH = 50;
const ENRICH_CONCURRENCY = 5;

export interface EnrichTargetItem {
  readonly targetKind: "company" | "contact";
  readonly targetId: string;
  readonly title: string;
  readonly domainOrEmail?: string | null | undefined;
}

export interface EnrichConfirmDialogProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly actions: ActionClient;
  readonly targets: readonly EnrichTargetItem[];
  readonly hasMoreEntries?: boolean | undefined;
  readonly Dialog?: ModulePageProps["Dialog"];
  readonly onEnriched?: (summary: {
    queued: number;
    skipped: number;
    failed: number;
    jobs: readonly z.infer<typeof CrmEnrichmentJob>[];
  }) => void;
}

function normalizeDomainOverride(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, "")
    .replace(/[/?#].*$/, "")
    .replace(/^www\./, "");
}

function isSkippedEnrichmentError(cause: unknown): boolean {
  const code =
    cause && typeof cause === "object" && "code" in cause
      ? String((cause as { code?: unknown }).code ?? "")
      : "";
  const msg = cause instanceof Error ? cause.message : String(cause ?? "");
  return (
    code === "INVALID_INPUT" ||
    /provide a domain or email|missing domain|invalid domain/i.test(msg)
  );
}

function formatAgentError(cause: unknown): string {
  const msg = errorText(cause);
  if (/not enabled/i.test(msg)) {
    return "Autonomous agents are not enabled in this workspace.";
  }
  if (/forbidden|owner/i.test(msg)) {
    return "Autonomous agent research requires workspace owner permissions.";
  }
  return msg;
}

export function EnrichConfirmDialog({
  open,
  onClose,
  actions,
  targets,
  hasMoreEntries = false,
  Dialog = "dialog",
  onEnriched,
}: EnrichConfirmDialogProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  // A list and an open record each mount this dialog, so the title's ID is per instance.
  const titleId = useId();
  const cappedTargets = useMemo(
    () => targets.slice(0, MAX_ENRICH_BATCH),
    [targets],
  );
  const targetKey = useMemo(
    () =>
      cappedTargets
        .map((t) => `${t.targetKind}:${t.targetId}:${t.domainOrEmail ?? ""}`)
        .join("|"),
    [cappedTargets],
  );
  const isSingle = cappedTargets.length === 1;
  const singleTarget = isSingle ? cappedTargets[0]! : null;
  const isBatchCapped = targets.length > MAX_ENRICH_BATCH || hasMoreEntries;

  const [domainOverride, setDomainOverride] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [resultMessage, setResultMessage] = useState("");
  const [error, setError] = useState("");

  // Optional Autonomous Agent Research (gated on agents:manage)
  const canManageAgents = actions.permissions.includes("agents:manage");
  const [agents, setAgents] = useState<Array<z.infer<typeof AgentProfile>>>([]);
  const [agentsLoading, setAgentsLoading] = useState(false);
  const [agentsNotice, setAgentsNotice] = useState("");
  const [selectedAgentId, setSelectedAgentId] = useState("");
  const [agentPrompt, setAgentPrompt] = useState("");
  const [agentTriggering, setAgentTriggering] = useState(false);
  const [agentRunResult, setAgentRunResult] = useState("");
  const [agentRunError, setAgentRunError] = useState("");

  useEffect(() => {
    const el = dialogRef.current;
    if (!el) return;
    if (open) {
      if (!el.open && typeof el.showModal === "function") {
        el.showModal();
      }
      const initialDomain =
        singleTarget?.domainOrEmail && !singleTarget.domainOrEmail.includes("@")
          ? singleTarget.domainOrEmail
          : "";
      setDomainOverride(initialDomain);
      setResultMessage("");
      setError("");
      setAgentRunResult("");
      setAgentRunError("");
      setAgentsNotice("");
      setAgentPrompt(
        cappedTargets.length > 0
          ? `Research and enrich CRM ${cappedTargets.length === 1 ? "record" : "records"}: ${cappedTargets
              .slice(0, 10)
              .map((t) => t.title)
              .join(", ")}${cappedTargets.length > 10 ? "…" : ""}`
          : "",
      );

      if (!canManageAgents) {
        setAgents([]);
        setSelectedAgentId("");
        return;
      }

      let cancelled = false;
      setAgentsLoading(true);
      void actions
        .execute("agents.profile.list", {})
        .then((raw) => {
          if (cancelled) return;
          const profiles = z.array(AgentProfile).parse(raw);
          setAgents(profiles);
          const firstActive = profiles.find((p) => p.pausedAt === null);
          setSelectedAgentId(firstActive?.agentId ?? "");
          if (profiles.length === 0) {
            setAgentsNotice("No registered agent profiles configured yet.");
          } else if (!firstActive) {
            setAgentsNotice("All registered agents are currently paused.");
          }
        })
        .catch((cause) => {
          if (!cancelled) {
            setAgents([]);
            setSelectedAgentId("");
            setAgentsNotice(formatAgentError(cause));
          }
        })
        .finally(() => {
          if (!cancelled) setAgentsLoading(false);
        });

      return () => {
        cancelled = true;
      };
    }
    if (el.open && typeof el.close === "function") {
      el.close();
    }
  }, [open, targetKey, actions, canManageAgents]);

  async function handleQueueEnrichment(event: React.FormEvent) {
    event.preventDefault();
    if (cappedTargets.length === 0 || submitting) return;
    setSubmitting(true);
    setError("");
    setResultMessage("");

    const jobs: Array<z.infer<typeof CrmEnrichmentJob>> = [];
    let queued = 0;
    let skipped = 0;
    let failed = 0;
    let firstFailureMessage = "";

    const normalizedOverride =
      isSingle && domainOverride.trim()
        ? normalizeDomainOverride(domainOverride)
        : "";

    let cursor = 0;
    async function worker() {
      while (cursor < cappedTargets.length) {
        const idx = cursor++;
        const item = cappedTargets[idx]!;
        const input: {
          targetKind: "company" | "contact";
          targetId: string;
          domain?: string;
        } = {
          targetKind: item.targetKind,
          targetId: item.targetId,
          ...(isSingle && normalizedOverride
            ? { domain: normalizedOverride }
            : {}),
        };
        try {
          const job = CrmEnrichmentJob.parse(
            await actions.execute(
              "crm.enrichment.request",
              input,
              createIdempotencyKey(),
            ),
          );
          jobs.push(job);
          queued += 1;
        } catch (cause) {
          if (isSkippedEnrichmentError(cause)) {
            skipped += 1;
          } else {
            failed += 1;
            if (!firstFailureMessage) {
              firstFailureMessage = errorText(cause);
            }
          }
        }
      }
    }

    const poolSize = Math.min(ENRICH_CONCURRENCY, cappedTargets.length);
    await Promise.all(Array.from({ length: poolSize }, () => worker()));

    const parts = [`Queued enrichment for ${recordCount(queued)}`];
    if (skipped > 0) parts.push(`${skipped} skipped (missing domain/email)`);
    if (failed > 0) parts.push(`${failed} failed`);
    const summaryText = `${parts.join(", ")}.`;

    setSubmitting(false);
    onEnriched?.({ queued, skipped, failed, jobs });

    if (queued === 0 && failed > 0) {
      setError(firstFailureMessage || summaryText);
      return;
    }

    if (skipped > 0 || failed > 0) {
      setResultMessage(summaryText);
      return;
    }

    onClose();
  }

  async function handleRunAgentResearch() {
    if (!selectedAgentId || !agentPrompt.trim() || agentTriggering) return;
    setAgentTriggering(true);
    setAgentRunError("");
    setAgentRunResult("");
    try {
      const triggerRef = singleTarget
        ? `crm:${singleTarget.targetKind}:${singleTarget.targetId}`
        : `crm:batch:${cappedTargets.length}`;
      const run = AgentRun.parse(
        await actions.execute(
          "agents.run.trigger",
          {
            agentId: selectedAgentId,
            triggerKind: "manual",
            promptContext: agentPrompt.trim().slice(0, 16_000),
            triggerRef,
          },
          createIdempotencyKey(),
        ),
      );
      setAgentRunResult(
        `Agent run ${run.id.slice(0, 8)}… (${run.status}) queued. External effects await review in Approvals.`,
      );
    } catch (cause) {
      setAgentRunError(formatAgentError(cause));
    } finally {
      setAgentTriggering(false);
    }
  }

  const activeAgents = agents.filter((a) => a.pausedAt === null);

  return (
    <Dialog
      ref={dialogRef}
      aria-labelledby={titleId}
      className="record-dialog crm-enrich-dialog"
      onCancel={(e) => {
        if (submitting || agentTriggering) {
          e.preventDefault();
          return;
        }
        onClose();
      }}
      onClose={onClose}
    >
      <form onSubmit={(e) => void handleQueueEnrichment(e)}>
        <h2 id={titleId}>
          {isSingle ? `Enrich ${singleTarget!.title}` : `Enrich ${cappedTargets.length} records`}
        </h2>
        <p className="record-caption">
          Enrichment looks up each record's domain in the background. You can keep editing while it runs.
        </p>

        {isBatchCapped && (
          <p role="status" className="notice">
            Batch enrichment is capped at the first {MAX_ENRICH_BATCH} loaded entries.
          </p>
        )}

        <fieldset className="record-fields">
          {isSingle && singleTarget && (
            <div className="crm-enrich-single-box">
              <p className="record-caption">
                {singleTarget.domainOrEmail === undefined
                  ? "Domain resolved from company/contact record."
                  : singleTarget.domainOrEmail
                    ? `Resolved target: ${singleTarget.domainOrEmail}`
                    : "No domain or email on this record yet. Provide a domain below to enrich."}
              </p>
              <label>
                Domain override
                <input
                  type="text"
                  aria-label="Domain override"
                  placeholder="example.com"
                  value={domainOverride}
                  disabled={submitting}
                  onChange={(e) => setDomainOverride(e.target.value)}
                />
              </label>
            </div>
          )}

          {!isSingle && cappedTargets.length > 0 && (
            <div className="crm-enrich-list" role="list" aria-label="Records to enrich">
              {cappedTargets.map((item) => (
                <div
                  key={`${item.targetKind}:${item.targetId}`}
                  role="listitem"
                  className="crm-enrich-row"
                >
                  <strong>{item.title}</strong>
                  <span>
                    {item.domainOrEmail === undefined
                      ? "Domain resolved from company/contact record"
                      : item.domainOrEmail || "Missing domain/email"}
                  </span>
                </div>
              ))}
            </div>
          )}

          {canManageAgents && (
            <section
              className="crm-enrich-agent-box"
              aria-label="Agent research"
            >
              <h3>Agent research</h3>
              {agentsLoading && <p className="record-caption"><Owen state="spin" className="oe-owen-inline" />Loading agent profiles…</p>}
              {!agentsLoading && agentsNotice && (
                <p className="record-caption" role="status">
                  {agentsNotice}
                </p>
              )}
              {!agentsLoading && agents.length > 0 && (
                <>
                  <label>
                    Agent profile
                    <select
                      aria-label="Research agent"
                      value={selectedAgentId}
                      disabled={agentTriggering || activeAgents.length === 0}
                      onChange={(e) => setSelectedAgentId(e.target.value)}
                    >
                      {activeAgents.length === 0 && (
                        <option value="">No active agents</option>
                      )}
                      {agents.map((profile) => {
                        const paused = profile.pausedAt !== null;
                        return (
                          <option
                            key={profile.agentId}
                            value={profile.agentId}
                            disabled={paused}
                          >
                            {profile.agentId}
                            {paused ? " (Paused)" : ""}
                          </option>
                        );
                      })}
                    </select>
                  </label>
                  <label>
                    Research instructions
                    <textarea
                      aria-label="Research prompt"
                      rows={2}
                      maxLength={16_000}
                      value={agentPrompt}
                      disabled={agentTriggering || activeAgents.length === 0}
                      onChange={(e) => setAgentPrompt(e.target.value)}
                    />
                  </label>
                  <div className="crm-enrich-agent-actions">
                    <button
                      type="button"
                      disabled={
                        agentTriggering ||
                        !selectedAgentId ||
                        !agentPrompt.trim()
                      }
                      onClick={() => void handleRunAgentResearch()}
                    >
                      {agentTriggering ? "Starting agent…" : "Run agent research"}
                    </button>
                  </div>
                </>
              )}
              {agentRunResult && (
                <p role="status" className="notice success">
                  {agentRunResult}
                </p>
              )}
              {agentRunError && (
                <p role="alert" className="form-error">
                  {agentRunError}
                </p>
              )}
            </section>
          )}
        </fieldset>

        <div className="dialog-actions">
          <button
            type="button"
            className="quiet"
            disabled={submitting || agentTriggering}
            onClick={onClose}
          >
            {resultMessage ? "Done" : "Cancel"}
          </button>
          <button
            type="submit"
            className="primary"
            disabled={submitting || cappedTargets.length === 0}
          >
            {submitting
              ? "Queueing…"
              : isSingle
                ? "Queue enrichment"
                : `Queue ${cappedTargets.length} records`}
          </button>
          {resultMessage && (
            <p role="status" className="notice">
              {resultMessage}
            </p>
          )}
          {error && (
            <p role="alert" className="form-error">
              {error}
            </p>
          )}
        </div>
      </form>
    </Dialog>
  );
}
