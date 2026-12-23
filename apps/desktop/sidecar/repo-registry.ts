import fs from "node:fs";
import path from "node:path";
import {
  PolicyError,
  assertGrantedWorkingDir,
  findMatchingGrantRef,
} from "./policy.ts";
import type { ThreadStore } from "./store/thread-store.ts";
import type {
  LocalCheckoutValidationState,
  LocalRepositoryCheckout,
  WorkspaceRepository,
  WorkspaceRepositoryWithCheckout,
} from "./types.ts";
import {
  assertDotGitContainedBeforeGitSpawn,
  inspectGitRepository,
  listRepositoryWorktrees,
  runGitCommand,
  verifyWorktreeDotGitPointer,
} from "./worktree.ts";

export const MAX_DISCOVERED_CHILDREN_PER_PARENT = 25;
export const MAX_SCANNED_ENTRIES_PER_PARENT = 256;
export const MAX_GIT_PROBES_PER_PARENT = 64;

const IGNORED_PARENT_CHILD_NAMES = new Set([
  "node_modules",
  "worktrees",
  "dist",
  "build",
  "target",
  ".git",
]);

function isIgnoredParentChildDirName(name: string): boolean {
  if (!name || name.startsWith(".")) return true;
  const lower = name.toLowerCase();
  if (IGNORED_PARENT_CHILD_NAMES.has(lower)) return true;
  if (lower.endsWith("-worktrees") || lower.endsWith("_worktrees")) return true;
  return false;
}

export interface DiscoveredNestedRepoEntry {
  readonly repository: WorkspaceRepository;
  readonly checkout: LocalRepositoryCheckout;
}

export interface DiscoverNestedGitReposResult {
  readonly parentCanonicalPath: string;
  readonly discovered: readonly DiscoveredNestedRepoEntry[];
  readonly skippedExcluded: readonly string[];
  readonly skippedLinkedWorktrees: readonly string[];
  readonly skippedEscapingGit: readonly string[];
  readonly truncated: boolean;
  readonly stale?: boolean;
}

export interface NormalizedGitRemote {
  readonly normalized: string;
  readonly host: string | null;
  readonly fullName: string | null;
}

export interface DetectedGitRemote extends NormalizedGitRemote {
  readonly name: string;
}

export interface CheckoutValidationResult {
  readonly validationState: LocalCheckoutValidationState;
  readonly grantRef: string;
  readonly detectedRemoteUrl: string | null;
  readonly currentBranch: string | null;
  readonly headSha: string | null;
  readonly dirtyFileCount: number;
  readonly activeWorktreeCount: number;
  readonly lastInspectedAt: string;
  readonly detectedGitRepo?: boolean;
}

export interface RegisterLocalRepositoryParams {
  readonly store: ThreadStore;
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly grantedFolders: readonly string[];
  readonly folderPath: string;
  readonly name?: string | undefined;
  readonly shortTag?: string | undefined;
  readonly confirmAmbiguousRemote?: boolean | undefined;
  readonly selectedRemoteName?: string | undefined;
}

export interface RegisterLocalRepositoryResult {
  readonly repository: WorkspaceRepository | null;
  readonly checkout: LocalRepositoryCheckout | null;
  readonly ambiguousMatches?: readonly string[];
}

const SUPPORTED_REMOTE_SCHEMES = new Set([
  "https:",
  "http:",
  "ssh:",
  "git:",
  "git+ssh:",
  "ssh+git:",
]);

function cleanRemoteRepoPath(rawPath: string): string | null {
  let decoded = rawPath.trim();
  if (!decoded || decoded.includes("\0") || /\s/.test(decoded)) {
    return null;
  }
  decoded = decoded.replace(/\\/g, "/");
  decoded = decoded.replace(/^\/+/, "").replace(/\/+$/, "");
  if (decoded.toLowerCase().endsWith(".git")) {
    decoded = decoded.slice(0, -4);
  }
  decoded = decoded.replace(/\/+$/, "");
  if (!decoded) return null;
  const segments = decoded.split("/").filter(Boolean);
  if (segments.length === 0) return null;
  if (segments.some((s) => s === "." || s === "..")) {
    return null;
  }
  return segments.join("/").toLowerCase();
}

export function normalizeGitRemoteUrl(rawUrl: string): NormalizedGitRemote | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("\0") || /[\s\r\n]/.test(trimmed)) {
    return null;
  }

  // Reject local filesystem paths, file:// URLs, and raw dot-dot traversal segments
  if (
    trimmed.startsWith("/") ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.toLowerCase().startsWith("file://") ||
    /^[A-Za-z]:[\\/]/.test(trimmed) ||
    /(?:^|[/:\\])\.\.(?:[/:\\]|$)/.test(trimmed)
  ) {
    return null;
  }

  if (trimmed.includes("://")) {
    let url: URL;
    try {
      const parseTarget = trimmed.replace(/^(git\+ssh|ssh\+git):\/\//i, "ssh://");
      url = new URL(parseTarget);
      const originalScheme = trimmed.slice(0, trimmed.indexOf("://") + 1).toLowerCase();
      if (!SUPPORTED_REMOTE_SCHEMES.has(originalScheme)) {
        return null;
      }
    } catch {
      return null;
    }

    // Strip any embedded credentials
    url.username = "";
    url.password = "";

    const hostname = url.hostname.trim().toLowerCase();
    if (!hostname) return null;

    const isDefaultPort =
      !url.port ||
      (url.protocol === "https:" && url.port === "443") ||
      (url.protocol === "http:" && url.port === "80") ||
      (url.protocol === "ssh:" && url.port === "22");
    const host = isDefaultPort ? hostname : `${hostname}:${url.port}`;
    const fullName = cleanRemoteRepoPath(url.pathname);
    if (!fullName) return null;

    return {
      normalized: `${host}/${fullName}`,
      host: hostname,
      fullName,
    };
  }

  // SCP-style SSH: [user@]host:path/to/repo.git
  const scpMatch = /^(?:[^@/\s]+@)?([A-Za-z0-9.-]+):([^/\s].*)$/.exec(trimmed);
  if (!scpMatch) {
    return null;
  }
  const rawHost = scpMatch[1]!.toLowerCase();
  const rawPath = scpMatch[2]!;
  if (rawHost.length <= 1) {
    return null;
  }
  const fullName = cleanRemoteRepoPath(rawPath);
  if (!fullName) return null;

  return {
    normalized: `${rawHost}/${fullName}`,
    host: rawHost,
    fullName,
  };
}

function sanitizeShortTagBase(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.slice(0, 10).replace(/-+$/g, "") || "repo";
}

export function deriveShortTag(
  name: string,
  existingTags: Iterable<string> = [],
): string {
  const used = new Set(
    Array.from(existingTags, (tag) => tag.trim().toLowerCase()).filter(Boolean),
  );

  const tokens = name
    .trim()
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

  let base: string;
  if (tokens.length === 0) {
    base = "repo";
  } else if (tokens.length === 1 && tokens[0] === "owneverything") {
    base = "oe";
  } else if (
    tokens.length > 1 &&
    (tokens[0] === "owneverything" || tokens[0] === "oe")
  ) {
    const rest = tokens.slice(1);
    if (rest.length === 1 && (rest[0] === "website" || rest[0] === "websites")) {
      base = "web";
    } else {
      base = sanitizeShortTagBase(rest.join("-"));
    }
  } else if (tokens.length === 1 && (tokens[0] === "website" || tokens[0] === "websites")) {
    base = "web";
  } else {
    base = sanitizeShortTagBase(tokens.join("-"));
  }

  if (!used.has(base)) {
    return base;
  }
  for (let i = 2; i < 10_000; i += 1) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, Math.max(1, 12 - suffix.length)).replace(/-+$/g, "")}${suffix}`;
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  return `${base.slice(0, 6)}-${Date.now().toString(36).slice(-4)}`;
}

function remotePriority(name: string): number {
  if (name === "origin") return 0;
  if (name === "upstream") return 1;
  return 2;
}

export async function inspectGitRemotes(
  repoRoot: string,
  allowedRoots: readonly string[],
): Promise<DetectedGitRemote[]> {
  const out = await runGitCommand(repoRoot, ["remote", "-v"], {
    allowedRoots,
  });
  if (out.code !== 0) {
    return [];
  }

  const byName = new Map<string, { fetch?: string; push?: string }>();
  for (const line of out.stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = /^(\S+)\s+(\S+)\s+\((fetch|push)\)$/.exec(trimmed);
    if (!match) continue;
    const remoteName = match[1]!;
    const rawUrl = match[2]!;
    const kind = match[3]!;
    const entry = byName.get(remoteName) ?? {};
    if (kind === "fetch") {
      entry.fetch = rawUrl;
    } else {
      entry.push = rawUrl;
    }
    byName.set(remoteName, entry);
  }

  const detected: DetectedGitRemote[] = [];
  for (const [remoteName, urls] of byName.entries()) {
    const candidate = urls.fetch ?? urls.push;
    if (!candidate) continue;
    const parsed = normalizeGitRemoteUrl(candidate);
    if (!parsed) continue;
    detected.push({
      name: remoteName,
      ...parsed,
    });
  }

  detected.sort((a, b) => {
    const pa = remotePriority(a.name);
    const pb = remotePriority(b.name);
    if (pa !== pb) return pa - pb;
    return a.name.localeCompare(b.name);
  });

  return detected;
}

function deduplicateRemotesByNormalized(
  remotes: readonly DetectedGitRemote[],
): DetectedGitRemote[] {
  const seen = new Set<string>();
  const unique: DetectedGitRemote[] = [];
  for (const remote of remotes) {
    if (seen.has(remote.normalized)) continue;
    seen.add(remote.normalized);
    unique.push(remote);
  }
  return unique;
}

export async function registerLocalRepository(
  params: RegisterLocalRepositoryParams,
): Promise<RegisterLocalRepositoryResult> {
  const realFolderPath = assertGrantedWorkingDir(
    params.folderPath,
    params.grantedFolders,
  );
  const probe = await inspectGitRepository(
    realFolderPath,
    params.grantedFolders,
    {
      allowOutsideRepoAsNonGit: true,
      includeStatus: true,
    },
  );

  const existingRepos = await params.store.listWorkspaceRepositories(
    params.workspaceConnectionId,
    params.memberId,
    { includeArchived: false },
  );
  const existingTags = existingRepos.map((r) => r.repository.shortTag);
  const existingByRemote = new Map<string, WorkspaceRepositoryWithCheckout>();
  for (const entry of existingRepos) {
    if (entry.repository.normalizedRemoteUrl) {
      existingByRemote.set(entry.repository.normalizedRemoteUrl, entry);
    }
  }

  const now = new Date().toISOString();

  if (!probe.isGitRepo || !probe.repoRoot) {
    const grantRef =
      findMatchingGrantRef(realFolderPath, params.grantedFolders) ??
      realFolderPath;
    const defaultName = path.basename(realFolderPath) || "Folder";
    const name = params.name?.trim() || defaultName;
    const shortTag =
      params.shortTag?.trim()
        ? sanitizeShortTagBase(params.shortTag.trim())
        : deriveShortTag(name, existingTags);

    const upserted = await params.store.upsertWorkspaceRepositoryAndCheckout({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: params.memberId,
      kind: "folder",
      name,
      shortTag,
      normalizedRemoteUrl: null,
      scmHost: null,
      externalRepoFullName: null,
      canonicalPath: realFolderPath,
      grantRef,
      validationState: "valid",
      detectedRemoteUrl: null,
      currentBranch: null,
      headSha: null,
      dirtyFileCount: 0,
      activeWorktreeCount: 0,
      lastInspectedAt: now,
    });
    return {
      repository: upserted.repository,
      checkout: upserted.checkout,
    };
  }

  const canonicalPath = probe.repoRoot;
  const grantRef =
    findMatchingGrantRef(canonicalPath, params.grantedFolders) ?? canonicalPath;
  const remotes = await inspectGitRemotes(canonicalPath, params.grantedFolders);
  const uniqueRemotes = deduplicateRemotesByNormalized(remotes);
  const worktrees = await listRepositoryWorktrees(
    canonicalPath,
    params.grantedFolders,
  ).catch(() => []);
  const activeWorktreeCount = worktrees.filter(
    (w) => w.realPath !== canonicalPath,
  ).length;

  let matchedExisting: WorkspaceRepositoryWithCheckout | undefined;
  let selectedRemote: DetectedGitRemote | null = null;
  const requestedRemote = params.selectedRemoteName?.trim();
  if (requestedRemote) {
    const picked = uniqueRemotes.find(
      (r) => r.name === requestedRemote || r.normalized === requestedRemote,
    );
    if (!picked) {
      throw new PolicyError(
        "INVALID_ARGUMENT",
        `Selected remote '${requestedRemote}' was not found on repository`,
      );
    }
    selectedRemote = picked;
    matchedExisting = existingByRemote.get(picked.normalized);
  } else {
    for (const remote of uniqueRemotes) {
      const hit = existingByRemote.get(remote.normalized);
      if (hit) {
        matchedExisting = hit;
        selectedRemote = remote;
        break;
      }
    }
  }

  if (!matchedExisting && !requestedRemote && uniqueRemotes.length > 1) {
    if (params.confirmAmbiguousRemote !== true) {
      return {
        repository: null,
        checkout: null,
        ambiguousMatches: uniqueRemotes.map((r) => r.normalized),
      };
    }
    selectedRemote = uniqueRemotes[0] ?? null;
  } else if (!selectedRemote) {
    selectedRemote = uniqueRemotes[0] ?? null;
  }

  const defaultName =
    (selectedRemote?.fullName
      ? path.posix.basename(selectedRemote.fullName)
      : path.basename(canonicalPath)) || "Repository";
  const name = params.name?.trim() || defaultName;
  const shortTag = params.shortTag?.trim()
    ? sanitizeShortTagBase(params.shortTag.trim())
    : matchedExisting
      ? matchedExisting.repository.shortTag
      : deriveShortTag(name, existingTags);

  const upserted = await params.store.upsertWorkspaceRepositoryAndCheckout({
    workspaceConnectionId: params.workspaceConnectionId,
    memberId: params.memberId,
    ...(matchedExisting ? { repositoryId: matchedExisting.repository.id } : {}),
    kind: "git",
    name,
    shortTag,
    normalizedRemoteUrl: selectedRemote?.normalized ?? null,
    scmHost: selectedRemote?.host ?? null,
    externalRepoFullName: selectedRemote?.fullName ?? null,
    canonicalPath,
    grantRef,
    validationState: "valid",
    detectedRemoteUrl: selectedRemote?.normalized ?? null,
    currentBranch: probe.currentBranch,
    headSha: probe.headSha,
    dirtyFileCount: probe.dirtyFileCount,
    activeWorktreeCount,
    lastInspectedAt: now,
  });

  return {
    repository: upserted.repository,
    checkout: upserted.checkout,
  };
}

export async function validateCheckoutState(params: {
  readonly repository: WorkspaceRepository;
  readonly checkout: LocalRepositoryCheckout;
  readonly grantedFolders: readonly string[];
}): Promise<CheckoutValidationResult> {
  const now = new Date().toISOString();
  const { repository, checkout, grantedFolders } = params;

  let realPath: string;
  try {
    const stat = fs.lstatSync(checkout.canonicalPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      return {
        validationState: "missing",
        grantRef: checkout.grantRef,
        detectedRemoteUrl: null,
        currentBranch: null,
        headSha: null,
        dirtyFileCount: 0,
        activeWorktreeCount: 0,
        lastInspectedAt: now,
      };
    }
    realPath = fs.realpathSync(checkout.canonicalPath);
    if (!fs.statSync(realPath).isDirectory()) {
      return {
        validationState: "missing",
        grantRef: checkout.grantRef,
        detectedRemoteUrl: null,
        currentBranch: null,
        headSha: null,
        dirtyFileCount: 0,
        activeWorktreeCount: 0,
        lastInspectedAt: now,
      };
    }
  } catch {
    return {
      validationState: "missing",
      grantRef: checkout.grantRef,
      detectedRemoteUrl: null,
      currentBranch: null,
      headSha: null,
      dirtyFileCount: 0,
      activeWorktreeCount: 0,
      lastInspectedAt: now,
    };
  }

  let matchedGrantRef: string | null = null;
  try {
    assertGrantedWorkingDir(realPath, grantedFolders);
    matchedGrantRef = findMatchingGrantRef(realPath, grantedFolders);
  } catch (err) {
    if (
      err instanceof PolicyError &&
      (err.code === "NO_GRANTED_FOLDERS" ||
        err.code === "WORKING_DIR_NOT_GRANTED")
    ) {
      return {
        validationState: "grant_revoked",
        grantRef: checkout.grantRef,
        detectedRemoteUrl: checkout.detectedRemoteUrl,
        currentBranch: checkout.currentBranch,
        headSha: checkout.headSha,
        dirtyFileCount: checkout.dirtyFileCount,
        activeWorktreeCount: checkout.activeWorktreeCount,
        lastInspectedAt: now,
      };
    }
    return {
      validationState: "missing",
      grantRef: checkout.grantRef,
      detectedRemoteUrl: null,
      currentBranch: null,
      headSha: null,
      dirtyFileCount: 0,
      activeWorktreeCount: 0,
      lastInspectedAt: now,
    };
  }

  if (repository.kind === "folder") {
    // Detect if a plain folder later became a Git repository (e.g. via `git init`)
    const folderProbe = await inspectGitRepository(realPath, grantedFolders, {
      allowOutsideRepoAsNonGit: true,
      includeStatus: false,
    }).catch(() => null);
    const becameGit = Boolean(
      folderProbe?.isGitRepo && folderProbe.repoRoot === realPath,
    );
    return {
      validationState: "valid",
      grantRef: matchedGrantRef ?? checkout.grantRef,
      detectedRemoteUrl: null,
      currentBranch: becameGit ? (folderProbe?.currentBranch ?? null) : null,
      headSha: becameGit ? (folderProbe?.headSha ?? null) : null,
      dirtyFileCount: 0,
      activeWorktreeCount: 0,
      lastInspectedAt: now,
      ...(becameGit ? { detectedGitRepo: true } : {}),
    };
  }

  const probe = await inspectGitRepository(realPath, grantedFolders, {
    allowOutsideRepoAsNonGit: true,
    includeStatus: true,
  }).catch(() => null);

  if (!probe || !probe.isGitRepo || !probe.repoRoot || probe.repoRoot !== realPath) {
    return {
      validationState: "remote_mismatch",
      grantRef: matchedGrantRef ?? checkout.grantRef,
      detectedRemoteUrl: null,
      currentBranch: null,
      headSha: null,
      dirtyFileCount: 0,
      activeWorktreeCount: 0,
      lastInspectedAt: now,
    };
  }

  const remotes = await inspectGitRemotes(realPath, grantedFolders);
  const uniqueRemotes = deduplicateRemotesByNormalized(remotes);
  const worktrees = await listRepositoryWorktrees(
    realPath,
    grantedFolders,
  ).catch(() => []);
  const activeWorktreeCount = worktrees.filter(
    (w) => w.realPath !== realPath,
  ).length;

  let validationState: LocalCheckoutValidationState = "valid";
  let detectedRemoteUrl: string | null = uniqueRemotes[0]?.normalized ?? null;
  if (repository.normalizedRemoteUrl) {
    const matched = uniqueRemotes.find(
      (r) => r.normalized === repository.normalizedRemoteUrl,
    );
    if (matched) {
      detectedRemoteUrl = matched.normalized;
      validationState = "valid";
    } else {
      validationState = "remote_mismatch";
    }
  }

  return {
    validationState,
    grantRef: matchedGrantRef ?? checkout.grantRef,
    detectedRemoteUrl,
    currentBranch: probe.currentBranch,
    headSha: probe.headSha,
    dirtyFileCount: probe.dirtyFileCount,
    activeWorktreeCount,
    lastInspectedAt: now,
  };
}

/**
 * Bounded depth-1 discovery of nested Git repositories under a granted parent
 * folder (ADR 0101 §2).
 *
 * Security & reconciliation invariants:
 * - Only inspects immediate non-symlink subdirectories whose `.git` is a real
 *   non-symlink directory (skipping linked worktree `.git` pointer files while
 *   flagging any `.git` symlink/file pointing outside granted folders).
 * - Verifies parent `(dev, ino)` identity before and after scanning to discard
 *   stale results if the parent folder was replaced or revoked mid-scan.
 * - Respects `parent_folder_exclusions`, soft-deleted checkouts, and archived
 *   repositories so explicitly removed children are never silently resurrected.
 * - Deduplicates by exact canonical path first, preserving `autoDiscovered = false`
 *   for user-registered repositories.
 * - Preserves ADR 0097 ambiguous-remote consent by storing `normalizedRemoteUrl: null`
 *   on newly discovered children with multiple distinct remotes.
 */
export async function discoverNestedGitRepositories(params: {
  readonly store: ThreadStore;
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly parentFolderPath: string;
  readonly grantedFolders: readonly string[];
  readonly isStale?: () => boolean;
}): Promise<DiscoverNestedGitReposResult> {
  const realParentPath = assertGrantedWorkingDir(
    params.parentFolderPath,
    params.grantedFolders,
  );
  const initialStat = fs.statSync(realParentPath);
  const parentIdentityStillValid = (): boolean => {
    if (params.isStale?.()) return false;
    try {
      const currentReal = assertGrantedWorkingDir(
        realParentPath,
        params.grantedFolders,
      );
      if (currentReal !== realParentPath) return false;
      const st = fs.statSync(currentReal);
      return st.dev === initialStat.dev && st.ino === initialStat.ino;
    } catch {
      return false;
    }
  };

  let dirEntries: fs.Dirent[];
  try {
    dirEntries = fs.readdirSync(realParentPath, { withFileTypes: true });
  } catch {
    return {
      parentCanonicalPath: realParentPath,
      discovered: [],
      skippedExcluded: [],
      skippedLinkedWorktrees: [],
      skippedEscapingGit: [],
      truncated: false,
    };
  }
  dirEntries.sort((a, b) => a.name.localeCompare(b.name));

  const exclusions = await params.store.listParentFolderExclusions({
    workspaceConnectionId: params.workspaceConnectionId,
    memberId: params.memberId,
    parentCanonicalPath: realParentPath,
  });
  const excludedPaths = new Set(exclusions.map((e) => e.childCanonicalPath));

  const existingRepos = await params.store.listWorkspaceRepositories(
    params.workspaceConnectionId,
    params.memberId,
    { includeArchived: false },
  );
  const existingByCanonicalPath = new Map<
    string,
    { readonly repository: WorkspaceRepository; readonly checkout: LocalRepositoryCheckout }
  >();
  const existingByRemote = new Map<string, WorkspaceRepositoryWithCheckout>();
  const existingTags = existingRepos.map((r) => r.repository.shortTag);
  for (const entry of existingRepos) {
    if (entry.repository.normalizedRemoteUrl) {
      existingByRemote.set(entry.repository.normalizedRemoteUrl, entry);
    }
    for (const chk of entry.checkouts) {
      existingByCanonicalPath.set(chk.canonicalPath, {
        repository: entry.repository,
        checkout: chk,
      });
    }
  }

  const discovered: DiscoveredNestedRepoEntry[] = [];
  const skippedExcluded: string[] = [];
  const skippedLinkedWorktrees: string[] = [];
  const skippedEscapingGit: string[] = [];
  let truncated = false;
  let scannedEntries = 0;
  let gitProbeCount = 0;
  const now = new Date().toISOString();

  for (const entry of dirEntries) {
    if (!parentIdentityStillValid()) {
      return {
        parentCanonicalPath: realParentPath,
        discovered: [],
        skippedExcluded,
        skippedLinkedWorktrees,
        skippedEscapingGit,
        truncated: false,
        stale: true,
      };
    }
    if (scannedEntries >= MAX_SCANNED_ENTRIES_PER_PARENT) {
      truncated = true;
      break;
    }
    scannedEntries += 1;
    if (isIgnoredParentChildDirName(entry.name)) continue;
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;

    const candidatePath = path.join(realParentPath, entry.name);
    let realChildPath: string;
    try {
      const childLstat = fs.lstatSync(candidatePath);
      if (childLstat.isSymbolicLink() || !childLstat.isDirectory()) continue;
      realChildPath = assertGrantedWorkingDir(
        candidatePath,
        params.grantedFolders,
      );
    } catch {
      continue;
    }

    const dotGitPath = path.join(realChildPath, ".git");
    let dotGitStat: fs.Stats;
    try {
      dotGitStat = fs.lstatSync(dotGitPath);
    } catch {
      continue; // Not a Git repository
    }

    if (dotGitStat.isSymbolicLink()) {
      skippedEscapingGit.push(realChildPath);
      continue;
    }
    if (dotGitStat.isFile()) {
      // Distinguish genuine linked worktrees (canonical gitdir pointing inside a
      // granted source repository's .git/worktrees with valid reverse backlink)
      // from escaping or malformed .git pointer files.
      let classifiedAsLinkedWorktree = false;
      try {
        const content = fs.readFileSync(dotGitPath, "utf8").trim();
        const match = /^gitdir:\s*(.+)$/i.exec(content);
        if (match && match[1]) {
          const realGitDir = fs.realpathSync(
            path.resolve(realChildPath, match[1].trim()),
          );
          const worktreesDir = path.dirname(realGitDir);
          const commonGitDir = path.dirname(worktreesDir);
          const sourceRepoCandidate = path.dirname(commonGitDir);
          if (
            path.basename(worktreesDir) === "worktrees" &&
            path.basename(commonGitDir) === ".git"
          ) {
            // Verify source repo is granted and pointer backlink is valid.
            assertGrantedWorkingDir(sourceRepoCandidate, params.grantedFolders);
            const ptr = verifyWorktreeDotGitPointer(
              realChildPath,
              sourceRepoCandidate,
            );
            if (ptr.ok) {
              classifiedAsLinkedWorktree = true;
            }
          }
        }
      } catch {
        classifiedAsLinkedWorktree = false;
      }
      if (classifiedAsLinkedWorktree) {
        skippedLinkedWorktrees.push(realChildPath);
      } else {
        skippedEscapingGit.push(realChildPath);
      }
      continue;
    }
    if (!dotGitStat.isDirectory()) {
      continue;
    }

    if (excludedPaths.has(realChildPath)) {
      skippedExcluded.push(realChildPath);
      continue;
    }

    if (
      discovered.length >= MAX_DISCOVERED_CHILDREN_PER_PARENT ||
      gitProbeCount >= MAX_GIT_PROBES_PER_PARENT
    ) {
      truncated = true;
      break;
    }

    // Verify .git containment before spawning git
    try {
      assertDotGitContainedBeforeGitSpawn(realChildPath, params.grantedFolders);
    } catch {
      skippedEscapingGit.push(realChildPath);
      continue;
    }

    gitProbeCount += 1;
    const probe = await inspectGitRepository(
      realChildPath,
      params.grantedFolders,
      { allowOutsideRepoAsNonGit: true, includeStatus: true },
    ).catch(() => null);
    if (!probe || !probe.isGitRepo || probe.repoRoot !== realChildPath) {
      continue;
    }

    const existingExact = existingByCanonicalPath.get(realChildPath);
    if (existingExact) {
      discovered.push(existingExact);
      continue;
    }

    const remotes = await inspectGitRemotes(
      realChildPath,
      params.grantedFolders,
    ).catch(() => []);
    const uniqueRemotes = deduplicateRemotesByNormalized(remotes);
    // Preserve ADR 0097 ambiguous-remote consent: only bind normalizedRemoteUrl
    // automatically when there is a single unambiguous remote (or an exact match
    // to an already-registered workspace repository remote).
    let selectedRemote: DetectedGitRemote | null = null;
    let matchedExistingRepo: WorkspaceRepositoryWithCheckout | undefined;
    for (const remote of uniqueRemotes) {
      const hit = existingByRemote.get(remote.normalized);
      if (hit) {
        matchedExistingRepo = hit;
        selectedRemote = remote;
        break;
      }
    }
    if (!matchedExistingRepo && uniqueRemotes.length === 1) {
      selectedRemote = uniqueRemotes[0] ?? null;
    }

    // Respect soft-deleted checkouts and archived repositories (never silently resurrect!)
    const tombstone = await params.store.hasCheckoutTombstoneOrArchivedRepo({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: params.memberId,
      canonicalPath: realChildPath,
      normalizedRemoteUrl: selectedRemote?.normalized ?? null,
    });
    if (tombstone.hasDeletedCheckout || tombstone.hasArchivedRepo) {
      skippedExcluded.push(realChildPath);
      continue;
    }

    if (!parentIdentityStillValid()) {
      return {
        parentCanonicalPath: realParentPath,
        discovered: [],
        skippedExcluded,
        skippedLinkedWorktrees,
        skippedEscapingGit,
        truncated: false,
        stale: true,
      };
    }

    const grantRef =
      findMatchingGrantRef(realChildPath, params.grantedFolders) ??
      realParentPath;
    const worktrees = await listRepositoryWorktrees(
      realChildPath,
      params.grantedFolders,
    ).catch(() => []);
    const activeWorktreeCount = worktrees.filter(
      (w) => w.realPath !== realChildPath,
    ).length;

    // Final recheck right before committing DB state (guards against grant
    // revocation, parent folder swap, or concurrent exclusion during async probes).
    if (!parentIdentityStillValid()) {
      return {
        parentCanonicalPath: realParentPath,
        discovered: [],
        skippedExcluded,
        skippedLinkedWorktrees,
        skippedEscapingGit,
        truncated: false,
        stale: true,
      };
    }
    const latestExclusions = await params.store
      .listParentFolderExclusions({
        workspaceConnectionId: params.workspaceConnectionId,
        memberId: params.memberId,
        parentCanonicalPath: realParentPath,
      })
      .catch(() => []);
    if (latestExclusions.some((e) => e.childCanonicalPath === realChildPath)) {
      skippedExcluded.push(realChildPath);
      continue;
    }
    const latestTombstone = await params.store.hasCheckoutTombstoneOrArchivedRepo({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: params.memberId,
      canonicalPath: realChildPath,
      normalizedRemoteUrl: selectedRemote?.normalized ?? null,
    });
    if (latestTombstone.hasDeletedCheckout || latestTombstone.hasArchivedRepo) {
      skippedExcluded.push(realChildPath);
      continue;
    }
    if (!parentIdentityStillValid()) {
      return {
        parentCanonicalPath: realParentPath,
        discovered: [],
        skippedExcluded,
        skippedLinkedWorktrees,
        skippedEscapingGit,
        truncated: false,
        stale: true,
      };
    }

    const dirName = path.basename(realChildPath) || "Repository";
    const name =
      matchedExistingRepo?.repository.name ??
      (selectedRemote?.fullName
        ? path.posix.basename(selectedRemote.fullName)
        : dirName);
    const shortTag =
      matchedExistingRepo?.repository.shortTag ??
      deriveShortTag(name, existingTags);
    existingTags.push(shortTag);

    const upserted = await params.store.upsertWorkspaceRepositoryAndCheckout({
      workspaceConnectionId: params.workspaceConnectionId,
      memberId: params.memberId,
      ...(matchedExistingRepo
        ? { repositoryId: matchedExistingRepo.repository.id }
        : {}),
      kind: "git",
      name,
      shortTag,
      normalizedRemoteUrl: selectedRemote?.normalized ?? null,
      scmHost: selectedRemote?.host ?? null,
      externalRepoFullName: selectedRemote?.fullName ?? null,
      canonicalPath: realChildPath,
      grantRef,
      validationState: "valid",
      detectedRemoteUrl: selectedRemote?.normalized ?? null,
      currentBranch: probe.currentBranch,
      headSha: probe.headSha,
      dirtyFileCount: probe.dirtyFileCount,
      activeWorktreeCount,
      lastInspectedAt: now,
      autoDiscovered: true,
    });

    const entryOut = {
      repository: upserted.repository,
      checkout: upserted.checkout,
    };
    existingByCanonicalPath.set(realChildPath, entryOut);
    if (upserted.repository.normalizedRemoteUrl) {
      existingByRemote.set(upserted.repository.normalizedRemoteUrl, {
        repository: upserted.repository,
        checkouts: [upserted.checkout],
        activeCheckout: upserted.checkout,
      });
    }
    discovered.push(entryOut);
  }

  return {
    parentCanonicalPath: realParentPath,
    discovered,
    skippedExcluded,
    skippedLinkedWorktrees,
    skippedEscapingGit,
    truncated,
  };
}
