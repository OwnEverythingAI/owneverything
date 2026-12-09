import type { MemoryEntry } from "@owneverything/contracts";

export const KIND_LABELS: Record<MemoryEntry["kind"], string> = {
  fact: "Fact",
  decision: "Decision",
  playbook: "Playbook",
  learning: "Learning",
};

/** The name of each kind's view in the sidebar and the view header. */
export const KIND_TITLES: Record<MemoryEntry["kind"], string> = {
  fact: "Facts",
  decision: "Decisions",
  playbook: "Playbooks",
  learning: "Learnings",
};

export const SCOPE_LABELS: Record<MemoryEntry["scopeKind"], string> = {
  workspace: "Workspace",
  customer: "Customer",
  project: "Project",
};

export const SOURCE_LABELS: Record<MemoryEntry["sourceKind"], string> = {
  manual: "Manual",
  agent: "Agent",
  slack_thread: "Slack thread",
  external: "External",
};

/** "Workspace", or "Customer · Harbor Logistics" when the scope names something. */
export function scopeText(
  entry: Pick<MemoryEntry, "scopeKind" | "scopeLabel" | "scopeId">,
): string {
  const detail = entry.scopeLabel ?? entry.scopeId;
  const scope = SCOPE_LABELS[entry.scopeKind];
  return detail ? `${scope} · ${detail}` : scope;
}

export function parseTagsInput(raw: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of raw.split(",")) {
    const clean = part.trim().toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/** A Slack message timestamp (`1800000000.000100`, seconds since the epoch) as a date. */
export function slackDate(ts: string): Date {
  return new Date(Number.parseFloat(ts) * 1000);
}
