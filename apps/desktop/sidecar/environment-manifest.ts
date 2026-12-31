import fs from "node:fs";
import path from "node:path";
import type {
  CapabilityProfile,
  EnvironmentKind,
  ThreadEnvironmentRoot,
  WorkspaceRepository,
} from "./types.ts";

export const MAX_ENVIRONMENT_MANIFEST_BYTES = 4096;
const RESUMED_CONTEXT_PREFIX = "[Resumed conversation context]";

export function sanitizeManifestValue(raw: string, maxLen = 160): string {
  let cleaned = raw
    // Strip control chars and newlines
    .replace(/[\u0000-\u001f\u007f]+/g, " ");
  // Loop delimiter stripping until fixed point so nested tags cannot reconstruct the marker.
  let prev: string;
  do {
    prev = cleaned;
    cleaned = cleaned
      .replace(/\[\/?Environment Context\]/gi, "")
      .replace(/\[\/?Business Data Mode\]/gi, "")
      .replace(/\[\/?Subthreads\]/gi, "");
  } while (cleaned !== prev);
  cleaned = cleaned.replace(/\s+/g, " ").trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1)}…`;
}

export function buildBusinessModeContext(params: {
  readonly workspaceName?: string | null;
  readonly environmentKind: EnvironmentKind;
  readonly capabilityProfile: CapabilityProfile;
}): string | null {
  if (
    params.environmentKind !== "workspace-only" ||
    params.capabilityProfile !== "business"
  ) {
    return null;
  }
  const wsName =
    typeof params.workspaceName === "string" && params.workspaceName.trim()
      ? sanitizeManifestValue(params.workspaceName, 80)
      : "OwnEverything";
  return [
    "[Business Data Mode]",
    `You are connected to OwnEverything workspace "${wsName}" in Business data only mode (no local repository or folder is attached).`,
    "Use the `owneverything` MCP tools (projects, tasks, documents, memory, CRM, support, automations, and `actions_search` / `actions_read`) to inspect workspace activity and business data.",
    "Do not call local shell commands or explore local filesystem paths outside MCP tool schemas — local command and filesystem execution are disabled in Business data only mode.",
    "[/Business Data Mode]",
  ].join("\n");
}

export function buildSubthreadToolsContext(params: {
  readonly isChildThread: boolean;
  readonly subthreadToolsEnabled: boolean;
}): string | null {
  if (params.isChildThread || !params.subthreadToolsEnabled) {
    return null;
  }
  return [
    "[Subthreads]",
    "You can delegate tasks or cross-model reviews to OwnEverything Desktop child subthreads using the `owneverything` MCP tools `oe_subthread_list`, `oe_subthread_spawn`, `oe_subthread_read`, and `oe_subthread_message`.",
    "Call `oe_subthread_list` if you need available provider/model IDs (e.g., Claude, Codex, Antigravity) or existing child subthreads. For local code reviews of your current worktree/folder, use `access: \"read-only\"`. When an agent-spawned subthread finishes, its result is reported back to this parent thread automatically.",
    "[/Subthreads]",
  ].join("\n");
}

function detectAgentsMdRelativePath(rootPath: string): string | null {
  try {
    const candidate = path.join(rootPath, "AGENTS.md");
    const st = fs.lstatSync(candidate);
    if (!st.isSymbolicLink() && st.isFile()) {
      return candidate;
    }
  } catch {
    // ignore missing/unreadable
  }
  return null;
}

export function shouldInjectEnvironmentManifest(params: {
  readonly environmentKind: EnvironmentKind;
  readonly roots: readonly ThreadEnvironmentRoot[];
  readonly worktreeBundleDir?: string | null;
}): boolean {
  if (params.environmentKind === "workspace-only") {
    return false;
  }
  if (params.worktreeBundleDir) {
    return true;
  }
  if (params.roots.length > 1) {
    return true;
  }
  return params.roots.some(
    (r) =>
      r.role === "nested" || r.role === "writable" || r.role === "reference",
  );
}

export interface BuildEnvironmentManifestParams {
  readonly cwd: string;
  readonly environmentKind: EnvironmentKind;
  readonly capabilityProfile: CapabilityProfile;
  readonly roots: readonly ThreadEnvironmentRoot[];
  readonly repositoriesById?: ReadonlyMap<string, WorkspaceRepository>;
  readonly worktreeBundleDir?: string | null;
  readonly shellSandboxEnforced?: boolean;
  readonly missingNestedWarnings?: readonly string[];
}

export function buildThreadEnvironmentManifest(
  params: BuildEnvironmentManifestParams,
): string | null {
  if (
    !shouldInjectEnvironmentManifest({
      environmentKind: params.environmentKind,
      roots: params.roots,
      worktreeBundleDir: params.worktreeBundleDir ?? null,
    })
  ) {
    return null;
  }

  const lines: string[] = ["[Environment Context]"];
  const isZeroPrimary = !params.roots.some(
    (r) => r.role === "primary" || r.role === "writable",
  );
  if (isZeroPrimary) {
    lines.push("Mode: Read-only reference repositories (scratch cwd, no local writes)");
  } else {
    lines.push(`Working directory (cwd): ${sanitizeManifestValue(params.cwd, 240)}`);
    if (params.worktreeBundleDir) {
      lines.push("Mode: Coordinated isolated Git worktree bundle");
    } else if (params.roots.some((r) => r.role === "nested")) {
      lines.push("Mode: Multi-repository parent folder (direct checkouts)");
    } else if (params.roots.filter((r) => r.role === "primary" || r.role === "writable").length > 1) {
      lines.push("Mode: Multi-repository direct checkouts");
    } else {
      lines.push(`Mode: ${params.environmentKind} (${params.capabilityProfile})`);
    }
  }

  const attachedRoots = params.roots.filter(
    (r) => r.role === "primary" || r.role === "writable",
  );
  const writableRoots = attachedRoots.filter((r) => r.access === "rw");
  const readOnlyAttachedRoots = attachedRoots.filter((r) => r.access === "ro");
  const nestedRoots = params.roots.filter((r) => r.role === "nested");
  const refRoots = params.roots.filter((r) => r.role === "reference");

  const agentInstructionFiles: string[] = [];
  const formatAttachedRootLine = (root: ThreadEnvironmentRoot): string => {
    const repo = root.repositoryId
      ? params.repositoriesById?.get(root.repositoryId)
      : undefined;
    const label = sanitizeManifestValue(
      repo?.name ?? path.basename(root.resolvedRootPath) ?? "root",
      80,
    );
    const kindTag = root.worktreePath
      ? "git worktree"
      : root.repoRootPath
        ? "git repo"
        : "folder";
    const branchSuffix = root.worktreeBranch
      ? ` [branch: ${sanitizeManifestValue(root.worktreeBranch, 80)}]`
      : "";
    const agentsMd = detectAgentsMdRelativePath(root.resolvedRootPath);
    if (agentsMd) {
      agentInstructionFiles.push(agentsMd);
    }
    return `- ${label} (${kindTag}): ${sanitizeManifestValue(root.resolvedRootPath, 240)}${branchSuffix}`;
  };

  if (writableRoots.length > 0) {
    lines.push("");
    lines.push("Writable roots:");
    for (const root of writableRoots) {
      lines.push(formatAttachedRootLine(root));
    }
  }

  if (readOnlyAttachedRoots.length > 0) {
    lines.push("");
    lines.push("Read-only attached directories:");
    for (const root of readOnlyAttachedRoots) {
      lines.push(formatAttachedRootLine(root));
    }
  }

  if (nestedRoots.length > 0) {
    const allNestedReadOnly =
      params.capabilityProfile === "folder-read" ||
      nestedRoots.every((r) => r.access === "ro");
    lines.push("");
    lines.push(
      allNestedReadOnly
        ? "Nested Git repositories inside working directory (read-only):"
        : "Nested Git repositories inside working directory:",
    );
    for (const root of nestedRoots) {
      const repo = root.repositoryId
        ? params.repositoriesById?.get(root.repositoryId)
        : undefined;
      const label = sanitizeManifestValue(
        repo?.name ?? path.basename(root.resolvedRootPath) ?? "repo",
        80,
      );
      lines.push(
        `- ${label}: ${sanitizeManifestValue(root.resolvedRootPath, 240)}`,
      );
      const agentsMd = detectAgentsMdRelativePath(root.resolvedRootPath);
      if (agentsMd) {
        agentInstructionFiles.push(agentsMd);
      }
    }
  }

  if (refRoots.length > 0) {
    lines.push("");
    lines.push(
      "Read-only reference repositories (inspect via oe_ref_list_files / oe_ref_read_file / oe_ref_search):",
    );
    for (const root of refRoots) {
      const repo = root.repositoryId
        ? params.repositoriesById?.get(root.repositoryId)
        : undefined;
      const label = sanitizeManifestValue(
        repo?.name ?? path.basename(root.resolvedRootPath) ?? "reference",
        80,
      );
      const tag = repo?.shortTag
        ? ` (tag: ${sanitizeManifestValue(repo.shortTag, 40)})`
        : "";
      lines.push(`- ${label}${tag}`);
    }
  }

  if (agentInstructionFiles.length > 0) {
    lines.push("");
    lines.push("Repository instruction files present:");
    for (const f of Array.from(new Set(agentInstructionFiles))) {
      lines.push(`- ${sanitizeManifestValue(f, 240)}`);
    }
  }

  if (params.missingNestedWarnings && params.missingNestedWarnings.length > 0) {
    lines.push("");
    lines.push("Warnings:");
    for (const w of params.missingNestedWarnings) {
      lines.push(`- ${sanitizeManifestValue(w, 200)}`);
    }
  }

  if (
    writableRoots.length > 0 ||
    readOnlyAttachedRoots.length > 0 ||
    nestedRoots.length > 0
  ) {
    lines.push("");
    lines.push(
      "Run git commands inside the specific repository directory you intend to inspect or modify.",
    );
    if (params.worktreeBundleDir && params.shellSandboxEnforced === true) {
      lines.push(
        "Note: In sandboxed worktrees, source edits work inside each worktree directory; git staging/commits may require host Git tools or escalation because worktree metadata lives in the source repository.",
      );
    }
  }

  lines.push("[/Environment Context]");
  let text = lines.join("\n");
  if (Buffer.byteLength(text, "utf8") > MAX_ENVIRONMENT_MANIFEST_BYTES) {
    const suffix = "\n...(truncated)\n[/Environment Context]";
    const budget = MAX_ENVIRONMENT_MANIFEST_BYTES - Buffer.byteLength(suffix, "utf8");
    let trimmed = text;
    while (Buffer.byteLength(trimmed, "utf8") > budget && trimmed.length > 0) {
      trimmed = trimmed.slice(0, Math.max(0, trimmed.length - 64));
    }
    text = `${trimmed}${suffix}`;
  }
  return text;
}

/**
 * Combines an optional environment manifest with the outgoing prompt while
 * preserving `[Resumed conversation context]` at byte 0 whenever present so
 * provider drivers never double-inject resumed history (ADR 0101 §5).
 */
export function combinePromptWithEnvironmentManifest(
  prompt: string,
  manifest: string | null | undefined,
): string {
  if (!manifest || !manifest.trim()) {
    return prompt;
  }
  if (prompt.startsWith(RESUMED_CONTEXT_PREFIX)) {
    const currentMsgMarker = "\n\n[Current message]\n";
    const markerIdx = prompt.indexOf(currentMsgMarker);
    if (markerIdx !== -1) {
      return `${prompt.slice(0, markerIdx)}\n\n${manifest}${prompt.slice(markerIdx)}`;
    }
    const firstBreak = prompt.indexOf("\n\n");
    if (firstBreak !== -1) {
      return `${prompt.slice(0, firstBreak)}\n\n${manifest}\n\n${prompt.slice(firstBreak + 2)}`;
    }
    return `${prompt}\n\n${manifest}`;
  }
  return `${manifest}\n\n${prompt}`;
}

/**
 * Composes fallback conversation history, lead coordinator instructions,
 * execution environment manifest, and the current user message while strictly
 * preserving `[Resumed conversation context]` at byte 0 whenever present.
 */
export function composePromptWithContextBlocks(params: {
  readonly prompt: string;
  readonly fallbackHistorySummary?: string | null;
  readonly leadPrefix?: string | null;
  readonly environmentManifest?: string | null;
}): string {
  const contextBlocks = [params.leadPrefix, params.environmentManifest].filter(
    (b): b is string => typeof b === "string" && b.trim().length > 0,
  );
  if (params.fallbackHistorySummary) {
    const middle =
      contextBlocks.length > 0 ? `\n\n${contextBlocks.join("\n\n")}` : "";
    return `${RESUMED_CONTEXT_PREFIX}\n${params.fallbackHistorySummary}${middle}\n\n[Current message]\n${params.prompt}`;
  }
  if (contextBlocks.length === 0) {
    return params.prompt;
  }
  if (params.leadPrefix && params.leadPrefix.trim().length > 0) {
    return `${contextBlocks.join("\n\n")}\n\n[User message]\n${params.prompt}`;
  }
  return combinePromptWithEnvironmentManifest(
    params.prompt,
    params.environmentManifest,
  );
}
