import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AutomationPreview,
  AutomationRun,
  AutomationsState,
  ConfigurationRevision,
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
