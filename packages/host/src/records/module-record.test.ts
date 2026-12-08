import assert from "node:assert/strict";
import { test } from "node:test";
import { isNotFound } from "@tanstack/react-router";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import type { WebModule } from "@owneverything/core/web";
import { defineWebHost } from "../context.ts";
import { resolveModuleRecord } from "../routes/module-record.tsx";

function createTestHost() {
  const projects: WebModule = {
    manifest: {
      name: "projects",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: "Projects",
      entities: [],
      publishes: [],
      subscribes: [],
      actions: [],
      permissions: ["project:read"],
    },
    title: "Projects",
    description: "Projects workspace",
    component: () => null,
    records: [
      { type: "task", title: "Task details", component: () => null },
      {
        type: "panel-only",
        title: "Panel only",
        component: () => null,
        fullPage: false,
      },
    ],
  };

  const crm: WebModule = {
    manifest: {
      name: "crm",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: "CRM",
      entities: [],
      publishes: [],
      subscribes: [],
      actions: [],
      permissions: ["deal:read"],
    },
    title: "CRM",
    description: "CRM workspace",
    component: () => null,
    records: [{ type: "deal", title: "Deal details", component: () => null }],
  };

  return defineWebHost({ modules: [projects, crm] });
}

test("resolveModuleRecord returns module, contribution, and parsed reference for enabled full-page records", () => {
  const host = createTestHost();
  const resolved = resolveModuleRecord(
    host,
    { module: "projects", recordType: "task", recordId: "task-123" },
    ["projects"],
  );

  assert.equal(resolved.module.manifest.name, "projects");
  assert.equal(resolved.contribution.type, "task");
  assert.equal(resolved.contribution.title, "Task details");
  assert.deepEqual(resolved.reference, {
    module: "projects",
    type: "task",
    id: "task-123",
  });
});

test("resolveModuleRecord throws notFound for disabled, unknown, panel-only, or invalid references", () => {
  const host = createTestHost();

  const cases = [
    // Disabled module (crm not in enabledApps)
    { module: "crm", recordType: "deal", recordId: "deal-1" },
    // Unknown module
    { module: "unknown", recordType: "task", recordId: "1" },
    // Unknown record type
    { module: "projects", recordType: "unknown", recordId: "1" },
    // fullPage: false contribution
    { module: "projects", recordType: "panel-only", recordId: "1" },
    // Invalid RecordReference (empty id / control character / path traversal)
    { module: "projects", recordType: "task", recordId: "" },
    { module: "projects", recordType: "task", recordId: "bad\nid" },
    { module: "../projects", recordType: "task", recordId: "1" },
  ];

  for (const params of cases) {
    assert.throws(
      () => resolveModuleRecord(host, params, ["projects"]),
      (error) => isNotFound(error),
      `Expected notFound() for ${JSON.stringify(params)}`,
    );
  }
});
