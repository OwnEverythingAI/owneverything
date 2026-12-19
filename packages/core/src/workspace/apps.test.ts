import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  APP_CATALOG,
  APP_OWNED_PERMISSIONS,
  BatchApproveWorkspaceApprovalsResult,
  CATALOG_APP_IDS,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  STARTER_APP_IDS,
  WorkspaceAppView,
  WorkspaceApproval,
  appIdForPlugin,
  filterPermissionsByEnabledApps,
  getAppCatalogEntry,
  workspaceAppEvents,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  AttributeRegistry,
  type Principal,
} from "../actions/registry.ts";
import { ActionRuntime } from "../actions/runtime.ts";
import { createAuth, requirePrincipal, type AuthConfig } from "../auth/index.ts";
import { setMembership } from "../auth/admin.ts";
import { user } from "../auth/schema.ts";
import { ConfigurationRegistry } from "../configuration/registry.ts";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import { actionFailures, actionReceipts } from "../db/records.ts";
import { outbox } from "../db/schema.ts";
import { InMemoryEventBus } from "../events/in-memory.ts";
import { PostgresOutboxEventBus } from "../events/postgres-outbox.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { PortRegistry } from "../plugins/ports.ts";
import {
  ScheduledJobRegistry,
  runScheduledJobs,
} from "../plugins/schedules.ts";
import {
  ensureWorkspaceAppEnabledInTx,
  isAppEnabled,
  listEnabledAppIds,
  openAppSecrets,
  readAppSecrets,
  setWorkspaceAppEnabled,
  validateSafeDefaultValue,
  validateSafeDefaultsInput,
} from "./apps.ts";
import { workspacePlugin } from "./plugin.ts";

test("APP_CATALOG defines starter vs catalog defaults, plugin mappings, and permission filtering", () => {
  assert.deepEqual([...STARTER_APP_IDS], [
    "projects",
    "documents",
    "memory",
    "agents",
  ]);
  assert.deepEqual([...CATALOG_APP_IDS], [
    "crm",
    "support",
    "messaging",
    "calendar",
    "inbox",
    "github",
    "ops",
    "reports",
    "automations",
    "remote-plugins",
    "capture",
    "billing",
    "broadcasts",
    "outbound",
    "studio",
  ]);
  assert.equal(APP_CATALOG.length, 19);
  for (const id of STARTER_APP_IDS) {
    const entry = getAppCatalogEntry(id);
    assert.ok(entry);
    assert.equal(entry.starter, true);
    assert.equal(entry.defaultEnabled, true);
  }
  for (const id of CATALOG_APP_IDS) {
    const entry = getAppCatalogEntry(id);
    assert.ok(entry);
    assert.equal(entry.starter, false);
    assert.equal(entry.defaultEnabled, false);
  }
  assert.equal(appIdForPlugin("memory-slack-outbound"), "memory");
  assert.equal(appIdForPlugin("agents-managed-anthropic"), "agents");
  assert.equal(appIdForPlugin("agents-managed-openai"), "agents");
  assert.equal(appIdForPlugin("inbox-gmail"), "inbox");
  assert.equal(appIdForPlugin("remote-plugins-local"), "remote-plugins");
  assert.equal(appIdForPlugin("workspace"), null);
  assert.equal(appIdForPlugin("team"), null);
  assert.equal(appIdForPlugin("deal-approval"), null);

  for (const corePerm of [
    "customer:read",
    "customer:write",
    "person:read",
    "person:write",
    "configuration:publish",
    "member:read",
    "agent:manage",
    "notification:read",
    "notification:create",
    "audit:read",
    "record-activity:read",
    "team:manage",
    "app:manage",
  ]) {
    assert.equal(Object.hasOwn(APP_OWNED_PERMISSIONS, corePerm), false, corePerm);
  }

  const filtered = filterPermissionsByEnabledApps(
    [
      "customer:read",
      "person:write",
      "configuration:publish",
      "app:manage",
      "custom:approve",
      "project:read",
      "deal:read",
      "support:write",
      "remote-plugins:manage",
    ],
    STARTER_APP_IDS,
  );
  assert.deepEqual(filtered, [
    "customer:read",
    "person:write",
    "configuration:publish",
    "app:manage",
    "custom:approve",
    "project:read",
  ]);

  // Verify safeDefault allowlist never includes secrets, URLs, routing IDs, or security toggles.
  const safeDefaultKeys = APP_CATALOG.flatMap((entry) =>
    entry.fields
      .filter((f) => f.safeDefault === true)
      .map((f) => `${entry.id}.${f.key}`),
  ).sort();
  assert.deepEqual(safeDefaultKeys, [
    "agents.defaultModel",
    "automations.maxConcurrentRuns",
    "billing.defaultCurrency",
    "billing.defaultDueDays",
    "billing.paymentTermsNote",
    "broadcasts.defaultFromName",
    "calendar.defaultTimeZone",
    "capture.defaultConfirmationFromName",
    "crm.defaultCurrency",
    "documents.defaultVisibility",
    "github.defaultOwner",
    "ops.defaultSourceKey",
    "outbound.defaultSendWindowTz",
    "projects.defaultKeyPrefix",
    "studio.defaultTimeZone",
    "studio.defaultUtmSource",
    "support.defaultSlaHours",
  ]);
  for (const entry of APP_CATALOG) {
    for (const field of entry.fields) {
      if (field.type === "secret" || field.type === "url" || field.type === "boolean") {
        assert.notEqual(field.safeDefault, true, `${entry.id}.${field.key} must not be safeDefault`);
      }
    }
  }
});

test("billing safeDefault validation accepts valid defaults and rejects non-safe fields and invalid values", () => {
  assert.doesNotThrow(() => {
    validateSafeDefaultValue("billing", "defaultCurrency", "USD");
    validateSafeDefaultValue("billing", "defaultCurrency", "EUR");
    validateSafeDefaultValue("billing", "defaultDueDays", "1");
    validateSafeDefaultValue("billing", "defaultDueDays", "30");
    validateSafeDefaultValue("billing", "defaultDueDays", "365");
    validateSafeDefaultValue("billing", "paymentTermsNote", "Net 30");
    validateSafeDefaultsInput({
      appId: "billing",
      defaults: {
        defaultCurrency: "GBP",
        defaultDueDays: "14",
        paymentTermsNote: "Due within 14 days",
      },
    });
    validateSafeDefaultsInput({
      appId: "billing",
      clearKeys: ["defaultCurrency", "defaultDueDays", "paymentTermsNote"],
    });
  });

  for (const [key, value] of [
    ["defaultCurrency", "usd"],
    ["defaultCurrency", "US"],
    ["defaultCurrency", "USDD"],
    ["defaultCurrency", 123 as never],
    ["defaultDueDays", "0"],
    ["defaultDueDays", "-5"],
    ["defaultDueDays", "01"],
    ["defaultDueDays", "366"],
    ["defaultDueDays", "30d"],
    ["paymentTermsNote", ""],
    ["paymentTermsNote", "   "],
    ["paymentTermsNote", "Line 1\nLine 2"],
    ["paymentTermsNote", "Line 1\rLine 2"],
    ["paymentTermsNote", "Null\0Byte"],
    ["paymentTermsNote", "x".repeat(401)],
  ] as const) {
    assert.throws(
      () => validateSafeDefaultValue("billing", key, value),
      (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
      `${key}=${String(value)}`,
    );
  }

  for (const bad of [
    { appId: "billing" as const, defaults: { emailFromAddress: "billing@example.com" } },
    { appId: "billing" as const, clearKeys: ["emailFromAddress"] },
    { appId: "billing" as const, defaults: { emailApiKey: "secret-val" } },
    { appId: "billing" as const, clearKeys: ["emailApiKey"] },
    { appId: "billing" as const, defaults: { providerApiKey: "secret-val" } },
    { appId: "billing" as const, clearKeys: ["providerApiKey"] },
    { appId: "billing" as const, defaults: { providerWebhookSecret: "secret-val" } },
    { appId: "billing" as const, clearKeys: ["providerWebhookSecret"] },
  ]) {
    assert.throws(
      () => validateSafeDefaultsInput(bad),
      (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
      JSON.stringify(bad),
    );
  }
});

test("broadcasts safeDefault validation accepts valid defaults and rejects non-safe fields and invalid values", () => {
  assert.doesNotThrow(() => {
    validateSafeDefaultValue("broadcasts", "defaultFromName", "Updates Team");
    validateSafeDefaultValue("broadcasts", "defaultFromName", "Product Updates");
    validateSafeDefaultValue("capture", "defaultConfirmationFromName", "Acme Updates");
    validateSafeDefaultsInput({
      appId: "capture",
      defaults: { defaultConfirmationFromName: "Acme Updates" },
    });
    validateSafeDefaultsInput({
      appId: "broadcasts",
      defaults: { defaultFromName: "Updates Team" },
    });
    validateSafeDefaultsInput({
      appId: "broadcasts",
      clearKeys: ["defaultFromName"],
    });
  });

  for (const [key, value] of [
    ["defaultFromName", ""],
    ["defaultFromName", "   "],
    ["defaultFromName", "Line 1\nLine 2"],
    ["defaultFromName", "Line 1\rLine 2"],
    ["defaultFromName", "Null\0Byte"],
    ["defaultFromName", "Tab\tName"],
    ["defaultFromName", "Updates <evil@example.com>"],
    ["defaultFromName", "updates@example.com"],
    ["defaultFromName", "x".repeat(121)],
    ["defaultFromName", 123 as never],
  ] as const) {
    assert.throws(
      () => validateSafeDefaultValue("broadcasts", key, value),
      (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
      `${key}=${String(value)}`,
    );
  }

  for (const bad of [
    { appId: "broadcasts" as const, defaults: { defaultFromEmail: "updates@example.com" } },
    { appId: "broadcasts" as const, clearKeys: ["defaultFromEmail"] },
    { appId: "broadcasts" as const, defaults: { replyToEmail: "replies@example.com" } },
    { appId: "broadcasts" as const, clearKeys: ["replyToEmail"] },
    { appId: "broadcasts" as const, defaults: { emailApiKey: "secret-val" } },
    { appId: "broadcasts" as const, clearKeys: ["emailApiKey"] },
    { appId: "broadcasts" as const, defaults: { unsubscribeSigningSecret: "secret-val" } },
    { appId: "broadcasts" as const, clearKeys: ["unsubscribeSigningSecret"] },
  ]) {
    assert.throws(
      () => validateSafeDefaultsInput(bad),
      (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
      JSON.stringify(bad),
    );
  }
});

test("studio safeDefault validation accepts valid defaults and rejects non-safe fields and invalid values", () => {
  assert.doesNotThrow(() => {
    validateSafeDefaultValue("studio", "defaultTimeZone", "UTC");
    validateSafeDefaultValue("studio", "defaultTimeZone", "America/New_York");
    validateSafeDefaultValue("studio", "defaultUtmSource", "newsletter");
    validateSafeDefaultValue("studio", "defaultUtmSource", "linkedin-organic");
    validateSafeDefaultsInput({
      appId: "studio",
      defaults: {
        defaultTimeZone: "Europe/London",
        defaultUtmSource: "weekly_digest",
      },
    });
    validateSafeDefaultsInput({
      appId: "studio",
      clearKeys: ["defaultTimeZone", "defaultUtmSource"],
    });
  });

  for (const [key, value] of [
    ["defaultTimeZone", ""],
    ["defaultTimeZone", "Not/A_Zone"],
    ["defaultUtmSource", ""],
    ["defaultUtmSource", "   "],
    ["defaultUtmSource", "with spaces"],
    ["defaultUtmSource", "line\nbreak"],
    ["defaultUtmSource", "null\0byte"],
    ["defaultUtmSource", "x".repeat(121)],
    ["defaultUtmSource", 123 as never],
  ] as const) {
    assert.throws(
      () => validateSafeDefaultValue("studio", key, value),
      (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
      `${key}=${String(value)}`,
    );
  }

  for (const bad of [
    { appId: "studio" as const, defaults: { allowedLandingHosts: "example.com" } },
    { appId: "studio" as const, clearKeys: ["allowedLandingHosts"] },
  ]) {
    assert.throws(
      () => validateSafeDefaultsInput(bad),
      (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
      JSON.stringify(bad),
    );
  }
});

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
let db: Db;
let close: (() => Promise<void>) | undefined;

before(async () => {
  if (!url) return;
  ({ db, close } = createDb(url));
  await migrateCore(db);
});
after(async () => {
  await close?.();
});

async function createUser(
  organizationId: string,
  role: "owner" | "editor" | "viewer" | null,
) {
  const id = randomUUID();
  const now = new Date();
  await db.insert(user).values({
    id,
    name: `User ${role ?? "outsider"}`,
    email: `${id}@example.test`,
    createdAt: now,
    updatedAt: now,
  });
  if (role) await setMembership(db, organizationId, id, role);
  return id;
}

function buildTestRuntime() {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db);
  const schedules = new ScheduledJobRegistry(plugins);
  plugins.register(workspacePlugin.manifest);
  workspacePlugin.install({
    configurations: new ConfigurationRegistry(),
    actions,
    attributes: new AttributeRegistry(plugins),
    bus: bus.forSubscriber("workspace"),
    execute: (...args) => runtime.execute(...args),
    ports: new PortRegistry(plugins),
    schedules,
  });

  // Synthetic plugins matching catalog/custom IDs to verify Dimensions 3, 4, 5 without importing modules/*.
  plugins.register({
    name: "crm",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: ["customer"],
    permissions: ["deal:read", "deal:write"],
    publishes: [],
    subscribes: [],
    actions: ["crm.ping", "crm.mutate"],
  });
  actions.register("crm", {
    name: "crm.ping",
    description: "Read test",
    permission: "deal:read",
    mutation: false,
    input: z.strictObject({}),
    output: z.object({ ok: z.literal(true) }),
    handler: async () => ({ ok: true as const }),
  });
  actions.register("crm", {
    name: "crm.mutate",
    description: "Write test",
    permission: "deal:write",
    mutation: true,
    input: z.strictObject({}),
    output: z.object({ ok: z.literal(true) }),
    handler: async () => ({ ok: true as const }),
  });

  plugins.register({
    name: "support",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["support:sla"],
    publishes: [],
    subscribes: [],
    actions: ["support.sla.sweep"],
  });
  let slaRuns = 0;
  actions.register("support", {
    name: "support.sla.sweep",
    description: "Scheduled job test",
    permission: "support:sla",
    mutation: true,
    input: z.strictObject({}),
    output: z.object({ ran: z.number() }),
    handler: async () => {
      slaRuns++;
      return { ran: slaRuns };
    },
  });
  schedules.register("support", {
    action: "support.sla.sweep",
    intervalMs: 60_000,
    permissions: ["support:sla"],
  });

  plugins.register({
    name: "custom-plugin",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["custom:read", "support:sla"],
    publishes: [],
    subscribes: [],
    actions: ["custom-plugin.ping", "custom-plugin.invoke-support"],
  });
  actions.register("custom-plugin", {
    name: "custom-plugin.ping",
    description: "Custom plugin action",
    permission: "custom:read",
    mutation: false,
    input: z.strictObject({}),
    output: z.object({ ok: z.literal(true) }),
    handler: async () => ({ ok: true as const }),
  });
  actions.register("custom-plugin", {
    name: "custom-plugin.invoke-support",
    description: "Cross-plugin invoke test",
    permission: "custom:read",
    mutation: true,
    input: z.strictObject({}),
    output: z.object({ ran: z.number() }),
    handler: async (_input, ctx) =>
      z
        .object({ ran: z.number() })
        .parse(await actions.invoke("support.sla.sweep", {}, ctx)),
  });

  const runtime = new ActionRuntime(db, actions);
  return {
    actions,
    runtime,
    bus,
    schedules,
    getSlaRuns: () => slaRuns,
  };
}

test(
  "F9: workspace.app.{list,enable,disable,configure} enforces owner auth, idempotency, schema validation, encryption, and strict redaction",
  { skip },
  async () => {
    const prevAppKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    const prevAuthSecret = process.env["OWNEVERYTHING_AUTH_SECRET"];
    delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    delete process.env["OWNEVERYTHING_AUTH_SECRET"];
    try {
      const { runtime } = buildTestRuntime();
      const org = `apps-f9-${randomUUID()}`;
      const ownerId = await createUser(org, "owner");
      const editorId = await createUser(org, "editor");
      const outsiderId = await createUser(org, null);

      const asUser = (id: string, permissions: string[] = ["app:manage"]): Principal => ({
        organizationId: org,
        actor: { kind: "user", id },
        permissions,
      });

      // 1. Fresh org defaults: 4 starter enabled, 15 catalog disabled (including remote-plugins, capture, billing, broadcasts, outbound, and studio).
      const initial = z
        .array(WorkspaceAppView)
        .parse(await runtime.execute("workspace.app.list", {}, asUser(ownerId)));
      assert.equal(initial.length, 19);
      assert.deepEqual(
        initial.filter((a) => a.enabled).map((a) => a.id),
        ["projects", "documents", "memory", "agents"],
      );
      assert.equal(
        initial.find((a) => a.id === "remote-plugins")?.enabled,
        false,
      );
      for (const app of initial) {
        assert.deepEqual(app.config, {});
        assert.deepEqual(app.secretKeys, []);
        assert.equal(app.configured, false);
      }

      // 2. Authorization: editor, outsider, agent, service, missing permission all rejected.
      for (const denied of [
        asUser(editorId, ["app:manage"]),
        asUser(outsiderId, ["app:manage"]),
        asUser(ownerId, []),
        {
          organizationId: org,
          actor: { kind: "agent" as const, id: "agent-1" },
          permissions: ["app:manage"],
        },
        {
          organizationId: org,
          actor: { kind: "service" as const, id: "svc-1" },
          permissions: ["app:manage"],
        },
      ]) {
        await assert.rejects(
          runtime.execute("workspace.app.list", {}, denied),
          (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
        );
        await assert.rejects(
          runtime.execute(
            "workspace.app.enable",
            { appId: "crm" },
            denied,
            randomUUID(),
          ),
          (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
        );
      }

      // 3. Enable / disable idempotency + outbox events.
      const enabledCrm = WorkspaceAppView.parse(
        await runtime.execute(
          "workspace.app.enable",
          { appId: "crm" },
          asUser(ownerId),
          randomUUID(),
        ),
      );
      assert.equal(enabledCrm.enabled, true);
      await runtime.execute(
        "workspace.app.enable",
        { appId: "crm" },
        asUser(ownerId),
        randomUUID(),
      );
      const disabledCrm = WorkspaceAppView.parse(
        await runtime.execute(
          "workspace.app.disable",
          { appId: "crm" },
          asUser(ownerId),
          randomUUID(),
        ),
      );
      assert.equal(disabledCrm.enabled, false);
      await runtime.execute(
        "workspace.app.disable",
        { appId: "crm" },
        asUser(ownerId),
        randomUUID(),
      );

      const appEvents = await db
        .select()
        .from(outbox)
        .where(eq(outbox.organizationId, org))
        .orderBy(asc(outbox.occurredAt), asc(outbox.nextAttemptAt));
      assert.deepEqual(
        appEvents.map((e) => [e.type, e.payload]),
        [
          ["workspace.app.enabled", { appId: "crm", enabled: true }],
          ["workspace.app.disabled", { appId: "crm", enabled: false }],
        ],
      );

      // 4. Fail-closed secret encryption when no key env is configured, without echoing secrets.
      const secretToken = "sk-secret-test-never-leak-987654";
      await assert.rejects(
        runtime.execute(
          "workspace.app.configure",
          {
            appId: "github",
            config: { defaultOwner: "acme" },
            secrets: { webhookSecret: secretToken },
          },
          asUser(ownerId),
          randomUUID(),
        ),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "INVALID_INPUT" &&
          /encryption is not configured/i.test(err.message) &&
          !err.message.includes(secretToken),
      );

      // 5. Reject secret passed in config, unknown field, bad URL without echoing values.
      process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] =
        randomBytes(32).toString("base64");
      for (const bad of [
        { appId: "github", config: { webhookSecret: secretToken } },
        { appId: "github", config: { unknownField: secretToken } },
        { appId: "support", config: { inboundWebhookUrl: "ftp://bad.example" } },
        { appId: "github", secrets: { defaultOwner: "not-a-secret" } },
        {
          appId: "github",
          config: { defaultOwner: "acme" },
          clearKeys: ["defaultOwner"],
        },
      ]) {
        await assert.rejects(
          runtime.execute(
            "workspace.app.configure",
            bad,
            asUser(ownerId),
            randomUUID(),
          ),
          (err: unknown) =>
            err instanceof ActionError &&
            err.code === "INVALID_INPUT" &&
            !err.message.includes(secretToken) &&
            !err.message.includes("ftp://bad.example"),
        );
      }

      // 6. Seal secrets + strict redaction across configure, list, action_receipts, action_failures, outbox.
      const secondSecret = "ghp-secret-test-token-123456";
      const configureKey = randomUUID();
      const configured = WorkspaceAppView.parse(
        await runtime.execute(
          "workspace.app.configure",
          {
            appId: "github",
            config: { defaultOwner: "acme-corp" },
            secrets: {
              webhookSecret: secretToken,
              apiToken: secondSecret,
            },
          },
          asUser(ownerId),
          configureKey,
        ),
      );
      assert.equal(configured.configured, true);
      assert.deepEqual(configured.config, { defaultOwner: "acme-corp" });
      assert.deepEqual(configured.secretKeys, ["apiToken", "webhookSecret"]);
      assert.ok(configured.configuredAt);

      const listedAfter = z
        .array(WorkspaceAppView)
        .parse(await runtime.execute("workspace.app.list", {}, asUser(ownerId)));
      const githubView = listedAfter.find((a) => a.id === "github")!;
      assert.deepEqual(githubView.config, { defaultOwner: "acme-corp" });
      assert.deepEqual(githubView.secretKeys, ["apiToken", "webhookSecret"]);

      const receipts = await db
        .select()
        .from(actionReceipts)
        .where(eq(actionReceipts.organizationId, org));
      const failures = await db
        .select()
        .from(actionFailures)
        .where(eq(actionFailures.organizationId, org));
      const allOutbox = await db
        .select()
        .from(outbox)
        .where(eq(outbox.organizationId, org));

      const serialized = JSON.stringify({
        configured,
        listedAfter,
        receipts,
        failures,
        allOutbox,
      });
      assert.equal(serialized.includes(secretToken), false);
      assert.equal(serialized.includes(secondSecret), false);

      const configEvent = allOutbox.find(
        (row) => row.type === "workspace.app.configured",
      );
      assert.ok(configEvent);
      assert.deepEqual(Object.keys(configEvent.payload as object).sort(), [
        "appId",
        "configuredAt",
        "configuredKeys",
        "secretKeys",
      ]);

      // 7. Decrypt secrets + verify AAD & key tamper rejection.
      const decrypted = await readAppSecrets(db, org, "github");
      assert.deepEqual(decrypted, {
        webhookSecret: secretToken,
        apiToken: secondSecret,
      });
      await assert.rejects(
        readAppSecrets(db, org, "github", randomBytes(32).toString("base64")),
        (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
      );
      const wrongOrgOpen = () =>
        openAppSecrets(
          "ZmFrZWl2MTIzNDU2.ZmFrZXRhZzEyMzQ1Njc4.Y2lwaGVy",
          Buffer.from(
            process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"]!,
            "base64",
          ),
          `other-${org}`,
          "github",
          1,
        );
      assert.throws(wrongOrgOpen);

      // 7b. Non-secret config update & clearKeys must preserve secret AAD version synchronization
      // and must not require OWNEVERYTHING_APP_ENCRYPTION_KEY.
      const savedKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"]!;
      delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
      const updatedConfigOnly = WorkspaceAppView.parse(
        await runtime.execute(
          "workspace.app.configure",
          { appId: "github", config: { defaultOwner: "acme-updated" } },
          asUser(ownerId),
          randomUUID(),
        ),
      );
      assert.deepEqual(updatedConfigOnly.config, { defaultOwner: "acme-updated" });
      assert.deepEqual(updatedConfigOnly.secretKeys, ["apiToken", "webhookSecret"]);

      const clearedNonSecret = WorkspaceAppView.parse(
        await runtime.execute(
          "workspace.app.configure",
          { appId: "github", clearKeys: ["defaultOwner"] },
          asUser(ownerId),
          randomUUID(),
        ),
      );
      assert.deepEqual(clearedNonSecret.config, {});
      assert.deepEqual(clearedNonSecret.secretKeys, ["apiToken", "webhookSecret"]);

      process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = savedKey;
      assert.deepEqual(await readAppSecrets(db, org, "github"), {
        webhookSecret: secretToken,
        apiToken: secondSecret,
      });

      const rotatedSecret = "ghp-secret-rotated-token-654321";
      await runtime.execute(
        "workspace.app.configure",
        { appId: "github", secrets: { apiToken: rotatedSecret } },
        asUser(ownerId),
        randomUUID(),
      );
      assert.deepEqual(await readAppSecrets(db, org, "github"), {
        webhookSecret: secretToken,
        apiToken: rotatedSecret,
      });

      // 8. HKDF fallback from OWNEVERYTHING_AUTH_SECRET works for new sealing.
      delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
      process.env["OWNEVERYTHING_AUTH_SECRET"] =
        "hkdf-test-auth-secret-at-least-32-chars";
      const hkdfSecret = "sk-hkdf-secret-value";
      await runtime.execute(
        "workspace.app.configure",
        { appId: "ops", secrets: { webhookSecret: hkdfSecret } },
        asUser(ownerId),
        randomUUID(),
      );
      assert.deepEqual(await readAppSecrets(db, org, "ops"), {
        webhookSecret: hkdfSecret,
      });

      // 9. clearKeys removes secret + config keys cleanly and emits configuredAt: null.
      const cleared = WorkspaceAppView.parse(
        await runtime.execute(
          "workspace.app.configure",
          { appId: "ops", clearKeys: ["webhookSecret"] },
          asUser(ownerId),
          randomUUID(),
        ),
      );
      assert.equal(cleared.configured, false);
      assert.equal(cleared.configuredAt, null);
      assert.deepEqual(cleared.secretKeys, []);
      assert.deepEqual(await readAppSecrets(db, org, "ops"), {});

      const emptyConfigured = WorkspaceAppView.parse(
        await runtime.execute(
          "workspace.app.configure",
          { appId: "reports", config: {} },
          asUser(ownerId),
          randomUUID(),
        ),
      );
      assert.equal(emptyConfigured.configured, false);
      assert.equal(emptyConfigured.configuredAt, null);

      const configuredSchema = workspaceAppEvents.find(
        (e) => e.type === "workspace.app.configured",
      )!.payload;
      const postClearEvents = await db
        .select()
        .from(outbox)
        .where(eq(outbox.organizationId, org));
      const opsClearEvent = postClearEvents
        .filter((e) => e.type === "workspace.app.configured")
        .find((e) => (e.payload as { appId: string; secretKeys: string[] }).appId === "ops" && (e.payload as { secretKeys: string[] }).secretKeys.length === 0);
      assert.ok(opsClearEvent);
      assert.equal(configuredSchema.parse(opsClearEvent.payload).configuredAt, null);
      const reportsEmptyEvent = postClearEvents
        .filter((e) => e.type === "workspace.app.configured")
        .find((e) => (e.payload as { appId: string }).appId === "reports");
      assert.ok(reportsEmptyEvent);
      assert.equal(configuredSchema.parse(reportsEmptyEvent.payload).configuredAt, null);
    } finally {
      if (prevAppKey === undefined)
        delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
      else process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevAppKey;
      if (prevAuthSecret === undefined)
        delete process.env["OWNEVERYTHING_AUTH_SECRET"];
      else process.env["OWNEVERYTHING_AUTH_SECRET"] = prevAuthSecret;
    }
  },
);

test(
  "F10 Dimensions 3-6: ActionRuntime, PostgresOutboxEventBus, ScheduledJobRegistry, and requirePrincipal enforce runtime app gating",
  { skip },
  async () => {
    const { actions, runtime, bus, schedules, getSlaRuns } = buildTestRuntime();
    const orgA = `gate-a-${randomUUID()}`;
    const orgB = `gate-b-${randomUUID()}`;
    const ownerA = await createUser(orgA, "owner");

    // Dimension 3: ActionRuntime and ActionRegistry.invoke reject disabled catalog apps even for service principals, while allowing custom/core.
    const crmService: Principal = {
      organizationId: orgA,
      actor: { kind: "service", id: "svc" },
      permissions: ["deal:read", "deal:write", "custom:read", "support:sla"],
    };
    await assert.rejects(
      runtime.execute("crm.ping", {}, crmService),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "FORBIDDEN" &&
        /App "crm" is disabled/.test(err.message),
    );
    await assert.rejects(
      runtime.execute("crm.mutate", {}, crmService, randomUUID()),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      runtime.execute("custom-plugin.invoke-support", {}, crmService, randomUUID()),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "FORBIDDEN" &&
        /App "support" is disabled/.test(err.message),
    );
    assert.equal(getSlaRuns(), 0);
    // Core/custom non-catalog actions invoked directly never touch tx for workspace_apps.
    assert.deepEqual(
      await actions.invoke("custom-plugin.ping", {}, { ...crmService, tx: {} as never }),
      { ok: true },
    );
    const failureRows = await db
      .select()
      .from(actionFailures)
      .where(eq(actionFailures.organizationId, orgA));
    assert.ok(
      failureRows.some(
        (r) => r.action === "crm.mutate" && r.outcome === "FORBIDDEN",
      ),
    );
    assert.deepEqual(
      await runtime.execute("custom-plugin.ping", {}, crmService),
      { ok: true },
    );

    assert.equal(await isAppEnabled(db, orgA, "crm"), false);
    await setWorkspaceAppEnabled(db, orgA, "crm", true);
    assert.equal(await isAppEnabled(db, orgA, "crm"), true);
    assert.deepEqual(await runtime.execute("crm.ping", {}, crmService), {
      ok: true,
    });

    // Dimension 4: PostgresOutboxEventBus skips subscribers of disabled apps per org, delivers enabled orgs, marks deliveredAt.
    await db.delete(outbox);
    await setWorkspaceAppEnabled(db, orgB, "automations", true);
    const seenAuto: string[] = [];
    const seenProjects: string[] = [];
    bus
      .forSubscriber("automations")
      .subscribe("test.ping", async (event) => {
        seenAuto.push(event.organizationId);
      });
    bus
      .forSubscriber("projects")
      .subscribe("test.ping", async (event) => {
        seenProjects.push(event.organizationId);
      });
    for (const orgId of [orgA, orgB]) {
      await bus.publish({
        id: randomUUID(),
        type: "test.ping",
        organizationId: orgId,
        aggregateId: randomUUID(),
        occurredAt: new Date().toISOString(),
        actor: { kind: "service", id: "test" },
        payload: {},
      });
    }
    assert.equal(await bus.drain(), 2);
    assert.deepEqual(seenAuto, [orgB]);
    assert.deepEqual(seenProjects.sort(), [orgA, orgB].sort());
    const drainedRows = await db.select().from(outbox);
    assert.ok(drainedRows.every((row) => row.deliveredAt !== null));

    await setWorkspaceAppEnabled(db, orgA, "automations", true);
    await bus.publish({
      id: randomUUID(),
      type: "test.ping",
      organizationId: orgA,
      aggregateId: randomUUID(),
      occurredAt: new Date().toISOString(),
      actor: { kind: "service", id: "test" },
      payload: {},
    });
    await bus.drain();
    assert.deepEqual(seenAuto, [orgB, orgA]);

    // Dimension 5: runScheduledJobs skips disabled support.sla.sweep without setting bucket, then runs once enabled.
    const last = new Map<string, number>();
    const now = new Date("2026-12-04T12:00:00Z");
    const ranDisabled = await runScheduledJobs(
      runtime,
      schedules.list(),
      orgA,
      now,
      last,
    );
    assert.deepEqual(ranDisabled, ["workspace.audit.retention.apply"]);
    assert.equal(getSlaRuns(), 0);
    assert.equal(last.has("support.sla.sweep"), false);
    assert.equal(last.has("workspace.audit.retention.apply"), true);

    await setWorkspaceAppEnabled(db, orgA, "support", true);
    const ranEnabled = await runScheduledJobs(
      runtime,
      schedules.list(),
      orgA,
      now,
      last,
    );
    assert.deepEqual(ranEnabled, ["support.sla.sweep"]);
    assert.equal(getSlaRuns(), 1);
    assert.equal(last.has("support.sla.sweep"), true);
    assert.deepEqual(
      await runtime.execute(
        "custom-plugin.invoke-support",
        {},
        crmService,
        randomUUID(),
      ),
      { ran: 2 },
    );

    // Dimension 6: requirePrincipal filters disabled-app permissions while keeping core/starter/custom permissions.
    const origin = "http://127.0.0.1:3000";
    const authConfig: AuthConfig = {
      mode: "local",
      baseURL: origin,
      secret: "test-auth-secret-for-apps-gating-1234",
      organizationId: orgA,
    };
    const auth = createAuth(db, authConfig);
    const provisioner = createAuth(db, authConfig, { provisioning: true });
    const email = `${randomUUID()}@example.test`;
    const password = "Local-test-password-9284";
    const created = await provisioner.api.signUpEmail({
      body: { email, password, name: "Owner" },
    });
    await setMembership(db, orgA, created.user.id, "owner");
    const signIn = await auth.handler(
      new Request(`${origin}/api/auth/sign-in/email`, {
        method: "POST",
        headers: {
          origin,
          "content-type": "application/json",
          "x-real-ip": "198.18.10.10",
        },
        body: JSON.stringify({ email, password }),
      }),
    );
    assert.equal(signIn.status, 200);
    const cookie = signIn.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
    const headers = new Headers({ cookie });
    const roles = {
      owner: [
        "customer:read",
        "person:write",
        "configuration:publish",
        "app:manage",
        "project:read",
        "deal:read",
        "github:read",
        "remote-plugins:manage",
        "custom:approve",
      ],
      editor: [],
      viewer: [],
    };
    const beforeEnable = await requirePrincipal(db, auth, orgA, headers, roles);
    assert.deepEqual(beforeEnable.permissions, [
      "customer:read",
      "person:write",
      "configuration:publish",
      "app:manage",
      "project:read",
      "deal:read",
      "custom:approve",
    ]);
    await setWorkspaceAppEnabled(db, orgA, "github", true);
    const afterEnable = await requirePrincipal(db, auth, orgA, headers, roles);
    assert.ok(afterEnable.permissions.includes("github:read"));
    assert.ok(!afterEnable.permissions.includes("remote-plugins:manage"));
    assert.ok((await listEnabledAppIds(db, orgA)).includes("github"));
    assert.ok(ownerA);
  },
);

test("InMemoryEventBus remains usable", async () => {
  const bus = new InMemoryEventBus();
  let called = 0;
  bus.subscribe("x.y", async () => {
    called++;
  });
  await bus.publish({
    id: randomUUID(),
    type: "x.y",
    organizationId: randomUUID(),
    aggregateId: randomUUID(),
    occurredAt: new Date().toISOString(),
    actor: { kind: "service", id: "s" },
    payload: {},
  });
  assert.equal(called, 1);
});

test(
  "OE-4: workspace.app.configureDefaults, OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS, and owner-managed-agent approval gating",
  { skip },
  async () => {
    const prevAppKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    const prevMaxCatalog = process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"];
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] =
      randomBytes(32).toString("base64");
    delete process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"];
    try {
      const { runtime } = buildTestRuntime();
      const org = `apps-oe4-${randomUUID()}`;
      const ownerId = await createUser(org, "owner");
      const editorId = await createUser(org, "editor");
      const asUser = (
        id: string,
        permissions: string[] = [
          "app:manage",
          "agent:manage",
          "approval:read",
          "approval:manage",
        ],
      ): Principal => ({
        organizationId: org,
        actor: { kind: "user", id },
        permissions,
      });

      // 1. Seed a secret + sensitive URL via admin workspace.app.configure.
      const secretSeed = "whsec-preserve-me-12345";
      await runtime.execute(
        "workspace.app.configure",
        {
          appId: "support",
          config: { inboundWebhookUrl: "https://hooks.example.com/support" },
          secrets: { webhookSecret: secretSeed },
        },
        asUser(ownerId),
        randomUUID(),
      );

      // 2. configureDefaults updates safeDefault fields without touching secrets/version (even without encryption key!).
      const savedKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"]!;
      delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
      const updatedSupport = WorkspaceAppView.parse(
        await runtime.execute(
          "workspace.app.configureDefaults",
          { appId: "support", defaults: { defaultSlaHours: "12" } },
          asUser(ownerId),
          randomUUID(),
        ),
      );
      assert.deepEqual(updatedSupport.config, {
        inboundWebhookUrl: "https://hooks.example.com/support",
        defaultSlaHours: "12",
      });
      assert.deepEqual(updatedSupport.secretKeys, ["webhookSecret"]);

      process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = savedKey;
      assert.deepEqual(await readAppSecrets(db, org, "support"), {
        webhookSecret: secretSeed,
      });

      // 3. configureDefaults validates all 14 safe defaults and clears cleanly.
      const validDefaults: Array<{ appId: string; defaults: Record<string, string> }> = [
        { appId: "projects", defaults: { defaultKeyPrefix: "ENG2" } },
        { appId: "documents", defaults: { defaultVisibility: "private" } },
        { appId: "agents", defaults: { defaultModel: "claude-sonnet-4-6" } },
        { appId: "crm", defaults: { defaultCurrency: "EUR" } },
        { appId: "calendar", defaults: { defaultTimeZone: "America/New_York" } },
        { appId: "github", defaults: { defaultOwner: "example-org" } },
        { appId: "ops", defaults: { defaultSourceKey: "prod-alerts" } },
        { appId: "automations", defaults: { maxConcurrentRuns: "25" } },
        {
          appId: "billing",
          defaults: {
            defaultCurrency: "GBP",
            defaultDueDays: "14",
            paymentTermsNote: "Net 14",
          },
        },
        { appId: "broadcasts", defaults: { defaultFromName: "Updates Team" } },
        { appId: "outbound", defaults: { defaultSendWindowTz: "America/New_York" } },
      ];
      for (const sample of validDefaults) {
        const res = WorkspaceAppView.parse(
          await runtime.execute(
            "workspace.app.configureDefaults",
            sample,
            asUser(ownerId),
            randomUUID(),
          ),
        );
        assert.deepEqual(res.config, sample.defaults);
      }

      const clearedProjects = WorkspaceAppView.parse(
        await runtime.execute(
          "workspace.app.configureDefaults",
          { appId: "projects", clearKeys: ["defaultKeyPrefix"] },
          asUser(ownerId),
          randomUUID(),
        ),
      );
      assert.deepEqual(clearedProjects.config, {});

      // 4. Rejects secrets, URLs, routing IDs, security toggles, unknown keys, and bad semantic values.
      for (const bad of [
        { appId: "support", defaults: { inboundWebhookUrl: "https://evil.example" } },
        { appId: "support", clearKeys: ["inboundWebhookUrl"] },
        { appId: "support", defaults: { webhookSecret: "nope" } },
        { appId: "support", clearKeys: ["webhookSecret"] },
        { appId: "support", defaults: { emailInbox: "support@example.com" } },
        { appId: "memory", defaults: { slackTeamId: "T123" } },
        { appId: "inbox", defaults: { googleClientId: "cid" } },
        { appId: "inbox", defaults: { syncEnabled: true } },
        { appId: "messaging", defaults: { allowExternalWebhooks: true } },
        { appId: "calendar", defaults: { publicFeedsEnabled: true } },
        { appId: "crm", defaults: { enforceDealApproval: true } },
        { appId: "reports", defaults: { includeForecasts: true } },
        { appId: "remote-plugins", defaults: { runnerEndpoint: "https://evil.example" } },
        { appId: "projects", defaults: { defaultKeyPrefix: "lowercase" } },
        { appId: "documents", defaults: { defaultVisibility: "public" } },
        { appId: "crm", defaults: { defaultCurrency: "usd" } },
        { appId: "support", defaults: { defaultSlaHours: "0" } },
        { appId: "support", defaults: { defaultSlaHours: "8761" } },
        { appId: "calendar", defaults: { defaultTimeZone: "Mars/Olympus" } },
        { appId: "github", defaults: { defaultOwner: "bad/owner" } },
        { appId: "automations", defaults: { maxConcurrentRuns: "101" } },
        { appId: "capture", defaults: { defaultConfirmationFrom: "noreply@example.com" } },
        { appId: "capture", defaults: { allowedRedirectHosts: "cal.example.com" } },
        { appId: "capture", defaults: { turnstileSecretKey: "nope" } },
        { appId: "billing", defaults: { emailFromAddress: "billing@example.com" } },
        { appId: "billing", clearKeys: ["emailFromAddress"] },
        { appId: "billing", defaults: { emailApiKey: "nope" } },
        { appId: "billing", defaults: { providerApiKey: "nope" } },
        { appId: "billing", defaults: { providerWebhookSecret: "nope" } },
        { appId: "billing", defaults: { defaultCurrency: "usd" } },
        { appId: "billing", defaults: { defaultDueDays: "0" } },
        { appId: "billing", defaults: { defaultDueDays: "366" } },
        { appId: "billing", defaults: { paymentTermsNote: "   " } },
        { appId: "billing", defaults: { paymentTermsNote: "Line 1\nLine 2" } },
        { appId: "billing", defaults: { paymentTermsNote: "x".repeat(401) } },
        { appId: "broadcasts", defaults: { defaultFromEmail: "updates@example.com" } },
        { appId: "broadcasts", clearKeys: ["defaultFromEmail"] },
        { appId: "broadcasts", defaults: { replyToEmail: "replies@example.com" } },
        { appId: "broadcasts", defaults: { emailApiKey: "nope" } },
        { appId: "broadcasts", defaults: { unsubscribeSigningSecret: "nope" } },
        { appId: "broadcasts", defaults: { defaultFromName: "   " } },
        { appId: "broadcasts", defaults: { defaultFromName: "Bad <bad@example.com>" } },
        { appId: "broadcasts", defaults: { defaultFromName: "bad@example.com" } },
        { appId: "broadcasts", defaults: { defaultFromName: "Line 1\nLine 2" } },
        { appId: "broadcasts", defaults: { defaultFromName: "x".repeat(121) } },
        { appId: "outbound", defaults: { defaultSendWindowTz: "Mars/Olympus" } },
        { appId: "outbound", defaults: { allowTemplateApprovedSequences: true } },
        { appId: "outbound", defaults: { defaultDomainDailyCap: "100" } },
        { appId: "outbound", defaults: { dailyBounceLimitRate: "0.1" } },
        { appId: "outbound", defaults: { dailyComplaintLimitRate: "0.05" } },
      ]) {
        await assert.rejects(
          runtime.execute(
            "workspace.app.configureDefaults",
            bad,
            asUser(ownerId),
            randomUUID(),
          ),
          (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
          JSON.stringify(bad),
        );
      }

      // 5. OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS limits non-starter catalog apps, not starter apps or re-enables.
      process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"] = "2";
      await runtime.execute(
        "workspace.app.enable",
        { appId: "crm" },
        asUser(ownerId),
        randomUUID(),
      );
      await runtime.execute(
        "workspace.app.enable",
        { appId: "support" },
        asUser(ownerId),
        randomUUID(),
      );
      // Idempotent re-enable and starter app enable still succeed.
      await runtime.execute(
        "workspace.app.enable",
        { appId: "crm" },
        asUser(ownerId),
        randomUUID(),
      );
      await runtime.execute(
        "workspace.app.enable",
        { appId: "projects" },
        asUser(ownerId),
        randomUUID(),
      );
      // 3rd catalog app fails with FORBIDDEN.
      await assert.rejects(
        runtime.execute(
          "workspace.app.enable",
          { appId: "github" },
          asUser(ownerId),
          randomUUID(),
        ),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "FORBIDDEN" &&
          /Maximum enabled catalog apps limit/.test(err.message),
      );
      // After disabling one catalog app, enabling another succeeds.
      await runtime.execute(
        "workspace.app.disable",
        { appId: "support" },
        asUser(ownerId),
        randomUUID(),
      );
      const enabledGithub = WorkspaceAppView.parse(
        await runtime.execute(
          "workspace.app.enable",
          { appId: "github" },
          asUser(ownerId),
          randomUUID(),
        ),
      );
      assert.equal(enabledGithub.enabled, true);
      delete process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"];

      // 6. Managed agent gating: owner-managed agent intercepts as pending_approval with approvalSummary;
      //    editor-managed agent and editor approver are rejected with FORBIDDEN.
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId: "agent:owner-ops",
          name: "Owner Ops",
          description: "Owner managed agent",
          responsibleUserId: ownerId,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        asUser(ownerId),
        randomUUID(),
      );
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId: "agent:editor-ops",
          name: "Editor Ops",
          description: "Editor managed agent",
          responsibleUserId: editorId,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        asUser(ownerId),
        randomUUID(),
      );

      const ownerAgent: Principal = {
        organizationId: org,
        actor: { kind: "agent", id: "agent:owner-ops", runId: "run-1" },
        permissions: ["app:manage"],
        managedAgent: true,
        autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
      };
      const editorAgent: Principal = {
        organizationId: org,
        actor: { kind: "agent", id: "agent:editor-ops", runId: "run-2" },
        permissions: ["app:manage"],
        managedAgent: true,
        autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
      };

      // Editor-managed agent is rejected before creating an approval.
      await assert.rejects(
        runtime.execute(
          "workspace.app.enable",
          { appId: "ops" },
          editorAgent,
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // Owner-managed agent cannot bypass safeDefault validation into pending_approval.
      await assert.rejects(
        runtime.execute(
          "workspace.app.configureDefaults",
          { appId: "support", defaults: { inboundWebhookUrl: "https://bad.example" } },
          ownerAgent,
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
      );

      // Owner-managed agent request enters pending_approval with reviewIndividually + summary.
      const pendingEnable = PendingApprovalOutcome.parse(
        await runtime.execute(
          "workspace.app.enable",
          { appId: "ops" },
          ownerAgent,
          randomUUID(),
        ),
      );
      const pendingDefaults = PendingApprovalOutcome.parse(
        await runtime.execute(
          "workspace.app.configureDefaults",
          { appId: "ops", defaults: { defaultSourceKey: "staging" } },
          ownerAgent,
          randomUUID(),
        ),
      );

      const enableDetail = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: pendingEnable.approvalId },
          asUser(ownerId),
        ),
      );
      assert.equal(enableDetail.reviewIndividually, true);
      assert.ok(enableDetail.summary);
      assert.equal(enableDetail.summary.fields[0]?.value, "Ops (ops)");

      const defaultsDetail = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: pendingDefaults.approvalId },
          asUser(ownerId),
        ),
      );
      assert.equal(defaultsDetail.reviewIndividually, true);
      assert.ok(defaultsDetail.summary);

      // Editor cannot approve even if given approval:manage permission.
      await assert.rejects(
        runtime.execute(
          "workspace.approval.approve",
          { id: pendingEnable.approvalId, expectedVersion: 1 },
          asUser(editorId, ["approval:read", "approval:manage", "app:manage"]),
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // Owner approves both individually.
      await runtime.execute(
        "workspace.approval.approve",
        { id: pendingEnable.approvalId, expectedVersion: 1 },
        asUser(ownerId),
        randomUUID(),
      );
      await runtime.execute(
        "workspace.approval.approve",
        { id: pendingDefaults.approvalId, expectedVersion: 1 },
        asUser(ownerId),
        randomUUID(),
      );
      const appsAfter = z
        .array(WorkspaceAppView)
        .parse(await runtime.execute("workspace.app.list", {}, asUser(ownerId)));
      const opsAfter = appsAfter.find((a) => a.id === "ops")!;
      assert.equal(opsAfter.enabled, true);
      assert.deepEqual(opsAfter.config, { defaultSourceKey: "staging" });

      // 7. Rejects __proto__ and constructor keys in defaults and clearKeys without prototype pollution.
      const protoDefaultsPayload = JSON.parse(
        '{"appId":"projects","defaults":{"__proto__":"polluted"}}',
      ) as unknown;
      for (const protoBad of [
        protoDefaultsPayload,
        { appId: "projects", defaults: { constructor: "polluted" } },
        { appId: "projects", clearKeys: ["__proto__"] },
        { appId: "projects", clearKeys: ["constructor"] },
      ]) {
        await assert.rejects(
          runtime.execute(
            "workspace.app.configureDefaults",
            protoBad,
            asUser(ownerId),
            randomUUID(),
          ),
          (err: unknown) =>
            (err instanceof ActionError && err.code === "INVALID_INPUT") ||
            err instanceof z.ZodError,
        );
      }
      assert.equal(({} as Record<string, unknown>)["__proto__"], Object.prototype);

      // 8. batchApprove refuses reviewIndividually app approvals.
      const batchTarget = PendingApprovalOutcome.parse(
        await runtime.execute(
          "workspace.app.disable",
          { appId: "ops" },
          ownerAgent,
          randomUUID(),
        ),
      );
      const batchRes = BatchApproveWorkspaceApprovalsResult.parse(
        await runtime.execute(
          "workspace.approval.batchApprove",
          { ids: [batchTarget.approvalId] },
          asUser(ownerId),
          randomUUID(),
        ),
      );
      assert.equal(batchRes.approvedCount, 0);
      assert.equal(batchRes.failedCount, 1);
      assert.equal(batchRes.results[0]?.ok, false);
      if (batchRes.results[0] && !batchRes.results[0].ok) {
        assert.equal(batchRes.results[0].code, "INVALID_INPUT");
        assert.match(batchRes.results[0].message, /Review this request individually/);
      }

      // 9. Agent with external_effect: "auto" (and actionOverride: "auto") is still forced to pending_approval
      //    by alwaysRequireAgentApproval, while explicit "deny" still denies.
      const autoPolicy = {
        ...DEFAULT_AGENT_AUTONOMY_POLICY,
        external_effect: "auto" as const,
        actionOverrides: { "workspace.app.enable": "auto" as const },
      };
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId: "agent:auto-ops",
          name: "Auto Ops",
          description: "Tests mandatory approval under auto policy",
          responsibleUserId: ownerId,
          autonomyPolicy: autoPolicy,
        },
        asUser(ownerId),
        randomUUID(),
      );
      const autoAgent: Principal = {
        organizationId: org,
        actor: { kind: "agent", id: "agent:auto-ops", runId: "run-auto" },
        permissions: ["app:manage"],
        managedAgent: true,
        autonomyPolicy: autoPolicy,
      };
      const forcedApproval = PendingApprovalOutcome.parse(
        await runtime.execute(
          "workspace.app.enable",
          { appId: "calendar" },
          autoAgent,
          randomUUID(),
        ),
      );
      assert.equal(forcedApproval.status, "pending_approval");
      const forcedDefaultsApproval = PendingApprovalOutcome.parse(
        await runtime.execute(
          "workspace.app.configureDefaults",
          { appId: "calendar", defaults: { defaultTimeZone: "UTC" } },
          autoAgent,
          randomUUID(),
        ),
      );
      assert.equal(forcedDefaultsApproval.status, "pending_approval");

      // Explicit "deny" still denies immediately.
      await runtime.execute(
        "workspace.agent.setPolicy",
        {
          agentId: "agent:auto-ops",
          expectedVersion: 1,
          autonomyPolicy: {
            ...autoPolicy,
            actionOverrides: { "workspace.app.enable": "deny" as const },
          },
        },
        asUser(ownerId),
        randomUUID(),
      );
      await assert.rejects(
        runtime.execute(
          "workspace.app.enable",
          { appId: "reports" },
          autoAgent,
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // 10. Demoting the responsible owner to editor between request and approval causes approval to fail FORBIDDEN.
      const secondOwnerId = await createUser(org, "owner");
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId: "agent:demote-ops",
          name: "Demote Ops",
          description: "Tests responsible owner demotion before approval",
          responsibleUserId: secondOwnerId,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        asUser(ownerId),
        randomUUID(),
      );
      const demotePending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "workspace.app.enable",
          { appId: "reports" },
          {
            organizationId: org,
            actor: { kind: "agent", id: "agent:demote-ops", runId: "run-demote" },
            permissions: ["app:manage"],
            managedAgent: true,
            autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
          },
          randomUUID(),
        ),
      );
      await setMembership(db, org, secondOwnerId, "editor");
      await assert.rejects(
        runtime.execute(
          "workspace.approval.approve",
          { id: demotePending.approvalId, expectedVersion: 1 },
          asUser(ownerId),
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // 11. Concurrent enables racing at OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS cap + ensureWorkspaceAppEnabledInTx cap.
      const raceOrg = `apps-race-${randomUUID()}`;
      const raceOwner = await createUser(raceOrg, "owner");
      const raceBus = new InMemoryEventBus();
      process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"] = "1";
      const raceResults = await Promise.allSettled([
        runtime.execute(
          "workspace.app.enable",
          { appId: "crm" },
          {
            organizationId: raceOrg,
            actor: { kind: "user", id: raceOwner },
            permissions: ["app:manage"],
          },
          randomUUID(),
        ),
        runtime.execute(
          "workspace.app.enable",
          { appId: "support" },
          {
            organizationId: raceOrg,
            actor: { kind: "user", id: raceOwner },
            permissions: ["app:manage"],
          },
          randomUUID(),
        ),
      ]);
      const fulfilled = raceResults.filter((r) => r.status === "fulfilled");
      const rejected = raceResults.filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.ok(
        rejected[0]!.reason instanceof ActionError &&
          rejected[0]!.reason.code === "FORBIDDEN",
      );
      // ensureWorkspaceAppEnabledInTx (used by externalApp.install/enable) also enforces the cap.
      await assert.rejects(
        db.transaction((tx) =>
          ensureWorkspaceAppEnabledInTx(
            {
              organizationId: raceOrg,
              actor: { kind: "user", id: raceOwner },
              permissions: ["app:manage"],
              tx,
            },
            raceBus,
            "remote-plugins",
          ),
        ),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "FORBIDDEN" &&
          /Maximum enabled catalog apps limit/.test(err.message),
      );
    } finally {
      if (prevAppKey === undefined)
        delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
      else process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevAppKey;
      if (prevMaxCatalog === undefined)
        delete process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"];
      else process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"] = prevMaxCatalog;
    }
  },
);
