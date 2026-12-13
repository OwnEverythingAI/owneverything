import assert from "node:assert/strict";
import { test } from "node:test";
import { webModule as crm } from "@owneverything/mod-crm/web";
import { webModule as projects } from "@owneverything/mod-projects/web";
import { webModule as support } from "@owneverything/mod-support/web";
import { webModule as documents } from "@owneverything/mod-documents/web";
import { webModule as messaging } from "@owneverything/mod-messaging/web";
import { webModule as memory } from "@owneverything/mod-memory/web";
import { webModule as ops } from "@owneverything/mod-ops/web";
import { webModule as team } from "@owneverything/host/team";
import { webModule as github } from "@owneverything/mod-github/web";
import { webModule as billing } from "@owneverything/mod-billing/web";
import { webModule as broadcasts } from "@owneverything/mod-broadcasts/web";
import { webModule as outbound } from "@owneverything/mod-outbound/web";
import { webModule as studio } from "@owneverything/mod-studio/web";
import { composeModules } from "@owneverything/host/compose";

test("record sections extend another module's panel, compose without that module and reject duplicates", () => {
  // GitHub composes with or without Projects and Support.
  assert.equal(composeModules([github])[0]?.recordSections?.length, 2);
  assert.equal(composeModules([projects, support, github]).length, 3);
  const section = {
    target: { module: "projects", type: "task" },
    title: "Notes",
    component: () => null,
  };
  const notes = {
    manifest: { ...crm.manifest, name: "notes", publishes: [], actions: [] },
    title: "Notes",
    description: "Customer-owned notes",
    component: () => null,
    recordSections: [section],
  };
  // Different modules may each add a section to the same record.
  assert.equal(composeModules([projects, github, notes]).length, 3);
  assert.throws(
    () => composeModules([{ ...notes, recordSections: [section, section] }]),
    /already provided/,
  );
  assert.throws(
    () =>
      composeModules([
        {
          ...notes,
          recordSections: [{ ...section, target: { module: "../x", type: "task" } }],
        },
      ]),
    /Invalid record section/,
  );
  assert.throws(
    () => composeModules([{ ...notes, recordSections: [{ ...section, title: " " }] }]),
    /Invalid record section/,
  );
});

test("each built-in module can run alone, together, or neither", () => {
  for (const modules of [
    [],
    [crm],
    [projects],
    [support],
    [documents],
    [messaging],
    [billing],
    [broadcasts],
    [outbound],
    [studio],
    [team],
    [crm, projects, support, documents, messaging, billing, broadcasts, outbound, studio, team],
  ]) {
    const composed = composeModules(modules);
    assert.deepEqual(
      composed.map((entry) => entry.manifest.name),
      modules.map((entry) => entry.manifest.name),
    );
    assert.equal(composed.length, modules.length);
  }
});

test("duplicate modules cannot claim the same route", () => {
  assert.throws(() => composeModules([crm, crm]), /already registered/);
});

test("customer modules use the same contract and compatibility checks", () => {
  const notes = {
    ...crm,
    manifest: { ...crm.manifest, name: "notes", publishes: [], actions: [] },
    title: "Notes",
  };
  assert.equal(composeModules([notes])[0]?.manifest.name, "notes");
  assert.throws(
    () =>
      composeModules([
        { ...notes, manifest: { ...notes.manifest, apiVersion: "^1.0.0" } },
      ]),
    /requires API/,
  );
});

test("customer record contributions compose without host-specific imports and reject ambiguous types", () => {
  const record = { type: "note", title: "Note details", component: () => null };
  const notes = {
    manifest: { ...crm.manifest, name: "notes", publishes: [], actions: [] },
    title: "Notes",
    description: "Customer-owned notes",
    component: () => null,
    records: [record],
  };
  const composed = composeModules([projects, support, notes]);
  assert.equal(composed[2]?.records?.[0]?.component, record.component);
  assert.throws(
    () => composeModules([{ ...notes, records: [record, record] }]),
    /already registered/,
  );
  assert.throws(
    () =>
      composeModules([{ ...notes, records: [{ ...record, type: "../note" }] }]),
    /Invalid record type/,
  );
  assert.deepEqual(composeModules([]), []);
});

test("Home contributions are optional and customer modules use the same contract", () => {
  const component = () => null;
  const notes = { ...crm, home: { title: "Current notes", component } };
  assert.equal(composeModules([notes])[0]?.home?.component, component);
  const { home: _home, ...withoutHome } = crm;
  assert.equal(composeModules([withoutHome])[0]?.home, undefined);
  assert.throws(
    () => composeModules([{ ...notes, home: { title: "Notes", component, order: Number.NaN } }]),
    /Invalid Home contribution/,
  );
  assert.throws(
    () => composeModules([{ ...notes, home: { title: " ", component } }]),
    /Invalid Home contribution/,
  );
});

test("a customer module can provide a composer and ambiguous or undeclared contributions fail at composition", async () => {
  const baseComposer = {
    manifest: {
      ...crm.manifest,
      name: "requests",
      actions: [],
      publishes: [],
      permissions: ["requests:write"],
    },
    title: "Requests",
    description: "Workspace requests",
    component: () => null,
    composer: {
      title: "Workspace composer",
      permission: "requests:write",
      placeholder: "Describe a request",
      submitLabel: "Submit request",
      async submit({ body, idempotencyKey, actions }: {
        body: string;
        idempotencyKey: string;
        actions: {
          permissions: readonly string[];
          execute: (action: string, input: unknown, idempotencyKey?: string) => Promise<unknown>;
        };
      }) {
        const result = (await actions.execute(
          "requests.create",
          { body },
          idempotencyKey,
        )) as { id: string };
        return { module: "requests", type: "request", id: result.id };
      },
    },
  };
  const customer = {
    ...baseComposer,
    manifest: { ...baseComposer.manifest, name: "customer-requests" },
  };
  assert.equal(composeModules([customer])[0]?.composer, customer.composer);
  assert.throws(
    () => composeModules([baseComposer, customer]),
    /composer already provided/,
  );
  assert.throws(
    () =>
      composeModules([
        { ...baseComposer, manifest: { ...baseComposer.manifest, permissions: [] } },
      ]),
    /Undeclared composer permission/,
  );
  assert.throws(
    () =>
      composeModules([
        { ...baseComposer, composer: { ...baseComposer.composer, title: " " } },
      ]),
    /Invalid composer/,
  );
  const calls: unknown[] = [];
  const id = "2a566c9c-5547-4dbb-814c-c3784d464ced";
  const reference = await customer.composer.submit({
    body: "Plan the next release",
    idempotencyKey: "retry",
    actions: {
      permissions: ["requests:write"],
      async execute(...args) {
        calls.push(args);
        return { id };
      },
    },
  });
  assert.deepEqual(calls, [
    ["requests.create", { body: "Plan the next release" }, "retry"],
  ]);
  assert.deepEqual(reference, { module: "requests", type: "request", id });
});

test("Phase 5 embedViews register cleanly on Projects & CRM and validate invalid definitions", () => {
  const composed = composeModules([projects, crm, documents, memory]);
  const composedProjects = composed.find((m) => m.manifest.name === "projects")!;
  const composedCrm = composed.find((m) => m.manifest.name === "crm")!;

  assert.deepEqual(
    composedProjects.embedViews?.map((e) => e.viewKey),
    ["issues"],
  );
  assert.deepEqual(
    composedCrm.embedViews?.map((e) => e.viewKey),
    ["records", "list"],
  );

  const validEmbed = {
    viewKey: "summary",
    title: "Summary view",
    permission: "project:read",
    component: () => null,
  };
  assert.throws(
    () =>
      composeModules([
        {
          ...projects,
          embedViews: [{ ...validEmbed, viewKey: "Bad_Key" }],
        },
      ]),
    /Invalid embed view/,
  );
  assert.throws(
    () =>
      composeModules([
        {
          ...projects,
          embedViews: [{ ...validEmbed, title: "   " }],
        },
      ]),
    /Invalid embed view/,
  );
  assert.throws(
    () =>
      composeModules([
        {
          ...projects,
          embedViews: [validEmbed, validEmbed],
        },
      ]),
    /Duplicate embed view/,
  );
  assert.throws(
    () =>
      composeModules([
        {
          ...projects,
          embedViews: [{ ...validEmbed, permission: "undeclared:read" }],
        },
      ]),
    /Undeclared embed view permission/,
  );
  assert.throws(
    () =>
      composeModules([
        {
          ...projects,
          embedViews: [
            { ...validEmbed, validateConfig: "not-a-fn" as unknown as () => Record<string, unknown> },
          ],
        },
      ]),
    /Invalid embed view/,
  );
});

test("Phase 5 records.*.resolve is registered across Projects, CRM, Documents, and Memory and validated on compose", () => {
  const assertHasResolvers = (
    mod: { records?: readonly { type: string; resolve?: unknown }[] },
    expectedTypes: readonly string[],
  ) => {
    for (const type of expectedTypes) {
      const rec = mod.records?.find((r) => r.type === type);
      assert.ok(rec, `Expected record type ${type}`);
      assert.equal(typeof rec.resolve, "function", `Expected resolve() on ${type}`);
    }
  };

  assertHasResolvers(projects, ["task", "project"]);
  assertHasResolvers(crm, ["company", "contact", "deal", "custom-record"]);
  assertHasResolvers(documents, ["document"]);
  assertHasResolvers(memory, ["entry"]);

  assert.throws(
    () =>
      composeModules([
        {
          ...memory,
          records: [
            {
              type: "entry",
              title: "Entry",
              component: () => null,
              resolve: "invalid" as unknown as NonNullable<
                NonNullable<typeof memory.records>[number]["resolve"]
              >,
            },
          ],
        },
      ]),
    /Invalid record contribution/,
  );
});

test("the reference composition and its stylesheets import cleanly in Node", async () => {
  // Module entries import their own stylesheet. The test script preloads
  // `@owneverything/testing/css`, which loads `.css` files as empty modules.
  const { enabledModules } = await import("./enabled.ts");
  const names = enabledModules.map((module) => module.manifest.name);
  for (const name of [
    "projects",
    "documents",
    "memory",
    "agents",
    "crm",
    "billing",
    "broadcasts",
    "support",
    "messaging",
    "calendar",
    "inbox",
    "github",
    "ops",
    "reports",
    "automations",
    "capture",
    "outbound",
    "studio",
    "remote-plugins",
  ])
    assert.ok(names.includes(name), `${name} is composed`);
  assert.equal(new Set(names).size, names.length);
});
