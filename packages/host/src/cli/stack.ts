import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  unlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  BUNDLED_INTEGRATION_PACKS,
  ExternalAppDeployBlueprint,
  ExternalAppPort,
  getBundledIntegrationPack,
  type ExternalAppActionContext,
  type ExternalAppDeployBlueprint as ExternalAppDeployBlueprintType,
  type OpenIntegrationPackV2,
  type WorkspaceAppConfigValue,
} from "@owneverything/contracts";
import {
  setWorkspaceAppEnabled,
  workspaceMembersWithRole,
} from "@owneverything/core";
import type { ServerHost } from "../server/host.ts";
import { createPlatform } from "../server/platform.ts";

export const ALLOWED_DEPLOY_LICENSES = [
  "MIT",
  "Apache-2.0",
  "AGPL-3.0-only",
] as const;

const ALLOWED_LICENSE_SET = new Set<string>(ALLOWED_DEPLOY_LICENSES);
const DIGEST_PIN_RE = /^[^\s@]+@sha256:[a-f0-9]{64}$/;
const APP_SLUG_RE = /^[a-z][a-z0-9-]{1,62}$/;
const PG_IDENT_RE = /^[a-z][a-z0-9_]{0,62}$/;
const COMPANION_HEADER_RE =
  /^\uFEFF?#\s*owneverything-companion:\s*(.+)$/m;

/** Default loopback host ports that avoid colliding with OwnEverything's `:3000`. */
const DEFAULT_HOST_PORTS: Readonly<Record<string, number>> = {
  listmonk: 9000,
  documenso: 3001,
  formbricks: 3002,
  umami: 3003,
};

export interface CommandRunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdin?: string;
}

export interface CommandRunResult {
  stdout: string;
  stderr: string;
}

export type StackCommandRunner = (
  command: string,
  args: readonly string[],
  options?: CommandRunOptions,
) => Promise<CommandRunResult>;

export interface StackListEntry {
  slug: string;
  name: string;
  licenseSpdx: string;
  runtimeClass: "light" | "standard";
  image: string;
  digestPrefix: string;
  port: number;
  healthPath: string;
  database: string | null;
  role: string | null;
  installed: boolean;
  overlayPath: string;
}

export interface CompanionOverlayMetadata {
  app: string;
  database?: string;
  role?: string;
  port?: number;
}

export interface CompanionSecrets {
  COMPANION_DB_PASSWORD: string;
  COMPANION_APP_SECRET: string;
  COMPANION_ENCRYPTION_KEY: string;
  COMPANION_ENCRYPTION_KEY_SECONDARY: string;
  COMPANION_CRON_SECRET: string;
  COMPANION_WEBHOOK_SECRET: string;
  COMPANION_PUBLIC_URL: string;
}

export interface StackAddOptions {
  deployDir?: string;
  composeProject?: string;
  pgPort?: number;
  hostPort?: number;
  dryRun?: boolean;
  skipUp?: boolean;
  skipInstall?: boolean;
  healthTimeoutMs?: number;
  databaseUrl?: string;
  organizationId?: string;
  host?: ServerHost;
  pack?: OpenIntegrationPackV2;
  runCommand?: StackCommandRunner;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface StackAddResult {
  app: string;
  overlayPath: string;
  envPath: string;
  allowedPrivateHost: string;
  hostPort: number;
  baseUrl: string;
  composeYaml: string;
  envKeys: string[];
  dryRun: boolean;
  started: boolean;
  installedPack: boolean;
  installNote?: string;
}

export interface StackRemoveOptions {
  deployDir?: string;
  composeProject?: string;
  pgPort?: number;
  purgeDb?: boolean;
  dryRun?: boolean;
  skipDown?: boolean;
  pack?: OpenIntegrationPackV2;
  runCommand?: StackCommandRunner;
}

export interface StackRemoveResult {
  app: string;
  overlayPath: string;
  envPath: string;
  removedOverlay: boolean;
  removedEnv: boolean;
  removedAllowedPrivateHost: string | null;
  purgedDb: boolean;
  dryRun: boolean;
}

export const defaultStackCommandRunner: StackCommandRunner = (
  command,
  args,
  options = {},
) =>
  new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(command, [...args], {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      rejectPromise(err);
    });
    child.on("close", (code) => {
      if (code === 0) {
        resolvePromise({ stdout, stderr });
      } else {
        const detail = (stderr || stdout).trim();
        rejectPromise(
          new Error(
            `${command} ${args.join(" ")} exited with code ${code ?? "null"}${detail ? `: ${detail}` : ""}`,
          ),
        );
      }
    });
    if (options.stdin !== undefined) {
      child.stdin.write(options.stdin, "utf8");
    }
    child.stdin.end();
  });

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms);
  });
}

/**
 * Resolves the `deploy/` directory even when invoked through `pnpm --filter @owneverything/web`
 * (where `process.cwd()` is `apps/web` and `INIT_CWD` is the repository root).
 */
export function resolveDeployDir(explicitDir?: string): string {
  const baseCwd = process.env["INIT_CWD"] || process.cwd();
  if (explicitDir) {
    return resolve(baseCwd, explicitDir);
  }
  const fromInit = resolve(baseCwd, "deploy");
  if (existsSync(join(fromInit, "docker-compose.yml"))) {
    return fromInit;
  }
  let dir = process.cwd();
  for (let i = 0; i < 6; i++) {
    const candidate = join(dir, "deploy");
    if (existsSync(join(candidate, "docker-compose.yml"))) {
      return candidate;
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return fromInit;
}

/**
 * Validates that a pack declares a digest-pinned, license-safe Class A `deploy` blueprint.
 */
export function validateDeployBlueprint(
  pack: Pick<OpenIntegrationPackV2, "id" | "deploy">,
): ExternalAppDeployBlueprintType {
  if (!APP_SLUG_RE.test(pack.id)) {
    throw new Error(`Invalid companion app slug "${pack.id}"`);
  }
  if (!pack.deploy) {
    throw new Error(
      `Integration pack "${pack.id}" does not declare a Class A deploy blueprint`,
    );
  }
  const raw = pack.deploy as Record<string, unknown>;
  const license = raw["licenseSpdx"];
  if (typeof license !== "string" || !ALLOWED_LICENSE_SET.has(license)) {
    throw new Error(
      `Deploy blueprint for "${pack.id}" has disallowed SPDX license "${String(license)}". Allowed licenses: ${ALLOWED_DEPLOY_LICENSES.join(", ")}`,
    );
  }
  const image = raw["image"];
  if (typeof image !== "string" || !DIGEST_PIN_RE.test(image)) {
    throw new Error(
      `Deploy blueprint for "${pack.id}" must pin its container image by sha256 digest (expected "<image>@sha256:<64-hex>")`,
    );
  }
  const parsed = ExternalAppDeployBlueprint.parse(pack.deploy);
  if (parsed.postgres) {
    if (!PG_IDENT_RE.test(parsed.postgres.database)) {
      throw new Error(
        `Invalid Postgres database identifier "${parsed.postgres.database}"`,
      );
    }
    if (!PG_IDENT_RE.test(parsed.postgres.role)) {
      throw new Error(
        `Invalid Postgres role identifier "${parsed.postgres.role}"`,
      );
    }
  }
  return parsed;
}

export function extractDigestPrefix(image: string): string {
  const idx = image.indexOf("@sha256:");
  if (idx === -1) return "unpinned";
  return image.slice(idx + 1, idx + 1 + "sha256:".length + 12);
}

export function defaultHostPortForApp(
  app: string,
  containerPort: number,
): number {
  return DEFAULT_HOST_PORTS[app] ?? (containerPort === 3000 ? 3010 : containerPort);
}

export function formatCompanionHeader(
  app: string,
  deploy: ExternalAppDeployBlueprintType,
): string {
  const parts = [`app=${app}`];
  if (deploy.postgres) {
    parts.push(`database=${deploy.postgres.database}`);
    parts.push(`role=${deploy.postgres.role}`);
  }
  parts.push(`port=${deploy.port}`);
  return `# owneverything-companion: ${parts.join(" ")}`;
}

export function parseCompanionHeader(
  yamlContent: string,
): CompanionOverlayMetadata | null {
  const match = COMPANION_HEADER_RE.exec(yamlContent);
  if (!match?.[1]) return null;
  const meta: Partial<CompanionOverlayMetadata> = {};
  for (const token of match[1].trim().split(/\s+/)) {
    const eqIdx = token.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = token.slice(0, eqIdx);
    const val = token.slice(eqIdx + 1);
    if (key === "app" && val) meta.app = val;
    else if (key === "database" && val) meta.database = val;
    else if (key === "role" && val) meta.role = val;
    else if (key === "port" && /^\d+$/.test(val)) meta.port = Number(val);
  }
  if (!meta.app) return null;
  return meta as CompanionOverlayMetadata;
}

/**
 * Generates the standalone Docker Compose overlay YAML for a companion app.
 * Secrets are never embedded in YAML; they live strictly in `./<app>.env` (mode 0600).
 */
export function renderCompanionComposeYaml(
  pack: Pick<OpenIntegrationPackV2, "id" | "name" | "deploy">,
  options: { hostPort?: number } = {},
): string {
  const deploy = validateDeployBlueprint(pack);
  const app = pack.id;
  const hostPort = options.hostPort ?? defaultHostPortForApp(app, deploy.port);
  const portEnvVar = `OWNEVERYTHING_${app.toUpperCase().replace(/-/g, "_")}_PORT`;
  const header = formatCompanionHeader(app, deploy);

  const lines: string[] = [
    header,
    `# Generated by \`pnpm stack add ${app}\`. Secrets live in ./compose.apps/${app}.env (gitignored, mode 0600).`,
    "services:",
    `  ${app}:`,
    `    image: ${deploy.image}`,
    "    env_file:",
    `      - ./compose.apps/${app}.env`,
    "    ports:",
    `      - "127.0.0.1:\${${portEnvVar}:-${hostPort}}:${deploy.port}"`,
    "    labels:",
    `      org.owneverything.companion: "true"`,
    `      org.owneverything.app: "${app}"`,
    `      org.owneverything.license: "${deploy.licenseSpdx}"`,
    `      org.owneverything.runtime-class: "${deploy.runtimeClass}"`,
    "    restart: unless-stopped",
  ];

  if (deploy.postgres) {
    lines.push(
      "    depends_on:",
      "      postgres:",
      "        condition: service_healthy",
    );
  }

  return `${lines.join("\n")}\n`;
}

/** Parses simple `KEY=VALUE` lines from a dotenv file. */
export function parseDotEnv(content: string): Record<string, string> {
  const parsed: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

function generateCompanionSecrets(
  existing: Record<string, string>,
  hostPort: number,
): CompanionSecrets {
  const pick = (key: keyof CompanionSecrets, bytes: number): string => {
    const prev = existing[key]?.trim();
    return prev && prev.length >= 16 ? prev : randomBytes(bytes).toString("hex");
  };
  return {
    COMPANION_DB_PASSWORD: pick("COMPANION_DB_PASSWORD", 24),
    COMPANION_APP_SECRET: pick("COMPANION_APP_SECRET", 32),
    COMPANION_ENCRYPTION_KEY: pick("COMPANION_ENCRYPTION_KEY", 32),
    COMPANION_ENCRYPTION_KEY_SECONDARY: pick(
      "COMPANION_ENCRYPTION_KEY_SECONDARY",
      32,
    ),
    COMPANION_CRON_SECRET: pick("COMPANION_CRON_SECRET", 24),
    COMPANION_WEBHOOK_SECRET: pick("COMPANION_WEBHOOK_SECRET", 32),
    COMPANION_PUBLIC_URL:
      existing["COMPANION_PUBLIC_URL"]?.trim() || `http://127.0.0.1:${hostPort}`,
  };
}

function resolveEnvTemplate(
  template: string,
  vars: Readonly<Record<string, string>>,
): string {
  return template.replace(/\$\{([A-Z0-9_]+)\}/g, (_match, key: string) => {
    return vars[key] ?? "";
  });
}

function isDatabaseUrlEnvVar(envVar: string): boolean {
  return /(?:^|_)(?:URL|URI|DSN)$/.test(envVar);
}

function formatEnvValue(value: string): string {
  if (/[\s#"'`$]/.test(value)) {
    return JSON.stringify(value);
  }
  return value;
}

export function buildCompanionEnv(
  pack: Pick<OpenIntegrationPackV2, "id" | "deploy">,
  options: {
    existingEnv?: Record<string, string>;
    hostPort?: number;
  } = {},
): {
  secrets: CompanionSecrets;
  envMap: Record<string, string>;
  envFileContent: string;
} {
  const deploy = validateDeployBlueprint(pack);
  const existing = options.existingEnv ?? {};
  const hostPort =
    options.hostPort ?? defaultHostPortForApp(pack.id, deploy.port);
  const secrets = generateCompanionSecrets(existing, hostPort);

  const companionDatabaseUrl = deploy.postgres
    ? `postgres://${deploy.postgres.role}:${secrets.COMPANION_DB_PASSWORD}@postgres:5432/${deploy.postgres.database}`
    : "";

  const templateVars: Record<string, string> = {
    ...secrets,
    COMPANION_DATABASE_URL: companionDatabaseUrl,
  };

  const envMap: Record<string, string> = {
    COMPANION_DB_PASSWORD: secrets.COMPANION_DB_PASSWORD,
    COMPANION_APP_SECRET: secrets.COMPANION_APP_SECRET,
    COMPANION_ENCRYPTION_KEY: secrets.COMPANION_ENCRYPTION_KEY,
    COMPANION_ENCRYPTION_KEY_SECONDARY:
      secrets.COMPANION_ENCRYPTION_KEY_SECONDARY,
    COMPANION_CRON_SECRET: secrets.COMPANION_CRON_SECRET,
    COMPANION_WEBHOOK_SECRET: secrets.COMPANION_WEBHOOK_SECRET,
    COMPANION_PUBLIC_URL: secrets.COMPANION_PUBLIC_URL,
  };

  if (deploy.postgres) {
    envMap["COMPANION_DATABASE_URL"] = companionDatabaseUrl;
    envMap[deploy.postgres.envVar] = isDatabaseUrlEnvVar(deploy.postgres.envVar)
      ? companionDatabaseUrl
      : deploy.postgres.database;
  }

  for (const [key, template] of Object.entries(deploy.env ?? {})) {
    envMap[key] = resolveEnvTemplate(template, templateVars);
  }

  const lines = [
    `# Generated by \`pnpm stack add ${pack.id}\`. Keep mode 0600 and never commit.`,
    ...Object.entries(envMap).map(([k, v]) => `${k}=${formatEnvValue(v)}`),
  ];

  return {
    secrets,
    envMap,
    envFileContent: `${lines.join("\n")}\n`,
  };
}

/**
 * Idempotently appends `hostPort` (e.g. `listmonk:9000`) to
 * `OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS` inside `deploy/.env` without
 * clobbering existing entries or unrelated settings.
 */
export function mergeAllowedPrivateHostsEnv(
  envContent: string,
  hostPort: string,
): string {
  const normalizedTarget = hostPort.trim().toLowerCase();
  const hadTrailingNewline = envContent.endsWith("\n") || envContent.length === 0;
  const lines = envContent.length === 0 ? [] : envContent.split(/\r?\n/);
  if (envContent.endsWith("\n") && lines[lines.length - 1] === "") {
    lines.pop();
  }

  let updated = false;
  const nextLines = lines.map((line) => {
    const match = /^(\s*)OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS\s*=(.*)$/.exec(
      line,
    );
    if (!match) return line;
    updated = true;
    const indent = match[1] ?? "";
    let rawValue = (match[2] ?? "").trim();
    if (
      (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2)
    ) {
      rawValue = rawValue.slice(1, -1);
    }
    const existing = rawValue
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    const seen = new Set(existing.map((entry) => entry.toLowerCase()));
    if (!seen.has(normalizedTarget)) {
      existing.push(normalizedTarget);
    }
    return `${indent}OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS=${existing.join(",")}`;
  });

  if (!updated) {
    nextLines.push(`OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS=${normalizedTarget}`);
  }

  return `${nextLines.join("\n")}${hadTrailingNewline ? "\n" : ""}`;
}

/**
 * Removes `hostPort` (e.g. `listmonk:9000`) from
 * `OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS` inside `deploy/.env`, preserving
 * all other entries and unrelated settings.
 */
export function removeAllowedPrivateHostsEnv(
  envContent: string,
  hostPort: string,
): string {
  const normalizedTarget = hostPort.trim().toLowerCase();
  if (envContent.length === 0) return "";
  const hadTrailingNewline = envContent.endsWith("\n");
  const lines = envContent.split(/\r?\n/);
  if (hadTrailingNewline && lines[lines.length - 1] === "") {
    lines.pop();
  }

  const nextLines: string[] = [];
  for (const line of lines) {
    const match = /^(\s*)OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS\s*=(.*)$/.exec(
      line,
    );
    if (!match) {
      nextLines.push(line);
      continue;
    }
    const indent = match[1] ?? "";
    let rawValue = (match[2] ?? "").trim();
    if (
      (rawValue.startsWith('"') && rawValue.endsWith('"') && rawValue.length >= 2) ||
      (rawValue.startsWith("'") && rawValue.endsWith("'") && rawValue.length >= 2)
    ) {
      rawValue = rawValue.slice(1, -1);
    }
    const remaining = rawValue
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry.length > 0 && entry.toLowerCase() !== normalizedTarget);
    if (remaining.length > 0) {
      nextLines.push(
        `${indent}OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS=${remaining.join(",")}`,
      );
    }
  }

  if (nextLines.length === 0) return "";
  return `${nextLines.join("\n")}${hadTrailingNewline ? "\n" : ""}`;
}

async function readFileIfExists(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    throw err;
  }
}

function escapeSqlLiteral(value: string): string {
  return value.replace(/'/g, "''");
}

function buildProvisionPostgresSql(
  database: string,
  role: string,
  password: string,
): string {
  if (!PG_IDENT_RE.test(database) || !PG_IDENT_RE.test(role)) {
    throw new Error("Invalid Postgres database or role identifier");
  }
  const escapedPassword = escapeSqlLiteral(password);
  return [
    "DO $$",
    "BEGIN",
    `  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN`,
    `    CREATE ROLE "${role}" LOGIN PASSWORD '${escapedPassword}';`,
    "  ELSE",
    `    ALTER ROLE "${role}" WITH LOGIN PASSWORD '${escapedPassword}';`,
    "  END IF;",
    "END",
    "$$;",
    `SELECT 'CREATE DATABASE "${database}" OWNER "${role}"' WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = '${database}')\\gexec`,
    `GRANT ALL PRIVILEGES ON DATABASE "${database}" TO "${role}";`,
    "",
  ].join("\n");
}

function buildDropPostgresSql(database: string, role: string): string {
  if (!PG_IDENT_RE.test(database) || !PG_IDENT_RE.test(role)) {
    throw new Error("Invalid Postgres database or role identifier");
  }
  return [
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${database}' AND pid <> pg_backend_pid();`,
    `DROP DATABASE IF EXISTS "${database}";`,
    `DROP ROLE IF EXISTS "${role}";`,
    "",
  ].join("\n");
}

function buildComposeBaseArgs(
  deployDir: string,
  overlayPath: string | null,
  composeProject?: string,
): string[] {
  const args = ["compose"];
  if (composeProject) {
    args.push("-p", composeProject);
  }
  args.push("-f", join(deployDir, "docker-compose.yml"));
  if (overlayPath) {
    args.push("-f", overlayPath);
  }
  return args;
}

function buildComposeEnv(
  app: string,
  options: { pgPort?: number | undefined; hostPort?: number | undefined },
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  if (options.pgPort !== undefined) {
    env["OWNEVERYTHING_PG_PORT"] = String(options.pgPort);
  }
  if (options.hostPort !== undefined) {
    const portEnvVar = `OWNEVERYTHING_${app.toUpperCase().replace(/-/g, "_")}_PORT`;
    env[portEnvVar] = String(options.hostPort);
  }
  return env;
}

async function pollHealthEndpoint(
  url: string,
  options: {
    timeoutMs: number;
    fetchFn: typeof fetch;
    sleepFn: (ms: number) => Promise<void>;
  },
): Promise<void> {
  const deadline = Date.now() + options.timeoutMs;
  let lastError = "no response";
  while (Date.now() < deadline) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3_000);
      try {
        const res = await options.fetchFn(url, {
          method: "GET",
          signal: controller.signal,
          redirect: "manual",
        });
        if (res.status >= 200 && res.status < 300) {
          return;
        }
        lastError = `HTTP ${res.status}`;
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
    await options.sleepFn(1_000);
  }
  throw new Error(
    `Timed out waiting for companion health check at ${url} after ${options.timeoutMs}ms (last error: ${lastError})`,
  );
}

function buildInitialPackCredentials(
  pack: OpenIntegrationPackV2,
  secrets: CompanionSecrets,
  envMap: Readonly<Record<string, string>>,
): {
  config: Record<string, WorkspaceAppConfigValue>;
  secrets: Record<string, string>;
} {
  const config: Record<string, WorkspaceAppConfigValue> = {};
  const secretValues: Record<string, string> = {};
  const fieldByKey = new Map(
    pack.connection.fields.map((field) => [field.key, field]),
  );

  const usernameField = fieldByKey.get("username");
  if (usernameField && usernameField.type === "string") {
    const adminUser = envMap["LISTMONK_ADMIN_USER"] || "admin";
    config["username"] = adminUser;
  }

  const apiTokenField = fieldByKey.get("apiToken");
  if (
    apiTokenField &&
    apiTokenField.type === "secret" &&
    pack.connection.kind === "basic"
  ) {
    secretValues["apiToken"] = secrets.COMPANION_APP_SECRET;
  }

  const webhookSecretField = fieldByKey.get("webhookSecret");
  if (webhookSecretField && webhookSecretField.type === "secret") {
    secretValues["webhookSecret"] = secrets.COMPANION_WEBHOOK_SECRET;
  }

  return { config, secrets: secretValues };
}

async function autoInstallCompanionPack(options: {
  host: ServerHost;
  databaseUrl: string;
  organizationId: string;
  pack: OpenIntegrationPackV2;
  baseUrl: string;
  secrets: CompanionSecrets;
  envMap: Readonly<Record<string, string>>;
}): Promise<{ installed: boolean; note: string }> {
  const platform = createPlatform(options.databaseUrl, options.host.plugins);
  try {
    const service = platform.ports.get(ExternalAppPort);
    if (!service) {
      return {
        installed: false,
        note: "remote-plugins module is not registered in this host composition; install the pack manually from /catalog.",
      };
    }

    let owners: { id: string; name: string }[];
    try {
      owners = await workspaceMembersWithRole(
        platform.db,
        options.organizationId,
        ["owner"],
      );
    } catch {
      return {
        installed: false,
        note: "Workspace database is not migrated yet; run OwnEverything migrations and first-owner setup, then re-run or install from /catalog.",
      };
    }

    const owner = owners[0];
    if (!owner) {
      return {
        installed: false,
        note: `No workspace owner found for organization "${options.organizationId}". Complete first-owner setup and re-run \`pnpm stack add ${options.pack.id}\` to wire the pack.`,
      };
    }

    const creds = buildInitialPackCredentials(
      options.pack,
      options.secrets,
      options.envMap,
    );

    await platform.db.transaction(async (tx) => {
      await setWorkspaceAppEnabled(
        tx,
        options.organizationId,
        "remote-plugins",
        true,
      );
      const ctx: ExternalAppActionContext = {
        organizationId: options.organizationId,
        actor: { kind: "user", id: owner.id },
        permissions: options.host.rolePermissions.owner,
        tx,
      };
      const existing = (await service.list(ctx)).find(
        (app) => app.slug === options.pack.id,
      );
      if (existing) {
        await service.configure(ctx, {
          id: existing.id,
          expectedVersion: existing.rowVersion,
          baseUrl: options.baseUrl,
          trustTier: "curated",
          ...(Object.keys(creds.config).length > 0
            ? { config: creds.config }
            : {}),
          ...(Object.keys(creds.secrets).length > 0
            ? { secrets: creds.secrets }
            : {}),
        });
        if (!existing.enabled) {
          await service.enable(ctx, { id: existing.id });
        }
      } else {
        await service.install(ctx, {
          manifest: options.pack,
          enabled: true,
          baseUrl: options.baseUrl,
          trustTier: "curated",
          ...(Object.keys(creds.config).length > 0
            ? { config: creds.config }
            : {}),
          ...(Object.keys(creds.secrets).length > 0
            ? { secrets: creds.secrets }
            : {}),
        });
      }
    });

    return {
      installed: true,
      note: `Installed and enabled curated pack "${options.pack.id}" at ${options.baseUrl} for organization "${options.organizationId}".`,
    };
  } finally {
    await platform.close();
  }
}

/** Lists all curated integration packs that declare a Class A `deploy` blueprint. */
export function listDeployablePacks(
  options: { deployDir?: string } = {},
): StackListEntry[] {
  const deployDir = resolveDeployDir(options.deployDir);
  const appsDir = join(deployDir, "compose.apps");
  const entries: StackListEntry[] = [];

  for (const pack of Object.values(BUNDLED_INTEGRATION_PACKS)) {
    if (!pack.deploy) continue;
    const deploy = validateDeployBlueprint(pack);
    const overlayPath = join(appsDir, `${pack.id}.yml`);
    entries.push({
      slug: pack.id,
      name: pack.name,
      licenseSpdx: deploy.licenseSpdx,
      runtimeClass: deploy.runtimeClass,
      image: deploy.image,
      digestPrefix: extractDigestPrefix(deploy.image),
      port: deploy.port,
      healthPath: deploy.healthPath,
      database: deploy.postgres?.database ?? null,
      role: deploy.postgres?.role ?? null,
      installed: existsSync(overlayPath),
      overlayPath,
    });
  }

  return entries.sort((a, b) => a.slug.localeCompare(b.slug));
}

/**
 * Generates companion compose overlay + secrets, updates
 * `OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS`, provisions Postgres role/database,
 * runs bootstrap, starts the companion container, polls health, and optionally
 * wires the `app.json` v2 pack into OwnEverything.
 */
export async function stackAdd(
  appSlug: string,
  options: StackAddOptions = {},
): Promise<StackAddResult> {
  const pack = options.pack ?? getBundledIntegrationPack(appSlug);
  if (!pack) {
    throw new Error(
      `Unknown curated integration pack "${appSlug}". Run \`pnpm stack list\` to see deployable apps.`,
    );
  }
  const deploy = validateDeployBlueprint(pack);
  const deployDir = resolveDeployDir(options.deployDir);
  const appsDir = join(deployDir, "compose.apps");
  const overlayPath = join(appsDir, `${pack.id}.yml`);
  const envPath = join(appsDir, `${pack.id}.env`);
  const deployEnvPath = join(deployDir, ".env");

  const hostPort =
    options.hostPort ?? defaultHostPortForApp(pack.id, deploy.port);
  const allowedPrivateHost = `${pack.id}:${deploy.port}`;
  const baseUrl = `http://${pack.id}:${deploy.port}`;

  const existingCompanionEnvRaw = await readFileIfExists(envPath);
  const existingCompanionEnv = existingCompanionEnvRaw
    ? parseDotEnv(existingCompanionEnvRaw)
    : {};

  const composeYaml = renderCompanionComposeYaml(pack, { hostPort });
  const { secrets, envMap, envFileContent } = buildCompanionEnv(pack, {
    existingEnv: existingCompanionEnv,
    hostPort,
  });

  if (options.dryRun) {
    return {
      app: pack.id,
      overlayPath,
      envPath,
      allowedPrivateHost,
      hostPort,
      baseUrl,
      composeYaml,
      envKeys: Object.keys(envMap),
      dryRun: true,
      started: false,
      installedPack: false,
    };
  }

  await mkdir(appsDir, { recursive: true });
  await writeFile(overlayPath, composeYaml, { encoding: "utf8", mode: 0o644 });
  await writeFile(envPath, envFileContent, { encoding: "utf8", mode: 0o600 });
  await chmod(envPath, 0o600);

  const existingDeployEnv = (await readFileIfExists(deployEnvPath)) ?? "";
  const nextDeployEnv = mergeAllowedPrivateHostsEnv(
    existingDeployEnv,
    allowedPrivateHost,
  );
  await writeFile(deployEnvPath, nextDeployEnv, {
    encoding: "utf8",
    mode: 0o600,
  });

  let started = false;
  if (!options.skipUp) {
    const runCommand = options.runCommand ?? defaultStackCommandRunner;
    const fetchFn = options.fetchFn ?? fetch;
    const sleepFn = options.sleepFn ?? defaultSleep;
    const composeArgs = buildComposeBaseArgs(
      deployDir,
      overlayPath,
      options.composeProject,
    );
    const composeEnv = buildComposeEnv(pack.id, {
      pgPort: options.pgPort,
      hostPort,
    });

    await runCommand("docker", [...composeArgs, "up", "-d", "--wait", "postgres"], {
      cwd: deployDir,
      env: composeEnv,
    });

    if (deploy.postgres) {
      const sql = buildProvisionPostgresSql(
        deploy.postgres.database,
        deploy.postgres.role,
        secrets.COMPANION_DB_PASSWORD,
      );
      await runCommand(
        "docker",
        [
          ...composeArgs,
          "exec",
          "-T",
          "postgres",
          "psql",
          "-v",
          "ON_ERROR_STOP=1",
          "-U",
          "owneverything",
          "-d",
          "owneverything",
        ],
        {
          cwd: deployDir,
          env: composeEnv,
          stdin: sql,
        },
      );
    }

    if (deploy.bootstrap?.kind === "command" && deploy.bootstrap.command) {
      await runCommand(
        "docker",
        [
          ...composeArgs,
          "run",
          "--rm",
          "--no-deps",
          pack.id,
          ...deploy.bootstrap.command,
        ],
        {
          cwd: deployDir,
          env: composeEnv,
        },
      );
    }

    await runCommand("docker", [...composeArgs, "up", "-d", pack.id], {
      cwd: deployDir,
      env: composeEnv,
    });

    const healthUrl = `http://127.0.0.1:${hostPort}${deploy.healthPath}`;
    await pollHealthEndpoint(healthUrl, {
      timeoutMs: options.healthTimeoutMs ?? 80_000,
      fetchFn,
      sleepFn,
    });

    if (deploy.bootstrap?.kind === "http" && deploy.bootstrap.path) {
      const bootstrapUrl = `http://127.0.0.1:${hostPort}${deploy.bootstrap.path}`;
      const res = await fetchFn(bootstrapUrl, {
        method: deploy.bootstrap.method ?? "POST",
      });
      if (!res.ok) {
        throw new Error(
          `HTTP bootstrap ${bootstrapUrl} failed with status ${res.status}`,
        );
      }
    }

    started = true;
  }

  let installedPack = false;
  let installNote: string | undefined;
  const databaseUrl = options.databaseUrl ?? process.env["DATABASE_URL"];
  if (!options.skipInstall && databaseUrl && options.host) {
    const organizationId =
      options.organizationId ??
      process.env["OWNEVERYTHING_ORGANIZATION_ID"] ??
      "local";
    const result = await autoInstallCompanionPack({
      host: options.host,
      databaseUrl,
      organizationId,
      pack,
      baseUrl,
      secrets,
      envMap,
    });
    installedPack = result.installed;
    installNote = result.note;
  }

  return {
    app: pack.id,
    overlayPath,
    envPath,
    allowedPrivateHost,
    hostPort,
    baseUrl,
    composeYaml,
    envKeys: Object.keys(envMap),
    dryRun: false,
    started,
    installedPack,
    ...(installNote ? { installNote } : {}),
  };
}

/**
 * Stops and removes a companion service overlay, cleans up
 * `OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS`, and preserves its Postgres database
 * unless `--purge-db` is passed.
 */
export async function stackRemove(
  appSlug: string,
  options: StackRemoveOptions = {},
): Promise<StackRemoveResult> {
  if (!APP_SLUG_RE.test(appSlug)) {
    throw new Error(`Invalid companion app slug "${appSlug}"`);
  }
  const deployDir = resolveDeployDir(options.deployDir);
  const appsDir = join(deployDir, "compose.apps");
  const overlayPath = join(appsDir, `${appSlug}.yml`);
  const envPath = join(appsDir, `${appSlug}.env`);
  const deployEnvPath = join(deployDir, ".env");

  const overlayContent = await readFileIfExists(overlayPath);
  const headerMeta = overlayContent ? parseCompanionHeader(overlayContent) : null;
  const pack = options.pack ?? getBundledIntegrationPack(appSlug);
  const port = headerMeta?.port ?? pack?.deploy?.port;
  const database = headerMeta?.database ?? pack?.deploy?.postgres?.database;
  const role = headerMeta?.role ?? pack?.deploy?.postgres?.role;
  const hostPortEntry = port !== undefined ? `${appSlug}:${port}` : null;

  if (options.dryRun) {
    return {
      app: appSlug,
      overlayPath,
      envPath,
      removedOverlay: overlayContent !== null,
      removedEnv: Boolean(options.purgeDb && existsSync(envPath)),
      removedAllowedPrivateHost: hostPortEntry,
      purgedDb: Boolean(options.purgeDb && database && role),
      dryRun: true,
    };
  }

  const runCommand = options.runCommand ?? defaultStackCommandRunner;
  const composeEnv = buildComposeEnv(appSlug, { pgPort: options.pgPort });

  if (!options.skipDown && overlayContent !== null) {
    const composeArgs = buildComposeBaseArgs(
      deployDir,
      overlayPath,
      options.composeProject,
    );
    await runCommand("docker", [...composeArgs, "rm", "-s", "-f", appSlug], {
      cwd: deployDir,
      env: composeEnv,
    });
  }

  let purgedDb = false;
  if (options.purgeDb && database && role) {
    const composeArgs = buildComposeBaseArgs(
      deployDir,
      null,
      options.composeProject,
    );
    const dropSql = buildDropPostgresSql(database, role);
    await runCommand(
      "docker",
      [
        ...composeArgs,
        "exec",
        "-T",
        "postgres",
        "psql",
        "-v",
        "ON_ERROR_STOP=1",
        "-U",
        "owneverything",
        "-d",
        "owneverything",
      ],
      {
        cwd: deployDir,
        env: composeEnv,
        stdin: dropSql,
      },
    );
    purgedDb = true;
  }

  let removedOverlay = false;
  if (overlayContent !== null) {
    await unlink(overlayPath);
    removedOverlay = true;
  }

  let removedEnv = false;
  if (options.purgeDb && existsSync(envPath)) {
    await unlink(envPath);
    removedEnv = true;
  }

  if (hostPortEntry) {
    const existingDeployEnv = await readFileIfExists(deployEnvPath);
    if (existingDeployEnv !== null) {
      const nextDeployEnv = removeAllowedPrivateHostsEnv(
        existingDeployEnv,
        hostPortEntry,
      );
      if (nextDeployEnv !== existingDeployEnv) {
        await writeFile(deployEnvPath, nextDeployEnv, {
          encoding: "utf8",
          mode: 0o600,
        });
      }
    }
  }

  return {
    app: appSlug,
    overlayPath,
    envPath,
    removedOverlay,
    removedEnv,
    removedAllowedPrivateHost: hostPortEntry,
    purgedDb,
    dryRun: false,
  };
}

interface ParsedCliArgs {
  command?: string;
  app?: string;
  deployDir?: string;
  composeProject?: string;
  pgPort?: number;
  hostPort?: number;
  dryRun: boolean;
  skipUp: boolean;
  skipInstall: boolean;
  skipDown: boolean;
  purgeDb: boolean;
  json: boolean;
}

function parsePortFlag(flag: string, raw: string | undefined): number {
  if (!raw || !/^\d+$/.test(raw)) {
    throw new Error(`Invalid port value for ${flag}: "${raw ?? ""}"`);
  }
  const num = Number(raw);
  if (!Number.isInteger(num) || num < 1 || num > 65535) {
    throw new Error(`Port for ${flag} must be between 1 and 65535`);
  }
  return num;
}

export function parseStackCliArgs(args: readonly string[]): ParsedCliArgs {
  const parsed: ParsedCliArgs = {
    dryRun: false,
    skipUp: false,
    skipInstall: false,
    skipDown: false,
    purgeDb: false,
    json: false,
  };
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--dry-run") {
      parsed.dryRun = true;
    } else if (arg === "--skip-up") {
      parsed.skipUp = true;
    } else if (arg === "--skip-install") {
      parsed.skipInstall = true;
    } else if (arg === "--skip-down") {
      parsed.skipDown = true;
    } else if (arg === "--purge-db") {
      parsed.purgeDb = true;
    } else if (arg === "--json") {
      parsed.json = true;
    } else if (arg === "--deploy-dir") {
      const value = args[++i];
      if (!value) throw new Error("--deploy-dir requires a path");
      parsed.deployDir = value;
    } else if (arg === "--compose-project") {
      const value = args[++i];
      if (!value) throw new Error("--compose-project requires a project name");
      parsed.composeProject = value;
    } else if (arg === "--pg-port") {
      parsed.pgPort = parsePortFlag("--pg-port", args[++i]);
    } else if (arg === "--host-port") {
      parsed.hostPort = parsePortFlag("--host-port", args[++i]);
    } else if (arg.startsWith("-")) {
      throw new Error(`Unknown flag: ${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional[0] !== undefined) {
    parsed.command = positional[0];
  }
  if (positional[1] !== undefined) {
    parsed.app = positional[1];
  }
  return parsed;
}

const USAGE = [
  "Usage:",
  "  pnpm stack list [--deploy-dir <dir>] [--json]",
  "  pnpm stack add <app> [--dry-run] [--deploy-dir <dir>] [--compose-project <name>] [--pg-port <port>] [--host-port <port>] [--skip-up] [--skip-install]",
  "  pnpm stack remove <app> [--dry-run] [--deploy-dir <dir>] [--compose-project <name>] [--pg-port <port>] [--purge-db] [--skip-down]",
].join("\n");

export async function runStackCli(
  host?: ServerHost,
  args: readonly string[] = process.argv.slice(2),
): Promise<void> {
  const parsed = parseStackCliArgs(args);

  if (parsed.command === "list") {
    const entries = listDeployablePacks(
      parsed.deployDir !== undefined ? { deployDir: parsed.deployDir } : {},
    );
    if (parsed.json) {
      console.log(JSON.stringify(entries, null, 2));
      return;
    }
    const header =
      "SLUG         NAME         LICENSE        CLASS     DIGEST               STATUS";
    console.log(header);
    for (const entry of entries) {
      const line = [
        entry.slug.padEnd(12),
        entry.name.padEnd(12),
        entry.licenseSpdx.padEnd(14),
        entry.runtimeClass.padEnd(9),
        entry.digestPrefix.padEnd(20),
        entry.installed ? "installed" : "available",
      ].join(" ");
      console.log(line);
    }
    return;
  }

  if (parsed.command === "add") {
    if (!parsed.app) {
      throw new Error(`Missing <app> argument.\n${USAGE}`);
    }
    const addOptions: StackAddOptions = {
      dryRun: parsed.dryRun,
      skipUp: parsed.skipUp,
      skipInstall: parsed.skipInstall,
      ...(parsed.deployDir !== undefined ? { deployDir: parsed.deployDir } : {}),
      ...(parsed.composeProject !== undefined
        ? { composeProject: parsed.composeProject }
        : {}),
      ...(parsed.pgPort !== undefined ? { pgPort: parsed.pgPort } : {}),
      ...(parsed.hostPort !== undefined ? { hostPort: parsed.hostPort } : {}),
      ...(host !== undefined ? { host } : {}),
    };
    const result = await stackAdd(parsed.app, addOptions);
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    if (result.dryRun) {
      console.log(`Dry run for "${result.app}":`);
      console.log(`  Overlay: ${result.overlayPath}`);
      console.log(`  Secrets: ${result.envPath} (keys: ${result.envKeys.join(", ")})`);
      console.log(`  Allowlist: OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS += ${result.allowedPrivateHost}`);
      console.log("\n--- Generated compose overlay ---");
      console.log(result.composeYaml.trimEnd());
      return;
    }
    console.log(`Added companion stack "${result.app}":`);
    console.log(`  Overlay:   ${result.overlayPath}`);
    console.log(`  Env file:  ${result.envPath} (mode 0600)`);
    console.log(`  Allowlist: ${result.allowedPrivateHost} added to deploy/.env`);
    console.log(`  Local URL: http://127.0.0.1:${result.hostPort}`);
    console.log(`  Started:   ${result.started ? "yes (healthy)" : "skipped (--skip-up)"}`);
    if (result.installNote) {
      console.log(`  Pack:      ${result.installNote}`);
    }
    return;
  }

  if (parsed.command === "remove") {
    if (!parsed.app) {
      throw new Error(`Missing <app> argument.\n${USAGE}`);
    }
    const removeOptions: StackRemoveOptions = {
      purgeDb: parsed.purgeDb,
      dryRun: parsed.dryRun,
      skipDown: parsed.skipDown,
      ...(parsed.deployDir !== undefined ? { deployDir: parsed.deployDir } : {}),
      ...(parsed.composeProject !== undefined
        ? { composeProject: parsed.composeProject }
        : {}),
      ...(parsed.pgPort !== undefined ? { pgPort: parsed.pgPort } : {}),
    };
    const result = await stackRemove(parsed.app, removeOptions);
    if (parsed.json) {
      console.log(JSON.stringify(result, null, 2));
      return;
    }
    console.log(
      `${result.dryRun ? "[dry-run] Would remove" : "Removed"} companion stack "${result.app}":`,
    );
    console.log(`  Overlay removed: ${result.removedOverlay}`);
    console.log(`  Database purged: ${result.purgedDb}`);
    if (result.removedAllowedPrivateHost) {
      console.log(
        `  Allowlist:       ${result.removedAllowedPrivateHost} removed from deploy/.env`,
      );
    }
    return;
  }

  throw new Error(USAGE);
}
