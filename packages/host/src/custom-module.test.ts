import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  PLUGIN_API_VERSION,
  STARTER_APP_IDS,
  buildDemoCustomModules,
  type CustomModuleSummary,
  type PluginManifest,
} from "@owneverything/contracts";
import type { ActionClient, WebModule } from "@owneverything/core/web";
import { CatalogContent } from "./catalog.tsx";
import { filterEnabledModules } from "./context.ts";
import { CustomModulePage } from "./custom-module-page.tsx";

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

test("filterEnabledModules appends enabled custom modules and ignores disabled or colliding slugs", () => {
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
});

test("CustomModulePage SSR renders demo records, status pills, tags, agent action buttons, and setup playbook", () => {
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

test("CatalogContent SSR exposes Custom modules view and New module action for owners", () => {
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
});
