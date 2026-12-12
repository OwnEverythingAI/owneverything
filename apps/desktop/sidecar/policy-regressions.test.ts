import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  PolicyError,
  assertAllowedScriptSpec,
  assertGrantedNewChildPath,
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
});
