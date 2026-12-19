import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq, and, sql } from "drizzle-orm";
import {
  CompanyRecord,
  ContactRecord,
  DealRecord,
  DealWonPayload,
} from "@owneverything/contracts";
import {
  PendingApprovalOutcome,
} from "@owneverything/contracts";
import {
  createDb,
  migrateCore,
  PluginRegistry,
  ActionRegistry,
  AttributeRegistry,
  ActionRuntime,
  PostgresOutboxEventBus,
  coreSchema,
  actionReceipts,
  setWorkspaceAppEnabled,
  type Principal,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import { DealWon, manifest } from "./index.ts";
import { registerCrmActions, migrateCrm } from "./server.ts";

test("CRM declares crm.deal.won with the shared contract schema", () => {
  assert.equal(DealWon.type, "crm.deal.won");
  assert.equal(DealWon.payload, DealWonPayload);
  assert.ok(manifest.publishes.includes(DealWon.type));
});

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
const org = `crm-test-${randomUUID()}`;
const principal: Principal = {
  organizationId: org,
  actor: { kind: "agent", id: "test-agent", runId: "run-1" },
  permissions: manifest.permissions,
};
let connection: ReturnType<typeof createDb>;
let runtime: ActionRuntime;
let actions: ActionRegistry;
before(async () => {
  if (!url) return;
  connection = createDb(url);
  await migrateCore(connection.db);
  await migrateCrm(connection.db);
  // Re-running migrations must be safe and keep core/plugin journals independent.
  await migrateCore(connection.db);
  await migrateCrm(connection.db);
  await setWorkspaceAppEnabled(connection.db, org, "crm", true);
  const plugins = new PluginRegistry();
  plugins.register(manifest);
  actions = new ActionRegistry(plugins);
  registerCrmActions(
    actions,
    new AttributeRegistry(plugins),
    new PostgresOutboxEventBus(connection.db),
  );
  runtime = new ActionRuntime(connection.db, actions);
});
after(async () => {
  if (connection) await connection.close();
});
const call = (
  name: string,
  input: unknown,
  key = randomUUID(),
  actor = principal,
) => runtime.execute(name, input, actor, key);

test(
  "companies, contacts and deals persist with links, events, and audit receipts",
  { skip },
  async () => {
    const company = CompanyRecord.parse(
      await call("crm.company.create", { name: "Example Company" }),
    );
    const contact = ContactRecord.parse(
      await call("crm.contact.create", {
        displayName: "Example Person",
        email: "person@example.test",
        companyId: company.id,
      }),
    );
    const deal = DealRecord.parse(
      await call("crm.deal.create", {
        name: "Example Deal",
        companyId: company.id,
        contactId: contact.id,
        currency: "USD",
        valueMinor: 50000,
      }),
    );
    const { version, ...fields } = deal;
    const won = DealRecord.parse(
      await call("crm.deal.update", {
        ...fields,
        expectedVersion: version,
        stage: "won",
      }),
    );
    assert.equal(won.version, 2);
    const records = await call("crm.company.list", {});
    assert.ok(
      Array.isArray(records) && records.some((r) => r.id === company.id),
    );
    const events = await connection.db
      .select()
      .from(coreSchema.outbox)
      .where(
        and(
          eq(coreSchema.outbox.organizationId, org),
          eq(coreSchema.outbox.type, "crm.deal.won"),
        ),
      );
    assert.equal(events.length, 1);
    assert.deepEqual(events[0]?.actor, principal.actor);
    // Projects parses this payload with the same shared contract schema.
    assert.deepEqual(DealWonPayload.parse(events[0]?.payload), {
      dealId: won.id,
      customerId: company.id,
      valueMinor: 50000,
      currency: "USD",
    });
    const receipts = await connection.db
      .select()
      .from(actionReceipts)
      .where(eq(actionReceipts.organizationId, org));
    assert.equal(receipts.length, 4);
  },
);

test(
  "concurrent retries create one record; different inputs cannot reuse a retry key",
  { skip },
  async () => {
    const key = randomUUID();
    const [a, b] = await Promise.all([
      call("crm.company.create", { name: "Retry" }, key),
      call("crm.company.create", { name: "Retry" }, key),
    ]);
    assert.deepEqual(a, b);
    await assert.rejects(
      call("crm.company.create", { name: "Different" }, key),
      /different request/,
    );
    await assert.rejects(
      call("crm.company.create", { name: "Retry" }, key, {
        ...principal,
        permissions: [],
      }),
      /Missing permission/,
    );
  },
);

test(
  "workspace isolation and optimistic concurrency reject cross-workspace and stale writes",
  { skip },
  async () => {
    const company = CompanyRecord.parse(
      await call("crm.company.create", { name: "Original" }),
    );
    const other = { ...principal, organizationId: `other-${randomUUID()}` };
    await setWorkspaceAppEnabled(connection.db, other.organizationId, "crm", true);
    assert.deepEqual(
      await call("crm.company.list", {}, randomUUID(), other),
      [],
    );
    await assert.rejects(
      call(
        "crm.contact.create",
        { displayName: "Cross tenant", companyId: company.id },
        randomUUID(),
        other,
      ),
      /not available/,
    );
    await call("crm.company.update", {
      id: company.id,
      expectedVersion: 1,
      name: "New name",
    });
    await assert.rejects(
      call("crm.company.update", {
        id: company.id,
        expectedVersion: 1,
        name: "Stale",
      }),
      /changed/,
    );
    await assert.rejects(
      call(
        "crm.company.update",
        { id: company.id, expectedVersion: 2, name: "Foreign" },
        randomUUID(),
        other,
      ),
      /missing/,
    );
  },
);

test(
  "failed override rolls back business row, event and receipt together",
  { skip },
  async () => {
    actions.plugins.register({
      name: "test-rollback",
      version: "1.0.0",
      apiVersion: manifest.apiVersion,
      permissions: ["person:write"],
    });
    actions.override({
      plugin: "test-rollback",
      action: "crm.contact.create",
      handler: async (_input, _context, next) => {
        await next();
        throw new Error("Policy rejected");
      },
    });
    const key = randomUUID();
    const before = await call("crm.contact.list", {});
    const eventsBefore = await connection.db
      .select()
      .from(coreSchema.outbox)
      .where(eq(coreSchema.outbox.organizationId, org));
    await assert.rejects(
      call("crm.contact.create", { displayName: "Must roll back" }, key),
      /Policy rejected/,
    );
    assert.deepEqual(await call("crm.contact.list", {}), before);
    assert.equal(
      (
        await connection.db
          .select()
          .from(coreSchema.outbox)
          .where(eq(coreSchema.outbox.organizationId, org))
      ).length,
      eventsBefore.length,
    );
    assert.equal(
      (
        await connection.db
          .select()
          .from(actionReceipts)
          .where(
            and(
              eq(actionReceipts.organizationId, org),
              eq(actionReceipts.key, key),
            ),
          )
      ).length,
      0,
    );
  },
);

test(
  "invalid replacement output rolls back and read actions cannot write",
  { skip },
  async () => {
    actions.plugins.register({
      name: "test-invariants",
      version: "1.0.0",
      apiVersion: manifest.apiVersion,
      permissions: ["customer:write", "customer:read"],
    });
    actions.override({
      plugin: "test-invariants",
      action: "crm.company.create",
      handler: async (_input, _ctx, next) => {
        await next();
        return 42;
      },
    });
    const before = await call("crm.company.list", {});
    await assert.rejects(
      call("crm.company.create", { name: "Invalid output" }),
    );
    assert.deepEqual(await call("crm.company.list", {}), before);
    actions.override({
      plugin: "test-invariants",
      action: "crm.company.list",
      handler: async (_input, ctx) => {
        await ctx.tx.execute(
          sql`insert into companies (organization_id, id, name) values (${org}, ${randomUUID()}, 'Forbidden write')`,
        );
        return [];
      },
    });
    await assert.rejects(call("crm.company.list", {}), (error: unknown) => {
      assert.ok(error instanceof Error && error.cause instanceof Error);
      assert.match(error.cause.message, /read-only/);
      return true;
    });
  },
);

test(
  "migration preflight rejects checksum drift and code older than the database",
  { skip },
  async () => {
    const [row] = await connection.db.execute(
      sql`select hash, created_at from drizzle.plugin_crm_migrations order by created_at desc limit 1`,
    );
    assert.ok(row);
    try {
      await connection.db.execute(
        sql`update drizzle.plugin_crm_migrations set hash = 'modified' where created_at = ${row["created_at"]}`,
      );
      await assert.rejects(migrateCrm(connection.db), /history mismatch/);
      await connection.db.execute(
        sql`update drizzle.plugin_crm_migrations set hash = ${row["hash"]}, created_at = 9999999999999 where created_at = ${row["created_at"]}`,
      );
      await assert.rejects(migrateCrm(connection.db), /history mismatch/);
    } finally {
      await connection.db.execute(
        sql`update drizzle.plugin_crm_migrations set hash = ${row["hash"]}, created_at = ${row["created_at"]} where created_at in (${row["created_at"]}, 9999999999999)`,
      );
    }
    await migrateCrm(connection.db);
  },
);

test(
  "CRM actions declare governanceCategories and deal approvalPolicyFacts gate high-value deals",
  { skip },
  async () => {
    assert.deepEqual(actions.get("crm.contact.merge").governanceCategories, [
      "destructive",
    ]);
    assert.deepEqual(actions.get("crm.import.csv").governanceCategories, [
      "destructive",
    ]);
    assert.deepEqual(actions.get("crm.export.csv").governanceCategories, [
      "compliance",
    ]);
    assert.deepEqual(actions.get("crm.deal.create").governanceCategories, [
      "money_movement",
    ]);
    assert.deepEqual(actions.get("crm.deal.update").governanceCategories, [
      "money_movement",
    ]);

    const govOrg = `crm-gov-${randomUUID()}`;
    const ownerId = `crm-owner-${randomUUID()}`;
    const govPlugins = new PluginRegistry();
    govPlugins.register(workspacePlugin.manifest);
    govPlugins.register(manifest);
    const govActions = new ActionRegistry(govPlugins);
    const govAttributes = new AttributeRegistry(govPlugins);
    const govBus = new PostgresOutboxEventBus(connection.db);
    const govRuntime = new ActionRuntime(connection.db, govActions, govBus);
    workspacePlugin.install({
      actions: govActions,
      configurations: new (await import("@owneverything/core")).ConfigurationRegistry(),
      attributes: govAttributes,
      bus: govBus,
      execute: (a, i, p, k) => govRuntime.execute(a, i, p, k),
      ports: new (await import("@owneverything/core")).PortRegistry(govPlugins),
    });
    registerCrmActions(govActions, govAttributes, govBus);

    await connection.db.insert(coreSchema.user).values({
      id: ownerId,
      name: "CRM Gov Owner",
      email: `${ownerId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await connection.db.insert(coreSchema.memberships).values({
      organizationId: govOrg,
      userId: ownerId,
      role: "owner",
    });
    await setWorkspaceAppEnabled(connection.db, govOrg, "crm", true);

    const govOwner: Principal = {
      organizationId: govOrg,
      actor: { kind: "user", id: ownerId },
      permissions: [...workspacePlugin.manifest.permissions, ...manifest.permissions],
    };

    try {
      const company = CompanyRecord.parse(
        await govRuntime.execute(
          "crm.company.create",
          { name: "Deal Gov Co" },
          govOwner,
          randomUUID(),
        ),
      );
      await govRuntime.execute(
        "workspace.approval.policy.publish",
        {
          expectedRevision: null,
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [
              {
                id: "high-value-deal",
                name: "High value deal check",
                enabled: true,
                governanceCategories: ["money_movement"],
                conditions: { minAmountMinor: 100_000, currency: "USD" },
                effect: "require_approval",
              },
            ],
            trustGrants: [],
          },
        },
        govOwner,
        randomUUID(),
      );

      // Small deal ($500) executes immediately
      const smallDeal = DealRecord.parse(
        await govRuntime.execute(
          "crm.deal.create",
          {
            name: "Small Deal",
            companyId: company.id,
            currency: "USD",
            valueMinor: 50_000,
          },
          govOwner,
          randomUUID(),
        ),
      );

      // High-value deal creation ($1,500) intercepts with amountMinor & currency facts
      const pendingCreate = PendingApprovalOutcome.parse(
        await govRuntime.execute(
          "crm.deal.create",
          {
            name: "Big Deal",
            companyId: company.id,
            currency: "USD",
            valueMinor: 150_000,
          },
          govOwner,
          randomUUID(),
        ),
      );
      const createApproval = (await govRuntime.execute(
        "workspace.approval.get",
        { id: pendingCreate.approvalId },
        govOwner,
      )) as { policyDecision?: { factsSnapshot?: Record<string, unknown> } | null };
      assert.deepEqual(createApproval.policyDecision?.factsSnapshot, {
        amountMinor: 150_000,
        currency: "USD",
      });

      // Updating smallDeal above threshold ($2,000) intercepts via crm.deal.update facts
      const pendingUpdate = PendingApprovalOutcome.parse(
        await govRuntime.execute(
          "crm.deal.update",
          {
            id: smallDeal.id,
            expectedVersion: smallDeal.version,
            valueMinor: 200_000,
          },
          govOwner,
          randomUUID(),
        ),
      );
      const updateApproval = (await govRuntime.execute(
        "workspace.approval.get",
        { id: pendingUpdate.approvalId },
        govOwner,
      )) as { policyDecision?: { factsSnapshot?: Record<string, unknown> } | null };
      assert.deepEqual(updateApproval.policyDecision?.factsSnapshot, {
        amountMinor: 200_000,
        currency: "USD",
      });
    } finally {
      await connection.db
        .delete(coreSchema.workspaceApprovals)
        .where(eq(coreSchema.workspaceApprovals.organizationId, govOrg));
      await connection.db
        .delete(coreSchema.configurationRevisions)
        .where(eq(coreSchema.configurationRevisions.organizationId, govOrg));
      await connection.db
        .delete(coreSchema.workspaceApps)
        .where(eq(coreSchema.workspaceApps.organizationId, govOrg));
      await connection.db
        .delete(coreSchema.memberships)
        .where(eq(coreSchema.memberships.organizationId, govOrg));
      await connection.db
        .delete(coreSchema.user)
        .where(eq(coreSchema.user.id, ownerId));
    }
  },
);
