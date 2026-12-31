import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { z } from "zod";
import {
  ApprovalPolicyConfigurationV2,
  CreateUiPluginInput,
  UI_PLUGIN_MAX_CSS_BYTES,
  UI_PLUGIN_MAX_JS_BYTES,
  UiPluginView,
  isReservedUiPluginSlug,
  validateUiPluginSource,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  AttributeRegistry,
  intersectAllowedActions,
  type Principal,
} from "../actions/registry.ts";
import { ActionRuntime } from "../actions/runtime.ts";
import { setMembership } from "../auth/admin.ts";
import { user } from "../auth/schema.ts";
import { ConfigurationRegistry } from "../configuration/registry.ts";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import { actionReceipts } from "../db/records.ts";
import { outbox } from "../db/schema.ts";
import { InMemoryEventBus } from "../events/in-memory.ts";
import { PostgresOutboxEventBus } from "../events/postgres-outbox.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { PortRegistry } from "../plugins/ports.ts";
import { AgentPromptRegistry } from "../plugins/prompts.ts";
import { workspaceApprovalRuntimeState, workspaceApprovals } from "./approval-schema.ts";
import { workspacePlugin } from "./plugin.ts";
import {
  listEnabledUiPlugins,
  loadUiPluginRevisionForHost,
} from "./ui-plugins.ts";
import {
  workspaceUiPluginRevisionEvents,
  workspaceUiPluginRevisions,
} from "./ui-plugin-schema.ts";

test("UI plugin contracts validate source breakout rejection, byte limits, reserved slugs, and scoped capability rules", () => {
  assert.equal(isReservedUiPluginSlug("new"), true);
  assert.equal(isReservedUiPluginSlug("daily-pulse"), false);

  assert.equal(
    validateUiPluginSource("console.log('ok');", ".a { color: var(--text); }").ok,
    true,
  );
  assert.equal(
    validateUiPluginSource("const x = '</script><img src=x>';", "").ok,
    false,
  );
  assert.equal(
    validateUiPluginSource("const x = '</SCRIPT>';", "").ok,
    false,
  );
  assert.equal(
    validateUiPluginSource("const x = '<!-- break';", "").ok,
    false,
  );
  assert.equal(
    validateUiPluginSource("console.log(1);", "body {} </style><script>").ok,
    false,
  );
  assert.equal(
    validateUiPluginSource("a".repeat(UI_PLUGIN_MAX_JS_BYTES + 1), "").ok,
    false,
  );
  assert.equal(
    validateUiPluginSource("ok", "a".repeat(UI_PLUGIN_MAX_CSS_BYTES + 1)).ok,
    false,
  );

  // Missing required moduleSlugs on customModule capability is rejected.
  assert.equal(
    CreateUiPluginInput.safeParse({
      slug: "bad-cap",
      name: "Bad",
      capabilities: {
        actions: [{ action: "workspace.customModule.record.list" }],
      },
      jsBody: "console.log(1);",
    }).success,
    false,
  );

  // Missing required projectIds on projects capability is rejected.
  assert.equal(
    CreateUiPluginInput.safeParse({
      slug: "bad-proj",
      name: "Bad",
      capabilities: {
        actions: [{ action: "projects.task.list" }],
      },
      jsBody: "console.log(1);",
    }).success,
    false,
  );

  // Duplicate capability action is rejected.
  assert.equal(
    CreateUiPluginInput.safeParse({
      slug: "dup-cap",
      name: "Dup",
      capabilities: {
        actions: [
          { action: "projects.task.list", projectIds: ["*"] },
          { action: "projects.task.list", projectIds: ["*"] },
        ],
      },
      jsBody: "console.log(1);",
    }).success,
    false,
  );

  assert.deepEqual(
    intersectAllowedActions(["a", "b", "c"], ["b", "c", "d"]),
    ["b", "c"],
  );
  assert.deepEqual(intersectAllowedActions(undefined, ["a", "b", "a"]), [
    "a",
    "b",
  ]);
});

test("ActionRegistry rejects uiPluginCallable on admin, external_effect, or secretResultFields actions", () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: "^0.5.0",
    description: "Test plugin",
    entities: [],
    permissions: ["sample:read", "sample:write"],
    publishes: [],
    subscribes: [],
    actions: [
      "sample.admin",
      "sample.ext",
      "sample.secret",
      "sample.unscoped",
      "sample.safe",
    ],
  });
  const actions = new ActionRegistry(plugins);

  assert.throws(
    () =>
      actions.register("sample", {
        name: "sample.admin",
        description: "Admin",
        permission: "sample:write",
        mutation: true,
        riskTier: "admin",
        uiPluginCallable: true,
        input: z.object({}),
        output: z.object({}),
        handler: async () => ({}),
      }),
    /uiPluginCallable cannot be enabled on admin actions/,
  );

  assert.throws(
    () =>
      actions.register("sample", {
        name: "sample.ext",
        description: "External",
        permission: "sample:write",
        mutation: true,
        riskTier: "external_effect",
        uiPluginCallable: true,
        input: z.object({}),
        output: z.object({}),
        handler: async () => ({}),
      }),
    /uiPluginCallable cannot be enabled on external_effect actions/,
  );

  assert.throws(
    () =>
      actions.register("sample", {
        name: "sample.secret",
        description: "Secret",
        permission: "sample:read",
        mutation: false,
        riskTier: "read",
        uiPluginCallable: true,
        secretResultFields: ["signedUrl"],
        input: z.object({}),
        output: z.object({ signedUrl: z.string().optional() }),
        handler: async () => ({ signedUrl: "https://example.invalid/s" }),
      }),
    /secretResultFields/,
  );

  // Missing uiPluginScopeCheck is rejected at registration time.
  assert.throws(
    () =>
      actions.register("sample", {
        name: "sample.unscoped",
        description: "Unscoped",
        permission: "sample:read",
        mutation: false,
        riskTier: "read",
        uiPluginCallable: true,
        input: z.object({}),
        output: z.object({ ok: z.boolean() }),
        handler: async () => ({ ok: true }),
      }),
    /uiPluginScopeCheck/,
  );

  actions.register("sample", {
    name: "sample.safe",
    description: "Safe",
    permission: "sample:read",
    mutation: false,
    riskTier: "read",
    uiPluginCallable: true,
    uiPluginScopeCheck: () => true,
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    handler: async () => ({ ok: true }),
  });
  assert.equal(actions.get("sample.safe").uiPluginCallable, true);
});

const DATABASE_URL = process.env["DATABASE_URL"];

test(
  "Runtime UI Plugin Postgres lifecycle, human-only approval, scoped execution, provenance, retry isolation, emergency pause, rollback, and audit retention",
  { skip: !DATABASE_URL },
  async () => {
    const conn = createDb(DATABASE_URL!, { max: 2 });
    const db: Db = conn.db;
    const orgId = `org-ui-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const memberId = `member-${randomUUID()}`;
    const now = new Date();
    try {
      await migrateCore(db);

    await db.insert(user).values([
      {
        id: ownerId,
        name: "Workspace Owner",
        email: `${ownerId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
      {
        id: memberId,
        name: "Workspace Member",
        email: `${memberId}@example.test`,
        emailVerified: true,
        createdAt: now,
        updatedAt: now,
      },
    ]);
    await setMembership(db, orgId, ownerId, "owner");
    await setMembership(db, orgId, memberId, "viewer");

    const plugins = new PluginRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const configurations = new ConfigurationRegistry();
    const ports = new PortRegistry(plugins);
    const prompts = new AgentPromptRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const runtime = new ActionRuntime(db, actions, bus, ports);

    plugins.register(workspacePlugin.manifest);
    workspacePlugin.install({
      actions,
      attributes,
      configurations,
      ports,
      prompts,
      bus,
      execute: (name, input, principal, key) =>
        runtime.execute(name, input, principal, key),
    });

    const ownerPermissions = [
      "app:manage",
      "member:read",
      "custom-module:read",
      "custom-module:write",
      "personal-token:self",
      "agent:manage",
      "audit:read",
      "approval:read",
    ];
    const ownerPrincipal: Principal = {
      organizationId: orgId,
      actor: { kind: "user", id: ownerId },
      permissions: ownerPermissions,
    };
    const personalAiPrincipal: Principal = {
      organizationId: orgId,
      actor: {
        kind: "user",
        id: ownerId,
        personalAi: {
          tokenId: "tok-test-1",
          name: "Local CLI",
          authMethod: "token",
        },
      },
      permissions: ownerPermissions,
    };
    const viewerPrincipal: Principal = {
      organizationId: orgId,
      actor: { kind: "user", id: memberId },
      permissions: ["member:read", "custom-module:read"],
    };

      // Seed two custom modules: one granted ("daily-checkins"), one forbidden ("private-hr").
      await runtime.execute(
        "workspace.customModule.create",
        {
          slug: "daily-checkins",
          name: "Daily Check-ins",
          singularName: "Check-in",
          keyPrefix: "CHK",
          fields: [
            { key: "mood", label: "Mood", type: "number", required: true },
          ],
        },
        ownerPrincipal,
        `seed-mod-1-${orgId}`,
      );
      await runtime.execute(
        "workspace.customModule.create",
        {
          slug: "private-hr",
          name: "Private HR",
          singularName: "Note",
          keyPrefix: "HR",
          fields: [],
        },
        ownerPrincipal,
        `seed-mod-2-${orgId}`,
      );

      // 1. Personal AI cannot request ineligible actions (default deny).
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.uiPlugin.create",
            {
              slug: "bad-creds",
              name: "Bad Creds",
              capabilities: {
                actions: [{ action: "workspace.personalToken.list" }],
              },
              jsBody: "console.log('nope');",
            },
            personalAiPrincipal,
            `create-bad-${orgId}`,
          ),
        (err: unknown) =>
          err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // 2. Personal AI authors draft rev #1 for daily-pulse.
      const created = UiPluginView.parse(
        await runtime.execute(
          "workspace.uiPlugin.create",
          {
            slug: "daily-pulse",
            name: "Daily Pulse",
            description: "Daily check-in dashboard",
            capabilities: {
              actions: [
                {
                  action: "workspace.customModule.record.list",
                  moduleSlugs: ["daily-checkins"],
                },
                {
                  action: "workspace.customModule.record.create",
                  moduleSlugs: ["daily-checkins"],
                },
              ],
            },
            cssBody: ".card { color: var(--text); }",
            jsBody: "console.log('rev1');",
          },
          personalAiPrincipal,
          `create-dp-${orgId}`,
        ),
      );
      assert.equal(created.enabled, false);
      assert.equal(created.activeRevisionId, null);
      assert.equal(created.latestDraftRevisionNumber, 1);
      const rev1 = created.latestDraftRevision!;

      // Non-managers cannot see disabled draft plugins.
      assert.deepEqual(
        await runtime.execute(
          "workspace.uiPlugin.list",
          { includeDisabled: true },
          viewerPrincipal,
        ),
        [],
      );

      // 3. Personal AI CANNOT self-approve, enable, rollback, or delete.
      for (const [act, actInput] of [
        [
          "workspace.uiPlugin.revision.approve",
          {
            pluginId: created.id,
            revisionId: rev1.id,
            expectedVersion: created.version,
            contentSha256: rev1.contentSha256,
            enable: true,
          },
        ],
        [
          "workspace.uiPlugin.setEnabled",
          {
            pluginId: created.id,
            enabled: true,
            expectedVersion: created.version,
          },
        ],
        [
          "workspace.uiPlugin.revision.rollback",
          {
            pluginId: created.id,
            revisionId: rev1.id,
            expectedVersion: created.version,
            contentSha256: rev1.contentSha256,
          },
        ],
        [
          "workspace.uiPlugin.delete",
          {
            pluginId: created.id,
            expectedVersion: created.version,
          },
        ],
      ] as const) {
        await assert.rejects(
          () =>
            runtime.execute(
              act,
              actInput,
              personalAiPrincipal,
              `ai-deny-${act}-${orgId}`,
            ),
          (err: unknown) =>
            err instanceof ActionError && err.code === "FORBIDDEN",
          `Personal AI must be denied ${act}`,
        );
      }

      // 4. Owner approval fails on mismatched contentSha256 and stale expectedVersion.
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.uiPlugin.revision.approve",
            {
              pluginId: created.id,
              revisionId: rev1.id,
              expectedVersion: created.version,
              contentSha256: "0".repeat(64),
              enable: true,
            },
            ownerPrincipal,
            `bad-hash-approve-${orgId}`,
          ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.uiPlugin.revision.approve",
            {
              pluginId: created.id,
              revisionId: rev1.id,
              expectedVersion: created.version + 99,
              contentSha256: rev1.contentSha256,
              enable: true,
            },
            ownerPrincipal,
            `stale-ver-approve-${orgId}`,
          ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );

      // 5. Owner approves rev #1 with exact hash + version -> enabled in rail.
      const approved = UiPluginView.parse(
        await runtime.execute(
          "workspace.uiPlugin.revision.approve",
          {
            pluginId: created.id,
            revisionId: rev1.id,
            expectedVersion: created.version,
            contentSha256: rev1.contentSha256,
            enable: true,
          },
          ownerPrincipal,
          `approve-rev1-${orgId}`,
        ),
      );
      assert.equal(approved.enabled, true);
      assert.equal(approved.activeRevisionId, rev1.id);
      const navList = await listEnabledUiPlugins(db, orgId);
      assert.equal(navList.length, 1);
      assert.equal(navList[0]!.slug, "daily-pulse");

      // 6. Scoped UI plugin principal enforces capabilities, moduleSlugs, provenance, and retry isolation.
      const loaded = await loadUiPluginRevisionForHost(
        db,
        orgId,
        created.id,
        rev1.id,
      );
      assert.ok(loaded);

      const uiOwnerPrincipal: Principal = {
        organizationId: orgId,
        actor: {
          kind: "user",
          id: ownerId,
          uiPlugin: {
            pluginId: created.id,
            revisionId: rev1.id,
            contentSha256: rev1.contentSha256,
          },
        },
        permissions: ownerPermissions,
        allowedActions: loaded.revision.capabilitiesJson.actions.map(
          (g) => g.action,
        ),
        uiPluginCapabilities: loaded.revision.capabilitiesJson.actions,
      };

      // Allowed write on granted moduleSlug succeeds and records uiPlugin provenance.
      const rec = (await runtime.execute(
        "workspace.customModule.record.create",
        {
          moduleSlug: "daily-checkins",
          title: "Check-in today",
          data: { mood: 5 },
        },
        uiOwnerPrincipal,
        "shared-client-key",
      )) as { id: string };
      assert.ok(rec.id);

      const receipts = await db
        .select()
        .from(actionReceipts)
        .where(eq(actionReceipts.organizationId, orgId));
      const uiReceipt = receipts.find(
        (r) =>
          r.action === "workspace.customModule.record.create" &&
          r.actor.kind === "user" &&
          r.actor.uiPlugin?.pluginId === created.id,
      );
      assert.ok(uiReceipt, "receipt must carry actor.uiPlugin provenance");
      assert.ok(
        uiReceipt.key.startsWith(`ui-plugin:${created.id.slice(0, 36)}:`),
        "retry key must be namespaced per plugin + user",
      );

      // Direct human call using the same raw idempotencyKey does NOT collide with UI plugin key.
      const directRec = (await runtime.execute(
        "workspace.customModule.record.create",
        {
          moduleSlug: "daily-checkins",
          title: "Direct human check-in",
          data: { mood: 4 },
        },
        ownerPrincipal,
        "shared-client-key",
      )) as { id: string };
      assert.notEqual(directRec.id, rec.id);

      // Cross-module access ("private-hr") is BLOCKED.
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.customModule.record.list",
            { moduleSlug: "private-hr" },
            uiOwnerPrincipal,
          ),
        (err: unknown) =>
          err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // Undeclared or non-uiPluginCallable action is BLOCKED even with owner permissions.
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.personalToken.list",
            {},
            uiOwnerPrincipal,
          ),
        (err: unknown) =>
          err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // Viewer using the approved plugin cannot escalate to write (RBAC still enforced).
      const uiViewerPrincipal: Principal = {
        ...uiOwnerPrincipal,
        actor: {
          kind: "user",
          id: memberId,
          uiPlugin: uiOwnerPrincipal.actor.kind === "user" ? uiOwnerPrincipal.actor.uiPlugin : undefined,
        },
        permissions: viewerPrincipal.permissions,
      };
      const viewerRows = (await runtime.execute(
        "workspace.customModule.record.list",
        { moduleSlug: "daily-checkins" },
        uiViewerPrincipal,
      )) as unknown[];
      assert.equal(viewerRows.length, 2);
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.customModule.record.create",
            {
              moduleSlug: "daily-checkins",
              title: "Viewer attempt",
              data: { mood: 1 },
            },
            uiViewerPrincipal,
            "viewer-write-attempt",
          ),
        (err: unknown) =>
          err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // 7. Workspace emergency pause blocks delegated UI plugin mutations.
      await db.insert(workspaceApprovalRuntimeState).values({
        organizationId: orgId,
        emergencyPausedAt: new Date(),
        emergencyPausedBy: ownerId,
      });
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.customModule.record.create",
            {
              moduleSlug: "daily-checkins",
              title: "Paused write",
              data: { mood: 3 },
            },
            uiOwnerPrincipal,
            "paused-write-key",
          ),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "FORBIDDEN" &&
          /paused/i.test(err.message),
      );
      await db
        .delete(workspaceApprovalRuntimeState)
        .where(eq(workspaceApprovalRuntimeState.organizationId, orgId));

      // 7b. Approval-policy interception fails closed for UI plugins (never queues
      // an untracked workspace_approvals row that would lose plugin provenance).
      const strictPolicy = ApprovalPolicyConfigurationV2.parse({
        schemaVersion: 2,
        extraChecks: [
          {
            id: "check-custom-record-create",
            name: "Require approval for custom module record creation",
            enabled: true,
            actions: ["workspace.customModule.record.create"],
            effect: "require_approval",
            approverEligibility: "owner_only",
            requireFourEyes: false,
            expiresAfterHours: 24,
          },
        ],
        trustGrants: [],
      });
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: strictPolicy,
          expectedRevision: null,
        },
        {
          ...ownerPrincipal,
          permissions: [...ownerPermissions, "configuration:publish"],
        },
        `policy-strict-${orgId}`,
      );
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.customModule.record.create",
            {
              moduleSlug: "daily-checkins",
              title: "Policy gated write",
              data: { mood: 2 },
            },
            uiOwnerPrincipal,
            "policy-gated-ui-write",
          ),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "FORBIDDEN" &&
          /cannot be queued from a Runtime UI Plugin/i.test(err.message),
      );
      const queuedApprovals = await db
        .select()
        .from(workspaceApprovals)
        .where(eq(workspaceApprovals.organizationId, orgId));
      assert.equal(queuedApprovals.length, 0);

      // Audit API surfaces uiPlugin provenance on the committed check-in mutation.
      const auditPage = (await runtime.execute(
        "workspace.audit.list",
        { actionPrefix: "workspace.customModule.record.create" },
        ownerPrincipal,
      )) as {
        rows: Array<{
          actor: { uiPlugin?: { pluginId: string; revisionId: string } | null };
        }>;
      };
      assert.ok(
        auditPage.rows.some(
          (row) =>
            row.actor.uiPlugin?.pluginId === created.id &&
            row.actor.uiPlugin?.revisionId === rev1.id,
        ),
        "workspace.audit.list must surface uiPlugin provenance",
      );

      // 8. Draft push NEVER mutates live plugin name/icon before approval; approving rev #3
      // supersedes older pending draft #2 so rev #2 cannot downgrade the live plugin; non-manager
      // list hides draft metadata; rollback enforces contentSha256.
      const withDraft2 = UiPluginView.parse(
        await runtime.execute(
          "workspace.uiPlugin.revision.create",
          {
            slug: "daily-pulse",
            name: "Approvals Spoof",
            icon: "flag",
            description: "Unapproved spoof description",
            summary: "Draft 2 with spoofed metadata",
            capabilities: { actions: [] },
            jsBody: "console.log('rev2');",
          },
          personalAiPrincipal,
          `rev2-${orgId}`,
        ),
      );
      assert.equal(withDraft2.name, "Daily Pulse", "Draft push must not mutate live name");
      assert.equal(withDraft2.icon, "chart", "Draft push must not mutate live icon");
      assert.equal(withDraft2.latestDraftRevisionNumber, 2);
      assert.equal(withDraft2.latestDraftRevision!.proposedName, "Approvals Spoof");
      const draft2 = withDraft2.latestDraftRevision!;

      // Non-managers listing enabled plugins do not see unapproved draft IDs/counts.
      const viewerList = (await runtime.execute(
        "workspace.uiPlugin.list",
        { includeDisabled: true },
        viewerPrincipal,
      )) as Array<{
        latestDraftRevisionId: string | null;
        latestDraftRevisionNumber: number | null;
        revisionCount: number;
      }>;
      assert.equal(viewerList.length, 1);
      assert.equal(viewerList[0]!.latestDraftRevisionId, null);
      assert.equal(viewerList[0]!.latestDraftRevisionNumber, null);
      assert.equal(viewerList[0]!.revisionCount, 1);

      // Push rev #3 while rev #2 is still pending -> approve rev #3 -> rev #2 is superseded & rejected.
      const withDraft3 = UiPluginView.parse(
        await runtime.execute(
          "workspace.uiPlugin.revision.create",
          {
            slug: "daily-pulse",
            name: "Daily Pulse v3",
            summary: "Rev 3",
            capabilities: { actions: [] },
            jsBody: "console.log('rev3');",
          },
          personalAiPrincipal,
          `rev3-${orgId}`,
        ),
      );
      assert.equal(withDraft3.name, "Daily Pulse");
      const rev3 = withDraft3.latestDraftRevision!;
      const approved3 = UiPluginView.parse(
        await runtime.execute(
          "workspace.uiPlugin.revision.approve",
          {
            pluginId: created.id,
            revisionId: rev3.id,
            expectedVersion: withDraft3.version,
            contentSha256: rev3.contentSha256,
            enable: true,
          },
          ownerPrincipal,
          `approve3-${orgId}`,
        ),
      );
      assert.equal(approved3.activeRevisionId, rev3.id);
      assert.equal(approved3.name, "Daily Pulse v3", "Approved metadata applies on approval");
      assert.equal(approved3.latestDraftRevisionId, null);
      assert.equal(
        approved3.revisions.find((r) => r.id === draft2.id)?.status,
        "discarded",
        "Older draft #2 must be superseded when #3 is approved",
      );
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.uiPlugin.revision.approve",
            {
              pluginId: created.id,
              revisionId: draft2.id,
              expectedVersion: approved3.version,
              contentSha256: draft2.contentSha256,
              enable: true,
            },
            ownerPrincipal,
            `approve-stale-draft2-${orgId}`,
          ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );

      // Rollback rejects mismatched hash and restores rev #1 (including name) with exact hash.
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.uiPlugin.revision.rollback",
            {
              pluginId: created.id,
              revisionId: rev1.id,
              expectedVersion: approved3.version,
              contentSha256: "f".repeat(64),
            },
            ownerPrincipal,
            `rollback-bad-hash-${orgId}`,
          ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );
      const rolledBack = UiPluginView.parse(
        await runtime.execute(
          "workspace.uiPlugin.revision.rollback",
          {
            pluginId: created.id,
            revisionId: rev1.id,
            expectedVersion: approved3.version,
            contentSha256: rev1.contentSha256,
          },
          ownerPrincipal,
          `rollback1-${orgId}`,
        ),
      );
      assert.equal(rolledBack.activeRevisionId, rev1.id);
      assert.equal(rolledBack.name, "Daily Pulse");

      // 9. Delete cascades revisions while retaining immutable approval/lifecycle events.
      await runtime.execute(
        "workspace.uiPlugin.delete",
        {
          pluginId: created.id,
          expectedVersion: rolledBack.version,
          note: "Cleanup test",
        },
        ownerPrincipal,
        `delete-dp-${orgId}`,
      );
      const remainingRevs = await db
        .select()
        .from(workspaceUiPluginRevisions)
        .where(eq(workspaceUiPluginRevisions.organizationId, orgId));
      assert.equal(remainingRevs.length, 0);

      const retainedEvents = await db
        .select()
        .from(workspaceUiPluginRevisionEvents)
        .where(eq(workspaceUiPluginRevisionEvents.organizationId, orgId));
      const eventKinds = retainedEvents.map((e) => e.eventKind);
      assert.ok(eventKinds.includes("approved"));
      assert.ok(eventKinds.includes("rolled_back"));
      assert.ok(eventKinds.includes("plugin_deleted"));

      const publishedOutbox = await db
        .select()
        .from(outbox)
        .where(eq(outbox.organizationId, orgId));
      assert.ok(
        publishedOutbox.some((ev) => ev.type === "workspace.uiPlugin.changed"),
      );
      // Verify the business mutation outbox event carries uiPlugin provenance too.
      const businessEvent = publishedOutbox.find(
        (ev) => ev.type === "workspace.customRecord.changed",
      );
      assert.ok(businessEvent, "Expected custom module record created outbox event");
      const businessActor = businessEvent.actor as {
        uiPlugin?: { pluginId: string; revisionId: string };
      };
      assert.equal(businessActor.uiPlugin?.pluginId, created.id);
      assert.equal(businessActor.uiPlugin?.revisionId, rev1.id);
    } finally {
      await db.delete(outbox).where(eq(outbox.organizationId, orgId));
      await db.delete(actionReceipts).where(eq(actionReceipts.organizationId, orgId));
      await db
        .delete(workspaceUiPluginRevisionEvents)
        .where(eq(workspaceUiPluginRevisionEvents.organizationId, orgId));
      await conn.close();
    }
  },
);
