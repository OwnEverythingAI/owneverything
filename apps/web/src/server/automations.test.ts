import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AutomationActionSearch,
  AutomationEventList,
  AutomationList,
  AutomationPreview,
  AutomationRun,
  AutomationsState,
  ConfigurationRevision,
  DeletedAutomation,
  PublishedAutomation,
  defineEvent,
  type Actor,
  type AutomationDraft,
} from "@owneverything/contracts";
import {
  ActionError,
  actionReceipts,
  coreSchema,
  requireWorkspaceMember,
  type ActionContext,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { memberships } from "@owneverything/core/auth";
import { corePlugins } from "@owneverything/host/server";
import {
  automationRetryKey,
  createAutomationsPlugin,
} from "@owneverything/mod-automations/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  drainEvents,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";

const Happened = defineEvent(
  "demo.thing.happened",
  z.strictObject({
    status: z.string(),
    amount: z.number().int(),
  }),
);
const rolePermissions = {
  owner: ["demo:write", "automations:read", "configuration:publish"],
  editor: ["automations:read"],
  viewer: [],
};
const calls: { input: unknown; actor: Actor; organizationId: string }[] = [];

/** A small plugin: one typed event and one member-authorized action. */
function demoPlugin(options: { withAction: boolean }): ServerPlugin {
  const actions = ["demo.thing.emit", ...(options.withAction ? ["demo.note.create"] : [])];
  return {
    manifest: {
      name: "demo",
      version: "1.0.0",
      apiVersion: "^0.5.0",
      entities: [],
      permissions: ["demo:write"],
      publishes: [Happened.type],
      subscribes: [],
      actions,
    },
    install({ actions: registry, bus }) {
      const emit = async (
        payload: z.infer<typeof Happened.payload>,
        ctx: ActionContext,
      ) =>
        bus.publish(
          {
            id: randomUUID(),
            type: Happened.type,
            organizationId: ctx.organizationId,
            aggregateId: randomUUID(),
            occurredAt: new Date().toISOString(),
            actor: ctx.actor,
            payload,
          },
          { tx: ctx.tx },
        );
      registry.register("demo", {
        name: "demo.thing.emit",
        description: "Publish a demo event",
        permission: "demo:write",
        mutation: true,
        input: Happened.payload,
        output: z.object({ ok: z.literal(true) }),
        handler: async (input, ctx) => {
          await emit(input, ctx);
          return { ok: true as const };
        },
      });
      if (options.withAction)
        registry.register("demo", {
          name: "demo.note.create",
          description: "Record a note",
          permission: "demo:write",
          mutation: true,
          input: z.strictObject({
            title: z.string().min(1),
            amount: z.number().int().default(0),
          }),
          output: z.object({ ok: z.literal(true) }),
          authorize: async (_, ctx) => void (await requireWorkspaceMember(ctx)),
          handler: async (input, ctx) => {
            if (input.title === "conflict")
              throw new ActionError("CONFLICT", "Demo conflict");
            calls.push({ input, actor: ctx.actor, organizationId: ctx.organizationId });
            // Its own event must not trigger another automation (no chaining).
            await emit({ status: "won", amount: 999 }, ctx);
            return { ok: true as const };
          },
        });
    },
  };
}
const automations = createAutomationsPlugin({ rolePermissions, events: [Happened] });
const plugins = [...corePlugins, demoPlugin({ withAction: true }), automations];
const reduced = [...corePlugins, demoPlugin({ withAction: false }), automations];

const rule = (overrides: Partial<AutomationDraft> = {}): AutomationDraft => ({
  id: randomUUID(),
  name: "Note big wins",
  enabled: true,
  event: Happened.type,
  conditions: [
    { field: "status", operator: "equals", value: "won" },
    { field: "amount", operator: "greaterThan", value: 100 },
  ],
  action: "demo.note.create",
  input: [
    { property: "title", value: "Big win" },
    { property: "amount", field: "amount" },
  ],
  ...overrides,
});

test(
  "typed automations: validation, authority, execution, retries, revocation, revert, preflight and isolation",
  skipWithoutDatabase(),
  async () => {
    const fixture = await createTestPlatform({
      plugins,
      enableApps: ["automations"],
    });
    const { platform: p, organizationId: org } = fixture;
    const otherOrg = randomUUID();
    await enableApps(p, otherOrg, ["automations"]);
    try {
      const owner = await createMember(p, org, "owner", { rolePermissions });
      const second = await createMember(p, org, "owner", { rolePermissions });
      const editor = await createMember(p, org, "editor", { rolePermissions });
      const outsider = await createMember(p, otherOrg, "owner", { rolePermissions });
      const asOwner = call(p, owner.principal);
      const state = async (principal = owner.principal) =>
        AutomationsState.parse(
          await call(p, principal)("automations.configuration.get", {}),
        );
      const publish = async (
        list: AutomationDraft[],
        principal = owner.principal,
      ) =>
        ConfigurationRevision.parse(
          await call(p, principal)("automations.configuration.publish", {
            content: { automations: list },
            expectedRevision:
              (await state(principal)).current?.revision ?? null,
          }),
        );
      const runs = async (principal = owner.principal) =>
        z.array(AutomationRun).parse(
          await call(p, principal)("automations.run.list", {}),
        );

      // Preview reports what resolves; invalid references never publish.
      const preview = AutomationPreview.parse(
        await asOwner("automations.configuration.preview", {
          automations: [
            rule({
              event: "demo.missing",
              action: "demo.nothing",
              input: [{ property: "title", field: "nope" }],
            }),
          ],
        }),
      );
      assert.equal(preview.valid, false);
      assert.equal(preview.automations[0]!.event.resolved, false);
      assert.equal(preview.automations[0]!.action.resolved, false);
      for (const bad of [
        rule({ event: "demo.missing" }),
        rule({ action: "automations.configuration.publish" }),
        rule({ input: [{ property: "title", field: "missing" }] }),
        rule({ input: [{ property: "amount", field: "amount" }] }),
        rule({ conditions: [{ field: "status", operator: "greaterThan", value: 3 }] }),
      ])
        await expectActionError(publish([bad]), "INVALID_INPUT");
      // Only people with publication authority; agents and services never publish.
      await expectActionError(
        call(p, editor.principal)("automations.configuration.publish", {
          content: { automations: [rule()] },
          expectedRevision: null,
        }),
        "FORBIDDEN",
      );
      for (const principal of [
        agentPrincipal(org, rolePermissions.owner),
        servicePrincipal(org, rolePermissions.owner),
      ])
        await expectActionError(
          call(p, principal)("automations.configuration.publish", {
            content: { automations: [rule()] },
            expectedRevision: null,
          }),
          "FORBIDDEN",
        );

      // A valid rule runs once for a matching event, as the responsible member.
      const big = rule();
      const first = await publish([big]);
      assert.equal(
        (await state()).content.automations[0]!.responsibleMemberId,
        owner.userId,
      );
      await asOwner("demo.thing.emit", { status: "won", amount: 500 });
      await asOwner("demo.thing.emit", { status: "won", amount: 50 });
      await asOwner("demo.thing.emit", { status: "lost", amount: 500 });
      await call(p, outsider.principal)("demo.thing.emit", { status: "won", amount: 500 });
      await drainEvents(p);
      const mine = () => calls.filter((c) => c.organizationId === org);
      assert.equal(mine().length, 1, "only the matching event runs; no chaining");
      assert.deepEqual(mine()[0]!.input, { title: "Big win", amount: 500 });
      assert.deepEqual(mine()[0]!.actor, {
        kind: "user",
        id: owner.userId,
        automation: { id: big.id, revisionId: first.id },
      });
      assert.equal(calls.filter((c) => c.organizationId === otherOrg).length, 0);
      const [succeeded] = await runs();
      assert.equal(succeeded?.outcome, "succeeded");
      assert.equal(succeeded?.automationId, big.id);
      assert.equal(succeeded?.responsibleMemberId, owner.userId);
      const [receipt] = await p.db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, org),
            eq(
              actionReceipts.key,
              automationRetryKey(big.id, first.id, succeeded!.eventId),
            ),
          ),
        );
      assert.equal(receipt?.action, "demo.note.create");
      assert.deepEqual(receipt?.actor, mine()[0]!.actor);
      const stats = (await state()).stats.find((s) => s.automationId === big.id);
      assert.equal(stats?.runs, 1);

      // Redelivery reuses the retry key, even if the run row is gone.
      await p.db.execute(
        sql`delete from automation_runs where organization_id = ${org}`,
      );
      await p.db
        .update(coreSchema.outbox)
        .set({ deliveredAt: null })
        .where(eq(coreSchema.outbox.id, succeeded!.eventId));
      await drainEvents(p);
      assert.equal(mine().length, 1, "redelivery does not duplicate the effect");
      assert.equal((await runs())[0]?.outcome, "succeeded");

      // Deterministic action failures are recorded, not retried.
      await publish([big, rule({ name: "Conflicts", input: [{ property: "title", value: "conflict" }] })]);
      await asOwner("demo.thing.emit", { status: "won", amount: 101 });
      await drainEvents(p);
      assert.equal(mine().length, 2);
      const failed = (await runs()).find((r) => r.outcome === "failed");
      assert.match(failed?.error ?? "", /CONFLICT: Demo conflict/);
      assert.equal((await p.events.inspect()).failures.filter((f) => f.organizationId === org).length, 0);

      // Disabled rules skip without a run.
      const before = (await runs()).length;
      await publish([{ ...big, enabled: false }]);
      assert.equal(
        (await state()).content.automations[0]!.responsibleMemberId,
        owner.userId,
        "disabling keeps the responsible member",
      );
      await asOwner("demo.thing.emit", { status: "won", amount: 700 });
      await drainEvents(p);
      assert.equal(mine().length, 2);
      assert.equal((await runs()).length, before);

      // A rule enabled by another owner becomes that person's responsibility;
      // revoking their access disables execution with a recorded failure.
      await publish([{ ...big, enabled: true }], second.principal);
      assert.equal(
        (await state()).content.automations[0]!.responsibleMemberId,
        second.userId,
      );
      await p.db
        .delete(memberships)
        .where(and(eq(memberships.organizationId, org), eq(memberships.userId, second.userId)));
      await asOwner("demo.thing.emit", { status: "won", amount: 800 });
      await drainEvents(p);
      assert.equal(mine().length, 2, "revoked member's automation does not run");
      const revoked = (await runs())[0];
      assert.equal(revoked?.outcome, "failed");
      assert.match(revoked?.error ?? "", /no longer has workspace access/);

      // Tenant isolation: another workspace sees none of this.
      const theirs = await state(outsider.principal);
      assert.equal(theirs.current, null);
      assert.deepEqual(theirs.content.automations, []);
      assert.deepEqual(await runs(outsider.principal), []);

      // Revert and preflight in a composition that no longer has the action.
      const reducedPlatform = (await createTestPlatform({ plugins: reduced, organizationId: org, enableApps: ["automations"] })).platform;
      try {
        await assert.rejects(
          reducedPlatform.configurations.plan(
            reducedPlatform.db,
            reduced.map((plugin) => plugin.manifest.name),
          ),
          /demo\.note\.create is not available/,
        );
        const asOwnerReduced = call(reducedPlatform, owner.principal);
        const current = await state();
        const emptied = ConfigurationRevision.parse(
          await asOwnerReduced("automations.configuration.publish", {
            content: { automations: [] },
            expectedRevision: current.current!.revision,
          }),
        );
        await expectActionError(
          asOwnerReduced("automations.configuration.revert", {
            revisionId: first.id,
            expectedRevision: emptied.revision,
          }),
          "INVALID_INPUT",
          /not compatible/,
        );
      } finally {
        await reducedPlatform.close();
      }
      // The full composition can revert to the first revision.
      const reverted = ConfigurationRevision.parse(
        await asOwner("automations.configuration.revert", {
          revisionId: first.id,
          expectedRevision: (await state()).current!.revision,
        }),
      );
      assert.equal(
        (await state()).content.automations[0]!.responsibleMemberId,
        owner.userId,
      );
      assert.notEqual(reverted.id, first.id);
      await p.configurations.plan(p.db, plugins.map((plugin) => plugin.manifest.name));
    } finally {
      // Preflight reads every workspace, so leave no revisions naming the demo plugin.
      await p.db
        .delete(coreSchema.configurationRevisions)
        .where(inArray(coreSchema.configurationRevisions.organizationId, [org, otherOrg]));
      await fixture.close();
    }
  },
);

test(
  "one automation at a time: a member's AI client publishes, changes and removes a rule, and the member is told",
  skipWithoutDatabase(),
  async () => {
    const fixture = await createTestPlatform({
      plugins,
      enableApps: ["automations"],
    });
    const { platform: p, organizationId: org } = fixture;
    try {
      const owner = await createMember(p, org, "owner", { rolePermissions });
      const editor = await createMember(p, org, "editor", { rolePermissions });
      const asOwner = call(p, owner.principal);
      // The owner acting through a Personal AI Connection (ADR 0062).
      const ai: Principal = {
        ...owner.principal,
        actor: {
          kind: "user",
          id: owner.userId,
          personalAi: { tokenId: randomUUID(), name: "Desk client", authMethod: "token" },
        },
      };
      const asAi = call(p, ai);
      const list = async (principal = ai) =>
        AutomationList.parse(
          await call(p, principal)("automations.automation.list", {}),
        );
      const notices = () =>
        p.db
          .select({
            kind: coreSchema.workspaceNotifications.kind,
            title: coreSchema.workspaceNotifications.title,
            summary: coreSchema.workspaceNotifications.summary,
            recipientId: coreSchema.workspaceNotifications.recipientId,
            recordModule: coreSchema.workspaceNotifications.recordModule,
            recordType: coreSchema.workspaceNotifications.recordType,
            recordId: coreSchema.workspaceNotifications.recordId,
            actor: coreSchema.workspaceNotifications.actor,
          })
          .from(coreSchema.workspaceNotifications)
          .where(
            and(
              eq(coreSchema.workspaceNotifications.organizationId, org),
              eq(coreSchema.workspaceNotifications.source, "automations"),
            ),
          )
          .orderBy(coreSchema.workspaceNotifications.createdAt);

      // What a client reads to build a rule is small and specific.
      const offered = AutomationEventList.parse(await asAi("automations.event.list", {}));
      assert.deepEqual(
        offered.events.find((e) => e.type === Happened.type)?.fields.map((f) => f.name),
        ["amount", "status"],
      );
      const found = AutomationActionSearch.parse(
        await asAi("automations.action.search", { query: "record note" }),
      );
      assert.equal(found.actions[0]?.name, "demo.note.create");
      assert.equal(found.total, found.actions.length);
      assert.deepEqual(
        found.actions[0]?.properties.filter((p) => p.required).map((p) => p.name),
        ["title"],
      );
      assert.deepEqual(await list(), { revision: null, automations: [] });

      // The editor's whole-list shapes stay in the browser.
      for (const [name, input] of [
        ["automations.catalog", {}],
        ["automations.configuration.get", {}],
        ["automations.configuration.preview", { automations: [] }],
        [
          "automations.configuration.publish",
          { content: { automations: [] }, expectedRevision: null },
        ],
      ] as const)
        await expectActionError(
          asAi(name, input),
          "FORBIDDEN",
          /cannot be called through a Personal AI Connection/,
        );

      // An invalid rule is refused with every problem named, and nothing is published.
      await expectActionError(
        asAi("automations.automation.create", {
          name: "Bad",
          event: Happened.type,
          conditions: [{ field: "nope", operator: "equals", value: 1 }],
          action: "demo.note.create",
          input: [{ property: "amount", field: "amount" }],
        }),
        "INVALID_INPUT",
        /has no field nope.*Required input title is not mapped/,
      );
      assert.equal((await list()).revision, null);

      // A valid one is published as the member, enabled unless asked otherwise.
      const key = randomUUID();
      const input = {
        name: "Note big wins",
        event: Happened.type,
        conditions: [{ field: "amount", operator: "greaterThan", value: 100 }],
        action: "demo.note.create",
        input: [
          { property: "title", value: "Big win" },
          { property: "amount", field: "amount" },
        ],
      };
      const created = PublishedAutomation.parse(
        await asAi("automations.automation.create", input, key),
      );
      assert.equal(created.revision, 1);
      assert.equal(created.automation.enabled, true);
      assert.equal(created.automation.responsibleMemberId, owner.userId);
      // A retry with the same key returns the same rule and publishes nothing more.
      assert.deepEqual(
        PublishedAutomation.parse(
          await asAi("automations.automation.create", input, key),
        ),
        created,
      );
      const id = created.automation.id;
      const [listed] = (await list()).automations;
      assert.equal((await list()).revision, 1);
      assert.equal(listed?.id, id);
      assert.equal(listed?.responsibleMemberName, "Test owner");
      assert.deepEqual(
        [listed?.runs, listed?.failures, listed?.lastError],
        [0, 0, null],
      );

      // It runs like any published rule, as the member.
      const before = calls.length;
      await asOwner("demo.thing.emit", { status: "won", amount: 500 });
      await drainEvents(p);
      const ran = calls.slice(before).filter((c) => c.organizationId === org);
      assert.equal(ran.length, 1);
      assert.deepEqual(ran[0]!.input, { title: "Big win", amount: 500 });
      assert.equal((await list()).automations[0]?.runs, 1);

      // A change names the revision the caller read, and only what it sends changes.
      await expectActionError(
        asAi("automations.automation.update", { id, expectedRevision: 7, enabled: false }),
        "CONFLICT",
        /automations\.automation\.list/,
      );
      await expectActionError(
        asAi("automations.automation.update", {
          id: randomUUID(),
          expectedRevision: 1,
          enabled: false,
        }),
        "NOT_FOUND",
      );
      const paused = PublishedAutomation.parse(
        await asAi("automations.automation.update", {
          id,
          expectedRevision: 1,
          enabled: false,
        }),
      );
      assert.equal(paused.revision, 2);
      assert.deepEqual(paused.automation, { ...created.automation, enabled: false });
      const renamed = PublishedAutomation.parse(
        await asAi("automations.automation.update", {
          id,
          expectedRevision: 2,
          name: "Note wins over 100",
          enabled: true,
        }),
      );
      assert.deepEqual(renamed.automation, {
        ...created.automation,
        name: "Note wins over 100",
      });
      // A change that breaks the rule is refused and the published rule stands.
      await expectActionError(
        asAi("automations.automation.update", {
          id,
          expectedRevision: 3,
          action: "demo.missing",
        }),
        "INVALID_INPUT",
        /demo\.missing is not available/,
      );
      assert.equal((await list()).revision, 3);

      // Removal publishes a revision without it.
      const removed = DeletedAutomation.parse(
        await asAi("automations.automation.delete", { id, expectedRevision: 3 }),
      );
      assert.equal(removed.revision, 4);
      assert.deepEqual(await list(), { revision: 4, automations: [] });

      // Each publication through the connection told the member, naming the client.
      assert.deepEqual(
        (await notices()).map((n) => [n.kind, n.title, n.recipientId]),
        [
          ["automation.published", "Desk client published an automation", owner.userId],
          ["automation.changed", "Desk client changed an automation", owner.userId],
          ["automation.changed", "Desk client changed an automation", owner.userId],
          ["automation.removed", "Desk client removed an automation", owner.userId],
        ],
      );
      assert.match((await notices())[0]!.summary ?? "", /“Note big wins” runs with your permissions/);
      const [first] = await notices();
      assert.deepEqual(
        [first!.recordModule, first!.recordType, first!.recordId],
        ["automations", "automation", id],
      );
      // The audit copy names the connection that acted.
      assert.deepEqual(first!.actor, ai.actor);

      // The same action from the browser needs no notice: the member is there.
      const inBrowser = PublishedAutomation.parse(
        await asOwner("automations.automation.create", { ...input, enabled: false }),
      );
      assert.equal(inBrowser.automation.enabled, false);
      assert.equal((await notices()).length, 4);

      // Publication authority is unchanged: no permission, no agent, no service.
      await expectActionError(
        call(p, editor.principal)("automations.automation.create", input),
        "FORBIDDEN",
      );
      for (const principal of [
        agentPrincipal(org, rolePermissions.owner),
        servicePrincipal(org, rolePermissions.owner),
      ])
        await expectActionError(
          call(p, principal)("automations.automation.create", input),
          "FORBIDDEN",
        );
      // A member without publication authority still reads the list.
      assert.equal((await list(editor.principal)).automations.length, 1);
    } finally {
      await p.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, org));
      await fixture.close();
    }
  },
);
