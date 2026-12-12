import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import {
  APP_CATALOG,
  BUNDLED_INTEGRATION_CATALOG,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  ExternalAppManifest,
  PLUGIN_API_VERSION,
  STARTER_APP_IDS,
  getBundledIntegrationPack,
  type ExternalAppView,
  type PluginManifest,
} from "@owneverything/contracts";
import type { ActionClient, WebModule } from "@owneverything/core/web";
import {
  APP_CATEGORY_LABELS,
  CATALOG_CATEGORIES,
  CATALOG_OPERATING_MODES,
  CatalogContent,
  buildConfigurePayload,
  buildCustomTrustReview,
  buildExternalConfigurePayload,
  buildExternalInstallPayload,
  buildReadOnlyCatalogApps,
  createConfigDraft,
  createConfigDraftFromFields,
  curatedPackToolSummary,
  defaultCuratedCatalogEntries,
  extractHttpToolApprovalOverrides,
  extractInboundWebhookEventOptions,
  filterCatalogApps,
  filterCatalogAppsByStatus,
  filterCuratedCatalogEntries,
  filterExternalApps,
  formatSsoSupportBadge,
  resolveCatalogVersionAvailable,
  sortCatalogApps,
} from "./catalog.tsx";
import { filterEnabledModules } from "./context.ts";
import { WorkspaceShell } from "./shell/workspace-shell.tsx";

test("CATALOG_CATEGORIES includes every AppCategory present in APP_CATALOG", () => {
  const expected = new Set(APP_CATALOG.map((entry) => entry.category));
  assert.equal(CATALOG_CATEGORIES.length, expected.size);
  for (const item of CATALOG_CATEGORIES) {
    assert.ok(expected.has(item.id));
    assert.equal(item.label, APP_CATEGORY_LABELS[item.id]);
  }
});

test("buildReadOnlyCatalogApps maps APP_CATALOG with enabled status and no secrets", () => {
  const apps = buildReadOnlyCatalogApps(["projects", "crm"]);
  assert.equal(apps.length, APP_CATALOG.length);
  const projects = apps.find((a) => a.id === "projects")!;
  const crm = apps.find((a) => a.id === "crm")!;
  const support = apps.find((a) => a.id === "support")!;
  assert.equal(projects.enabled, true);
  assert.equal(projects.starter, true);
  assert.equal(crm.enabled, true);
  assert.equal(crm.starter, false);
  assert.equal(support.enabled, false);
  assert.deepEqual(support.secretKeys, []);
  assert.deepEqual(support.config, {});
});

test("filterCatalogApps filters by starter, category, and case-insensitive search fields", () => {
  const apps = buildReadOnlyCatalogApps([...STARTER_APP_IDS]);

  assert.equal(filterCatalogApps(apps, "", "all").length, APP_CATALOG.length);
  assert.deepEqual(
    filterCatalogApps(apps, "", "starter").map((a) => a.id),
    [...STARTER_APP_IDS],
  );
  assert.deepEqual(
    filterCatalogApps(apps, "", "revenue").map((a) => a.id),
    ["crm"],
  );
  // Matches by name, description, id, and category label
  assert.deepEqual(
    filterCatalogApps(apps, "  Support ", "all").map((a) => a.id),
    ["support", "ops", "reports"],
  );
  assert.deepEqual(
    filterCatalogApps(apps, "canned replies", "all").map((a) => a.id),
    ["support"],
  );
  assert.deepEqual(
    filterCatalogApps(apps, "pull requests", "all").map((a) => a.id),
    ["github"],
  );
  assert.deepEqual(
    filterCatalogApps(apps, "remote-plugins", "all").map((a) => a.id),
    ["remote-plugins"],
  );
  assert.deepEqual(
    filterCatalogApps(apps, "Communication", "all").map((a) => a.id),
    ["messaging", "inbox"],
  );
});

test("buildConfigurePayload validates URLs, omits blank secrets, and routes cleared fields to clearKeys", () => {
  const supportBase = buildReadOnlyCatalogApps(["support"]).find(
    (a) => a.id === "support",
  )!;
  const configuredSupport = {
    ...supportBase,
    configured: true,
    config: {
      defaultSlaHours: "12",
      inboundWebhookUrl: "https://hooks.example.test/support",
    },
    secretKeys: ["webhookSecret"],
  };

  // Untouched secret is omitted; non-secret updates stay in config.
  const draft1 = createConfigDraft(configuredSupport);
  draft1.configValues["defaultSlaHours"] = "24";
  const payload1 = buildConfigurePayload(configuredSupport, draft1);
  assert.deepEqual(payload1, {
    appId: "support",
    config: {
      defaultSlaHours: "24",
      inboundWebhookUrl: "https://hooks.example.test/support",
    },
  });

  // Clearing optional url/string and clearing stored secret routes both to clearKeys without overlap.
  const draft2 = createConfigDraft(configuredSupport);
  draft2.configValues["inboundWebhookUrl"] = "";
  draft2.clearSecrets.add("webhookSecret");
  draft2.secretDrafts["webhookSecret"] = "should-be-ignored-when-clearing";
  const payload2 = buildConfigurePayload(configuredSupport, draft2);
  assert.deepEqual(payload2, {
    appId: "support",
    config: { defaultSlaHours: "12" },
    clearKeys: ["inboundWebhookUrl", "webhookSecret"],
  });

  // Setting a new secret places it in secrets only.
  const draft3 = createConfigDraft(supportBase);
  draft3.configValues["inboundWebhookUrl"] = "https://hooks.example.test/new";
  draft3.secretDrafts["webhookSecret"] = "whsec_live_123";
  const payload3 = buildConfigurePayload(supportBase, draft3);
  assert.deepEqual(payload3, {
    appId: "support",
    config: { inboundWebhookUrl: "https://hooks.example.test/new" },
    secrets: { webhookSecret: "whsec_live_123" },
  });

  // Invalid URL throws descriptive error before calling server.
  const draftBadUrl = createConfigDraft(supportBase);
  draftBadUrl.configValues["inboundWebhookUrl"] = "ftp://invalid.example.test";
  assert.throws(
    () => buildConfigurePayload(supportBase, draftBadUrl),
    /must use http or https/,
  );

  const draftMalformedUrl = createConfigDraft(supportBase);
  draftMalformedUrl.configValues["inboundWebhookUrl"] = "not-a-url";
  assert.throws(
    () => buildConfigurePayload(supportBase, draftMalformedUrl),
    /must be a valid http\(s\) URL/,
  );
});

test("CatalogContent SSR renders read-only for demo and non-owners, and controls for owners", () => {
  const starterWorkspace = {
    mode: "demo" as const,
    setupRequired: false,
    user: null,
    access: false,
    permissions: [],
    enabledApps: [...STARTER_APP_IDS],
    customModules: [],
  };

  const demoHtml = renderToStaticMarkup(
    createElement(CatalogContent, {
      workspace: starterWorkspace,
      Dialog: "dialog",
    }),
  );
  // Without the host sidebar the page keeps its own heading and lists its views inline.
  assert.match(demoHtml, /<h1 id="catalog-title"[^>]*>App Catalog<\/h1>/);
  assert.match(demoHtml, /aria-label="Search apps"/);
  assert.match(demoHtml, /aria-label="Catalog views"/);
  assert.match(demoHtml, />All apps</);
  assert.match(demoHtml, />Starter</);
  assert.match(demoHtml, />Revenue</);
  assert.match(demoHtml, />Library</);
  assert.doesNotMatch(demoHtml, />Installed</);
  assert.match(demoHtml, /Starter apps are enabled by default/);
  assert.match(demoHtml, /Turn OwnEverything into/);
  assert.doesNotMatch(demoHtml, /role="switch"/);
  assert.doesNotMatch(demoHtml, />Configure</);

  const editorClient: ActionClient = {
    permissions: ["project:read", "project:write"],
    async execute() {
      return [];
    },
  };
  const editorHtml = renderToStaticMarkup(
    createElement(CatalogContent, {
      workspace: {
        ...starterWorkspace,
        mode: "local",
        user: { id: "u1", name: "Editor" },
        access: true,
        permissions: [...editorClient.permissions],
      },
      actions: editorClient,
      Dialog: "dialog",
    }),
  );
  assert.match(
    editorHtml,
    /Only workspace owners can enable, disable or configure apps\./,
  );
  assert.doesNotMatch(editorHtml, /role="switch"/);
  assert.doesNotMatch(editorHtml, />Configure</);

  const ownerClient: ActionClient = {
    permissions: ["app:manage", "project:read"],
    async execute() {
      return [];
    },
  };
  const ownerHtml = renderToStaticMarkup(
    createElement(CatalogContent, {
      workspace: {
        ...starterWorkspace,
        mode: "local",
        user: { id: "u0", name: "Owner" },
        access: true,
        permissions: [...ownerClient.permissions],
      },
      actions: ownerClient,
      Dialog: "dialog",
    }),
  );
  assert.doesNotMatch(ownerHtml, /Only workspace owners/);
  assert.match(ownerHtml, />Refresh</);
  assert.match(ownerHtml, />Installed</);
  assert.match(ownerHtml, /role="switch"/);
  assert.match(ownerHtml, /aria-checked="true"/);
  assert.match(ownerHtml, /aria-checked="false"/);
  assert.match(ownerHtml, /Configure<\/button>/);
  assert.match(ownerHtml, /Loading…/);
  assert.match(ownerHtml, /role="switch"[^>]*disabled=""/);
  assert.match(ownerHtml, /<button[^>]*disabled=""[^>]*>.*Configure<\/button>/);
});

test("catalog operating modes, status filters, and sort helpers behave deterministically", () => {
  const apps = buildReadOnlyCatalogApps(["projects", "crm"]);
  assert.ok(CATALOG_OPERATING_MODES.length >= 4);
  for (const mode of CATALOG_OPERATING_MODES) {
    assert.ok(mode.appIds.length > 0);
    for (const appId of mode.appIds) {
      assert.ok(
        APP_CATALOG.some((entry) => entry.id === appId),
        `Operating mode "${mode.id}" references unknown app "${appId}"`,
      );
    }
  }

  assert.deepEqual(
    filterCatalogAppsByStatus(apps, "enabled").map((a) => a.id),
    ["projects", "crm"],
  );
  assert.equal(
    filterCatalogAppsByStatus(apps, "available").length,
    APP_CATALOG.length - 2,
  );
  const byName = sortCatalogApps(apps, "name");
  assert.equal(byName[0]!.name <= byName[1]!.name, true);
  const enabledFirst = sortCatalogApps(apps, "enabled");
  assert.equal(enabledFirst[0]?.enabled, true);
  assert.equal(enabledFirst[1]?.enabled, true);
  assert.equal(enabledFirst[2]?.enabled, false);
});

function stubWebModule(name: string, title: string): WebModule {
  const manifest: PluginManifest = {
    name,
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: [],
    publishes: [],
    subscribes: [],
    actions: [],
  };
  return {
    manifest,
    title,
    description: `${title} description`,
    component: () => null,
  };
}

async function renderShellHtml(
  allModules: readonly WebModule[],
  enabledApps: readonly string[],
): Promise<string> {
  const enabledModules = filterEnabledModules(allModules, enabledApps);
  const rootRoute = createRootRoute({
    beforeLoad: () => ({
      host: { modules: allModules },
      workspace: {
        mode: "demo" as const,
        setupRequired: false,
        user: null,
        access: false,
        permissions: [] as string[],
        enabledApps: [...enabledApps],
      },
    }),
    component: () =>
      createElement(WorkspaceShell, {
        modules: enabledModules,
        signedIn: false,
        children: createElement("div", null, "Body"),
      }),
  });
  const indexRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/",
    component: () => createElement("div"),
  });
  const moduleRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$module",
    component: () => createElement("div"),
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([indexRoute, moduleRoute]),
    history: createMemoryHistory({ initialEntries: ["/"] }),
  });
  await router.load();
  return renderToStaticMarkup(createElement(RouterProvider, { router }));
}

test("WorkspaceShell partitions app modules before host modules with a rail divider and omits disabled catalog apps", async () => {
  const modules = [
    stubWebModule("projects", "Projects"),
    stubWebModule("documents", "Documents"),
    stubWebModule("memory", "Memory"),
    stubWebModule("agents", "Agents"),
    stubWebModule("approvals", "Approvals"),
    stubWebModule("catalog", "App Catalog"),
    stubWebModule("notifications", "Notifications"),
    stubWebModule("audit", "Audit"),
    stubWebModule("team", "Team"),
    // Intentionally place crm after host modules to verify shell partitioning.
    stubWebModule("crm", "CRM"),
    stubWebModule("support", "Support"),
  ];

  const starterHtml = await renderShellHtml(modules, [...STARTER_APP_IDS]);
  assert.match(starterHtml, /aria-label="Home"/);
  assert.match(starterHtml, /aria-label="Projects"/);
  assert.match(starterHtml, /aria-label="Documents"/);
  assert.match(starterHtml, /aria-label="Memory"/);
  assert.match(starterHtml, /aria-label="Agents"/);
  assert.match(starterHtml, /aria-label="Approvals"/);
  assert.match(starterHtml, /aria-label="App Catalog"/);
  assert.match(starterHtml, /aria-label="Notifications"/);
  assert.match(starterHtml, /aria-label="Audit"/);
  assert.match(starterHtml, /aria-label="Team"/);
  assert.match(starterHtml, /class="rail-divider"/);
  assert.doesNotMatch(starterHtml, /aria-label="CRM"/);
  assert.doesNotMatch(starterHtml, /aria-label="Support"/);

  const withCrmHtml = await renderShellHtml(modules, [...STARTER_APP_IDS, "crm"]);
  assert.match(withCrmHtml, /aria-label="CRM"/);
  const crmIndex = withCrmHtml.indexOf('aria-label="CRM"');
  const dividerIndex = withCrmHtml.indexOf('class="rail-divider"');
  const catalogIndex = withCrmHtml.indexOf('aria-label="App Catalog"');
  assert.ok(crmIndex > 0 && dividerIndex > crmIndex && catalogIndex > dividerIndex);
});

test("external app catalog helpers filter and build install/configure payloads without leaking secrets", () => {
  const manifest = ExternalAppManifest.parse({
    id: "ref-app",
    name: "Reference External App",
    version: "0.5.0",
    description: "Syncs tasks to memory",
    category: "extensions",
    baseUrl: "http://127.0.0.1:4100",
    setupSchema: [
      { key: "notePrefix", label: "Note Prefix", type: "string" },
      { key: "apiKey", label: "API Key", type: "secret" },
    ],
  });

  const installDraft = createConfigDraftFromFields(manifest.setupSchema);
  installDraft.configValues["notePrefix"] = "[Ref]";
  installDraft.secretDrafts["apiKey"] = "sk-ext-1234";
  const installPayload = buildExternalInstallPayload(
    manifest,
    "http://127.0.0.1:4100/app.json",
    installDraft,
  );
  assert.deepEqual(installPayload, {
    manifest,
    manifestUrl: "http://127.0.0.1:4100/app.json",
    enabled: true,
    config: { notePrefix: "[Ref]" },
    secrets: { apiKey: "sk-ext-1234" },
  });

  const view: ExternalAppView = {
    id: "11111111-1111-4111-8111-111111111111",
    slug: manifest.id,
    name: manifest.name,
    version: manifest.version,
    description: manifest.description,
    category: "extensions",
    agentId: "external-app:11111111-1111-4111-8111-111111111111",
    manifestUrl: "http://127.0.0.1:4100/app.json",
    manifest,
    state: "enabled",
    enabled: true,
    configured: true,
    config: { notePrefix: "[Ref]" },
    secretKeys: ["apiKey"],
    hasWebhookSecret: true,
    webhookSecretVersion: 1,
    autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
    capabilities: [],
    subscribes: [],
    setupSchema: manifest.setupSchema,
    registeredBy: "user-1",
    responsibleUserId: "user-1",
    healthStatus: "healthy",
    lastHealthCheckAt: null,
    lastHealthError: null,
    rowVersion: 1,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };

  assert.equal(filterExternalApps([view], "", "all").length, 1);
  assert.equal(filterExternalApps([view], "", "starter").length, 0);
  assert.equal(filterExternalApps([view], "memory", "extensions").length, 1);
  assert.equal(filterExternalApps([view], "nope", "all").length, 0);

  const editDraft = createConfigDraftFromFields(view.setupSchema, view.config);
  editDraft.clearSecrets.add("apiKey");
  const configPayload = buildExternalConfigurePayload(view, editDraft);
  assert.deepEqual(configPayload, {
    id: view.id,
    expectedVersion: 1,
    config: { notePrefix: "[Ref]" },
    clearKeys: ["apiKey"],
  });
});

test("curated integrations library helpers format SSO badges, tool counts, filters, and update badges", () => {
  const entries = defaultCuratedCatalogEntries();
  assert.equal(entries.length, 8);
  assert.deepEqual(
    entries.map((e) => e.id).sort(),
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

  assert.deepEqual(formatSsoSupportBadge("oidc_free"), {
    label: "OIDC included",
    hue: "green",
  });
  assert.deepEqual(formatSsoSupportBadge("enterprise_paywalled"), {
    label: "SSO on paid plan",
    hue: "amber",
  });
  assert.deepEqual(formatSsoSupportBadge("api_key_only"), {
    label: "API key",
    hue: "gray",
  });

  assert.equal(curatedPackToolSummary("documenso").label, "3 tools");
  assert.equal(curatedPackToolSummary("n8n").label, "2 tools + MCP");
  assert.equal(curatedPackToolSummary("listmonk").httpToolCount, 4);

  assert.equal(filterCuratedCatalogEntries(entries, "", "all").length, 8);
  assert.equal(filterCuratedCatalogEntries(entries, "", "starter").length, 0);
  assert.deepEqual(
    filterCuratedCatalogEntries(entries, "", "revenue").map((e) => e.id),
    ["documenso", "calcom", "instantly"],
  );
  assert.deepEqual(
    filterCuratedCatalogEntries(entries, "oidc included", "all").map(
      (e) => e.id,
    ),
    ["documenso", "listmonk", "formbricks"],
  );
  assert.deepEqual(
    filterCuratedCatalogEntries(entries, "paid plan", "all").map((e) => e.id),
    ["calcom", "posthog", "n8n"],
  );

  // The bundled pack's own version, so a pack release does not edit this test.
  const bundledVersion = BUNDLED_INTEGRATION_CATALOG.entries.find(
    (entry) => entry.id === "documenso",
  )!.version;
  const availableFromCatalog = resolveCatalogVersionAvailable(
    { slug: "documenso", version: "0.9.0", catalogVersionAvailable: null },
    BUNDLED_INTEGRATION_CATALOG.entries,
  );
  assert.equal(availableFromCatalog, bundledVersion);

  const upToDate = resolveCatalogVersionAvailable(
    { slug: "documenso", version: bundledVersion, catalogVersionAvailable: null },
    BUNDLED_INTEGRATION_CATALOG.entries,
  );
  assert.equal(upToDate, null);

  const explicitUpdate = resolveCatalogVersionAvailable(
    { slug: "documenso", version: bundledVersion, catalogVersionAvailable: "1.2.0" },
    BUNDLED_INTEGRATION_CATALOG.entries,
  );
  assert.equal(explicitUpdate, "1.2.0");
});

test("CatalogContent SSR keeps the view in view state and names it in the workspace frame", () => {
  const workspace = {
    mode: "demo" as const,
    setupRequired: false,
    user: null,
    access: false,
    permissions: [],
    enabledApps: [...STARTER_APP_IDS],
    customModules: [],
  };
  const render = (view: unknown) =>
    renderToStaticMarkup(
      createElement(CatalogContent, {
        workspace,
        Dialog: "dialog",
        navigation: { render: () => null, close() {} },
        viewState: { value: { view }, replace() {} },
      }),
    );

  const all = render(undefined);
  assert.match(all, /<h1 id="catalog-title"[^>]*>All apps<\/h1>/);
  assert.match(all, new RegExp(`<span class="count">${APP_CATALOG.length}</span>`));
  assert.equal(all.match(/data-app-id=/g)?.length, APP_CATALOG.length);

  const starter = render("starter");
  assert.match(starter, /<h1 id="catalog-title"[^>]*>Starter apps<\/h1>/);
  assert.match(starter, /class="view-description"/);
  assert.equal(starter.match(/data-app-id=/g)?.length, STARTER_APP_IDS.length);
  // A view that is the starter set, or one category, does not repeat that on every card.
  assert.match(all, /<span>Starter<\/span>/);
  assert.doesNotMatch(starter, /<span>Starter<\/span>/);

  const revenue = render("revenue");
  assert.match(revenue, /<h1 id="catalog-title"[^>]*>Revenue<\/h1>/);
  assert.doesNotMatch(revenue, /<span>Revenue<\/span>/);
  assert.match(revenue, /data-app-id="crm"/);
  assert.doesNotMatch(revenue, /data-app-id="projects"/);

  const library = render("library");
  assert.match(library, /<h1 id="catalog-title"[^>]*>Integration library<\/h1>/);
  assert.match(library, /data-catalog-pack-id="documenso"/);
  assert.doesNotMatch(library, /data-app-id=/);

  // An unknown view, and the owner-only view for anyone else, fall back to all apps.
  for (const view of ["nope", "installed", 7]) {
    assert.match(render(view), /<h1 id="catalog-title"[^>]*>All apps<\/h1>/);
  }

  // Without the sidebar slot (the signed-out demo) the view is local state, not the link.
  const unlinked = renderToStaticMarkup(
    createElement(CatalogContent, {
      workspace,
      Dialog: "dialog",
      viewState: { value: { view: "library" }, replace() {} },
    }),
  );
  assert.equal(unlinked.match(/data-app-id=/g)?.length, APP_CATALOG.length);
});

test("CatalogContent SSR renders the integration library with every pack and its facts", () => {
  const html = renderToStaticMarkup(
    createElement(CatalogContent, {
      workspace: {
        mode: "demo",
        setupRequired: false,
        user: null,
        access: false,
        permissions: [],
        enabledApps: [...STARTER_APP_IDS],
        customModules: [],
      },
      Dialog: "dialog",
      navigation: { render: () => null, close() {} },
      viewState: { value: { view: "library" }, replace() {} },
    }),
  );
  assert.match(html, /aria-label="Curated integrations"/);
  for (const name of [
    "Documenso",
    "Cal.com",
    "Listmonk",
    "PostHog",
    "Formbricks",
    "n8n",
    "Umami",
  ]) {
    assert.match(html, new RegExp(name.replace(".", "\\.")));
  }
  // The library is the reviewed set, so a card names its tier only when it is another one.
  assert.doesNotMatch(html, /<span>Curated<\/span>/);
  assert.match(html, />OIDC included</);
  assert.match(html, />SSO on paid plan</);
  assert.match(html, />API key</);
  assert.match(html, /2 tools \+ MCP/);
  // Demo mode remains strictly read-only without Connect/Configure buttons
  assert.doesNotMatch(html, />Connect</);
  assert.doesNotMatch(html, />Configure</);
});

test("v2 pack install/configure builders preserve connection fields, opt-in webhooks, and per-tool approval overrides", () => {
  const documenso = getBundledIntegrationPack("documenso")!;
  const webhookOptions = extractInboundWebhookEventOptions(documenso);
  assert.deepEqual(
    webhookOptions.map((o) => o.eventSlug),
    ["document_signed", "document_rejected"],
  );

  const defaultOverrides = extractHttpToolApprovalOverrides(documenso);
  assert.deepEqual(defaultOverrides, {
    "ext.documenso.list_documents": "auto",
    "ext.documenso.get_document": "auto",
    "ext.documenso.send_envelope": "always_approve",
  });

  const draft = createConfigDraftFromFields(documenso.connection.fields);
  draft.secretDrafts["apiKey"] = "api_live_secret_123";
  const payload = buildExternalInstallPayload(
    documenso,
    "https://integrations.owneverything.org/packs/documenso.json",
    draft,
    {
      baseUrl: "https://sign.example.test",
      trustTier: "curated",
      enabledWebhookEvents: [],
      toolApprovalOverrides: defaultOverrides,
    },
  );
  assert.equal(payload.baseUrl, "https://sign.example.test");
  assert.equal(payload.trustTier, "curated");
  assert.deepEqual(payload.enabledWebhookEvents, []);
  assert.deepEqual(payload.secrets, { apiKey: "api_live_secret_123" });
  assert.deepEqual(payload.toolApprovalOverrides, defaultOverrides);
});

test("buildCustomTrustReview enforces structural external_effect floor until verifiedRead is explicitly opted in", () => {
  const customPostHog = ExternalAppManifest.parse({
    ...getBundledIntegrationPack("posthog")!,
    trustTier: "custom",
  });

  // Unconfirmed custom pack floors POST run_query at external_effect
  const unconfirmed = buildCustomTrustReview(customPostHog, [], []);
  assert.equal(unconfirmed.isUnverified, true);
  assert.equal(unconfirmed.warningTitle, "Unverified custom pack");
  assert.equal(unconfirmed.targetHost, "us.posthog.com");
  assert.equal(unconfirmed.inboundWebhooks.length, 1);
  assert.deepEqual(unconfirmed.inboundWebhooks[0]?.eventSlugs, [
    "action_triggered",
  ]);

  const runQueryUnconfirmed = unconfirmed.httpTools.find(
    (t) => t.name === "run_query",
  )!;
  assert.equal(runQueryUnconfirmed.method, "POST");
  assert.equal(runQueryUnconfirmed.verifiedReadRequested, true);
  assert.equal(runQueryUnconfirmed.verifiedReadConfirmed, false);
  assert.equal(runQueryUnconfirmed.effectiveRiskTier, "external_effect");

  // Once owner explicitly opts in to verifiedRead for run_query, effective tier becomes read
  const confirmed = buildCustomTrustReview(customPostHog, [], ["run_query"]);
  const runQueryConfirmed = confirmed.httpTools.find(
    (t) => t.name === "run_query",
  )!;
  assert.equal(runQueryConfirmed.verifiedReadConfirmed, true);
  assert.equal(runQueryConfirmed.effectiveRiskTier, "read");
});
