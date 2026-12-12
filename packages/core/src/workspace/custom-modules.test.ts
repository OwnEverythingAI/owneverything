import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  CUSTOM_MODULE_BLUEPRINTS,
  CreateCustomModuleInput,
  CustomModuleRecordView,
  CustomModuleView,
  buildDemoCustomModules,
  interpolateCustomPrompt,
  isReservedCustomModuleSlug,
  validateCustomRecordData,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  AttributeRegistry,
  type Principal,
} from "../actions/registry.ts";
import { ActionRuntime } from "../actions/runtime.ts";
import { setMembership } from "../auth/admin.ts";
import { user } from "../auth/schema.ts";
import { ConfigurationRegistry } from "../configuration/registry.ts";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import { outbox } from "../db/schema.ts";
import { PostgresOutboxEventBus } from "../events/postgres-outbox.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { PortRegistry } from "../plugins/ports.ts";
import { AgentPromptRegistry } from "../plugins/prompts.ts";
import { listEnabledCustomModules } from "./custom-modules.ts";
import { workspacePlugin } from "./plugin.ts";

test("custom module contracts validate blueprints, reserved slugs, fields, and prompt interpolation", () => {
  assert.ok(CUSTOM_MODULE_BLUEPRINTS.length >= 4);
  for (const blueprint of CUSTOM_MODULE_BLUEPRINTS) {
    const parsed = CreateCustomModuleInput.parse(blueprint.spec);
    assert.equal(parsed.slug, blueprint.spec.slug);
    assert.equal(isReservedCustomModuleSlug(parsed.slug), false);
  }

  assert.equal(isReservedCustomModuleSlug("crm"), true);
  assert.equal(isReservedCustomModuleSlug("catalog"), true);
  assert.equal(isReservedCustomModuleSlug("login"), true);
  assert.equal(
    CreateCustomModuleInput.safeParse({
      slug: "crm",
      name: "Fake CRM",
    }).success,
    false,
  );

  const ideas = CUSTOM_MODULE_BLUEPRINTS[0]!.spec;
  const ok = validateCustomRecordData(ideas.fields, {
    status: "triaged",
    priority: "high",
    category: "feature",
    impact: "Faster onboarding",
  });
  assert.equal(ok.ok, true);

  const badOption = validateCustomRecordData(ideas.fields, {
    status: "not_a_real_status",
  });
  assert.equal(badOption.ok, false);

  const unknownField = validateCustomRecordData(ideas.fields, {
    status: "new",
    injected: "nope",
  });
  assert.equal(unknownField.ok, false);

  const demo = buildDemoCustomModules();
  assert.equal(demo.modules.length, 1);
  assert.equal(demo.records.length, 3);
  const expanded = interpolateCustomPrompt(
    "Work on {{key}}: {{title}} ({{field.priority}}) in {{module.slug}} {{tags}}",
    demo.records[0]!,
    demo.modules[0]!,
  );
  assert.match(expanded, /IDEA-3/);
  assert.match(expanded, /\(high\)/);
  assert.match(expanded, /in ideas/);
  assert.match(expanded, /#inbox/);
});

const databaseUrl = process.env["DATABASE_URL"];

if (databaseUrl) {
  let db: Db;
  let closeDb: () => Promise<void>;
  let runtime: ActionRuntime;
  const orgId = `test-custom-modules-${randomUUID()}`;
  const otherOrgId = `test-custom-modules-other-${randomUUID()}`;
  const ownerId = `owner-${randomUUID()}`;
  const editorId = `editor-${randomUUID()}`;

  const ownerPrincipal: Principal = {
    organizationId: orgId,
    actor: { kind: "user", id: ownerId },
    permissions: ["app:manage", "custom-module:read", "custom-module:write"],
  };
  const editorPrincipal: Principal = {
    organizationId: orgId,
    actor: { kind: "user", id: editorId },
    permissions: ["custom-module:read", "custom-module:write"],
  };
  const otherOrgOwner: Principal = {
    organizationId: otherOrgId,
    actor: { kind: "service", id: "other-org-svc" },
    permissions: ["app:manage", "custom-module:read", "custom-module:write"],
  };

  before(async () => {
    const handle = createDb(databaseUrl);
    db = handle.db;
    closeDb = handle.close;
    await migrateCore(db);
    const plugins = new PluginRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const configurations = new ConfigurationRegistry();
    const ports = new PortRegistry(plugins);
    const prompts = new AgentPromptRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    runtime = new ActionRuntime(db, actions, bus);
    plugins.register(workspacePlugin.manifest);
    workspacePlugin.install({
      actions,
      attributes,
      configurations,
      ports,
      prompts,
      bus,
      execute: (action, input, principal, key) =>
        runtime.execute(action, input, principal, key),
    });

    const now = new Date();
    await db.insert(user).values([
      {
        id: ownerId,
        name: "Owner User",
        email: `${ownerId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: editorId,
        name: "Editor User",
        email: `${editorId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await setMembership(db, orgId, ownerId, "owner");
    await setMembership(db, orgId, editorId, "editor");
  });

  after(async () => {
    await closeDb();
  });

  test("custom modules lifecycle: create, sequential record keys, field validation, filtering, disable gating, and workspace isolation", async () => {
    const ideasSpec = CUSTOM_MODULE_BLUEPRINTS[0]!.spec;

    // Editors cannot create custom modules (missing app:manage).
    await assert.rejects(
      () =>
        runtime.execute(
          "workspace.customModule.create",
          ideasSpec,
          editorPrincipal,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Owners create the Ideas Triage module.
    const created = CustomModuleView.parse(
      await runtime.execute(
        "workspace.customModule.create",
        ideasSpec,
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(created.slug, "ideas");
    assert.equal(created.keyPrefix, "IDEA");
    assert.equal(created.enabled, true);
    assert.equal(created.recordCount, 0);

    // Duplicate slug is rejected with CONFLICT.
    await assert.rejects(
      () =>
        runtime.execute(
          "workspace.customModule.create",
          ideasSpec,
          ownerPrincipal,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Enabled custom modules appear in shell status helper and are isolated by org.
    const enabled = await listEnabledCustomModules(db, orgId);
    assert.deepEqual(
      enabled.map((m) => m.slug),
      ["ideas"],
    );
    assert.deepEqual(await listEnabledCustomModules(db, otherOrgId), []);

    // Editors can create records; sequential keys increment and status syncs with statusField.
    const rec1 = CustomModuleRecordView.parse(
      await runtime.execute(
        "workspace.customModule.record.create",
        {
          moduleSlug: "ideas",
          title: "Add inline toggles to Catalog",
          description: "Toggle apps right on cards.",
          data: { priority: "high", category: "ux" },
          tags: ["#Catalog", "UX", "ux"],
          sourceLabel: "OwnEverything",
        },
        editorPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(rec1.key, "IDEA-1");
    assert.equal(rec1.status, "new");
    assert.equal(rec1.data["status"], "new");
    assert.deepEqual(rec1.tags, ["catalog", "ux"]);

    const rec2 = CustomModuleRecordView.parse(
      await runtime.execute(
        "workspace.customModule.record.create",
        {
          moduleSlug: "ideas",
          title: "Support webhook email provider",
          status: "triaged",
          data: { priority: "medium", category: "integration" },
          tags: ["inbox"],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(rec2.key, "IDEA-2");
    assert.equal(rec2.status, "triaged");
    assert.equal(rec2.data["status"], "triaged");

    // Invalid option value is refused.
    await assert.rejects(
      () =>
        runtime.execute(
          "workspace.customModule.record.create",
          {
            moduleSlug: "ideas",
            title: "Bad priority",
            data: { priority: "urgent" },
          },
          editorPrincipal,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    // Unsafe javascript: sourceUrl is refused.
    await assert.rejects(
      () =>
        runtime.execute(
          "workspace.customModule.record.create",
          {
            moduleSlug: "ideas",
            title: "XSS URL",
            sourceUrl: "javascript:alert(1)",
          },
          editorPrincipal,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    // List filters by status, tag, and search.
    const triagedOnly = (await runtime.execute(
      "workspace.customModule.record.list",
      { moduleSlug: "ideas", status: "triaged" },
      editorPrincipal,
    )) as CustomModuleRecordView[];
    assert.deepEqual(
      triagedOnly.map((r) => r.key),
      ["IDEA-2"],
    );

    const byTag = (await runtime.execute(
      "workspace.customModule.record.list",
      { moduleSlug: "ideas", tag: "catalog" },
      editorPrincipal,
    )) as CustomModuleRecordView[];
    assert.deepEqual(
      byTag.map((r) => r.key),
      ["IDEA-1"],
    );

    // Update record status & verify optimistic concurrency.
    const updatedRec = CustomModuleRecordView.parse(
      await runtime.execute(
        "workspace.customModule.record.update",
        {
          moduleSlug: "ideas",
          id: rec1.id,
          expectedVersion: 1,
          status: "in_progress",
        },
        editorPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(updatedRec.version, 2);
    assert.equal(updatedRec.status, "in_progress");
    assert.equal(updatedRec.data["status"], "in_progress");

    await assert.rejects(
      () =>
        runtime.execute(
          "workspace.customModule.record.update",
          {
            moduleSlug: "ideas",
            id: rec1.id,
            expectedVersion: 1,
            title: "Stale write",
          },
          editorPrincipal,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Disabling the module blocks record reads/writes while keeping records intact.
    const disabledMod = CustomModuleView.parse(
      await runtime.execute(
        "workspace.customModule.setEnabled",
        { slug: "ideas", enabled: false },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(disabledMod.enabled, false);
    assert.equal(disabledMod.recordCount, 2);
    assert.deepEqual(await listEnabledCustomModules(db, orgId), []);

    await assert.rejects(
      () =>
        runtime.execute(
          "workspace.customModule.record.list",
          { moduleSlug: "ideas" },
          editorPrincipal,
        ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Re-enabling restores access to all records.
    await runtime.execute(
      "workspace.customModule.setEnabled",
      { slug: "ideas", enabled: true },
      ownerPrincipal,
      randomUUID(),
    );
    const restored = (await runtime.execute(
      "workspace.customModule.record.list",
      { moduleSlug: "ideas" },
      editorPrincipal,
    )) as CustomModuleRecordView[];
    assert.equal(restored.length, 2);

    // Outbox recorded both module and record change events.
    const events = await db
      .select({ type: outbox.type })
      .from(outbox)
      .where(eq(outbox.organizationId, orgId));
    assert.ok(events.some((e) => e.type === "workspace.customModule.changed"));
    assert.ok(events.some((e) => e.type === "workspace.customRecord.changed"));

    // Other org cannot see or touch this org's module.
    await assert.rejects(
      () =>
        runtime.execute(
          "workspace.customModule.get",
          { slug: "ideas" },
          otherOrgOwner,
        ),
      (err: unknown) => err instanceof ActionError && err.code === "NOT_FOUND",
    );
  });
}
