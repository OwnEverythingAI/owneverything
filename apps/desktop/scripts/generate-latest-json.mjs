#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

export const UPDATER_PLATFORM_SPECS = [
  {
    platform: "darwin-aarch64",
    artifactName: "OwnEverything-Desktop-macos-arm64.app.tar.gz",
    sigName: "OwnEverything-Desktop-macos-arm64.app.tar.gz.sig",
  },
  {
    platform: "darwin-x86_64",
    artifactName: "OwnEverything-Desktop-macos-x64.app.tar.gz",
    sigName: "OwnEverything-Desktop-macos-x64.app.tar.gz.sig",
  },
  {
    platform: "windows-x86_64",
    artifactName: "OwnEverything-Desktop-windows-x64-setup.exe",
    sigName: "OwnEverything-Desktop-windows-x64-setup.exe.sig",
  },
];

function decodeMinisignBlob(rawTextOrBase64) {
  const trimmed = String(rawTextOrBase64 ?? "").trim();
  if (!trimmed) {
    throw new Error("Empty minisign payload");
  }
  if (trimmed.startsWith("untrusted comment:")) {
    return trimmed;
  }
  const decoded = Buffer.from(trimmed, "base64").toString("utf8").trim();
  if (!decoded.startsWith("untrusted comment:")) {
    throw new Error("Payload is not a valid minisign key or signature");
  }
  return decoded;
}

export function parseMinisignPubkey(rawPubkey) {
  const text = decodeMinisignBlob(rawPubkey);
  const lines = text.split(/\r?\n/).map((l) => l.trim());
  if (lines.length < 2) {
    throw new Error("Minisign public key must contain at least 2 lines");
  }
  const bytes = Buffer.from(lines[1], "base64");
  if (bytes.length !== 42) {
    throw new Error(
      `Invalid minisign public key length: expected 42 bytes, got ${bytes.length}`,
    );
  }
  const alg = bytes.subarray(0, 2).toString("ascii");
  if (alg !== "RW") {
    throw new Error(`Unsupported minisign public key algorithm '${alg}'`);
  }
  const keyId = bytes.subarray(2, 10);
  const rawEd25519Pub = bytes.subarray(10, 42);
  const spki = Buffer.concat([ED25519_SPKI_PREFIX, rawEd25519Pub]);
  const publicKey = crypto.createPublicKey({
    key: spki,
    format: "der",
    type: "spki",
  });
  return { keyId, publicKey };
}

export function verifyMinisignSignature(artifactBytes, rawSigText, rawPubkey) {
  const { keyId: expectedKeyId, publicKey } = parseMinisignPubkey(rawPubkey);
  const sigText = decodeMinisignBlob(rawSigText);
  const lines = sigText.split(/\r?\n/).map((l) => l.trim());
  if (lines.length < 2) {
    throw new Error("Minisign signature must contain at least 2 lines");
  }
  const sigBytes = Buffer.from(lines[1], "base64");
  if (sigBytes.length !== 74) {
    throw new Error(
      `Invalid minisign signature length: expected 74 bytes, got ${sigBytes.length}`,
    );
  }
  const alg = sigBytes.subarray(0, 2).toString("ascii");
  const sigKeyId = sigBytes.subarray(2, 10);
  const signature = sigBytes.subarray(10, 74);

  if (!sigKeyId.equals(expectedKeyId)) {
    throw new Error(
      `Minisign signature key ID ${sigKeyId.toString("hex")} does not match public key ID ${expectedKeyId.toString("hex")}`,
    );
  }

  let dataToVerify;
  if (alg === "ED") {
    dataToVerify = crypto
      .createHash("blake2b512")
      .update(artifactBytes)
      .digest();
  } else if (alg === "Ed") {
    dataToVerify = artifactBytes;
  } else {
    throw new Error(`Unsupported minisign signature algorithm '${alg}'`);
  }

  const valid = crypto.verify(null, dataToVerify, publicKey, signature);
  if (!valid) {
    throw new Error("Ed25519 signature verification failed");
  }

  // If trusted comment + global signature lines are present, verify them too.
  if (lines.length >= 4 && lines[2].startsWith("trusted comment:")) {
    const trustedComment = lines[2].slice("trusted comment:".length).trimStart();
    const globalSig = Buffer.from(lines[3], "base64");
    const globalPayload = Buffer.concat([
      signature,
      Buffer.from(trustedComment, "utf8"),
    ]);
    const globalValid = crypto.verify(null, globalPayload, publicKey, globalSig);
    if (!globalValid) {
      throw new Error("Minisign trusted-comment global signature verification failed");
    }
  }
  return true;
}

export async function generateLatestManifestAndChecksums({
  tag,
  repo,
  artifactsDir,
  pubkey = "",
  notes = "",
  pubDate = new Date().toISOString(),
  requirePlatforms = [],
}) {
  const version = String(tag).startsWith("v") ? String(tag).slice(1) : String(tag);
  const resolvedDir = path.resolve(artifactsDir);
  if (!fs.existsSync(resolvedDir)) {
    throw new Error(`Artifacts directory not found: ${resolvedDir}`);
  }

  const platforms = {};
  for (const spec of UPDATER_PLATFORM_SPECS) {
    const artifactPath = path.join(resolvedDir, spec.artifactName);
    const sigPath = path.join(resolvedDir, spec.sigName);
    const hasArtifact = fs.existsSync(artifactPath);
    const hasSig = fs.existsSync(sigPath);

    if (!hasArtifact && !hasSig) {
      continue;
    }
    if (hasArtifact !== hasSig) {
      throw new Error(
        `Incomplete updater pair for ${spec.platform}: artifact=${hasArtifact}, sig=${hasSig}`,
      );
    }

    const sigRaw = (await fsp.readFile(sigPath, "utf8")).trim();
    if (!sigRaw) {
      throw new Error(`Empty signature file: ${spec.sigName}`);
    }
    if (pubkey.trim()) {
      const artifactBytes = await fsp.readFile(artifactPath);
      try {
        verifyMinisignSignature(artifactBytes, sigRaw, pubkey);
      } catch (err) {
        throw new Error(
          `Signature verification failed for ${spec.artifactName}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    platforms[spec.platform] = {
      signature: sigRaw,
      url: `https://github.com/${repo}/releases/download/${tag}/${spec.artifactName}`,
    };
  }

  for (const required of requirePlatforms) {
    if (!platforms[required]) {
      throw new Error(
        `Required updater platform '${required}' missing from ${resolvedDir}`,
      );
    }
  }
  if (Object.keys(platforms).length === 0) {
    throw new Error(`No desktop updater artifacts found in ${resolvedDir}`);
  }

  const manifest = {
    version,
    notes: notes || `OwnEverything Desktop ${tag}`,
    pub_date: pubDate,
    platforms,
  };

  // Compute SHA256SUMS.txt across all downloadable binary artifacts (sorted deterministically).
  const checksumTargets = fs
    .readdirSync(resolvedDir, { withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => e.name)
    .filter(
      (name) =>
        name !== "SHA256SUMS.txt" &&
        name !== "latest.json" &&
        !name.endsWith(".sig"),
    )
    .sort((a, b) => a.localeCompare(b));

  const checksumLines = [];
  for (const name of checksumTargets) {
    const data = await fsp.readFile(path.join(resolvedDir, name));
    const digest = crypto.createHash("sha256").update(data).digest("hex");
    checksumLines.push(`${digest}  ${name}`);
  }

  return {
    manifest,
    checksumsText: `${checksumLines.join("\n")}\n`,
  };
}

function parseArgs(argv) {
  const opts = {
    help: false,
    tag: "",
    repo: process.env.GITHUB_REPOSITORY || "OwnEverythingAI/owneverything",
    artifactsDir: "",
    pubkey: process.env.TAURI_UPDATER_PUBKEY || "",
    notes: "",
    outManifest: "",
    outChecksums: "",
    requirePlatforms: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      opts.help = true;
    } else if (arg === "--tag") {
      opts.tag = argv[++i];
    } else if (arg.startsWith("--tag=")) {
      opts.tag = arg.slice("--tag=".length);
    } else if (arg === "--repo") {
      opts.repo = argv[++i];
    } else if (arg.startsWith("--repo=")) {
      opts.repo = arg.slice("--repo=".length);
    } else if (arg === "--artifacts-dir") {
      opts.artifactsDir = argv[++i];
    } else if (arg.startsWith("--artifacts-dir=")) {
      opts.artifactsDir = arg.slice("--artifacts-dir=".length);
    } else if (arg === "--pubkey") {
      opts.pubkey = argv[++i];
    } else if (arg.startsWith("--pubkey=")) {
      opts.pubkey = arg.slice("--pubkey=".length);
    } else if (arg === "--notes") {
      opts.notes = argv[++i];
    } else if (arg.startsWith("--notes=")) {
      opts.notes = arg.slice("--notes=".length);
    } else if (arg === "--out-manifest") {
      opts.outManifest = argv[++i];
    } else if (arg === "--out-checksums") {
      opts.outChecksums = argv[++i];
    } else if (arg === "--require-platform") {
      opts.requirePlatforms.push(argv[++i]);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(
      [
        "Usage: node apps/desktop/scripts/generate-latest-json.mjs --tag vX.Y.Z --artifacts-dir <dir> [options]",
        "",
        "Verifies Tauri Ed25519 .sig files against TAURI_UPDATER_PUBKEY and writes",
        "latest.json and SHA256SUMS.txt.",
        "",
      ].join("\n"),
    );
    return;
  }
  if (!opts.tag || !opts.artifactsDir) {
    throw new Error("--tag and --artifacts-dir are required");
  }

  const { manifest, checksumsText } = await generateLatestManifestAndChecksums({
    tag: opts.tag,
    repo: opts.repo,
    artifactsDir: opts.artifactsDir,
    pubkey: opts.pubkey,
    notes: opts.notes,
    requirePlatforms: opts.requirePlatforms,
  });

  const manifestPath = opts.outManifest
    ? path.resolve(opts.outManifest)
    : path.join(path.resolve(opts.artifactsDir), "latest.json");
  const checksumsPath = opts.outChecksums
    ? path.resolve(opts.outChecksums)
    : path.join(path.resolve(opts.artifactsDir), "SHA256SUMS.txt");

  await fsp.writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await fsp.writeFile(checksumsPath, checksumsText, "utf8");

  process.stdout.write(
    `Generated ${manifestPath} (platforms: ${Object.keys(manifest.platforms).join(", ")}) and ${checksumsPath}\n`,
  );
}

const isEntrypoint =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
