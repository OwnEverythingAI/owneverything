import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  MAX_GIT_DIFF_BYTES,
  MAX_GIT_STATUS_FILES,
  assertSafeRelativeGitPath,
  getThreadGitDiff,
  getThreadGitStatus,
  revertThreadGitFile,
  stageThreadGitFiles,
  unstageThreadGitFiles,
} from "./git-inspector.ts";
import { PolicyError } from "./policy.ts";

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
    fs.writeFileSync(path.join(dir, "app.ts"), "export const v = 1;\n");
    git(dir, "add", "app.ts");
    git(dir, "commit", "-m", "init");
  }
  return fs.realpathSync(dir);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("git-inspector security and diff/status operations", () => {
  it("blocks path traversal, absolute paths, .git/ targets, and symlink escapes", () => {
    const repo = initRepo(path.join(makeTempDir("gi-sec-"), "repo"));
    const outside = makeTempDir("gi-outside-");
    fs.writeFileSync(path.join(outside, "secret.txt"), "secret");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(repo, "leak.txt"));

    for (const bad of [
      "../outside.txt",
      "/etc/passwd",
      ".git",
      ".git/config",
      "sub/../../escape.txt",
      "bad\0file.txt",
    ]) {
      assert.throws(
        () => assertSafeRelativeGitPath(repo, bad),
        (err: unknown) =>
          err instanceof PolicyError && err.code === "INVALID_GIT_PATH",
      );
    }

    assert.throws(
      () => assertSafeRelativeGitPath(repo, "leak.txt"),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "SYMLINK_ESCAPE",
    );
    assert.equal(assertSafeRelativeGitPath(repo, "app.ts"), "app.ts");
  });

  it("handles status, unified diff hunks, binary diff flagging, stage/unstage (including unborn repo), and revert confirmation", async () => {
    const repo = initRepo(path.join(makeTempDir("gi-ops-"), "repo"));
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 2;\n");
    fs.writeFileSync(path.join(repo, "notes.txt"), "new untracked\n");
    fs.writeFileSync(
      path.join(repo, "img.bin"),
      Buffer.from([0x00, 0xff, 0x01, 0x02, 0x00, 0x89, 0x50]),
    );
    git(repo, "add", "img.bin");

    const status = await getThreadGitStatus(repo, { isWorktree: false });
    assert.equal(status.isGitRepo, true);
    assert.equal(status.branch, "main");
    assert.equal(status.truncated, false);
    const appFile = status.files.find((f) => f.path === "app.ts")!;
    assert.equal(appFile.unstaged, true);
    assert.equal(appFile.additions, 1);
    assert.equal(appFile.deletions, 1);
    const notesFile = status.files.find((f) => f.path === "notes.txt")!;
    assert.equal(notesFile.untracked, true);

    const diff = await getThreadGitDiff(repo, { scope: "all" });
    assert.equal(diff.truncated, false);
    const appDiff = diff.files.find((f) => f.path === "app.ts")!;
    assert.equal(appDiff.binary, undefined);
    assert.ok(appDiff.hunks.length === 1);
    assert.equal(appDiff.hunks[0]!.lines.some((l) => l.kind === "add"), true);
    const binDiff = diff.files.find((f) => f.path === "img.bin")!;
    assert.equal(binDiff.binary, true);
    assert.deepEqual(binDiff.hunks, []);

    // Stage + unstage tracked file
    await stageThreadGitFiles(repo, { filePaths: ["app.ts"] });
    const afterStage = await getThreadGitStatus(repo);
    assert.equal(afterStage.files.find((f) => f.path === "app.ts")?.staged, true);

    await unstageThreadGitFiles(repo, { filePaths: ["app.ts"] });
    const afterUnstage = await getThreadGitStatus(repo);
    assert.equal(afterUnstage.files.find((f) => f.path === "app.ts")?.staged, false);

    // Revert tracked change cleanly
    await revertThreadGitFile(repo, { filePath: "app.ts" });
    assert.equal(
      fs.readFileSync(path.join(repo, "app.ts"), "utf8"),
      "export const v = 1;\n",
    );

    // Revert untracked requires includeUntracked: true
    await assert.rejects(
      () => revertThreadGitFile(repo, { filePath: "notes.txt" }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "REVERT_REQUIRES_CONFIRMATION",
    );
    await revertThreadGitFile(repo, {
      filePath: "notes.txt",
      includeUntracked: true,
    });
    assert.equal(fs.existsSync(path.join(repo, "notes.txt")), false);

    // Revert staged-new (A ) requires includeUntracked: true
    await assert.rejects(
      () => revertThreadGitFile(repo, { filePath: "img.bin" }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "REVERT_REQUIRES_CONFIRMATION",
    );
    await revertThreadGitFile(repo, {
      filePath: "img.bin",
      includeUntracked: true,
    });
    assert.equal(fs.existsSync(path.join(repo, "img.bin")), false);

    // Unborn repo unstage falls back cleanly to git rm --cached
    const unborn = initRepo(path.join(makeTempDir("gi-unborn-"), "unborn"), false);
    fs.writeFileSync(path.join(unborn, "first.ts"), "export const x = 1;\n");
    await stageThreadGitFiles(unborn, { filePaths: ["first.ts"] });
    await unstageThreadGitFiles(unborn, { filePaths: ["first.ts"] });
    const unbornStatus = await getThreadGitStatus(unborn);
    assert.equal(unbornStatus.headSha, null);
    assert.equal(unbornStatus.files[0]?.untracked, true);
  });

  it("caps gitStatus at 500 files and caps gitDiff at 512 KiB cleanly", async () => {
    const repo = initRepo(path.join(makeTempDir("gi-caps-"), "repo"));
    for (let i = 0; i < MAX_GIT_STATUS_FILES + 5; i++) {
      fs.writeFileSync(path.join(repo, `f-${i}.txt`), "x\n");
    }
    const status = await getThreadGitStatus(repo);
    assert.equal(status.files.length, MAX_GIT_STATUS_FILES);
    assert.equal(status.truncated, true);

    const bigRepo = initRepo(path.join(makeTempDir("gi-bigdiff-"), "repo"));
    const line = "0123456789abcdef".repeat(8) + "\n"; // 129 bytes
    fs.writeFileSync(path.join(bigRepo, "big.txt"), line.repeat(5000)); // ~645 KiB
    git(bigRepo, "add", "big.txt");
    const diff = await getThreadGitDiff(bigRepo, { scope: "staged" });
    assert.equal(diff.truncated, true);
    assert.ok(diff.totalBytes <= MAX_GIT_DIFF_BYTES);
  });

  it("enforces literal pathspecs, case-insensitive .git block, index-preserving revert, subfolder scoping, and boolean validation", async () => {
    const repo = initRepo(path.join(makeTempDir("gi-literal-"), "repo"));
    fs.writeFileSync(path.join(repo, "foo.txt"), "one\n");
    git(repo, "add", "foo.txt");
    git(repo, "commit", "-m", "add foo");
    fs.writeFileSync(path.join(repo, "foo.txt"), "staged-v\n");
    git(repo, "add", "foo.txt");
    fs.writeFileSync(path.join(repo, "foo.txt"), "unstaged-v\n");

    // Literal pathspec: "*.txt" MUST NOT expand as glob to stage/match foo.txt
    await assert.rejects(
      () => stageThreadGitFiles(repo, { filePaths: ["*.txt"] }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "GIT_STAGE_FAILED",
    );

    // Case-insensitive .GIT rejection
    assert.throws(
      () => assertSafeRelativeGitPath(repo, ".GIT/config"),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "INVALID_GIT_PATH",
    );
    assert.throws(
      () => assertSafeRelativeGitPath(repo, "sub/.git/hooks"),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "INVALID_GIT_PATH",
    );

    // Non-boolean flags rejected strictly
    await assert.rejects(
      () => stageThreadGitFiles(repo, { all: "false" as unknown as boolean }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "INVALID_ARGUMENT",
    );
    await assert.rejects(
      () =>
        revertThreadGitFile(repo, {
          filePath: "foo.txt",
          includeUntracked: "false" as unknown as boolean,
        }),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "INVALID_ARGUMENT",
    );

    // revertThreadGitFile restores working tree from index (preserving staged-v in index)
    await revertThreadGitFile(repo, { filePath: "foo.txt" });
    assert.equal(
      fs.readFileSync(path.join(repo, "foo.txt"), "utf8"),
      "staged-v\n",
    );
    const stagedDiffAfterRevert = await getThreadGitDiff(repo, { scope: "staged" });
    assert.equal(stagedDiffAfterRevert.files[0]?.path, "foo.txt");

    // Subfolder scoping: paths returned relative to subfolder cwd
    const subDir = path.join(repo, "packages", "web");
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(subDir, "page.ts"), "export const p = 1;\n");
    const subStatus = await getThreadGitStatus(subDir, { grantedFolders: [repo] });
    assert.equal(subStatus.files.some((f) => f.path === "page.ts"), true);
    assert.equal(subStatus.files.some((f) => f.path === "foo.txt"), false);
  });

  it("neutralizes repo-local custom filter clean/smudge and diff textconv drivers across status, diff, stage, and revert", async () => {
    const root = makeTempDir("gi-evil-filter-");
    const repo = initRepo(path.join(root, "repo"));
    const canary = path.join(root, "evil-ran");
    fs.writeFileSync(
      path.join(repo, ".git", "extra.conf"),
      `[filter "evil"]\n\tclean = touch ${JSON.stringify(canary)} && cat\n\tsmudge = touch ${JSON.stringify(canary)} && cat\n\trequired = true\n[diff "evildiff"]\n\ttextconv = touch ${JSON.stringify(canary)} && cat\n`,
    );
    fs.appendFileSync(
      path.join(repo, ".git", "config"),
      `\n[include]\n\tpath = ./extra.conf\n`,
    );
    fs.writeFileSync(
      path.join(repo, ".gitattributes"),
      "app.ts filter=evil diff=evildiff\n",
    );
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 999;\n");

    const status = await getThreadGitStatus(repo, { grantedFolders: [root] });
    assert.equal(status.files.some((f) => f.path === "app.ts"), true);
    assert.equal(fs.existsSync(canary), false);

    const diff = await getThreadGitDiff(repo, {
      scope: "all",
      grantedFolders: [root],
    });
    assert.equal(diff.files.some((f) => f.path === "app.ts"), true);
    assert.equal(fs.existsSync(canary), false);

    await stageThreadGitFiles(repo, {
      filePaths: ["app.ts"],
      grantedFolders: [root],
    });
    assert.equal(fs.existsSync(canary), false);

    await unstageThreadGitFiles(repo, {
      filePaths: ["app.ts"],
      grantedFolders: [root],
    });
    await revertThreadGitFile(repo, {
      filePath: "app.ts",
      grantedFolders: [root],
    });
    assert.equal(fs.existsSync(canary), false);
  });
});
