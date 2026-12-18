import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { getThreadGitDiff, getThreadGitStatus } from "./git-inspector.ts";
import { PolicyError } from "./policy.ts";
import {
  createGrantedWorktree,
  inspectGitRepository,
  inspectGrantedWorktree,
  removeGrantedWorktree,
  resolveManagedWorktreePath,
} from "./worktree.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_TERMINAL_PROMPT: "0",
    },
  }).trim();
}

function initRepo(dir: string, withCommit = true): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  if (withCommit) {
    fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
    git(dir, "add", "README.md");
    git(dir, "commit", "-m", "initial commit");
  }
  return fs.realpathSync(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("worktree & repository containment", () => {
  it("inspects git repository, detects non-git dirs, and blocks .git symlink escape outside grant", async () => {
    const root = makeTempDir("wt-inspect-");
    const repoDir = initRepo(path.join(root, "repo"));
    const plainDir = path.join(root, "plain");
    fs.mkdirSync(plainDir, { recursive: true });

    const repoInfo = await inspectGitRepository(repoDir, [root]);
    assert.equal(repoInfo.isGitRepo, true);
    assert.equal(repoInfo.repoRoot, repoDir);
    assert.equal(repoInfo.currentBranch, "main");
    assert.ok(repoInfo.headSha);
    assert.equal(repoInfo.isDetached, false);
    assert.equal(repoInfo.dirtyFileCount, 0);
    assert.ok(repoInfo.branches.includes("main"));

    const plainInfo = await inspectGitRepository(plainDir, [root]);
    assert.equal(plainInfo.isGitRepo, false);
    assert.equal(plainInfo.repoRoot, null);

    // Symlinked subdir pointing inside an outside git repo must be rejected when toplevel is ungranted
    const outsideRoot = makeTempDir("wt-outside-");
    const outsideRepo = initRepo(path.join(outsideRoot, "outside-repo"));
    const nestedOutside = path.join(outsideRepo, "sub");
    fs.mkdirSync(nestedOutside);
    const linkInsideGrant = path.join(root, "linked-sub");
    fs.symlinkSync(nestedOutside, linkInsideGrant);

    await assert.rejects(
      () => inspectGitRepository(linkInsideGrant, [root]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
    );

    // Symlinked .git -> /outside/repo/.git inside a granted dir must be rejected
    const sneakySymlinkGit = path.join(root, "sneaky-symlink-git");
    fs.mkdirSync(sneakySymlinkGit, { recursive: true });
    fs.symlinkSync(path.join(outsideRepo, ".git"), path.join(sneakySymlinkGit, ".git"));
    await assert.rejects(
      () => inspectGitRepository(sneakySymlinkGit, [root]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
    );

    // .git text file with `gitdir: /outside/repo/.git` inside a granted dir must be rejected
    const sneakyPointerGit = path.join(root, "sneaky-pointer-git");
    fs.mkdirSync(sneakyPointerGit, { recursive: true });
    fs.writeFileSync(
      path.join(sneakyPointerGit, ".git"),
      `gitdir: ${path.join(outsideRepo, ".git")}\n`,
    );
    await assert.rejects(
      () => inspectGitRepository(sneakyPointerGit, [root]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
    );
  });

  it("enforces GIT_NO_HEAD, branch/ref injection guards, and managed worktree containment", async () => {
    const root = makeTempDir("wt-create-");
    const appDataDir = makeTempDir("wt-appdata-");
    const unbornRepo = initRepo(path.join(root, "unborn"), false);

    await assert.rejects(
      () =>
        createGrantedWorktree({
          repoDir: unbornRepo,
          branchName: "oe/t1",
          appDataDir,
          threadId: "th-1",
          grantedFolders: [root],
        }),
      (err: unknown) => err instanceof PolicyError && err.code === "GIT_NO_HEAD",
    );

    const repoDir = initRepo(path.join(root, "repo"));
    for (const badBranch of ["-evil", "a..b", "refs/foo.lock", "bad branch"]) {
      await assert.rejects(
        () =>
          createGrantedWorktree({
            repoDir,
            branchName: badBranch,
            appDataDir,
            threadId: "th-1",
            grantedFolders: [root],
          }),
        (err: unknown) =>
          err instanceof PolicyError && err.code === "INVALID_BRANCH_NAME",
      );
    }

    assert.throws(
      () => resolveManagedWorktreePath(appDataDir, "../escape"),
      (err: unknown) => err instanceof PolicyError && err.code === "INVALID_PATH",
    );

    const created = await createGrantedWorktree({
      repoDir,
      branchName: "oe/th-managed",
      baseRef: "main",
      appDataDir,
      threadId: "th-managed",
      grantedFolders: [root],
    });
    assert.equal(created.branchName, "oe/th-managed");
    assert.equal(created.baseRef, "main");
    assert.equal(
      created.worktreePath,
      resolveManagedWorktreePath(appDataDir, "th-managed"),
    );
    assert.equal(fs.existsSync(created.worktreePath), true);

    // Managed worktree backed by granted repoDir passes inspectGitRepository + gitStatus + gitDiff
    const managedProbe = await inspectGitRepository(created.worktreePath, [
      root,
      created.worktreePath,
    ]);
    assert.equal(managedProbe.isGitRepo, true);
    assert.equal(managedProbe.currentBranch, "oe/th-managed");
    fs.writeFileSync(path.join(created.worktreePath, "README.md"), "# modified\n");
    const wtStatus = await getThreadGitStatus(created.worktreePath, {
      isWorktree: true,
    });
    assert.equal(wtStatus.isWorktree, true);
    assert.equal(wtStatus.files[0]?.path, "README.md");
    const wtDiff = await getThreadGitDiff(created.worktreePath);
    assert.equal(wtDiff.files[0]?.path, "README.md");
    git(created.worktreePath, "checkout", "--", "README.md");

    await removeGrantedWorktree({
      repoDir,
      worktreePath: created.worktreePath,
      appDataDir,
      threadId: "th-managed",
      grantedFolders: [root],
    });
    assert.equal(fs.existsSync(created.worktreePath), false);
  });

  it("blocks non-forced removal on unowned dirs, dirty worktrees, and unpushed branch commits", async () => {
    const root = makeTempDir("wt-guards-");
    const appDataDir = makeTempDir("wt-guards-app-");
    const repoDir = initRepo(path.join(root, "repo"));

    const notAWorktree = path.join(root, "plain-dir");
    fs.mkdirSync(notAWorktree, { recursive: true });
    const unowned = await inspectGrantedWorktree({
      repoDir,
      worktreePath: notAWorktree,
      grantedFolders: [root],
    });
    assert.equal(unowned.owned, false);
    assert.equal(unowned.safeToRemove, false);

    await assert.rejects(
      () =>
        removeGrantedWorktree({
          repoDir,
          worktreePath: notAWorktree,
          grantedFolders: [root],
          force: true,
        }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKTREE_NOT_OWNED",
    );

    const wt = await createGrantedWorktree({
      repoDir,
      branchName: "oe/th-dirty",
      appDataDir,
      threadId: "th-dirty",
      grantedFolders: [root],
    });

    // 1. Untracked / dirty file blocks removal without force
    fs.writeFileSync(path.join(wt.worktreePath, "draft.txt"), "uncommitted\n");
    const dirtyCheck = await inspectGrantedWorktree({
      repoDir,
      worktreePath: wt.worktreePath,
      appDataDir,
      threadId: "th-dirty",
      grantedFolders: [root],
    });
    assert.equal(dirtyCheck.owned, true);
    assert.equal(dirtyCheck.untrackedCount, 1);
    assert.equal(dirtyCheck.safeToRemove, false);
    await assert.rejects(
      () =>
        removeGrantedWorktree({
          repoDir,
          worktreePath: wt.worktreePath,
          appDataDir,
          threadId: "th-dirty",
          grantedFolders: [root],
        }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKTREE_UNSAFE_REMOVE",
    );

    // 2. Commit on branch B (not reachable from main/tags/remotes) MUST still block removal!
    git(wt.worktreePath, "add", "draft.txt");
    git(wt.worktreePath, "commit", "-m", "unpushed branch commit");
    const unmergedCheck = await inspectGrantedWorktree({
      repoDir,
      worktreePath: wt.worktreePath,
      appDataDir,
      threadId: "th-dirty",
      grantedFolders: [root],
    });
    assert.equal(unmergedCheck.dirtyCount, 0);
    assert.equal(unmergedCheck.untrackedCount, 0);
    assert.equal(unmergedCheck.unmergedCommitCount, 1);
    assert.equal(
      unmergedCheck.unmergedCommits[0]?.subject,
      "unpushed branch commit",
    );
    assert.equal(unmergedCheck.safeToRemove, false);

    await assert.rejects(
      () =>
        removeGrantedWorktree({
          repoDir,
          worktreePath: wt.worktreePath,
          appDataDir,
          threadId: "th-dirty",
          grantedFolders: [root],
        }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKTREE_UNSAFE_REMOVE",
    );

    // 3. Forced removal succeeds and prunes registration
    await removeGrantedWorktree({
      repoDir,
      worktreePath: wt.worktreePath,
      appDataDir,
      threadId: "th-dirty",
      grantedFolders: [root],
      force: true,
    });
    assert.equal(fs.existsSync(wt.worktreePath), false);
    const listOut = git(repoDir, "worktree", "list", "--porcelain");
    assert.equal(listOut.includes("th-dirty"), false);
  });
});
