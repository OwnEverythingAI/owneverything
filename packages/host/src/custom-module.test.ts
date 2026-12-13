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
  AgentProfile,
  CUSTOM_MODULE_BLUEPRINTS,
  CreateMemoryEntry,
  PLUGIN_API_VERSION,
  STARTER_APP_IDS,
  TriggerAgentRun,
  buildDemoCustomModules,
  validateCustomRecordData,
  type CustomModuleRecordView,
  type CustomModuleSummary,
  type CustomModuleView,
  type PluginManifest,
} from "@owneverything/contracts";
import type { ActionClient, WebModule } from "@owneverything/core/web";
import { CatalogContent, customModuleCreatedNotice } from "./catalog.tsx";
import { defineWebHost, filterEnabledModules, findModule } from "./context.ts";
import { CustomModuleBuilderDialog } from "./custom-module-builder.tsx";
import {
  CustomModulePage,
  buildPlaybookMemoryEntryPayload,
  buildTriggerAgentRunPayload,
  buildUpdateRecordDataPayload,
  confirmWithFallback,
  createEmptyDraft,
  draftFromRecord,
  parseActiveAgentProfiles,
  serializeDraftData,
} from "./custom-module-page.tsx";
import {
  CustomModuleRoutePage,
  createCustomWebModule,
} from "./custom-module-web.ts";
import {
  configureServerHost,
  corePlugins,
  defineServerHost,
} from "./server/host.ts";
import { workspaceStatus } from "./server/workspace.ts";

function stubModule(name: string): WebModule {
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
    title: name,
    description: name,
    component: () => null,
  };
}

test("filterEnabledModules and findModule project enabled custom modules and ignore disabled or colliding slugs", () => {
  const builtIn = [stubModule("projects"), stubModule("catalog")];
  const custom: CustomModuleSummary[] = [
    {
      id: "m1",
      slug: "ideas",
      name: "Ideas Triage",
      singularName: "Idea",
      keyPrefix: "IDEA",
      description: "Product ideas",
      icon: "lightbulb",
      enabled: true,
      defaultLayout: "cards",
      statusField: "status",
    },
    {
      id: "m2",
      slug: "vendors",
      name: "Vendors",
      singularName: "Vendor",
      keyPrefix: "VEND",
      description: "Vendors",
      icon: "briefcase",
      enabled: false,
      defaultLayout: "table",
      statusField: "status",
    },
    {
      id: "m3",
      slug: "projects",
      name: "Colliding",
      singularName: "Item",
      keyPrefix: "COL",
      description: "Should not override built-in",
      icon: "star",
      enabled: true,
      defaultLayout: "cards",
      statusField: null,
    },
  ];
  const composed = filterEnabledModules(builtIn, ["projects"], custom);
  assert.deepEqual(
    composed.map((m) => m.manifest.name),
    ["projects", "catalog", "ideas"],
  );
  assert.equal(composed[2]?.title, "Ideas Triage");
  assert.equal(composed[2]?.layout, "workspace");

  const host = defineWebHost({ modules: builtIn });
  assert.equal(findModule(host, "ideas", ["projects"], custom)?.title, "Ideas Triage");
  assert.equal(findModule(host, "vendors", ["projects"], custom), undefined);

  const projected = createCustomWebModule(custom[0]!);
  assert.deepEqual(projected.manifest.permissions, [
    "custom-module:read",
    "custom-module:write",
  ]);
});

test("workspaceStatus returns demo customModules without auth when unconfigured", async () => {
  const prevMode = process.env["OWNEVERYTHING_AUTH_MODE"];
  delete process.env["OWNEVERYTHING_AUTH_MODE"];
  configureServerHost(
    defineServerHost({
      plugins: corePlugins,
      rolePermissions: { owner: [], editor: [], viewer: [] },
    }),
  );
  try {
    const status = await workspaceStatus(new Headers());
    assert.equal(status.mode, "demo");
    assert.ok(status.customModules.length >= 1);
    assert.equal(status.customModules[0]?.slug, "ideas");
    assert.equal(status.customModules[0]?.enabled, true);
  } finally {
    if (prevMode !== undefined) process.env["OWNEVERYTHING_AUTH_MODE"] = prevMode;
  }
});

test("CustomModulePage SSR renders demo records, status pills, tags, agent action buttons, and setup playbook without auth", () => {
  const demo = buildDemoCustomModules();
  const ideas = demo.modules[0]!;

  const cardsHtml = renderToStaticMarkup(
    createElement(CustomModulePage, {
      summary: ideas,
      Dialog: "dialog",
      navigation: { render: () => null, close() {} },
      viewState: { value: {}, replace() {} },
    }),
  );
  assert.match(cardsHtml, /<h1 id="custom-mod-title">Ideas Triage<\/h1>/);
  assert.match(cardsHtml, /IDEA-3/);
  assert.match(cardsHtml, /IDEA-2/);
  assert.match(cardsHtml, /IDEA-1/);
  assert.match(cardsHtml, /Start implementation/);
  assert.match(cardsHtml, /Triage with AI/);
  assert.match(cardsHtml, /#inbox/);
  assert.match(cardsHtml, /aria-label="Filter by status"/);

  const setupHtml = renderToStaticMarkup(
    createElement(CustomModulePage, {
      summary: ideas,
      Dialog: "dialog",
      navigation: { render: () => null, close() {} },
      viewState: { value: { view: "setup" }, replace() {} },
    }),
  );
  assert.match(setupHtml, /Bundled Business Memory playbook/);
  assert.match(setupHtml, /workspace_customModule_record_create/);
});

test("CustomModulePage hides mutation controls for viewer role and shows them for editor role", () => {
  const demo = buildDemoCustomModules();
  const ideas = demo.modules[0]!;
  const records = demo.records;

  const viewerClient: ActionClient = {
    permissions: ["custom-module:read"],
    async execute() {
      return [];
    },
  };
  const editorClient: ActionClient = {
    permissions: ["custom-module:read", "custom-module:write"],
    async execute() {
      return [];
    },
  };

  const viewerCardsHtml = renderToStaticMarkup(
    createElement(CustomModulePage, {
      summary: ideas,
      initialModule: ideas,
      initialRecords: records,
      actions: viewerClient,
      Dialog: "dialog",
      navigation: { render: () => null, close() {} },
      viewState: { value: {}, replace() {} },
    }),
  );
  assert.match(viewerCardsHtml, /IDEA-3/);
  assert.doesNotMatch(viewerCardsHtml, /New Idea/);
  assert.doesNotMatch(viewerCardsHtml, /aria-label="Edit IDEA-3"/);
  assert.doesNotMatch(viewerCardsHtml, /aria-label="Delete IDEA-3"/);
  assert.doesNotMatch(viewerCardsHtml, /aria-label="Change status for IDEA-3"/);

  const tableModule: CustomModuleView = {
    ...ideas,
    defaultLayout: "table",
  };
  const viewerTableHtml = renderToStaticMarkup(
    createElement(CustomModulePage, {
      summary: tableModule,
      initialModule: tableModule,
      initialRecords: records,
      actions: viewerClient,
      Dialog: "dialog",
      navigation: { render: () => null, close() {} },
      viewState: { value: {}, replace() {} },
    }),
  );
  assert.doesNotMatch(viewerTableHtml, /class="record-link"/);
  assert.doesNotMatch(viewerTableHtml, /aria-label="Delete IDEA-3"/);

  const editorCardsHtml = renderToStaticMarkup(
    createElement(CustomModulePage, {
      summary: ideas,
      initialModule: ideas,
      initialRecords: records,
      actions: editorClient,
      Dialog: "dialog",
      navigation: { render: () => null, close() {} },
      viewState: { value: {}, replace() {} },
    }),
  );
  assert.match(editorCardsHtml, /New Idea/);
  assert.match(editorCardsHtml, /aria-label="Edit IDEA-3"/);
  assert.match(editorCardsHtml, /aria-label="Delete IDEA-3"/);
  assert.match(editorCardsHtml, /aria-label="Change status for IDEA-3"/);
});

test("CustomModulePage sanitizes sourceUrl and url custom field links to http/https only", () => {
  const now = "2026-12-12T00:00:00.000Z";
  const urlModule: CustomModuleView = {
    id: "mod-links",
    slug: "links",
    name: "Links",
    singularName: "Link",
    keyPrefix: "LINK",
    description: "Test URL sanitization",
    icon: "briefcase",
    enabled: true,
    defaultLayout: "cards",
    statusField: null,
    fields: [
      {
        key: "portal_url",
        label: "Portal",
        type: "url",
        required: false,
        showInCard: true,
      },
    ],
    agentActions: [],
    playbook: null,
    automationTemplate: null,
    recordCount: 2,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };

  const records: CustomModuleRecordView[] = [
    {
      id: "r-unsafe",
      moduleId: urlModule.id,
      moduleSlug: urlModule.slug,
      key: "LINK-1",
      title: "Unsafe links record",
      description: "",
      status: null,
      data: { portal_url: "javascript:alert(1)" },
      tags: [],
      sourceLabel: null,
      sourceUrl: "data:text/html,<script>alert(1)</script>",
      createdBy: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "r-safe",
      moduleId: urlModule.id,
      moduleSlug: urlModule.slug,
      key: "LINK-2",
      title: "Safe links record",
      description: "",
      status: null,
      data: { portal_url: "https://workspace.example.com/billing" },
      tags: [],
      sourceLabel: null,
      sourceUrl: "http://localhost:3000/source",
      createdBy: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    },
  ];

  const cardsHtml = renderToStaticMarkup(
    createElement(CustomModulePage, {
      summary: urlModule,
      initialModule: urlModule,
      initialRecords: records,
      Dialog: "dialog",
      navigation: { render: () => null, close() {} },
      viewState: { value: {}, replace() {} },
    }),
  );

  // Unsafe URLs must never appear as anchor hrefs.
  assert.doesNotMatch(cardsHtml, /href="javascript:/i);
  assert.doesNotMatch(cardsHtml, /href="data:/i);
  assert.match(cardsHtml, /javascript:alert\(1\)/);
  assert.match(cardsHtml, /data:text\/html/);

  // Safe http/https URLs render as anchors with noopener noreferrer.
  assert.match(
    cardsHtml,
    /href="https:\/\/workspace\.example\.com\/billing"[^>]*rel="noopener noreferrer"/,
  );
  assert.match(
    cardsHtml,
    /href="http:\/\/localhost:3000\/source"[^>]*rel="noopener noreferrer"/,
  );

  // Table layout also sanitizes url custom fields.
  const tableModule: CustomModuleView = { ...urlModule, defaultLayout: "table" };
  const tableHtml = renderToStaticMarkup(
    createElement(CustomModulePage, {
      summary: tableModule,
      initialModule: tableModule,
      initialRecords: records,
      Dialog: "dialog",
      navigation: { render: () => null, close() {} },
      viewState: { value: {}, replace() {} },
    }),
  );
  assert.doesNotMatch(tableHtml, /href="javascript:/i);
  assert.match(tableHtml, /href="https:\/\/workspace\.example\.com\/billing"/);
});

test("CatalogContent SSR exposes Custom modules view and New module action without Switch, and CustomModuleBuilderDialog renders all 5 blueprints", () => {
  const ownerClient: ActionClient = {
    permissions: ["app:manage", "custom-module:read", "custom-module:write"],
    async execute() {
      return [];
    },
  };
  const customViewHtml = renderToStaticMarkup(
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
      viewState: { value: { view: "custom" }, replace() {} },
    }),
  );
  assert.match(customViewHtml, /<h1 id="catalog-title"[^>]*>Custom modules<\/h1>/);
  assert.match(customViewHtml, /data-custom-module-slug="ideas"/);
  assert.match(customViewHtml, /href="\/ideas"/);
  assert.doesNotMatch(customViewHtml, /New module<\/button>/);
  assert.doesNotMatch(customViewHtml, /role="switch"/);

  // Viewer and non-owner editor roles without app:manage must not see "New module".
  for (const [roleName, perms] of [
    ["viewer", ["custom-module:read"]],
    ["editor", ["custom-module:read", "custom-module:write"]],
  ] as const) {
    const roleClient: ActionClient = {
      permissions: [...perms],
      async execute() {
        return [];
      },
    };
    for (const view of ["all", "custom"] as const) {
      const roleHtml = renderToStaticMarkup(
        createElement(CatalogContent, {
          workspace: {
            mode: "local",
            setupRequired: false,
            user: { id: `u-${roleName}`, name: roleName },
            access: true,
            permissions: [...roleClient.permissions],
            enabledApps: [...STARTER_APP_IDS],
            customModules: [],
          },
          actions: roleClient,
          Dialog: "dialog",
          navigation: { render: () => null, close() {} },
          viewState: { value: { view }, replace() {} },
        }),
      );
      assert.doesNotMatch(
        roleHtml,
        /New module<\/button>/,
        `expected New module to be hidden for ${roleName} on view=${view}`,
      );
    }
  }

  const ownerHtml = renderToStaticMarkup(
    createElement(CatalogContent, {
      workspace: {
        mode: "local",
        setupRequired: false,
        user: { id: "u0", name: "Owner" },
        access: true,
        permissions: [...ownerClient.permissions],
        enabledApps: [...STARTER_APP_IDS],
        customModules: [],
      },
      actions: ownerClient,
      Dialog: "dialog",
      navigation: { render: () => null, close() {} },
      viewState: { value: { view: "all" }, replace() {} },
    }),
  );
  assert.match(ownerHtml, /New module<\/button>/);
  assert.doesNotMatch(ownerHtml, /role="switch"/);

  // Builder renders all 5 blueprints cleanly.
  assert.equal(CUSTOM_MODULE_BLUEPRINTS.length, 5);
  const builderHtml = renderToStaticMarkup(
    createElement(CustomModuleBuilderDialog, {
      open: true,
      Dialog: "dialog",
      actions: ownerClient,
      existingSlugs: new Set(["ideas"]),
      onClose() {},
      onCreated() {},
    }),
  );
  for (const id of ["ideas", "recruiting", "intake", "vendors", "content"]) {
    assert.match(builderHtml, new RegExp(`data-blueprint-id="${id}"`));
  }
  assert.match(builderHtml, /Already in workspace/);
  assert.match(builderHtml, /Create module/);
});

test("createCustomWebModule returns a stable component identity across calls and renders active module via router context", async () => {
  const demo = buildDemoCustomModules();
  const ideas = demo.modules[0]!;
  const vendors: CustomModuleSummary = {
    id: "m-vendors",
    slug: "vendors",
    name: "Vendors",
    singularName: "Vendor",
    keyPrefix: "VEND",
    description: "Vendor renewals",
    icon: "briefcase",
    enabled: true,
    defaultLayout: "table",
    statusField: null,
  };

  const first = createCustomWebModule(ideas);
  const second = createCustomWebModule(ideas);
  const other = createCustomWebModule(vendors);

  assert.equal(first.component, CustomModuleRoutePage);
  assert.equal(first.component, second.component);
  assert.equal(first.component, other.component);

  const builtIn = [stubModule("projects"), stubModule("catalog")];
  const host = defineWebHost({ modules: builtIn });
  const workspace = {
    mode: "demo" as const,
    setupRequired: false,
    user: null,
    access: false,
    permissions: [] as string[],
    enabledApps: ["projects"],
    customModules: [ideas, vendors],
  };

  const rootRoute = createRootRoute({
    beforeLoad: () => ({ host, workspace }),
  });
  const moduleRoute = createRoute({
    getParentRoute: () => rootRoute,
    path: "/$module",
    component: () => {
      const Page = findModule(
        host,
        "ideas",
        workspace.enabledApps,
        workspace.customModules,
      )!.component;
      return createElement(Page, {
        key: "ideas",
        Dialog: "dialog",
        navigation: { render: () => null, close() {} },
        viewState: { value: {}, replace() {} },
      });
    },
  });
  const router = createRouter({
    routeTree: rootRoute.addChildren([moduleRoute]),
    history: createMemoryHistory({ initialEntries: ["/ideas"] }),
  });
  await router.load();
  const html = renderToStaticMarkup(createElement(RouterProvider, { router }));
  assert.match(html, /<h1 id="custom-mod-title">Ideas Triage<\/h1>/);
  assert.match(html, /IDEA-3/);
});

test("parseActiveAgentProfiles, buildTriggerAgentRunPayload, and buildPlaybookMemoryEntryPayload align with strict contracts", () => {
  const now = "2026-12-12T00:00:00.000Z";
  const activeProfile = AgentProfile.parse({
    agentId: "agent:triager",
    runnerKind: "builtin",
    executionTarget: "cloud",
    roleTemplateId: null,
    connectionId: null,
    model: null,
    systemInstructions: "Triage incoming ideas",
    triggers: [],
    memoryScopes: ["workspace"],
    permissions: ["custom-module:read", "custom-module:write"],
    allowedActions: null,
    allowWebFetch: false,
    webhookConfig: null,
    cliConfig: null,
    monthlyMicroUsdCap: null,
    maxConcurrentRuns: 2,
    maxRunsPerHour: 30,
    maxActionsPerRun: 25,
    maxActionsPerHour: 200,
    pausedAt: null,
    pausedReason: null,
    lastHeartbeatAt: null,
    nextHeartbeatAt: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  const pausedProfile = AgentProfile.parse({
    ...activeProfile,
    agentId: "agent:paused",
    pausedAt: now,
    pausedReason: "Paused by owner",
  });

  const parsed = parseActiveAgentProfiles([
    activeProfile,
    pausedProfile,
    { agentId: "agent:named", displayName: "Display Name", pausedAt: null },
    { agentId: "agent:titled", title: "Title Name", pausedAt: null },
    { agentId: "agent:slugged", slug: "slug-name", pausedAt: null },
  ]);
  assert.deepEqual(parsed, [
    { id: "agent:triager", name: "agent:triager" },
    { id: "agent:named", name: "Display Name" },
    { id: "agent:titled", name: "Title Name" },
    { id: "agent:slugged", name: "slug-name" },
  ]);

  const triggerPayload = buildTriggerAgentRunPayload(
    "agent:triager",
    "Triage IDEA-1: Support custom workflows",
  );
  assert.deepEqual(triggerPayload, {
    agentId: "agent:triager",
    promptContext: "Triage IDEA-1: Support custom workflows",
  });
  assert.equal(TriggerAgentRun.parse(triggerPayload).agentId, "agent:triager");

  const demo = buildDemoCustomModules();
  const ideas = demo.modules[0]!;
  const memoryPayload = buildPlaybookMemoryEntryPayload(
    ideas.slug,
    ideas.playbook!,
  );
  assert.deepEqual(memoryPayload, {
    kind: ideas.playbook!.category,
    title: ideas.playbook!.title,
    body: ideas.playbook!.body,
    tags: [ideas.slug, "custom-module"],
  });
  assert.equal(CreateMemoryEntry.parse(memoryPayload).kind, ideas.playbook!.category);
});

test("CustomModulePage renders interactive multiselect checkboxes and custom fallback input, and serializes string[] cleanly", () => {
  const now = "2026-12-12T00:00:00.000Z";
  const multiModule: CustomModuleView = {
    id: "mod-multi",
    slug: "releases",
    name: "Releases",
    singularName: "Release",
    keyPrefix: "REL",
    description: "Track release targets",
    icon: "rocket",
    enabled: true,
    defaultLayout: "cards",
    statusField: null,
    fields: [
      {
        key: "platforms",
        label: "Platforms",
        type: "multiselect",
        required: true,
        options: [
          { value: "web", label: "Web" },
          { value: "ios", label: "iOS" },
          { value: "android", label: "Android" },
        ],
        showInCard: true,
      },
      {
        key: "channels",
        label: "Channels",
        type: "multiselect",
        required: false,
        placeholder: "alpha, beta",
        showInCard: true,
      },
    ],
    agentActions: [],
    playbook: null,
    automationTemplate: null,
    recordCount: 1,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };

  const record: CustomModuleRecordView = {
    id: "rec-1",
    moduleId: multiModule.id,
    moduleSlug: multiModule.slug,
    key: "REL-1",
    title: "v1.4 Launch",
    description: "",
    status: null,
    data: {
      platforms: ["web", "android"],
      channels: ["alpha", "beta"],
    },
    tags: [],
    sourceLabel: null,
    sourceUrl: null,
    createdBy: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };

  const draft = draftFromRecord(multiModule, record);
  assert.deepEqual(draft.data["platforms"], ["web", "android"]);
  assert.deepEqual(draft.data["channels"], ["alpha", "beta"]);

  const serialized = serializeDraftData(multiModule, draft);
  assert.deepEqual(serialized, {
    platforms: ["web", "android"],
    channels: ["alpha", "beta"],
  });

  const emptyDraft = createEmptyDraft(multiModule);
  assert.deepEqual(emptyDraft.data["platforms"], []);
  assert.throws(
    () => serializeDraftData(multiModule, emptyDraft),
    /Platforms requires at least one selection/,
  );

  const formHtml = renderToStaticMarkup(
    createElement(CustomModulePage, {
      summary: multiModule,
      initialModule: multiModule,
      initialRecords: [record],
      initialFormDraft: draft,
      Dialog: "dialog",
      navigation: { render: () => null, close() {} },
      viewState: { value: {}, replace() {} },
    }),
  );
  assert.match(formHtml, /class="custom-mod-multiselect"/);
  assert.match(formHtml, /<legend>Platforms<\/legend>/);
  assert.match(formHtml, /type="checkbox"[^>]*checked=""/);
  assert.match(formHtml, />Web<\/span>/);
  assert.match(formHtml, />iOS<\/span>/);
  assert.match(formHtml, />Android<\/span>/);
  assert.match(formHtml, /aria-label="Channels"[^>]*value="alpha, beta"/);
});

test("buildUpdateRecordDataPayload maps cleared optional fields to null or [] so record.update clears prior values and passes validateCustomRecordData", () => {
  const now = "2026-12-12T00:00:00.000Z";
  const mod: CustomModuleView = {
    id: "mod-clear",
    slug: "clearable",
    name: "Clearable",
    singularName: "Item",
    keyPrefix: "CLR",
    description: "Optional field clearing",
    icon: "lightbulb",
    enabled: true,
    defaultLayout: "cards",
    statusField: "status",
    fields: [
      {
        key: "status",
        label: "Status",
        type: "select",
        required: true,
        options: [
          { value: "open", label: "Open" },
          { value: "done", label: "Done" },
        ],
        showInCard: true,
      },
      {
        key: "notes",
        label: "Notes",
        type: "text",
        required: false,
        showInCard: true,
      },
      {
        key: "estimate",
        label: "Estimate",
        type: "number",
        required: false,
        showInCard: true,
      },
      {
        key: "labels",
        label: "Labels",
        type: "multiselect",
        required: false,
        options: [
          { value: "ux", label: "UX" },
          { value: "api", label: "API" },
        ],
        showInCard: true,
      },
      {
        key: "flag",
        label: "Flag",
        type: "boolean",
        required: false,
        showInCard: true,
      },
    ],
    agentActions: [],
    playbook: null,
    automationTemplate: null,
    recordCount: 1,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };

  const existingRecord: CustomModuleRecordView = {
    id: "rec-clear-1",
    moduleId: mod.id,
    moduleSlug: mod.slug,
    key: "CLR-1",
    title: "Initial item",
    description: "",
    status: "open",
    data: {
      status: "open",
      notes: "Old note",
      estimate: 5,
      labels: ["ux", "api"],
      flag: true,
    },
    tags: [],
    sourceLabel: null,
    sourceUrl: null,
    createdBy: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
  };

  const draft = draftFromRecord(mod, existingRecord);
  draft.data["notes"] = "";
  draft.data["estimate"] = "";
  draft.data["labels"] = [];
  draft.data["flag"] = false;

  // create still omits cleared optional fields
  assert.deepEqual(serializeDraftData(mod, draft), {
    status: "open",
    flag: false,
  });

  // update explicitly sends null / [] for cleared optional fields
  const updatePayload = buildUpdateRecordDataPayload(mod, draft);
  assert.deepEqual(updatePayload, {
    status: "open",
    notes: null,
    estimate: null,
    labels: [],
    flag: false,
  });

  // Merging over existing data and running validateCustomRecordData clears the old values
  const merged = { ...existingRecord.data, ...updatePayload };
  const validated = validateCustomRecordData(mod.fields, merged);
  assert.equal(validated.ok, true);
  if (validated.ok) {
    assert.deepEqual(validated.data, {
      status: "open",
      flag: false,
    });
  }
});

test("confirmWithFallback prompts via window.confirm when confirm prop is omitted, and customModuleCreatedNotice reflects live vs demo mode", async () => {
  assert.equal(
    customModuleCreatedNotice("Ideas Triage", "ideas", true),
    'Created custom module "Ideas Triage" at /ideas.',
  );
  assert.equal(
    customModuleCreatedNotice("Ideas Triage", "ideas", false),
    'Previewed custom module "Ideas Triage" in demo mode (changes are not persisted).',
  );

  // Uses provided confirm callback first.
  let calledCustom = false;
  assert.equal(
    await confirmWithFallback(
      async () => {
        calledCustom = true;
        return false;
      },
      { title: "Delete?", message: "Confirm delete" },
    ),
    false,
  );
  assert.equal(calledCustom, true);

  // Without confirm or window, refuses destructive action safely.
  assert.equal(
    await confirmWithFallback(undefined, {
      title: "Delete?",
      message: "Confirm delete",
    }),
    false,
  );

  // When window.confirm is present and confirm prop is omitted, delegates to window.confirm.
  const prevWindow = globalThis.window;
  let confirmPrompt = "";
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      confirm(message: string) {
        confirmPrompt = message;
        return true;
      },
    },
  });
  try {
    const ok = await confirmWithFallback(undefined, {
      title: "Delete IDEA-1?",
      message: "Permanent removal",
    });
    assert.equal(ok, true);
    assert.equal(confirmPrompt, "Delete IDEA-1?\n\nPermanent removal");
  } finally {
    if (prevWindow === undefined) {
      delete (globalThis as { window?: unknown }).window;
    } else {
      Object.defineProperty(globalThis, "window", {
        configurable: true,
        value: prevWindow,
      });
    }
  }
});
