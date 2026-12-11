import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import {
  BUNDLED_INTEGRATION_CATALOG,
  BUNDLED_INTEGRATION_PACK_JSON,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  ExternalAppManifest,
  ExternalAppPort,
  IntegrationCatalogIndex,
  getBundledIntegrationPack,
  type ExternalAppService,
  type ExternalAppView,
} from "@owneverything/contracts";
import { APP_MANAGE } from "@owneverything/core";
import { handleExternalApps } from "./external-apps.ts";
import {
  MAX_CATALOG_INDEX_BYTES,
  MAX_PACK_MANIFEST_BYTES,
  diffExternalAppManifests,
  loadCatalogPackManifest,
  loadIntegrationCatalog,
} from "./integration-catalog.ts";
import type { Workspace } from "./workspace.ts";

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

function sha256(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

test("loadIntegrationCatalog returns bundled fallback when no URL is configured", async () => {
  const result = await loadIntegrationCatalog({ catalogUrl: null });
  assert.equal(result.source, "bundled");
  assert.equal(result.catalog.entries.length, 8);
  assert.deepEqual(
    result.catalog.entries.map((e) => e.id).sort(),
    [
      "calcom",
      "documenso",
      "formbricks",
      "instantly",
      "listmonk",
      "n8n",
      "posthog",
      "umami",
    ],
  );
  assert.equal(result.fallbackReason, undefined);
});

test("loadIntegrationCatalog fetches remote catalog-index.json with redirect error and parses schema", async () => {
  const documensoRaw = BUNDLED_INTEGRATION_PACK_JSON["documenso"]!;
  const remoteIndex = IntegrationCatalogIndex.parse({
    schemaVersion: 1,
    generatedAt: "2026-12-08T01:00:00.000Z",
    entries: [
      {
        id: "documenso",
        name: "Documenso",
        version: "1.1.0",
        schemaVersion: 2,
        description: "Updated remote Documenso pack",
        category: "revenue",
        sha256: sha256(documensoRaw),
        manifestUrl: "https://catalog.example.test/packs/documenso.json",
        trustTier: "curated",
        ssoSupport: "oidc_free",
      },
    ],
  });

  let observedRedirect: RequestRedirect | undefined;
  const fetcher: typeof fetch = async (_input, init) => {
    observedRedirect = init?.redirect;
    return new Response(JSON.stringify(remoteIndex), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const result = await loadIntegrationCatalog({
    catalogUrl: "https://catalog.example.test/catalog-index.json",
    resolveDns: publicDns,
    fetcher,
  });

  assert.equal(observedRedirect, "error");
  assert.equal(result.source, "remote");
  assert.equal(result.catalog.entries.length, 1);
  assert.equal(result.catalog.entries[0]?.version, "1.1.0");
});

test("loadIntegrationCatalog falls back to BUNDLED_INTEGRATION_CATALOG on network, HTTP, JSON, schema, size, or SSRF errors", async () => {
  // 1. Network error
  const networkFallback = await loadIntegrationCatalog({
    catalogUrl: "https://catalog.example.test/catalog-index.json",
    resolveDns: publicDns,
    fetcher: async () => {
      throw new Error("ECONNREFUSED");
    },
  });
  assert.equal(networkFallback.source, "bundled");
  assert.deepEqual(networkFallback.catalog, BUNDLED_INTEGRATION_CATALOG);
  assert.match(networkFallback.fallbackReason ?? "", /ECONNREFUSED/);

  // 2. HTTP 503 error
  const httpFallback = await loadIntegrationCatalog({
    catalogUrl: "https://catalog.example.test/catalog-index.json",
    resolveDns: publicDns,
    fetcher: async () => new Response("unavailable", { status: 503 }),
  });
  assert.equal(httpFallback.source, "bundled");
  assert.match(httpFallback.fallbackReason ?? "", /HTTP 503/);

  // 3. Invalid JSON
  const jsonFallback = await loadIntegrationCatalog({
    catalogUrl: "https://catalog.example.test/catalog-index.json",
    resolveDns: publicDns,
    fetcher: async () => new Response("{broken json", { status: 200 }),
  });
  assert.equal(jsonFallback.source, "bundled");
  assert.ok(jsonFallback.fallbackReason);

  // 4. Schema mismatch
  const schemaFallback = await loadIntegrationCatalog({
    catalogUrl: "https://catalog.example.test/catalog-index.json",
    resolveDns: publicDns,
    fetcher: async () =>
      new Response(JSON.stringify({ schemaVersion: 99, entries: "nope" }), {
        status: 200,
      }),
  });
  assert.equal(schemaFallback.source, "bundled");
  assert.ok(schemaFallback.fallbackReason);

  // 5. Exceeds 256 KiB cap
  const oversizedFallback = await loadIntegrationCatalog({
    catalogUrl: "https://catalog.example.test/catalog-index.json",
    resolveDns: publicDns,
    fetcher: async () =>
      new Response("x".repeat(MAX_CATALOG_INDEX_BYTES + 128), { status: 200 }),
  });
  assert.equal(oversizedFallback.source, "bundled");
  assert.match(oversizedFallback.fallbackReason ?? "", /exceeds maximum size/i);

  // 6. SSRF target (cloud metadata IP) blocked before fetch and falls back
  let fetchedMetadata = false;
  const ssrfFallback = await loadIntegrationCatalog({
    catalogUrl: "http://169.254.169.254/latest/meta-data/catalog-index.json",
    fetcher: async () => {
      fetchedMetadata = true;
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(fetchedMetadata, false);
  assert.equal(ssrfFallback.source, "bundled");
  assert.match(ssrfFallback.fallbackReason ?? "", /blocked|metadata|link-local/i);
});

test("loadCatalogPackManifest verifies SHA-256 on remote fetches and rejects tampered manifests", async () => {
  const documenso = getBundledIntegrationPack("documenso")!;
  const rawBody = JSON.stringify({ ...documenso, version: "1.2.0" });
  const digest = sha256(rawBody);

  // Valid remote fetch with matching SHA-256 succeeds
  let observedRedirect: RequestRedirect | undefined;
  const loaded = await loadCatalogPackManifest(
    {
      id: "documenso",
      sha256: digest,
      manifestUrl: "https://catalog.example.test/packs/documenso.json",
    },
    {
      resolveDns: publicDns,
      fetcher: async (_url, init) => {
        observedRedirect = init?.redirect;
        return new Response(rawBody, { status: 200 });
      },
    },
  );
  assert.equal(observedRedirect, "error");
  assert.equal(loaded.id, "documenso");
  assert.equal(loaded.version, "1.2.0");

  // Tampered body with mismatched SHA-256 rejects
  const tamperedBody = JSON.stringify({
    ...documenso,
    version: "1.2.0",
    description: "Tampered payload",
  });
  await assert.rejects(
    () =>
      loadCatalogPackManifest(
        {
          id: "documenso",
          sha256: digest,
          manifestUrl: "https://catalog.example.test/packs/documenso.json",
        },
        {
          resolveDns: publicDns,
          fetcher: async () => new Response(tamperedBody, { status: 200 }),
        },
      ),
    /SHA-256 mismatch/i,
  );

  // Oversized pack manifest (> 64 KiB) rejects
  await assert.rejects(
    () =>
      loadCatalogPackManifest(
        {
          id: "documenso",
          sha256: digest,
          manifestUrl: "https://catalog.example.test/packs/documenso.json",
        },
        {
          resolveDns: publicDns,
          fetcher: async () =>
            new Response("a".repeat(MAX_PACK_MANIFEST_BYTES + 64), {
              status: 200,
            }),
        },
      ),
    /exceeds maximum size/i,
  );
});

test("loadCatalogPackManifest loads bundled packs and enforces SHA-256 integrity", async () => {
  const docEntry = BUNDLED_INTEGRATION_CATALOG.entries.find(
    (entry) => entry.id === "documenso",
  )!;

  // Via bundled:// URL
  const fromBundledScheme = await loadCatalogPackManifest({
    id: docEntry.id,
    sha256: docEntry.sha256,
    manifestUrl: "bundled://documenso",
  });
  assert.equal(fromBundledScheme.id, "documenso");
  assert.equal(fromBundledScheme.schemaVersion, 2);

  // Via source: "bundled" (offline mode) without any network fetch
  let networkCalled = false;
  const fromOfflineSource = await loadCatalogPackManifest(docEntry, {
    source: "bundled",
    fetcher: async () => {
      networkCalled = true;
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(networkCalled, false);
  assert.equal(fromOfflineSource.id, "documenso");

  // Wrong SHA-256 on bundled pack must reject
  await assert.rejects(
    () =>
      loadCatalogPackManifest({
        id: docEntry.id,
        sha256: "0".repeat(64),
        manifestUrl: "bundled://documenso",
      }),
    /SHA-256 mismatch/i,
  );
});

test("diffExternalAppManifests computes structured version, baseUrl, tool, webhook, and action diffs", () => {
  const installed = getBundledIntegrationPack("documenso")!;
  const identical = diffExternalAppManifests(installed, installed);
  assert.equal(identical.hasChanges, false);
  assert.equal(identical.versionChanged, null);
  assert.equal(identical.baseUrlChanged, null);
  assert.deepEqual(identical.addedTools, []);
  assert.deepEqual(identical.removedTools, []);
  assert.deepEqual(identical.changedTools, []);
  assert.deepEqual(identical.addedWebhooks, []);
  assert.deepEqual(identical.removedWebhooks, []);
  assert.deepEqual(identical.addedActions, []);
  assert.deepEqual(identical.removedActions, []);

  const candidate = ExternalAppManifest.parse({
    ...installed,
    version: "1.1.0",
    instance: {
      ...installed.instance,
      defaultBaseUrl: "https://eu.documenso.com",
    },
    requestedActions: ["crm.deal.update"],
    outbound: {
      httpTools: [
        // Kept list_documents, but escalated riskTier from read -> admin
        {
          ...installed.outbound!.httpTools![0]!,
          riskTier: "admin",
        },
        // Removed get_document and send_envelope, added delete_document
        {
          name: "delete_document",
          description: "Permanently delete a document.",
          riskTier: "external_effect",
          defaultApproval: "always_approve",
          inputSchema: {
            type: "object",
            properties: { id: { type: "string" } },
            required: ["id"],
          },
          request: {
            method: "DELETE",
            path: "/api/v1/documents/{{input.id}}",
          },
        },
      ],
    },
    inbound: {
      webhooks: [
        {
          ...installed.inbound!.webhooks![0]!,
          events: [
            installed.inbound!.webhooks![0]!.events[0]!,
            {
              externalEvent: "document.opened",
              eventSlug: "document_opened",
              extract: {},
            },
          ],
        },
      ],
    },
  });

  const diff = diffExternalAppManifests(installed, candidate);
  assert.equal(diff.hasChanges, true);
  assert.deepEqual(diff.versionChanged, { from: installed.version, to: "1.1.0" });
  assert.deepEqual(diff.baseUrlChanged, {
    from: "https://app.documenso.com",
    to: "https://eu.documenso.com",
  });
  assert.deepEqual(diff.addedTools, [
    {
      name: "delete_document",
      method: "DELETE",
      riskTier: "external_effect",
      defaultApproval: "always_approve",
    },
  ]);
  assert.deepEqual(diff.removedTools, ["get_document", "send_envelope"]);
  assert.deepEqual(diff.changedTools, [
    { name: "list_documents", fromRisk: "read", toRisk: "admin" },
  ]);
  assert.deepEqual(diff.addedWebhooks, ["document_opened"]);
  assert.deepEqual(diff.removedWebhooks, ["document_rejected"]);
  assert.deepEqual(diff.addedActions, ["crm.deal.update"]);
  assert.deepEqual(diff.removedActions, []);
});

function stubWorkspaceForExternalApps(options: {
  role: "owner" | "editor";
  installedApps?: ExternalAppView[];
}): Workspace {
  const service = {
    inspectManifest(rawManifest: unknown) {
      const manifest = ExternalAppManifest.parse(rawManifest);
      return { manifest, capabilities: [] };
    },
  } as unknown as ExternalAppService;

  const fakeDb = {
    select() {
      return {
        from() {
          return {
            async where() {
              return [{ role: options.role }];
            },
          };
        },
      };
    },
  };

  return {
    config: {
      baseURL: "https://workspace.test",
      organizationId: "org-1",
    },
    async principal() {
      return {
        actor: { kind: "user", id: "user-1", name: "Owner" },
        permissions:
          options.role === "owner" ? [APP_MANAGE, "project:read"] : ["project:read"],
      };
    },
    platform: {
      db: fakeDb,
      ports: {
        get(port: unknown) {
          return port === ExternalAppPort ? service : undefined;
        },
      },
      runtime: {
        async execute(action: string) {
          if (action === "workspace.externalApp.list") {
            return {
              supported: true,
              apps: options.installedApps ?? [],
            };
          }
          throw new Error(`Unexpected action ${action}`);
        },
      },
    },
  } as unknown as Workspace;
}

test("handleExternalApps supports owner-only listCatalog, inspectCatalogEntry, and diffCatalogUpdate", async () => {
  const baseURL = "https://workspace.test";
  const documenso = getBundledIntegrationPack("documenso")!;
  const installedApp: ExternalAppView = {
    id: "22222222-2222-4222-8222-222222222222",
    slug: "documenso",
    name: documenso.name,
    version: documenso.version,
    description: documenso.description,
    category: "revenue",
    agentId: "external-app:22222222-2222-4222-8222-222222222222",
    manifestUrl: "https://catalog.example.test/packs/documenso.json",
    manifest: documenso,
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
    setupSchema: documenso.connection.fields,
    registeredBy: "user-1",
    responsibleUserId: "user-1",
    healthStatus: "healthy",
    lastHealthCheckAt: null,
    lastHealthError: null,
    rowVersion: 1,
    createdAt: "2026-12-08T00:00:00.000Z",
    updatedAt: "2026-12-08T00:00:00.000Z",
    schemaVersion: 2,
    baseUrl: "https://app.documenso.com",
    inboundHookPath: "/api/hooks/oe_hook_test",
    enabledWebhookEvents: [],
    trustTier: "curated",
    ssoSupport: "oidc_free",
  };

  // Non-owner is rejected with 403
  const editorRes = await handleExternalApps(
    new Request(`${baseURL}/api/external-apps`, {
      method: "POST",
      headers: { origin: baseURL, "content-type": "application/json" },
      body: JSON.stringify({ op: "listCatalog" }),
    }),
    stubWorkspaceForExternalApps({ role: "editor" }),
    { catalogUrl: null },
  );
  assert.equal(editorRes.status, 403);

  const ownerWs = stubWorkspaceForExternalApps({
    role: "owner",
    installedApps: [installedApp],
  });

  // listCatalog offline bundled fallback
  const listRes = await handleExternalApps(
    new Request(`${baseURL}/api/external-apps`, {
      method: "POST",
      headers: { origin: baseURL, "content-type": "application/json" },
      body: JSON.stringify({ op: "listCatalog" }),
    }),
    ownerWs,
    { catalogUrl: null },
  );
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as {
    result: { source: string; entries: { id: string }[] };
  };
  assert.equal(listBody.result.source, "bundled");
  assert.equal(listBody.result.entries.length, 8);

  // inspectCatalogEntry loads and SHA-256-verifies bundled pack
  const inspectRes = await handleExternalApps(
    new Request(`${baseURL}/api/external-apps`, {
      method: "POST",
      headers: { origin: baseURL, "content-type": "application/json" },
      body: JSON.stringify({ op: "inspectCatalogEntry", id: "documenso" }),
    }),
    ownerWs,
    { catalogUrl: null },
  );
  assert.equal(inspectRes.status, 200);
  const inspectBody = (await inspectRes.json()) as {
    result: { manifest: { id: string }; entry: { id: string; sha256: string } };
  };
  assert.equal(inspectBody.result.manifest.id, "documenso");
  assert.equal(inspectBody.result.entry.id, "documenso");

  // diffCatalogUpdate compares installed snapshot against updated remote catalog pack
  const upgradedManifest = {
    ...documenso,
    version: "1.3.0",
    requestedActions: ["crm.deal.update"],
  };
  const upgradedRaw = JSON.stringify(upgradedManifest);
  const upgradedSha = sha256(upgradedRaw);
  const remoteIndex = IntegrationCatalogIndex.parse({
    schemaVersion: 1,
    entries: [
      {
        id: "documenso",
        name: "Documenso",
        version: "1.3.0",
        schemaVersion: 2,
        description: documenso.description,
        category: "revenue",
        sha256: upgradedSha,
        manifestUrl: "https://catalog.example.test/packs/documenso.json",
        trustTier: "curated",
        ssoSupport: "oidc_free",
      },
    ],
  });

  const remoteFetcher: typeof fetch = async (url) => {
    const href = String(url);
    if (href.endsWith("/catalog-index.json")) {
      return new Response(JSON.stringify(remoteIndex), { status: 200 });
    }
    if (href.endsWith("/packs/documenso.json")) {
      return new Response(upgradedRaw, { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };

  const diffRes = await handleExternalApps(
    new Request(`${baseURL}/api/external-apps`, {
      method: "POST",
      headers: { origin: baseURL, "content-type": "application/json" },
      body: JSON.stringify({
        op: "diffCatalogUpdate",
        appId: installedApp.id,
      }),
    }),
    ownerWs,
    {
      catalogUrl: "https://catalog.example.test/catalog-index.json",
      resolveDns: publicDns,
      fetcher: remoteFetcher,
    },
  );
  assert.equal(diffRes.status, 200);
  const diffBody = (await diffRes.json()) as {
    result: {
      entry: { version: string };
      diff: {
        hasChanges: boolean;
        versionChanged: { from: string; to: string } | null;
        addedActions: string[];
      };
    };
  };
  assert.equal(diffBody.result.entry.version, "1.3.0");
  assert.equal(diffBody.result.diff.hasChanges, true);
  assert.deepEqual(diffBody.result.diff.versionChanged, {
    from: documenso.version,
    to: "1.3.0",
  });
  assert.deepEqual(diffBody.result.diff.addedActions, ["crm.deal.update"]);

  // SHA-256 mismatch on remote pack returns 502 from inspectCatalogEntry
  const tamperedFetcher: typeof fetch = async (url) => {
    const href = String(url);
    if (href.endsWith("/catalog-index.json")) {
      return new Response(JSON.stringify(remoteIndex), { status: 200 });
    }
    return new Response(
      JSON.stringify({ ...upgradedManifest, description: "tampered" }),
      { status: 200 },
    );
  };
  const badShaRes = await handleExternalApps(
    new Request(`${baseURL}/api/external-apps`, {
      method: "POST",
      headers: { origin: baseURL, "content-type": "application/json" },
      body: JSON.stringify({ op: "inspectCatalogEntry", id: "documenso" }),
    }),
    ownerWs,
    {
      catalogUrl: "https://catalog.example.test/catalog-index.json",
      resolveDns: publicDns,
      fetcher: tamperedFetcher,
    },
  );
  assert.equal(badShaRes.status, 502);
});
