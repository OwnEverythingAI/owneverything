import { createReadStream } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import {
  mkdir,
  readFile,
  writeFile,
  copyFile,
  lstat,
  readdir,
  chmod,
  rename,
  unlink,
} from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve, dirname, relative, isAbsolute } from "node:path";
import { createDb, readAppliedMigrations } from "@owneverything/core";
import type { ServerHost } from "../server/host.ts";
import {
  captureInstallation,
  InstallationManifest,
  type InstallationOptions,
} from "./installation.ts";
import { z } from "zod";

const run = promisify(execFile);
const configurationExport = "source/configuration/exported-revisions.json";
const backupManifestFile = "backup-manifest.json";

const COMPANION_APP_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const POSTGRES_IDENTIFIER_RE = /^[a-zA-Z0-9_][a-zA-Z0-9_-]{0,62}$/;
const COMPANION_HEADER_PREFIX_RE = /^\uFEFF?#\s*owneverything-companion:\s*(.*)$/;
const COMPANION_COMPOSE_PATH_RE =
  /^(?:source\/)?deploy\/compose\.apps\/([a-z0-9][a-z0-9._-]*\.yml)$/;
const COMPANION_DUMP_PATH_RE = /^companion-dbs\/([a-z0-9][a-z0-9._-]*\.sql)$/;

export type CommandRunner = (
  command: string,
  args: string[],
  options?: {
    env?: NodeJS.ProcessEnv;
    cwd?: string;
    maxBuffer?: number;
  },
) => Promise<{ stdout: string; stderr: string } | void>;

const defaultCommandRunner: CommandRunner = async (command, args, options) => {
  const result = await run(command, args, { ...options, encoding: "utf8" });
  return { stdout: result.stdout, stderr: result.stderr };
};

export interface CompanionStackDescriptor {
  app: string;
  file: string;
  database?: string;
  role?: string;
  port?: number;
}

const sha256Hex = z.string().regex(/^[a-f0-9]{64}$/);
const safeRelativePath = z
  .string()
  .min(1)
  .refine(
    (value) =>
      !value.includes("\0") &&
      !value.includes("\\") &&
      !isAbsolute(value) &&
      !value
        .split("/")
        .some((segment) => segment === "" || segment === "." || segment === ".."),
    "Path must be a normalized relative path without traversal",
  );

export const PrimaryDatabaseBackup = z.strictObject({
  dumpFile: safeRelativePath,
  format: z.enum(["plain", "custom"]).default("plain"),
  sha256: sha256Hex,
  bytes: z.number().int().nonnegative(),
});
export type PrimaryDatabaseBackup = z.infer<typeof PrimaryDatabaseBackup>;

export const CompanionDatabaseBackup = z.strictObject({
  name: z.string().regex(POSTGRES_IDENTIFIER_RE),
  dumpFile: safeRelativePath,
  sha256: sha256Hex,
  bytes: z.number().int().nonnegative(),
});
export type CompanionDatabaseBackup = z.infer<typeof CompanionDatabaseBackup>;

export const CompanionAppBackup = z.strictObject({
  app: z.string().regex(COMPANION_APP_SLUG_RE),
  composeFile: safeRelativePath,
  composeSha256: sha256Hex,
  database: CompanionDatabaseBackup.nullable().optional(),
});
export type CompanionAppBackup = z.infer<typeof CompanionAppBackup>;

export const ObjectStorageBackupFile = z.strictObject({
  relativePath: safeRelativePath,
  backupFile: safeRelativePath,
  sha256: sha256Hex,
  bytes: z.number().int().nonnegative(),
});
export type ObjectStorageBackupFile = z.infer<typeof ObjectStorageBackupFile>;

export const BackupManifest = z.strictObject({
  formatVersion: z.literal(1),
  createdAt: z.string(),
  database: PrimaryDatabaseBackup.nullable().optional(),
  companionApps: z.array(CompanionAppBackup).optional(),
  objectStorageFiles: z.array(ObjectStorageBackupFile).optional(),
});
export type BackupManifest = z.infer<typeof BackupManifest>;

function isEnvFileName(name: string): boolean {
  if (name === ".env.example" || name.endsWith(".env.example")) return false;
  return (
    name === ".env" || name.startsWith(".env.") || name.endsWith(".env")
  );
}

function excluded(file: string) {
  return file
    .split("/")
    .some(
      (part) =>
        part === "node_modules" || part === ".git" || isEnvFileName(part),
    );
}

async function walk(root: string, prefix = ""): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(join(root, prefix), {
    withFileTypes: true,
  })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (excluded(name)) continue;
    if (entry.isDirectory()) result.push(...(await walk(root, name)));
    else if (entry.isFile()) result.push(name);
  }
  return result;
}

/**
 * Source files under `root`: tracked and non-ignored files when it is inside
 * a Git work tree, otherwise every file. Dependencies, `.git` and `.env`
 * files (including `deploy/compose.apps/*.env`, except `.env.example`) are
 * always left out; secrets belong in the environment.
 */
async function listSourceFiles(root: string): Promise<string[]> {
  const inside = await run("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd: root,
  }).then(
    (r) => r.stdout.trim() === "true",
    () => false,
  );
  if (!inside) {
    return [
      ...new Set(
        (await walk(root)).filter((file) => file && !excluded(file)),
      ),
    ].sort();
  }
  const [listed, deleted] = await Promise.all([
    run(
      "git",
      ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
      {
        cwd: root,
        maxBuffer: 16 * 1024 * 1024,
      },
    ),
    run("git", ["ls-files", "-z", "--deleted"], {
      cwd: root,
      maxBuffer: 16 * 1024 * 1024,
    }),
  ]);
  const deletedSet = new Set(deleted.stdout.split("\0").filter(Boolean));
  const files = listed.stdout.split("\0");
  return [
    ...new Set(
      files.filter(
        (file) =>
          file &&
          !file.endsWith("/") &&
          !deletedSet.has(file) &&
          !excluded(file),
      ),
    ),
  ].sort();
}

async function fileDigest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

function pgEnv(url: string) {
  // The URL (including password) stays out of process arguments and logs.
  const parsed = new URL(url);
  const extra: Record<string, string> = {};
  const parameters: Record<string, string> = {
    sslmode: "PGSSLMODE",
    sslrootcert: "PGSSLROOTCERT",
    sslcert: "PGSSLCERT",
    sslkey: "PGSSLKEY",
    connect_timeout: "PGCONNECT_TIMEOUT",
    application_name: "PGAPPNAME",
  };
  for (const [key, value] of parsed.searchParams) {
    if (!parameters[key])
      throw new Error(`Unsupported backup connection parameter: ${key}`);
    extra[parameters[key]!] = value;
  }
  return {
    ...process.env,
    ...extra,
    PGDATABASE: decodeURIComponent(parsed.pathname.slice(1)),
    PGHOST: parsed.hostname,
    PGPORT: parsed.port || "5432",
    PGUSER: decodeURIComponent(parsed.username),
    PGPASSWORD: decodeURIComponent(parsed.password),
  };
}

/**
 * Construct a PostgreSQL connection URL targeting a companion database on the
 * same server as `databaseUrl`, preserving credentials, host, port, and TLS params.
 */
export function companionDatabaseUrl(
  databaseUrl: string,
  databaseName: string,
): string {
  if (!POSTGRES_IDENTIFIER_RE.test(databaseName)) {
    throw new Error(`Invalid companion database name: ${databaseName}`);
  }
  const parsed = new URL(databaseUrl);
  parsed.pathname = `/${encodeURIComponent(databaseName)}`;
  return parsed.toString();
}

async function pg(
  command: string,
  args: string[],
  url: string,
  runCommand: CommandRunner = defaultCommandRunner,
  context?: string,
) {
  const env = pgEnv(url);
  try {
    return await runCommand(command, args, {
      env,
      maxBuffer: 4 * 1024 * 1024,
    });
  } catch {
    const suffix = context ? ` for ${context}` : "";
    throw new Error(
      `${command} failed${suffix}; check PostgreSQL client version, connection and file permissions`,
    );
  }
}

function safePath(root: string, file: string) {
  if (!file || file.includes("\0") || file.includes("\\") || isAbsolute(file)) {
    throw new Error("Invalid backup path");
  }
  const resolvedRoot = resolve(root);
  const path = resolve(resolvedRoot, file);
  const rel = relative(resolvedRoot, path);
  if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) {
    throw new Error("Invalid backup path");
  }
  return path;
}

async function files(root: string, prefix = ""): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(join(root, prefix), {
    withFileTypes: true,
  })) {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink())
      throw new Error(`Backup must not contain symlinks: ${name}`);
    if (entry.isDirectory()) result.push(...(await files(root, name)));
    else if (entry.isFile()) result.push(name);
    else throw new Error(`Unsupported backup entry: ${name}`);
  }
  return result.sort();
}

function parseCompanionHeader(
  firstLine: string,
  filePath: string,
  fallbackApp: string,
): CompanionStackDescriptor {
  const match = COMPANION_HEADER_PREFIX_RE.exec(firstLine);
  if (!match) {
    if (!COMPANION_APP_SLUG_RE.test(fallbackApp)) {
      throw new Error(`Invalid companion compose filename: ${filePath}`);
    }
    return { app: fallbackApp, file: filePath };
  }
  const tokens = (match[1] ?? "").trim().split(/\s+/).filter(Boolean);
  const meta: Record<string, string> = {};
  for (const token of tokens) {
    const eq = token.indexOf("=");
    if (eq <= 0) {
      throw new Error(
        `Malformed companion metadata token "${token}" in ${filePath}`,
      );
    }
    meta[token.slice(0, eq)] = token.slice(eq + 1);
  }
  const app = meta["app"] || fallbackApp;
  if (!COMPANION_APP_SLUG_RE.test(app)) {
    throw new Error(`Invalid companion app slug "${app}" in ${filePath}`);
  }
  const descriptor: CompanionStackDescriptor = { app, file: filePath };
  if (meta["database"]) {
    if (!POSTGRES_IDENTIFIER_RE.test(meta["database"])) {
      throw new Error(
        `Invalid companion database name "${meta["database"]}" in ${filePath}`,
      );
    }
    descriptor.database = meta["database"];
  }
  if (meta["role"]) {
    if (!POSTGRES_IDENTIFIER_RE.test(meta["role"])) {
      throw new Error(
        `Invalid companion role name "${meta["role"]}" in ${filePath}`,
      );
    }
    descriptor.role = meta["role"];
  }
  if (meta["port"]) {
    if (!/^\d+$/.test(meta["port"])) {
      throw new Error(`Invalid companion port "${meta["port"]}" in ${filePath}`);
    }
    const port = Number(meta["port"]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new Error(`Invalid companion port "${meta["port"]}" in ${filePath}`);
    }
    descriptor.port = port;
  }
  return descriptor;
}

/**
 * Discover companion Compose overlays under `<root>/deploy/compose.apps/*.yml`.
 * Parses the standardized first-line metadata header written by `pnpm stack add`:
 * `# owneverything-companion: app=<slug> database=<dbName> role=<roleName> port=<port>`
 * Strictly ignores `.env` files and tolerates overlays without a database.
 */
export async function discoverCompanionStacks(
  root: string,
): Promise<CompanionStackDescriptor[]> {
  const resolvedRoot = resolve(root);
  const appsDir = join(resolvedRoot, "deploy", "compose.apps");
  let entries;
  try {
    entries = await readdir(appsDir, { withFileTypes: true });
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
  const descriptors: CompanionStackDescriptor[] = [];
  const seenApps = new Set<string>();
  const sorted = [...entries].sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of sorted) {
    if (isEnvFileName(entry.name)) continue;
    if (!entry.name.endsWith(".yml")) continue;
    const relFile = `deploy/compose.apps/${entry.name}`;
    if (entry.isSymbolicLink() || !entry.isFile()) {
      throw new Error(
        `Companion compose overlay must be a regular file: ${relFile}`,
      );
    }
    const fullPath = safePath(resolvedRoot, relFile);
    const content = await readFile(fullPath, "utf8");
    const firstLine = content.split(/\r?\n/, 1)[0] ?? "";
    const fallbackApp = entry.name.slice(0, -".yml".length);
    const descriptor = parseCompanionHeader(firstLine, relFile, fallbackApp);
    if (seenApps.has(descriptor.app)) {
      throw new Error(
        `Duplicate companion app "${descriptor.app}" in ${relFile}`,
      );
    }
    seenApps.add(descriptor.app);
    descriptors.push(descriptor);
  }
  return descriptors;
}

async function backupCompanionApps(params: {
  root: string;
  output: string;
  databaseUrl?: string | undefined;
  runCommand: CommandRunner;
  skipDatabaseDump?: boolean | undefined;
}): Promise<CompanionAppBackup[]> {
  const companions = await discoverCompanionStacks(params.root);
  const results: CompanionAppBackup[] = [];
  for (const companion of companions) {
    const srcCompose = safePath(params.root, companion.file);
    const relComposeDest = `source/${companion.file}`;
    const destCompose = safePath(params.output, relComposeDest);
    await mkdir(dirname(destCompose), { recursive: true, mode: 0o700 });
    await copyFile(srcCompose, destCompose);
    await chmod(destCompose, 0o600);
    const composeSha256 = await fileDigest(destCompose);

    let databaseBackup: CompanionDatabaseBackup | null = null;
    if (companion.database && !params.skipDatabaseDump) {
      if (!params.databaseUrl) {
        throw new Error(
          `Cannot dump companion database "${companion.database}" for app "${companion.app}" without databaseUrl`,
        );
      }
      const compUrl = companionDatabaseUrl(
        params.databaseUrl,
        companion.database,
      );
      const relDumpFile = `companion-dbs/${companion.app}.sql`;
      const destDump = safePath(params.output, relDumpFile);
      await mkdir(dirname(destDump), { recursive: true, mode: 0o700 });
      await pg(
        "pg_dump",
        ["--format=plain", "--no-owner", "--no-acl", `--file=${destDump}`],
        compUrl,
        params.runCommand,
        `companion database "${companion.database}" (app "${companion.app}")`,
      );
      await chmod(destDump, 0o600);
      const stat = await lstat(destDump);
      if (!stat.isFile()) {
        throw new Error(
          `Companion database dump is not a regular file: ${relDumpFile}`,
        );
      }
      databaseBackup = {
        name: companion.database,
        dumpFile: relDumpFile,
        sha256: await fileDigest(destDump),
        bytes: stat.size,
      };
    }

    results.push({
      app: companion.app,
      composeFile: relComposeDest,
      composeSha256,
      database: databaseBackup,
    });
  }
  return results;
}

interface VerifiedCompanionRestore {
  app: string;
  composeBasename: string;
  composeFullPath: string;
  database: {
    name: string;
    dumpFullPath: string;
  } | null;
}

interface VerifiedObjectStorageRestore {
  relativePath: string;
  backupFullPath: string;
}

interface VerifiedBackupManifest {
  manifest: BackupManifest;
  primaryDumpFullPath: string | null;
  companions: VerifiedCompanionRestore[];
  objectStorageFiles: VerifiedObjectStorageRestore[];
}

async function verifyRegularBackupFile(
  backupRoot: string,
  relPath: string,
  expectedSha256: string,
  expectedBytes: number | undefined,
  label: string,
): Promise<string> {
  const fullPath = safePath(backupRoot, relPath);
  const stat = await lstat(fullPath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error(`Backup ${label} must be a regular file: ${relPath}`);
  }
  if (expectedBytes !== undefined && stat.size !== expectedBytes) {
    throw new Error(`Backup size mismatch for ${label}: ${relPath}`);
  }
  const actualSha256 = await fileDigest(fullPath);
  if (actualSha256 !== expectedSha256) {
    throw new Error(`Backup checksum mismatch for ${label}: ${relPath}`);
  }
  return fullPath;
}

async function verifyBackupManifest(
  backupRoot: string,
): Promise<VerifiedBackupManifest> {
  const manifestPath = safePath(backupRoot, backupManifestFile);
  const manifestStat = await lstat(manifestPath);
  if (manifestStat.isSymbolicLink() || !manifestStat.isFile()) {
    throw new Error("backup-manifest.json must be a regular file");
  }
  const manifest = BackupManifest.parse(
    JSON.parse(await readFile(manifestPath, "utf8")),
  );

  let primaryDumpFullPath: string | null = null;
  if (manifest.database) {
    primaryDumpFullPath = await verifyRegularBackupFile(
      backupRoot,
      manifest.database.dumpFile,
      manifest.database.sha256,
      manifest.database.bytes,
      "primary database dump",
    );
  }

  const companions: VerifiedCompanionRestore[] = [];
  const seenApps = new Set<string>();
  const seenComposeBasenames = new Set<string>();
  for (const companion of manifest.companionApps ?? []) {
    if (seenApps.has(companion.app)) {
      throw new Error(
        `Duplicate companion app in backup manifest: ${companion.app}`,
      );
    }
    seenApps.add(companion.app);
    const composeMatch = COMPANION_COMPOSE_PATH_RE.exec(companion.composeFile);
    if (!composeMatch) {
      throw new Error(
        `Invalid companion compose path in backup manifest: ${companion.composeFile}`,
      );
    }
    const composeBasename = composeMatch[1]!;
    if (isEnvFileName(composeBasename)) {
      throw new Error(
        `Refusing to restore environment file as compose overlay: ${companion.composeFile}`,
      );
    }
    if (seenComposeBasenames.has(composeBasename)) {
      throw new Error(
        `Duplicate companion compose overlay filename in backup manifest: ${composeBasename}`,
      );
    }
    seenComposeBasenames.add(composeBasename);

    const composeFullPath = await verifyRegularBackupFile(
      backupRoot,
      companion.composeFile,
      companion.composeSha256,
      undefined,
      `companion compose overlay "${companion.app}"`,
    );

    let verifiedDb: { name: string; dumpFullPath: string } | null = null;
    if (companion.database) {
      if (!COMPANION_DUMP_PATH_RE.test(companion.database.dumpFile)) {
        throw new Error(
          `Invalid companion database dump path in backup manifest: ${companion.database.dumpFile}`,
        );
      }
      const dumpFullPath = await verifyRegularBackupFile(
        backupRoot,
        companion.database.dumpFile,
        companion.database.sha256,
        companion.database.bytes,
        `companion database dump "${companion.app}"`,
      );
      verifiedDb = { name: companion.database.name, dumpFullPath };
    }

    companions.push({
      app: companion.app,
      composeBasename,
      composeFullPath,
      database: verifiedDb,
    });
  }

  const objectStorageFiles: VerifiedObjectStorageRestore[] = [];
  const seenObjectPaths = new Set<string>();
  for (const obj of manifest.objectStorageFiles ?? []) {
    if (seenObjectPaths.has(obj.relativePath)) {
      throw new Error(
        `Duplicate object storage path in backup manifest: ${obj.relativePath}`,
      );
    }
    if (
      obj.relativePath.startsWith("uploads/") ||
      obj.relativePath.includes("/uploads/")
    ) {
      throw new Error(
        `Refusing staging upload path in backup manifest: ${obj.relativePath}`,
      );
    }
    if (!obj.backupFile.startsWith("object-storage/")) {
      throw new Error(
        `Invalid object storage backup file path: ${obj.backupFile}`,
      );
    }
    seenObjectPaths.add(obj.relativePath);
    const backupFullPath = await verifyRegularBackupFile(
      backupRoot,
      obj.backupFile,
      obj.sha256,
      obj.bytes,
      `object storage file "${obj.relativePath}"`,
    );
    objectStorageFiles.push({
      relativePath: obj.relativePath,
      backupFullPath,
    });
  }

  return { manifest, primaryDumpFullPath, companions, objectStorageFiles };
}

async function assertNoSymlinkPath(
  rootDir: string,
  relPath: string,
): Promise<string> {
  const resolvedRoot = resolve(rootDir);
  const rootSt = await lstat(resolvedRoot).catch(() => null);
  if (rootSt?.isSymbolicLink()) {
    throw new Error(`Storage root must not be a symbolic link: ${resolvedRoot}`);
  }
  const segments = relPath.split("/");
  let cursor = resolvedRoot;
  for (const seg of segments) {
    cursor = join(cursor, seg);
    const st = await lstat(cursor).catch(() => null);
    if (st?.isSymbolicLink()) {
      throw new Error(`Refusing symbolic link in object storage path: ${relPath}`);
    }
  }
  return safePath(resolvedRoot, relPath);
}

async function backupLocalObjectStorage(
  output: string,
  explicitDir?: string,
): Promise<ObjectStorageBackupFile[]> {
  const objectStorageDir =
    explicitDir?.trim() ||
    process.env["OWNEVERYTHING_LOCAL_STORAGE_DIR"]?.trim() ||
    undefined;
  const objectStorageFiles: ObjectStorageBackupFile[] = [];
  if (!objectStorageDir) return objectStorageFiles;

  const storageRoot = resolve(objectStorageDir);
  const storageStat = await lstat(storageRoot).catch(() => null);
  if (!storageStat) return objectStorageFiles;
  if (storageStat.isSymbolicLink() || !storageStat.isDirectory()) {
    throw new Error(
      `Local object storage root must be a regular directory: ${storageRoot}`,
    );
  }

  const storageEntries = (await walk(storageRoot)).sort();
  for (const relPath of storageEntries) {
    if (relPath.startsWith("uploads/") || relPath.includes("/uploads/")) {
      continue;
    }
    const srcPath = await assertNoSymlinkPath(storageRoot, relPath);
    const st = await lstat(srcPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(
        `Refusing non-regular file in local object storage: ${relPath}`,
      );
    }
    const backupFile = `object-storage/${relPath}`;
    const destPath = safePath(output, backupFile);
    await mkdir(dirname(destPath), { recursive: true, mode: 0o700 });
    await copyFile(srcPath, destPath);
    await chmod(destPath, 0o600);
    objectStorageFiles.push({
      relativePath: relPath,
      backupFile,
      sha256: await fileDigest(destPath),
      bytes: st.size,
    });
  }
  return objectStorageFiles;
}

function resolveRestoreObjectStorageDir(
  verifiedFiles: readonly VerifiedObjectStorageRestore[],
  explicitDir?: string,
  skipObjectStorageRestore?: boolean,
): string | null {
  if (verifiedFiles.length === 0 || skipObjectStorageRestore) return null;
  const targetDir =
    explicitDir?.trim() ||
    process.env["OWNEVERYTHING_LOCAL_STORAGE_DIR"]?.trim() ||
    undefined;
  if (!targetDir) {
    throw new Error(
      "Backup contains local object storage files; provide objectStorageDir / OWNEVERYTHING_LOCAL_STORAGE_DIR or set skipObjectStorageRestore: true",
    );
  }
  return resolve(targetDir);
}

async function restoreLocalObjectStorage(
  verifiedFiles: readonly VerifiedObjectStorageRestore[],
  resolvedStorageDir: string,
): Promise<string[]> {
  const rootSt = await lstat(resolvedStorageDir).catch(() => null);
  if (rootSt?.isSymbolicLink()) {
    throw new Error(
      `Refusing symlink object storage target directory: ${resolvedStorageDir}`,
    );
  }
  await mkdir(resolvedStorageDir, { recursive: true, mode: 0o700 });
  const restored: string[] = [];
  for (const file of verifiedFiles) {
    const dest = await assertNoSymlinkPath(resolvedStorageDir, file.relativePath);
    await mkdir(dirname(dest), { recursive: true, mode: 0o700 });
    // Re-check ancestors after mkdir and install atomically without following leaf symlinks.
    await assertNoSymlinkPath(resolvedStorageDir, file.relativePath);
    const tmpDest = `${dest}.restore-${randomUUID()}`;
    try {
      await copyFile(file.backupFullPath, tmpDest);
      await chmod(tmpDest, 0o600);
      await rename(tmpDest, dest);
    } catch (err) {
      await unlink(tmpDest).catch(() => {});
      throw err;
    }
    restored.push(file.relativePath);
  }
  return restored;
}

async function ensureCompanionDatabase(
  databaseUrl: string,
  databaseName: string,
  runCommand: CommandRunner,
) {
  if (!POSTGRES_IDENTIFIER_RE.test(databaseName)) {
    throw new Error(`Invalid companion database name: ${databaseName}`);
  }
  const literal = `'${databaseName.replace(/'/g, "''")}'`;
  const check = await pg(
    "psql",
    [
      "-v",
      "ON_ERROR_STOP=1",
      "--tuples-only",
      "--no-align",
      "-c",
      `SELECT 1 FROM pg_database WHERE datname = ${literal}`,
    ],
    databaseUrl,
    runCommand,
    `companion database existence check "${databaseName}"`,
  );
  const exists =
    typeof check === "object" &&
    check !== null &&
    typeof check.stdout === "string" &&
    check.stdout.trim() === "1";
  if (!exists) {
    const quoted = `"${databaseName.replace(/"/g, '""')}"`;
    await pg(
      "psql",
      ["-v", "ON_ERROR_STOP=1", "-c", `CREATE DATABASE ${quoted}`],
      databaseUrl,
      runCommand,
      `companion database creation "${databaseName}"`,
    );
  }
}

async function restoreCompanionComposeFiles(
  targetRoot: string,
  companions: readonly VerifiedCompanionRestore[],
): Promise<string[]> {
  if (companions.length === 0) return [];
  const target = resolve(targetRoot);
  const targetComposeDir = safePath(target, "deploy/compose.apps");
  // Verify target paths are not symlinks before writing anything.
  for (const companion of companions) {
    const dest = safePath(
      target,
      `deploy/compose.apps/${companion.composeBasename}`,
    );
    try {
      const existing = await lstat(dest);
      if (existing.isSymbolicLink() || !existing.isFile()) {
        throw new Error(
          `Refusing to overwrite non-regular file at deploy/compose.apps/${companion.composeBasename}`,
        );
      }
    } catch (error) {
      if (
        !(
          typeof error === "object" &&
          error !== null &&
          "code" in error &&
          error.code === "ENOENT"
        )
      ) {
        throw error;
      }
    }
  }

  await mkdir(targetComposeDir, { recursive: true, mode: 0o755 });
  const restored: string[] = [];
  for (const companion of companions) {
    const relDest = `deploy/compose.apps/${companion.composeBasename}`;
    const dest = safePath(target, relDest);
    await copyFile(companion.composeFullPath, dest);
    await chmod(dest, 0o644);
    restored.push(relDest);
  }
  return restored;
}

async function restoreCompanionDatabases(
  databaseUrl: string,
  companions: readonly VerifiedCompanionRestore[],
  runCommand: CommandRunner,
): Promise<string[]> {
  const restored: string[] = [];
  for (const companion of companions) {
    if (!companion.database) continue;
    await ensureCompanionDatabase(
      databaseUrl,
      companion.database.name,
      runCommand,
    );
    const compUrl = companionDatabaseUrl(databaseUrl, companion.database.name);
    await pg(
      "psql",
      ["-v", "ON_ERROR_STOP=1", `--file=${companion.database.dumpFullPath}`],
      compUrl,
      runCommand,
      `companion database "${companion.database.name}" (app "${companion.app}")`,
    );
    restored.push(companion.database.name);
  }
  return restored;
}

export interface CreateBackupOptions {
  sourceRoot: string;
  backupDir: string;
  databaseUrl?: string;
  runCommand?: CommandRunner;
  skipDatabaseDump?: boolean;
  /** Optional local object storage directory (defaults to `OWNEVERYTHING_LOCAL_STORAGE_DIR` when set). */
  objectStorageDir?: string;
}

/**
 * Create a full-stack backup including primary SQL dump, companion Compose
 * overlays (`deploy/compose.apps/*.yml`), companion database SQL dumps
 * (`companion-dbs/<app>.sql`), source files (excluding `.env` and
 * `deploy/compose.apps/*.env`), and SHA-256 digests in `backup-manifest.json`.
 */
export async function createBackup(
  options: CreateBackupOptions,
): Promise<BackupManifest> {
  const root = resolve(options.sourceRoot);
  const output = resolve(options.backupDir);
  if (!relative(root, output).startsWith("..")) {
    throw new Error("Backup directory must be outside the source repository");
  }
  if (!options.skipDatabaseDump && !options.databaseUrl) {
    throw new Error(
      "databaseUrl is required unless skipDatabaseDump is true",
    );
  }
  const runCommand = options.runCommand ?? defaultCommandRunner;
  await mkdir(output, { mode: 0o700 });

  let primaryDatabase: PrimaryDatabaseBackup | null = null;
  if (!options.skipDatabaseDump && options.databaseUrl) {
    const primaryDumpPath = join(output, "database.sql");
    await pg(
      "pg_dump",
      ["--format=plain", "--no-owner", "--no-acl", `--file=${primaryDumpPath}`],
      options.databaseUrl,
      runCommand,
      "primary database",
    );
    await chmod(primaryDumpPath, 0o600);
    const stat = await lstat(primaryDumpPath);
    if (!stat.isFile()) {
      throw new Error("Primary database dump is not a regular file");
    }
    primaryDatabase = {
      dumpFile: "database.sql",
      format: "plain",
      sha256: await fileDigest(primaryDumpPath),
      bytes: stat.size,
    };
  }

  for (const file of await listSourceFiles(root)) {
    const path = safePath(root, file);
    const stat = await lstat(path);
    if (!stat.isFile()) {
      throw new Error(`Only regular source files can be exported: ${file}`);
    }
    const destination = safePath(output, join("source", file));
    await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
    await copyFile(path, destination);
    await chmod(destination, stat.mode & 0o111 ? 0o700 : 0o600);
  }

  const companionApps = await backupCompanionApps({
    root,
    output,
    databaseUrl: options.databaseUrl,
    runCommand,
    skipDatabaseDump: options.skipDatabaseDump,
  });

  const objectStorageFiles = await backupLocalObjectStorage(
    output,
    options.objectStorageDir,
  );

  const manifest = BackupManifest.parse({
    formatVersion: 1,
    createdAt: new Date().toISOString(),
    database: primaryDatabase,
    companionApps,
    ...(objectStorageFiles.length > 0 ? { objectStorageFiles } : {}),
  });

  await writeFile(
    join(output, backupManifestFile),
    JSON.stringify(manifest, null, 2) + "\n",
    { mode: 0o600 },
  );

  const hashes: Record<string, string> = {};
  for (const file of await files(output)) {
    hashes[file] = await fileDigest(join(output, file));
  }
  await writeFile(
    join(output, "checksums.json"),
    JSON.stringify(hashes, null, 2) + "\n",
    { mode: 0o600 },
  );

  return manifest;
}

export interface RestoreBackupOptions {
  backupDir: string;
  targetRoot: string;
  databaseUrl?: string;
  runCommand?: CommandRunner;
  skipDatabaseRestore?: boolean;
  /** Optional target directory for restoring local object storage files. */
  objectStorageDir?: string;
  /** Explicitly opt out of restoring backed-up local object storage files. */
  skipObjectStorageRestore?: boolean;
}

export interface RestoreBackupResult {
  manifest: BackupManifest;
  restoredComposeFiles: string[];
  restoredPrimaryDatabase: boolean;
  restoredCompanionDatabases: string[];
  restoredObjectStorageFiles?: string[];
}

/**
 * One-command full-stack restore:
 * 1. Parse & validate `<backupDir>/backup-manifest.json`.
 * 2. Verify SHA-256 checksums of the primary dump, companion DB dumps, and
 *    companion compose overlays BEFORE writing anything to `targetRoot`.
 * 3. Restore `deploy/compose.apps/*.yml` overlays into `<targetRoot>/deploy/compose.apps/`
 *    (never overwriting `.env` files).
 * 4. Unless `skipDatabaseRestore`, restore the primary DB dump and idempotently
 *    create + restore each companion database via `psql`.
 */
export async function restoreBackup(
  options: RestoreBackupOptions,
): Promise<RestoreBackupResult> {
  const backupRoot = resolve(options.backupDir);
  const verified = await verifyBackupManifest(backupRoot);

  // Fail closed BEFORE touching targetRoot or databases if archive carries local media.
  const targetObjectStorageDir = resolveRestoreObjectStorageDir(
    verified.objectStorageFiles,
    options.objectStorageDir,
    options.skipObjectStorageRestore,
  );

  const needsDatabaseRestore =
    !options.skipDatabaseRestore &&
    (verified.primaryDumpFullPath !== null ||
      verified.companions.some((c) => c.database !== null));

  if (needsDatabaseRestore) {
    if (!options.databaseUrl) {
      throw new Error(
        "databaseUrl is required to restore databases unless skipDatabaseRestore is true",
      );
    }
    // Fail closed on invalid connection URL / parameters before touching targetRoot.
    pgEnv(options.databaseUrl);
  }

  const restoredComposeFiles = await restoreCompanionComposeFiles(
    options.targetRoot,
    verified.companions,
  );

  let restoredPrimaryDatabase = false;
  let restoredCompanionDatabases: string[] = [];

  if (!options.skipDatabaseRestore && options.databaseUrl) {
    const runCommand = options.runCommand ?? defaultCommandRunner;
    if (verified.primaryDumpFullPath && verified.manifest.database) {
      if (verified.manifest.database.format === "custom") {
        await pg(
          "pg_restore",
          [
            "--exit-on-error",
            "--single-transaction",
            "--no-owner",
            "--no-acl",
            "--dbname",
            decodeURIComponent(new URL(options.databaseUrl).pathname.slice(1)),
            verified.primaryDumpFullPath,
          ],
          options.databaseUrl,
          runCommand,
          "primary database",
        );
      } else {
        await pg(
          "psql",
          [
            "-v",
            "ON_ERROR_STOP=1",
            `--file=${verified.primaryDumpFullPath}`,
          ],
          options.databaseUrl,
          runCommand,
          "primary database",
        );
      }
      restoredPrimaryDatabase = true;
    }

    restoredCompanionDatabases = await restoreCompanionDatabases(
      options.databaseUrl,
      verified.companions,
      runCommand,
    );
  }

  const restoredObjectStorageFiles = targetObjectStorageDir
    ? await restoreLocalObjectStorage(
        verified.objectStorageFiles,
        targetObjectStorageDir,
      )
    : [];

  return {
    manifest: verified.manifest,
    restoredComposeFiles,
    restoredPrimaryDatabase,
    restoredCompanionDatabases,
    ...(restoredObjectStorageFiles.length > 0
      ? { restoredObjectStorageFiles }
      : {}),
  };
}

export interface ExportInstallationOptions {
  runCommand?: CommandRunner;
  skipCompanionDatabases?: boolean;
  objectStorageDir?: string;
}

/** Quiesce web/worker writes first. Includes application ACLs and all PostgreSQL-held files/history. */
export async function exportInstallation(
  host: ServerHost,
  options: InstallationOptions,
  url: string,
  sourceRoot: string,
  directory: string,
  exportOptions?: ExportInstallationOptions,
) {
  const root = resolve(sourceRoot),
    output = resolve(directory);
  if (!relative(root, output).startsWith(".."))
    throw new Error("Export directory must be outside the source repository");
  const repository = await run("git", ["rev-parse", "--show-toplevel"], {
    cwd: root,
  });
  if (resolve(repository.stdout.trim()) !== root)
    throw new Error(
      "Export the Git repository root so the pinned dependency lockfile and platform sources are included",
    );
  const runCommand = exportOptions?.runCommand ?? defaultCommandRunner;
  // Capture before creating the directory: fail closed on unverifiable migration history.
  const manifest = await captureInstallation(host, options, url);
  await mkdir(output, { mode: 0o700 });
  const connection = createDb(url);
  try {
    await connection.db.transaction(
      async (tx) => {
        // One consistent snapshot for the dump and materialized configuration history.
        const { sql } = await import("drizzle-orm");
        const snapshotMigrations = await readAppliedMigrations(tx);
        if (
          JSON.stringify(snapshotMigrations) !==
          JSON.stringify(manifest.appliedMigrations)
        )
          throw new Error(
            "Migration history changed during export; stop all maintenance jobs and retry",
          );
        const [snapshot] = await tx.execute(
          sql`select pg_export_snapshot() as id`,
        );
        await pg(
          "pg_dump",
          [
            "--format=custom",
            "--no-owner",
            "--no-acl",
            `--snapshot=${snapshot!["id"]}`,
            `--file=${join(output, "database.dump")}`,
          ],
          url,
          runCommand,
          "primary database",
        );
        const [table] = await tx.execute(
          sql`select to_regclass('public.configuration_revisions') as name`,
        );
        const revisions = table?.["name"]
          ? await tx.execute(
              sql`select * from configuration_revisions order by organization_id, key, revision`,
            )
          : [];
        await mkdir(dirname(join(output, configurationExport)), {
          recursive: true,
          mode: 0o700,
        });
        await writeFile(
          join(output, configurationExport),
          JSON.stringify({ formatVersion: 1, revisions }, null, 2) + "\n",
          { mode: 0o600 },
        );
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
    const primaryDumpPath = join(output, "database.dump");
    await chmod(primaryDumpPath, 0o600);
    const primaryDumpStat = await lstat(primaryDumpPath);
    const primaryDumpSha256 = await fileDigest(primaryDumpPath);
    await writeFile(
      join(output, "installation.json"),
      JSON.stringify(manifest, null, 2) + "\n",
      { mode: 0o600 },
    );
    // Include tracked and non-ignored customer files, including uncommitted plugins.
    // Secrets must live in environment variables; .env and *.env files are always excluded.
    for (const file of await listSourceFiles(root)) {
      // This reserved export is regenerated from the database snapshot.
      if (join("source", file) === configurationExport) continue;
      const path = safePath(root, file);
      const stat = await lstat(path);
      if (!stat.isFile())
        throw new Error(`Only regular source files can be exported: ${file}`);
      const destination = safePath(output, join("source", file));
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      await copyFile(path, destination);
      await chmod(destination, stat.mode & 0o111 ? 0o700 : 0o600);
    }
    const companionApps = await backupCompanionApps({
      root,
      output,
      databaseUrl: url,
      runCommand,
      skipDatabaseDump: exportOptions?.skipCompanionDatabases,
    });
    const objectStorageFiles = await backupLocalObjectStorage(
      output,
      exportOptions?.objectStorageDir,
    );
    const backupManifest = BackupManifest.parse({
      formatVersion: 1,
      createdAt: new Date().toISOString(),
      database: {
        dumpFile: "database.dump",
        format: "custom",
        sha256: primaryDumpSha256,
        bytes: primaryDumpStat.size,
      },
      companionApps,
      ...(objectStorageFiles.length > 0 ? { objectStorageFiles } : {}),
    });
    await writeFile(
      join(output, backupManifestFile),
      JSON.stringify(backupManifest, null, 2) + "\n",
      { mode: 0o600 },
    );
    const hashes: Record<string, string> = {};
    for (const file of await files(output))
      hashes[file] = await fileDigest(join(output, file));
    await writeFile(
      join(output, "checksums.json"),
      JSON.stringify(hashes, null, 2) + "\n",
      { mode: 0o600 },
    );
    return manifest;
  } finally {
    await connection.close();
  }
}

/** Verify an export directory's checksum inventory. */
export async function verifyExport(directory: string) {
  const root = resolve(directory);
  const names = await files(root);
  const hashes = z
    .record(z.string(), z.string().regex(/^[a-f0-9]{64}$/))
    .parse(JSON.parse(await readFile(join(root, "checksums.json"), "utf8")));
  if (
    JSON.stringify(names.filter((n) => n !== "checksums.json")) !==
    JSON.stringify(Object.keys(hashes).sort())
  )
    throw new Error("Backup files differ from checksum inventory");
  for (const [name, expected] of Object.entries(hashes))
    if ((await fileDigest(safePath(root, name))) !== expected)
      throw new Error(`Backup checksum mismatch: ${name}`);
  for (const name of [
    "database.dump",
    "installation.json",
    configurationExport,
  ])
    if (!hashes[name]) throw new Error(`Backup missing ${name}`);
  const manifest = InstallationManifest.parse(
    JSON.parse(await readFile(join(root, "installation.json"), "utf8")),
  );
  const verifiedBackup = hashes[backupManifestFile]
    ? await verifyBackupManifest(root)
    : undefined;
  return { root, manifest, backupManifest: verifiedBackup?.manifest };
}

export interface RestoreInstallationOptions {
  targetRoot?: string;
  runCommand?: CommandRunner;
  objectStorageDir?: string;
  skipObjectStorageRestore?: boolean;
}

/**
 * Only restores to an empty database. Code is verified and retained for the
 * operator to build. Companion compose overlays, companion databases, and
 * backed-up local object storage files are also restored when present.
 */
export async function restoreInstallation(
  url: string,
  directory: string,
  restoreOptions?: RestoreInstallationOptions,
) {
  const { root, manifest, backupManifest } = await verifyExport(directory);
  const verifiedBackup = backupManifest
    ? await verifyBackupManifest(root)
    : undefined;
  const targetObjectStorageDir = verifiedBackup
    ? resolveRestoreObjectStorageDir(
        verifiedBackup.objectStorageFiles,
        restoreOptions?.objectStorageDir,
        restoreOptions?.skipObjectStorageRestore,
      )
    : null;
  const runCommand = restoreOptions?.runCommand ?? defaultCommandRunner;
  const connection = createDb(url);
  try {
    const { sql } = await import("drizzle-orm");
    const objects = await connection.db.execute(
      sql`select nspname from pg_namespace where nspname not like 'pg_%' and nspname not in ('information_schema', 'public') union all select c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' union all select p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' union all select t.typname from pg_type t join pg_namespace n on n.oid = t.typnamespace where n.nspname = 'public' and t.typtype in ('e', 'd')`,
    );
    if (objects.length)
      throw new Error(
        "Restore requires an empty database; existing objects were found",
      );
    await pg(
      "pg_restore",
      [
        "--exit-on-error",
        "--single-transaction",
        "--no-owner",
        "--no-acl",
        "--dbname",
        decodeURIComponent(new URL(url).pathname.slice(1)),
        join(root, "database.dump"),
      ],
      url,
      runCommand,
      "primary database",
    );
  } finally {
    await connection.close();
  }
  if (verifiedBackup) {
    if (restoreOptions?.targetRoot) {
      await restoreCompanionComposeFiles(
        restoreOptions.targetRoot,
        verifiedBackup.companions,
      );
    }
    await restoreCompanionDatabases(url, verifiedBackup.companions, runCommand);
    if (targetObjectStorageDir) {
      await restoreLocalObjectStorage(
        verifiedBackup.objectStorageFiles,
        targetObjectStorageDir,
      );
    }
  }
  return manifest;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    const stat = await lstat(path);
    return stat.isFile();
  } catch {
    return false;
  }
}

export async function runBackupCli(
  host: ServerHost,
  options: InstallationOptions,
  args = process.argv.slice(2),
) {
  const [command, directory, ...rest] = args;
  const url = process.env["DATABASE_URL"];
  const usage =
    "Set DATABASE_URL; usage: pnpm backup export <directory> <git-source-root> | restore <directory> [target-root]";
  if (!url || !directory) throw new Error(usage);
  if (command === "export" && rest.length === 1) {
    await exportInstallation(host, options, url, rest[0]!, directory);
  } else if (command === "restore" && (rest.length === 0 || rest.length === 1)) {
    const resolvedDir = resolve(directory);
    const hasInstallation = await fileExists(
      join(resolvedDir, "installation.json"),
    );
    if (hasInstallation) {
      await restoreInstallation(
        url,
        directory,
        rest[0] ? { targetRoot: rest[0] } : undefined,
      );
    } else if (await fileExists(join(resolvedDir, backupManifestFile))) {
      await restoreBackup({
        backupDir: directory,
        targetRoot: rest[0] ?? process.cwd(),
        databaseUrl: url,
      });
    } else {
      await restoreInstallation(url, directory);
    }
  } else {
    throw new Error(usage);
  }
  console.log(`${command} completed: ${directory}`);
}
