import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  PolicyError,
  assertAllowedScriptSpec,
  assertGrantedNewChildPath,
  assertGrantedWorkingDir,
  findMatchingGrantRef,
  normalizeGrantMemberId,
  pinDirectoryIdentity,
  resolveScopedGrantedFolderPaths,
  scopedGrantMatches,
} from "./policy.ts";
import { normalizeWorkspaceOrigin } from "./workspace-client.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("desktop sidecar security policy regressions", () => {
  it("rejects env / /usr/bin/env shell-trampoline smuggling in assertAllowedScriptSpec", () => {
    const grant = makeTempDir("oe-env-smuggle-");

    for (const cmd of ["env", "/usr/bin/env"]) {
      assert.throws(
        () =>
          assertAllowedScriptSpec(
            { command: cmd, args: ["sh", "-c", "id"], workingDir: grant },
            [grant],
          ),
        (err: unknown) => err instanceof PolicyError,
        `Expected ${cmd} wrapper to be rejected`,
      );
    }
  });

  it("rejects command symlinks resolving to disallowed shells or trampolines", () => {
    const grant = makeTempDir("oe-cmd-symlink-");
    const relLink = path.join(grant, "tool");
    const absLink = path.join(grant, "sneaky");
    const shTarget = fs.existsSync("/bin/sh") ? "/bin/sh" : "/usr/bin/env";
    const envTarget = fs.existsSync("/usr/bin/env") ? "/usr/bin/env" : shTarget;

    fs.symlinkSync(shTarget, relLink);
    fs.symlinkSync(envTarget, absLink);

    assert.throws(
      () =>
        assertAllowedScriptSpec(
          { command: "./tool", args: ["-c", "id"], workingDir: grant },
          [grant],
        ),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "SHELL_WRAPPER_FORBIDDEN",
    );

    assert.throws(
      () =>
        assertAllowedScriptSpec(
          { command: absLink, args: ["id"], workingDir: grant },
          [grant],
        ),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "SHELL_WRAPPER_FORBIDDEN",
    );
  });

  it("rejects broken symlinks inside granted folders in assertGrantedNewChildPath", () => {
    const root = makeTempDir("oe-broken-sym-");
    const grant = path.join(root, "grant");
    const outside = path.join(root, "outside");
    fs.mkdirSync(grant);
    fs.mkdirSync(outside);

    const brokenSymlink = path.join(grant, "broken-wt");
    fs.symlinkSync(path.join(outside, "nonexistent-target"), brokenSymlink);

    assert.throws(
      () => assertGrantedNewChildPath(brokenSymlink, [grant]),
      (err: unknown) =>
        err instanceof PolicyError && err.code === "SYMLINK_ESCAPE",
    );
  });

  it("rejects embedded userinfo credentials in normalizeWorkspaceOrigin", () => {
    assert.throws(
      () => normalizeWorkspaceOrigin("https://example.com@evil.com"),
      /credentials/i,
    );
  });

  it("enforces principal-scoped folder grant normalization and isolation", () => {
    assert.equal(normalizeGrantMemberId(undefined), "");
    assert.equal(normalizeGrantMemberId(""), "");
    assert.equal(normalizeGrantMemberId("paired-member"), "");
    assert.equal(normalizeGrantMemberId("  mem-1  "), "mem-1");

    const grants = [
      { workspaceConnectionId: "ws-1", memberId: "mem-1", path: "/repos/ws1-mem1" },
      { workspaceConnectionId: "ws-1", memberId: "paired-member", path: "/repos/ws1-unbound" },
      { workspaceConnectionId: "ws-2", memberId: "mem-1", path: "/repos/ws2-mem1" },
    ];

    // Explicit mem-1 in ws-1 sees ONLY its own grant (unresolved grant never acts as wildcard)
    assert.deepEqual(
      resolveScopedGrantedFolderPaths(grants, "ws-1", "mem-1"),
      ["/repos/ws1-mem1"],
    );
    // Distinct member mem-2 in ws-1 sees neither mem-1 nor unresolved grants
    assert.deepEqual(
      resolveScopedGrantedFolderPaths(grants, "ws-1", "mem-2"),
      [],
    );
    // Unresolved / pre-refresh caller sees only unbound ws-1 grant, never mem-1's explicit grant
    assert.deepEqual(
      resolveScopedGrantedFolderPaths(grants, "ws-1", ""),
      ["/repos/ws1-unbound"],
    );
    assert.equal(scopedGrantMatches(grants[1]!, "ws-1", "mem-1"), false);
    assert.equal(scopedGrantMatches(grants[1]!, "ws-1", "paired-member"), true);
    assert.equal(scopedGrantMatches(grants[0]!, "ws-1", "paired-member"), false);
    assert.equal(scopedGrantMatches(grants[0]!, "ws-2", "mem-1"), false);
    assert.deepEqual(
      resolveScopedGrantedFolderPaths(grants, "ws-2", "mem-1"),
      ["/repos/ws2-mem1"],
    );

    const root = fs.realpathSync(makeTempDir("oe-grant-ref-"));
    const sub = path.join(root, "sub");
    const nested = path.join(sub, "deep");
    fs.mkdirSync(nested, { recursive: true });
    assert.equal(findMatchingGrantRef(nested, [root, sub]), sub);
    assert.equal(findMatchingGrantRef(os.tmpdir(), [sub]), null);
  });

  it("Astra P1: rejects granted parent replacement or intermediate symlink even when target exists inside symlinked sibling", () => {
    const base = fs.realpathSync(makeTempDir("oe-grant-swap-"));
    const parentDir = path.join(base, "granted-parent");
    const approvedChild = path.join(parentDir, "approved-child");
    const unapprovedSibling = path.join(base, "unapproved-sibling");
    const decoyChild = path.join(unapprovedSibling, "approved-child");
    fs.mkdirSync(approvedChild, { recursive: true });
    fs.mkdirSync(decoyChild, { recursive: true });

    const pin = pinDirectoryIdentity(parentDir);
    const pins = new Map([[parentDir, pin]]);
    assert.equal(
      assertGrantedWorkingDir(approvedChild, [parentDir], { expectedGrantPins: pins }),
      approvedChild,
    );

    // Replace granted parent directory with a symlink to unapprovedSibling
    fs.rmSync(parentDir, { recursive: true, force: true });
    fs.symlinkSync(unapprovedSibling, parentDir);

    assert.throws(
      () =>
        assertGrantedWorkingDir(approvedChild, [parentDir], {
          expectedGrantPins: pins,
        }),
      (err: unknown) =>
        err instanceof PolicyError &&
        (err.code === "SYMLINK_ESCAPE" || err.code === "ROOT_CHANGED"),
    );

    // Also fail without pins when grantRoot itself is a symlink
    assert.throws(
      () => assertGrantedWorkingDir(approvedChild, [parentDir]),
      (err: unknown) => err instanceof PolicyError && err.code === "SYMLINK_ESCAPE",
    );
  });

  it("Astra P1 (task-475): rejects ancestor symlink above approved grant root in pinDirectoryIdentity and assertGrantedWorkingDir", () => {
    const base = fs.realpathSync(makeTempDir("oe-ancestor-sym-"));
    const parentDir = path.join(base, "parent");
    const approvedDir = path.join(parentDir, "approved");
    const decoyParent = path.join(base, "decoy-parent");
    const decoyApproved = path.join(decoyParent, "approved");
    fs.mkdirSync(approvedDir, { recursive: true });
    fs.mkdirSync(decoyApproved, { recursive: true });

    // Valid initially (even when base itself is under OS temp dir)
    const initialPin = pinDirectoryIdentity(approvedDir);
    assert.equal(initialPin.realPath, approvedDir);

    // Replace ancestor `parentDir` with a symlink to `decoyParent` (`approved` leaf itself is a real directory inside decoyParent)
    fs.rmSync(parentDir, { recursive: true, force: true });
    fs.symlinkSync(decoyParent, parentDir, "dir");
    assert.equal(fs.lstatSync(approvedDir).isSymbolicLink(), false);

    assert.throws(
      () => pinDirectoryIdentity(approvedDir),
      (err: unknown) => err instanceof PolicyError && err.code === "SYMLINK_ESCAPE",
    );
    assert.throws(
      () => assertGrantedWorkingDir(approvedDir, [approvedDir]),
      (err: unknown) => err instanceof PolicyError && err.code === "SYMLINK_ESCAPE",
    );
  });

  it("Astra P1 (task-516): rejects symlinked ancestors even at >260 directory depth", () => {
    const base = fs.realpathSync(makeTempDir("oe-deep-sym-"));
    const grantRoot = path.join(base, "grant");
    const realInsideGrant = path.join(grantRoot, "real-sub");
    const symInsideGrant = path.join(grantRoot, "sym-sub");
    const leafChain = Array.from({ length: 270 }, () => "d");
    const deepRealLeaf = path.join(realInsideGrant, ...leafChain);
    fs.mkdirSync(deepRealLeaf, { recursive: true });
    fs.symlinkSync(realInsideGrant, symInsideGrant, "dir");

    const deepSymlinkedPath = path.join(symInsideGrant, ...leafChain);
    assert.throws(
      () => pinDirectoryIdentity(deepSymlinkedPath),
      (err: unknown) => err instanceof PolicyError && err.code === "SYMLINK_ESCAPE",
    );
    assert.throws(
      () => assertGrantedWorkingDir(deepSymlinkedPath, [grantRoot]),
      (err: unknown) => err instanceof PolicyError && err.code === "SYMLINK_ESCAPE",
    );
    assert.throws(
      () => assertGrantedWorkingDir(deepSymlinkedPath, [deepSymlinkedPath]),
      (err: unknown) => err instanceof PolicyError && err.code === "SYMLINK_ESCAPE",
    );
  });
});
