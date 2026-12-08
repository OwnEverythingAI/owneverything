import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  ExternalAppManifest,
  ExternalAppRelativePath,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  PluginRegistry,
  type ActionRuntime,
  type ServerPlugin,
} from "@owneverything/core";
import {
  externalAppScope,
  generateInboundHookToken,
  hashInboundHookToken,
  runExternalAppWebhooksOnce,
  seedToolApprovalOverrides,
  validateEnabledWebhookEvents,
} from "./external-apps.ts";
import {
  generateWebhookSecret,
  openExternalAppSecrets,
  resolveExternalAppEncryptionKey,
  sealExternalAppSecrets,
} from "./secrets.ts";

test("ExternalAppManifest validates defaults, paths, URLs, and rejects duplicates", () => {
  const minimal = ExternalAppManifest.parse({
    id: "sample-app",
    name: "Sample App",
    version: "1.0.0",
    baseUrl: "http://127.0.0.1:4100",
  });
  assert.equal(minimal.schemaVersion, 1);
  assert.equal(minimal.healthPath, "/health");
  assert.equal(minimal.webhookPath, "/webhook");
  assert.equal(minimal.webhookTimeoutMs, 10_000);
  assert.equal(minimal.credentialTtlSeconds, 300);
  assert.deepEqual(minimal.subscribes, []);
  assert.deepEqual(minimal.requestedActions, []);
  assert.deepEqual(minimal.setupSchema, []);

  assert.throws(
    () =>
      ExternalAppManifest.parse({
        id: "sample-app",
        name: "Sample App",
        version: "1.0.0",
        baseUrl: "ftp://127.0.0.1:4100",
      }),
    /http/,
  );

  assert.throws(
    () =>
      ExternalAppManifest.parse({
        id: "sample-app",
        name: "Sample App",
        version: "1.0.0",
        baseUrl: "http://127.0.0.1:4100",
        subscribes: ["crm.*", "crm.*"],
      }),
    /duplicate/i,
  );

  for (const badPath of [
    "//evil.example/steal",
    "//169.254.169.254/latest/meta-data",
    "/\\evil.example/steal",
    "\\\\evil.example\\steal",
    "https://evil.example/hook",
  ]) {
    assert.throws(
      () => ExternalAppRelativePath.parse(badPath),
      `Expected ExternalAppRelativePath to reject ${badPath}`,
    );
    assert.throws(
      () =>
        ExternalAppManifest.parse({
          id: "sample-app",
          name: "Sample App",
          version: "1.0.0",
          baseUrl: "http://127.0.0.1:4100",
          healthPath: badPath,
          webhookPath: badPath,
        }),
      `Expected ExternalAppManifest to reject ${badPath}`,
    );
  }
  assert.equal(ExternalAppRelativePath.parse("/health"), "/health");
  assert.equal(ExternalAppRelativePath.parse("/hooks/oe"), "/hooks/oe");
});

test("runExternalAppWebhooksOnce rejects cross-origin webhookPath as defense-in-depth without sending fetch", async () => {
  let fetched = false;
  let finishedOutcome: { ok: boolean; error?: string } | undefined;
  const fakeRuntime = {
    async execute(name: string, input: unknown) {
      if (name === "remote-plugins.app.worker.claimDelivery") {
        return {
          claim: {
            id: randomUUID(),
            leaseToken: randomUUID(),
            appId: randomUUID(),
            appSlug: "origin-check",
            baseUrl: "https://trusted-app.example.test",
            webhookPath: "//attacker.example.test/steal",
            webhookTimeoutMs: 5000,
            event: {
              id: "evt-1",
              type: "projects.project.created",
              aggregateId: "proj-1",
              occurredAt: new Date().toISOString(),
              actor: { kind: "user", id: "user-1" },
              payload: {},
            },
            allowedActions: [],
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
          runToken: "oe_run_testsecret123456789012345678901234567",
          webhookSecret: "whsec_testsecret123456",
        };
      }
      if (name === "remote-plugins.app.worker.finishDelivery") {
        finishedOutcome = (input as { outcome: { ok: boolean; error?: string } })
          .outcome;
        return {};
      }
      throw new Error(`Unexpected action: ${name}`);
    },
  } as unknown as ActionRuntime;

  const worked = await runExternalAppWebhooksOnce(fakeRuntime, "org-1", {
    gatewayUrl: "https://workspace.example.test/api/mcp",
    fetcher: async () => {
      fetched = true;
      return new Response("unexpected", { status: 200 });
    },
  });
  assert.equal(worked, true);
  assert.equal(fetched, false);
  assert.equal(finishedOutcome?.ok, false);
  assert.match(finishedOutcome?.error ?? "", /origin mismatch/i);
});

test("secrets seal/open round-trips with AES-256-GCM and enforces AAD binding", () => {
  const key = randomBytes(32);
  const orgId = "org-1";
  const appId = randomUUID();
  const webhookSecret = generateWebhookSecret();
  assert.ok(webhookSecret.startsWith("whsec_"));

  const sealed = sealExternalAppSecrets(
    { webhookSecret, setupSecrets: { apiKey: "sk-test-1234" } },
    key,
    orgId,
    appId,
    1,
  );
  assert.ok(!sealed.includes(webhookSecret));
  assert.ok(!sealed.includes("sk-test-1234"));

  const opened = openExternalAppSecrets(sealed, key, orgId, appId, 1);
  assert.equal(opened.webhookSecret, webhookSecret);
  assert.deepEqual(opened.setupSecrets, { apiKey: "sk-test-1234" });

  // AAD mismatch must fail decryption.
  assert.throws(() => openExternalAppSecrets(sealed, key, "org-2", appId, 1));
  assert.throws(() => openExternalAppSecrets(sealed, key, orgId, appId, 2));
});

test("resolveExternalAppEncryptionKey prefers remote-plugins env over app/agent/auth fallback", () => {
  const keyA = randomBytes(32).toString("base64");
  const keyB = randomBytes(32).toString("base64");
  const prevRp = process.env["OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY"];
  const prevApp = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  try {
    process.env["OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY"] = keyA;
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = keyB;
    assert.equal(
      resolveExternalAppEncryptionKey().toString("base64"),
      keyA,
    );
    delete process.env["OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY"];
    assert.equal(
      resolveExternalAppEncryptionKey().toString("base64"),
      keyB,
    );
  } finally {
    if (prevRp !== undefined) {
      process.env["OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY"] = prevRp;
    } else {
      delete process.env["OWNEVERYTHING_REMOTE_PLUGINS_ENCRYPTION_KEY"];
    }
    if (prevApp !== undefined) {
      process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevApp;
    } else {
      delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    }
  }
});

test("externalAppScope enforces enabled apps, agent-callable flags, owner permissions, and deny autonomy", () => {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const memoryStub: ServerPlugin = {
    manifest: {
      name: "memory",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["memory:read", "memory:write", "memory:configure"],
      publishes: [],
      subscribes: [],
      actions: [
        "memory.entry.search",
        "memory.entry.list",
        "memory.entry.create",
        "memory.channel.configure",
      ],
    },
    install({ actions: reg }) {
      reg.register("memory", {
        name: "memory.entry.search",
        description: "Search",
        permission: "memory:read",
        mutation: false,
        riskTier: "read",
        input: z.strictObject({}),
        output: z.array(z.string()),
        handler: async () => [],
      });
      reg.register("memory", {
        name: "memory.entry.list",
        description: "List",
        permission: "memory:read",
        mutation: false,
        riskTier: "read",
        managedAgentCallable: false,
        input: z.strictObject({}),
        output: z.array(z.string()),
        handler: async () => [],
      });
      reg.register("memory", {
        name: "memory.entry.create",
        description: "Create",
        permission: "memory:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: z.strictObject({}),
        output: z.object({ id: z.string() }),
        handler: async () => ({ id: "1" }),
      });
      reg.register("memory", {
        name: "memory.channel.configure",
        description: "Admin configure",
        permission: "memory:configure",
        mutation: true,
        riskTier: "admin",
        input: z.strictObject({}),
        output: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true }),
      });
    },
  };
  const crmStub: ServerPlugin = {
    manifest: {
      name: "crm",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["deal:read"],
      publishes: [],
      subscribes: [],
      actions: ["crm.deal.list"],
    },
    install({ actions: reg }) {
      reg.register("crm", {
        name: "crm.deal.list",
        description: "List deals",
        permission: "deal:read",
        mutation: false,
        riskTier: "read",
        input: z.strictObject({}),
        output: z.array(z.string()),
        handler: async () => [],
      });
    },
  };
  for (const plugin of [memoryStub, crmStub]) {
    plugins.register(plugin.manifest);
    plugin.install({
      actions,
      configurations: {} as never,
      attributes: {} as never,
      bus: {} as never,
      execute: (async () => undefined) as never,
      ports: {} as never,
    });
  }

  const manifest = ExternalAppManifest.parse({
    id: "scope-test",
    name: "Scope Test",
    version: "1.0.0",
    baseUrl: "http://127.0.0.1:4100",
    requestedActions: [
      "memory.entry.search",
      "memory.entry.list",
      "memory.entry.create",
      "memory.channel.configure",
      "crm.deal.list",
      "remote-plugins.plugin.register",
    ],
  });

  const scope = externalAppScope(
    actions,
    manifest,
    ["memory:read", "memory:write", "memory:configure", "deal:read"],
    { ...DEFAULT_AGENT_AUTONOMY_POLICY, actionOverrides: { "memory.entry.create": "approve" } },
    ["memory"],
  );
  assert.deepEqual(scope.actions, [
    "memory.entry.create",
    "memory.entry.search",
  ]);
});

test("v2 helpers seed toolApprovalOverrides, validate opt-in webhook events, and hash inbound hook tokens", () => {
  const v2 = ExternalAppManifest.parse({
    schemaVersion: 2,
    id: "documenso",
    name: "Documenso",
    version: "1.0.0",
    trustTier: "curated",
    instance: {
      defaultBaseUrl: "https://sign.example.test",
      baseUrlEditable: true,
    },
    connection: {
      kind: "api_key",
      fields: [{ key: "apiKey", label: "API Key", type: "secret", required: true }],
    },
    outbound: {
      httpTools: [
        {
          name: "list_documents",
          description: "List",
          riskTier: "read",
          inputSchema: { type: "object" },
          request: { method: "GET", path: "/api/documents" },
        },
        {
          name: "send_document",
          description: "Send",
          riskTier: "external_effect",
          defaultApproval: "always_approve",
          inputSchema: { type: "object" },
          request: { method: "POST", path: "/api/documents/send" },
        },
      ],
      mcpServer: {
        path: "/mcp",
        toolOverrides: {
          delete_document: { defaultApproval: "always_approve" },
        },
      },
    },
    inbound: {
      webhooks: [
        {
          verifier: { kind: "header_secret", headerName: "X-Secret" },
          deliveryIdPath: "id",
          eventTypePath: "event",
          events: [
            {
              externalEvent: "DOCUMENT_COMPLETED",
              eventSlug: "document.completed",
              extract: {},
            },
          ],
        },
      ],
    },
  });

  // Seeds always_approve tools by default
  const seeded = seedToolApprovalOverrides(v2);
  assert.deepEqual(seeded, {
    "ext.documenso.send_document": "always_approve",
    "ext.documenso.delete_document": "always_approve",
  });

  // Explicit install override relaxes or denies a seeded tool
  const overridden = seedToolApprovalOverrides(v2, {
    "ext.documenso.send_document": "auto",
    delete_document: "deny",
  });
  assert.deepEqual(overridden, {
    "ext.documenso.send_document": "auto",
    "ext.documenso.delete_document": "deny",
  });

  // Opt-in webhook event validation
  assert.deepEqual(validateEnabledWebhookEvents(v2, []), []);
  assert.deepEqual(
    validateEnabledWebhookEvents(v2, [
      "document.completed",
      "DOCUMENT_COMPLETED",
      "document.completed",
    ]),
    ["document.completed", "DOCUMENT_COMPLETED"],
  );
  assert.throws(
    () => validateEnabledWebhookEvents(v2, ["nonexistent.event"]),
    /Unknown inbound webhook event/,
  );

  // Inbound hook token format & deterministic SHA-256 hash
  const token = generateInboundHookToken();
  assert.match(token, /^oe_hook_[A-Za-z0-9_-]{43}$/);
  assert.equal(hashInboundHookToken(token), hashInboundHookToken(token));
  assert.match(hashInboundHookToken(token), /^[a-f0-9]{64}$/);
});
