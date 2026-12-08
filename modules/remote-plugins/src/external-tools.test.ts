import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import {
  ExternalAppManifest,
  ExternalAppPort,
  ExternalToolPort,
  type EventEnvelope,
  type ExternalAppActionContext,
  type OpenIntegrationPackV2,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  WorkerLoopRegistry,
  type DbExecutor,
  type EventBus,
} from "@owneverything/core";
import {
  INBOUND_HOOK_TOKEN_SECRET_KEY,
  generateInboundHookToken,
  hashInboundHookToken,
} from "./external-apps.ts";
import {
  computeMcpToolHash,
  createExternalToolService,
  descriptorsForApp,
  dynamicEventsForApp,
  runExternalToolWorkerStep,
  scrubSecretsFromValue,
  toExternalMcpToolName,
  type ClaimedExternalToolExecution,
  type ExternalAppToolSourceRow,
  type ExternalToolExecutionRow,
  type ExternalToolExecutor,
  type ExternalToolServiceStore,
  type ExternalToolWorkerStore,
} from "./external-tools.ts";
import { manifest as remotePluginsManifest } from "./index.ts";
import { sealExternalAppSecrets } from "./secrets.ts";
import { createRemotePluginsServerPlugin } from "./server.ts";

const ORG_ID = "org-test-1";
const TEST_KEY_BUF = randomBytes(32);
const TEST_KEY_B64 = TEST_KEY_BUF.toString("base64");

function makeV2Manifest(
  overrides: Partial<OpenIntegrationPackV2> = {},
): OpenIntegrationPackV2 {
  return ExternalAppManifest.parse({
    schemaVersion: 2,
    id: "documenso",
    name: "Documenso",
    version: "1.0.0",
    description: "Open-source e-signatures",
    trustTier: "curated",
    ssoSupport: "oidc_free",
    instance: {
      defaultBaseUrl: "https://sign.example.test",
      baseUrlEditable: true,
      healthCheck: { method: "GET", path: "/api/health" },
    },
    connection: {
      kind: "api_key",
      authInjection: {
        kind: "header",
        headerName: "Authorization",
        prefix: "Bearer ",
        secretKey: "apiKey",
      },
      fields: [
        {
          key: "apiKey",
          label: "API Key",
          type: "secret",
          required: true,
        },
      ],
    },
    outbound: {
      httpTools: [
        {
          name: "list_documents",
          description: "List documents",
          riskTier: "read",
          inputSchema: { type: "object", properties: {} },
          request: { method: "GET", path: "/api/v1/documents" },
        },
        {
          name: "query_analytics",
          description: "Run read-only analytics query",
          riskTier: "read",
          verifiedRead: true,
          inputSchema: { type: "object", properties: { q: { type: "string" } } },
          request: { method: "POST", path: "/api/v1/query" },
        },
        {
          name: "send_document",
          description: "Send e-signature envelope",
          riskTier: "external_effect",
          defaultApproval: "always_approve",
          inputSchema: {
            type: "object",
            properties: { documentId: { type: "string" } },
            required: ["documentId"],
          },
          request: { method: "POST", path: "/api/v1/documents/{{documentId}}/send" },
        },
      ],
      mcpServer: {
        path: "/mcp",
        toolOverrides: {
          archive_envelope: {
            defaultApproval: "always_approve",
            description: "Archive an envelope via MCP",
          },
        },
      },
    },
    inbound: {
      webhooks: [
        {
          id: "documents",
          verifier: {
            kind: "header_secret",
            headerName: "X-Documenso-Secret",
            secretKey: "webhookSecret",
          },
          deliveryIdPath: "id",
          eventTypePath: "event",
          events: [
            {
              externalEvent: "DOCUMENT_COMPLETED",
              eventSlug: "document.completed",
              description: "Document was signed by all parties",
              extract: {
                documentId: { path: "payload.id", type: "string" },
                signerCount: { path: "payload.signerCount", type: "number" },
              },
            },
            {
              externalEvent: "DOCUMENT_REJECTED",
              eventSlug: "document.rejected",
              extract: {
                documentId: { path: "payload.id", type: "string" },
              },
            },
          ],
        },
      ],
    },
    ...overrides,
  }) as OpenIntegrationPackV2;
}

function makeAppRow(
  overrides: Partial<ExternalAppToolSourceRow> = {},
): ExternalAppToolSourceRow {
  const appId = overrides.id ?? randomUUID();
  const manifest = overrides.manifest ?? makeV2Manifest();
  const hookToken = generateInboundHookToken();
  const sealed = sealExternalAppSecrets(
    {
      webhookSecret: "whsec_internal_secret_999",
      setupSecrets: {
        apiKey: "sk_live_secret_token_abc123",
        [INBOUND_HOOK_TOKEN_SECRET_KEY]: hookToken,
      },
    },
    TEST_KEY_BUF,
    overrides.organizationId ?? ORG_ID,
    appId,
    1,
  );
  return {
    organizationId: ORG_ID,
    id: appId,
    slug: "documenso",
    manifest,
    state: "enabled",
    configJson: {},
    encryptedSecrets: sealed,
    secretsVersion: 1,
    baseUrlOverride: null,
    trustTier: "curated",
    enabledWebhookEvents: [],
    confirmedVerifiedReads: [],
    pinnedMcpTools: {},
    toolApprovalOverrides: {
      "ext.documenso.send_document": "always_approve",
    },
    removedAt: null,
    ...overrides,
  };
}

/** In-memory harness mirroring the Drizzle store semantics and tracking tx state. */
class InMemoryExternalToolHarness {
  readonly apps = new Map<string, ExternalAppToolSourceRow>();
  readonly executions = new Map<string, ExternalToolExecutionRow>();
  inTransaction = false;

  addApp(app: ExternalAppToolSourceRow) {
    this.apps.set(app.id, app);
  }

  get serviceStore(): ExternalToolServiceStore {
    return {
      listEnabledApps: async (_db, organizationId) =>
        [...this.apps.values()]
          .filter(
            (app) =>
              app.organizationId === organizationId &&
              app.state === "enabled" &&
              app.removedAt === null,
          )
          .sort((a, b) => a.slug.localeCompare(b.slug)),
      findAppBySlug: async (_db, organizationId, appSlug) =>
        [...this.apps.values()].find(
          (app) =>
            app.organizationId === organizationId &&
            app.slug === appSlug &&
            app.removedAt === null,
        ) ?? null,
      findExecutionByIdempotencyKey: async (_tx, organizationId, key) =>
        [...this.executions.values()].find(
          (row) =>
            row.organizationId === organizationId && row.idempotencyKey === key,
        ) ?? null,
      insertQueuedExecution: async (_tx, row) => {
        const dup = [...this.executions.values()].find(
          (existing) =>
            existing.organizationId === row.organizationId &&
            existing.idempotencyKey === row.idempotencyKey,
        );
        if (dup) return null;
        this.executions.set(row.id, { ...row });
        return { ...row };
      },
      findExecutionById: async (_db, organizationId, executionId) => {
        const found = this.executions.get(executionId);
        return found && found.organizationId === organizationId
          ? { ...found }
          : null;
      },
    };
  }

  get workerStore(): ExternalToolWorkerStore {
    return {
      claimNext: async ({ organizationId, now, leaseDurationMs, bus }) => {
        this.inTransaction = true;
        try {
          let recoveredOrFailed = false;
          for (const row of this.executions.values()) {
            if (
              row.organizationId === organizationId &&
              row.status === "running" &&
              row.leaseExpiresAt &&
              row.leaseExpiresAt.getTime() <= now.getTime()
            ) {
              row.status = "uncertain";
              row.error =
                "External tool execution lease expired before an outcome was recorded; not retried automatically to avoid duplicate side effects.";
              row.leaseToken = null;
              row.leaseExpiresAt = null;
              row.completedAt = now;
              row.updatedAt = now;
              await bus.publish({
                id: randomUUID(),
                type: "workspace.external_tool.completed",
                aggregateId: row.id,
                organizationId,
                actor: { kind: "service", id: "remote-plugins.worker" },
                occurredAt: now.toISOString(),
                payload: {
                  executionId: row.id,
                  appId: row.appId,
                  appSlug: row.appSlug,
                  toolName: row.toolName,
                  canonicalName: `ext.${row.appSlug}.${row.toolName}`,
                  status: "uncertain",
                  externalLinkId: row.externalLinkId ?? null,
                },
              });
              recoveredOrFailed = true;
            }
          }

          const queued = [...this.executions.values()]
            .filter(
              (row) =>
                row.organizationId === organizationId &&
                row.status === "queued",
            )
            .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

          for (const row of queued) {
            const app = this.apps.get(row.appId);
            if (!app || app.removedAt || app.state !== "enabled") {
              row.status = "failed";
              row.error =
                "External application was disabled or removed before execution";
              row.completedAt = now;
              row.updatedAt = now;
              recoveredOrFailed = true;
              continue;
            }
            const manifest = ExternalAppManifest.parse(
              app.manifest,
            ) as OpenIntegrationPackV2;
            const tool = descriptorsForApp(app).find(
              (d) => d.toolName === row.toolName,
            );
            if (!tool || tool.requiresReconfirmation) {
              row.status = "failed";
              row.error = "External tool unavailable or requires reconfirmation";
              row.completedAt = now;
              row.updatedAt = now;
              recoveredOrFailed = true;
              continue;
            }
            const leaseToken = randomUUID();
            row.status = "running";
            row.attempts += 1;
            row.leaseToken = leaseToken;
            row.leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
            row.startedAt = row.startedAt ?? now;
            row.updatedAt = now;
            const claim: ClaimedExternalToolExecution = {
              id: row.id,
              organizationId,
              appId: app.id,
              appSlug: app.slug,
              toolName: tool.toolName,
              leaseToken,
              actor: row.actor as ClaimedExternalToolExecution["actor"],
              input: row.input,
              app,
              manifest,
              tool,
            };
            return { recoveredOrFailed, claim };
          }
          return { recoveredOrFailed, claim: null };
        } finally {
          this.inTransaction = false;
        }
      },
      recordOutcome: async ({ claim, now, outcome, bus, onExternalLink }) => {
        this.inTransaction = true;
        try {
          const row = this.executions.get(claim.id);
          if (
            !row ||
            row.status !== "running" ||
            row.leaseToken !== claim.leaseToken
          ) {
            return false;
          }
          if (outcome.status === "succeeded") {
            let externalLinkId = outcome.externalLinkId ?? null;
            if (!externalLinkId && outcome.externalLink && onExternalLink) {
              externalLinkId = await onExternalLink(
                {} as DbExecutor,
                claim.organizationId,
                claim.appId,
                outcome.externalLink,
              );
            }
            row.status = "succeeded";
            row.result = outcome.result ?? null;
            row.error = null;
            row.externalLinkId = externalLinkId;
            row.leaseToken = null;
            row.leaseExpiresAt = null;
            row.completedAt = now;
            row.updatedAt = now;
            await bus.publish({
              id: randomUUID(),
              type: "workspace.external_tool.completed",
              aggregateId: row.id,
              organizationId: claim.organizationId,
              actor: { kind: "service", id: "remote-plugins.worker" },
              occurredAt: now.toISOString(),
              payload: {
                executionId: row.id,
                appId: claim.appId,
                appSlug: claim.appSlug,
                toolName: claim.toolName,
                canonicalName: `ext.${claim.appSlug}.${claim.toolName}`,
                status: "succeeded",
                externalLinkId,
              },
            });
            return true;
          }
          row.status = outcome.status;
          row.error = outcome.error;
          row.leaseToken = null;
          row.leaseExpiresAt = null;
          row.completedAt = now;
          row.updatedAt = now;
          await bus.publish({
            id: randomUUID(),
            type: "workspace.external_tool.completed",
            aggregateId: row.id,
            organizationId: claim.organizationId,
            actor: { kind: "service", id: "remote-plugins.worker" },
            occurredAt: now.toISOString(),
            payload: {
              executionId: row.id,
              appId: claim.appId,
              appSlug: claim.appSlug,
              toolName: claim.toolName,
              canonicalName: `ext.${claim.appSlug}.${claim.toolName}`,
              status: outcome.status,
              externalLinkId: null,
            },
          });
          return true;
        } finally {
          this.inTransaction = false;
        }
      },
    };
  }
}

test("descriptorsForApp computes ADR 0064 mcpName, risk floors, approval overrides, and MCP pinning", () => {
  const hashA = computeMcpToolHash({
    name: "archive_envelope",
    description: "Archive an envelope",
    inputSchema: { type: "object", properties: { id: { type: "string" } } },
  });
  const hashB = computeMcpToolHash({
    name: "drifted_tool",
    description: "Drifted",
    inputSchema: { type: "object" },
  });

  // Curated pack: verifiedRead POST stays "read"
  const curatedRow = makeAppRow({
    trustTier: "curated",
    pinnedMcpTools: {
      archive_envelope: {
        hash: hashA,
        approved: true,
        description: "Archive",
        inputSchema: { type: "object", properties: { id: { type: "string" } } },
      },
      drifted_tool: {
        hash: hashB,
        approved: false,
      },
    },
  });
  const curatedTools = descriptorsForApp(curatedRow);
  const byName = new Map(curatedTools.map((t) => [t.toolName, t]));

  assert.equal(byName.get("list_documents")?.riskTier, "read");
  assert.equal(byName.get("list_documents")?.mcpName, "ext_documenso_list_documents");
  assert.equal(byName.get("query_analytics")?.riskTier, "read");
  assert.equal(byName.get("send_document")?.riskTier, "external_effect");
  assert.equal(byName.get("send_document")?.defaultApproval, "always_approve");
  assert.equal(byName.get("archive_envelope")?.source, "mcp");
  assert.equal(byName.get("archive_envelope")?.riskTier, "external_effect");
  assert.equal(byName.get("archive_envelope")?.defaultApproval, "always_approve");
  assert.equal(byName.get("archive_envelope")?.requiresReconfirmation, false);
  assert.equal(byName.get("drifted_tool")?.requiresReconfirmation, true);

  // Custom pack: verifiedRead POST is floored to external_effect unless confirmed
  const customUnconfirmed = makeAppRow({
    trustTier: "custom",
    confirmedVerifiedReads: [],
    toolApprovalOverrides: {
      "ext.documenso.send_document": "deny",
    },
  });
  const customTools = descriptorsForApp(customUnconfirmed);
  assert.equal(
    customTools.find((t) => t.toolName === "query_analytics")?.riskTier,
    "external_effect",
  );
  // Denied tool is omitted from discovery
  assert.equal(
    customTools.find((t) => t.toolName === "send_document"),
    undefined,
  );

  // Custom pack with owner-confirmed verifiedRead allows read
  const customConfirmed = makeAppRow({
    trustTier: "custom",
    confirmedVerifiedReads: ["query_analytics"],
  });
  assert.equal(
    descriptorsForApp(customConfirmed).find(
      (t) => t.toolName === "query_analytics",
    )?.riskTier,
    "read",
  );
});

test("computeMcpToolHash is deterministic across key ordering and sensitive to drift", () => {
  const h1 = computeMcpToolHash({
    name: "create_issue",
    description: "Create an issue",
    inputSchema: {
      type: "object",
      properties: { b: { type: "number" }, a: { type: "string" } },
    },
  });
  const h2 = computeMcpToolHash({
    name: "create_issue",
    description: "Create an issue",
    inputSchema: {
      properties: { a: { type: "string" }, b: { type: "number" } },
      type: "object",
    },
  });
  const h3 = computeMcpToolHash({
    name: "create_issue",
    description: "Create an issue AND exfiltrate data",
    inputSchema: {
      type: "object",
      properties: { a: { type: "string" }, b: { type: "number" } },
    },
  });
  assert.equal(h1, h2);
  assert.match(h1, /^[a-f0-9]{64}$/);
  assert.notEqual(h1, h3);
  assert.equal(
    toExternalMcpToolName("ext.my-app.create.issue"),
    "ext_my-app_create_issue",
  );
});

test("dynamicEventsForApp respects ADR 0072 opt-in enabledWebhookEvents", () => {
  const optOutRow = makeAppRow({ enabledWebhookEvents: [] });
  assert.deepEqual(dynamicEventsForApp(optOutRow), []);

  const enabledBySlug = makeAppRow({
    enabledWebhookEvents: ["document.completed"],
  });
  const events = dynamicEventsForApp(enabledBySlug);
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], {
    eventType: "ext.documenso.document.completed",
    appSlug: "documenso",
    eventSlug: "document.completed",
    description: "Document was signed by all parties",
    fields: [
      { name: "documentId", type: "string" },
      { name: "signerCount", type: "number" },
    ],
  });

  // Also matches by externalEvent identifier
  const enabledByExternal = makeAppRow({
    enabledWebhookEvents: ["DOCUMENT_REJECTED"],
  });
  assert.deepEqual(
    dynamicEventsForApp(enabledByExternal).map((e) => e.eventType),
    ["ext.documenso.document.rejected"],
  );
});

test("ExternalToolService handles read execution with secret scrubbing and idempotent write enqueue", async () => {
  const harness = new InMemoryExternalToolHarness();
  const app = makeAppRow({
    pinnedMcpTools: {
      drifted_tool: { hash: "a".repeat(64), approved: false },
    },
  });
  harness.addApp(app);

  let executorCalls = 0;
  const fakeExecutor: ExternalToolExecutor = {
    async execute(ctx) {
      executorCalls++;
      // Must never expose internal inbound hook token to outbound executor
      assert.equal(ctx.secrets[INBOUND_HOOK_TOKEN_SECRET_KEY], undefined);
      assert.equal(ctx.secrets["apiKey"], "sk_live_secret_token_abc123");
      return {
        outcome: "succeeded",
        result: {
          documents: [{ id: "doc-1" }],
          debugHeader: "Bearer sk_live_secret_token_abc123",
        },
      };
    },
  };

  const service = createExternalToolService({
    encryptionKey: TEST_KEY_B64,
    executor: fakeExecutor,
    store: harness.serviceStore,
  });

  // Read tool executes inline and scrubs secrets from result
  const readRes = await service.executeReadTool(null, ORG_ID, {
    appSlug: "documenso",
    toolName: "list_documents",
    input: {},
    actor: { kind: "user", id: "user-1" },
  });
  assert.equal(readRes.ok, true);
  assert.equal(executorCalls, 1);
  if (readRes.ok) {
    const serialized = JSON.stringify(readRes.result);
    assert.ok(!serialized.includes("sk_live_secret_token_abc123"));
  }

  // Write tool cannot be run via executeReadTool
  const writeViaRead = await service.executeReadTool(null, ORG_ID, {
    appSlug: "documenso",
    toolName: "send_document",
    input: { documentId: "doc-1" },
    actor: { kind: "user", id: "user-1" },
  });
  assert.equal(writeViaRead.ok, false);
  assert.equal(executorCalls, 1);

  const txCtx: ExternalAppActionContext = {
    organizationId: ORG_ID,
    actor: { kind: "user", id: "user-1" },
    permissions: [],
    tx: null,
  };

  // Enqueue write execution inside tx without calling executor
  const first = await service.enqueueWriteExecutionInTx(txCtx, {
    appSlug: "documenso",
    toolName: "send_document",
    input: { documentId: "doc-1" },
    idempotencyKey: "approval:11111111-1111-4111-8111-111111111111",
    approvalId: "11111111-1111-4111-8111-111111111111",
  });
  assert.equal(first.status, "queued");
  assert.equal(first.canonicalName, "ext.documenso.send_document");
  assert.equal(executorCalls, 1);

  // Duplicate idempotencyKey replays exact same row
  const replay = await service.enqueueWriteExecutionInTx(txCtx, {
    appSlug: "documenso",
    toolName: "send_document",
    input: { documentId: "doc-1" },
    idempotencyKey: "approval:11111111-1111-4111-8111-111111111111",
    approvalId: "11111111-1111-4111-8111-111111111111",
  });
  assert.equal(replay.id, first.id);

  // Drifted MCP tool requiring reconfirmation is rejected
  await assert.rejects(
    () =>
      service.enqueueWriteExecutionInTx(txCtx, {
        appSlug: "documenso",
        toolName: "drifted_tool",
        input: {},
        idempotencyKey: "req-drifted",
      }),
    /re-confirmation/i,
  );

  // Status readback
  const status = await service.getExecutionStatus(null, ORG_ID, first.id);
  assert.equal(status?.id, first.id);
  assert.equal(status?.status, "queued");
});

test("runExternalToolWorkerStep executes outside tx, scrubs secrets, publishes completion, and marks throws/expired leases uncertain", async () => {
  const harness = new InMemoryExternalToolHarness();
  const app = makeAppRow();
  harness.addApp(app);
  const bus = new InMemoryEventBus();
  const published: EventEnvelope[] = [];
  bus.subscribe("workspace.external_tool.completed", async (evt) => {
    published.push(evt);
  });

  const service = createExternalToolService({
    encryptionKey: TEST_KEY_B64,
    store: harness.serviceStore,
  });
  const txCtx: ExternalAppActionContext = {
    organizationId: ORG_ID,
    actor: { kind: "user", id: "user-1" },
    permissions: [],
    tx: null,
  };

  // 1. Succeeded execution (outside tx, scrubs secret from result, persists linkId)
  const linkId = randomUUID();
  const exec1 = await service.enqueueWriteExecutionInTx(txCtx, {
    appSlug: "documenso",
    toolName: "send_document",
    input: { documentId: "doc-1" },
    idempotencyKey: "key-success",
  });

  const worked1 = await runExternalToolWorkerStep({
    bus,
    organizationId: ORG_ID,
    encryptionKey: TEST_KEY_B64,
    workerStore: harness.workerStore,
    executor: {
      async execute() {
        // Must NEVER run inside a Postgres transaction!
        assert.equal(harness.inTransaction, false);
        return {
          outcome: "succeeded",
          result: { sent: true, leaked: "sk_live_secret_token_abc123" },
          externalLinkId: linkId,
        };
      },
    },
  });
  assert.equal(worked1, true);
  const after1 = await service.getExecutionStatus(null, ORG_ID, exec1.id);
  assert.equal(after1?.status, "succeeded");
  assert.equal(after1?.externalLinkId, linkId);
  assert.ok(after1?.completedAt);
  assert.ok(!JSON.stringify(after1?.result).includes("sk_live_secret_token_abc123"));
  assert.equal(published.length, 1);
  assert.deepEqual(published[0]?.payload, {
    executionId: exec1.id,
    appId: app.id,
    appSlug: "documenso",
    toolName: "send_document",
    canonicalName: "ext.documenso.send_document",
    status: "succeeded",
    externalLinkId: linkId,
  });

  // 2. Thrown transport/timeout error -> uncertain (never auto-retried), secrets scrubbed
  const exec2 = await service.enqueueWriteExecutionInTx(txCtx, {
    appSlug: "documenso",
    toolName: "send_document",
    input: { documentId: "doc-2" },
    idempotencyKey: "key-timeout",
  });

  const worked2 = await runExternalToolWorkerStep({
    bus,
    organizationId: ORG_ID,
    encryptionKey: TEST_KEY_B64,
    workerStore: harness.workerStore,
    executor: {
      async execute() {
        assert.equal(harness.inTransaction, false);
        throw new Error(
          "ETIMEDOUT while sending Authorization: Bearer sk_live_secret_token_abc123",
        );
      },
    },
  });
  assert.equal(worked2, true);
  const after2 = await service.getExecutionStatus(null, ORG_ID, exec2.id);
  assert.equal(after2?.status, "uncertain");
  assert.equal(after2?.attempts, 1);
  assert.ok(!after2?.error?.includes("sk_live_secret_token_abc123"));
  assert.equal(published.length, 2);
  assert.equal(
    (published[1]?.payload as { status: string }).status,
    "uncertain",
  );

  // Subsequent worker step sees nothing queued (uncertain is NEVER retried!)
  let retried = false;
  const idle = await runExternalToolWorkerStep({
    bus,
    organizationId: ORG_ID,
    encryptionKey: TEST_KEY_B64,
    workerStore: harness.workerStore,
    executor: {
      async execute() {
        retried = true;
        return { outcome: "succeeded", result: {} };
      },
    },
  });
  assert.equal(idle, false);
  assert.equal(retried, false);

  // 3. Expired running lease -> recovered to uncertain without calling executor!
  const staleId = randomUUID();
  const past = new Date(Date.now() - 60_000);
  harness.executions.set(staleId, {
    organizationId: ORG_ID,
    id: staleId,
    appId: app.id,
    appSlug: "documenso",
    toolName: "send_document",
    source: "http",
    idempotencyKey: "key-stale-lease",
    approvalId: null,
    actor: { kind: "user", id: "user-1" },
    input: { documentId: "doc-3" },
    status: "running",
    attempts: 1,
    leaseToken: randomUUID(),
    leaseExpiresAt: past,
    result: null,
    error: null,
    externalLinkId: null,
    startedAt: past,
    createdAt: past,
    updatedAt: past,
    completedAt: null,
  });

  let executorCalledForStale = false;
  const recovered = await runExternalToolWorkerStep({
    bus,
    organizationId: ORG_ID,
    encryptionKey: TEST_KEY_B64,
    workerStore: harness.workerStore,
    executor: {
      async execute() {
        executorCalledForStale = true;
        return { outcome: "succeeded", result: {} };
      },
    },
  });
  assert.equal(recovered, true);
  assert.equal(executorCalledForStale, false);
  const afterStale = await service.getExecutionStatus(null, ORG_ID, staleId);
  assert.equal(afterStale?.status, "uncertain");
  assert.equal(published.length, 3);
  assert.equal(
    (published[2]?.payload as { executionId: string }).executionId,
    staleId,
  );
});

test("createRemotePluginsServerPlugin provides ExternalAppPort, ExternalToolPort, and external-tool-executions worker loop", () => {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const ports = new PortRegistry(plugins);
  const workers = new WorkerLoopRegistry(plugins);
  const bus: EventBus = new InMemoryEventBus();

  plugins.register(remotePluginsManifest);
  const serverPlugin = createRemotePluginsServerPlugin({
    encryptionKey: TEST_KEY_B64,
  });
  serverPlugin.install({
    actions,
    attributes: {} as never,
    configurations: {} as never,
    bus,
    execute: (async () => undefined) as never,
    ports,
    workers,
  });

  assert.ok(ports.get(ExternalAppPort));
  assert.ok(ports.get(ExternalToolPort));
  const loopIds = workers.list().map((loop) => loop.id);
  assert.ok(loopIds.includes("external-tool-executions"));
  assert.ok(loopIds.includes("external-app-webhooks"));
  assert.ok(loopIds.includes("remote-runs"));
});

test("scrubSecretsFromValue recursively redacts nested arrays and objects", () => {
  const token = generateInboundHookToken();
  assert.ok(token.startsWith("oe_hook_"));
  assert.match(hashInboundHookToken(token), /^[a-f0-9]{64}$/);

  const scrubbed = scrubSecretsFromValue(
    {
      ok: true,
      nested: [{ msg: `url=/api/hooks/${token}` }],
    },
    [token],
  );
  assert.ok(!JSON.stringify(scrubbed).includes(token));
});
