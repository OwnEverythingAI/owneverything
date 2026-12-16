import { hkdfSync } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  ActionError,
  createDb,
  openSecret,
  openSecretRecord,
  parseEncryptionKey,
  sealSecret,
  sealSecretRecord,
  type Db,
  type DbExecutor,
} from "@owneverything/core";

export interface EncryptionKeyBundle {
  agentEncryptionKey?: string;
  appEncryptionKey?: string;
  connectionEncryptionKey?: string;
  inboxEncryptionKey?: string;
  opsEncryptionKey?: string;
  remotePluginsEncryptionKey?: string;
  authSecret?: string;
}

export interface RemapOrganizationOptions {
  sourceOrganizationId: string;
  targetOrganizationId: string;
  sourceKeys: EncryptionKeyBundle;
  targetKeys: EncryptionKeyBundle;
  /** Default true: clears auth_session, auth_verification, auth_rate_limit, and inbox_oauth_states. */
  clearEphemeralAuthState?: boolean;
  /** Default false: allow re-encrypting secrets in place when sourceOrganizationId === targetOrganizationId. */
  allowSameOrganization?: boolean;
}

export interface RemapOrganizationReport {
  sourceOrganizationId: string;
  targetOrganizationId: string;
  tablesUpdated: string[];
  rowsRemapped: Record<string, number>;
  secretsReencrypted: Record<string, number>;
}

const WORKSPACE_APPS_HKDF_INFO = "owneverything:workspace-apps:v1";
const WORKSPACE_CONNECTIONS_HKDF_INFO = "owneverything:workspace-connections:v1";
const INBOX_ENCRYPTION_HKDF_INFO = "owneverything:inbox:encryption-v1";

type OptionalKeyField =
  | "agentEncryptionKey"
  | "appEncryptionKey"
  | "connectionEncryptionKey"
  | "inboxEncryptionKey"
  | "opsEncryptionKey"
  | "remotePluginsEncryptionKey";

const OPTIONAL_KEY_LABELS: ReadonlyArray<[OptionalKeyField, string]> = [
  ["agentEncryptionKey", "Agent encryption"],
  ["appEncryptionKey", "App encryption"],
  ["connectionEncryptionKey", "Connection encryption"],
  ["inboxEncryptionKey", "Inbox encryption"],
  ["opsEncryptionKey", "Alert source encryption"],
  ["remotePluginsEncryptionKey", "External app encryption"],
];

const ENCRYPTED_COLUMN_PATTERN = /^(?:encrypted_.*|.*_encrypted)$/;

const KNOWN_ENCRYPTED_COLUMNS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["workspace_apps", new Set(["encrypted_secrets"])],
  ["workspace_connections", new Set(["encrypted_secrets"])],
  [
    "workspace_email_connections",
    new Set(["api_key_encrypted", "webhook_secret_encrypted"]),
  ],
  ["agents_connections", new Set(["encrypted_key"])],
  ["agents_profiles", new Set(["encrypted_webhook_secret"])],
  [
    "inbox_mailboxes",
    new Set(["credential", "webhook_secret_encrypted", "api_key_encrypted"]),
  ],
  ["inbox_oauth_states", new Set(["verifier"])],
  ["ops_sources", new Set(["encrypted_secret"])],
  ["remote_external_apps", new Set(["encrypted_secrets"])],
]);

function quotePgIdent(identifier: string): string {
  if (!identifier || identifier.includes("\0")) {
    throw new ActionError("INVALID_INPUT", "Invalid PostgreSQL identifier");
  }
  return `"${identifier.replaceAll('"', '""')}"`;
}

function deriveHkdfKey(ikm: Buffer, info: string): Buffer {
  return Buffer.from(
    hkdfSync(
      "sha256",
      ikm,
      Buffer.alloc(0),
      Buffer.from(info, "utf8"),
      32,
    ),
  );
}

function validateKeyBundle(bundle: EncryptionKeyBundle, role: string): void {
  for (const [field, label] of OPTIONAL_KEY_LABELS) {
    const value = bundle[field];
    if (value !== undefined) {
      parseEncryptionKey(value, `${role} ${label.toLowerCase()}`);
    }
  }
}

function resolveBundleKey(
  bundle: EncryptionKeyBundle,
  fields: readonly (keyof Omit<EncryptionKeyBundle, "authSecret">)[],
  hkdfInfo?: string,
  label = "Secret",
): Buffer {
  for (const field of fields) {
    const candidate = bundle[field]?.trim();
    if (candidate) {
      return parseEncryptionKey(candidate, `${label} encryption`);
    }
  }
  if (hkdfInfo && bundle.authSecret && bundle.authSecret.trim().length > 0) {
    return deriveHkdfKey(Buffer.from(bundle.authSecret, "utf8"), hkdfInfo);
  }
  throw new ActionError(
    "INVALID_INPUT",
    `${label} encryption key is not configured in key bundle`,
  );
}

function resolveInboxBundleKey(bundle: EncryptionKeyBundle): Buffer {
  const explicit = bundle.inboxEncryptionKey?.trim();
  if (explicit) {
    return parseEncryptionKey(explicit, "Inbox encryption");
  }
  const appKey = bundle.appEncryptionKey?.trim();
  if (appKey) {
    return deriveHkdfKey(
      parseEncryptionKey(appKey, "App encryption"),
      INBOX_ENCRYPTION_HKDF_INFO,
    );
  }
  const authSecret = bundle.authSecret?.trim();
  if (authSecret) {
    return deriveHkdfKey(
      Buffer.from(authSecret, "utf8"),
      INBOX_ENCRYPTION_HKDF_INFO,
    );
  }
  throw new ActionError(
    "INVALID_INPUT",
    "Inbox encryption key is not configured in key bundle",
  );
}

interface PendingSecretUpdate {
  table: string;
  pkColumn: string;
  pkValue: string;
  pkIsUuid: boolean;
  versionColumn?: string;
  expectedVersion?: number;
  updates: Record<string, string>;
}

function affectedRowCount(result: unknown): number {
  if (
    result &&
    typeof result === "object" &&
    "count" in result &&
    typeof (result as { count?: unknown }).count === "number"
  ) {
    return (result as { count: number }).count;
  }
  if (Array.isArray(result)) {
    return result.length;
  }
  return 0;
}

function assertSecretRecordEqual(
  expected: Record<string, string>,
  actual: Record<string, string>,
  table: string,
): void {
  const expectedKeys = Object.keys(expected).sort();
  const actualKeys = Object.keys(actual).sort();
  if (
    expectedKeys.length !== actualKeys.length ||
    expectedKeys.some((key, index) => key !== actualKeys[index] || expected[key] !== actual[key])
  ) {
    throw new Error(`Round-trip secret verification failed for ${table}`);
  }
}

function reencryptSecretRecord(
  sealed: string,
  sourceKey: Buffer,
  targetKey: Buffer,
  sourceAad: readonly (string | number)[],
  targetAad: readonly (string | number)[],
  table: string,
): string {
  const plaintext = openSecretRecord(
    sealed,
    sourceKey,
    sourceAad,
    `${table} secrets could not be decrypted`,
  );
  const reencrypted = sealSecretRecord(plaintext, targetKey, targetAad);
  const verified = openSecretRecord(
    reencrypted,
    targetKey,
    targetAad,
    `${table} re-encrypted secrets failed verification`,
  );
  assertSecretRecordEqual(plaintext, verified, table);
  return reencrypted;
}

function reencryptSecretValue(
  sealed: string,
  sourceKey: Buffer,
  targetKey: Buffer,
  sourceAad: readonly (string | number)[],
  targetAad: readonly (string | number)[],
  table: string,
  validateJsonObject = false,
): string {
  const plaintext = openSecret(
    sealed,
    sourceKey,
    sourceAad,
    `${table} secret could not be decrypted`,
  );
  if (validateJsonObject) {
    const parsed: unknown = JSON.parse(plaintext);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new ActionError("INVALID_INPUT", `${table} secret payload is invalid JSON`);
    }
  }
  const reencrypted = sealSecret(plaintext, targetKey, targetAad);
  const verified = openSecret(
    reencrypted,
    targetKey,
    targetAad,
    `${table} re-encrypted secret failed verification`,
  );
  if (verified !== plaintext) {
    throw new Error(`Round-trip secret verification failed for ${table}`);
  }
  return reencrypted;
}

async function remapInTransaction(
  tx: DbExecutor,
  options: RemapOrganizationOptions,
): Promise<RemapOrganizationReport> {
  const { sourceOrganizationId, targetOrganizationId, sourceKeys, targetKeys } = options;
  const clearEphemeralAuthState = options.clearEphemeralAuthState !== false;
  const sameOrganization =
    sourceOrganizationId === targetOrganizationId &&
    options.allowSameOrganization === true;

  // 1. Introspect all public BASE TABLEs and their columns.
  const schemaRows = await tx.execute(sql`
    SELECT c.table_name, c.column_name, c.data_type
    FROM information_schema.columns c
    JOIN information_schema.tables t
      ON t.table_schema = c.table_schema
     AND t.table_name = c.table_name
    WHERE c.table_schema = 'public'
      AND t.table_type = 'BASE TABLE'
    ORDER BY c.table_name, c.ordinal_position
  `);

  const tableColumns = new Map<string, Map<string, string>>();
  for (const row of schemaRows) {
    const tableName = String(row["table_name"]);
    const columnName = String(row["column_name"]);
    const dataType = String(row["data_type"]);
    let cols = tableColumns.get(tableName);
    if (!cols) {
      cols = new Map<string, string>();
      tableColumns.set(tableName, cols);
    }
    cols.set(columnName, dataType);
  }

  const hasCols = (table: string, required: readonly string[]): boolean => {
    const cols = tableColumns.get(table);
    return Boolean(cols && required.every((col) => cols.has(col)));
  };
  const isUuidCol = (table: string, col: string): boolean =>
    tableColumns.get(table)?.get(col) === "uuid";

  // Collect all public BASE TABLEs that have an `organization_id` column and
  // lock them in deterministic sorted order BEFORE reading any secret columns
  // so concurrent writers cannot insert/update ciphertexts under the old key
  // between SELECT ... FOR UPDATE and LOCK TABLE.
  const orgTables = [...tableColumns.entries()]
    .filter(([, cols]) => cols.has("organization_id"))
    .map(([tableName]) => tableName)
    .sort();

  for (const tableName of orgTables) {
    await tx.execute(
      sql.raw(
        `LOCK TABLE "public".${quotePgIdent(tableName)} IN SHARE ROW EXCLUSIVE MODE`,
      ),
    );
  }

  const assertTargetOrganizationEmpty = async () => {
    for (const tableName of orgTables) {
      const existing = await tx.execute(
        sql`SELECT 1 FROM "public".${sql.identifier(tableName)} WHERE "organization_id" = ${targetOrganizationId} LIMIT 1`,
      );
      if (existing.length > 0) {
        throw new ActionError(
          "CONFLICT",
          `Target organization "${targetOrganizationId}" already exists in "${tableName}"`,
        );
      }
    }
  };

  if (!sameOrganization) {
    await assertTargetOrganizationEmpty();
  }

  // 2. Pre-read & re-encrypt + round-trip verify all secret rows in memory BEFORE mutating organization_id.
  const pendingUpdates: PendingSecretUpdate[] = [];
  const secretsReencrypted: Record<string, number> = {};
  const recordSecretCount = (table: string, delta: number) => {
    if (delta > 0) {
      secretsReencrypted[table] = (secretsReencrypted[table] ?? 0) + delta;
    }
  };

  // 2a. workspace_apps
  if (hasCols("workspace_apps", ["organization_id", "app_id", "encrypted_secrets", "version"])) {
    const rows = await tx.execute(sql`
      SELECT "app_id", "encrypted_secrets", "version"
      FROM "public"."workspace_apps"
      WHERE "organization_id" = ${sourceOrganizationId}
        AND "encrypted_secrets" IS NOT NULL
      ORDER BY "app_id"
      FOR UPDATE
    `);
    if (rows.length > 0) {
      const srcKey = resolveBundleKey(sourceKeys, ["appEncryptionKey"], WORKSPACE_APPS_HKDF_INFO, "Source App");
      const dstKey = resolveBundleKey(targetKeys, ["appEncryptionKey"], WORKSPACE_APPS_HKDF_INFO, "Target App");
      for (const row of rows) {
        const appId = String(row["app_id"]);
        const version = Number(row["version"]);
        const reencrypted = reencryptSecretRecord(
          String(row["encrypted_secrets"]),
          srcKey,
          dstKey,
          [sourceOrganizationId, appId, version],
          [targetOrganizationId, appId, version],
          "workspace_apps",
        );
        pendingUpdates.push({
          table: "workspace_apps",
          pkColumn: "app_id",
          pkValue: appId,
          pkIsUuid: isUuidCol("workspace_apps", "app_id"),
          versionColumn: "version",
          expectedVersion: version,
          updates: { encrypted_secrets: reencrypted },
        });
        recordSecretCount("workspace_apps", 1);
      }
    }
  }

  // 2b. workspace_connections
  if (hasCols("workspace_connections", ["organization_id", "id", "encrypted_secrets", "secret_version"])) {
    const rows = await tx.execute(sql`
      SELECT "id", "encrypted_secrets", "secret_version"
      FROM "public"."workspace_connections"
      WHERE "organization_id" = ${sourceOrganizationId}
        AND "encrypted_secrets" IS NOT NULL
      ORDER BY "id"
      FOR UPDATE
    `);
    if (rows.length > 0) {
      const srcKey = resolveBundleKey(
        sourceKeys,
        ["connectionEncryptionKey", "appEncryptionKey"],
        WORKSPACE_CONNECTIONS_HKDF_INFO,
        "Source Connection",
      );
      const dstKey = resolveBundleKey(
        targetKeys,
        ["connectionEncryptionKey", "appEncryptionKey"],
        WORKSPACE_CONNECTIONS_HKDF_INFO,
        "Target Connection",
      );
      for (const row of rows) {
        const id = String(row["id"]);
        const secretVersion = Number(row["secret_version"]);
        const reencrypted = reencryptSecretRecord(
          String(row["encrypted_secrets"]),
          srcKey,
          dstKey,
          [sourceOrganizationId, id, secretVersion],
          [targetOrganizationId, id, secretVersion],
          "workspace_connections",
        );
        pendingUpdates.push({
          table: "workspace_connections",
          pkColumn: "id",
          pkValue: id,
          pkIsUuid: isUuidCol("workspace_connections", "id"),
          versionColumn: "secret_version",
          expectedVersion: secretVersion,
          updates: { encrypted_secrets: reencrypted },
        });
        recordSecretCount("workspace_connections", 1);
      }
    }
  }

  // 2b-2. workspace_email_connections (ADR 0089): the key and the signing
  // secret are sealed separately, each with its own associated data.
  if (
    hasCols("workspace_email_connections", [
      "organization_id",
      "id",
      "api_key_encrypted",
      "webhook_secret_encrypted",
      "webhook_secret_version",
      "version",
    ])
  ) {
    const rows = await tx.execute(sql`
      SELECT "id"::text AS "id", "api_key_encrypted", "webhook_secret_encrypted",
        "webhook_secret_version", "version"
      FROM "public"."workspace_email_connections"
      WHERE "organization_id" = ${sourceOrganizationId}
        AND ("api_key_encrypted" IS NOT NULL OR "webhook_secret_encrypted" IS NOT NULL)
      ORDER BY "id"
      FOR UPDATE
    `);
    if (rows.length > 0) {
      const srcKey = resolveBundleKey(
        sourceKeys,
        ["connectionEncryptionKey", "appEncryptionKey"],
        WORKSPACE_CONNECTIONS_HKDF_INFO,
        "Source Connection",
      );
      const dstKey = resolveBundleKey(
        targetKeys,
        ["connectionEncryptionKey", "appEncryptionKey"],
        WORKSPACE_CONNECTIONS_HKDF_INFO,
        "Target Connection",
      );
      for (const row of rows) {
        const id = String(row["id"]);
        const secretVersion = Number(row["webhook_secret_version"]);
        const updates: Record<string, string> = {};
        const apiKey = row["api_key_encrypted"];
        if (typeof apiKey === "string" && apiKey.length > 0) {
          updates["api_key_encrypted"] = reencryptSecretValue(
            apiKey,
            srcKey,
            dstKey,
            [sourceOrganizationId, id, "api-key"],
            [targetOrganizationId, id, "api-key"],
            "workspace_email_connections.api_key_encrypted",
          );
        }
        const webhookSecret = row["webhook_secret_encrypted"];
        if (typeof webhookSecret === "string" && webhookSecret.length > 0) {
          updates["webhook_secret_encrypted"] = reencryptSecretValue(
            webhookSecret,
            srcKey,
            dstKey,
            [sourceOrganizationId, id, secretVersion, "webhook-secret"],
            [targetOrganizationId, id, secretVersion, "webhook-secret"],
            "workspace_email_connections.webhook_secret_encrypted",
          );
        }
        const count = Object.keys(updates).length;
        if (count > 0) {
          pendingUpdates.push({
            table: "workspace_email_connections",
            pkColumn: "id",
            pkValue: id,
            pkIsUuid: isUuidCol("workspace_email_connections", "id"),
            versionColumn: "version",
            expectedVersion: Number(row["version"]),
            updates,
          });
          recordSecretCount("workspace_email_connections", count);
        }
      }
    }
  }

  // 2c. agents_connections
  if (hasCols("agents_connections", ["organization_id", "id", "encrypted_key", "version"])) {
    const rows = await tx.execute(sql`
      SELECT "id"::text AS "id", "encrypted_key", "version"
      FROM "public"."agents_connections"
      WHERE "organization_id" = ${sourceOrganizationId}
        AND "encrypted_key" IS NOT NULL
      ORDER BY "id"
      FOR UPDATE
    `);
    if (rows.length > 0) {
      const srcKey = resolveBundleKey(sourceKeys, ["agentEncryptionKey"], undefined, "Source Agent");
      const dstKey = resolveBundleKey(targetKeys, ["agentEncryptionKey"], undefined, "Target Agent");
      for (const row of rows) {
        const id = String(row["id"]);
        const version = Number(row["version"]);
        const reencrypted = reencryptSecretValue(
          String(row["encrypted_key"]),
          srcKey,
          dstKey,
          [sourceOrganizationId, id, version],
          [targetOrganizationId, id, version],
          "agents_connections",
        );
        pendingUpdates.push({
          table: "agents_connections",
          pkColumn: "id",
          pkValue: id,
          pkIsUuid: isUuidCol("agents_connections", "id"),
          versionColumn: "version",
          expectedVersion: version,
          updates: { encrypted_key: reencrypted },
        });
        recordSecretCount("agents_connections", 1);
      }
    }
  }

  // 2d. agents_profiles
  if (hasCols("agents_profiles", ["organization_id", "agent_id", "encrypted_webhook_secret", "version"])) {
    const rows = await tx.execute(sql`
      SELECT "agent_id", "encrypted_webhook_secret", "version"
      FROM "public"."agents_profiles"
      WHERE "organization_id" = ${sourceOrganizationId}
        AND "encrypted_webhook_secret" IS NOT NULL
      ORDER BY "agent_id"
      FOR UPDATE
    `);
    if (rows.length > 0) {
      const srcKey = resolveBundleKey(
        sourceKeys,
        ["agentEncryptionKey", "appEncryptionKey"],
        WORKSPACE_APPS_HKDF_INFO,
        "Source Agent Webhook",
      );
      const dstKey = resolveBundleKey(
        targetKeys,
        ["agentEncryptionKey", "appEncryptionKey"],
        WORKSPACE_APPS_HKDF_INFO,
        "Target Agent Webhook",
      );
      for (const row of rows) {
        const agentId = String(row["agent_id"]);
        const version = Number(row["version"]);
        const reencrypted = reencryptSecretValue(
          String(row["encrypted_webhook_secret"]),
          srcKey,
          dstKey,
          [sourceOrganizationId, agentId, version],
          [targetOrganizationId, agentId, version],
          "agents_profiles",
        );
        pendingUpdates.push({
          table: "agents_profiles",
          pkColumn: "agent_id",
          pkValue: agentId,
          pkIsUuid: isUuidCol("agents_profiles", "agent_id"),
          versionColumn: "version",
          expectedVersion: version,
          updates: { encrypted_webhook_secret: reencrypted },
        });
        recordSecretCount("agents_profiles", 1);
      }
    }
  }

  // 2e. inbox_mailboxes (handles optional columns gracefully via column introspection)
  if (hasCols("inbox_mailboxes", ["organization_id", "id", "credential_version"])) {
    const mailboxSecretCols = [
      "credential",
      "webhook_secret_encrypted",
      "api_key_encrypted",
    ].filter((col) => tableColumns.get("inbox_mailboxes")?.has(col));

    if (mailboxSecretCols.length > 0) {
      const selectCols = mailboxSecretCols.map((c) => quotePgIdent(c)).join(", ");
      const notNullFilter = mailboxSecretCols
        .map((c) => `${quotePgIdent(c)} IS NOT NULL`)
        .join(" OR ");
      const selectColsSql = sql.raw(
        `"id"::text AS "id", "credential_version", ${selectCols}`,
      );
      const notNullSql = sql.raw(notNullFilter);
      const rows = await tx.execute(sql`
        SELECT ${selectColsSql}
        FROM "public"."inbox_mailboxes"
        WHERE "organization_id" = ${sourceOrganizationId}
          AND (${notNullSql})
        ORDER BY "id"
        FOR UPDATE
      `);
      if (rows.length > 0) {
        const srcKey = resolveInboxBundleKey(sourceKeys);
        const dstKey = resolveInboxBundleKey(targetKeys);
        for (const row of rows) {
          const id = String(row["id"]);
          const credentialVersion = Number(row["credential_version"]);
          const updates: Record<string, string> = {};
          let rowSecrets = 0;
          for (const col of mailboxSecretCols) {
            const rawVal = row[col];
            if (typeof rawVal === "string" && rawVal.length > 0) {
              updates[col] = reencryptSecretValue(
                rawVal,
                srcKey,
                dstKey,
                [sourceOrganizationId, id, credentialVersion],
                [targetOrganizationId, id, credentialVersion],
                `inbox_mailboxes.${col}`,
              );
              rowSecrets += 1;
            }
          }
          if (rowSecrets > 0) {
            pendingUpdates.push({
              table: "inbox_mailboxes",
              pkColumn: "id",
              pkValue: id,
              pkIsUuid: isUuidCol("inbox_mailboxes", "id"),
              versionColumn: "credential_version",
              expectedVersion: credentialVersion,
              updates,
            });
            recordSecretCount("inbox_mailboxes", rowSecrets);
          }
        }
      }
    }
  }

  // 2f. inbox_oauth_states (ONLY when clearEphemeralAuthState === false AND !completed)
  if (
    !clearEphemeralAuthState &&
    hasCols("inbox_oauth_states", ["organization_id", "id", "verifier", "completed"])
  ) {
    const rows = await tx.execute(sql`
      SELECT "id"::text AS "id", "verifier"
      FROM "public"."inbox_oauth_states"
      WHERE "organization_id" = ${sourceOrganizationId}
        AND "completed" = false
        AND "verifier" IS NOT NULL
        AND "verifier" <> ''
      ORDER BY "id"
      FOR UPDATE
    `);
    if (rows.length > 0) {
      const srcKey = resolveInboxBundleKey(sourceKeys);
      const dstKey = resolveInboxBundleKey(targetKeys);
      for (const row of rows) {
        const id = String(row["id"]);
        const reencrypted = reencryptSecretValue(
          String(row["verifier"]),
          srcKey,
          dstKey,
          [sourceOrganizationId, id, 1],
          [targetOrganizationId, id, 1],
          "inbox_oauth_states",
        );
        pendingUpdates.push({
          table: "inbox_oauth_states",
          pkColumn: "id",
          pkValue: id,
          pkIsUuid: isUuidCol("inbox_oauth_states", "id"),
          updates: { verifier: reencrypted },
        });
        recordSecretCount("inbox_oauth_states", 1);
      }
    }
  }

  // 2g. ops_sources
  if (hasCols("ops_sources", ["organization_id", "id", "encrypted_secret", "secret_version"])) {
    const rows = await tx.execute(sql`
      SELECT "id"::text AS "id", "encrypted_secret", "secret_version"
      FROM "public"."ops_sources"
      WHERE "organization_id" = ${sourceOrganizationId}
        AND "encrypted_secret" IS NOT NULL
      ORDER BY "id"
      FOR UPDATE
    `);
    if (rows.length > 0) {
      const srcKey = resolveBundleKey(
        sourceKeys,
        ["opsEncryptionKey", "appEncryptionKey"],
        WORKSPACE_APPS_HKDF_INFO,
        "Source Alert Source",
      );
      const dstKey = resolveBundleKey(
        targetKeys,
        ["opsEncryptionKey", "appEncryptionKey"],
        WORKSPACE_APPS_HKDF_INFO,
        "Target Alert Source",
      );
      for (const row of rows) {
        const id = String(row["id"]);
        const secretVersion = Number(row["secret_version"]);
        const reencrypted = reencryptSecretValue(
          String(row["encrypted_secret"]),
          srcKey,
          dstKey,
          ["ops.source", sourceOrganizationId, id, secretVersion],
          ["ops.source", targetOrganizationId, id, secretVersion],
          "ops_sources",
        );
        pendingUpdates.push({
          table: "ops_sources",
          pkColumn: "id",
          pkValue: id,
          pkIsUuid: isUuidCol("ops_sources", "id"),
          versionColumn: "secret_version",
          expectedVersion: secretVersion,
          updates: { encrypted_secret: reencrypted },
        });
        recordSecretCount("ops_sources", 1);
      }
    }
  }

  // 2h. remote_external_apps
  if (hasCols("remote_external_apps", ["organization_id", "id", "encrypted_secrets", "secrets_version"])) {
    const rows = await tx.execute(sql`
      SELECT "id", "encrypted_secrets", "secrets_version"
      FROM "public"."remote_external_apps"
      WHERE "organization_id" = ${sourceOrganizationId}
        AND "encrypted_secrets" IS NOT NULL
      ORDER BY "id"
      FOR UPDATE
    `);
    if (rows.length > 0) {
      const srcKey = resolveBundleKey(
        sourceKeys,
        ["remotePluginsEncryptionKey", "appEncryptionKey", "agentEncryptionKey"],
        WORKSPACE_APPS_HKDF_INFO,
        "Source External App",
      );
      const dstKey = resolveBundleKey(
        targetKeys,
        ["remotePluginsEncryptionKey", "appEncryptionKey", "agentEncryptionKey"],
        WORKSPACE_APPS_HKDF_INFO,
        "Target External App",
      );
      for (const row of rows) {
        const id = String(row["id"]);
        const secretsVersion = Number(row["secrets_version"]);
        const reencrypted = reencryptSecretValue(
          String(row["encrypted_secrets"]),
          srcKey,
          dstKey,
          [sourceOrganizationId, id, secretsVersion],
          [targetOrganizationId, id, secretsVersion],
          "remote_external_apps",
          true,
        );
        pendingUpdates.push({
          table: "remote_external_apps",
          pkColumn: "id",
          pkValue: id,
          pkIsUuid: isUuidCol("remote_external_apps", "id"),
          versionColumn: "secrets_version",
          expectedVersion: secretsVersion,
          updates: { encrypted_secrets: reencrypted },
        });
        recordSecretCount("remote_external_apps", 1);
      }
    }
  }

  // Guard against unrecognized encrypted columns in future or custom modules before mutating rows.
  for (const [tableName, cols] of tableColumns.entries()) {
    if (!cols.has("organization_id")) continue;
    const knownCols = KNOWN_ENCRYPTED_COLUMNS.get(tableName);
    for (const colName of cols.keys()) {
      if (!ENCRYPTED_COLUMN_PATTERN.test(colName) || knownCols?.has(colName)) {
        continue;
      }
      const unmigrated = await tx.execute(sql`
        SELECT 1
        FROM "public".${sql.identifier(tableName)}
        WHERE "organization_id" = ${sourceOrganizationId}
          AND ${sql.identifier(colName)} IS NOT NULL
        LIMIT 1
      `);
      if (unmigrated.length > 0) {
        throw new ActionError(
          "INVALID_INPUT",
          `Unsupported non-null encrypted column "${tableName}.${colName}" cannot be safely re-encrypted during organization remap`,
        );
      }
    }
  }

  let savedForeignKeys: Array<{
    tableName: string;
    constraintName: string;
    constraintDef: string;
  }> = [];

  if (!sameOrganization) {
    // 3. Introspect & temporarily drop all public foreign key constraints (managed Postgres non-superuser role safe).
    const fkRows = await tx.execute(sql`
      SELECT
        c.conname AS constraint_name,
        cls.relname AS table_name,
        pg_get_constraintdef(c.oid, true) AS constraint_def
      FROM pg_constraint c
      JOIN pg_class cls ON cls.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = cls.relnamespace
      WHERE n.nspname = 'public'
        AND c.contype = 'f'
        AND c.conparentid = 0
        AND cls.relkind IN ('r', 'p')
      ORDER BY cls.relname, c.conname
    `);

    savedForeignKeys = fkRows.map((row) => ({
      tableName: String(row["table_name"]),
      constraintName: String(row["constraint_name"]),
      constraintDef: String(row["constraint_def"]),
    }));

    for (const fk of savedForeignKeys) {
      await tx.execute(
        sql.raw(
          `ALTER TABLE "public".${quotePgIdent(fk.tableName)} DROP CONSTRAINT ${quotePgIdent(fk.constraintName)}`,
        ),
      );
    }
  }

  // 4. Dynamic organization_id remap across ALL public tables (skipped for in-place same-organization re-encryption).
  const rowsRemapped: Record<string, number> = {};
  const tablesUpdated: string[] = [];

  if (!sameOrganization) {
    for (const tableName of orgTables) {
      const result = await tx.execute(
        sql`UPDATE "public".${sql.identifier(tableName)} SET "organization_id" = ${targetOrganizationId} WHERE "organization_id" = ${sourceOrganizationId}`,
      );
      const count = affectedRowCount(result);
      if (count > 0) {
        rowsRemapped[tableName] = count;
        tablesUpdated.push(tableName);
      }
    }
  }

  // 5. Apply re-encrypted ciphertexts under targetOrganizationId with optimistic version guard.
  for (const item of pendingUpdates) {
    const assignments = Object.entries(item.updates).map(
      ([col, val]) => sql`${sql.identifier(col)} = ${val}`,
    );
    const pkMatch = item.pkIsUuid
      ? sql`${sql.identifier(item.pkColumn)} = ${item.pkValue}::uuid`
      : sql`${sql.identifier(item.pkColumn)} = ${item.pkValue}`;
    const versionMatch =
      item.versionColumn !== undefined && item.expectedVersion !== undefined
        ? sql` AND ${sql.identifier(item.versionColumn)} = ${item.expectedVersion}`
        : sql``;
    const updated = await tx.execute(
      sql`UPDATE "public".${sql.identifier(item.table)} SET ${sql.join(assignments, sql`, `)} WHERE "organization_id" = ${targetOrganizationId} AND ${pkMatch}${versionMatch} RETURNING 1`,
    );
    if (updated.length !== 1) {
      throw new ActionError(
        "CONFLICT",
        `Concurrent modification detected while re-encrypting "${item.table}" row "${item.pkValue}"`,
      );
    }
  }

  // 6. Clear ephemeral auth & OAuth state if requested (default true).
  if (clearEphemeralAuthState) {
    if (hasCols("inbox_oauth_states", ["organization_id"])) {
      await tx.execute(
        sql`DELETE FROM "public"."inbox_oauth_states" WHERE "organization_id" = ${targetOrganizationId}`,
      );
    }

    let otherOrgsExist = false;
    for (const orgDirectoryTable of ["workspace_setup", "memberships"]) {
      if (hasCols(orgDirectoryTable, ["organization_id"])) {
        const others = await tx.execute(
          sql`SELECT 1 FROM "public".${sql.identifier(orgDirectoryTable)} WHERE "organization_id" <> ${targetOrganizationId} LIMIT 1`,
        );
        if (others.length > 0) {
          otherOrgsExist = true;
          break;
        }
      }
    }

    if (tableColumns.has("auth_session")) {
      if (otherOrgsExist && hasCols("memberships", ["organization_id", "user_id"])) {
        await tx.execute(sql`
          DELETE FROM "public"."auth_session"
          WHERE "user_id" IN (
            SELECT "user_id"
            FROM "public"."memberships"
            WHERE "organization_id" = ${targetOrganizationId}
          )
        `);
      } else {
        await tx.execute(sql`DELETE FROM "public"."auth_session"`);
      }
    }

    if (!otherOrgsExist) {
      for (const authTable of ["auth_verification", "auth_rate_limit"]) {
        if (tableColumns.has(authTable)) {
          await tx.execute(sql`DELETE FROM "public".${sql.identifier(authTable)}`);
        }
      }
    }
  }

  // 7. Re-add & validate all saved foreign key constraints before COMMIT.
  for (const fk of savedForeignKeys) {
    await tx.execute(
      sql.raw(
        `ALTER TABLE "public".${quotePgIdent(fk.tableName)} ADD CONSTRAINT ${quotePgIdent(fk.constraintName)} ${fk.constraintDef}`,
      ),
    );
  }

  // 8. Return sanitized summary report (zero plaintext secrets or ciphertexts).
  return {
    sourceOrganizationId,
    targetOrganizationId,
    tablesUpdated,
    rowsRemapped,
    secretsReencrypted,
  };
}

/**
 * Atomically remaps all `organization_id` rows from `sourceOrganizationId` to
 * `targetOrganizationId` and re-encrypts all AES-256-GCM secret columns using
 * strictly isolated source and target key bundles (never reading `process.env`).
 */
export async function remapOrganizationAndReencryptSecrets(
  dbOrUrl: Db | string,
  options: RemapOrganizationOptions,
): Promise<RemapOrganizationReport> {
  if (!options.sourceOrganizationId || options.sourceOrganizationId.trim().length === 0) {
    throw new ActionError("INVALID_INPUT", "sourceOrganizationId must not be empty");
  }
  if (!options.targetOrganizationId || options.targetOrganizationId.trim().length === 0) {
    throw new ActionError("INVALID_INPUT", "targetOrganizationId must not be empty");
  }
  if (
    !options.allowSameOrganization &&
    options.sourceOrganizationId === options.targetOrganizationId
  ) {
    throw new ActionError(
      "INVALID_INPUT",
      "sourceOrganizationId and targetOrganizationId must differ",
    );
  }
  validateKeyBundle(options.sourceKeys, "Source");
  validateKeyBundle(options.targetKeys, "Target");

  const txConfig = { isolationLevel: "read committed" } as const;

  if (typeof dbOrUrl === "string") {
    const connection = createDb(dbOrUrl);
    try {
      return await connection.db.transaction(
        (tx) => remapInTransaction(tx, options),
        txConfig,
      );
    } finally {
      await connection.close();
    }
  }

  return await dbOrUrl.transaction(
    (tx) => remapInTransaction(tx, options),
    txConfig,
  );
}
