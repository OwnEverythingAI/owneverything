import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { PolicyError } from "./policy.ts";
import {
  deriveShortTag,
  discoverNestedGitRepositories,
  normalizeGitRemoteUrl,
  registerLocalRepository,
  validateCheckoutState,
} from "./repo-registry.ts";
import { ThreadStore } from "./store/thread-store.ts";
import { createGrantedWorktree, removeGrantedWorktree } from "./worktree.ts";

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

function initRepo(dir: string, remotes?: Readonly<Record<string, string>>): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, "init", "-b", "main");
  fs.writeFileSync(path.join(dir, "README.md"), "# repo\n");
  git(dir, "add", "README.md");
  git(dir, "commit", "-m", "initial commit");
  if (remotes) {
    for (const [name, url] of Object.entries(remotes)) {
      git(dir, "remote", "add", name, url);
    }
  }
  return fs.realpathSync(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("repo-registry", () => {
  it("normalizes SSH, SCP, and HTTPS git remote URLs and strips embedded credentials", () => {
    assert.deepEqual(normalizeGitRemoteUrl("git@github.com:OwnEverythingAI/OwnEverything.git"), {
      normalized: "github.com/owneverythingai/owneverything",
      host: "github.com",
      fullName: "owneverythingai/owneverything",
    });

    assert.deepEqual(
      normalizeGitRemoteUrl("ssh://git@github.com:22/OwnEverythingAI/OwnEverything.git"),
      {
        normalized: "github.com/owneverythingai/owneverything",
        host: "github.com",
        fullName: "owneverythingai/owneverything",
      },
    );

    assert.deepEqual(
      normalizeGitRemoteUrl("https://oauth2:ghp_super_secret_token@github.com/OwnEverythingAI/OwnEverything.git/"),
      {
        normalized: "github.com/owneverythingai/owneverything",
        host: "github.com",
        fullName: "owneverythingai/owneverything",
      },
    );

    assert.deepEqual(
      normalizeGitRemoteUrl("https://git.internal.corp:8443/Team/Sub/App.git"),
      {
        normalized: "git.internal.corp:8443/team/sub/app",
        host: "git.internal.corp",
        fullName: "team/sub/app",
      },
    );

    assert.equal(normalizeGitRemoteUrl("/Users/alice/repo"), null);
    assert.equal(normalizeGitRemoteUrl("file:///Users/alice/repo"), null);
    assert.equal(normalizeGitRemoteUrl("https://github.com/org/../secret"), null);
    assert.equal(normalizeGitRemoteUrl(""), null);
  });

  it("derives compact unique short tags", () => {
    assert.equal(deriveShortTag("owneverything", []), "oe");
    assert.equal(deriveShortTag("owneverything-cloud", []), "cloud");
    assert.equal(deriveShortTag("owneverything-website", []), "web");
    assert.equal(deriveShortTag("owneverything", ["oe"]), "oe-2");
    assert.equal(deriveShortTag("owneverything-cloud", ["CLOUD"]), "cloud-2");
    const longFallback = deriveShortTag("very-long-repository-name-here", []);
    assert.ok(longFallback.length > 0 && longFallback.length <= 10);
  });

  it("registers git repos and non-git folders, strips credentials, and handles multi-remote ambiguity", async () => {
    const appDataDir = makeTempDir("rr-app-");
    const grantRoot = fs.realpathSync(makeTempDir("rr-grant-"));
    const ungrantedDir = makeTempDir("rr-ungranted-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    try {
      const secretUrl = "https://x-access-token:ghp_secret_123@github.com/OwnEverythingAI/owneverything.git";
      const mainRepo = initRepo(path.join(grantRoot, "owneverything"), {
        origin: secretUrl,
      });
      const plainDir = path.join(grantRoot, "notes-folder");
      fs.mkdirSync(plainDir, { recursive: true });

      // Rejects ungranted folder
      await assert.rejects(
        () =>
          registerLocalRepository({
            store,
            workspaceConnectionId: "ws-1",
            memberId: "mem-1",
            grantedFolders: [grantRoot],
            folderPath: ungrantedDir,
          }),
        (err: unknown) =>
          err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
      );

      // Registers git repo and strips credentials
      const gitReg = await registerLocalRepository({
        store,
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        grantedFolders: [grantRoot],
        folderPath: mainRepo,
      });
      assert.equal(gitReg.ambiguousMatches, undefined);
      assert.ok(gitReg.repository && gitReg.checkout);
      assert.equal(gitReg.repository.kind, "git");
      assert.equal(gitReg.repository.shortTag, "oe");
      assert.equal(
        gitReg.repository.normalizedRemoteUrl,
        "github.com/owneverythingai/owneverything",
      );
      assert.equal(gitReg.checkout.canonicalPath, mainRepo);
      assert.equal(gitReg.checkout.grantRef, grantRoot);
      assert.equal(gitReg.checkout.currentBranch, "main");
      assert.equal(gitReg.checkout.validationState, "valid");
      assert.equal(
        JSON.stringify(gitReg).includes("ghp_secret_123"),
        false,
        "Must never persist or return remote credentials",
      );

      // Registers non-git folder
      const folderReg = await registerLocalRepository({
        store,
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        grantedFolders: [grantRoot],
        folderPath: plainDir,
      });
      assert.ok(folderReg.repository && folderReg.checkout);
      assert.equal(folderReg.repository.kind, "folder");
      assert.equal(folderReg.repository.normalizedRemoteUrl, null);
      assert.equal(folderReg.checkout.canonicalPath, plainDir);

      // Multi-remote without existing match and without confirmAmbiguousRemote returns { repository: null, checkout: null, ambiguousMatches } BEFORE persisting
      const multiRemoteRepo = initRepo(path.join(grantRoot, "multi"), {
        upstream: "https://github.com/upstream-org/multi.git",
        origin: "git@github.com:fork-user/multi.git",
      });
      const countBeforeAmbig = (
        await store.listWorkspaceRepositories("ws-1", "mem-1")
      ).length;
      const ambigReg = await registerLocalRepository({
        store,
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        grantedFolders: [grantRoot],
        folderPath: multiRemoteRepo,
      });
      assert.equal(ambigReg.repository, null);
      assert.equal(ambigReg.checkout, null);
      assert.deepEqual(ambigReg.ambiguousMatches, [
        "github.com/fork-user/multi",
        "github.com/upstream-org/multi",
      ]);
      assert.equal(
        (await store.listWorkspaceRepositories("ws-1", "mem-1")).length,
        countBeforeAmbig,
      );

      // Selecting an explicit remote persists with that remote cleanly
      const selectedReg = await registerLocalRepository({
        store,
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        grantedFolders: [grantRoot],
        folderPath: multiRemoteRepo,
        selectedRemoteName: "upstream",
      });
      assert.equal(
        selectedReg.repository?.normalizedRemoteUrl,
        "github.com/upstream-org/multi",
      );
      assert.equal(selectedReg.ambiguousMatches, undefined);

      // Multi-remote where one remote matches an existing workspace repo resolves cleanly without ambiguity
      const secondaryClone = initRepo(path.join(grantRoot, "oe-secondary"), {
        origin: "git@github.com:personal-fork/oe.git",
        upstream: "https://github.com/OwnEverythingAI/owneverything.git",
      });
      const matchedSecondary = await registerLocalRepository({
        store,
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        grantedFolders: [grantRoot],
        folderPath: secondaryClone,
      });
      assert.equal(matchedSecondary.ambiguousMatches, undefined);
      assert.equal(matchedSecondary.repository!.id, gitReg.repository!.id);
    } finally {
      await store.close();
    }
  });

  it("validates checkout state transitions: valid, grant_revoked, remote_mismatch, missing, and worktree count", async () => {
    const appDataDir = makeTempDir("rr-val-app-");
    const grantRoot = fs.realpathSync(makeTempDir("rr-val-grant-"));
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    try {
      const repoDir = initRepo(path.join(grantRoot, "owneverything-cloud"), {
        origin: "https://github.com/OwnEverythingAI/owneverything-cloud.git",
      });
      const reg = await registerLocalRepository({
        store,
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        grantedFolders: [grantRoot],
        folderPath: repoDir,
      });
      assert.ok(reg.repository && reg.checkout);
      assert.equal(reg.repository.shortTag, "cloud");

      // Dirty file + active worktree count reflected
      fs.writeFileSync(path.join(repoDir, "dirty.txt"), "dirty\n");
      const wt = await createGrantedWorktree({
        repoDir,
        branchName: "oe/test-wt",
        appDataDir,
        threadId: "th-rr-wt",
        repositoryId: reg.repository.id,
        grantedFolders: [grantRoot],
      });

      const validState = await validateCheckoutState({
        repository: reg.repository,
        checkout: reg.checkout,
        grantedFolders: [grantRoot],
      });
      assert.equal(validState.validationState, "valid");
      assert.equal(validState.dirtyFileCount, 1);
      assert.equal(validState.activeWorktreeCount, 1);
      assert.equal(validState.currentBranch, "main");
      assert.ok(validState.headSha);

      await removeGrantedWorktree({
        repoDir,
        worktreePath: wt.worktreePath,
        appDataDir,
        threadId: "th-rr-wt",
        repositoryId: reg.repository.id,
        grantedFolders: [grantRoot],
        force: true,
      });

      // Grant revoked
      const revokedState = await validateCheckoutState({
        repository: reg.repository,
        checkout: reg.checkout,
        grantedFolders: [],
      });
      assert.equal(revokedState.validationState, "grant_revoked");

      // Remote mismatch
      git(repoDir, "remote", "set-url", "origin", "https://github.com/other/repo.git");
      const mismatchState = await validateCheckoutState({
        repository: reg.repository,
        checkout: reg.checkout,
        grantedFolders: [grantRoot],
      });
      assert.equal(mismatchState.validationState, "remote_mismatch");
      assert.equal(mismatchState.detectedRemoteUrl, "github.com/other/repo");

      // Missing folder
      fs.rmSync(repoDir, { recursive: true, force: true });
      const missingState = await validateCheckoutState({
        repository: reg.repository,
        checkout: reg.checkout,
        grantedFolders: [grantRoot],
      });
      assert.equal(missingState.validationState, "missing");
    } finally {
      await store.close();
    }
  });

  it("discovers depth-1 nested git repos while skipping linked worktrees, escaping .git pointers, tombstones, and preserving user-registered autoDiscovered=false", async () => {
    const tmp = makeTempDir("oe-rr-nested-");
    const grantRoot = fs.realpathSync(tmp);
    const parentDir = path.join(grantRoot, "OwnEverything");
    const childA = path.join(parentDir, "repo-a");
    const childB = path.join(parentDir, "repo-b");
    const childEscaping = path.join(parentDir, "repo-escaping");
    const childWorktree = path.join(parentDir, "repo-wt");
    const childMultiRemote = path.join(parentDir, "repo-multi");
    fs.mkdirSync(childA, { recursive: true });
    fs.mkdirSync(childB, { recursive: true });
    fs.mkdirSync(childEscaping, { recursive: true });
    fs.mkdirSync(childMultiRemote, { recursive: true });

    for (const dir of [childA, childB, childMultiRemote]) {
      git(dir, "init", "-b", "main");
      fs.writeFileSync(path.join(dir, "README.md"), "hello\n");
      git(dir, "add", "README.md");
      git(dir, "commit", "-m", "init");
    }
    git(childA, "remote", "add", "origin", "https://github.com/acme/repo-a.git");
    git(childMultiRemote, "remote", "add", "origin", "https://github.com/acme/one.git");
    git(childMultiRemote, "remote", "add", "upstream", "https://github.com/acme/two.git");

    // Linked worktree under parent should be skipped cleanly
    git(childA, "worktree", "add", "-b", "wt-branch", childWorktree);
    // Escaping .git pointer file should be skipped & classified as escaping
    fs.writeFileSync(path.join(childEscaping, ".git"), "gitdir: /tmp/nonexistent-outside-git\n");

    const store = await ThreadStore.open({
      dbPath: path.join(tmp, "threads.sqlite"),
    });
    try {
      // Pre-register childA manually so autoDiscovered=false is preserved
      const manual = await registerLocalRepository({
        store,
        workspaceConnectionId: "local",
        memberId: "m1",
        grantedFolders: [grantRoot],
        folderPath: childA,
      });
      assert.equal(manual.checkout?.autoDiscovered, false);

      // Add exclusion tombstone for childB
      await store.addParentFolderExclusion({
        workspaceConnectionId: "local",
        memberId: "m1",
        parentCanonicalPath: parentDir,
        childCanonicalPath: childB,
      });

      const res = await discoverNestedGitRepositories({
        store,
        workspaceConnectionId: "local",
        memberId: "m1",
        parentFolderPath: parentDir,
        grantedFolders: [grantRoot],
      });

      const discoveredPaths = res.discovered.map((d) => d.checkout.canonicalPath).sort();
      assert.deepEqual(discoveredPaths, [childA, childMultiRemote].sort());
      assert.deepEqual(res.skippedExcluded, [childB]);
      assert.deepEqual(res.skippedLinkedWorktrees, [childWorktree]);
      assert.deepEqual(res.skippedEscapingGit, [childEscaping]);

      const discoveredA = res.discovered.find((d) => d.checkout.canonicalPath === childA);
      assert.equal(discoveredA?.checkout.autoDiscovered, false);
      const discoveredMulti = res.discovered.find(
        (d) => d.checkout.canonicalPath === childMultiRemote,
      );
      assert.equal(discoveredMulti?.checkout.autoDiscovered, true);
      // Ambiguous multi-remote child does not auto-bind normalizedRemoteUrl
      assert.equal(discoveredMulti?.repository.normalizedRemoteUrl, null);
    } finally {
      await store.close();
    }
  });
});
