import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BackupManifest,
  companionDatabaseUrl,
  createBackup,
  discoverCompanionStacks,
  restoreBackup,
  type CommandRunner,
} from "./backup.ts";

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

async function withTempDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "owneverything-backup-test-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

test("discoverCompanionStacks returns empty list when deploy/compose.apps is absent", async () => {
  await withTempDir(async (root) => {
    const stacks = await discoverCompanionStacks(root);
    assert.deepEqual(stacks, []);
  });
});

test("discoverCompanionStacks parses headers, tolerates overlays without database, and ignores .env files", async () => {
  await withTempDir(async (root) => {
    const appsDir = join(root, "deploy", "compose.apps");
    await mkdir(appsDir, { recursive: true });

    await writeFile(
      join(appsDir, "documenso.yml"),
      [
        "# owneverything-companion: app=documenso database=oe_documenso role=oe_documenso port=3001",
        "services:",
        "  documenso:",
        "    image: documenso/documenso@sha256:" + "a".repeat(64),
      ].join("\n") + "\n",
    );
    await writeFile(
      join(appsDir, "documenso.env"),
      "SECRET_KEY=super-secret-value\nDATABASE_URL=postgres://oe_documenso:pw@postgres/oe_documenso\n",
    );
    await writeFile(join(appsDir, ".env"), "ROOT_SECRET=do-not-read\n");
    await writeFile(join(appsDir, ".env.local"), "LOCAL_SECRET=do-not-read\n");

    // Header with empty database= and empty role=
    await writeFile(
      join(appsDir, "n8n.yml"),
      [
        "# owneverything-companion: app=n8n database= role= port=5678",
        "services:",
        "  n8n:",
        "    image: n8nio/n8n:latest",
      ].join("\n") + "\n",
    );

    // Header with database omitted entirely
    await writeFile(
      join(appsDir, "listmonk.yml"),
      [
        "# owneverything-companion: app=listmonk port=9000",
        "services:",
        "  listmonk:",
        "    image: listmonk/listmonk:latest",
      ].join("\n") + "\n",
    );

    // Plain overlay without header
    await writeFile(
      join(appsDir, "custom.yml"),
      "services:\n  custom:\n    image: alpine:3.20\n",
    );

    const stacks = await discoverCompanionStacks(root);
    assert.deepEqual(stacks, [
      {
        app: "custom",
        file: "deploy/compose.apps/custom.yml",
      },
      {
        app: "documenso",
        file: "deploy/compose.apps/documenso.yml",
        database: "oe_documenso",
        role: "oe_documenso",
        port: 3001,
      },
      {
        app: "listmonk",
        file: "deploy/compose.apps/listmonk.yml",
        port: 9000,
      },
      {
        app: "n8n",
        file: "deploy/compose.apps/n8n.yml",
        port: 5678,
      },
    ]);
  });
});

test("discoverCompanionStacks rejects invalid metadata, duplicate slugs, and symlinked overlays", async () => {
  await withTempDir(async (root) => {
    const appsDir = join(root, "deploy", "compose.apps");
    await mkdir(appsDir, { recursive: true });

    await writeFile(
      join(appsDir, "bad.yml"),
      "# owneverything-companion: app=bad database=bad;drop port=99999\n",
    );
    await assert.rejects(
      () => discoverCompanionStacks(root),
      /Invalid companion database name/,
    );

    await writeFile(
      join(appsDir, "bad.yml"),
      "# owneverything-companion: app=dup database=db_one port=3001\n",
    );
    await writeFile(
      join(appsDir, "other.yml"),
      "# owneverything-companion: app=dup database=db_two port=3002\n",
    );
    await assert.rejects(
      () => discoverCompanionStacks(root),
      /Duplicate companion app/,
    );
  });

  await withTempDir(async (root) => {
    const appsDir = join(root, "deploy", "compose.apps");
    await mkdir(appsDir, { recursive: true });
    const outside = join(root, "outside.yml");
    await writeFile(outside, "services: {}\n");
    await symlink(outside, join(appsDir, "linked.yml"));
    await assert.rejects(
      () => discoverCompanionStacks(root),
      /must be a regular file/,
    );
  });
});

test("companionDatabaseUrl replaces only the database pathname and validates identifier", () => {
  const url = companionDatabaseUrl(
    "postgres://oe_admin:s3cr3t@db.internal:5433/owneverything?sslmode=require",
    "oe_documenso",
  );
  const parsed = new URL(url);
  assert.equal(parsed.pathname, "/oe_documenso");
  assert.equal(parsed.username, "oe_admin");
  assert.equal(parsed.password, "s3cr3t");
  assert.equal(parsed.hostname, "db.internal");
  assert.equal(parsed.port, "5433");
  assert.equal(parsed.searchParams.get("sslmode"), "require");

  assert.throws(
    () =>
      companionDatabaseUrl(
        "postgres://oe_admin:pw@localhost/owneverything",
        "bad/name",
      ),
    /Invalid companion database name/,
  );
});

test("createBackup dumps primary + companion databases, includes compose overlays, excludes .env secrets, and records accurate SHA-256 digests", async () => {
  await withTempDir(async (base) => {
    const sourceRoot = join(base, "repo");
    const backupDir = join(base, "backup-out");
    const appsDir = join(sourceRoot, "deploy", "compose.apps");
    await mkdir(appsDir, { recursive: true });

    const documensoYaml = [
      "# owneverything-companion: app=documenso database=oe_documenso role=oe_documenso port=3001",
      "services:",
      "  documenso:",
      "    image: documenso/documenso@sha256:" + "1".repeat(64),
    ].join("\n") + "\n";
    const calcomYaml = [
      "# owneverything-companion: app=calcom database=oe_calcom role=oe_calcom port=3002",
      "services:",
      "  calcom:",
      "    image: calcom/cal.com@sha256:" + "2".repeat(64),
    ].join("\n") + "\n";
    const statelessYaml = [
      "# owneverything-companion: app=worker-helper database= port=4000",
      "services:",
      "  worker-helper:",
      "    image: busybox:1.36",
    ].join("\n") + "\n";

    await writeFile(join(appsDir, "documenso.yml"), documensoYaml);
    await writeFile(join(appsDir, "calcom.yml"), calcomYaml);
    await writeFile(join(appsDir, "worker-helper.yml"), statelessYaml);

    // Secrets that MUST NEVER enter the backup
    await writeFile(join(sourceRoot, ".env"), "TOP_SECRET=should-never-leak\n");
    await writeFile(
      join(sourceRoot, ".env.local"),
      "LOCAL_SECRET=should-never-leak\n",
    );
    await writeFile(
      join(appsDir, "documenso.env"),
      "DOCUMENSO_SECRET=must-stay-out\n",
    );
    await writeFile(
      join(appsDir, "calcom.env"),
      "CALCOM_SECRET=must-stay-out\n",
    );
    // Non-secret example file SHOULD be included
    await writeFile(
      join(sourceRoot, "deploy", ".env.example"),
      "DATABASE_URL=postgres://user:pass@localhost:5432/owneverything\n",
    );

    const primarySql = "-- primary dump\nCREATE TABLE workspaces (id text);\n";
    const documensoSql = "-- documenso dump\nCREATE TABLE documents (id text);\n";
    const calcomSql = "-- calcom dump\nCREATE TABLE bookings (id text);\n";

    const calls: Array<{
      command: string;
      args: string[];
      pgDatabase: string | undefined;
      pgPassword: string | undefined;
    }> = [];

    const mockRunner: CommandRunner = async (command, args, options) => {
      const pgDatabase = options?.env?.["PGDATABASE"];
      const pgPassword = options?.env?.["PGPASSWORD"];
      calls.push({ command, args, pgDatabase, pgPassword });
      assert.equal(command, "pg_dump");
      // Password must NEVER appear in command arguments
      assert.ok(
        args.every((arg) => !arg.includes("top-secret-db-pass")),
        "password must stay out of CLI args",
      );
      const fileArg = args.find((arg) => arg.startsWith("--file="));
      assert.ok(fileArg, "pg_dump must receive --file=");
      const outputPath = fileArg.slice("--file=".length);
      if (pgDatabase === "owneverything") {
        await writeFile(outputPath, primarySql);
      } else if (pgDatabase === "oe_documenso") {
        await writeFile(outputPath, documensoSql);
      } else if (pgDatabase === "oe_calcom") {
        await writeFile(outputPath, calcomSql);
      } else {
        throw new Error(`Unexpected PGDATABASE: ${pgDatabase}`);
      }
      return { stdout: "", stderr: "" };
    };

    const databaseUrl =
      "postgres://oe_user:top-secret-db-pass@localhost:5432/owneverything";
    const manifest = await createBackup({
      sourceRoot,
      backupDir,
      databaseUrl,
      runCommand: mockRunner,
    });

    // Verify pg_dump invocations: primary + 2 DB-backed companions (NOT stateless worker-helper)
    assert.deepEqual(
      calls.map((c) => c.pgDatabase),
      ["owneverything", "oe_calcom", "oe_documenso"],
    );
    assert.ok(calls.every((c) => c.pgPassword === "top-secret-db-pass"));

    // Verify manifest persisted to backup-manifest.json and validates against BackupManifest
    const persisted = BackupManifest.parse(
      JSON.parse(await readFile(join(backupDir, "backup-manifest.json"), "utf8")),
    );
    assert.deepEqual(persisted, manifest);

    // Primary dump digest & size
    assert.equal(manifest.database?.dumpFile, "database.sql");
    assert.equal(manifest.database?.format, "plain");
    assert.equal(manifest.database?.sha256, sha256(primarySql));
    assert.equal(manifest.database?.bytes, Buffer.byteLength(primarySql));

    // Companion apps in manifest
    assert.deepEqual(manifest.companionApps, [
      {
        app: "calcom",
        composeFile: "source/deploy/compose.apps/calcom.yml",
        composeSha256: sha256(calcomYaml),
        database: {
          name: "oe_calcom",
          dumpFile: "companion-dbs/calcom.sql",
          sha256: sha256(calcomSql),
          bytes: Buffer.byteLength(calcomSql),
        },
      },
      {
        app: "documenso",
        composeFile: "source/deploy/compose.apps/documenso.yml",
        composeSha256: sha256(documensoYaml),
        database: {
          name: "oe_documenso",
          dumpFile: "companion-dbs/documenso.sql",
          sha256: sha256(documensoSql),
          bytes: Buffer.byteLength(documensoSql),
        },
      },
      {
        app: "worker-helper",
        composeFile: "source/deploy/compose.apps/worker-helper.yml",
        composeSha256: sha256(statelessYaml),
        database: null,
      },
    ]);

    // Verify .env and deploy/compose.apps/*.env are strictly excluded while .yml and .env.example exist
    assert.equal(await exists(join(backupDir, "source", ".env")), false);
    assert.equal(await exists(join(backupDir, "source", ".env.local")), false);
    assert.equal(
      await exists(join(backupDir, "source", "deploy", "compose.apps", "documenso.env")),
      false,
    );
    assert.equal(
      await exists(join(backupDir, "source", "deploy", "compose.apps", "calcom.env")),
      false,
    );
    assert.equal(
      await exists(join(backupDir, "source", "deploy", ".env.example")),
      true,
    );
    assert.equal(
      await readFile(
        join(backupDir, "source", "deploy", "compose.apps", "documenso.yml"),
        "utf8",
      ),
      documensoYaml,
    );
    assert.equal(
      await readFile(join(backupDir, "companion-dbs", "documenso.sql"), "utf8"),
      documensoSql,
    );
  });
});

test("createBackup fails clearly when companion pg_dump fails and scrubs credentials", async () => {
  await withTempDir(async (base) => {
    const sourceRoot = join(base, "repo");
    const backupDir = join(base, "backup-fail");
    const appsDir = join(sourceRoot, "deploy", "compose.apps");
    await mkdir(appsDir, { recursive: true });

    await writeFile(
      join(appsDir, "documenso.yml"),
      "# owneverything-companion: app=documenso database=oe_documenso role=oe_documenso port=3001\nservices: {}\n",
    );

    const mockRunner: CommandRunner = async (_command, args, options) => {
      if (options?.env?.["PGDATABASE"] === "oe_documenso") {
        throw new Error("connection refused for secret-pw-999");
      }
      const fileArg = args.find((arg) => arg.startsWith("--file="))!;
      await writeFile(fileArg.slice("--file=".length), "-- primary\n");
    };

    await assert.rejects(
      () =>
        createBackup({
          sourceRoot,
          backupDir,
          databaseUrl:
            "postgres://oe_user:secret-pw-999@localhost:5432/owneverything",
          runCommand: mockRunner,
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.match(err.message, /oe_documenso/);
        assert.match(err.message, /documenso/);
        assert.doesNotMatch(err.message, /secret-pw-999/);
        return true;
      },
    );
  });
});

test("restoreBackup round-trips overlays and primary + companion DBs in order without touching .env files", async () => {
  await withTempDir(async (base) => {
    const sourceRoot = join(base, "source-repo");
    const backupDir = join(base, "backup");
    const targetRoot = join(base, "restored-repo");
    const appsDir = join(sourceRoot, "deploy", "compose.apps");
    await mkdir(appsDir, { recursive: true });

    const documensoYaml =
      "# owneverything-companion: app=documenso database=oe_documenso role=oe_documenso port=3001\nservices:\n  documenso:\n    image: documenso/documenso@sha256:" +
      "a".repeat(64) +
      "\n";
    const calcomYaml =
      "# owneverything-companion: app=calcom database=oe_calcom role=oe_calcom port=3002\nservices:\n  calcom:\n    image: calcom/cal.com@sha256:" +
      "b".repeat(64) +
      "\n";

    await writeFile(join(appsDir, "documenso.yml"), documensoYaml);
    await writeFile(join(appsDir, "calcom.yml"), calcomYaml);
    await writeFile(
      join(appsDir, "documenso.env"),
      "SOURCE_ENV=excluded-from-backup\n",
    );

    const primarySql = "-- primary schema\nSELECT 1;\n";
    const documensoSql = "-- documenso schema\nSELECT 2;\n";
    const calcomSql = "-- calcom schema\nSELECT 3;\n";

    const dumpRunner: CommandRunner = async (_command, args, options) => {
      const db = options?.env?.["PGDATABASE"];
      const file = args.find((a) => a.startsWith("--file="))!.slice(7);
      if (db === "owneverything") await writeFile(file, primarySql);
      else if (db === "oe_documenso") await writeFile(file, documensoSql);
      else if (db === "oe_calcom") await writeFile(file, calcomSql);
    };

    const dbUrl = "postgres://oe_admin:pw123@localhost:5432/owneverything";
    await createBackup({
      sourceRoot,
      backupDir,
      databaseUrl: dbUrl,
      runCommand: dumpRunner,
    });

    // Pre-existing .env in targetRoot MUST remain untouched
    const targetAppsDir = join(targetRoot, "deploy", "compose.apps");
    await mkdir(targetAppsDir, { recursive: true });
    await writeFile(
      join(targetAppsDir, "documenso.env"),
      "EXISTING_TARGET_SECRET=keep-me\n",
    );

    const restoreCalls: Array<{
      command: string;
      args: string[];
      pgDatabase: string | undefined;
    }> = [];

    const psqlRunner: CommandRunner = async (command, args, options) => {
      const pgDatabase = options?.env?.["PGDATABASE"];
      restoreCalls.push({ command, args, pgDatabase });
      assert.equal(command, "psql");
      assert.ok(args.every((a) => !a.includes("pw123")));
      const sqlArg = args[args.indexOf("-c") + 1];
      // Pretend oe_calcom already exists while oe_documenso does not yet exist
      if (sqlArg && sqlArg.includes("datname = 'oe_calcom'")) {
        return { stdout: "1\n", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };

    const result = await restoreBackup({
      backupDir,
      targetRoot,
      databaseUrl: dbUrl,
      runCommand: psqlRunner,
    });

    assert.equal(result.restoredPrimaryDatabase, true);
    assert.deepEqual(result.restoredCompanionDatabases, [
      "oe_calcom",
      "oe_documenso",
    ]);
    assert.deepEqual(result.restoredComposeFiles, [
      "deploy/compose.apps/calcom.yml",
      "deploy/compose.apps/documenso.yml",
    ]);

    // Verify restored compose files & untouched .env
    assert.equal(
      await readFile(join(targetAppsDir, "documenso.yml"), "utf8"),
      documensoYaml,
    );
    assert.equal(
      await readFile(join(targetAppsDir, "calcom.yml"), "utf8"),
      calcomYaml,
    );
    assert.equal(
      await readFile(join(targetAppsDir, "documenso.env"), "utf8"),
      "EXISTING_TARGET_SECRET=keep-me\n",
    );

    // Verify exact restore command sequence:
    // 1. Primary DB restore via psql against owneverything
    // 2. Check oe_calcom exists (returns "1") -> NO CREATE DATABASE -> restore calcom.sql against oe_calcom
    // 3. Check oe_documenso exists (returns "") -> CREATE DATABASE "oe_documenso" -> restore documenso.sql against oe_documenso
    assert.equal(restoreCalls.length, 6);
    assert.equal(restoreCalls[0]!.pgDatabase, "owneverything");
    assert.ok(restoreCalls[0]!.args.includes(`--file=${join(backupDir, "database.sql")}`));

    assert.equal(restoreCalls[1]!.pgDatabase, "owneverything");
    assert.match(restoreCalls[1]!.args.join(" "), /SELECT 1 FROM pg_database WHERE datname = 'oe_calcom'/);

    assert.equal(restoreCalls[2]!.pgDatabase, "oe_calcom");
    assert.ok(
      restoreCalls[2]!.args.includes(
        `--file=${join(backupDir, "companion-dbs", "calcom.sql")}`,
      ),
    );

    assert.equal(restoreCalls[3]!.pgDatabase, "owneverything");
    assert.match(restoreCalls[3]!.args.join(" "), /SELECT 1 FROM pg_database WHERE datname = 'oe_documenso'/);

    assert.equal(restoreCalls[4]!.pgDatabase, "owneverything");
    assert.match(restoreCalls[4]!.args.join(" "), /CREATE DATABASE "oe_documenso"/);

    assert.equal(restoreCalls[5]!.pgDatabase, "oe_documenso");
    assert.ok(
      restoreCalls[5]!.args.includes(
        `--file=${join(backupDir, "companion-dbs", "documenso.sql")}`,
      ),
    );
  });
});

test("restoreBackup rejects tampered SQL dump or compose overlay before touching targetRoot", async () => {
  await withTempDir(async (base) => {
    const sourceRoot = join(base, "source");
    const backupDir = join(base, "backup");
    const targetRoot = join(base, "target");
    await mkdir(join(sourceRoot, "deploy", "compose.apps"), { recursive: true });
    await writeFile(
      join(sourceRoot, "deploy", "compose.apps", "documenso.yml"),
      "# owneverything-companion: app=documenso database=oe_documenso role=oe_documenso port=3001\nservices: {}\n",
    );

    const dumpRunner: CommandRunner = async (_command, args, options) => {
      const file = args.find((a) => a.startsWith("--file="))!.slice(7);
      const db = options?.env?.["PGDATABASE"];
      await writeFile(file, `-- dump for ${db}\n`);
    };

    const dbUrl = "postgres://oe:pw@localhost:5432/owneverything";
    await createBackup({
      sourceRoot,
      backupDir,
      databaseUrl: dbUrl,
      runCommand: dumpRunner,
    });

    // Tamper with companion SQL dump (same length so sha256 check is exercised!)
    const compDumpPath = join(backupDir, "companion-dbs", "documenso.sql");
    const original = await readFile(compDumpPath, "utf8");
    await writeFile(compDumpPath, original.replace("dump", "HACK"));

    let psqlCalled = false;
    const psqlRunner: CommandRunner = async () => {
      psqlCalled = true;
    };

    await assert.rejects(
      () =>
        restoreBackup({
          backupDir,
          targetRoot,
          databaseUrl: dbUrl,
          runCommand: psqlRunner,
        }),
      /checksum mismatch/,
    );

    // Target directory MUST NOT have been created or modified, and psql MUST NOT have run
    assert.equal(await exists(targetRoot), false);
    assert.equal(psqlCalled, false);

    // Restore companion dump, then tamper with primary dump
    await writeFile(compDumpPath, original);
    const primaryDumpPath = join(backupDir, "database.sql");
    const origPrimary = await readFile(primaryDumpPath, "utf8");
    await writeFile(primaryDumpPath, origPrimary.replace("dump", "EVIL"));

    await assert.rejects(
      () =>
        restoreBackup({
          backupDir,
          targetRoot,
          databaseUrl: dbUrl,
          runCommand: psqlRunner,
        }),
      /checksum mismatch for primary database dump/,
    );
    assert.equal(await exists(targetRoot), false);
    assert.equal(psqlCalled, false);

    // Restore primary dump, then tamper with compose overlay
    await writeFile(primaryDumpPath, origPrimary);
    const composePath = join(
      backupDir,
      "source",
      "deploy",
      "compose.apps",
      "documenso.yml",
    );
    const origCompose = await readFile(composePath, "utf8");
    await writeFile(composePath, origCompose + "# tampered\n");

    await assert.rejects(
      () =>
        restoreBackup({
          backupDir,
          targetRoot,
          databaseUrl: dbUrl,
          runCommand: psqlRunner,
        }),
      /checksum mismatch for companion compose overlay/,
    );
    assert.equal(await exists(targetRoot), false);
    assert.equal(psqlCalled, false);
  });
});

test("restoreBackup rejects path traversal in backup-manifest.json before touching targetRoot", async () => {
  await withTempDir(async (base) => {
    const backupDir = join(base, "malicious-backup");
    const targetRoot = join(base, "target");
    await mkdir(backupDir, { recursive: true });
    await writeFile(
      join(backupDir, "backup-manifest.json"),
      JSON.stringify({
        formatVersion: 1,
        createdAt: new Date().toISOString(),
        database: null,
        companionApps: [
          {
            app: "evil",
            composeFile: "../../etc/passwd",
            composeSha256: "a".repeat(64),
            database: null,
          },
        ],
      }),
    );

    await assert.rejects(
      () =>
        restoreBackup({
          backupDir,
          targetRoot,
          skipDatabaseRestore: true,
        }),
      /Path must be a normalized relative path without traversal/,
    );
    assert.equal(await exists(targetRoot), false);
  });
});

test("restoreBackup with skipDatabaseRestore restores compose overlays without invoking psql", async () => {
  await withTempDir(async (base) => {
    const sourceRoot = join(base, "source");
    const backupDir = join(base, "backup");
    const targetRoot = join(base, "target");
    await mkdir(join(sourceRoot, "deploy", "compose.apps"), { recursive: true });
    const yaml =
      "# owneverything-companion: app=documenso database=oe_documenso port=3001\nservices: {}\n";
    await writeFile(
      join(sourceRoot, "deploy", "compose.apps", "documenso.yml"),
      yaml,
    );

    await createBackup({
      sourceRoot,
      backupDir,
      skipDatabaseDump: true,
    });

    let commandInvoked = false;
    const result = await restoreBackup({
      backupDir,
      targetRoot,
      skipDatabaseRestore: true,
      runCommand: async () => {
        commandInvoked = true;
      },
    });

    assert.equal(commandInvoked, false);
    assert.equal(result.restoredPrimaryDatabase, false);
    assert.deepEqual(result.restoredCompanionDatabases, []);
    assert.deepEqual(result.restoredComposeFiles, [
      "deploy/compose.apps/documenso.yml",
    ]);
    assert.equal(
      await readFile(
        join(targetRoot, "deploy", "compose.apps", "documenso.yml"),
        "utf8",
      ),
      yaml,
    );
  });
});
