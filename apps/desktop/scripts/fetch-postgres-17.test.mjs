import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  EMPTY_SHA256,
  PG17_MANIFEST,
  REQUIRED_BINARIES,
  SUPPORTED_TARGETS,
  auditDarwinPostgresMacho,
  fetchAndInstallPg17,
  inspectInstalledPg17,
  isForbiddenMachoRef,
  parseOtoolDeps,
  parseOtoolId,
  relocateDarwinPostgresDylibs,
  validateManifest,
} from "./fetch-postgres-17.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT_PATH = path.join(__dirname, "fetch-postgres-17.mjs");

test("PG17_MANIFEST passes validateManifest for all 4 supported targets", () => {
  const result = validateManifest(PG17_MANIFEST);
  assert.equal(result.valid, true, result.errors.join("; "));
  assert.equal(result.errors.length, 0);
  for (const target of SUPPORTED_TARGETS) {
    assert.ok(PG17_MANIFEST[target]);
    assert.notEqual(PG17_MANIFEST[target].sha256, EMPTY_SHA256);
  }
});

test("validateManifest rejects empty-payload SHA-256 digest", () => {
  const badManifest = structuredClone(PG17_MANIFEST);
  badManifest["aarch64-apple-darwin"].sha256 = EMPTY_SHA256;
  const result = validateManifest(badManifest);
  assert.equal(result.valid, false);
  assert.ok(
    result.errors.some((e) => e.includes("Empty-payload SHA-256")),
    `Unexpected errors: ${result.errors.join("; ")}`,
  );
});

test("validateManifest rejects insecure http:// URLs", () => {
  const badManifest = structuredClone(PG17_MANIFEST);
  badManifest["x86_64-unknown-linux-gnu"].url =
    "http://example.com/postgres.tar.gz";
  const result = validateManifest(badManifest);
  assert.equal(result.valid, false);
  assert.ok(
    result.errors.some((e) => e.includes("Invalid HTTPS URL")),
    `Unexpected errors: ${result.errors.join("; ")}`,
  );
});

test("fetchAndInstallPg17 rejects tampered archive bytes before extracting", async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "application/gzip" });
    res.end(Buffer.from("tampered-not-a-valid-pg17-archive"));
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");

  const tmpOut = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-fetch-pg17-test-"));
  try {
    await assert.rejects(
      () =>
        fetchAndInstallPg17({
          target: "aarch64-apple-darwin",
          outputDir: tmpOut,
          manifest: PG17_MANIFEST,
          fetcher: () =>
            fetch(`http://127.0.0.1:${addr.port}/postgresql-17.4.0.tar.gz`),
        }),
      /SHA-256 mismatch/,
    );
    assert.equal(fs.existsSync(path.join(tmpOut, "bin")), false);
  } finally {
    await fsp.rm(tmpOut, { recursive: true, force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test("fetchAndInstallPg17 extracts share/postgres.bki directly under outputDir/share/", async () => {
  const tmpWork = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-fetch-pg17-extract-"));
  const archiveSrc = path.join(tmpWork, "src");
  const archivePath = path.join(tmpWork, "pg17.tar.gz");
  const outputDir = path.join(tmpWork, "out");

  try {
    await fsp.mkdir(path.join(archiveSrc, "bin"), { recursive: true });
    await fsp.mkdir(path.join(archiveSrc, "lib"), { recursive: true });
    await fsp.mkdir(path.join(archiveSrc, "share"), { recursive: true });

    for (const bin of REQUIRED_BINARIES) {
      const binFile = path.join(archiveSrc, "bin", bin);
      await fsp.writeFile(binFile, "#!/bin/sh\nexit 0\n");
      await fsp.chmod(binFile, 0o755);
    }
    await fsp.writeFile(path.join(archiveSrc, "lib", "libpq.5.dylib"), "mock-lib");
    await fsp.symlink("libpq.5.dylib", path.join(archiveSrc, "lib", "libpq.dylib"));
    await fsp.writeFile(
      path.join(archiveSrc, "share", "postgres.bki"),
      "# mock postgres.bki",
    );

    execFileSync("tar", ["-czf", archivePath, "-C", archiveSrc, "."], {
      stdio: "pipe",
    });
    const archiveBytes = await fsp.readFile(archivePath);
    const sha256 = crypto.createHash("sha256").update(archiveBytes).digest("hex");

    const customManifest = structuredClone(PG17_MANIFEST);
    customManifest["aarch64-apple-darwin"].sha256 = sha256;

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(archiveBytes);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const result = await fetchAndInstallPg17({
        target: "aarch64-apple-darwin",
        outputDir,
        manifest: customManifest,
        fetcher: () => fetch(`http://127.0.0.1:${addr.port}/pg17.tar.gz`),
      });

      assert.equal(result.installed, true, result.missing.join(", "));
      assert.equal(
        fs.existsSync(path.join(outputDir, "share", "postgres.bki")),
        true,
      );
      assert.equal(
        fs.existsSync(path.join(outputDir, "share", "postgresql", "postgres.bki")),
        false,
      );
      assert.equal(
        fs.existsSync(path.join(outputDir, "lib", "libpq.5.dylib")),
        true,
      );
      // Unversioned linker alias symlink is pruned so duplicate Mach-O dylibs are not shipped.
      assert.equal(
        fs.existsSync(path.join(outputDir, "lib", "libpq.dylib")),
        false,
      );
      const inspected = await inspectInstalledPg17(outputDir);
      assert.equal(inspected.installed, true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fsp.rm(tmpWork, { recursive: true, force: true });
  }
});

test("CLI --check --require-installed exits 1 when PG17 binaries are absent", async () => {
  const emptyDir = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-pg17-empty-"));
  try {
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        [SCRIPT_PATH, "--check", "--require-installed", "--output-dir", emptyDir],
        { stdio: "pipe" },
      );
    } catch (err) {
      exitCode = err.status ?? 1;
    }
    assert.equal(exitCode, 1);
  } finally {
    await fsp.rm(emptyDir, { recursive: true, force: true });
  }
});

test("Mach-O otool parser, forbidden path audit, and relocation rewriter enforce self-contained dylibs", async () => {
  const otoolL = [
    "/tmp/pg/bin/postgres:",
    "\t/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib (compatibility version 3.0.0, current version 3.0.0)",
    "\t/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib (compatibility version 3.0.0, current version 3.0.0)",
    "\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1351.0.0)",
  ].join("\n");
  assert.deepEqual(parseOtoolDeps(otoolL), [
    "/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib",
    "/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib",
    "/usr/lib/libSystem.B.dylib",
  ]);
  assert.equal(
    parseOtoolId("/tmp/pg/lib/libpq.5.dylib:\n/Users/runner/work/postgresql-binaries/lib/libpq.5.dylib\n"),
    "/Users/runner/work/postgresql-binaries/lib/libpq.5.dylib",
  );
  assert.equal(isForbiddenMachoRef("/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib"), true);
  assert.equal(isForbiddenMachoRef("/usr/local/opt/openssl@3/lib/libcrypto.3.dylib"), true);
  assert.equal(isForbiddenMachoRef("/Users/runner/work/pg/lib/libpq.5.dylib"), true);
  assert.equal(isForbiddenMachoRef("@loader_path/../lib/libssl.3.dylib"), false);
  assert.equal(isForbiddenMachoRef("/usr/lib/libSystem.B.dylib"), false);

  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-macho-reloc-"));
  try {
    await fsp.mkdir(path.join(tmpDir, "bin"), { recursive: true });
    await fsp.mkdir(path.join(tmpDir, "lib"), { recursive: true });
    const fakeMachOHeader = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
    const pgBin = path.join(tmpDir, "bin", "postgres");
    const libpq = path.join(tmpDir, "lib", "libpq.5.dylib");
    const libssl = path.join(tmpDir, "lib", "libssl.3.dylib");
    const libcrypto = path.join(tmpDir, "lib", "libcrypto.3.dylib");
    await fsp.writeFile(pgBin, fakeMachOHeader);
    await fsp.writeFile(libpq, fakeMachOHeader);
    await fsp.writeFile(libssl, fakeMachOHeader);
    await fsp.writeFile(libcrypto, fakeMachOHeader);

    const state = new Map([
      [
        pgBin,
        {
          id: null,
          deps: [
            "/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib",
            "/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib",
            "/usr/lib/libSystem.B.dylib",
          ],
        },
      ],
      [
        libpq,
        {
          id: "/Users/runner/work/pg/lib/libpq.5.dylib",
          deps: [
            "/Users/runner/work/pg/lib/libpq.5.dylib",
            "/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib",
            "/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib",
          ],
        },
      ],
      [
        libssl,
        {
          id: "/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib",
          deps: [
            "/opt/homebrew/opt/openssl@3/lib/libssl.3.dylib",
            "/opt/homebrew/Cellar/openssl@3/3.6.4/lib/libcrypto.3.dylib",
          ],
        },
      ],
      [
        libcrypto,
        {
          id: "/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib",
          deps: ["/opt/homebrew/opt/openssl@3/lib/libcrypto.3.dylib"],
        },
      ],
    ]);
    const signed = [];

    const mockExec = (cmd, args) => {
      if (cmd === "otool" && args[0] === "-L") {
        const file = args[1];
        const info = state.get(file);
        return `${file}:\n${info.deps.map((d) => `\t${d} (compatibility version 3.0.0, current version 3.0.0)`).join("\n")}\n`;
      }
      if (cmd === "otool" && args[0] === "-D") {
        const file = args[1];
        const info = state.get(file);
        return `${file}:\n${info.id ?? ""}\n`;
      }
      if (cmd === "install_name_tool" && args[0] === "-id") {
        const newId = args[1];
        const file = args[2];
        state.get(file).id = newId;
        return "";
      }
      if (cmd === "install_name_tool" && args[0] === "-change") {
        const oldRef = args[1];
        const newRef = args[2];
        const file = args[3];
        const info = state.get(file);
        info.deps = info.deps.map((d) => (d === oldRef ? newRef : d));
        return "";
      }
      if (cmd === "codesign") {
        signed.push(args[3]);
        return "";
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };

    assert.ok(auditDarwinPostgresMacho(tmpDir, { execCmd: mockExec }).length > 0);
    await relocateDarwinPostgresDylibs(tmpDir, { execCmd: mockExec });
    assert.deepEqual(auditDarwinPostgresMacho(tmpDir, { execCmd: mockExec }), []);
    assert.equal(signed.length, 4);
    assert.ok(state.get(pgBin).deps.includes("@loader_path/../lib/libssl.3.dylib"));
    assert.ok(state.get(pgBin).deps.includes("@loader_path/../lib/libcrypto.3.dylib"));
    assert.equal(state.get(libpq).id, "@loader_path/libpq.5.dylib");
    assert.ok(state.get(libssl).deps.includes("@loader_path/libcrypto.3.dylib"));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});

test("fetchAndInstallPg17 prunes lib/pgxs, lib/pkgconfig, lib/bitcode, static archives, and copies Windows bin/*.dll", async () => {
  const tmpWork = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-fetch-pg17-win-prune-"));
  const archiveSrc = path.join(tmpWork, "src");
  const archivePath = path.join(tmpWork, "pg17-win.tar.gz");
  const outputDir = path.join(tmpWork, "out");

  try {
    await fsp.mkdir(path.join(archiveSrc, "bin"), { recursive: true });
    await fsp.mkdir(path.join(archiveSrc, "lib", "pgxs", "src", "test", "regress"), {
      recursive: true,
    });
    await fsp.mkdir(path.join(archiveSrc, "lib", "pkgconfig"), { recursive: true });
    await fsp.mkdir(path.join(archiveSrc, "lib", "bitcode"), { recursive: true });
    await fsp.mkdir(path.join(archiveSrc, "share", "doc"), { recursive: true });

    for (const bin of REQUIRED_BINARIES) {
      await fsp.writeFile(path.join(archiveSrc, "bin", `${bin}.exe`), "MZ-mock-exe");
    }
    await fsp.writeFile(path.join(archiveSrc, "bin", "pgbench.exe"), "non-required-exe");
    await fsp.writeFile(path.join(archiveSrc, "bin", "libpq.dll"), "MZ-libpq-dll");
    await fsp.writeFile(path.join(archiveSrc, "bin", "libssl-3-x64.dll"), "MZ-libssl-dll");
    await fsp.writeFile(path.join(archiveSrc, "bin", "zlib1.dll"), "MZ-zlib-dll");
    await fsp.writeFile(path.join(archiveSrc, "bin", "libcurl.lib"), "static-import-lib");
    await fsp.writeFile(path.join(archiveSrc, "lib", "plpgsql.dll"), "MZ-plpgsql-dll");
    await fsp.writeFile(path.join(archiveSrc, "lib", "libpgcommon.a"), "static-archive");
    await fsp.writeFile(
      path.join(archiveSrc, "lib", "pgxs", "src", "test", "regress", "pg_regress.exe"),
      "test-runner",
    );
    await fsp.writeFile(path.join(archiveSrc, "lib", "pkgconfig", "libpq.pc"), "pc-file");
    await fsp.writeFile(path.join(archiveSrc, "lib", "bitcode", "foo.bc"), "bitcode");
    await fsp.writeFile(path.join(archiveSrc, "share", "postgres.bki"), "# bki");
    await fsp.writeFile(path.join(archiveSrc, "share", "doc", "readme.txt"), "doc");

    execFileSync("tar", ["-czf", archivePath, "-C", archiveSrc, "."], {
      stdio: "pipe",
    });
    const archiveBytes = await fsp.readFile(archivePath);
    const sha256 = crypto.createHash("sha256").update(archiveBytes).digest("hex");

    const customManifest = structuredClone(PG17_MANIFEST);
    customManifest["x86_64-pc-windows-msvc"].sha256 = sha256;

    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/gzip" });
      res.end(archiveBytes);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");

    try {
      const result = await fetchAndInstallPg17({
        target: "x86_64-pc-windows-msvc",
        outputDir,
        manifest: customManifest,
        fetcher: () => fetch(`http://127.0.0.1:${addr.port}/pg17-win.tar.gz`),
      });

      assert.equal(result.installed, true, result.missing.join(", "));
      assert.equal(fs.existsSync(path.join(outputDir, "bin", "libpq.dll")), true);
      assert.equal(fs.existsSync(path.join(outputDir, "bin", "libssl-3-x64.dll")), true);
      assert.equal(fs.existsSync(path.join(outputDir, "bin", "zlib1.dll")), true);
      assert.equal(fs.existsSync(path.join(outputDir, "bin", "libcurl.lib")), false);
      assert.equal(fs.existsSync(path.join(outputDir, "bin", "pgbench.exe")), false);
      assert.equal(fs.existsSync(path.join(outputDir, "lib", "plpgsql.dll")), true);
      assert.equal(fs.existsSync(path.join(outputDir, "lib", "libpgcommon.a")), false);
      assert.equal(fs.existsSync(path.join(outputDir, "lib", "pgxs")), false);
      assert.equal(fs.existsSync(path.join(outputDir, "lib", "pkgconfig")), false);
      assert.equal(fs.existsSync(path.join(outputDir, "lib", "bitcode")), false);
      assert.equal(fs.existsSync(path.join(outputDir, "share", "doc")), false);

      // Removing libpq.dll must fail Windows installation verification.
      await fsp.rm(path.join(outputDir, "bin", "libpq.dll"));
      const missingDllCheck = await inspectInstalledPg17(outputDir, ".exe");
      assert.equal(missingDllCheck.installed, false);
      assert.ok(missingDllCheck.missing.includes("bin/libpq.dll"));
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  } finally {
    await fsp.rm(tmpWork, { recursive: true, force: true });
  }
});

test("auditDarwinPostgresMacho recursively scans .so/nested Mach-O files and flags dangling @loader_path refs", async () => {
  const tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), "oe-macho-nested-"));
  try {
    await fsp.mkdir(path.join(tmpDir, "bin"), { recursive: true });
    await fsp.mkdir(path.join(tmpDir, "lib", "nested"), { recursive: true });
    const fakeMachOHeader = Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0, 0, 0]);
    const nestedMod = path.join(tmpDir, "lib", "nested", "ext.so");
    await fsp.writeFile(nestedMod, fakeMachOHeader);

    const mockExec = (cmd, args) => {
      if (cmd === "otool" && args[0] === "-L") {
        return `${args[1]}:\n\t@loader_path/../missing.dylib (compatibility version 1.0.0, current version 1.0.0)\n`;
      }
      if (cmd === "otool" && args[0] === "-D") {
        return `${args[1]}:\n`;
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(" ")}`);
    };

    const violations = auditDarwinPostgresMacho(tmpDir, { execCmd: mockExec });
    assert.equal(violations.length, 1);
    assert.ok(violations[0].includes("unresolved @loader_path dependency"));
  } finally {
    await fsp.rm(tmpDir, { recursive: true, force: true });
  }
});
