import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AgentAutonomyPolicy,
  ConfigureExternalAppInput,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  DeleteExternalLinkInput,
  ExternalAppManifest,
  ExternalAppManifestV1,
  ExternalAppView,
  ExternalDynamicEventSchema,
  ExternalInboundWebhookPort,
  ExternalLinkBadgeTone,
  ExternalToolDescriptor,
  ExternalToolExecutionView,
  ExternalToolPort,
  ExternalToolStatusInput,
  InstallExternalAppInput,
  IntegrationCatalogIndex,
  InvokeExternalToolInput,
  InvokeExternalToolResult,
  ListExternalLinksInput,
  OpenIntegrationPackV2,
  UpsertExternalLinkInput,
  WorkspaceExternalLink,
  effectiveHttpToolRiskTier,
  isIntegrationPackV2,
  resolveExternalAppBaseUrl,
  resolveExternalAppFields,
  resolveExternalAppHealthMethod,
  resolveExternalAppHealthPath,
  resolveExternalAppWebhookPath,
} from "./index.ts";

const DIGEST =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const SHA256_HEX =
  "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

test("ExternalAppManifest preserves v1 compatibility with and without schemaVersion", () => {
  const withoutVersion = ExternalAppManifest.parse({
    id: "legacy-sync",
    name: "Legacy Sync",
    version: "1.0.0",
    baseUrl: "https://sync.example.com",
  });
  assert.equal(withoutVersion.schemaVersion, 1);
  assert.equal(isIntegrationPackV2(withoutVersion), false);
  assert.equal(resolveExternalAppBaseUrl(withoutVersion), "https://sync.example.com");
  assert.equal(resolveExternalAppHealthPath(withoutVersion), "/health");
  assert.equal(resolveExternalAppHealthMethod(withoutVersion), "GET");
  assert.equal(resolveExternalAppWebhookPath(withoutVersion), "/webhook");

  const withExplicitVersion = ExternalAppManifestV1.parse({
    schemaVersion: 1,
    id: "legacy-sync",
    name: "Legacy Sync",
    version: "1.0.0",
    baseUrl: "https://sync.example.com",
    subscribes: ["crm.deal.*"],
    requestedActions: ["crm.deal.get"],
    setupSchema: [{ key: "tenant", label: "Tenant", type: "string" }],
  });
  assert.equal(withExplicitVersion.schemaVersion, 1);
  assert.equal(resolveExternalAppFields(withExplicitVersion).length, 1);
});

test("OpenIntegrationPackV2 validates outbound HTTP + MCP, all 5 inbound verifier presets, UI, starter recipes, and deploy blueprint", () => {
  const pack = ExternalAppManifest.parse({
    schemaVersion: 2,
    id: "documenso",
    name: "Documenso",
    version: "1.2.0",
    description: "Open-source e-signatures",
    category: "revenue",
    trustTier: "curated",
    ssoSupport: "oidc_free",
    instance: {
      defaultBaseUrl: "https://sign.example.com",
      baseUrlEditable: true,
      healthCheck: {
        method: "HEAD",
        path: "/api/health",
      },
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
        { key: "apiKey", label: "API Key", type: "secret", required: true },
      ],
    },
    outbound: {
      mcpServer: {
        path: "/mcp",
        headers: { "X-Client": "owneverything" },
        toolOverrides: {
          send_envelope: {
            defaultApproval: "always_approve",
            description: "Send signing invite to external recipients",
          },
        },
      },
      httpTools: [
        {
          name: "list_documents",
          description: "List e-signature documents",
          riskTier: "read",
          inputSchema: { type: "object", properties: {} },
          request: {
            method: "GET",
            path: "/api/v1/documents",
            query: { page: "{{input.page}}" },
          },
          response: {
            pick: { documents: "documents" },
            maxBytes: 32768,
          },
        },
        {
          name: "send_document",
          description: "Send an e-signature document for signature",
          riskTier: "external_effect",
          defaultApproval: "always_approve",
          inputSchema: {
            type: "object",
            properties: { documentId: { type: "string" } },
            required: ["documentId"],
          },
          request: {
            method: "POST",
            path: "/api/v1/documents/{{input.documentId}}/send",
            body: { sendEmail: true },
          },
          link: {
            module: "crm",
            recordType: "deal",
            recordId: "{{input.dealId}}",
            externalType: "envelope",
            externalId: "{{response.id}}",
            title: "{{response.title}}",
            status: "sent",
            badgeTone: "info",
            deepLinkUrl: "/documents/{{response.id}}",
          },
        },
      ],
    },
    inbound: {
      webhooks: [
        {
          id: "primary",
          verifier: {
            kind: "hmac_sha256_hex",
            headerName: "X-Documenso-Signature",
            prefix: "sha256=",
            secretKey: "webhookSecret",
          },
          deliveryIdPath: "id",
          eventTypePath: "event",
          events: [
            {
              externalEvent: "DOCUMENT_COMPLETED",
              eventSlug: "document.completed",
              description: "Fired when all recipients sign",
              extract: {
                documentId: { path: "payload.id", type: "string" },
                recipientCount: { path: "payload.recipients.length", type: "number" },
                completed: { path: "payload.completed", type: "boolean" },
              },
              updateLink: {
                externalType: "envelope",
                externalId: "{{payload.id}}",
                status: "signed",
                badgeTone: "success",
              },
            },
          ],
        },
        {
          id: "svix-hook",
          verifier: { kind: "standard_webhooks_svix", secretKey: "svixSecret" },
          deliveryIdPath: "id",
          eventTypePath: "type",
          events: [{ externalEvent: "SIGNED", eventSlug: "svix.signed" }],
        },
        {
          id: "ts-hook",
          verifier: {
            kind: "hmac_timestamp_v1",
            headerName: "X-Signature",
            toleranceSeconds: 120,
          },
          deliveryIdPath: "deliveryId",
          eventTypePath: "event",
          events: [{ externalEvent: "VIEWED", eventSlug: "ts.viewed" }],
        },
        {
          id: "header-hook",
          verifier: { kind: "header_secret", headerName: "X-Webhook-Token" },
          deliveryIdPath: "id",
          eventTypePath: "event",
          events: [{ externalEvent: "OPENED", eventSlug: "header.opened" }],
        },
        {
          id: "bearer-hook",
          verifier: { kind: "bearer_token" },
          deliveryIdPath: "id",
          eventTypePath: "event",
          events: [{ externalEvent: "REJECTED", eventSlug: "bearer.rejected" }],
        },
      ],
    },
    ui: {
      navLink: { label: "Documenso", path: "/documents" },
      recordCards: [
        {
          targetModule: "crm",
          targetType: "deal",
          externalType: "envelope",
          title: "Signatures",
        },
      ],
    },
    starterRecipes: [
      {
        id: "notify-signed",
        kind: "automation",
        name: "Notify team when document is signed",
        enabledByDefault: false,
      },
    ],
    deploy: {
      runtimeClass: "standard",
      image: `ghcr.io/documenso/documenso@${DIGEST}`,
      licenseSpdx: "AGPL-3.0-only",
      port: 3000,
      healthPath: "/api/health",
      postgres: {
        database: "documenso",
        role: "documenso_app",
        envVar: "NEXT_PRIVATE_DATABASE_URL",
      },
      storage: { r2Prefix: true },
      env: { NEXT_PUBLIC_WEBAPP_URL: "{{baseUrl}}" },
      bootstrap: { kind: "command", command: ["npx", "prisma", "migrate", "deploy"] },
    },
  });

  assert.equal(pack.schemaVersion, 2);
  assert.equal(isIntegrationPackV2(pack), true);
  assert.equal(
    resolveExternalAppBaseUrl(pack, "https://custom.sign.local"),
    "https://custom.sign.local",
  );
  assert.equal(resolveExternalAppBaseUrl(pack), "https://sign.example.com");
  assert.equal(resolveExternalAppHealthPath(pack), "/api/health");
  assert.equal(resolveExternalAppHealthMethod(pack), "HEAD");
  assert.equal(resolveExternalAppWebhookPath(pack), null);
  assert.equal(resolveExternalAppFields(pack).length, 1);

  // Reject enabledByDefault: true on starter recipes
  assert.throws(() =>
    OpenIntegrationPackV2.parse({
      ...pack,
      starterRecipes: [
        {
          id: "bad-recipe",
          kind: "automation",
          name: "Auto enabled",
          enabledByDefault: true,
        },
      ],
    }),
  );

  // Reject unpinned image in deploy blueprint
  assert.throws(() =>
    OpenIntegrationPackV2.parse({
      ...pack,
      deploy: {
        ...pack.deploy!,
        image: "ghcr.io/documenso/documenso:latest",
      },
    }),
  );

  // Reject response.maxBytes > 65536
  assert.throws(() =>
    OpenIntegrationPackV2.parse({
      ...pack,
      outbound: {
        httpTools: [
          {
            name: "too_big",
            description: "Exceeds 64 KiB cap",
            riskTier: "read",
            inputSchema: { type: "object" },
            request: { method: "GET", path: "/items" },
            response: { maxBytes: 100_000 },
          },
        ],
      },
    }),
  );

  // Reject duplicate httpTool names
  assert.throws(() =>
    OpenIntegrationPackV2.parse({
      ...pack,
      outbound: {
        httpTools: [
          pack.outbound!.httpTools![0]!,
          pack.outbound!.httpTools![0]!,
        ],
      },
    }),
  );
});

test("effectiveHttpToolRiskTier enforces ADR 0070 + ADR 0072 structural risk floor and verifiedRead rules", () => {
  const getTool = {
    riskTier: "read" as const,
    request: { method: "GET" as const, path: "/items" },
  };
  const headTool = {
    riskTier: "read" as const,
    request: { method: "HEAD" as const, path: "/items" },
  };
  const postVerifiedRead = {
    riskTier: "read" as const,
    verifiedRead: true,
    request: { method: "POST" as const, path: "/api/query" },
  };
  const postUnverified = {
    riskTier: "read" as const,
    request: { method: "POST" as const, path: "/api/query" },
  };
  const postInternalWrite = {
    riskTier: "internal_write" as const,
    request: { method: "POST" as const, path: "/api/items" },
  };
  const deleteAdmin = {
    riskTier: "admin" as const,
    request: { method: "DELETE" as const, path: "/api/org" },
  };

  assert.equal(effectiveHttpToolRiskTier(getTool, "custom", false), "read");
  assert.equal(effectiveHttpToolRiskTier(headTool, "custom", false), "read");

  // Curated pack with verifiedRead: true allows POST read
  assert.equal(effectiveHttpToolRiskTier(postVerifiedRead, "curated", false), "read");
  // Custom pack with verifiedRead: true requires explicit owner confirmation
  assert.equal(
    effectiveHttpToolRiskTier(postVerifiedRead, "custom", false),
    "external_effect",
  );
  assert.equal(
    effectiveHttpToolRiskTier(postVerifiedRead, "community", false),
    "external_effect",
  );
  assert.equal(effectiveHttpToolRiskTier(postVerifiedRead, "custom", true), "read");

  // Without verifiedRead: true, POST is always floored at external_effect
  assert.equal(
    effectiveHttpToolRiskTier(postUnverified, "curated", true),
    "external_effect",
  );
  assert.equal(
    effectiveHttpToolRiskTier(postInternalWrite, "curated", true),
    "external_effect",
  );
  // Higher risk tiers (admin) are preserved
  assert.equal(effectiveHttpToolRiskTier(deleteAdmin, "curated", false), "admin");
});

test("IntegrationCatalogIndex, external tool schemas, ports, external links, and approvals extension validate cleanly", () => {
  const index = IntegrationCatalogIndex.parse({
    entries: [
      {
        id: "documenso",
        name: "Documenso",
        version: "1.0.0",
        schemaVersion: 2,
        sha256: SHA256_HEX,
        manifestUrl: "https://integrations.owneverything.org/packs/documenso.json",
        trustTier: "curated",
        ssoSupport: "oidc_free",
      },
    ],
  });
  assert.equal(index.schemaVersion, 1);
  assert.equal(index.entries.length, 1);

  const appId = "11111111-1111-4111-8111-111111111111";
  const execId = "22222222-2222-4222-8222-222222222222";
  const linkId = "33333333-3333-4333-8333-333333333333";

  const descriptor = ExternalToolDescriptor.parse({
    appId,
    appSlug: "documenso",
    appName: "Documenso",
    toolName: "send_document",
    canonicalName: "ext.documenso.send_document",
    mcpName: "ext_documenso_send_document",
    description: "Send a document",
    source: "http",
    riskTier: "external_effect",
    defaultApproval: "always_approve",
    inputSchema: { type: "object" },
  });
  assert.equal(descriptor.canonicalName, "ext.documenso.send_document");

  const invokeInput = InvokeExternalToolInput.parse({
    appSlug: "documenso",
    toolName: "send_document",
    input: { documentId: "doc_1" },
  });
  assert.equal(invokeInput.appSlug, "documenso");

  const invokeResult = InvokeExternalToolResult.parse({
    status: "queued",
    executionId: execId,
  });
  assert.equal(invokeResult.status, "queued");

  assert.equal(
    ExternalToolStatusInput.parse({ executionId: execId }).executionId,
    execId,
  );

  const execView = ExternalToolExecutionView.parse({
    id: execId,
    organizationId: "org_1",
    appId,
    appSlug: "documenso",
    toolName: "send_document",
    canonicalName: "ext.documenso.send_document",
    source: "http",
    status: "succeeded",
    approvalId: null,
    idempotencyKey: "req-1",
    attempts: 1,
    result: { ok: true },
    error: null,
    externalLinkId: linkId,
    startedAt: "2026-12-07T00:00:00.000Z",
    completedAt: "2026-12-07T00:00:01.000Z",
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:01.000Z",
  });
  assert.equal(execView.status, "succeeded");

  const dynEvent = ExternalDynamicEventSchema.parse({
    eventType: "ext.documenso.document.completed",
    appSlug: "documenso",
    eventSlug: "document.completed",
    fields: [{ name: "documentId", type: "string" }],
  });
  assert.equal(dynEvent.fields.length, 1);

  assert.equal(ExternalToolPort.key, "workspace.external-tool");
  assert.equal(ExternalInboundWebhookPort.key, "workspace.external-webhook");

  // External links contracts
  assert.equal(ExternalLinkBadgeTone.parse("success"), "success");
  const link = WorkspaceExternalLink.parse({
    id: linkId,
    organizationId: "org_1",
    module: "crm",
    recordType: "deal",
    recordId: "deal-123",
    externalAppId: appId,
    externalAppSlug: "documenso",
    externalType: "envelope",
    externalId: "env_42",
    title: "MSA Agreement",
    status: "signed",
    badgeTone: "success",
    deepLinkUrl: "https://sign.example.com/documents/env_42",
    metadata: { signers: 2 },
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:01.000Z",
  });
  assert.equal(link.externalId, "env_42");

  const upsert = UpsertExternalLinkInput.parse({
    module: "crm",
    recordType: "deal",
    recordId: "deal-123",
    externalAppId: appId,
    externalType: "envelope",
    externalId: "env_42",
    title: "MSA Agreement",
    deepLinkUrl: "https://sign.example.com/documents/env_42",
  });
  assert.equal(upsert.badgeTone, "neutral");
  assert.throws(() =>
    UpsertExternalLinkInput.parse({
      module: "crm",
      recordType: "deal",
      recordId: "deal-123",
      externalAppId: appId,
      externalType: "envelope",
      externalId: "env_42",
      title: "Bad link",
      deepLinkUrl: "javascript:alert(1)",
    }),
  );

  assert.equal(ListExternalLinksInput.parse({}).limit, 50);
  assert.equal(DeleteExternalLinkInput.parse({ id: linkId }).id, linkId);

  // AgentAutonomyPolicy extension
  assert.deepEqual(
    AgentAutonomyPolicy.parse(DEFAULT_AGENT_AUTONOMY_POLICY),
    DEFAULT_AGENT_AUTONOMY_POLICY,
  );
  const policyWithTools = AgentAutonomyPolicy.parse({
    ...DEFAULT_AGENT_AUTONOMY_POLICY,
    toolApprovalOverrides: {
      "ext.documenso.send_document": "always_approve",
      "ext.posthog.query_hogql": "auto",
    },
  });
  assert.equal(
    policyWithTools.toolApprovalOverrides?.["ext.documenso.send_document"],
    "always_approve",
  );

  // Additive InstallExternalAppInput / ConfigureExternalAppInput / ExternalAppView
  const installInput = InstallExternalAppInput.parse({
    manifest: { id: "documenso" },
    baseUrl: "https://sign.example.com",
    trustTier: "curated",
    enabledWebhookEvents: ["document.completed"],
    confirmedVerifiedReads: ["query_hogql"],
    confirmedMcpToolHashes: { send_envelope: SHA256_HEX },
    toolApprovalOverrides: { "ext.documenso.send_document": "always_approve" },
  });
  assert.equal(installInput.trustTier, "curated");

  const configInput = ConfigureExternalAppInput.parse({
    id: appId,
    baseUrl: "https://sign2.example.com",
    enabledWebhookEvents: [],
    toolApprovalOverrides: { "ext.documenso.send_document": "deny" },
  });
  assert.equal(configInput.baseUrl, "https://sign2.example.com");

  const view = ExternalAppView.parse({
    id: appId,
    slug: "documenso",
    name: "Documenso",
    version: "1.0.0",
    description: "E-sign",
    category: "revenue",
    agentId: "agent:ext:documenso",
    manifestUrl: null,
    manifest: {
      schemaVersion: 2,
      id: "documenso",
      name: "Documenso",
      version: "1.0.0",
      instance: {},
      connection: { kind: "api_key" },
    },
    state: "enabled",
    enabled: true,
    configured: true,
    config: {},
    secretKeys: ["apiKey"],
    hasWebhookSecret: true,
    webhookSecretVersion: 1,
    autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
    capabilities: [],
    subscribes: [],
    setupSchema: [],
    registeredBy: "user_1",
    responsibleUserId: "user_1",
    healthStatus: "healthy",
    lastHealthCheckAt: null,
    lastHealthError: null,
    rowVersion: 1,
    createdAt: "2026-12-07T00:00:00.000Z",
    updatedAt: "2026-12-07T00:00:00.000Z",
    schemaVersion: 2,
    baseUrl: "https://sign.example.com",
    inboundHookPath: "/api/hooks/token123",
    enabledWebhookEvents: ["document.completed"],
    trustTier: "curated",
    ssoSupport: "oidc_free",
    pinnedMcpTools: { send_envelope: { hash: SHA256_HEX, approved: true } },
    catalogVersionAvailable: "1.1.0",
  });
  assert.equal(view.schemaVersion, 2);
  assert.equal(view.catalogVersionAvailable, "1.1.0");
});
