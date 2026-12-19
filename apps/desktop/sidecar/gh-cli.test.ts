import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  GH_CLI_TIMEOUT_MS,
  ghClone,
  ghList,
  ghProbe,
  validateGhOwnerWithName,
  type GhExecFileFn,
} from "./gh-cli.ts";
import { PolicyError } from "./policy.ts";
import { ThreadStore } from "./store/thread-store.ts";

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

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("gh-cli integration", () => {
  it("ghProbe handles ENOENT, unauthenticated, and authenticated states without leaking secrets", async () => {
    let seenFile = "";
    let seenShell: unknown = true;
    let seenTimeout = 0;
    let seenPath = "";

    const missingFn: GhExecFileFn = async (file, _args, opts) => {
      seenFile = file;
      seenShell = opts.shell;
      seenTimeout = opts.timeout;
      seenPath = opts.env["PATH"] ?? "";
      return { code: 127, stdout: "", stderr: "", enoent: true };
    };

    const missing = await ghProbe({
      resolvedPath: "/opt/homebrew/bin:/usr/bin",
      execFileFn: missingFn,
    });
    assert.equal(seenFile, "gh");
    assert.equal(seenShell, false);
    assert.equal(seenTimeout, GH_CLI_TIMEOUT_MS);
    assert.equal(seenPath, "/opt/homebrew/bin:/usr/bin");
    assert.deepEqual(missing, {
      installed: false,
      authenticated: false,
      username: null,
    });

    const unauthFn: GhExecFileFn = async () => ({
      code: 1,
      stdout: "",
      stderr: "Token gho_secret_leak_should_not_surface is invalid",
    });
    const unauth = await ghProbe({ execFileFn: unauthFn });
    assert.equal(unauth.installed, true);
    assert.equal(unauth.authenticated, false);
    assert.equal(unauth.username, null);
    assert.equal(
      JSON.stringify(unauth).includes("gho_secret_leak"),
      false,
      "Must never echo raw gh stderr/token output",
    );

    const authFn: GhExecFileFn = async (_file, args) => {
      assert.deepEqual(args, ["auth", "status", "--hostname", "github.com"]);
      return {
        code: 0,
        stdout: "",
        stderr:
          "github.com\n  ✓ Logged in to github.com account octocat (keyring)\n  - Token: gho_****************\n",
      };
    };
    const authed = await ghProbe({ execFileFn: authFn });
    assert.deepEqual(authed, {
      installed: true,
      authenticated: true,
      username: "octocat",
    });
  });

  it("ghList parses repo JSON, filters by query, and rejects invalid org arguments", async () => {
    await assert.rejects(
      () => ghList({ org: "--flag-injection" }),
      (err: unknown) => err instanceof PolicyError && err.code === "INVALID_ARGUMENT",
    );

    let capturedArgs: readonly string[] = [];
    const listFn: GhExecFileFn = async (_file, args) => {
      capturedArgs = args;
      return {
        code: 0,
        stdout: JSON.stringify([
          {
            nameWithOwner: "OwnEverythingAI/owneverything",
            url: "https://github.com/OwnEverythingAI/owneverything",
            isPrivate: false,
            defaultBranchRef: { name: "main" },
          },
          {
            nameWithOwner: "OwnEverythingAI/owneverything-cloud",
            url: "https://github.com/OwnEverythingAI/owneverything-cloud",
            isPrivate: true,
            defaultBranchRef: { name: "main" },
          },
        ]),
        stderr: "",
      };
    };

    const repos = await ghList({
      org: "OwnEverythingAI",
      query: "cloud",
      limit: 25,
      execFileFn: listFn,
    });
    assert.deepEqual(capturedArgs, [
      "repo",
      "list",
      "OwnEverythingAI",
      "--json",
      "nameWithOwner,url,isPrivate,defaultBranchRef",
      "--limit",
      "25",
    ]);
    assert.deepEqual(repos, [
      {
        nameWithOwner: "OwnEverythingAI/owneverything-cloud",
        url: "https://github.com/OwnEverythingAI/owneverything-cloud",
        isPrivate: true,
        defaultBranch: "main",
      },
    ]);
  });

  it("ghClone validates ownerWithName and targetParentDir grant, clones with shell:false, and registers repo", async () => {
    const appDataDir = makeTempDir("gh-app-");
    const grantRoot = fs.realpathSync(makeTempDir("gh-grant-"));
    const ungrantedDir = makeTempDir("gh-ungranted-");
    const store = await ThreadStore.open({
      dbPath: path.join(appDataDir, "threads.db"),
    });

    try {
      for (const badSlug of [
        "not-a-slug",
        "../escape/repo",
        "org/../repo",
        "-org/repo",
        "org/-repo",
        "https://github.com/org/repo",
        "org/repo --upload-pack=evil",
      ]) {
        assert.throws(
          () => validateGhOwnerWithName(badSlug),
          (err: unknown) =>
            err instanceof PolicyError && err.code === "INVALID_ARGUMENT",
        );
      }

      await assert.rejects(
        () =>
          ghClone({
            workspaceConnectionId: "ws-1",
            memberId: "mem-1",
            ownerWithName: "OwnEverythingAI/owneverything",
            targetParentDir: ungrantedDir,
            grantedFolders: [grantRoot],
            store,
          }),
        (err: unknown) =>
          err instanceof PolicyError && err.code === "WORKING_DIR_NOT_GRANTED",
      );

      let clonedArgs: readonly string[] = [];
      let clonedShell: unknown = true;
      const fakeClone: GhExecFileFn = async (_file, args, opts) => {
        clonedArgs = args;
        clonedShell = opts.shell;
        const dest = args[3]!;
        fs.mkdirSync(dest, { recursive: true });
        git(dest, "init", "-b", "main");
        fs.writeFileSync(path.join(dest, "README.md"), "# cloned\n");
        git(dest, "add", "README.md");
        git(dest, "commit", "-m", "init");
        git(
          dest,
          "remote",
          "add",
          "origin",
          "https://github.com/OwnEverythingAI/owneverything-cloud.git",
        );
        return { code: 0, stdout: "", stderr: "" };
      };

      const res = await ghClone({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        ownerWithName: "OwnEverythingAI/owneverything-cloud",
        targetParentDir: grantRoot,
        grantedFolders: [grantRoot],
        store,
        execFileFn: fakeClone,
      });

      assert.equal(clonedShell, false);
      assert.equal(clonedArgs[0], "repo");
      assert.equal(clonedArgs[1], "clone");
      assert.equal(clonedArgs[2], "OwnEverythingAI/owneverything-cloud");
      assert.ok(
        clonedArgs[3]?.startsWith(path.join(grantRoot, ".oe-clone-")) &&
          clonedArgs[3]?.endsWith(path.sep + "owneverything-cloud"),
      );
      assert.equal(clonedArgs[4], "--");
      assert.ok(res.repository && res.checkout);
      assert.equal(res.repository.shortTag, "cloud");
      assert.equal(
        res.repository.normalizedRemoteUrl,
        "github.com/owneverythingai/owneverything-cloud",
      );
      assert.equal(
        res.checkout.canonicalPath,
        path.join(grantRoot, "owneverything-cloud"),
      );

      // Existing destination directory fails with CONFLICT without deleting destination
      await assert.rejects(
        () =>
          ghClone({
            workspaceConnectionId: "ws-1",
            memberId: "mem-1",
            ownerWithName: "OwnEverythingAI/owneverything-cloud",
            targetParentDir: grantRoot,
            grantedFolders: [grantRoot],
            store,
            execFileFn: fakeClone,
          }),
        (err: unknown) => err instanceof PolicyError && err.code === "CONFLICT",
      );
      assert.equal(
        fs.existsSync(path.join(grantRoot, "owneverything-cloud", "README.md")),
        true,
      );

      // Failed clone cleans up staging dir without leaving .oe-clone-* behind
      await assert.rejects(
        () =>
          ghClone({
            workspaceConnectionId: "ws-1",
            memberId: "mem-1",
            ownerWithName: "OwnEverythingAI/other-repo",
            targetParentDir: grantRoot,
            grantedFolders: [grantRoot],
            store,
            execFileFn: async (_file, args) => {
              fs.mkdirSync(args[3]!, { recursive: true });
              return { code: 1, stdout: "", stderr: "network error" };
            },
          }),
        (err: unknown) =>
          err instanceof PolicyError && err.code === "GH_CLONE_FAILED",
      );
      const leftoverStaging = fs
        .readdirSync(grantRoot)
        .filter((name) => name.startsWith(".oe-clone-"));
      assert.deepEqual(leftoverStaging, []);

      // Scoped targetDir mode: parent folder is NOT granted, only prepared empty targetDir is granted
      const ungrantedParent = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), "oe-gh-ungranted-parent-")),
      );
      const preparedTarget = path.join(ungrantedParent, "scoped-repo");
      fs.mkdirSync(preparedTarget);
      const originalIno = fs.statSync(preparedTarget).ino;

      const scopedRes = await ghClone({
        workspaceConnectionId: "ws-1",
        memberId: "mem-1",
        ownerWithName: "OwnEverythingAI/scoped-repo",
        targetParentDir: ungrantedParent,
        targetDir: preparedTarget,
        grantedFolders: [preparedTarget],
        store,
        execFileFn: async (_file, args) => {
          const dest = args[3]!;
          fs.mkdirSync(dest, { recursive: true });
          execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dest });
          execFileSync("git", ["config", "user.email", "t@example.com"], {
            cwd: dest,
          });
          execFileSync("git", ["config", "user.name", "Test"], { cwd: dest });
          execFileSync(
            "git",
            [
              "remote",
              "add",
              "origin",
              "https://github.com/OwnEverythingAI/scoped-repo.git",
            ],
            { cwd: dest },
          );
          fs.writeFileSync(path.join(dest, "README.md"), "# scoped\n");
          execFileSync("git", ["add", "README.md"], { cwd: dest });
          execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dest });
          return { code: 0, stdout: "", stderr: "" };
        },
      });
      assert.equal(scopedRes.checkout?.canonicalPath, preparedTarget);
      assert.equal(
        fs.statSync(preparedTarget).ino,
        originalIno,
        "Prepared targetDir inode must remain unchanged so directory identity pins stay valid",
      );
      assert.equal(fs.existsSync(path.join(preparedTarget, "README.md")), true);
      assert.equal(fs.existsSync(path.join(preparedTarget, ".git")), true);
      assert.deepEqual(
        fs.readdirSync(preparedTarget).filter((n) => n.startsWith(".oe-clone-")),
        [],
      );

      // Failed clone in prepared targetDir cleans up the empty prepared directory
      const failingTarget = path.join(ungrantedParent, "fail-repo");
      fs.mkdirSync(failingTarget);
      await assert.rejects(
        () =>
          ghClone({
            workspaceConnectionId: "ws-1",
            memberId: "mem-1",
            ownerWithName: "OwnEverythingAI/fail-repo",
            targetParentDir: ungrantedParent,
            targetDir: failingTarget,
            grantedFolders: [failingTarget],
            store,
            execFileFn: async () => ({
              code: 1,
              stdout: "",
              stderr: "clone failed",
            }),
          }),
        (err: unknown) =>
          err instanceof PolicyError && err.code === "GH_CLONE_FAILED",
      );
      assert.equal(fs.existsSync(failingTarget), false);
    } finally {
      await store.close();
    }
  });
});
