import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { PolicyError, isPathContainedWithin } from "./policy.ts";
import {
  assertDotGitContainedBeforeGitSpawn,
  buildHardenedGitArgs,
  buildHardenedGitEnv,
  runGitCommand,
} from "./worktree.ts";

export const MAX_GIT_STATUS_FILES = 500;
export const MAX_GIT_DIFF_BYTES = 524_288;
export const MAX_DIFF_HUNKS_PER_FILE = 200;
export const MAX_DIFF_LINES_PER_FILE = 400;

export interface GitStatusFile {
  readonly path: string;
  readonly indexStatus: string;
  readonly worktreeStatus: string;
  readonly staged: boolean;
  readonly unstaged: boolean;
  readonly untracked: boolean;
  readonly additions: number;
  readonly deletions: number;
}

export interface ThreadGitStatusResult {
  readonly isGitRepo: boolean;
  readonly repoRoot: string | null;
  readonly worktreePath: string;
  readonly branch: string | null;
  readonly headSha: string | null;
  readonly isDetached: boolean;
  readonly isWorktree: boolean;
  readonly files: readonly GitStatusFile[];
  readonly truncated: boolean;
}

export interface DiffLineEntry {
  readonly kind: "context" | "add" | "del";
  readonly content: string;
  readonly oldLine: number | null;
  readonly newLine: number | null;
}

export interface DiffHunkEntry {
  readonly header: string;
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  readonly lines: readonly DiffLineEntry[];
}

export interface DiffFileEntry {
  readonly path: string;
  readonly additions: number;
  readonly deletions: number;
  readonly binary?: boolean;
  readonly hunks: readonly DiffHunkEntry[];
}

export interface ThreadGitDiffResult {
  readonly branch: string | null;
  readonly worktreePath: string;
  readonly files: readonly DiffFileEntry[];
  readonly truncated: boolean;
  readonly totalBytes: number;
}

export function assertSafeRelativeGitPath(
  realCwd: string,
  rawPath: string,
): string {
  if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
    throw new PolicyError("INVALID_GIT_PATH", "filePath must not be empty");
  }
  if (rawPath.includes("\0") || /[\r\n]/.test(rawPath)) {
    throw new PolicyError("INVALID_GIT_PATH", "filePath contains invalid characters");
  }
  const normalizedInput = rawPath.replace(/\\/g, "/");
  if (
    path.isAbsolute(rawPath) ||
    normalizedInput.startsWith("/") ||
    /^[a-zA-Z]:/.test(normalizedInput)
  ) {
    throw new PolicyError(
      "INVALID_GIT_PATH",
      "filePath must be a path relative to the thread workspace",
    );
  }
  const segments = normalizedInput.split("/").filter((s) => s.length > 0);
  if (
    segments.length === 0 ||
    segments.some((s) => s === "." || s === ".." || s.toLowerCase() === ".git")
  ) {
    throw new PolicyError(
      "INVALID_GIT_PATH",
      `Disallowed relative git filePath: "${rawPath}"`,
    );
  }
  const rel = segments.join("/");
  const candidate = path.resolve(realCwd, rel);

  try {
    const lstat = fs.lstatSync(candidate);
    if (lstat.isSymbolicLink()) {
      throw new PolicyError(
        "SYMLINK_ESCAPE",
        `filePath "${rawPath}" must not be a symlink`,
      );
    }
    const realTarget = fs.realpathSync(candidate);
    if (!isPathContainedWithin(realTarget, realCwd)) {
      throw new PolicyError(
        "PATH_ESCAPE",
        `filePath "${rawPath}" escapes workspace directory`,
      );
    }
  } catch (err) {
    if (err instanceof PolicyError) throw err;
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
      throw err;
    }
    // Deleted or not-yet-created file: walk up to nearest existing ancestor directory
    let ancestor = path.dirname(candidate);
    while (!fs.existsSync(ancestor)) {
      const parent = path.dirname(ancestor);
      if (parent === ancestor) break;
      ancestor = parent;
    }
    if (fs.existsSync(ancestor)) {
      const realAncestor = fs.realpathSync(ancestor);
      if (!isPathContainedWithin(realAncestor, realCwd)) {
        throw new PolicyError(
          "PATH_ESCAPE",
          `filePath "${rawPath}" ancestor escapes workspace directory`,
        );
      }
    }
  }

  return rel;
}

function runCappedGitStdout(
  cwd: string,
  args: readonly string[],
  maxBytes: number,
  timeoutOrOptions:
    | number
    | {
        readonly timeoutMs?: number | undefined;
        readonly allowedRoots?: readonly string[] | undefined;
      } = 30_000,
): Promise<{ code: number; stdout: string; stderr: string; truncated: boolean; totalBytes: number }> {
  const timeoutMs =
    typeof timeoutOrOptions === "number"
      ? timeoutOrOptions
      : (timeoutOrOptions.timeoutMs ?? 30_000);
  const allowedRoots =
    typeof timeoutOrOptions === "number"
      ? undefined
      : timeoutOrOptions.allowedRoots;
  return new Promise((resolve, reject) => {
    try {
      assertDotGitContainedBeforeGitSpawn(cwd, allowedRoots);
    } catch (err) {
      reject(err);
      return;
    }
    const child = childProcess.spawn("git", buildHardenedGitArgs(cwd, args, allowedRoots), {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: buildHardenedGitEnv(cwd),
    });
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let truncated = false;
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new PolicyError("GIT_TIMEOUT", "git diff operation timed out"));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (truncated) return;
      const remaining = maxBytes - totalBytes;
      if (chunk.byteLength <= remaining) {
        chunks.push(chunk);
        totalBytes += chunk.byteLength;
      } else {
        if (remaining > 0) {
          chunks.push(chunk.subarray(0, remaining));
          totalBytes += remaining;
        }
        truncated = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < 32_768) stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({
        code: truncated ? 0 : (code ?? 1),
        stdout: Buffer.concat(chunks).toString("utf8").replace(/\r\n/g, "\n"),
        stderr: stderr.trim(),
        truncated,
        totalBytes,
      });
    });
  });
}

function parseNumstat(stdout: string): Map<string, { additions: number; deletions: number }> {
  const counts = new Map<string, { additions: number; deletions: number }>();
  for (const line of stdout.split("\n")) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const addRaw = parts[0]!;
    const delRaw = parts[1]!;
    const filePath = parts.slice(2).join("\t");
    const additions = addRaw === "-" ? 0 : Number.parseInt(addRaw, 10) || 0;
    const deletions = delRaw === "-" ? 0 : Number.parseInt(delRaw, 10) || 0;
    const prev = counts.get(filePath);
    if (prev) {
      counts.set(filePath, {
        additions: prev.additions + additions,
        deletions: prev.deletions + deletions,
      });
    } else {
      counts.set(filePath, { additions, deletions });
    }
  }
  return counts;
}

export async function getThreadGitStatus(
  cwd: string,
  options?: {
    readonly isWorktree?: boolean;
    readonly grantedFolders?: readonly string[];
  },
): Promise<ThreadGitStatusResult> {
  const realCwd = fs.realpathSync(cwd);
  const allowedRoots = options?.grantedFolders;
  const topOut = await runGitCommand(realCwd, ["rev-parse", "--show-toplevel"], {
    allowedRoots,
  });
  if (topOut.code !== 0 || !topOut.stdout.trim()) {
    return {
      isGitRepo: false,
      repoRoot: null,
      worktreePath: realCwd,
      branch: null,
      headSha: null,
      isDetached: false,
      isWorktree: Boolean(options?.isWorktree),
      files: [],
      truncated: false,
    };
  }
  const repoRoot = fs.realpathSync(topOut.stdout.trim());

  const [headOut, branchOut, statusOut, stagedNumOut, unstagedNumOut] =
    await Promise.all([
      runGitCommand(realCwd, ["rev-parse", "--verify", "-q", "HEAD"], {
        allowedRoots,
      }),
      runGitCommand(realCwd, ["symbolic-ref", "--short", "-q", "HEAD"], {
        allowedRoots,
      }),
      runGitCommand(
        realCwd,
        ["status", "--porcelain=v1", "-uall", "-z", "--", "."],
        { allowedRoots },
      ),
      runGitCommand(
        realCwd,
        ["diff", "--numstat", "--relative", "--cached", "--", "."],
        { allowedRoots },
      ),
      runGitCommand(realCwd, ["diff", "--numstat", "--relative", "--", "."], {
        allowedRoots,
      }),
    ]);

  const relCwdFromRoot = path.relative(repoRoot, realCwd).replace(/\\/g, "/");
  const cwdPrefix =
    relCwdFromRoot && relCwdFromRoot !== "." && !relCwdFromRoot.startsWith("..")
      ? `${relCwdFromRoot}/`
      : "";

  const headSha =
    headOut.code === 0 && headOut.stdout.trim() ? headOut.stdout.trim() : null;
  const branch =
    branchOut.code === 0 && branchOut.stdout.trim()
      ? branchOut.stdout.trim()
      : null;
  const isDetached = headSha !== null && branch === null;

  const stagedCounts =
    stagedNumOut.code === 0 ? parseNumstat(stagedNumOut.stdout) : new Map();
  const unstagedCounts =
    unstagedNumOut.code === 0 ? parseNumstat(unstagedNumOut.stdout) : new Map();

  const files: GitStatusFile[] = [];
  let truncated = false;
  if (statusOut.code === 0 && statusOut.stdout.length > 0) {
    const tokens = statusOut.stdout.split("\0");
    let i = 0;
    while (i < tokens.length) {
      const entry = tokens[i]!;
      i += 1;
      if (entry.length < 4) continue;
      const indexStatus = entry[0]!;
      const worktreeStatus = entry[1]!;
      let filePath = entry.slice(3);
      if (indexStatus === "R" || indexStatus === "C") {
        // -z format emits the source path as the next NUL token for R/C
        if (i < tokens.length) {
          i += 1;
        }
      }
      if (cwdPrefix) {
        if (!filePath.startsWith(cwdPrefix)) continue;
        filePath = filePath.slice(cwdPrefix.length);
      }
      if (!filePath) continue;
      if (files.length >= MAX_GIT_STATUS_FILES) {
        truncated = true;
        break;
      }
      const untracked = indexStatus === "?" && worktreeStatus === "?";
      const staged = !untracked && indexStatus !== " ";
      const unstaged = !untracked && worktreeStatus !== " ";
      const st = stagedCounts.get(filePath);
      const un = unstagedCounts.get(filePath);
      files.push({
        path: filePath,
        indexStatus,
        worktreeStatus,
        staged,
        unstaged,
        untracked,
        additions: (st?.additions ?? 0) + (un?.additions ?? 0),
        deletions: (st?.deletions ?? 0) + (un?.deletions ?? 0),
      });
    }
  }

  return {
    isGitRepo: true,
    repoRoot,
    worktreePath: realCwd,
    branch,
    headSha,
    isDetached,
    isWorktree: Boolean(options?.isWorktree),
    files,
    truncated,
  };
}

export function parseUnifiedDiff(rawDiff: string): {
  readonly files: DiffFileEntry[];
  readonly truncatedByCap: boolean;
} {
  const files: DiffFileEntry[] = [];
  let truncatedByCap = false;
  if (!rawDiff.trim()) {
    return { files, truncatedByCap };
  }

  const lines = rawDiff.split("\n");
  let currentPath: string | null = null;
  let currentHunks: DiffHunkEntry[] = [];
  let currentAdditions = 0;
  let currentDeletions = 0;
  let currentBinary = false;
  let currentFileLines = 0;
  let currentHunk: {
    header: string;
    oldStart: number;
    oldLines: number;
    newStart: number;
    newLines: number;
    lines: DiffLineEntry[];
  } | null = null;
  let oldLine = 0;
  let newLine = 0;

  const flushHunk = () => {
    if (currentHunk) {
      currentHunks.push(currentHunk);
      currentHunk = null;
    }
  };

  const flushFile = () => {
    flushHunk();
    if (currentPath !== null) {
      files.push({
        path: currentPath,
        additions: currentBinary ? 0 : currentAdditions,
        deletions: currentBinary ? 0 : currentDeletions,
        ...(currentBinary ? { binary: true } : {}),
        hunks: currentBinary ? [] : currentHunks,
      });
    }
    currentPath = null;
    currentHunks = [];
    currentAdditions = 0;
    currentDeletions = 0;
    currentBinary = false;
    currentFileLines = 0;
  };

  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      flushFile();
      const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(line);
      currentPath = m ? m[2]! : line.slice("diff --git ".length).trim();
      continue;
    }
    if (currentPath === null) continue;

    if (line.startsWith("+++ b/")) {
      currentPath = line.slice("+++ b/".length);
      continue;
    }
    if (line.startsWith("--- ") || line.startsWith("index ")) {
      continue;
    }
    if (
      line.startsWith("Binary files ") ||
      line === "GIT binary patch"
    ) {
      currentBinary = true;
      currentHunks = [];
      currentHunk = null;
      continue;
    }
    if (currentBinary) continue;

    const hunkMatch = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (hunkMatch) {
      flushHunk();
      if (currentHunks.length >= MAX_DIFF_HUNKS_PER_FILE) {
        truncatedByCap = true;
        continue;
      }
      oldLine = Number.parseInt(hunkMatch[1]!, 10);
      const oldLines = hunkMatch[2] ? Number.parseInt(hunkMatch[2], 10) : 1;
      newLine = Number.parseInt(hunkMatch[3]!, 10);
      const newLines = hunkMatch[4] ? Number.parseInt(hunkMatch[4], 10) : 1;
      currentHunk = {
        header: line,
        oldStart: oldLine,
        oldLines,
        newStart: newLine,
        newLines,
        lines: [],
      };
      continue;
    }

    if (!currentHunk) continue;
    if (currentFileLines >= MAX_DIFF_LINES_PER_FILE) {
      truncatedByCap = true;
      continue;
    }
    if (line.startsWith("+")) {
      currentAdditions += 1;
      currentFileLines += 1;
      currentHunk.lines.push({
        kind: "add",
        content: line.slice(1),
        oldLine: null,
        newLine,
      });
      newLine += 1;
    } else if (line.startsWith("-")) {
      currentDeletions += 1;
      currentFileLines += 1;
      currentHunk.lines.push({
        kind: "del",
        content: line.slice(1),
        oldLine,
        newLine: null,
      });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      currentFileLines += 1;
      currentHunk.lines.push({
        kind: "context",
        content: line.slice(1),
        oldLine,
        newLine,
      });
      oldLine += 1;
      newLine += 1;
    }
  }
  flushFile();

  return { files, truncatedByCap };
}

export async function getThreadGitDiff(
  cwd: string,
  options?: {
    readonly scope?: "all" | "staged" | "unstaged";
    readonly filePath?: string;
    readonly grantedFolders?: readonly string[];
  },
): Promise<ThreadGitDiffResult> {
  const realCwd = fs.realpathSync(cwd);
  const allowedRoots = options?.grantedFolders;
  const relPath =
    options?.filePath !== undefined && options.filePath.trim().length > 0
      ? assertSafeRelativeGitPath(realCwd, options.filePath)
      : undefined;
  const scope = options?.scope ?? "all";

  const [headOut, branchOut] = await Promise.all([
    runGitCommand(realCwd, ["rev-parse", "--verify", "-q", "HEAD"], {
      allowedRoots,
    }),
    runGitCommand(realCwd, ["symbolic-ref", "--short", "-q", "HEAD"], {
      allowedRoots,
    }),
  ]);
  const hasHead = headOut.code === 0 && Boolean(headOut.stdout.trim());
  const branch =
    branchOut.code === 0 && branchOut.stdout.trim()
      ? branchOut.stdout.trim()
      : null;

  const baseArgs = [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--relative",
    "--unified=3",
  ];
  const pathSuffix = relPath ? ["--", relPath] : ["--", "."];

  let combinedStdout = "";
  let totalBytes = 0;
  let truncated = false;

  if (scope === "staged") {
    const res = await runCappedGitStdout(
      realCwd,
      [...baseArgs, "--cached", ...pathSuffix],
      MAX_GIT_DIFF_BYTES,
      { allowedRoots },
    );
    if (res.code !== 0) {
      throw new PolicyError("GIT_DIFF_FAILED", res.stderr || "git diff failed");
    }
    combinedStdout = res.stdout;
    totalBytes = res.totalBytes;
    truncated = res.truncated;
  } else if (scope === "unstaged") {
    const res = await runCappedGitStdout(
      realCwd,
      [...baseArgs, ...pathSuffix],
      MAX_GIT_DIFF_BYTES,
      { allowedRoots },
    );
    if (res.code !== 0) {
      throw new PolicyError("GIT_DIFF_FAILED", res.stderr || "git diff failed");
    }
    combinedStdout = res.stdout;
    totalBytes = res.totalBytes;
    truncated = res.truncated;
  } else if (hasHead) {
    const res = await runCappedGitStdout(
      realCwd,
      [...baseArgs, "HEAD", ...pathSuffix],
      MAX_GIT_DIFF_BYTES,
      { allowedRoots },
    );
    if (res.code !== 0) {
      throw new PolicyError("GIT_DIFF_FAILED", res.stderr || "git diff failed");
    }
    combinedStdout = res.stdout;
    totalBytes = res.totalBytes;
    truncated = res.truncated;
  } else {
    // Unborn repository: combine --cached and unstaged diffs within shared byte cap
    const stagedRes = await runCappedGitStdout(
      realCwd,
      [...baseArgs, "--cached", ...pathSuffix],
      MAX_GIT_DIFF_BYTES,
      { allowedRoots },
    );
    if (stagedRes.code !== 0) {
      throw new PolicyError("GIT_DIFF_FAILED", stagedRes.stderr || "git diff failed");
    }
    totalBytes += stagedRes.totalBytes;
    truncated = stagedRes.truncated;
    const remaining = Math.max(0, MAX_GIT_DIFF_BYTES - totalBytes);
    if (!truncated && remaining > 0) {
      const unstagedRes = await runCappedGitStdout(
        realCwd,
        [...baseArgs, ...pathSuffix],
        remaining,
        { allowedRoots },
      );
      if (unstagedRes.code !== 0) {
        throw new PolicyError(
          "GIT_DIFF_FAILED",
          unstagedRes.stderr || "git diff failed",
        );
      }
      combinedStdout = [stagedRes.stdout, unstagedRes.stdout]
        .filter(Boolean)
        .join("\n");
      totalBytes += unstagedRes.totalBytes;
      truncated = unstagedRes.truncated;
    } else {
      combinedStdout = stagedRes.stdout;
    }
  }

  const parsed = parseUnifiedDiff(combinedStdout);
  return {
    branch,
    worktreePath: realCwd,
    files: parsed.files,
    truncated: truncated || parsed.truncatedByCap,
    totalBytes,
  };
}

export async function stageThreadGitFiles(
  cwd: string,
  options: {
    readonly filePaths?: readonly string[];
    readonly all?: boolean;
    readonly grantedFolders?: readonly string[];
  },
): Promise<{ readonly staged: boolean }> {
  if (options.all !== undefined && typeof options.all !== "boolean") {
    throw new PolicyError("INVALID_ARGUMENT", "all must be a boolean");
  }
  const realCwd = fs.realpathSync(cwd);
  const allowedRoots = options.grantedFolders;
  if (options.all === true) {
    const res = await runGitCommand(realCwd, ["add", "-A", "--", "."], {
      allowedRoots,
    });
    if (res.code !== 0) {
      throw new PolicyError("GIT_STAGE_FAILED", res.stderr || "git add failed");
    }
    return { staged: true };
  }
  const relPaths = (options.filePaths ?? []).map((p) =>
    assertSafeRelativeGitPath(realCwd, p),
  );
  if (relPaths.length === 0) {
    return { staged: false };
  }
  const res = await runGitCommand(realCwd, ["add", "--", ...relPaths], {
    allowedRoots,
  });
  if (res.code !== 0) {
    throw new PolicyError("GIT_STAGE_FAILED", res.stderr || "git add failed");
  }
  return { staged: true };
}

export async function unstageThreadGitFiles(
  cwd: string,
  options: {
    readonly filePaths?: readonly string[];
    readonly all?: boolean;
    readonly grantedFolders?: readonly string[];
  },
): Promise<{ readonly unstaged: boolean }> {
  if (options.all !== undefined && typeof options.all !== "boolean") {
    throw new PolicyError("INVALID_ARGUMENT", "all must be a boolean");
  }
  const realCwd = fs.realpathSync(cwd);
  const allowedRoots = options.grantedFolders;
  const headOut = await runGitCommand(realCwd, ["rev-parse", "--verify", "-q", "HEAD"], {
    allowedRoots,
  });
  const hasHead = headOut.code === 0 && Boolean(headOut.stdout.trim());

  if (options.all === true) {
    const args = hasHead
      ? ["reset", "HEAD", "--", "."]
      : ["rm", "-r", "--cached", "--", "."];
    const res = await runGitCommand(realCwd, args, { allowedRoots });
    if (res.code !== 0) {
      if (!hasHead && /did not match any files/i.test(res.stderr)) {
        return { unstaged: true };
      }
      throw new PolicyError(
        "GIT_UNSTAGE_FAILED",
        res.stderr || "git unstage failed",
      );
    }
    return { unstaged: true };
  }

  const relPaths = (options.filePaths ?? []).map((p) =>
    assertSafeRelativeGitPath(realCwd, p),
  );
  if (relPaths.length === 0) {
    return { unstaged: false };
  }
  const args = hasHead
    ? ["reset", "HEAD", "--", ...relPaths]
    : ["rm", "--cached", "--", ...relPaths];
  const res = await runGitCommand(realCwd, args, { allowedRoots });
  if (res.code !== 0) {
    throw new PolicyError(
      "GIT_UNSTAGE_FAILED",
      res.stderr || "git unstage failed",
    );
  }
  return { unstaged: true };
}

export async function revertThreadGitFile(
  cwd: string,
  options: {
    readonly filePath: string;
    readonly includeUntracked?: boolean;
    readonly grantedFolders?: readonly string[];
  },
): Promise<{ readonly reverted: boolean }> {
  if (
    options.includeUntracked !== undefined &&
    typeof options.includeUntracked !== "boolean"
  ) {
    throw new PolicyError(
      "INVALID_ARGUMENT",
      "includeUntracked must be a boolean",
    );
  }
  const includeUntracked = options.includeUntracked === true;
  const realCwd = fs.realpathSync(cwd);
  const allowedRoots = options.grantedFolders;
  const relPath = assertSafeRelativeGitPath(realCwd, options.filePath);

  const statusOut = await runGitCommand(
    realCwd,
    ["status", "--porcelain=v1", "-z", "--", relPath],
    { allowedRoots },
  );
  if (statusOut.code !== 0) {
    throw new PolicyError(
      "GIT_REVERT_FAILED",
      statusOut.stderr || "git status failed",
    );
  }
  const firstEntry = statusOut.stdout.split("\0").find((e) => e.length >= 4);
  if (!firstEntry) {
    return { reverted: false };
  }
  const indexStatus = firstEntry[0]!;
  const worktreeStatus = firstEntry[1]!;

  if (indexStatus === "?" && worktreeStatus === "?") {
    if (!includeUntracked) {
      throw new PolicyError(
        "REVERT_REQUIRES_CONFIRMATION",
        `Reverting untracked file "${relPath}" deletes it from disk; confirm with includeUntracked: true`,
      );
    }
    const target = path.resolve(realCwd, relPath);
    if (fs.existsSync(target)) {
      const st = fs.lstatSync(target);
      if (st.isSymbolicLink()) {
        throw new PolicyError("SYMLINK_ESCAPE", "Cannot delete symlink target");
      }
      const realTarget = fs.realpathSync(target);
      if (!isPathContainedWithin(realTarget, realCwd)) {
        throw new PolicyError("PATH_ESCAPE", "Target escapes workspace directory");
      }
      fs.rmSync(realTarget, { force: true });
    }
    return { reverted: true };
  }

  if (indexStatus === "A") {
    if (!includeUntracked) {
      throw new PolicyError(
        "REVERT_REQUIRES_CONFIRMATION",
        `Reverting newly added file "${relPath}" deletes it from disk; confirm with includeUntracked: true`,
      );
    }
    const rmRes = await runGitCommand(
      realCwd,
      ["rm", "--cached", "--", relPath],
      { allowedRoots },
    );
    if (rmRes.code !== 0) {
      throw new PolicyError(
        "GIT_REVERT_FAILED",
        rmRes.stderr || "git rm --cached failed",
      );
    }
    const target = path.resolve(realCwd, relPath);
    if (fs.existsSync(target)) {
      const st = fs.lstatSync(target);
      if (!st.isSymbolicLink()) {
        const realTarget = fs.realpathSync(target);
        if (isPathContainedWithin(realTarget, realCwd)) {
          fs.rmSync(realTarget, { force: true });
        }
      }
    }
    return { reverted: true };
  }

  const res = await runGitCommand(realCwd, ["checkout", "--", relPath], {
    allowedRoots,
  });
  if (res.code !== 0) {
    throw new PolicyError(
      "GIT_REVERT_FAILED",
      res.stderr || "git checkout revert failed",
    );
  }
  return { reverted: true };
}
