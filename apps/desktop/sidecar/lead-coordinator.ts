import type {
  ThreadSummary,
  WorkspaceRepositoryWithCheckout,
} from "./types.ts";

const MAX_REPOS_IN_LEAD_CONTEXT = 25;
const MAX_CHILDREN_IN_LEAD_CONTEXT = 20;

function sanitizeInline(value: string, maxLen: number): string {
  const cleaned = value
    .replaceAll("```", "'''")
    .replace(/\s+/g, " ")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

export interface LeadCoordinatorContextInput {
  readonly thread: ThreadSummary;
  readonly workspaceRepositories: readonly WorkspaceRepositoryWithCheckout[];
  readonly childThreads: readonly ThreadSummary[];
}

export function buildLeadCoordinatorPromptPrefix(
  input: LeadCoordinatorContextInput,
): string | null {
  const { thread } = input;
  if (!thread.isLead || thread.parentThreadId) {
    return null;
  }

  const activeRepos = input.workspaceRepositories.filter(
    (entry) => !entry.repository.archivedAt,
  );
  const activeChildren = input.childThreads.filter((c) => !c.archivedAt);

  const attachedRoots = thread.environmentRoots ?? [];
  const primaryRepoId =
    attachedRoots.find((r) => r.role === "primary")?.repositoryId ??
    (typeof thread.environmentConfig["primaryRepositoryId"] === "string"
      ? thread.environmentConfig["primaryRepositoryId"]
      : null);
  const writableRepoIds = new Set<string>(
    attachedRoots
      .filter((r) => r.role === "writable" && r.repositoryId)
      .map((r) => r.repositoryId as string),
  );
  const nestedRepoIds = new Set<string>(
    attachedRoots
      .filter((r) => r.role === "nested" && r.repositoryId)
      .map((r) => r.repositoryId as string),
  );
  const referenceRepoIds = new Set<string>(
    attachedRoots
      .filter((r) => r.role === "reference" && r.repositoryId)
      .map((r) => r.repositoryId as string),
  );
  if (Array.isArray(thread.environmentConfig["referenceRepositoryIds"])) {
    for (const id of thread.environmentConfig["referenceRepositoryIds"]) {
      if (typeof id === "string" && id.trim()) {
        referenceRepoIds.add(id.trim());
      }
    }
  }

  const repoById = new Map(
    activeRepos.map((entry) => [entry.repository.id, entry]),
  );

  const lines: string[] = [
    "[Lead coordinator mode]",
    "This thread is pinned as a Lead coordinator in OwnEverything Desktop.",
  ];

  if (activeRepos.length > 0) {
    lines.push("Workspace repositories:");
    const shownRepos = activeRepos.slice(0, MAX_REPOS_IN_LEAD_CONTEXT);
    for (const entry of shownRepos) {
      const r = entry.repository;
      const attachState =
        primaryRepoId === r.id
          ? "attached:primary"
          : writableRepoIds.has(r.id)
            ? "attached:writable"
            : nestedRepoIds.has(r.id)
              ? "attached:nested"
              : referenceRepoIds.has(r.id)
                ? "attached:reference(read-only)"
                : "registered";
      const checkout = entry.activeCheckout ?? entry.checkouts[0] ?? null;
      const branch =
        r.kind === "git" && checkout?.currentBranch
          ? `, branch=${sanitizeInline(checkout.currentBranch, 48)}`
          : "";
      lines.push(
        `- id=${r.id} | name=${sanitizeInline(r.name, 64)} | tag=${sanitizeInline(r.shortTag, 24)} | kind=${r.kind} | ${attachState}${branch}`,
      );
    }
    if (activeRepos.length > shownRepos.length) {
      lines.push(
        `- (+${activeRepos.length - shownRepos.length} additional workspace repositories)`,
      );
    }
  } else {
    lines.push("Workspace repositories: none registered yet.");
  }

  if (activeChildren.length > 0) {
    lines.push("Existing child subthreads:");
    const shownChildren = activeChildren.slice(0, MAX_CHILDREN_IN_LEAD_CONTEXT);
    for (const child of shownChildren) {
      const childPrimaryId =
        (child.environmentRoots ?? []).find((r) => r.role === "primary")
          ?.repositoryId ??
        (typeof child.environmentConfig["primaryRepositoryId"] === "string"
          ? child.environmentConfig["primaryRepositoryId"]
          : null);
      const childRepo = childPrimaryId ? repoById.get(childPrimaryId) : null;
      const repoLabel = childRepo
        ? `repo=${sanitizeInline(childRepo.repository.shortTag, 24)}`
        : "workspace-only";
      const resState = child.resolutionState ?? "open";
      const parts = [
        `id=${child.id}`,
        `title="${sanitizeInline(child.title, 72)}"`,
        `status=${child.status}`,
        `resolution=${resState}`,
        repoLabel,
      ];
      if (child.childOutcome?.summary) {
        parts.push(`summary="${sanitizeInline(child.childOutcome.summary, 140)}"`);
      }
      if (child.childOutcome && child.childOutcome.blockers.length > 0) {
        parts.push(
          `blockers="${sanitizeInline(child.childOutcome.blockers.slice(0, 2).join("; "), 120)}"`,
        );
      }
      if (child.childOutcome && child.childOutcome.nextActions.length > 0) {
        parts.push(
          `next="${sanitizeInline(child.childOutcome.nextActions.slice(0, 2).join("; "), 120)}"`,
        );
      }
      lines.push(`- ${parts.join(" | ")}`);
    }
    if (activeChildren.length > shownChildren.length) {
      lines.push(
        `- (+${activeChildren.length - shownChildren.length} additional child subthreads)`,
      );
    }
  }

  lines.push(
    "Subthread delegation options:",
    "- Direct dispatch (preferred when the user explicitly asks you to spin up a subagent or review now): use the `owneverything` MCP tools `oe_subthread_list`, `oe_subthread_spawn`, `oe_subthread_read`, and `oe_subthread_message`. Results report back to this thread automatically.",
    "- Structured UI cards (use when helpful for status synthesis or presenting an optional multi-task plan for user selection):",
    "1. Status roundup card — emit an `oe-brief` fenced JSON block:",
    '   ```oe-brief\n   {"items":[{"repoTag":"<shortTag>","repoId":"<id>","repoName":"<name>","summary":"<factual finding>","refs":["PR #12","TASK-1"]}]}\n   ```',
    "2. Delegated subthread proposals — emit an `oe-subthreads` fenced JSON array so the user can review and confirm via Start N subthreads:",
    '   ```oe-subthreads\n   [{"id":"<unique-slug>","title":"<short title>","description":"<1-2 sentence scope>","prompt":"<self-contained instructions for the child thread>","providerId":"<optional provider id, e.g. claude|codex|agy>","model":"<optional model id>","repositoryId":"<id from list above, or omit for workspace-only>","writableRepositoryIds":["<optional multiple writable repo ids>"],"repoTag":"<shortTag>","useWorktree":true,"branchName":"oe/<short-slug>","referenceRepositoryIds":["<optional read-only repo id>"],"localApprovalMode":"standard"}]\n   ```',
    "Rules: Never claim proposed `oe-subthreads` card items are already running until the user starts them (whereas `oe_subthread_spawn` starts a child immediately). Use only real `repositoryId` / `writableRepositoryIds` values listed above (or omit both for workspace-only work). Set `localApprovalMode` only to \"standard\" or \"accept-edits\" (never \"full-access\"). Avoid re-suggesting work already covered by active or resolved child subthreads unless explicitly asked to reopen it.",
  );

  return lines.join("\n");
}
