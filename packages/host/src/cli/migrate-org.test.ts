import { test } from "node:test";
import assert from "node:assert/strict";
import { hkdfSync, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import {
  createDb,
  migrateCore,
  migratePlugin,
  openSecret,
  openSecretRecord,
  parseEncryptionKey,
  sealSecret,
  sealSecretRecord,
  type Db,
} from "@owneverything/core";
import {
  remapOrganizationAndReencryptSecrets,
  type EncryptionKeyBundle,
} from "./migrate-org.ts";

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";

const MODULE_MIGRATIONS = [
  "agents",
  "automations",
  "calendar",
  "crm",
  "documents",
  "github",
  "inbox",
  "memory",
  "messaging",
  "ops",
  "projects",
  "remote-plugins",
  "support",
] as const;

function makeKey(byte: number): string {
  return Buffer.alloc(32, byte).toString("base64");
}

function hkdfKey(ikm: Buffer | string, info: string): Buffer {
  const ikmBuf = typeof ikm === "string" ? Buffer.from(ikm, "utf8") : ikm;
  return Buffer.from(
    hkdfSync("sha256", ikmBuf, Buffer.alloc(0), Buffer.from(info, "utf8"), 32),
  );
}

async function applyAllMigrations(db: Db): Promise<void> {
  await migrateCore(db);
  for (const modName of MODULE_MIGRATIONS) {
    const folder = fileURLToPath(
      new URL(`../../../../modules/${modName}/drizzle`, import.meta.url),
    );
    await migratePlugin(db, modName, folder);
  }
}

async function truncateAllPublicTables(db: Db): Promise<void> {
  const rows = await db.execute(sql`
    SELECT table_name
    FROM information_schema.tables
    WHERE table_schema = 'public'
      AND table_type = 'BASE TABLE'
    ORDER BY table_name
  `);
  const tableNames = rows.map((r) => `"public"."${String(r["table_name"])}"`);
  if (tableNames.length > 0) {
    await db.execute(
      sql.raw(`TRUNCATE TABLE ${tableNames.join(", ")} RESTART IDENTITY CASCADE`),
    );
  }
}

async function listPublicForeignKeys(db: Db): Promise<
  Array<{
    tableName: string;
    constraintName: string;
    constraintDef: string;
    validated: boolean;
  }>
> {
  const rows = await db.execute(sql`
    SELECT
      cls.relname AS table_name,
      c.conname AS constraint_name,
      pg_get_constraintdef(c.oid, true) AS constraint_def,
      c.convalidated AS validated
    FROM pg_constraint c
    JOIN pg_class cls ON cls.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = cls.relnamespace
    WHERE n.nspname = 'public'
      AND c.contype = 'f'
      AND c.conparentid = 0
      AND cls.relkind IN ('r', 'p')
    ORDER BY cls.relname, c.conname
  `);
  return rows.map((r) => ({
    tableName: String(r["table_name"]),
    constraintName: String(r["constraint_name"]),
    constraintDef: String(r["constraint_def"]),
    validated: Boolean(r["validated"]),
  }));
}

async function withBogusProcessEnvKeys<T>(fn: () => Promise<T>): Promise<T> {
  const envKeys = [
    "OWNEVERYTHING_AGENT_ENCRYPTION_KEY",
    "OWNEVERYTHING_APP_ENCRYPTION_KEY",
    "OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY",
    "OWNEVERYTHING_INBOX_ENCRYPTION_KEY",
    "OWNEVERYTHING_OPS_ENCRYPTION_KEY",
    "OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY",
    "OWNEVERYTHING_AUTH_SECRET",
  ] as const;
  const previous = new Map<string, string | undefined>();
  for (const k of envKeys) {
    previous.set(k, process.env[k]);
    process.env[k] =
      k === "OWNEVERYTHING_AUTH_SECRET"
        ? "decoy-auth-secret-that-must-never-be-used-by-migrate-org"
        : makeKey(0xee);
  }
  try {
    return await fn();
  } finally {
    for (const k of envKeys) {
      const prev = previous.get(k);
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  }
}

test("remapOrganizationAndReencryptSecrets validates inputs and key formats before opening DB", async () => {
  const validBundle: EncryptionKeyBundle = {
    agentEncryptionKey: makeKey(1),
  };
  await assert.rejects(
    () =>
      remapOrganizationAndReencryptSecrets("postgres://unused:unused@127.0.0.1:5432/unused", {
        sourceOrganizationId: "",
        targetOrganizationId: "org_target",
        sourceKeys: validBundle,
        targetKeys: validBundle,
      }),
    /sourceOrganizationId must not be empty/,
  );
  await assert.rejects(
    () =>
      remapOrganizationAndReencryptSecrets("postgres://unused:unused@127.0.0.1:5432/unused", {
        sourceOrganizationId: "local",
        targetOrganizationId: "local",
        sourceKeys: validBundle,
        targetKeys: validBundle,
      }),
    /must differ/,
  );
  await assert.rejects(
    () =>
      remapOrganizationAndReencryptSecrets("postgres://unused:unused@127.0.0.1:5432/unused", {
        sourceOrganizationId: "local",
        targetOrganizationId: "org_target",
        sourceKeys: { agentEncryptionKey: "not-base64" },
        targetKeys: validBundle,
      }),
    /32 base64-encoded bytes/,
  );
  await assert.rejects(
    () =>
      remapOrganizationAndReencryptSecrets("postgres://unused:unused@127.0.0.1:5432/unused", {
        sourceOrganizationId: "local",
        targetOrganizationId: "org_target",
        sourceKeys: validBundle,
        targetKeys: { ...validBundle, inboxEncryptionKey: "bad-key" },
      }),
    /32 base64-encoded bytes/,
  );
});

test(
  "remapOrganizationAndReencryptSecrets remaps all core + module tables, re-encrypts all 8 secret tables without process.env leakage, preserves auth_user/memberships, and keeps all FKs intact",
  { skip },
  async () => {
    const conn = createDb(url!);
    try {
      await applyAllMigrations(conn.db);
      await truncateAllPublicTables(conn.db);

      const sourceKeys: EncryptionKeyBundle = {
        agentEncryptionKey: makeKey(0x11),
        appEncryptionKey: makeKey(0x12),
        connectionEncryptionKey: makeKey(0x13),
        inboxEncryptionKey: makeKey(0x14),
        opsEncryptionKey: makeKey(0x15),
        remotePluginsEncryptionKey: makeKey(0x16),
        authSecret: "source-auth-secret-unused-when-explicit-keys-set",
      };
      const targetKeys: EncryptionKeyBundle = {
        agentEncryptionKey: makeKey(0x21),
        appEncryptionKey: makeKey(0x22),
        connectionEncryptionKey: makeKey(0x23),
        inboxEncryptionKey: makeKey(0x24),
        opsEncryptionKey: makeKey(0x25),
        remotePluginsEncryptionKey: makeKey(0x26),
        authSecret: "target-auth-secret-unused-when-explicit-keys-set",
      };

      const sourceOrg = "local";
      const targetOrg = "org_acme_123";
      const decoyOrg = "other_org_keep";
      const nowIso = "2026-12-12T12:00:00.000Z";

      // Users & auth state
      const userId = randomUUID();
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_user" ("id", "name", "email", "email_verified", "created_at", "updated_at")
        VALUES (${userId}, 'Owner User', 'owner@example.com', true, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_account" ("id", "account_id", "provider_id", "user_id", "password", "created_at", "updated_at")
        VALUES (${randomUUID()}, ${userId}, 'credential', ${userId}, 'scrypt$hashedpassword', ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_session" ("policy_version", "id", "token", "user_id", "expires_at", "created_at", "updated_at")
        VALUES ('1', ${randomUUID()}, 'tok_ephemeral_1', ${userId}, ${nowIso}, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_verification" ("id", "identifier", "value", "expires_at", "created_at", "updated_at")
        VALUES (${randomUUID()}, 'verify@example.com', '123456', ${nowIso}, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_rate_limit" ("id", "key", "count", "last_request")
        VALUES (${randomUUID()}, 'rl:signin:127.0.0.1', 3, ${Date.now()})
      `);

      // Seed sourceOrg AND decoyOrg
      const companyId = randomUUID();
      const contactId = randomUUID();
      const dealId = randomUUID();
      const projectId = randomUUID();
      const parentTaskId = randomUUID();
      const childTaskId = randomUUID();
      const spaceId = randomUUID();
      const parentDocId = randomUUID();
      const childDocId = randomUUID();
      const channelId = randomUUID();
      const parentMsgId = randomUUID();
      const childMsgId = randomUUID();
      const mergedTargetTicketId = randomUUID();
      const ticketId = randomUUID();
      const wsConnId = `conn_${randomUUID()}`;
      const agentConnId = randomUUID();
      const mailboxCredId = randomUUID();
      const mailboxWebhookId = randomUUID();
      const oauthStateId = randomUUID();
      const opsSourceId = randomUUID();
      const extAppId = `ext_${randomUUID()}`;
      const schedJobId = randomUUID();
      const approvalId = `appr_${randomUUID()}`;
      const outboxId = randomUUID();

      // Decoy other_org data (must survive untouched)
      const decoyCompanyId = randomUUID();
      await conn.db.execute(sql`
        INSERT INTO "public"."companies" ("organization_id", "id", "name")
        VALUES (${sourceOrg}, ${companyId}, 'Local Co'), (${decoyOrg}, ${decoyCompanyId}, 'Decoy Co')
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."contacts" ("organization_id", "id", "display_name", "email", "company_id")
        VALUES (${sourceOrg}, ${contactId}, 'Alice', 'alice@example.com', ${companyId})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."crm_deals" ("organization_id", "id", "name", "company_id", "contact_id", "value_minor", "currency", "stage", "stage_key")
        VALUES (${sourceOrg}, ${dealId}, 'Big Deal', ${companyId}, ${contactId}, 50000, 'USD', 'proposal', 'proposal')
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."projects" ("organization_id", "id", "name", "key", "company_id")
        VALUES (${sourceOrg}, ${projectId}, 'Core Project', 'CORE', ${companyId})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."project_tasks" ("organization_id", "id", "project_id", "title", "number", "parent_id")
        VALUES
          (${sourceOrg}, ${parentTaskId}, ${projectId}, 'Parent Task', 1, NULL),
          (${sourceOrg}, ${childTaskId}, ${projectId}, 'Child Task', 2, ${parentTaskId})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."document_spaces" ("organization_id", "id", "name", "visibility", "owner_id")
        VALUES (${sourceOrg}, ${spaceId}, 'Wiki', 'workspace', ${userId})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."documents" ("organization_id", "id", "space_id", "parent_id", "title", "folder", "kind", "body", "updated_at")
        VALUES
          (${sourceOrg}, ${parentDocId}, ${spaceId}, NULL, 'Root Page', '/', 'page', '# Root', ${nowIso}),
          (${sourceOrg}, ${childDocId}, ${spaceId}, ${parentDocId}, 'Child Page', '/', 'page', '# Child', ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."messaging_channels" ("organization_id", "id", "name", "visibility", "owner_id", "created_at")
        VALUES (${sourceOrg}, ${channelId}, 'general', 'workspace', ${userId}, ${nowIso})
      `);
      const actorJson = JSON.stringify({ kind: "user", id: userId });
      await conn.db.execute(sql`
        INSERT INTO "public"."messaging_messages" ("organization_id", "id", "channel_id", "sequence", "parent_id", "author", "author_name", "body", "created_at")
        VALUES
          (${sourceOrg}, ${parentMsgId}, ${channelId}, 1, NULL, ${actorJson}::jsonb, 'Owner User', 'Hello', ${nowIso}),
          (${sourceOrg}, ${childMsgId}, ${channelId}, 2, ${parentMsgId}, ${actorJson}::jsonb, 'Owner User', 'Reply', ${nowIso})
      `);
      const policyJson = JSON.stringify({
        autoAssign: false,
        defaultPriority: "normal",
        allowedChannels: ["internal", "email"],
      });
      await conn.db.execute(sql`
        INSERT INTO "public"."support_tickets" ("organization_id", "id", "subject", "description", "company_id", "status", "priority", "queue", "created_at", "updated_at", "created_by", "policy", "merged_into_id")
        VALUES
          (${sourceOrg}, ${mergedTargetTicketId}, 'Main Ticket', 'Desc', ${companyId}, 'open', 'normal', 'default', ${nowIso}, ${nowIso}, ${actorJson}::jsonb, ${policyJson}::jsonb, NULL),
          (${sourceOrg}, ${ticketId}, 'Dup Ticket', 'Desc 2', ${companyId}, 'closed', 'normal', 'default', ${nowIso}, ${nowIso}, ${actorJson}::jsonb, ${policyJson}::jsonb, ${mergedTargetTicketId})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."memberships" ("organization_id", "user_id", "role")
        VALUES (${sourceOrg}, ${userId}, 'owner')
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."workspace_setup" ("organization_id", "completed_at")
        VALUES (${sourceOrg}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."automations_scheduled_jobs" ("organization_id", "id", "name", "schedule_kind", "cron_expression", "mode", "responsible_member_id", "created_at", "updated_at")
        VALUES (${sourceOrg}, ${schedJobId}, 'Daily Digest', 'cron', '0 9 * * *', 'agent', ${userId}, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."workspace_approvals" ("organization_id", "id", "agent_id", "action", "risk_tier", "input", "permissions", "fingerprint")
        VALUES (${sourceOrg}, ${approvalId}, 'agent:coder', 'crm.deal.create', 'external_effect', '{"name":"x"}'::jsonb, '["crm:write"]'::jsonb, 'fp_1')
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."outbox" ("id", "organization_id", "aggregate_id", "type", "occurred_at", "actor")
        VALUES (${outboxId}, ${sourceOrg}, ${companyId}, 'crm.company.created', ${nowIso}, ${actorJson}::jsonb)
      `);

      // Seed all 8 secret tables with sourceKeys
      const appSecrets = { agentMailApiKey: "am_secret_value_123" };
      await conn.db.execute(sql`
        INSERT INTO "public"."workspace_apps" ("organization_id", "app_id", "enabled", "encrypted_secrets", "secret_keys", "version")
        VALUES (
          ${sourceOrg},
          'support',
          true,
          ${sealSecretRecord(appSecrets, parseEncryptionKey(sourceKeys.appEncryptionKey!), [sourceOrg, "support", 3])},
          '["agentMailApiKey"]'::jsonb,
          3
        )
      `);

      const connSecrets = { accessToken: "xoxb-source-token", refreshToken: "xoxr-source-refresh" };
      await conn.db.execute(sql`
        INSERT INTO "public"."workspace_connections" ("id", "organization_id", "domain", "provider", "label", "kind", "encrypted_secrets", "secret_keys", "secret_version")
        VALUES (
          ${wsConnId},
          ${sourceOrg},
          'chat',
          'slack',
          'Slack Workspace',
          'oauth2',
          ${sealSecretRecord(connSecrets, parseEncryptionKey(sourceKeys.connectionEncryptionKey!), [sourceOrg, wsConnId, 2])},
          '["accessToken","refreshToken"]'::jsonb,
          2
        )
      `);

      const agentApiKey = "sk-ant-source-secret-999";
      await conn.db.execute(sql`
        INSERT INTO "public"."agents_connections" ("organization_id", "id", "name", "provider", "models", "encrypted_key", "version", "status", "created_at", "updated_at")
        VALUES (
          ${sourceOrg},
          ${agentConnId},
          'Anthropic',
          'anthropic',
          '[{"id":"claude-sonnet","inputMicroUsdPerMillion":3000000,"outputMicroUsdPerMillion":15000000}]'::jsonb,
          ${sealSecret(agentApiKey, parseEncryptionKey(sourceKeys.agentEncryptionKey!), [sourceOrg, agentConnId, 4])},
          4,
          'validated',
          ${nowIso},
          ${nowIso}
        )
      `);

      const agentWebhookSecret = "whsec_agent_profile_source_456";
      await conn.db.execute(sql`
        INSERT INTO "public"."agents_profiles" ("organization_id", "agent_id", "runner_kind", "encrypted_webhook_secret", "version", "created_at", "updated_at")
        VALUES (
          ${sourceOrg},
          'agent:coder',
          'webhook',
          ${sealSecret(agentWebhookSecret, parseEncryptionKey(sourceKeys.agentEncryptionKey!), [sourceOrg, "agent:coder", 2])},
          2,
          ${nowIso},
          ${nowIso}
        )
      `);

      const mailboxRefreshToken = "1//source-google-refresh-token";
      const mailboxWebhookSecret = "whsec_inbox_provider_secret";
      const mailboxApiKey = "re_inbox_outbound_api_key";
      const cursorJson = JSON.stringify({
        historyId: null,
        pageToken: null,
        phase: "full",
        baseline: null,
      });
      await conn.db.execute(sql`
        INSERT INTO "public"."inbox_mailboxes" (
          "organization_id", "id", "owner_id", "name", "email",
          "credential", "credential_version", "provider",
          "webhook_secret_encrypted", "api_key_encrypted",
          "capture_since", "cursor", "next_sync_at"
        )
        VALUES
          (
            ${sourceOrg}, ${mailboxCredId}, ${userId}, 'Gmail', 'gmail@example.com',
            ${sealSecret(mailboxRefreshToken, parseEncryptionKey(sourceKeys.inboxEncryptionKey!), [sourceOrg, mailboxCredId, 3])},
            3, 'gmail', NULL, NULL,
            ${nowIso}, ${cursorJson}::jsonb, ${nowIso}
          ),
          (
            ${sourceOrg}, ${mailboxWebhookId}, ${userId}, 'Support Mail', 'help@example.com',
            NULL, 2, 'resend',
            ${sealSecret(mailboxWebhookSecret, parseEncryptionKey(sourceKeys.inboxEncryptionKey!), [sourceOrg, mailboxWebhookId, 2])},
            ${sealSecret(mailboxApiKey, parseEncryptionKey(sourceKeys.inboxEncryptionKey!), [sourceOrg, mailboxWebhookId, 2])},
            ${nowIso}, ${cursorJson}::jsonb, ${nowIso}
          )
      `);

      // Seed inbox_oauth_states with deliberately non-decryptable dummy verifier to prove default clear skips decryption
      await conn.db.execute(sql`
        INSERT INTO "public"."inbox_oauth_states" ("organization_id", "id", "mailbox_id", "owner_id", "credential_version", "verifier", "expires_at", "consumed", "completed")
        VALUES (${sourceOrg}, ${oauthStateId}, ${mailboxCredId}, ${userId}, 3, 'UNDECRYPTABLE-DUMMY-VERIFIER', ${nowIso}, false, false)
      `);

      const opsSecret = "oeops_source_signing_secret_xyz";
      await conn.db.execute(sql`
        INSERT INTO "public"."ops_sources" ("organization_id", "id", "key", "name", "encrypted_secret", "secret_version", "created_by")
        VALUES (
          ${sourceOrg},
          ${opsSourceId},
          'pagerduty',
          'PagerDuty',
          ${sealSecret(opsSecret, parseEncryptionKey(sourceKeys.opsEncryptionKey!), ["ops.source", sourceOrg, opsSourceId, 5])},
          5,
          ${userId}
        )
      `);

      const extAppBundle = {
        webhookSecret: "whsec_ext_app_source",
        setupSecrets: { apiKey: "ext_api_key_source_789" },
      };
      await conn.db.execute(sql`
        INSERT INTO "public"."remote_external_apps" ("organization_id", "id", "slug", "agent_id", "manifest", "state", "encrypted_secrets", "secret_keys", "secrets_version", "registered_by", "version")
        VALUES (
          ${sourceOrg},
          ${extAppId},
          'linear-pack',
          'agent:coder',
          '{"schemaVersion":2,"id":"linear-pack","name":"Linear","version":"1.0.0"}'::jsonb,
          'enabled',
          ${sealSecret(JSON.stringify(extAppBundle), parseEncryptionKey(sourceKeys.remotePluginsEncryptionKey!), [sourceOrg, extAppId, 2])},
          '["apiKey"]'::jsonb,
          2,
          ${userId},
          1
        )
      `);

      const fksBefore = await listPublicForeignKeys(conn.db);
      assert.ok(fksBefore.length > 10, "expected real foreign keys across core and modules");

      const report = await withBogusProcessEnvKeys(() =>
        remapOrganizationAndReencryptSecrets(url!, {
          sourceOrganizationId: sourceOrg,
          targetOrganizationId: targetOrg,
          sourceKeys,
          targetKeys,
        }),
      );

      assert.equal(report.sourceOrganizationId, sourceOrg);
      assert.equal(report.targetOrganizationId, targetOrg);
      assert.deepEqual(report.secretsReencrypted, {
        workspace_apps: 1,
        workspace_connections: 1,
        agents_connections: 1,
        agents_profiles: 1,
        inbox_mailboxes: 3,
        ops_sources: 1,
        remote_external_apps: 1,
      });

      const expectedTables = [
        "agents_connections",
        "agents_profiles",
        "automations_scheduled_jobs",
        "companies",
        "contacts",
        "crm_deals",
        "document_spaces",
        "documents",
        "inbox_mailboxes",
        "inbox_oauth_states",
        "memberships",
        "messaging_channels",
        "messaging_messages",
        "ops_sources",
        "outbox",
        "project_tasks",
        "projects",
        "remote_external_apps",
        "support_tickets",
        "workspace_approvals",
        "workspace_apps",
        "workspace_connections",
        "workspace_setup",
      ];
      for (const table of expectedTables) {
        assert.ok(report.tablesUpdated.includes(table), `expected ${table} in tablesUpdated`);
        assert.ok((report.rowsRemapped[table] ?? 0) >= 1, `expected ${table} rowsRemapped >= 1`);
      }

      // Verify 0 rows remain under "local" across EVERY public table with organization_id
      const orgTableRows = await conn.db.execute(sql`
        SELECT c.table_name
        FROM information_schema.columns c
        JOIN information_schema.tables t
          ON t.table_schema = c.table_schema
         AND t.table_name = c.table_name
        WHERE c.table_schema = 'public'
          AND t.table_type = 'BASE TABLE'
          AND c.column_name = 'organization_id'
      `);
      for (const row of orgTableRows) {
        const tbl = String(row["table_name"]);
        const remaining = await conn.db.execute(
          sql`SELECT count(*)::int AS cnt FROM "public".${sql.identifier(tbl)} WHERE "organization_id" = ${sourceOrg}`,
        );
        assert.equal(Number(remaining[0]!["cnt"]), 0, `expected 0 "${sourceOrg}" rows in ${tbl}`);
      }

      // Decoy org remains untouched
      const decoyRows = await conn.db.execute(
        sql`SELECT count(*)::int AS cnt FROM "public"."companies" WHERE "organization_id" = ${decoyOrg}`,
      );
      assert.equal(Number(decoyRows[0]!["cnt"]), 1);

      // All FKs restored and validated
      const fksAfter = await listPublicForeignKeys(conn.db);
      assert.deepEqual(fksAfter, fksBefore);
      assert.ok(fksAfter.every((fk) => fk.validated));

      // Ephemeral auth & oauth state cleared; auth_user, auth_account, memberships, workspace_setup preserved
      assert.equal(Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."auth_session"`))[0]!["cnt"]), 0);
      assert.equal(Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."auth_verification"`))[0]!["cnt"]), 0);
      assert.equal(Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."auth_rate_limit"`))[0]!["cnt"]), 0);
      assert.equal(
        Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."inbox_oauth_states" WHERE "organization_id" = ${targetOrg}`))[0]!["cnt"]),
        0,
      );
      assert.equal(Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."auth_user"`))[0]!["cnt"]), 1);
      assert.equal(Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."auth_account"`))[0]!["cnt"]), 1);
      assert.equal(
        Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."memberships" WHERE "organization_id" = ${targetOrg} AND "user_id" = ${userId} AND "role" = 'owner'`))[0]!["cnt"]),
        1,
      );
      assert.equal(
        Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."workspace_setup" WHERE "organization_id" = ${targetOrg}`))[0]!["cnt"]),
        1,
      );

      // Verify every secret row opens with targetKeys + targetOrg AAD and fails with sourceKeys or sourceOrg AAD
      const [appRow] = await conn.db.execute(
        sql`SELECT "encrypted_secrets", "version" FROM "public"."workspace_apps" WHERE "organization_id" = ${targetOrg} AND "app_id" = 'support'`,
      );
      assert.deepEqual(
        openSecretRecord(String(appRow!["encrypted_secrets"]), parseEncryptionKey(targetKeys.appEncryptionKey!), [targetOrg, "support", 3]),
        appSecrets,
      );
      assert.throws(() =>
        openSecretRecord(String(appRow!["encrypted_secrets"]), parseEncryptionKey(sourceKeys.appEncryptionKey!), [sourceOrg, "support", 3]),
      );

      const [connRow] = await conn.db.execute(
        sql`SELECT "encrypted_secrets", "secret_version" FROM "public"."workspace_connections" WHERE "organization_id" = ${targetOrg} AND "id" = ${wsConnId}`,
      );
      assert.deepEqual(
        openSecretRecord(String(connRow!["encrypted_secrets"]), parseEncryptionKey(targetKeys.connectionEncryptionKey!), [targetOrg, wsConnId, 2]),
        connSecrets,
      );

      const [agentConnRow] = await conn.db.execute(
        sql`SELECT "encrypted_key", "version" FROM "public"."agents_connections" WHERE "organization_id" = ${targetOrg} AND "id" = ${agentConnId}::uuid`,
      );
      assert.equal(
        openSecret(String(agentConnRow!["encrypted_key"]), parseEncryptionKey(targetKeys.agentEncryptionKey!), [targetOrg, agentConnId, 4]),
        agentApiKey,
      );

      const [profileRow] = await conn.db.execute(
        sql`SELECT "encrypted_webhook_secret", "version" FROM "public"."agents_profiles" WHERE "organization_id" = ${targetOrg} AND "agent_id" = 'agent:coder'`,
      );
      assert.equal(
        openSecret(String(profileRow!["encrypted_webhook_secret"]), parseEncryptionKey(targetKeys.agentEncryptionKey!), [targetOrg, "agent:coder", 2]),
        agentWebhookSecret,
      );

      const [mb1] = await conn.db.execute(
        sql`SELECT "credential", "credential_version" FROM "public"."inbox_mailboxes" WHERE "organization_id" = ${targetOrg} AND "id" = ${mailboxCredId}::uuid`,
      );
      assert.equal(
        openSecret(String(mb1!["credential"]), parseEncryptionKey(targetKeys.inboxEncryptionKey!), [targetOrg, mailboxCredId, 3]),
        mailboxRefreshToken,
      );

      const [mb2] = await conn.db.execute(
        sql`SELECT "webhook_secret_encrypted", "api_key_encrypted", "credential_version" FROM "public"."inbox_mailboxes" WHERE "organization_id" = ${targetOrg} AND "id" = ${mailboxWebhookId}::uuid`,
      );
      assert.equal(
        openSecret(String(mb2!["webhook_secret_encrypted"]), parseEncryptionKey(targetKeys.inboxEncryptionKey!), [targetOrg, mailboxWebhookId, 2]),
        mailboxWebhookSecret,
      );
      assert.equal(
        openSecret(String(mb2!["api_key_encrypted"]), parseEncryptionKey(targetKeys.inboxEncryptionKey!), [targetOrg, mailboxWebhookId, 2]),
        mailboxApiKey,
      );

      const [opsRow] = await conn.db.execute(
        sql`SELECT "encrypted_secret", "secret_version" FROM "public"."ops_sources" WHERE "organization_id" = ${targetOrg} AND "id" = ${opsSourceId}::uuid`,
      );
      assert.equal(
        openSecret(String(opsRow!["encrypted_secret"]), parseEncryptionKey(targetKeys.opsEncryptionKey!), ["ops.source", targetOrg, opsSourceId, 5]),
        opsSecret,
      );

      const [extRow] = await conn.db.execute(
        sql`SELECT "encrypted_secrets", "secrets_version" FROM "public"."remote_external_apps" WHERE "organization_id" = ${targetOrg} AND "id" = ${extAppId}`,
      );
      assert.deepEqual(
        JSON.parse(
          openSecret(String(extRow!["encrypted_secrets"]), parseEncryptionKey(targetKeys.remotePluginsEncryptionKey!), [targetOrg, extAppId, 2]),
        ),
        extAppBundle,
      );
    } finally {
      await conn.close();
    }
  },
);

test(
  "remapOrganizationAndReencryptSecrets supports clearEphemeralAuthState=false and HKDF fallback chains",
  { skip },
  async () => {
    const conn = createDb(url!);
    try {
      await applyAllMigrations(conn.db);
      await truncateAllPublicTables(conn.db);

      const sourceAuthSecret = "source-hkdf-fallback-auth-secret-32chars";
      const targetAppKey = makeKey(0x41);
      const sourceKeys: EncryptionKeyBundle = {
        agentEncryptionKey: makeKey(0x31),
        authSecret: sourceAuthSecret,
      };
      const targetKeys: EncryptionKeyBundle = {
        agentEncryptionKey: makeKey(0x42),
        appEncryptionKey: targetAppKey,
      };

      const sourceOrg = "local";
      const targetOrg = "org_hkdf_456";
      const nowIso = "2026-12-12T12:00:00.000Z";
      const userId = randomUUID();
      const mailboxId = randomUUID();
      const pendingOauthId = randomUUID();
      const completedOauthId = randomUUID();
      const opsId = randomUUID();
      const wsConnId = `conn_${randomUUID()}`;

      await conn.db.execute(sql`
        INSERT INTO "public"."auth_user" ("id", "name", "email", "email_verified", "created_at", "updated_at")
        VALUES (${userId}, 'User', 'u@example.com', true, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_session" ("policy_version", "id", "token", "user_id", "expires_at", "created_at", "updated_at")
        VALUES ('1', ${randomUUID()}, 'keep_session_token', ${userId}, ${nowIso}, ${nowIso}, ${nowIso})
      `);

      const srcInboxKey = hkdfKey(sourceAuthSecret, "owneverything:inbox:encryption-v1");
      const srcOpsKey = hkdfKey(sourceAuthSecret, "owneverything:workspace-apps:v1");
      const srcConnKey = hkdfKey(sourceAuthSecret, "owneverything:workspace-connections:v1");

      await conn.db.execute(sql`
        INSERT INTO "public"."inbox_mailboxes" ("organization_id", "id", "owner_id", "name", "credential_version", "capture_since", "cursor", "next_sync_at")
        VALUES (${sourceOrg}, ${mailboxId}, ${userId}, 'Gmail', 1, ${nowIso}, '{"historyId":null,"pageToken":null,"phase":"full","baseline":null}'::jsonb, ${nowIso})
      `);
      const pkceVerifier = "pkce_verifier_secret_value";
      await conn.db.execute(sql`
        INSERT INTO "public"."inbox_oauth_states" ("organization_id", "id", "mailbox_id", "owner_id", "credential_version", "verifier", "expires_at", "consumed", "completed")
        VALUES
          (${sourceOrg}, ${pendingOauthId}, ${mailboxId}, ${userId}, 1, ${sealSecret(pkceVerifier, srcInboxKey, [sourceOrg, pendingOauthId, 1])}, ${nowIso}, false, false),
          (${sourceOrg}, ${completedOauthId}, ${mailboxId}, ${userId}, 1, '', ${nowIso}, true, true)
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."ops_sources" ("organization_id", "id", "key", "name", "encrypted_secret", "secret_version", "created_by")
        VALUES (${sourceOrg}, ${opsId}, 'sentry', 'Sentry', ${sealSecret("oeops_hkdf", srcOpsKey, ["ops.source", sourceOrg, opsId, 1])}, 1, ${userId})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."workspace_connections" ("id", "organization_id", "domain", "provider", "label", "kind", "encrypted_secrets", "secret_keys", "secret_version")
        VALUES (${wsConnId}, ${sourceOrg}, 'chat', 'slack', 'Slack', 'oauth2', ${sealSecretRecord({ botToken: "xoxb-hkdf" }, srcConnKey, [sourceOrg, wsConnId, 1])}, '["botToken"]'::jsonb, 1)
      `);
      // A workspace email connection (ADR 0089): the key and the signing
      // secret are sealed separately, each with its own associated data.
      const emailConnId = randomUUID();
      await conn.db.execute(sql`
        INSERT INTO "public"."workspace_email_connections" ("organization_id", "id", "provider", "label", "api_key_encrypted", "webhook_secret_encrypted", "webhook_secret_version", "created_by")
        VALUES (${sourceOrg}, ${emailConnId}, 'agentmail', 'AgentMail', ${sealSecret("am_hkdf_key", srcConnKey, [sourceOrg, emailConnId, "api-key"])}, ${sealSecret("whsec_aGtkZi1zZWNyZXQ=", srcConnKey, [sourceOrg, emailConnId, 3, "webhook-secret"])}, 3, ${userId})
      `);

      const report = await withBogusProcessEnvKeys(() =>
        remapOrganizationAndReencryptSecrets(conn.db, {
          sourceOrganizationId: sourceOrg,
          targetOrganizationId: targetOrg,
          sourceKeys,
          targetKeys,
          clearEphemeralAuthState: false,
        }),
      );

      assert.equal(report.secretsReencrypted["workspace_email_connections"], 2);
      const [emailConnRow] = await conn.db.execute(
        sql`SELECT "api_key_encrypted", "webhook_secret_encrypted" FROM "public"."workspace_email_connections" WHERE "organization_id" = ${targetOrg} AND "id" = ${emailConnId}::uuid`,
      );
      assert.equal(
        openSecret(String(emailConnRow!["api_key_encrypted"]), parseEncryptionKey(targetAppKey), [targetOrg, emailConnId, "api-key"]),
        "am_hkdf_key",
      );
      assert.equal(
        openSecret(String(emailConnRow!["webhook_secret_encrypted"]), parseEncryptionKey(targetAppKey), [targetOrg, emailConnId, 3, "webhook-secret"]),
        "whsec_aGtkZi1zZWNyZXQ=",
      );
      assert.equal(report.secretsReencrypted["inbox_oauth_states"], 1);
      assert.equal(report.secretsReencrypted["ops_sources"], 1);
      assert.equal(report.secretsReencrypted["workspace_connections"], 1);

      // auth_session and inbox_oauth_states preserved
      assert.equal(Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."auth_session"`))[0]!["cnt"]), 1);
      const [oauthRow] = await conn.db.execute(
        sql`SELECT "verifier" FROM "public"."inbox_oauth_states" WHERE "organization_id" = ${targetOrg} AND "id" = ${pendingOauthId}::uuid`,
      );
      const dstInboxKey = hkdfKey(parseEncryptionKey(targetAppKey), "owneverything:inbox:encryption-v1");
      assert.equal(
        openSecret(String(oauthRow!["verifier"]), dstInboxKey, [targetOrg, pendingOauthId, 1]),
        pkceVerifier,
      );

      const [opsRow] = await conn.db.execute(
        sql`SELECT "encrypted_secret" FROM "public"."ops_sources" WHERE "organization_id" = ${targetOrg} AND "id" = ${opsId}::uuid`,
      );
      assert.equal(
        openSecret(String(opsRow!["encrypted_secret"]), parseEncryptionKey(targetAppKey), ["ops.source", targetOrg, opsId, 1]),
        "oeops_hkdf",
      );

      const [connRow] = await conn.db.execute(
        sql`SELECT "encrypted_secrets" FROM "public"."workspace_connections" WHERE "organization_id" = ${targetOrg} AND "id" = ${wsConnId}`,
      );
      assert.deepEqual(
        openSecretRecord(String(connRow!["encrypted_secrets"]), parseEncryptionKey(targetAppKey), [targetOrg, wsConnId, 1]),
        { botToken: "xoxb-hkdf" },
      );
    } finally {
      await conn.close();
    }
  },
);

test(
  "remapOrganizationAndReencryptSecrets rolls back atomically on corrupted ciphertext or target org conflict",
  { skip },
  async () => {
    const conn = createDb(url!);
    try {
      await applyAllMigrations(conn.db);
      await truncateAllPublicTables(conn.db);

      const sourceKeys: EncryptionKeyBundle = {
        agentEncryptionKey: makeKey(0x51),
        appEncryptionKey: makeKey(0x52),
        inboxEncryptionKey: makeKey(0x53),
      };
      const targetKeys: EncryptionKeyBundle = {
        agentEncryptionKey: makeKey(0x61),
        appEncryptionKey: makeKey(0x62),
        inboxEncryptionKey: makeKey(0x63),
      };

      const sourceOrg = "local";
      const targetOrg = "org_atomic_789";
      const nowIso = "2026-12-12T12:00:00.000Z";
      const userId = randomUUID();
      const companyId = randomUUID();
      const mailboxId = randomUUID();

      await conn.db.execute(sql`
        INSERT INTO "public"."auth_user" ("id", "name", "email", "email_verified", "created_at", "updated_at")
        VALUES (${userId}, 'User', 'rollback@example.com', true, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_session" ("policy_version", "id", "token", "user_id", "expires_at", "created_at", "updated_at")
        VALUES ('1', ${randomUUID()}, 'session_must_survive_rollback', ${userId}, ${nowIso}, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."companies" ("organization_id", "id", "name")
        VALUES (${sourceOrg}, ${companyId}, 'Atomic Co')
      `);
      const validSealedApp = sealSecretRecord(
        { agentMailApiKey: "am_valid" },
        parseEncryptionKey(sourceKeys.appEncryptionKey!),
        [sourceOrg, "support", 1],
      );
      await conn.db.execute(sql`
        INSERT INTO "public"."workspace_apps" ("organization_id", "app_id", "enabled", "encrypted_secrets", "secret_keys", "version")
        VALUES (${sourceOrg}, 'support', true, ${validSealedApp}, '["agentMailApiKey"]'::jsonb, 1)
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."inbox_mailboxes" ("organization_id", "id", "owner_id", "name", "credential_version", "webhook_secret_encrypted", "capture_since", "cursor", "next_sync_at")
        VALUES (${sourceOrg}, ${mailboxId}, ${userId}, 'Corrupt Mailbox', 1, 'corrupted.cipher.payload', ${nowIso}, '{"historyId":null,"pageToken":null,"phase":"full","baseline":null}'::jsonb, ${nowIso})
      `);

      // 1. Corrupted ciphertext triggers rollback
      await assert.rejects(() =>
        remapOrganizationAndReencryptSecrets(conn.db, {
          sourceOrganizationId: sourceOrg,
          targetOrganizationId: targetOrg,
          sourceKeys,
          targetKeys,
        }),
      );

      assert.equal(
        Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."companies" WHERE "organization_id" = ${sourceOrg}`))[0]!["cnt"]),
        1,
      );
      assert.equal(
        Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."companies" WHERE "organization_id" = ${targetOrg}`))[0]!["cnt"]),
        0,
      );
      assert.equal(
        Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."auth_session"`))[0]!["cnt"]),
        1,
      );

      // Fix mailbox ciphertext, then test target org conflict rollback
      await conn.db.execute(sql`
        UPDATE "public"."inbox_mailboxes"
        SET "webhook_secret_encrypted" = ${sealSecret("whsec_valid", parseEncryptionKey(sourceKeys.inboxEncryptionKey!), [sourceOrg, mailboxId, 1])}
        WHERE "organization_id" = ${sourceOrg} AND "id" = ${mailboxId}::uuid
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."companies" ("organization_id", "id", "name")
        VALUES (${targetOrg}, ${randomUUID()}, 'Existing Target Co')
      `);

      await assert.rejects(
        () =>
          remapOrganizationAndReencryptSecrets(conn.db, {
            sourceOrganizationId: sourceOrg,
            targetOrganizationId: targetOrg,
            sourceKeys,
            targetKeys,
          }),
        /already exists/,
      );

      assert.equal(
        Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."companies" WHERE "organization_id" = ${sourceOrg}`))[0]!["cnt"]),
        1,
      );
      assert.equal(
        Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."auth_session"`))[0]!["cnt"]),
        1,
      );
    } finally {
      await conn.close();
    }
  },
);

test(
  "remapOrganizationAndReencryptSecrets supports optional agentEncryptionKey fallback, inbox authSecret.trim() parity, multi-org session scoping, and rejects unknown encrypted columns",
  { skip },
  async () => {
    const conn = createDb(url!);
    try {
      await applyAllMigrations(conn.db);
      await truncateAllPublicTables(conn.db);

      const sourceOrg = "local";
      const targetOrg = "org_hardened_999";
      const otherOrg = "org_other_keep";
      const nowIso = "2026-12-12T12:00:00.000Z";
      const targetUserId = randomUUID();
      const otherUserId = randomUUID();
      const mailboxId = randomUUID();

      // Seed two coexisting orgs and their distinct sessions/users
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_user" ("id", "name", "email", "email_verified", "created_at", "updated_at")
        VALUES
          (${targetUserId}, 'Migrating Owner', 'migrating@example.com', true, ${nowIso}, ${nowIso}),
          (${otherUserId}, 'Other Owner', 'other@example.com', true, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_session" ("policy_version", "id", "token", "user_id", "expires_at", "created_at", "updated_at")
        VALUES
          ('1', ${randomUUID()}, 'target_user_session', ${targetUserId}, ${nowIso}, ${nowIso}, ${nowIso}),
          ('1', ${randomUUID()}, 'other_user_session', ${otherUserId}, ${nowIso}, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_verification" ("id", "identifier", "value", "expires_at", "created_at", "updated_at")
        VALUES (${randomUUID()}, 'other@example.com', '654321', ${nowIso}, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_rate_limit" ("id", "key", "count", "last_request")
        VALUES (${randomUUID()}, 'rl:other:127.0.0.1', 2, ${Date.now()})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."memberships" ("organization_id", "user_id", "role")
        VALUES
          (${sourceOrg}, ${targetUserId}, 'owner'),
          (${otherOrg}, ${otherUserId}, 'owner')
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."workspace_setup" ("organization_id", "completed_at")
        VALUES (${sourceOrg}, ${nowIso}), (${otherOrg}, ${nowIso})
      `);

      // Auth secret with leading/trailing whitespace: platform.ts trims authSecret before HKDF for Inbox
      const paddedSourceAuthSecret = "  trimmed-inbox-auth-secret-32chars  ";
      const paddedTargetAuthSecret = "  trimmed-target-auth-secret-32chars  ";
      const srcInboxKey = hkdfKey(paddedSourceAuthSecret.trim(), "owneverything:inbox:encryption-v1");
      const dstInboxKey = hkdfKey(paddedTargetAuthSecret.trim(), "owneverything:inbox:encryption-v1");
      // agents_profiles fallback uses untrimmed authSecret via resolveAppEncryptionKey()
      const srcAppHkdfKey = hkdfKey(paddedSourceAuthSecret, "owneverything:workspace-apps:v1");
      const dstAppKey = makeKey(0x71);

      await conn.db.execute(sql`
        INSERT INTO "public"."inbox_mailboxes" (
          "organization_id", "id", "owner_id", "name",
          "credential_version", "webhook_secret_encrypted",
          "capture_since", "cursor", "next_sync_at"
        )
        VALUES (
          ${sourceOrg}, ${mailboxId}, ${targetUserId}, 'Trimmed Inbox',
          1, ${sealSecret("whsec_trimmed_parity", srcInboxKey, [sourceOrg, mailboxId, 1])},
          ${nowIso}, '{"historyId":null,"pageToken":null,"phase":"full","baseline":null}'::jsonb, ${nowIso}
        )
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."agents_profiles" (
          "organization_id", "agent_id", "runner_kind",
          "encrypted_webhook_secret", "version", "created_at", "updated_at"
        )
        VALUES (
          ${sourceOrg}, 'agent:fallback', 'webhook',
          ${sealSecret("whsec_profile_fallback", srcAppHkdfKey, [sourceOrg, "agent:fallback", 1])},
          1, ${nowIso}, ${nowIso}
        )
      `);

      // Guard test: unknown encrypted column on a future module table with non-null row fails closed
      await conn.db.execute(sql.raw(`
        CREATE TABLE IF NOT EXISTS "public"."future_module_secrets" (
          "organization_id" text NOT NULL,
          "id" text NOT NULL,
          "encrypted_payload" text,
          PRIMARY KEY ("organization_id", "id")
        )
      `));
      try {
        await conn.db.execute(sql`
          INSERT INTO "public"."future_module_secrets" ("organization_id", "id", "encrypted_payload")
          VALUES (${sourceOrg}, 'fut_1', 'some-sealed-payload')
        `);
        await assert.rejects(
          () =>
            remapOrganizationAndReencryptSecrets(conn.db, {
              sourceOrganizationId: sourceOrg,
              targetOrganizationId: targetOrg,
              sourceKeys: { authSecret: paddedSourceAuthSecret },
              targetKeys: { appEncryptionKey: dstAppKey, authSecret: paddedTargetAuthSecret },
            }),
          /future_module_secrets\.encrypted_payload/,
        );

        // Remove non-null value so unknown column has only NULL rows and migration proceeds
        await conn.db.execute(sql`
          DELETE FROM "public"."future_module_secrets" WHERE "organization_id" = ${sourceOrg}
        `);
      } finally {
        await conn.db.execute(sql.raw(`DROP TABLE IF EXISTS "public"."future_module_secrets"`));
      }

      // Migrate with agentEncryptionKey completely omitted (testing optional agentEncryptionKey + fallbacks)
      const report = await withBogusProcessEnvKeys(() =>
        remapOrganizationAndReencryptSecrets(conn.db, {
          sourceOrganizationId: sourceOrg,
          targetOrganizationId: targetOrg,
          sourceKeys: { authSecret: paddedSourceAuthSecret },
          targetKeys: { appEncryptionKey: dstAppKey, authSecret: paddedTargetAuthSecret },
        }),
      );

      assert.equal(report.secretsReencrypted["inbox_mailboxes"], 1);
      assert.equal(report.secretsReencrypted["agents_profiles"], 1);

      // Verify Inbox authSecret.trim() parity (targetKeys has appEncryptionKey so resolveInboxBundleKey uses appEncryptionKey;
      // also test authSecret-only target separately below). Here verify agents_profiles used dstAppKey:
      const [profileRow] = await conn.db.execute(
        sql`SELECT "encrypted_webhook_secret" FROM "public"."agents_profiles" WHERE "organization_id" = ${targetOrg} AND "agent_id" = 'agent:fallback'`,
      );
      assert.equal(
        openSecret(String(profileRow!["encrypted_webhook_secret"]), parseEncryptionKey(dstAppKey), [targetOrg, "agent:fallback", 1]),
        "whsec_profile_fallback",
      );

      // Multi-org session isolation: targetUserId's session deleted, otherUserId's session & global verification/rate_limit preserved!
      const sessions = await conn.db.execute(
        sql`SELECT "token", "user_id" FROM "public"."auth_session"`,
      );
      assert.equal(sessions.length, 1);
      assert.equal(String(sessions[0]!["token"]), "other_user_session");
      assert.equal(String(sessions[0]!["user_id"]), otherUserId);
      assert.equal(Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."auth_verification"`))[0]!["cnt"]), 1);
      assert.equal(Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."auth_rate_limit"`))[0]!["cnt"]), 1);

      // Verify target authSecret.trim() parity when targetKeys has ONLY authSecret
      const finalOrg = "org_hardened_trimmed_target";
      await remapOrganizationAndReencryptSecrets(conn.db, {
        sourceOrganizationId: targetOrg,
        targetOrganizationId: finalOrg,
        sourceKeys: { appEncryptionKey: dstAppKey },
        targetKeys: { authSecret: paddedTargetAuthSecret },
      });
      const [mbFinal] = await conn.db.execute(
        sql`SELECT "webhook_secret_encrypted" FROM "public"."inbox_mailboxes" WHERE "organization_id" = ${finalOrg} AND "id" = ${mailboxId}::uuid`,
      );
      assert.equal(
        openSecret(String(mbFinal!["webhook_secret_encrypted"]), dstInboxKey, [finalOrg, mailboxId, 1]),
        "whsec_trimmed_parity",
      );
    } finally {
      await conn.close();
    }
  },
);

test(
  "remapOrganizationAndReencryptSecrets supports allowSameOrganization: true while preserving organizationId and rotating auth-secret-derived keys",
  { skip },
  async () => {
    const conn = createDb(url!);
    try {
      await applyAllMigrations(conn.db);
      await truncateAllPublicTables(conn.db);

      const orgId = `org_same_${randomUUID()}`;
      const decoyOrg = `org_decoy_${randomUUID()}`;
      const userId = randomUUID();
      const decoyUserId = randomUUID();
      const nowIso = "2026-12-12T12:00:00.000Z";

      const oldAgentKey = makeKey(0x31);
      const newAgentKey = makeKey(0x41);
      const oldAuthSecret = "old-cloud-auth-secret-at-least-32-bytes";
      const rotatedAuthSecret = "rotated-selfhost-auth-secret-32-bytes";

      const oldAppKey = hkdfKey(oldAuthSecret, "owneverything:workspace-apps:v1");
      const oldConnKey = hkdfKey(oldAuthSecret, "owneverything:workspace-connections:v1");
      const oldInboxKey = hkdfKey(oldAuthSecret, "owneverything:inbox:encryption-v1");

      const newAppKey = hkdfKey(rotatedAuthSecret, "owneverything:workspace-apps:v1");
      const newConnKey = hkdfKey(rotatedAuthSecret, "owneverything:workspace-connections:v1");
      const newInboxKey = hkdfKey(rotatedAuthSecret, "owneverything:inbox:encryption-v1");

      await conn.db.execute(sql`
        INSERT INTO "public"."auth_user" ("id", "name", "email", "email_verified", "created_at", "updated_at")
        VALUES
          (${userId}, 'Same Org Owner', 'same@example.com', true, ${nowIso}, ${nowIso}),
          (${decoyUserId}, 'Decoy Owner', 'decoy@example.com', true, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."auth_session" ("policy_version", "id", "token", "user_id", "expires_at", "created_at", "updated_at")
        VALUES
          ('1', ${randomUUID()}, 'tok_same_org_old', ${userId}, ${nowIso}, ${nowIso}, ${nowIso}),
          ('1', ${randomUUID()}, 'tok_decoy_keep', ${decoyUserId}, ${nowIso}, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."memberships" ("organization_id", "user_id", "role")
        VALUES
          (${orgId}, ${userId}, 'owner'),
          (${decoyOrg}, ${decoyUserId}, 'owner')
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."companies" ("organization_id", "id", "name")
        VALUES (${orgId}, ${randomUUID()}, 'Same Org Co')
      `);

      const wsConnId = randomUUID();
      const agentConnId = randomUUID();
      const mailboxId = randomUUID();
      const opsSourceId = randomUUID();
      const extAppId = randomUUID();
      const oauthStateId = randomUUID();

      await conn.db.execute(sql`
        INSERT INTO "public"."workspace_apps" ("organization_id", "app_id", "enabled", "encrypted_secrets", "secret_keys", "version")
        VALUES (${orgId}, 'support', true, ${sealSecretRecord({ agentMailApiKey: "am_same_1" }, oldAppKey, [orgId, "support", 1])}, '["agentMailApiKey"]'::jsonb, 1)
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."workspace_connections" ("id", "organization_id", "domain", "provider", "label", "kind", "encrypted_secrets", "secret_keys", "secret_version")
        VALUES (${wsConnId}, ${orgId}, 'chat', 'slack', 'Slack', 'oauth2', ${sealSecretRecord({ accessToken: "xoxb-same" }, oldConnKey, [orgId, wsConnId, 1])}, '["accessToken"]'::jsonb, 1)
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."agents_connections" ("organization_id", "id", "name", "provider", "models", "encrypted_key", "version", "status", "created_at", "updated_at")
        VALUES (${orgId}, ${agentConnId}, 'Anthropic', 'anthropic', '[]'::jsonb, ${sealSecret("sk-ant-same", parseEncryptionKey(oldAgentKey), [orgId, agentConnId, 1])}, 1, 'validated', ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."agents_profiles" ("organization_id", "agent_id", "runner_kind", "encrypted_webhook_secret", "version", "created_at", "updated_at")
        VALUES (${orgId}, 'agent:same', 'webhook', ${sealSecret("whsec_agent_same", parseEncryptionKey(oldAgentKey), [orgId, "agent:same", 1])}, 1, ${nowIso}, ${nowIso})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."inbox_mailboxes" (
          "organization_id", "id", "owner_id", "name", "email",
          "credential", "credential_version", "provider",
          "webhook_secret_encrypted", "api_key_encrypted",
          "capture_since", "cursor", "next_sync_at"
        )
        VALUES (
          ${orgId}, ${mailboxId}, ${userId}, 'Same Mailbox', 'same@example.com',
          ${sealSecret("cred_same", oldInboxKey, [orgId, mailboxId, 1])}, 1, 'gmail',
          ${sealSecret("wh_same", oldInboxKey, [orgId, mailboxId, 1])},
          ${sealSecret("api_same", oldInboxKey, [orgId, mailboxId, 1])},
          ${nowIso}, '{"historyId":null,"pageToken":null,"phase":"full","baseline":null}'::jsonb, ${nowIso}
        )
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."inbox_oauth_states" ("organization_id", "id", "mailbox_id", "owner_id", "credential_version", "verifier", "expires_at", "consumed", "completed")
        VALUES (${orgId}, ${oauthStateId}, ${mailboxId}, ${userId}, 1, ${sealSecret("pkce_same", oldInboxKey, [orgId, oauthStateId, 1])}, ${nowIso}, false, false)
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."ops_sources" ("organization_id", "id", "key", "name", "encrypted_secret", "secret_version", "created_by")
        VALUES (${orgId}, ${opsSourceId}, 'pagerduty', 'PD', ${sealSecret("oeops_same", oldAppKey, ["ops.source", orgId, opsSourceId, 1])}, 1, ${userId})
      `);
      await conn.db.execute(sql`
        INSERT INTO "public"."remote_external_apps" ("organization_id", "id", "slug", "agent_id", "manifest", "state", "encrypted_secrets", "secret_keys", "secrets_version", "registered_by", "version")
        VALUES (${orgId}, ${extAppId}, 'same-ext', 'agent:same', '{"schemaVersion":2,"id":"same-ext","name":"Ext","version":"1.0.0"}'::jsonb, 'enabled', ${sealSecret(JSON.stringify({ webhookSecret: "wh_ext_same", setupSecrets: { k: "v" } }), parseEncryptionKey(oldAgentKey), [orgId, extAppId, 1])}, '["k"]'::jsonb, 1, ${userId}, 1)
      `);

      const fksBefore = await listPublicForeignKeys(conn.db);
      const report = await withBogusProcessEnvKeys(() =>
        remapOrganizationAndReencryptSecrets(conn.db, {
          sourceOrganizationId: orgId,
          targetOrganizationId: orgId,
          allowSameOrganization: true,
          sourceKeys: { agentEncryptionKey: oldAgentKey, authSecret: oldAuthSecret },
          targetKeys: { agentEncryptionKey: newAgentKey, authSecret: rotatedAuthSecret },
        }),
      );

      assert.equal(report.sourceOrganizationId, orgId);
      assert.equal(report.targetOrganizationId, orgId);
      assert.deepEqual(report.tablesUpdated, []);
      assert.deepEqual(report.rowsRemapped, {});
      assert.deepEqual(report.secretsReencrypted, {
        workspace_apps: 1,
        workspace_connections: 1,
        agents_connections: 1,
        agents_profiles: 1,
        inbox_mailboxes: 3,
        ops_sources: 1,
        remote_external_apps: 1,
      });

      // organizationId preserved, FKs intact, ephemeral session for org cleared while decoy preserved
      assert.equal(
        Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."companies" WHERE "organization_id" = ${orgId}`))[0]!["cnt"]),
        1,
      );
      assert.deepEqual(await listPublicForeignKeys(conn.db), fksBefore);
      const sessions = await conn.db.execute(sql`SELECT "token" FROM "public"."auth_session"`);
      assert.deepEqual(sessions.map((r) => r["token"]), ["tok_decoy_keep"]);
      assert.equal(
        Number((await conn.db.execute(sql`SELECT count(*)::int AS cnt FROM "public"."inbox_oauth_states" WHERE "organization_id" = ${orgId}`))[0]!["cnt"]),
        0,
      );

      // Verify old keys fail and rotated target keys decrypt cleanly under preserved orgId
      const [appRow] = await conn.db.execute(
        sql`SELECT "encrypted_secrets" FROM "public"."workspace_apps" WHERE "organization_id" = ${orgId} AND "app_id" = 'support'`,
      );
      assert.throws(() => openSecretRecord(String(appRow!["encrypted_secrets"]), oldAppKey, [orgId, "support", 1]));
      assert.deepEqual(
        openSecretRecord(String(appRow!["encrypted_secrets"]), newAppKey, [orgId, "support", 1]),
        { agentMailApiKey: "am_same_1" },
      );

      const [connRow] = await conn.db.execute(
        sql`SELECT "encrypted_secrets" FROM "public"."workspace_connections" WHERE "organization_id" = ${orgId} AND "id" = ${wsConnId}`,
      );
      assert.throws(() => openSecretRecord(String(connRow!["encrypted_secrets"]), oldConnKey, [orgId, wsConnId, 1]));
      assert.deepEqual(
        openSecretRecord(String(connRow!["encrypted_secrets"]), newConnKey, [orgId, wsConnId, 1]),
        { accessToken: "xoxb-same" },
      );

      const [agentConnRow] = await conn.db.execute(
        sql`SELECT "encrypted_key" FROM "public"."agents_connections" WHERE "organization_id" = ${orgId} AND "id" = ${agentConnId}::uuid`,
      );
      assert.throws(() => openSecret(String(agentConnRow!["encrypted_key"]), parseEncryptionKey(oldAgentKey), [orgId, agentConnId, 1]));
      assert.equal(
        openSecret(String(agentConnRow!["encrypted_key"]), parseEncryptionKey(newAgentKey), [orgId, agentConnId, 1]),
        "sk-ant-same",
      );

      const [mbRow] = await conn.db.execute(
        sql`SELECT "credential", "webhook_secret_encrypted", "api_key_encrypted" FROM "public"."inbox_mailboxes" WHERE "organization_id" = ${orgId} AND "id" = ${mailboxId}::uuid`,
      );
      assert.throws(() => openSecret(String(mbRow!["credential"]), oldInboxKey, [orgId, mailboxId, 1]));
      assert.equal(openSecret(String(mbRow!["credential"]), newInboxKey, [orgId, mailboxId, 1]), "cred_same");
      assert.equal(openSecret(String(mbRow!["webhook_secret_encrypted"]), newInboxKey, [orgId, mailboxId, 1]), "wh_same");
      assert.equal(openSecret(String(mbRow!["api_key_encrypted"]), newInboxKey, [orgId, mailboxId, 1]), "api_same");

      const [opsRow] = await conn.db.execute(
        sql`SELECT "encrypted_secret" FROM "public"."ops_sources" WHERE "organization_id" = ${orgId} AND "id" = ${opsSourceId}::uuid`,
      );
      assert.throws(() => openSecret(String(opsRow!["encrypted_secret"]), oldAppKey, ["ops.source", orgId, opsSourceId, 1]));
      assert.equal(openSecret(String(opsRow!["encrypted_secret"]), newAppKey, ["ops.source", orgId, opsSourceId, 1]), "oeops_same");

      const [extRow] = await conn.db.execute(
        sql`SELECT "encrypted_secrets" FROM "public"."remote_external_apps" WHERE "organization_id" = ${orgId} AND "id" = ${extAppId}`,
      );
      assert.throws(() => openSecret(String(extRow!["encrypted_secrets"]), parseEncryptionKey(oldAgentKey), [orgId, extAppId, 1]));
      assert.deepEqual(
        JSON.parse(openSecret(String(extRow!["encrypted_secrets"]), parseEncryptionKey(newAgentKey), [orgId, extAppId, 1])),
        { webhookSecret: "wh_ext_same", setupSecrets: { k: "v" } },
      );
    } finally {
      await conn.close();
    }
  },
);

test(
  "remapOrganizationAndReencryptSecrets acquires table locks before reading secret columns so concurrent writers cannot insert old-key ciphertexts",
  { skip },
  async () => {
    const conn = createDb(url!);
    const writerConn = createDb(url!);
    const origTransaction = conn.db.transaction.bind(conn.db);
    let releaseSelect: () => void = () => {};
    try {
      await applyAllMigrations(conn.db);
      await truncateAllPublicTables(conn.db);

      const sourceOrg = `local_${randomUUID()}`;
      const targetOrg = `org_locked_${randomUUID()}`;
      const oldAppKey = parseEncryptionKey(makeKey(0x31));
      const newAppKey = parseEncryptionKey(makeKey(0x41));
      const oldConnKey = parseEncryptionKey(makeKey(0x32));
      const newConnKey = parseEncryptionKey(makeKey(0x42));

      await conn.db.execute(sql`
        INSERT INTO "public"."workspace_apps" ("organization_id", "app_id", "enabled", "encrypted_secrets", "secret_keys", "version")
        VALUES (${sourceOrg}, 'support', true, ${sealSecretRecord({ agentMailApiKey: "am_lock_1" }, oldAppKey, [sourceOrg, "support", 1])}, '["agentMailApiKey"]'::jsonb, 1)
      `);

      // Pause remap right as it begins reading workspace_apps secrets (after LOCK TABLE has run).
      let intercepted = false;
      let signalSelectEntered!: () => void;
      const selectEntered = new Promise<void>((resolve) => {
        signalSelectEntered = resolve;
      });
      const selectReleased = new Promise<void>((resolve) => {
        releaseSelect = resolve;
      });
      conn.db.transaction = ((
        cb: (tx: Parameters<Parameters<typeof origTransaction>[0]>[0]) => Promise<unknown>,
        config?: Parameters<typeof origTransaction>[1],
      ) => {
        conn.db.transaction = origTransaction;
        return origTransaction((tx) => {
          const origExecute = tx.execute.bind(tx);
          tx.execute = (async (query: Parameters<typeof origExecute>[0]) => {
            const serialized = JSON.stringify(query);
            if (
              !intercepted &&
              serialized.includes("encrypted_secrets") &&
              serialized.includes("workspace_apps")
            ) {
              intercepted = true;
              tx.execute = origExecute;
              signalSelectEntered();
              await selectReleased;
            }
            return origExecute(query);
          }) as unknown as typeof tx.execute;
          return cb(tx);
        }, config);
      }) as typeof conn.db.transaction;

      const remapPromise = remapOrganizationAndReencryptSecrets(conn.db, {
        sourceOrganizationId: sourceOrg,
        targetOrganizationId: targetOrg,
        sourceKeys: {
          appEncryptionKey: oldAppKey.toString("base64"),
          connectionEncryptionKey: oldConnKey.toString("base64"),
        },
        targetKeys: {
          appEncryptionKey: newAppKey.toString("base64"),
          connectionEncryptionKey: newConnKey.toString("base64"),
        },
      });

      await selectEntered;

      // Start concurrent writer inserting an old-key ciphertext into workspace_connections.
      // Because LOCK TABLE ran BEFORE secret SELECTs, this INSERT must block until remap commits.
      const lateConnId = `conn_${randomUUID()}`;
      let writerSettledEarly = false;
      const writerPromise = writerConn.db
        .execute(sql`
          INSERT INTO "public"."workspace_connections" ("id", "organization_id", "domain", "provider", "label", "kind", "encrypted_secrets", "secret_keys", "secret_version")
          VALUES (${lateConnId}, ${sourceOrg}, 'chat', 'slack', 'Late', 'oauth2', ${sealSecretRecord({ accessToken: "late_tok" }, oldConnKey, [sourceOrg, lateConnId, 1])}, '["accessToken"]'::jsonb, 1)
        `)
        .then(() => {
          writerSettledEarly = true;
        });

      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        writerSettledEarly,
        false,
        "Concurrent writer must block on SHARE ROW EXCLUSIVE lock acquired before secret SELECTs",
      );

      releaseSelect();
      await remapPromise;
      await writerPromise;

      const targetConns = await conn.db.execute(
        sql`SELECT "id" FROM "public"."workspace_connections" WHERE "organization_id" = ${targetOrg}`,
      );
      assert.equal(targetConns.length, 0);
      const targetApps = await conn.db.execute(
        sql`SELECT "encrypted_secrets" FROM "public"."workspace_apps" WHERE "organization_id" = ${targetOrg} AND "app_id" = 'support'`,
      );
      assert.deepEqual(
        openSecretRecord(String(targetApps[0]!["encrypted_secrets"]), newAppKey, [targetOrg, "support", 1]),
        { agentMailApiKey: "am_lock_1" },
      );
    } finally {
      conn.db.transaction = origTransaction;
      releaseSelect?.();
      await writerConn.close();
      await conn.close();
    }
  },
);
