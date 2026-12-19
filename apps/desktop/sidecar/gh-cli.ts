import childProcess from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  PolicyError,
  assertGrantedNewChildPath,
  assertGrantedWorkingDir,
} from "./policy.ts";
import {
  registerLocalRepository,
  type RegisterLocalRepositoryResult,
} from "./repo-registry.ts";
import type { ThreadStore } from "./store/thread-store.ts";
import type { GhProbeResult, GhRepoEntry } from "./types.ts";

export const GH_CLI_TIMEOUT_MS = 15_000;

const SAFE_GH_OWNER_WITH_NAME_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const SAFE_GH_ORG_RE = /^[A-Za-z0-9._-]+$/;

export interface GhExecOptions {
  readonly cwd?: string;
  readonly env: NodeJS.ProcessEnv;
  readonly timeout: number;
  readonly shell: false;
}

export type GhExecFileFn = (
  file: string,
  args: readonly string[],
  options: GhExecOptions,
) => Promise<{
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly enoent?: boolean;
}>;

function buildGhEnv(resolvedPath?: string): NodeJS.ProcessEnv {
  const effectivePath =
    typeof resolvedPath === "string" && resolvedPath.trim().length > 0
      ? resolvedPath
      : (process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin");

  const env: NodeJS.ProcessEnv = {
    PATH: effectivePath,
    GH_PROMPT_DISABLED: "1",
    GIT_TERMINAL_PROMPT: "0",
    NO_COLOR: "1",
  };

  for (const key of [
    "HOME",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "XDG_CONFIG_HOME",
    "XDG_DATA_HOME",
    "GH_CONFIG_DIR",
    "SSH_AUTH_SOCK",
    "SSL_CERT_FILE",
    "SSL_CERT_DIR",
    "USERPROFILE",
    "APPDATA",
    "LOCALAPPDATA",
    "SYSTEMROOT",
    "TEMP",
    "TMP",
  ]) {
    const val = process.env[key];
    if (typeof val === "string" && val.length > 0) {
      env[key] = val;
    }
  }
  return env;
}

const defaultExecGhFile: GhExecFileFn = (file, args, options) => {
  return new Promise((resolve, reject) => {
    childProcess.execFile(
      file,
      args as string[],
      {
        cwd: options.cwd,
        env: options.env,
        timeout: options.timeout,
        shell: false,
        maxBuffer: 2 * 1024 * 1024,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({
            code: 0,
            stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
            stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
          });
          return;
        }
        const errno = err as NodeJS.ErrnoException & {
          code?: number | string;
          killed?: boolean;
        };
        if (errno.code === "ENOENT") {
          resolve({
            code: 127,
            stdout: "",
            stderr: "",
            enoent: true,
          });
          return;
        }
        if (typeof errno.code === "number") {
          resolve({
            code: errno.code,
            stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
            stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
          });
          return;
        }
        if (errno.killed) {
          reject(new PolicyError("GH_TIMEOUT", "GitHub CLI command timed out"));
          return;
        }
        resolve({
          code: 1,
          stdout: typeof stdout === "string" ? stdout : String(stdout ?? ""),
          stderr: typeof stderr === "string" ? stderr : String(stderr ?? ""),
        });
      },
    );
  });
};

export function validateGhOwnerWithName(ownerWithName: string): {
  readonly ownerWithName: string;
  readonly owner: string;
  readonly repoName: string;
} {
  if (typeof ownerWithName !== "string") {
    throw new PolicyError(
      "INVALID_ARGUMENT",
      "ownerWithName must be a string in 'owner/name' format",
    );
  }
  const trimmed = ownerWithName.trim();
  if (!SAFE_GH_OWNER_WITH_NAME_RE.test(trimmed)) {
    throw new PolicyError(
      "INVALID_ARGUMENT",
      `Invalid GitHub repository slug: "${trimmed}"`,
    );
  }
  const [owner, repoName] = trimmed.split("/") as [string, string];
  if (
    !owner ||
    !repoName ||
    owner === "." ||
    owner === ".." ||
    owner.startsWith("-") ||
    repoName === "." ||
    repoName === ".." ||
    repoName.startsWith("-")
  ) {
    throw new PolicyError(
      "INVALID_ARGUMENT",
      `Invalid GitHub repository slug: "${trimmed}"`,
    );
  }
  return { ownerWithName: trimmed, owner, repoName };
}

function validateGhOrg(org: string): string {
  const trimmed = org.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.startsWith("-") ||
    !SAFE_GH_ORG_RE.test(trimmed)
  ) {
    throw new PolicyError(
      "INVALID_ARGUMENT",
      `Invalid GitHub organization/owner: "${trimmed}"`,
    );
  }
  return trimmed;
}

export async function ghProbe(options?: {
  readonly resolvedPath?: string | undefined;
  readonly execFileFn?: GhExecFileFn | undefined;
}): Promise<GhProbeResult> {
  const execFn = options?.execFileFn ?? defaultExecGhFile;
  try {
    const res = await execFn(
      "gh",
      ["auth", "status", "--hostname", "github.com"],
      {
        env: buildGhEnv(options?.resolvedPath),
        timeout: GH_CLI_TIMEOUT_MS,
        shell: false,
      },
    );
    if (res.enoent) {
      return {
        installed: false,
        authenticated: false,
        username: null,
      };
    }
    if (res.code !== 0) {
      return {
        installed: true,
        authenticated: false,
        username: null,
        error: "GitHub CLI is not authenticated for github.com",
      };
    }
    const combined = `${res.stdout}\n${res.stderr}`;
    const match =
      /Logged in to [^\s]+ (?:account|as) ([A-Za-z0-9-]+)\b/i.exec(combined) ??
      /account ([A-Za-z0-9-]+)\b/i.exec(combined);
    return {
      installed: true,
      authenticated: true,
      username: match?.[1] ?? null,
    };
  } catch (err) {
    if (err instanceof PolicyError && err.code === "GH_TIMEOUT") {
      return {
        installed: true,
        authenticated: false,
        username: null,
        error: "GitHub CLI status check timed out",
      };
    }
    return {
      installed: false,
      authenticated: false,
      username: null,
      error: "GitHub CLI unavailable",
    };
  }
}

export async function ghList(options?: {
  readonly org?: string | undefined;
  readonly query?: string | undefined;
  readonly limit?: number | undefined;
  readonly resolvedPath?: string | undefined;
  readonly execFileFn?: GhExecFileFn | undefined;
}): Promise<GhRepoEntry[]> {
  const execFn = options?.execFileFn ?? defaultExecGhFile;
  const org =
    typeof options?.org === "string" && options.org.trim().length > 0
      ? validateGhOrg(options.org)
      : undefined;
  const limit =
    typeof options?.limit === "number" && Number.isFinite(options.limit)
      ? Math.max(1, Math.min(100, Math.floor(options.limit)))
      : 50;

  const args = [
    "repo",
    "list",
    ...(org ? [org] : []),
    "--json",
    "nameWithOwner,url,isPrivate,defaultBranchRef",
    "--limit",
    String(limit),
  ];

  const res = await execFn("gh", args, {
    env: buildGhEnv(options?.resolvedPath),
    timeout: GH_CLI_TIMEOUT_MS,
    shell: false,
  });

  if (res.enoent) {
    throw new PolicyError(
      "GH_CLI_NOT_INSTALLED",
      "GitHub CLI (gh) is not installed",
    );
  }
  if (res.code !== 0) {
    throw new PolicyError(
      "GH_CLI_FAILED",
      "Failed to list repositories via GitHub CLI",
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(res.stdout);
  } catch {
    throw new PolicyError(
      "GH_CLI_FAILED",
      "GitHub CLI returned malformed JSON output",
    );
  }

  if (!Array.isArray(parsed)) {
    throw new PolicyError(
      "GH_CLI_FAILED",
      "GitHub CLI returned unexpected output shape",
    );
  }

  const query =
    typeof options?.query === "string" && options.query.trim().length > 0
      ? options.query.trim().toLowerCase()
      : null;

  const entries: GhRepoEntry[] = [];
  for (const raw of parsed) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const item = raw as Record<string, unknown>;
    const nameWithOwner =
      typeof item["nameWithOwner"] === "string"
        ? item["nameWithOwner"]
        : "";
    const url = typeof item["url"] === "string" ? item["url"] : "";
    if (!nameWithOwner || !url) continue;
    const defaultBranchRef =
      item["defaultBranchRef"] &&
      typeof item["defaultBranchRef"] === "object" &&
      !Array.isArray(item["defaultBranchRef"])
        ? (item["defaultBranchRef"] as Record<string, unknown>)
        : null;
    const defaultBranch =
      typeof defaultBranchRef?.["name"] === "string"
        ? defaultBranchRef["name"]
        : null;
    if (
      query &&
      !nameWithOwner.toLowerCase().includes(query) &&
      !url.toLowerCase().includes(query)
    ) {
      continue;
    }
    entries.push({
      nameWithOwner,
      url,
      isPrivate: Boolean(item["isPrivate"]),
      defaultBranch,
    });
  }

  return entries;
}

export interface GhCloneParams {
  readonly workspaceConnectionId: string;
  readonly memberId: string;
  readonly ownerWithName: string;
  readonly targetParentDir: string;
  readonly targetDir?: string | undefined;
  readonly grantedFolders: readonly string[];
  readonly store: ThreadStore;
  readonly name?: string | undefined;
  readonly shortTag?: string | undefined;
  readonly resolvedPath?: string | undefined;
  readonly execFileFn?: GhExecFileFn | undefined;
}

export async function ghClone(
  params: GhCloneParams,
): Promise<RegisterLocalRepositoryResult> {
  const { ownerWithName, repoName } = validateGhOwnerWithName(
    params.ownerWithName,
  );
  const execFn = params.execFileFn ?? defaultExecGhFile;
  let destDir: string;

  if (params.targetDir !== undefined && params.targetDir.trim().length > 0) {
    const realTargetDir = assertGrantedWorkingDir(
      params.targetDir,
      params.grantedFolders,
    );
    if (path.basename(realTargetDir) !== repoName) {
      throw new PolicyError(
        "INVALID_ARGUMENT",
        `Prepared clone directory basename must match repository name '${repoName}'`,
      );
    }
    if (fs.readdirSync(realTargetDir).length > 0) {
      throw new PolicyError(
        "CONFLICT",
        `Target directory is not empty: ${realTargetDir}`,
      );
    }
    destDir = realTargetDir;
    const stagingDir = fs.mkdtempSync(path.join(realTargetDir, ".oe-clone-"));
    const stagedRepoDir = path.join(stagingDir, repoName);
    let cloneMoved = false;
    try {
      const res = await execFn(
        "gh",
        ["repo", "clone", ownerWithName, stagedRepoDir, "--"],
        {
          cwd: realTargetDir,
          env: buildGhEnv(params.resolvedPath),
          timeout: GH_CLI_TIMEOUT_MS,
          shell: false,
        },
      );

      if (res.enoent) {
        throw new PolicyError(
          "GH_CLI_NOT_INSTALLED",
          "GitHub CLI (gh) is not installed",
        );
      }
      if (res.code !== 0) {
        throw new PolicyError(
          "GH_CLONE_FAILED",
          `Failed to clone ${ownerWithName} via GitHub CLI`,
        );
      }
      if (!fs.existsSync(stagedRepoDir)) {
        throw new PolicyError(
          "GH_CLONE_FAILED",
          `Cloned repository directory is missing in staging path: ${stagedRepoDir}`,
        );
      }
      for (const entry of fs.readdirSync(stagedRepoDir)) {
        fs.renameSync(
          path.join(stagedRepoDir, entry),
          path.join(realTargetDir, entry),
        );
      }
      cloneMoved = true;
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
      if (!cloneMoved) {
        try {
          if (fs.readdirSync(realTargetDir).length === 0) {
            fs.rmdirSync(realTargetDir);
          }
        } catch {
          // best-effort cleanup of empty prepared directory
        }
      }
    }
  } else {
    const realParentDir = assertGrantedWorkingDir(
      params.targetParentDir,
      params.grantedFolders,
    );
    destDir = assertGrantedNewChildPath(
      path.join(realParentDir, repoName),
      params.grantedFolders,
    );
    if (fs.existsSync(destDir)) {
      throw new PolicyError(
        "CONFLICT",
        `Target directory already exists: ${destDir}`,
      );
    }

    const stagingDir = fs.mkdtempSync(path.join(realParentDir, ".oe-clone-"));
    const stagedRepoDir = path.join(stagingDir, repoName);
    try {
      const res = await execFn(
        "gh",
        ["repo", "clone", ownerWithName, stagedRepoDir, "--"],
        {
          cwd: realParentDir,
          env: buildGhEnv(params.resolvedPath),
          timeout: GH_CLI_TIMEOUT_MS,
          shell: false,
        },
      );

      if (res.enoent) {
        throw new PolicyError(
          "GH_CLI_NOT_INSTALLED",
          "GitHub CLI (gh) is not installed",
        );
      }
      if (res.code !== 0) {
        throw new PolicyError(
          "GH_CLONE_FAILED",
          `Failed to clone ${ownerWithName} via GitHub CLI`,
        );
      }
      if (!fs.existsSync(stagedRepoDir)) {
        throw new PolicyError(
          "GH_CLONE_FAILED",
          `Cloned repository directory is missing in staging path: ${stagedRepoDir}`,
        );
      }
      if (fs.existsSync(destDir)) {
        throw new PolicyError(
          "CONFLICT",
          `Target directory already exists: ${destDir}`,
        );
      }
      fs.renameSync(stagedRepoDir, destDir);
    } finally {
      fs.rmSync(stagingDir, { recursive: true, force: true });
    }
  }

  const registered = await registerLocalRepository({
    store: params.store,
    workspaceConnectionId: params.workspaceConnectionId,
    memberId: params.memberId,
    grantedFolders: params.grantedFolders,
    folderPath: destDir,
    ...(params.name !== undefined ? { name: params.name } : {}),
    ...(params.shortTag !== undefined ? { shortTag: params.shortTag } : {}),
    confirmAmbiguousRemote: true,
  });

  if (!registered.repository || !registered.checkout) {
    throw new PolicyError(
      "GH_CLONE_FAILED",
      "Failed to register cloned repository",
    );
  }

  return {
    repository: registered.repository,
    checkout: registered.checkout,
  };
}
