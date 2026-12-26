import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PersonalTokenSecret } from "@owneverything/contracts";
import { z } from "zod";
import {
  remapOrganizationAndReencryptSecrets,
  type EncryptionKeyBundle,
} from "@owneverything/host/cli";
import { scrubSensitiveText } from "./local-runtime.ts";
import { normalizeWorkspaceOrigin } from "./workspace-client.ts";
import { migrationPreflightSql } from "./migration-preflight.ts";

interface LocalMigrationSource {
  readonly databaseUrl: string;
  readonly pgBinDir?: string | null | undefined;
  /** From the trusted Cloud authorization response, never free-form user input. */
  readonly verifiedOwnerEmail?: string | undefined;
}

export interface MigrateLocalToCloudParams extends LocalMigrationSource {
  readonly cloudApiUrl: string;
  readonly workspaceId: string;
  readonly cloudAuthToken: string;
  readonly expectedWorkspaceUrl?: string | undefined;
  readonly ownerEmail?: string | undefined;
  readonly ownerPassword?: string | undefined;
  readonly sourceKeys: {
    readonly agentEncryptionKey: string;
    readonly authSecret: string;
  };
  readonly workspaceName?: string | undefined;
}

interface ImportedWorkspace {
  readonly workspaceId: string;
  readonly workspaceUrl: string;
  readonly organizationId: string;
  readonly workspaceName?: string | undefined;
}

export type MigrateLocalToCloudResult = ImportedWorkspace &
  (
    | { readonly pairingRequired: true; readonly personalToken?: never }
    | { readonly pairingRequired: false; readonly personalToken: string }
  );

export interface PgCommandInput {
  readonly command: string;
  readonly args: readonly string[];
  readonly env: NodeJS.ProcessEnv;
  readonly stdin?: string;
}

export interface PgCommandResult {
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export interface MigrateLocalToCloudDeps {
  readonly stopLocalRuntime: () => Promise<unknown>;
  readonly fetchFn?: typeof fetch | undefined;
  readonly runCommand?:
    ((input: PgCommandInput) => Promise<PgCommandResult>) | undefined;
  readonly remapFn?: typeof remapOrganizationAndReencryptSecrets | undefined;
  readonly onProgress?: ((step: string, message: string) => void) | undefined;
  readonly tempRoot?: string | undefined;
}

interface PrepareImportResponse {
  readonly importId: string;
  readonly targetOrganizationId: string;
  readonly targetEncryptionKeys: EncryptionKeyBundle;
  readonly maxCompressedBytes: number;
  readonly maxUncompressedBytes?: number;
  readonly expiresAt?: string;
}

interface ExecuteImportResponse {
  readonly ok: boolean;
  readonly workspaceId: string;
  readonly organizationId: string;
  readonly workspaceUrl: string;
}

const DEFAULT_MAX_COMPRESSED_BYTES = 50 * 1024 * 1024;
const MAX_CMD_OUTPUT_BYTES = 64 * 1024;

function buildCloudAuthHeaders(cloudAuthToken: string): {
  readonly headers: Record<string, string>;
  readonly secretValues: readonly string[];
} {
  const trimmed = cloudAuthToken.trim();
  if (!trimmed) {
    throw new Error("Cloud authentication token or session cookie is required");
  }
  const secretValues: string[] = [trimmed];
  if (/^cookie:\s*/i.test(trimmed)) {
    const cookieVal = trimmed.replace(/^cookie:\s*/i, "").trim();
    if (!cookieVal) {
      throw new Error("Cloud authentication cookie must not be empty");
    }
    secretValues.push(cookieVal);
    for (const part of cookieVal.split(";")) {
      const eqIdx = part.indexOf("=");
      if (eqIdx !== -1) {
        const val = part.slice(eqIdx + 1).trim();
        if (val.length >= 6) secretValues.push(val);
      }
    }
    return { headers: { Cookie: cookieVal }, secretValues };
  }
  if (/^bearer\s+/i.test(trimmed)) {
    const token = trimmed.replace(/^bearer\s+/i, "").trim();
    if (!token) {
      throw new Error("Cloud authentication bearer token must not be empty");
    }
    secretValues.push(token);
    return { headers: { Authorization: `Bearer ${token}` }, secretValues };
  }
  if (/^[A-Za-z0-9_.-]+=/.test(trimmed)) {
    for (const part of trimmed.split(";")) {
      const eqIdx = part.indexOf("=");
      if (eqIdx !== -1) {
        const val = part.slice(eqIdx + 1).trim();
        if (val.length >= 6) secretValues.push(val);
      }
    }
    return { headers: { Cookie: trimmed }, secretValues };
  }
  return {
    headers: {
      Authorization: `Bearer ${trimmed}`,
      Cookie: `better-auth.session_token=${trimmed}; __Secure-better-auth.session_token=${trimmed}`,
    },
    secretValues,
  };
}

function resolvePgBinary(
  pgBinDir: string | null | undefined,
  name: "pg_dump" | "pg_restore" | "psql",
): string {
  const binName = process.platform === "win32" ? `${name}.exe` : name;
  const dir = pgBinDir?.trim();
  return dir ? path.join(dir, binName) : binName;
}

interface ParsedPgConnection {
  readonly host: string;
  readonly port: string;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly sslMode?: string | undefined;
}

function parsePgConnection(databaseUrl: string): ParsedPgConnection {
  let parsed: URL;
  try {
    parsed = new URL(databaseUrl.trim());
  } catch {
    throw new Error("Invalid local PostgreSQL databaseUrl");
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error("Local databaseUrl must use postgres:// or postgresql://");
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, ""));
  if (!database) {
    throw new Error("Local databaseUrl must include a database name");
  }

  return {
    host: parsed.hostname || "127.0.0.1",
    port: parsed.port || "5432",
    user: parsed.username
      ? decodeURIComponent(parsed.username)
      : "owneverything",
    password: parsed.password ? decodeURIComponent(parsed.password) : "",
    database,
    sslMode: parsed.searchParams.get("sslmode") ?? undefined,
  };
}

function lookupProcessEnvCaseInsensitive(
  sourceEnv: NodeJS.ProcessEnv,
  targetKey: string,
): string | undefined {
  if (sourceEnv[targetKey] !== undefined) return sourceEnv[targetKey];
  const lower = targetKey.toLowerCase();
  for (const [k, v] of Object.entries(sourceEnv)) {
    if (k.toLowerCase() === lower && v !== undefined) return v;
  }
  return undefined;
}

const PG_CLI_WINDOWS_ENV_KEYS = [
  "SYSTEMROOT",
  "COMSPEC",
  "USERPROFILE",
  "TEMP",
  "TMP",
  "PATHEXT",
  "WINDIR",
  "SYSTEMDRIVE",
  "APPDATA",
  "LOCALAPPDATA",
] as const;

function buildPgCliEnv(conn: ParsedPgConnection): NodeJS.ProcessEnv {
  const winEnv: NodeJS.ProcessEnv = {};
  for (const key of PG_CLI_WINDOWS_ENV_KEYS) {
    const val = lookupProcessEnvCaseInsensitive(process.env, key);
    if (val !== undefined) winEnv[key] = val;
  }
  return {
    ...winEnv,
    PATH:
      lookupProcessEnvCaseInsensitive(process.env, "PATH") ??
      (process.platform === "win32" ? "" : "/usr/local/bin:/usr/bin:/bin"),
    HOME:
      process.env["HOME"] ??
      lookupProcessEnvCaseInsensitive(process.env, "USERPROFILE") ??
      os.tmpdir(),
    LANG: process.env["LANG"] ?? "en_US.UTF-8",
    TERM: "dumb",
    ...(conn.password ? { PGPASSWORD: conn.password } : {}),
    ...(conn.sslMode ? { PGSSLMODE: conn.sslMode } : {}),
  };
}

function basePgConnArgs(conn: ParsedPgConnection, dbName: string): string[] {
  return [
    "-h",
    conn.host,
    "-p",
    conn.port,
    "-U",
    conn.user,
    "-d",
    dbName,
  ];
}

async function defaultRunPgCommand(
  input: PgCommandInput,
): Promise<PgCommandResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(input.command, [...input.args], {
      env: input.env,
      shell: false,
      windowsHide: true,
      stdio: [input.stdin !== undefined ? "pipe" : "ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdout.length < MAX_CMD_OUTPUT_BYTES) {
        stdout += chunk.toString(
          "utf8",
          0,
          MAX_CMD_OUTPUT_BYTES - stdout.length,
        );
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < MAX_CMD_OUTPUT_BYTES) {
        stderr += chunk.toString(
          "utf8",
          0,
          MAX_CMD_OUTPUT_BYTES - stderr.length,
        );
      }
    });
    child.once("error", reject);
    if (input.stdin !== undefined) {
      child.stdin?.once("error", reject);
      child.stdin?.end(input.stdin);
    }
    child.once("close", (code) => {
      resolve({ code, stdout, stderr });
    });
  });
}

async function execPgChecked(
  runCommand: (input: PgCommandInput) => Promise<PgCommandResult>,
  input: PgCommandInput,
  label: string,
  secrets: readonly string[],
): Promise<PgCommandResult> {
  const res = await runCommand(input);
  if (res.code !== 0) {
    const detail = scrubSensitiveText(
      res.stderr.trim() || res.stdout.trim(),
      secrets,
    );
    throw new Error(
      `${label} failed with exit code ${res.code ?? "unknown"}${detail ? `: ${detail}` : ""}`,
    );
  }
  return res;
}

function normalizeVerifiedEmail(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = z.email().max(254).safeParse(value.trim().toLowerCase());
  if (!parsed.success || parsed.data === "local@owneverything.local") {
    throw new Error("Sign in to Cloud with a verified email address.");
  }
  return parsed.data;
}

const preflightErrors = {
  OE_SETUP_INCOMPLETE:
    "Open your local workspace and finish owner setup before moving to Cloud.",
  OE_STUDIO_MEDIA:
    "Move to Cloud cannot transfer Studio media yet. Keep using this workspace locally.",
  OE_STUDIO_PUBLISHER:
    "Move to Cloud cannot transfer Studio publisher connections or publishing checkpoints yet. Keep using this workspace locally.",
  OE_SINGLE_OWNER_REQUIRED:
    "Guided migration supports a single local owner without other accounts or members.",
  OE_OWNER_MISMATCH:
    "Sign in to Cloud with the same email address as the local workspace owner.",
};

async function checkMigrationDatabase(
  source: LocalMigrationSource,
  phase: "source" | "staging",
  guided: boolean,
  runCommand: typeof defaultRunPgCommand,
): Promise<void> {
  const conn = parsePgConnection(source.databaseUrl);
  const result = await runCommand({
    command: resolvePgBinary(source.pgBinDir, "psql"),
    args: [
      ...basePgConnArgs(conn, conn.database),
      "-X",
      "-qAt",
      "-w",
      "-v",
      "ON_ERROR_STOP=1",
      "-f",
      "-",
    ],
    env: {
      ...buildPgCliEnv(conn),
      OE_MIGRATION_OWNER:
        normalizeVerifiedEmail(source.verifiedOwnerEmail) ?? "",
    },
    stdin: migrationPreflightSql(phase, guided),
  });
  if (result.code === 0 && result.stdout.trim() === "ready") return;
  for (const [reason, message] of Object.entries(preflightErrors)) {
    if (result.stderr.includes(reason)) throw new Error(message);
  }
  throw new Error(
    "Could not verify the local workspace for migration. Open Local Mode and try again.",
  );
}

/** Guided signup checks local eligibility before asking the owner to open Cloud. */
export async function validateLocalCloudMigration(
  source: LocalMigrationSource,
): Promise<void> {
  await checkMigrationDatabase(source, "source", true, defaultRunPgCommand);
}

function collectBundleSecrets(bundle: EncryptionKeyBundle | undefined): string[] {
  if (!bundle) return [];
  return [
    bundle.agentEncryptionKey,
    bundle.appEncryptionKey,
    bundle.connectionEncryptionKey,
    bundle.inboxEncryptionKey,
    bundle.opsEncryptionKey,
    bundle.remotePluginsEncryptionKey,
    bundle.authSecret,
  ].filter((v): v is string => typeof v === "string" && v.length > 0);
}

function validateTargetEncryptionKeys(raw: unknown): EncryptionKeyBundle {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Cloud import/prepare returned invalid targetEncryptionKeys");
  }
  const obj = raw as Record<string, unknown>;
  const bundle: EncryptionKeyBundle = {
    ...(typeof obj["agentEncryptionKey"] === "string"
      ? { agentEncryptionKey: obj["agentEncryptionKey"] }
      : {}),
    ...(typeof obj["appEncryptionKey"] === "string"
      ? { appEncryptionKey: obj["appEncryptionKey"] }
      : {}),
    ...(typeof obj["connectionEncryptionKey"] === "string"
      ? { connectionEncryptionKey: obj["connectionEncryptionKey"] }
      : {}),
    ...(typeof obj["inboxEncryptionKey"] === "string"
      ? { inboxEncryptionKey: obj["inboxEncryptionKey"] }
      : {}),
    ...(typeof obj["opsEncryptionKey"] === "string"
      ? { opsEncryptionKey: obj["opsEncryptionKey"] }
      : {}),
    ...(typeof obj["remotePluginsEncryptionKey"] === "string"
      ? { remotePluginsEncryptionKey: obj["remotePluginsEncryptionKey"] }
      : {}),
  };
  if (!bundle.agentEncryptionKey) {
    throw new Error(
      "Cloud import/prepare response missing targetEncryptionKeys.agentEncryptionKey",
    );
  }
  return bundle;
}

async function readErrorSummary(
  res: Response,
  fallback: string,
  secrets: readonly string[],
): Promise<string> {
  const text = await res.text().catch(() => "");
  if (text.trim()) {
    try {
      const parsed = JSON.parse(text) as { error?: unknown; message?: unknown };
      if (typeof parsed.error === "string" && parsed.error.trim()) {
        return scrubSensitiveText(parsed.error, secrets);
      }
      if (typeof parsed.message === "string" && parsed.message.trim()) {
        return scrubSensitiveText(parsed.message, secrets);
      }
    } catch {
      return scrubSensitiveText(text.slice(0, 300), secrets);
    }
  }
  return `${fallback} (HTTP ${res.status})`;
}

function extractCookieHeader(headers: Headers): string {
  const rawSetCookies =
    typeof (headers as Headers & { getSetCookie?: () => string[] }).getSetCookie ===
    "function"
      ? (headers as Headers & { getSetCookie: () => string[] }).getSetCookie()
      : (() => {
          const single = headers.get("set-cookie");
          if (!single) return [];
          return single.split(/,(?=\s*[A-Za-z0-9_.-]+=)/);
        })();

  const pairs: string[] = [];
  for (const cookie of rawSetCookies) {
    const firstPart = cookie.split(";")[0]?.trim();
    if (firstPart && firstPart.includes("=")) {
      pairs.push(firstPart);
    }
  }
  return pairs.join("; ");
}

function extractPersonalToken(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null;
  const rec = payload as Record<string, unknown>;
  const result =
    rec["result"] && typeof rec["result"] === "object"
      ? (rec["result"] as Record<string, unknown>)
      : rec;
  const candidate = result["secret"] ?? result["token"];
  return PersonalTokenSecret.safeParse(candidate).data ?? null;
}

export async function migrateLocalToCloud(
  params: MigrateLocalToCloudParams,
  deps: MigrateLocalToCloudDeps,
): Promise<MigrateLocalToCloudResult> {
  const cloudOrigin = normalizeWorkspaceOrigin(params.cloudApiUrl);
  const workspaceId = params.workspaceId.trim();
  const ownerEmail = params.ownerEmail?.trim() ?? "";
  const ownerPassword = params.ownerPassword ?? "";
  const cloudAuthToken = params.cloudAuthToken.trim();
  const guided =
    params.verifiedOwnerEmail !== undefined ||
    params.expectedWorkspaceUrl !== undefined;
  const expectedOrigin = params.expectedWorkspaceUrl
    ? normalizeWorkspaceOrigin(params.expectedWorkspaceUrl)
    : undefined;

  if (!workspaceId) {
    throw new Error("Target Cloud workspaceId is required");
  }
  if (
    guided &&
    (!normalizeVerifiedEmail(params.verifiedOwnerEmail) ||
      !expectedOrigin?.startsWith("https://") ||
      !cloudOrigin.startsWith("https://") ||
      !/^Bearer oe_import_[A-Za-z0-9_-]{43}$/.test(cloudAuthToken) ||
      ownerEmail ||
      ownerPassword)
  ) {
    throw new Error(
      "Cloud authorization is incomplete. Sign in to Cloud again.",
    );
  }
  if (!guided && !ownerEmail) {
    throw new Error("Workspace owner email is required");
  }
  if (!guided && !ownerPassword) {
    throw new Error("Workspace owner password is required");
  }
  if (!params.sourceKeys?.agentEncryptionKey?.trim()) {
    throw new Error("Local agentEncryptionKey is required");
  }
  if (!params.sourceKeys?.authSecret?.trim()) {
    throw new Error("Local authSecret is required");
  }

  const pgConn = parsePgConnection(params.databaseUrl);
  const fetchFn = deps.fetchFn ?? globalThis.fetch;
  const runCommand = deps.runCommand ?? defaultRunPgCommand;
  const remapFn = deps.remapFn ?? remapOrganizationAndReencryptSecrets;

  const auth = buildCloudAuthHeaders(cloudAuthToken);
  const cloudHeaders = auth.headers;
  const secrets: string[] = [
    ...auth.secretValues,
    ownerPassword,
    params.databaseUrl,
    pgConn.password,
    params.sourceKeys.agentEncryptionKey,
    params.sourceKeys.authSecret,
  ];
  const encodedWsId = encodeURIComponent(workspaceId);
  const cloudUrlObj = new URL(cloudOrigin);
  const isCloudLoopbackHttp =
    cloudUrlObj.protocol === "http:" &&
    (cloudUrlObj.hostname === "127.0.0.1" ||
      cloudUrlObj.hostname === "localhost");

  let activeImportId: string | null = null;
  let importSucceeded = false;

  const cancelCloudImport = async () => {
    if (!activeImportId || importSucceeded) return;
    const importIdToCancel = activeImportId;
    activeImportId = null;
    await fetchFn(
      `${cloudOrigin}/api/workspaces/${encodedWsId}/import/cancel`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...cloudHeaders,
        },
        body: JSON.stringify({ importId: importIdToCancel }),
        redirect: "error",
      },
    ).catch(() => {});
  };

  try {
    deps.onProgress?.("preflight", "Checking local workspace compatibility");
    await checkMigrationDatabase(params, "source", guided, runCommand);

    // Step 1: Prepare Cloud Target
    deps.onProgress?.("prepare", "Preparing Cloud workspace import target");
    const prepareRes = await fetchFn(
      `${cloudOrigin}/api/workspaces/${encodedWsId}/import/prepare`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...cloudHeaders,
        },
        body: JSON.stringify({}),
        redirect: "error",
      },
    );
    if (!prepareRes.ok) {
      throw new Error(
        await readErrorSummary(
          prepareRes,
          "Cloud import prepare failed",
          secrets,
        ),
      );
    }

    const prepareBody =
      (await prepareRes.json()) as Partial<PrepareImportResponse>;
    const importId =
      typeof prepareBody.importId === "string"
        ? prepareBody.importId.trim()
        : "";
    const targetOrganizationId =
      typeof prepareBody.targetOrganizationId === "string"
        ? prepareBody.targetOrganizationId.trim()
        : "";
    activeImportId = importId || null;
    if (!importId || !targetOrganizationId) {
      throw new Error(
        "Cloud import/prepare response missing importId or targetOrganizationId",
      );
    }
    if (targetOrganizationId === "local") {
      throw new Error(
        "Cloud import/prepare returned invalid targetOrganizationId 'local'",
      );
    }
    const targetEncryptionKeys = validateTargetEncryptionKeys(
      prepareBody.targetEncryptionKeys,
    );
    secrets.push(...collectBundleSecrets(targetEncryptionKeys));

    const maxCompressedBytes =
      typeof prepareBody.maxCompressedBytes === "number" &&
      Number.isFinite(prepareBody.maxCompressedBytes) &&
      prepareBody.maxCompressedBytes > 0
        ? prepareBody.maxCompressedBytes
        : DEFAULT_MAX_COMPRESSED_BYTES;

    // Step 2: Stop local runtime, stage isolated DB, remap org ID & re-encrypt secrets
    deps.onProgress?.(
      "staging",
      "Stopping local server and re-encrypting secrets in local staging database",
    );

    let archiveBytes: Buffer;
    const tempDir = await mkdtemp(
      path.join(deps.tempRoot ?? os.tmpdir(), "oe-cloud-migrate-"),
    );
    const preDumpPath = path.join(tempDir, "local-source.dump");
    const archivePath = path.join(tempDir, "cloud-import.dump");
    const pgEnv = buildPgCliEnv(pgConn);
    const psqlBin = resolvePgBinary(params.pgBinDir, "psql");
    const pgDumpBin = resolvePgBinary(params.pgBinDir, "pg_dump");
    const pgRestoreBin = resolvePgBinary(params.pgBinDir, "pg_restore");

    // Never reuse or drop a database left by another process or installation.
    const stagingName = `oe_migrate_${randomUUID().replaceAll("-", "")}`;
    const stagingUrl = new URL(params.databaseUrl);
    stagingUrl.pathname = `/${stagingName}`;
    let stagingCreated = false;
    try {
      await deps.stopLocalRuntime();

      await execPgChecked(
        runCommand,
        {
          command: psqlBin,
          args: [
            ...basePgConnArgs(pgConn, "postgres"),
            "-X",
            "-v",
            "ON_ERROR_STOP=1",
            "-c",
            `CREATE DATABASE ${stagingName};`,
          ],
          env: pgEnv,
        },
        "Create staging database",
        secrets,
      );
      stagingCreated = true;

      // Dump local database -> restore into isolated staging database (source stays untouched).
      await execPgChecked(
        runCommand,
        {
          command: pgDumpBin,
          args: [
            ...basePgConnArgs(pgConn, pgConn.database),
            "--format=custom",
            "--no-owner",
            "--no-privileges",
            "-f",
            preDumpPath,
          ],
          env: pgEnv,
        },
        "Local pg_dump export",
        secrets,
      );

      await execPgChecked(
        runCommand,
        {
          command: pgRestoreBin,
          args: [
            ...basePgConnArgs(pgConn, stagingName),
            "--no-owner",
            "--no-privileges",
            "--single-transaction",
            "--exit-on-error",
            preDumpPath,
          ],
          env: pgEnv,
        },
        "Staging pg_restore",
        secrets,
      );

      // Catch edits made between the first check and shutdown. Only the
      // isolated copy can be changed to use the verified console identity.
      await checkMigrationDatabase(
        { ...params, databaseUrl: stagingUrl.toString() },
        "staging",
        guided,
        runCommand,
      );

      // Remap organization_id ("local" -> targetOrganizationId) & re-encrypt all secret rows.
      const sourceBundle: EncryptionKeyBundle = {
        agentEncryptionKey: params.sourceKeys.agentEncryptionKey,
        appEncryptionKey: params.sourceKeys.agentEncryptionKey,
        connectionEncryptionKey: params.sourceKeys.agentEncryptionKey,
        inboxEncryptionKey: params.sourceKeys.agentEncryptionKey,
        opsEncryptionKey: params.sourceKeys.agentEncryptionKey,
        remotePluginsEncryptionKey: params.sourceKeys.agentEncryptionKey,
        authSecret: params.sourceKeys.authSecret,
      };
      await remapFn(stagingUrl.toString(), {
        sourceOrganizationId: "local",
        targetOrganizationId,
        sourceKeys: sourceBundle,
        targetKeys: targetEncryptionKeys,
        clearEphemeralAuthState: true,
      });

      // Export clean custom-format compressed archive (no psql meta-commands).
      await execPgChecked(
        runCommand,
        {
          command: pgDumpBin,
          args: [
            ...basePgConnArgs(pgConn, stagingName),
            "--format=custom",
            "--compress=gzip",
            "--clean",
            "--if-exists",
            "--no-owner",
            "--no-privileges",
            "-f",
            archivePath,
          ],
          env: pgEnv,
        },
        "Staging pg_dump archive export",
        secrets,
      );

      archiveBytes = await readFile(archivePath);
      if (archiveBytes.byteLength === 0) {
        throw new Error("Exported migration archive is empty");
      }
      if (archiveBytes.byteLength > maxCompressedBytes) {
        throw new Error(
          `Exported archive (${archiveBytes.byteLength} bytes) exceeds Cloud limit (${maxCompressedBytes} bytes)`,
        );
      }
    } finally {
      if (stagingCreated) {
        await runCommand({
          command: psqlBin,
          args: [
            ...basePgConnArgs(pgConn, "postgres"),
            "-X",
            "-c",
            `DROP DATABASE IF EXISTS ${stagingName};`,
          ],
          env: pgEnv,
        }).catch(() => {});
      }
      await rm(tempDir, { recursive: true, force: true }).catch(() => {});
    }

    // Step 3: Upload archive to Cloud import endpoint
    deps.onProgress?.("upload", "Uploading the workspace to Cloud");
    const form = new FormData();
    form.append("importId", importId);
    form.append("format", "custom");
    form.append("encoding", "none");
    form.append(
      "file",
      new Blob([new Uint8Array(archiveBytes)], {
        type: "application/octet-stream",
      }),
      "workspace-migration.dump",
    );

    const uploadRes = await fetchFn(
      `${cloudOrigin}/api/workspaces/${encodedWsId}/import`,
      {
        method: "POST",
        headers: {
          ...cloudHeaders,
        },
        body: form,
        redirect: "error",
      },
    );
    if (!uploadRes.ok) {
      throw new Error(
        await readErrorSummary(uploadRes, "Cloud import upload failed", secrets),
      );
    }

    const uploadBody = (await uploadRes.json()) as Partial<ExecuteImportResponse>;
    if (!uploadBody.ok || typeof uploadBody.workspaceUrl !== "string") {
      throw new Error("Cloud import returned invalid completion payload");
    }
    importSucceeded = true;

    const workspaceOrigin = normalizeWorkspaceOrigin(uploadBody.workspaceUrl);
    const workspaceUrlObj = new URL(workspaceOrigin);
    if (workspaceUrlObj.protocol !== "https:") {
      const isWsLoopbackHttp =
        workspaceUrlObj.protocol === "http:" &&
        (workspaceUrlObj.hostname === "127.0.0.1" ||
          workspaceUrlObj.hostname === "localhost");
      if (!isCloudLoopbackHttp || !isWsLoopbackHttp) {
        throw new Error(
          "Cloud import returned an untrusted non-HTTPS workspaceUrl",
        );
      }
    }
    const organizationId =
      typeof uploadBody.organizationId === "string" &&
      uploadBody.organizationId.trim()
        ? uploadBody.organizationId.trim()
        : targetOrganizationId;
    const migratedWorkspaceId =
      typeof uploadBody.workspaceId === "string" && uploadBody.workspaceId.trim()
        ? uploadBody.workspaceId.trim()
        : workspaceId;

    if (
      (expectedOrigin && workspaceOrigin !== expectedOrigin) ||
      migratedWorkspaceId !== workspaceId ||
      organizationId !== targetOrganizationId
    ) {
      throw new Error(
        "Cloud reported a different destination after import. Check the workspace in Cloud before continuing.",
      );
    }

    const imported = {
      workspaceId: migratedWorkspaceId,
      workspaceUrl: workspaceOrigin,
      organizationId,
      ...(params.workspaceName?.trim()
        ? { workspaceName: params.workspaceName.trim() }
        : {}),
    };
    // The import has committed. A failed pairing must never cause a second
    // upload. Guided moves always continue through browser consent (ADR 0094).
    if (guided) return { ...imported, pairingRequired: true };

    deps.onProgress?.("handoff", "Pairing Desktop with the imported workspace");
    const personalToken = await pairImportedWorkspace(
      workspaceOrigin,
      ownerEmail,
      ownerPassword,
      importId,
      fetchFn,
    ).catch(() => null);
    return personalToken
      ? { ...imported, pairingRequired: false, personalToken }
      : { ...imported, pairingRequired: true };
  } catch (err) {
    await cancelCloudImport();
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new Error(scrubSensitiveText(rawMsg, secrets));
  }
}

async function pairImportedWorkspace(
  workspaceOrigin: string,
  ownerEmail: string,
  ownerPassword: string,
  importId: string,
  fetchFn: typeof fetch,
): Promise<string | null> {
  const headers = {
    "Content-Type": "application/json",
    Origin: workspaceOrigin,
  };
  const signIn = await fetchFn(`${workspaceOrigin}/api/auth/sign-in/email`, {
    method: "POST",
    headers,
    body: JSON.stringify({ email: ownerEmail, password: ownerPassword }),
    redirect: "error",
  });
  if (!signIn.ok) return null;
  const cookie = extractCookieHeader(signIn.headers);
  if (!cookie) return null;

  const response = await fetchFn(`${workspaceOrigin}/api/actions`, {
    method: "POST",
    headers: { ...headers, Cookie: cookie },
    body: JSON.stringify({
      action: "workspace.personalToken.issue",
      input: { name: "Desktop Cockpit", expiresAt: null },
      idempotencyKey: `desktop-migration:${importId}`,
    }),
    redirect: "error",
  });
  return response.ok ? extractPersonalToken(await response.json()) : null;
}
