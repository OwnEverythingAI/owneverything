import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PLUGIN_API_VERSION,
  STARTER_APP_IDS,
  type PluginManifest,
} from "@owneverything/contracts";
import type { WebModule } from "@owneverything/core/web";
import {
  HOST_MODULE_NAMES,
  defineWebHost,
  filterEnabledModules,
  findModule,
  isModuleEnabled,
} from "./context.ts";
import { webModule as approvals } from "./approvals.tsx";
import { webModule as catalog } from "./catalog.tsx";
import { webModule as audit } from "./audit.tsx";
import { webModule as notifications } from "./notifications.tsx";
import { webModule as team } from "./team.tsx";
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
    description: `${name} module`,
    component: () => null,
  };
}

test("Dimensions 1-2 & F11: starter + host modules + custom modules stay visible while disabled catalog & remote-plugins modules are hidden", () => {
  const allModules = [
    stubModule("projects"),
    stubModule("documents"),
    stubModule("memory"),
    stubModule("agents"),
    stubModule("crm"),
    stubModule("support"),
    stubModule("remote-plugins"),
    stubModule("custom-customer-app"),
    approvals,
    catalog,
    notifications,
    audit,
    team,
  ];
  const host = defineWebHost({ modules: allModules });

  for (const hostName of ["notifications", "audit", "team", "catalog", "approvals"]) {
    assert.ok(HOST_MODULE_NAMES.has(hostName));
  }

  // Starter defaults: 4 starter apps + 5 host modules + custom customer module visible; crm, support, remote-plugins hidden.
  const starterVisible = filterEnabledModules(host.modules, [...STARTER_APP_IDS]);
  assert.deepEqual(
    starterVisible.map((m) => m.manifest.name),
    [
      "projects",
      "documents",
      "memory",
      "agents",
      "custom-customer-app",
      "approvals",
      "catalog",
      "notifications",
      "audit",
      "team",
    ],
  );
  assert.equal(findModule(host, "crm", [...STARTER_APP_IDS]), undefined);
  assert.equal(findModule(host, "remote-plugins", [...STARTER_APP_IDS]), undefined);
  assert.ok(findModule(host, "catalog", [...STARTER_APP_IDS]));
  assert.ok(findModule(host, "approvals", [...STARTER_APP_IDS]));
  assert.ok(findModule(host, "custom-customer-app", [...STARTER_APP_IDS]));

  // Enabling crm + remote-plugins reveals them immediately without recomposing WebHost.
  const withCatalog = [...STARTER_APP_IDS, "crm", "remote-plugins"];
  assert.equal(isModuleEnabled(stubModule("crm"), withCatalog), true);
  assert.equal(isModuleEnabled(stubModule("remote-plugins"), withCatalog), true);
  assert.ok(findModule(host, "crm", withCatalog));
  assert.ok(findModule(host, "remote-plugins", withCatalog));
});

test("workspaceStatus returns STARTER_APP_IDS in demo mode", async () => {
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
    assert.deepEqual(status.enabledApps, [...STARTER_APP_IDS]);
  } finally {
    if (prevMode !== undefined) process.env["OWNEVERYTHING_AUTH_MODE"] = prevMode;
  }
});
