import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  REPO_ROOT,
  compareSemver,
  decideReleasePromotion,
  extractCargoLockPackageVersion,
  extractCargoPackageVersion,
  verifyReleaseVersions,
} from "./verify-release-versions.mjs";
import {
  generateLatestManifestAndChecksums,
  verifyMinisignSignature,
} from "./generate-latest-json.mjs";

function makeMinisignTestPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const spkiDer = publicKey.export({ format: "der", type: "spki" });
  const rawPub = spkiDer.subarray(spkiDer.length - 32);
  const keyId = crypto.randomBytes(8);
  const pubBlob = Buffer.concat([Buffer.from("Ed", "ascii"), keyId, rawPub]);
  const pubText = `untrusted comment: minisign public key\n${pubBlob.toString("base64")}\n`;
  const pubBase64 = Buffer.from(pubText, "utf8").toString("base64");

  const signArtifact = (bytes, { prehashed = true } = {}) => {
    const alg = prehashed ? "ED" : "Ed";
    const payload = prehashed
      ? crypto.createHash("blake2b512").update(bytes).digest()
      : bytes;
    const sig = crypto.sign(null, payload, privateKey);
    const sigBlob = Buffer.concat([Buffer.from(alg, "ascii"), keyId, sig]);
    const trustedComment = "timestamp:1766770000\tfile:artifact";
    const globalSig = crypto.sign(
      null,
      Buffer.concat([sig, Buffer.from(trustedComment, "utf8")]),
      privateKey,
    );
    const sigText = [
      "untrusted comment: signature from test key",
      sigBlob.toString("base64"),
      `trusted comment: ${trustedComment}`,
      globalSig.toString("base64"),
    ].join("\n");
    return Buffer.from(sigText, "utf8").toString("base64");
  };

  return { pubBase64, signArtifact };
}

test("SemVer comparison and release latest promotion guardrails", () => {
  assert.ok(compareSemver("v0.10.0", "v0.9.1") > 0);
  assert.ok(compareSemver("v0.9.1", "v0.9.1-rc.1") > 0);
  assert.ok(compareSemver("v0.9.1-rc.2", "v0.9.1-rc.1") > 0);

  const rc = decideReleasePromotion({
    tag: "v0.9.1-rc.1",
    currentLatestTag: "v0.9.0",
  });
  assert.equal(rc.prerelease, true);
  assert.equal(rc.promoteLatest, false);

  const newer = decideReleasePromotion({
    tag: "v0.9.1",
    currentLatestTag: "v0.9.0",
  });
  assert.equal(newer.prerelease, false);
  assert.equal(newer.promoteLatest, true);

  const backport = decideReleasePromotion({
    tag: "v0.9.2",
    currentLatestTag: "v0.10.0",
  });
  assert.equal(backport.prerelease, false);
  assert.equal(backport.promoteLatest, false);
});

test("Cargo.toml and Cargo.lock parsers + live repo version lockstep check", () => {
  assert.equal(
    extractCargoPackageVersion('[package]\nname = "owneverything-desktop"\nversion = "0.9.0"\n'),
    "0.9.0",
  );
  assert.equal(
    extractCargoLockPackageVersion(
      '[[package]]\nname = "other"\nversion = "1.0.0"\n\n[[package]]\nname = "owneverything-desktop"\nversion = "0.9.0"\n',
      "owneverything-desktop",
    ),
    "0.9.0",
  );
  const rootPkg = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"),
  );
  const current = verifyReleaseVersions({ tag: `v${rootPkg.version}` });
  assert.equal(current.ok, true, current.errors.join("; "));
  const mismatch = verifyReleaseVersions({ tag: "v9.9.9" });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.errors.length, 5);
});

test("generateLatestManifestAndChecksums cryptographically verifies minisign .sig files and writes manifest + SHA256SUMS", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-latest-json-"));
  try {
    const { pubBase64, signArtifact } = makeMinisignTestPair();
    const armBytes = Buffer.from("mock-macos-arm64-tarball");
    const x64Bytes = Buffer.from("mock-macos-x64-tarball");
    const dmgBytes = Buffer.from("mock-macos-arm64-dmg");

    await fsp.writeFile(
      path.join(tmpDir, "OwnEverything-Desktop-macos-arm64.app.tar.gz"),
      armBytes,
    );
    await fsp.writeFile(
      path.join(tmpDir, "OwnEverything-Desktop-macos-arm64.app.tar.gz.sig"),
      signArtifact(armBytes, { prehashed: true }),
    );
    await fsp.writeFile(
      path.join(tmpDir, "OwnEverything-Desktop-macos-x64.app.tar.gz"),
      x64Bytes,
    );
    await fsp.writeFile(
      path.join(tmpDir, "OwnEverything-Desktop-macos-x64.app.tar.gz.sig"),
      signArtifact(x64Bytes, { prehashed: false }),
    );
    await fsp.writeFile(
      path.join(tmpDir, "OwnEverything-Desktop-macos-arm64.dmg"),
      dmgBytes,
    );

    const { manifest, checksumsText } = await generateLatestManifestAndChecksums({
      tag: "v0.9.1",
      repo: "OwnEverythingAI/owneverything",
      artifactsDir: tmpDir,
      pubkey: pubBase64,
      requirePlatforms: ["darwin-aarch64", "darwin-x86_64"],
    });

    assert.equal(manifest.version, "0.9.1");
    assert.equal(manifest.notes, "OwnEverything v0.9.1");
    assert.deepEqual(Object.keys(manifest.platforms).sort(), [
      "darwin-aarch64",
      "darwin-x86_64",
    ]);
    assert.equal(
      manifest.platforms["darwin-aarch64"].url,
      "https://github.com/OwnEverythingAI/owneverything/releases/download/v0.9.1/OwnEverything-Desktop-macos-arm64.app.tar.gz",
    );
    assert.ok(checksumsText.includes("OwnEverything-Desktop-macos-arm64.dmg"));
    assert.ok(checksumsText.includes("OwnEverything-Desktop-macos-arm64.app.tar.gz"));

    // Tampering with artifact bytes must fail Ed25519 verification.
    assert.throws(
      () =>
        verifyMinisignSignature(
          Buffer.from("tampered-bytes"),
          signArtifact(armBytes),
          pubBase64,
        ),
      /Ed25519 signature verification failed/,
    );
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
