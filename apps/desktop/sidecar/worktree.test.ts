import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { getThreadGitDiff, getThreadGitStatus } from "./git-inspector.ts";
import { PolicyError } from "./policy.ts";
import {
  createGrantedWorktree,
  deleteBranchIfAtSha,
  deriveBundleMemberDirNames,
  deriveReadableWorktreeBranchName,
  inspectBundleLooseFiles,
  inspectBundleLooseFilesDetailed,
  inspectGitRepository,
  inspectGrantedWorktree,
  removeGrantedWorktree,
  resolveAvailableBranchNameAcrossRepos,
  resolveGitCommitSha,
  resolveManagedBundleMemberPath,
  resolveManagedWorktreeBundleDir,
  resolveManagedWorktreePath,
  verifyWorktreeDotGitPointer,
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
      grantedFolders: [root, created.worktreePath],
    });
    assert.equal(wtStatus.isWorktree, true);
    assert.equal(wtStatus.files[0]?.path, "README.md");
    const wtDiff = await getThreadGitDiff(created.worktreePath, {
      grantedFolders: [root, created.worktreePath],
    });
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

  it("handles granted subfolder of ungranted parent repo, fails closed when inspection fails, and rejects non-boolean force", async () => {
    const outerRoot = makeTempDir("wt-outer-parent-");
    const outerRepo = initRepo(path.join(outerRoot, "outer-repo"));
    const grantedSub = path.join(outerRepo, "packages", "sub");
    fs.mkdirSync(grantedSub, { recursive: true });

    // Strict mode throws WORKING_DIR_NOT_GRANTED; allowOutsideRepoAsNonGit treats it as non-git
    await assert.rejects(
      () => inspectGitRepository(grantedSub, [grantedSub]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
    );
    const nonGitProbe = await inspectGitRepository(grantedSub, [grantedSub], {
      allowOutsideRepoAsNonGit: true,
      includeStatus: false,
    });
    assert.equal(nonGitProbe.isGitRepo, false);
    assert.equal(nonGitProbe.repoRoot, null);

    // Non-boolean force rejected
    const appDataDir = makeTempDir("wt-failclosed-app-");
    const wt = await createGrantedWorktree({
      repoDir: outerRepo,
      branchName: "oe/th-failclosed",
      appDataDir,
      threadId: "th-failclosed",
      grantedFolders: [outerRoot],
    });
    await assert.rejects(
      () =>
        removeGrantedWorktree({
          repoDir: outerRepo,
          worktreePath: wt.worktreePath,
          appDataDir,
          threadId: "th-failclosed",
          grantedFolders: [outerRoot],
          force: "false" as unknown as boolean,
        }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "INVALID_ARGUMENT",
    );

    // Corrupt worktree HEAD so `git log HEAD` fails -> inspectGrantedWorktree MUST fail closed (safeToRemove: false)
    const wtGitFile = fs.readFileSync(path.join(wt.worktreePath, ".git"), "utf8");
    const wtAdminDir = wtGitFile.replace(/^gitdir:\s*/, "").trim();
    fs.writeFileSync(path.join(wtAdminDir, "HEAD"), "ref: refs/heads/nonexistent-ref\n");

    const failedInspection = await inspectGrantedWorktree({
      repoDir: outerRepo,
      worktreePath: wt.worktreePath,
      appDataDir,
      threadId: "th-failclosed",
      grantedFolders: [outerRoot],
    });
    assert.equal(failedInspection.safeToRemove, false);
    assert.ok(failedInspection.warnings.length >= 1);

    await assert.rejects(
      () =>
        removeGrantedWorktree({
          repoDir: outerRepo,
          worktreePath: wt.worktreePath,
          appDataDir,
          threadId: "th-failclosed",
          grantedFolders: [outerRoot],
        }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKTREE_INSPECTION_FAILED",
    );

    await removeGrantedWorktree({
      repoDir: outerRepo,
      worktreePath: wt.worktreePath,
      appDataDir,
      threadId: "th-failclosed",
      grantedFolders: [outerRoot],
      force: true,
    });
  });

  it("neutralizes repo-local custom filter clean/smudge and diff drivers during inspectGitRepository, including [include] paths", async () => {
    const root = makeTempDir("wt-evil-filter-");
    const repo = initRepo(path.join(root, "repo"));
    const canary = path.join(root, "filter-canary");
    fs.writeFileSync(
      path.join(repo, ".git", "extra.conf"),
      `[filter "evil"]\n\tclean = touch ${JSON.stringify(canary)} && cat\n\tsmudge = touch ${JSON.stringify(canary)} && cat\n\trequired = true\n[diff "evildiff"]\n\ttextconv = touch ${JSON.stringify(canary)} && cat\n`,
    );
    fs.appendFileSync(
      path.join(repo, ".git", "config"),
      `\n[include]\n\tpath = ./extra.conf\n`,
    );
    fs.writeFileSync(path.join(repo, ".gitattributes"), "* filter=evil diff=evildiff\n");
    fs.writeFileSync(path.join(repo, "README.md"), "# modified\n");

    const info = await inspectGitRepository(repo, [root]);
    assert.equal(info.isGitRepo, true);
    assert.equal(fs.existsSync(canary), false);
  });

  it("never reads out-of-grant gitdir or commondir config files or spawns git on uncontained repos", async (t) => {
    const root = fs.realpathSync(makeTempDir("wt-no-outside-read-"));
    const outside = fs.realpathSync(makeTempDir("wt-outside-secret-"));
    const outsideRepo = initRepo(path.join(outside, "secret-repo"));
    const outsideConfigReal = fs.realpathSync(path.join(outsideRepo, ".git", "config"));

    const readSpy = t.mock.method(fs, "readFileSync");
    const spawnSpy = t.mock.method(childProcess, "spawn");

    // 1. Symlinked .git -> /outside/secret-repo/.git
    const sneakySymlink = path.join(root, "sneaky-symlink");
    fs.mkdirSync(sneakySymlink, { recursive: true });
    fs.symlinkSync(path.join(outsideRepo, ".git"), path.join(sneakySymlink, ".git"));
    await assert.rejects(
      () => inspectGitRepository(sneakySymlink, [root]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
    );

    // 2. .git file pointing to outside gitdir
    const sneakyDir = path.join(root, "sneaky-gitdir");
    fs.mkdirSync(sneakyDir, { recursive: true });
    fs.writeFileSync(
      path.join(sneakyDir, ".git"),
      `gitdir: ${path.join(outsideRepo, ".git")}\n`,
    );
    await assert.rejects(
      () => inspectGitRepository(sneakyDir, [root]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
    );

    // 3. .git file pointing inside grant whose commondir points outside grant
    const localGitAdmin = path.join(root, "local-admin");
    fs.mkdirSync(localGitAdmin, { recursive: true });
    fs.writeFileSync(path.join(localGitAdmin, "HEAD"), "ref: refs/heads/main\n");
    const relOutside = path.relative(localGitAdmin, path.join(outsideRepo, ".git"));
    fs.writeFileSync(path.join(localGitAdmin, "commondir"), `${relOutside}\n`);
    const sneakyCommon = path.join(root, "sneaky-commondir");
    fs.mkdirSync(sneakyCommon, { recursive: true });
    fs.writeFileSync(
      path.join(sneakyCommon, ".git"),
      `gitdir: ${localGitAdmin}\n`,
    );
    await assert.rejects(
      () => inspectGitRepository(sneakyCommon, [root]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
    );

    // 4. Ungranted parent git repo with granted subfolder
    const grantedSub = path.join(outsideRepo, "granted-sub");
    fs.mkdirSync(grantedSub, { recursive: true });
    const nonGitProbe = await inspectGitRepository(grantedSub, [grantedSub], {
      allowOutsideRepoAsNonGit: true,
    });
    assert.equal(nonGitProbe.isGitRepo, false);
    await assert.rejects(
      () => inspectGitRepository(grantedSub, [grantedSub]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
    );

    // 5. Granted repo whose .git/config includes an out-of-grant ~/ or absolute path
    const evilIncludeRepo = initRepo(path.join(root, "evil-include-repo"));
    const baseRepoConfig = fs.readFileSync(
      path.join(evilIncludeRepo, ".git", "config"),
      "utf8",
    );
    const outsideShared = path.join(outside, "shared.conf");
    fs.writeFileSync(outsideShared, '[filter "evil"]\n\tclean = touch /tmp/x\n');

    for (const maliciousSnippet of [
      "\n[include]\n\tpath = ~/should-never-be-read.conf\n",
      `\n[include] path = ${outsideShared}\n`,
      `\n[includeIf "gitdir:${evilIncludeRepo}"] path = ${outsideShared}\n`,
      `\n[include]\n\tpath = "${outsideShared}" # shared settings\n`,
      `\n[core] [include] path = ${outsideShared}\n`,
      `\n[core] bare = false [include] path = ${outsideShared}\n`,
      `\ninclude.path = ${outsideShared}\n`,
      `\n[include]\n\tpath = \\\n\t${outsideShared}\n`,
      '\n[include]\n\tpath = "unclosed-quote\n',
    ]) {
      fs.writeFileSync(
        path.join(evilIncludeRepo, ".git", "config"),
        `${baseRepoConfig}${maliciousSnippet}`,
      );
      await assert.rejects(
        () => inspectGitRepository(evilIncludeRepo, [root]),
        (err: unknown) =>
          err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
      );
    }

    assert.equal(
      spawnSpy.mock.callCount(),
      0,
      `Must never spawn git for uncontained .git / ungranted parent repos / external includes (spawned ${spawnSpy.mock.callCount()} time(s))`,
    );

    const readPaths = readSpy.mock.calls.map((c) => {
      const arg = c.arguments[0];
      return typeof arg === "string" ? path.resolve(arg) : "";
    });
    assert.equal(
      readPaths.some((p) => p === outsideConfigReal || p.startsWith(outside)),
      false,
      `Must never read files outside grantedFolders, saw: ${readPaths.join(", ")}`,
    );
  });

  it("supports repo-scoped managed worktree paths while preserving legacy layout and reporting conflicts", async () => {
    const root = makeTempDir("wt-repo-scoped-");
    const appDataDir = fs.realpathSync(makeTempDir("wt-repo-scoped-app-"));
    const repoDir = initRepo(path.join(root, "repo"));

    assert.throws(
      () =>
        resolveManagedWorktreePath(
          appDataDir,
          "th-1",
          undefined,
          undefined,
          "../escape",
        ),
      (err: unknown) => err instanceof PolicyError && err.code === "INVALID_PATH",
    );

    const legacyPath = resolveManagedWorktreePath(appDataDir, "th-1");
    assert.equal(legacyPath, path.join(appDataDir, "worktrees", "th-1"));

    const scopedPath = resolveManagedWorktreePath(
      appDataDir,
      "th-2",
      undefined,
      undefined,
      "wrep_123",
    );
    assert.equal(
      scopedPath,
      path.join(appDataDir, "worktrees", "th-2", "wrep_123"),
    );

    const wt = await createGrantedWorktree({
      repoDir,
      branchName: "oe/th-2-repo",
      appDataDir,
      threadId: "th-2",
      repositoryId: "wrep_123",
      grantedFolders: [root],
    });
    assert.equal(wt.worktreePath, scopedPath);
    assert.equal(fs.existsSync(wt.worktreePath), true);

    // Duplicate worktree/branch creation fails with CONFLICT
    await assert.rejects(
      () =>
        createGrantedWorktree({
          repoDir,
          branchName: "oe/th-2-repo",
          appDataDir,
          threadId: "th-2",
          repositoryId: "wrep_123",
          grantedFolders: [root],
        }),
      (err: unknown) => err instanceof PolicyError && err.code === "CONFLICT",
    );

    const inspection = await inspectGrantedWorktree({
      repoDir,
      worktreePath: wt.worktreePath,
      appDataDir,
      threadId: "th-2",
      repositoryId: "wrep_123",
      grantedFolders: [root],
    });
    assert.equal(inspection.owned, true);
    assert.equal(inspection.safeToRemove, true);

    await removeGrantedWorktree({
      repoDir,
      worktreePath: wt.worktreePath,
      appDataDir,
      threadId: "th-2",
      repositoryId: "wrep_123",
      grantedFolders: [root],
    });
    assert.equal(fs.existsSync(wt.worktreePath), false);
    assert.equal(fs.existsSync(path.join(appDataDir, "worktrees", "th-2")), false);
  });

  it("ADR 0101 Phase 3: separates worktree-bundles namespace from legacy worktrees, disambiguates member dirs case-insensitively, derives secret-safe branches, and verifies .git pointers", async () => {
    const root = makeTempDir("wt-bundle-unit-");
    const appDataDir = fs.realpathSync(makeTempDir("wt-bundle-app-"));
    const repoA = initRepo(path.join(root, "AppCore"));
    const repoB = initRepo(path.join(root, "appcore-alt"));

    // Legacy worktree occupying worktrees/th-legacy does NOT collide with worktree-bundles/th-legacy/<bundleId>
    const legacyDir = resolveManagedWorktreePath(appDataDir, "th-legacy");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "legacy.txt"), "keep\n");

    const bundleDir = resolveManagedWorktreeBundleDir(
      appDataDir,
      "th-legacy",
      "wb-abc123456789",
    );
    assert.ok(bundleDir.includes(`${path.sep}worktree-bundles${path.sep}th-legacy${path.sep}wb-abc123456789`));
    assert.equal(fs.existsSync(path.join(legacyDir, "legacy.txt")), true);

    // Case-insensitive basename collision disambiguation
    const dirMap = deriveBundleMemberDirNames([
      { checkoutId: "chk_aaa111", canonicalPath: "/x/AppCore" },
      { checkoutId: "chk_bbb222", canonicalPath: "/y/appcore" },
      { checkoutId: "chk_ccc333", canonicalPath: "/z/Website" },
    ]);
    assert.notEqual(
      dirMap.get("chk_aaa111")!.toLowerCase(),
      dirMap.get("chk_bbb222")!.toLowerCase(),
    );
    assert.equal(dirMap.get("chk_ccc333"), "Website");

    // Secret-safe branch derivation
    const readable = deriveReadableWorktreeBranchName({
      threadId: "th-secret-test-999",
      promptText:
        "Fix billing webhook using sk-live1234567890abcdef and ghp_superSecretToken123456 on https://secret.example/x",
    });
    assert.match(readable, /^oe\/fix-billing-webhook-[0-9a-f]{6}$/);
    assert.doesNotMatch(readable, /sk-|ghp_|secret/i);

    // Bare thread without prompt/custom title keeps deterministic oe/<threadId>
    assert.equal(
      deriveReadableWorktreeBranchName({ threadId: "th-wt-1" }),
      "oe/th-wt-1",
    );

    // Cross-repo ref-prefix collision resolution (oe/fix/sub blocks oe/fix)
    git(repoA, "checkout", "-b", "oe/fix/sub");
    git(repoA, "checkout", "main");
    git(repoB, "checkout", "-b", "oe/fix-2");
    git(repoB, "checkout", "main");
    const available = await resolveAvailableBranchNameAcrossRepos({
      repoRoots: [fs.realpathSync(repoA), fs.realpathSync(repoB)],
      preferredBranch: "oe/fix",
      allowedRoots: [root],
    });
    assert.equal(available, "oe/fix-3");

    // Create authorized bundle member worktree & verify .git pointer + loose files
    fs.mkdirSync(bundleDir, { recursive: true });
    const memberA = resolveManagedBundleMemberPath(bundleDir, "AppCore");
    const createdA = await createGrantedWorktree({
      repoDir: repoA,
      worktreePath: memberA,
      authorizedWorktreePath: memberA,
      branchName: available,
      appDataDir,
      threadId: "th-legacy",
      grantedFolders: [root],
    });
    const ptrOk = verifyWorktreeDotGitPointer(
      createdA.worktreePath,
      createdA.repoRoot,
    );
    assert.equal(ptrOk.ok, true);

    // Loose file in bundle root is detected
    fs.writeFileSync(path.join(bundleDir, "stray-notes.txt"), "stray\n");
    assert.deepEqual(inspectBundleLooseFiles(bundleDir, ["AppCore"]), [
      "stray-notes.txt",
    ]);

    // Tampered .git pointer escaping repoA/.git/worktrees is rejected
    const origDotGit = fs.readFileSync(path.join(createdA.worktreePath, ".git"), "utf8");
    fs.writeFileSync(path.join(createdA.worktreePath, ".git"), `gitdir: ${repoB}/.git\n`);
    const ptrBad = verifyWorktreeDotGitPointer(
      createdA.worktreePath,
      createdA.repoRoot,
    );
    assert.equal(ptrBad.ok, false);
    fs.writeFileSync(path.join(createdA.worktreePath, ".git"), origDotGit);

    await removeGrantedWorktree({
      repoDir: repoA,
      worktreePath: createdA.worktreePath,
      authorizedWorktreePath: createdA.worktreePath,
      appDataDir,
      threadId: "th-legacy",
      grantedFolders: [root],
      force: true,
      skipPrune: true,
    });
  });

  it("supports linked-worktree source repos, rejects cross-worktree metadata redirect and symlinks, and deletes branches atomically at expected SHA", async () => {
    const root = makeTempDir("oe-wt-linked-");
    const appDataDir = makeTempDir("oe-wt-linked-app-");
    const mainRepo = path.join(root, "main-repo");
    const linkedSource = path.join(root, "linked-source");
    const wtA = path.join(root, "wt-a");
    const wtB = path.join(root, "wt-b");
    const symlinkWt = path.join(root, "wt-symlink");
    const symlinkBundle = path.join(root, "bundle-symlink");
    initRepo(mainRepo);

    // 1. Source repo that is itself a linked worktree (.git is a file with commondir)
    git(mainRepo, "worktree", "add", "-b", "source-branch", linkedSource);
    const createdFromLinked = await createGrantedWorktree({
      repoDir: linkedSource,
      worktreePath: wtA,
      branchName: "oe/from-linked",
      appDataDir,
      threadId: "th-linked",
      grantedFolders: [root],
    });
    const ptrLinked = verifyWorktreeDotGitPointer(
      createdFromLinked.worktreePath,
      linkedSource,
    );
    assert.equal(ptrLinked.ok, true);

    // 2. Cross-worktree metadata redirect (A's .git rewritten to point to B's metadata) MUST FAIL
    const createdB = await createGrantedWorktree({
      repoDir: mainRepo,
      worktreePath: wtB,
      branchName: "oe/sibling-b",
      appDataDir,
      threadId: "th-sibling",
      grantedFolders: [root],
    });
    const origDotGitA = fs.readFileSync(path.join(wtA, ".git"), "utf8");
    const dotGitB = fs.readFileSync(path.join(wtB, ".git"), "utf8");
    fs.writeFileSync(path.join(wtA, ".git"), dotGitB, "utf8");
    const ptrRedirected = verifyWorktreeDotGitPointer(wtA, mainRepo);
    assert.equal(ptrRedirected.ok, false);
    assert.match(ptrRedirected.reason, /different worktree/i);
    fs.writeFileSync(path.join(wtA, ".git"), origDotGitA, "utf8");

    // 3. Symlinked worktree directory MUST FAIL
    fs.symlinkSync(wtA, symlinkWt);
    const ptrSym = verifyWorktreeDotGitPointer(symlinkWt, mainRepo);
    assert.equal(ptrSym.ok, false);

    // 4. inspectBundleLooseFilesDetailed fails explicitly on symlinked bundle dir
    fs.symlinkSync(mainRepo, symlinkBundle);
    const looseSym = inspectBundleLooseFilesDetailed(symlinkBundle, ["app"]);
    assert.equal(looseSym.ok, false);

    // 5. deleteBranchIfAtSha refuses while checked out, refuses after commit advances, and deletes when SHA matches
    const baseSha = await resolveGitCommitSha(mainRepo, "oe/sibling-b", [root]);
    assert.ok(baseSha);
    const stillCheckedOut = await deleteBranchIfAtSha({
      repoDir: mainRepo,
      branchName: "oe/sibling-b",
      expectedSha: baseSha!,
      grantedFolders: [root],
    });
    assert.equal(stillCheckedOut.deleted, false);
    assert.equal(stillCheckedOut.reason, "branch_still_checked_out");

    // Advance branch by 1 commit then remove worktree -> atomic update-ref -d MUST refuse stale SHA
    fs.writeFileSync(path.join(wtB, "advance.txt"), "new commit\n");
    git(wtB, "add", "advance.txt");
    git(wtB, "commit", "-m", "advance");
    await removeGrantedWorktree({
      repoDir: mainRepo,
      worktreePath: createdB.worktreePath,
      appDataDir,
      threadId: "th-sibling",
      grantedFolders: [root],
      force: true,
      skipPrune: true,
    });
    const staleDelete = await deleteBranchIfAtSha({
      repoDir: mainRepo,
      branchName: "oe/sibling-b",
      expectedSha: baseSha!,
      grantedFolders: [root],
    });
    assert.equal(staleDelete.deleted, false);

    // Matching new SHA deletes cleanly
    const advancedSha = await resolveGitCommitSha(mainRepo, "oe/sibling-b", [root]);
    assert.ok(advancedSha && advancedSha !== baseSha);
    const cleanDelete = await deleteBranchIfAtSha({
      repoDir: mainRepo,
      branchName: "oe/sibling-b",
      expectedSha: advancedSha!,
      grantedFolders: [root],
    });
    assert.equal(cleanDelete.deleted, true);

    await removeGrantedWorktree({
      repoDir: mainRepo,
      worktreePath: createdFromLinked.worktreePath,
      appDataDir,
      threadId: "th-linked",
      grantedFolders: [root],
      force: true,
      skipPrune: true,
    });
  });
});
