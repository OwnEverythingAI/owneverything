import { spawn } from "node:child_process";
import { PolicyError, assertGrantedNewChildPath, assertGrantedWorkingDir } from "./policy.ts";

export interface WorktreeRequest {
  readonly repoDir: string;
  readonly worktreePath: string;
  readonly branchName?: string | undefined;
  readonly grantedFolders: readonly string[];
}

export interface WorktreeResult {
  readonly worktreePath: string;
  readonly branchName: string | null;
}

const SAFE_BRANCH_PATTERN = /^[a-zA-Z0-9._/-]{1,120}$/;

function runGit(
  cwd: string,
  args: readonly string[],
  timeoutMs = 30_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn("git", [...args], {
      cwd,
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: process.env["HOME"] ?? cwd,
        LANG: process.env["LANG"] ?? "en_US.UTF-8",
        GIT_TERMINAL_PROMPT: "0",
      },
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
      reject(new PolicyError("GIT_TIMEOUT", "git worktree operation timed out"));
    }, timeoutMs);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < 32_768) stdout += chunk.toString("utf8");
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
      resolve({ code: code ?? 1, stdout: stdout.trim(), stderr: stderr.trim() });
    });
  });
}

export async function createGrantedWorktree(
  req: WorktreeRequest,
): Promise<WorktreeResult> {
  const realRepo = assertGrantedWorkingDir(req.repoDir, req.grantedFolders);
  const safeWorktreePath = assertGrantedNewChildPath(
    req.worktreePath,
    req.grantedFolders,
  );

  let branchName: string | null = null;
  const gitArgs = ["worktree", "add"];
  if (req.branchName) {
    if (
      !SAFE_BRANCH_PATTERN.test(req.branchName) ||
      req.branchName.startsWith("-") ||
      req.branchName.includes("..")
    ) {
      throw new PolicyError("INVALID_BRANCH_NAME", "Invalid git branch name");
    }
    branchName = req.branchName;
    gitArgs.push("-b", branchName, safeWorktreePath);
  } else {
    gitArgs.push("--detach", safeWorktreePath);
  }

  const out = await runGit(realRepo, gitArgs);
  if (out.code !== 0) {
    throw new PolicyError(
      "GIT_WORKTREE_FAILED",
      out.stderr || out.stdout || `git worktree add failed (${out.code})`,
    );
  }

  return { worktreePath: safeWorktreePath, branchName };
}

export async function removeGrantedWorktree(req: {
  readonly repoDir: string;
  readonly worktreePath: string;
  readonly grantedFolders: readonly string[];
}): Promise<void> {
  const realRepo = assertGrantedWorkingDir(req.repoDir, req.grantedFolders);
  const realWorktree = assertGrantedWorkingDir(
    req.worktreePath,
    req.grantedFolders,
  );

  const out = await runGit(realRepo, [
    "worktree",
    "remove",
    "--force",
    realWorktree,
  ]);
  if (out.code !== 0) {
    throw new PolicyError(
      "GIT_WORKTREE_REMOVE_FAILED",
      out.stderr || out.stdout || `git worktree remove failed (${out.code})`,
    );
  }
}
