import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AgentIdentity,
  BatchApproveWorkspaceApprovalsResult,
  ClaimApprovalCheckpointResumeResult,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  RequestApprovalCheckpointResult,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceApprovalPendingCount,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  AttributeRegistry,
  type Principal,
  resolveAutonomyDecision,
} from "../actions/registry.ts";
import { ActionRuntime } from "../actions/runtime.ts";
import { setMembership } from "../auth/admin.ts";
import { user } from "../auth/schema.ts";
import { ConfigurationRegistry } from "../configuration/registry.ts";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import { actionFailures, actionReceipts, companies } from "../db/records.ts";
import { outbox } from "../db/schema.ts";
import { InMemoryEventBus } from "../events/in-memory.ts";
import { PostgresOutboxEventBus } from "../events/postgres-outbox.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { PortRegistry } from "../plugins/ports.ts";
import type { ServerPlugin } from "../plugins/server.ts";
import { workspaceApprovals } from "./approval-schema.ts";
import {
  APPROVAL_CHECKPOINT,
  APPROVAL_MANAGE,
  APPROVAL_READ,
  RUNNER_STEP_CHECKPOINT_ACTION,
} from "./approvals.ts";
import { workspaceManifest } from "./manifest.ts";
import { workspacePlugin } from "./plugin.ts";

test("ActionRegistry riskTier defaults and resolveAutonomyDecision precedence", () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:read", "sample:write"],
    publishes: [],
    subscribes: [],
    actions: ["sample.read", "sample.write", "sample.ext"],
  });
  const actions = new ActionRegistry(plugins);
  actions.register("sample", {
    name: "sample.read",
    description: "Read",
    permission: "sample:read",
    mutation: false,
    input: z.strictObject({}),
    output: z.strictObject({}),
    handler: async () => ({}),
  });
  actions.register("sample", {
    name: "sample.write",
    description: "Write",
    permission: "sample:write",
    mutation: true,
    input: z.strictObject({}),
    output: z.strictObject({}),
    handler: async () => ({}),
  });
  actions.register("sample", {
    name: "sample.ext",
    description: "External",
    permission: "sample:write",
    mutation: true,
    riskTier: "external_effect",
    agentInvocable: true,
    input: z.strictObject({}),
    output: z.strictObject({}),
    handler: async () => ({}),
  });

  const described = actions.describe();
  assert.equal(described.find((a) => a.name === "sample.read")?.riskTier, "read");
  assert.equal(described.find((a) => a.name === "sample.read")?.plugin, "sample");
  assert.equal(described.find((a) => a.name === "sample.write")?.riskTier, "internal_write");
  assert.equal(described.find((a) => a.name === "sample.ext")?.riskTier, "external_effect");

  assert.equal(
    resolveAutonomyDecision(DEFAULT_AGENT_AUTONOMY_POLICY, {
      name: "sample.read",
      riskTier: "read",
    }),
    "auto",
  );
  assert.equal(
    resolveAutonomyDecision(DEFAULT_AGENT_AUTONOMY_POLICY, {
      name: "sample.write",
      riskTier: "internal_write",
    }),
    "auto",
  );
  assert.equal(
    resolveAutonomyDecision(DEFAULT_AGENT_AUTONOMY_POLICY, {
      name: "sample.ext",
      riskTier: "external_effect",
    }),
    "approve",
  );
  assert.equal(
    resolveAutonomyDecision(DEFAULT_AGENT_AUTONOMY_POLICY, {
      name: "workspace.agent.register",
      riskTier: "admin",
    }),
    "deny",
  );
  assert.equal(
    resolveAutonomyDecision(
      {
        ...DEFAULT_AGENT_AUTONOMY_POLICY,
        actionOverrides: { "sample.ext": "auto", "sample.read": "approve" },
      },
      { name: "sample.ext", riskTier: "external_effect" },
    ),
    "auto",
  );
  assert.equal(
    resolveAutonomyDecision(
      {
        ...DEFAULT_AGENT_AUTONOMY_POLICY,
        actionOverrides: { "sample.read": "approve" },
      },
      { name: "sample.read", riskTier: "read" },
    ),
    "approve",
  );
});

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
let db: Db;
let close: (() => Promise<void>) | undefined;

before(async () => {
  if (!url) return;
  ({ db, close } = createDb(url));
  await migrateCore(db);
});
after(async () => {
  await close?.();
});

function buildPlatform() {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db);
  const runtime = new ActionRuntime(db, actions, bus);

  const testMod: ServerPlugin = {
    manifest: {
      name: "testmod",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: ["customer"],
      permissions: ["customer:read", "customer:write", "testmod:admin"],
      publishes: ["testmod.sent"],
      subscribes: [],
      actions: [
        "testmod.company.internal",
        "testmod.company.external",
        "testmod.company.admin",
        "testmod.company.read",
      ],
    },
    install({ actions: reg, bus: modBus }) {
      reg.register("testmod", {
        name: "testmod.company.internal",
        description: "Internal company create",
        permission: "customer:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: z.strictObject({ name: z.string().min(1).max(80) }),
        output: z.strictObject({ id: z.uuid(), name: z.string() }),
        touches: (_, out) => [{ module: "crm", type: "company", id: out.id }],
        handler: async (input, ctx) => {
          const id = randomUUID();
          await ctx.tx.insert(companies).values({
            organizationId: ctx.organizationId,
            id,
            name: input.name,
          });
          return { id, name: input.name };
        },
      });
      reg.register("testmod", {
        name: "testmod.company.external",
        description: "External company dispatch",
        permission: "customer:write",
        mutation: true,
        riskTier: "external_effect",
        agentInvocable: true,
        editableApprovalFields: ["name"],
        input: z.strictObject({
          name: z.string().min(1).max(80),
          failOnExec: z.boolean().default(false),
        }),
        output: z.strictObject({ id: z.uuid(), name: z.string() }),
        touches: (_, out) => [{ module: "crm", type: "company", id: out.id }],
        validate: (input) => {
          if (input.name === "INVALID_CROSS_FIELD") {
            throw new ActionError("INVALID_INPUT", "Rejected by validate hook");
          }
        },
        authorize: async (input) => {
          if (input.name === "FORBIDDEN_TARGET") {
            throw new ActionError("FORBIDDEN", "Rejected by authorize hook");
          }
        },
        handler: async (input, ctx) => {
          if (input.failOnExec) {
            throw new ActionError("CONFLICT", "Target state changed before execution");
          }
          const id = randomUUID();
          await ctx.tx.insert(companies).values({
            organizationId: ctx.organizationId,
            id,
            name: input.name,
          });
          await modBus.publish(
            {
              id: randomUUID(),
              type: "testmod.sent",
              aggregateId: id,
              organizationId: ctx.organizationId,
              actor: ctx.actor,
              occurredAt: new Date().toISOString(),
              payload: { id },
            },
            { tx: ctx.tx },
          );
          return { id, name: input.name };
        },
      });
      reg.register("testmod", {
        name: "testmod.company.admin",
        description: "Admin-tier company op",
        permission: "testmod:admin",
        mutation: true,
        riskTier: "admin",
        agentInvocable: true,
        input: z.strictObject({ name: z.string().min(1) }),
        output: z.strictObject({ ok: z.literal(true) }),
        handler: async () => ({ ok: true as const }),
      });
      reg.register("testmod", {
        name: "testmod.company.read",
        description: "Read company count",
        permission: "customer:read",
        mutation: false,
        riskTier: "read",
        input: z.strictObject({ filter: z.string().optional() }),
        output: z.strictObject({ count: z.number().int() }),
        handler: async (_, ctx) => {
          const rows = await ctx.tx
            .select({ id: companies.id })
            .from(companies)
            .where(eq(companies.organizationId, ctx.organizationId));
          return { count: rows.length };
        },
      });
    },
  };

  for (const plugin of [workspacePlugin, testMod]) {
    plugins.register(plugin.manifest);
    plugin.install({
      configurations: new ConfigurationRegistry(),
      actions,
      attributes: new AttributeRegistry(plugins),
      bus,
      execute: runtime.execute.bind(runtime),
      ports: new PortRegistry(plugins),
    });
  }
  return { actions, runtime };
}

async function seedMember(
  organizationId: string,
  role: "owner" | "editor" | "viewer",
  permissions: readonly string[],
): Promise<Principal> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(user).values({
    id,
    name: `User ${role}`,
    email: `${id}@example.test`,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(db, organizationId, id, role);
  return { organizationId, actor: { kind: "user", id }, permissions };
}

test(
  "ActionRuntime interception, validation/auth ordering, idempotency, atomic approve/reject/batchApprove, and policy actions",
  { skip },
  async () => {
    const { runtime } = buildPlatform();
    const organizationId = randomUUID();
    const owner = await seedMember(organizationId, "owner", [
      "agent:manage",
      "customer:read",
      "customer:write",
      "testmod:admin",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const restrictedOwner = await seedMember(organizationId, "owner", [
      APPROVAL_READ,
      APPROVAL_MANAGE,
      "customer:read",
      // Missing customer:write!
    ]);
    const editor = await seedMember(organizationId, "editor", [
      "customer:read",
      "customer:write",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);

    const agentId = `agent:tester-${randomUUID().slice(0, 8)}`;
    const registered = AgentIdentity.parse(
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Approvals tester",
          description: "Tests risk tiers",
          responsibleUserId: owner.actor.id,
        },
        owner,
        randomUUID(),
      ),
    );
    assert.deepEqual(registered.autonomyPolicy, DEFAULT_AGENT_AUTONOMY_POLICY);

    const agent: Principal = {
      organizationId,
      actor: { kind: "agent", id: agentId, runId: "run-99" },
      permissions: ["customer:read", "customer:write", "testmod:admin"],
      approvalReason: "Needs customer send review",
    };

    // 1. deny-tier throws FORBIDDEN and records action_failures without creating approval.
    const denyKey = randomUUID();
    await assert.rejects(
      runtime.execute("testmod.company.admin", { name: "Nope" }, agent, denyKey),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
    const failures = await db
      .select()
      .from(actionFailures)
      .where(eq(actionFailures.organizationId, organizationId));
    assert.equal(failures.length, 1);
    assert.equal(failures[0]!.outcome, "FORBIDDEN");

    // 2. validate and authorize run BEFORE approve interception (no approval spam).
    await assert.rejects(
      runtime.execute(
        "testmod.company.external",
        { name: "INVALID_CROSS_FIELD" },
        agent,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );
    await assert.rejects(
      runtime.execute(
        "testmod.company.external",
        { name: "FORBIDDEN_TARGET" },
        agent,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
    assert.equal(
      (
        await db
          .select()
          .from(workspaceApprovals)
          .where(eq(workspaceApprovals.organizationId, organizationId))
      ).length,
      0,
    );

    // 3. internal_write (auto) executes immediately.
    await runtime.execute(
      "testmod.company.internal",
      { name: "Auto Internal Co" },
      agent,
      randomUUID(),
    );
    assert.equal(
      (
        await db
          .select()
          .from(companies)
          .where(eq(companies.organizationId, organizationId))
      ).length,
      1,
    );

    // 4. external_effect (approve) intercepts cleanly, publishes workspace.approval.requested, writes NO action_receipts.
    const retryKey = "agent-ext-1";
    const pendingOutcome = PendingApprovalOutcome.parse(
      await runtime.execute(
        "testmod.company.external",
        { name: "Approved External Co" },
        agent,
        retryKey,
      ),
    );
    assert.equal(pendingOutcome.status, "pending_approval");

    // Replay with same key + input returns same approvalId idempotently.
    const replayed = PendingApprovalOutcome.parse(
      await runtime.execute(
        "testmod.company.external",
        { name: "Approved External Co" },
        agent,
        retryKey,
      ),
    );
    assert.equal(replayed.approvalId, pendingOutcome.approvalId);

    // Reuse same key with different input fails with CONFLICT.
    await assert.rejects(
      runtime.execute(
        "testmod.company.external",
        { name: "Different Name" },
        agent,
        retryKey,
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // No fake action_receipts row exists yet; outbox has workspace.approval.requested.
    const receiptsBefore = await db
      .select()
      .from(actionReceipts)
      .where(
        and(
          eq(actionReceipts.organizationId, organizationId),
          eq(actionReceipts.action, "testmod.company.external"),
        ),
      );
    assert.equal(receiptsBefore.length, 0);
    const requestedEvents = await db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.organizationId, organizationId),
          eq(outbox.type, "workspace.approval.requested"),
        ),
      );
    assert.equal(requestedEvents.length, 1);

    // 5. List, get, count. An editor granted approval access reviews beside
    // owners (ADR 0063); an editor without the grant, a viewer whatever its
    // grants, and non-human actors are refused.
    const editorPage = WorkspaceApprovalPage.parse(
      await runtime.execute("workspace.approval.list", {}, editor),
    );
    assert.deepEqual(
      editorPage.rows.map((row) => row.id),
      [pendingOutcome.approvalId],
    );
    const ungrantedEditor = await seedMember(organizationId, "editor", [
      "customer:read",
      "customer:write",
    ]);
    const grantedViewer = await seedMember(organizationId, "viewer", [
      "customer:read",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const refused: Principal[] = [
      ungrantedEditor,
      grantedViewer,
      {
        organizationId,
        actor: { kind: "agent", id: agentId },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE],
      },
      {
        organizationId,
        actor: { kind: "service", id: "approvals-test" },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE],
      },
    ];
    for (const principal of refused) {
      for (const [action, input] of [
        ["workspace.approval.list", {}],
        ["workspace.approval.count", {}],
        ["workspace.approval.get", { id: pendingOutcome.approvalId }],
      ] as const)
        await assert.rejects(
          runtime.execute(action, input, principal),
          (err) => err instanceof ActionError && err.code === "FORBIDDEN",
        );
      for (const action of [
        "workspace.approval.approve",
        "workspace.approval.reject",
      ])
        await assert.rejects(
          runtime.execute(
            action,
            { id: pendingOutcome.approvalId },
            principal,
            randomUUID(),
          ),
          (err) => err instanceof ActionError && err.code === "FORBIDDEN",
        );
      await assert.rejects(
        runtime.execute(
          "workspace.approval.batchApprove",
          { ids: [pendingOutcome.approvalId] },
          principal,
          randomUUID(),
        ),
        (err) => err instanceof ActionError && err.code === "FORBIDDEN",
      );
    }
    const count = WorkspaceApprovalPendingCount.parse(
      await runtime.execute("workspace.approval.count", {}, owner),
    );
    assert.deepEqual(count, { pending: 1, more: false });
    const fetched = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: pendingOutcome.approvalId },
        owner,
      ),
    );
    assert.equal(fetched.reason, "Needs customer send review");
    assert.equal(fetched.status, "pending");

    // Owner missing target permission cannot approve.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.approve",
        { id: pendingOutcome.approvalId },
        restrictedOwner,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // 6. Approve executes target atomically, records receipt under approval:<id> with agent actor + touched, publishes resolved.
    const approved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        {
          id: pendingOutcome.approvalId,
          expectedVersion: 1,
          note: "Looks good",
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(approved.status, "approved");
    assert.equal(approved.version, 2);
    assert.equal(approved.resolvedBy, owner.actor.id);
    assert.equal(approved.resolutionNote, "Looks good");
    assert.equal(
      approved.executionReceiptKey,
      `approval:${pendingOutcome.approvalId}`,
    );

    const [agentReceipt] = await db
      .select()
      .from(actionReceipts)
      .where(
        and(
          eq(actionReceipts.organizationId, organizationId),
          eq(actionReceipts.key, `approval:${pendingOutcome.approvalId}`),
        ),
      );
    assert.ok(agentReceipt);
    assert.equal(agentReceipt.action, "testmod.company.external");
    assert.deepEqual(agentReceipt.actor, {
      kind: "agent",
      id: agentId,
      runId: "run-99",
    });
    assert.equal((agentReceipt.touched as unknown[]).length, 1);

    // Replaying original agent call AFTER approval returns the stored execution receipt output without double execution!
    const replayedAfterApprove = (await runtime.execute(
      "testmod.company.external",
      { name: "Approved External Co" },
      agent,
      retryKey,
    )) as { id: string; name: string };
    assert.deepEqual(replayedAfterApprove, agentReceipt.result);
    assert.equal(replayedAfterApprove.name, "Approved External Co");
    assert.equal(
      (
        await db
          .select()
          .from(companies)
          .where(eq(companies.organizationId, organizationId))
      ).length,
      2,
    );

    // Replaying an idempotent request whose approval was rejected throws CONFLICT.
    const rejectedIdemKey = "agent-ext-rejected-1";
    const rejectedPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "testmod.company.external",
        { name: "Rejected External Co" },
        agent,
        rejectedIdemKey,
      ),
    );
    await runtime.execute(
      "workspace.approval.reject",
      { id: rejectedPending.approvalId, note: "Rejected for replay test" },
      owner,
      randomUUID(),
    );
    await assert.rejects(
      runtime.execute(
        "testmod.company.external",
        { name: "Rejected External Co" },
        agent,
        rejectedIdemKey,
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Approving again throws CONFLICT.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.approve",
        { id: pendingOutcome.approvalId },
        owner,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // 7. Reject flow + read action override to "approve".
    const updatedAgent = AgentIdentity.parse(
      await runtime.execute(
        "workspace.agent.setPolicy",
        {
          agentId,
          expectedVersion: registered.version,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            actionOverrides: { "testmod.company.read": "approve" },
          },
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(updatedAgent.version, 2);
    assert.equal(
      updatedAgent.autonomyPolicy.actionOverrides["testmod.company.read"],
      "approve",
    );

    const readPending = PendingApprovalOutcome.parse(
      await runtime.execute("testmod.company.read", {}, agent),
    );
    const rejected = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.reject",
        { id: readPending.approvalId, note: "Declined read" },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.executionReceiptKey, null);

    // 8. batchApprove savepoint isolation: 1 succeeds, 1 fails during exec, 1 succeeds.
    const batch1 = PendingApprovalOutcome.parse(
      await runtime.execute(
        "testmod.company.external",
        { name: "Batch One" },
        agent,
        randomUUID(),
      ),
    );
    const batchFail = PendingApprovalOutcome.parse(
      await runtime.execute(
        "testmod.company.external",
        { name: "Batch Fail", failOnExec: true },
        agent,
        randomUUID(),
      ),
    );
    const batch2 = PendingApprovalOutcome.parse(
      await runtime.execute(
        "testmod.company.external",
        { name: "Batch Two" },
        agent,
        randomUUID(),
      ),
    );

    const batchRes = BatchApproveWorkspaceApprovalsResult.parse(
      await runtime.execute(
        "workspace.approval.batchApprove",
        {
          ids: [batch1.approvalId, batchFail.approvalId, batch2.approvalId],
          note: "Batch pass",
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(batchRes.approvedCount, 2);
    assert.equal(batchRes.failedCount, 1);
    assert.equal(batchRes.results[0]!.ok, true);
    assert.equal(batchRes.results[1]!.ok, false);
    if (!batchRes.results[1]!.ok) {
      assert.equal(batchRes.results[1]!.code, "CONFLICT");
    }
    assert.equal(batchRes.results[2]!.ok, true);

    // Failed item remains pending.
    const stillPending = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: batchFail.approvalId },
        owner,
      ),
    );
    assert.equal(stillPending.status, "pending");

    // Pagination + status filter.
    const page1 = WorkspaceApprovalPage.parse(
      await runtime.execute(
        "workspace.approval.list",
        { status: "approved", limit: 2 },
        owner,
      ),
    );
    assert.equal(page1.rows.length, 2);
    assert.ok(page1.nextAfter);
    const page2 = WorkspaceApprovalPage.parse(
      await runtime.execute(
        "workspace.approval.list",
        { status: "approved", after: page1.nextAfter!, limit: 2 },
        owner,
      ),
    );
    assert.equal(page2.rows.length, 1);
    assert.equal(page2.nextAfter, null);

    // 9. Read action overridden to "approve" with idempotencyKey replays idempotently, conflicts on diff input, and approves cleanly.
    await assert.rejects(
      runtime.execute("testmod.company.read", { filter: "alpha" }, agent, ""),
      (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );
    await assert.rejects(
      runtime.execute(
        "testmod.company.read",
        { filter: "alpha" },
        agent,
        "x".repeat(201),
      ),
      (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );
    const readIdemKey = "read-idem-key-1";
    const readPendingIdem = PendingApprovalOutcome.parse(
      await runtime.execute(
        "testmod.company.read",
        { filter: "alpha" },
        agent,
        readIdemKey,
      ),
    );
    const readReplayedIdem = PendingApprovalOutcome.parse(
      await runtime.execute(
        "testmod.company.read",
        { filter: "alpha" },
        agent,
        readIdemKey,
      ),
    );
    assert.equal(readReplayedIdem.approvalId, readPendingIdem.approvalId);
    await assert.rejects(
      runtime.execute(
        "testmod.company.read",
        { filter: "beta" },
        agent,
        readIdemKey,
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );
    const readApproved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: readPendingIdem.approvalId, note: "Read approved" },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(readApproved.status, "approved");
    assert.equal(
      readApproved.executionReceiptKey,
      `approval:${readPendingIdem.approvalId}`,
    );
    const readReplayedAfterApprove = (await runtime.execute(
      "testmod.company.read",
      { filter: "alpha" },
      agent,
      readIdemKey,
    )) as { count: number };
    assert.equal(typeof readReplayedAfterApprove.count, "number");

    // 10. Disabled managed agent is rejected with FORBIDDEN on direct ActionRuntime.execute;
    // unregistered agent principals without a managedAgents row continue working.
    const disabledIdentity = AgentIdentity.parse(
      await runtime.execute(
        "workspace.agent.disable",
        { agentId, expectedVersion: updatedAgent.version },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(disabledIdentity.enabled, false);
    const companiesBeforeDisable = (
      await db
        .select()
        .from(companies)
        .where(eq(companies.organizationId, organizationId))
    ).length;
    await assert.rejects(
      runtime.execute(
        "testmod.company.internal",
        { name: "Zombie Co" },
        agent,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      runtime.execute("testmod.company.read", {}, agent),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
    assert.equal(
      (
        await db
          .select()
          .from(companies)
          .where(eq(companies.organizationId, organizationId))
      ).length,
      companiesBeforeDisable,
    );

    const unregisteredAgent: Principal = {
      organizationId,
      actor: { kind: "agent", id: `unregistered-${randomUUID()}` },
      permissions: ["customer:read", "customer:write"],
    };
    await runtime.execute(
      "testmod.company.internal",
      { name: "Unregistered Operator Agent Co" },
      unregisteredAgent,
      randomUUID(),
    );
    assert.equal(
      (
        await db
          .select()
          .from(companies)
          .where(eq(companies.organizationId, organizationId))
      ).length,
      companiesBeforeDisable + 1,
    );

    await runtime.execute(
      "workspace.agent.enable",
      { agentId, expectedVersion: disabledIdentity.version },
      owner,
      randomUUID(),
    );
    await runtime.execute(
      "testmod.company.internal",
      { name: "Re-enabled Co" },
      agent,
      randomUUID(),
    );

    // 11. Edit-before-approve and Personal AI Connection resolution (ADR 0062).
    const editPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "testmod.company.external",
        { name: "Original Draft Name" },
        agent,
        randomUUID(),
      ),
    );
    const personalOwner: Principal = {
      organizationId,
      actor: {
        kind: "user",
        id: owner.actor.id,
        personalAi: {
          tokenId: randomUUID(),
          name: "Personal Test Client",
          authMethod: "token",
        },
      },
      permissions: owner.permissions,
    };

    // Personal AI Connections must supply expectedVersion.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.approve",
        { id: editPending.approvalId },
        personalOwner,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    // Invalid edited input fails schema validation and leaves approval pending.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.approve",
        {
          id: editPending.approvalId,
          expectedVersion: 1,
          input: { name: "" },
        },
        personalOwner,
        randomUUID(),
      ),
    );
    const stillUnedited = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: editPending.approvalId },
        personalOwner,
      ),
    );
    assert.equal(stillUnedited.status, "pending");

    // Un-allowlisted fields (e.g. failOnExec) cannot be changed during approval edit/approve.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.approve",
        {
          id: editPending.approvalId,
          expectedVersion: 1,
          input: { name: "Original Draft Name", failOnExec: true },
        },
        personalOwner,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    // Valid edited input executes, updates stored input + originalInput + editedBy, and sets edited: true.
    const editApproved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        {
          id: editPending.approvalId,
          expectedVersion: 1,
          note: "Corrected spelling",
          input: { name: "Corrected Company Name" },
        },
        personalOwner,
        randomUUID(),
      ),
    );
    assert.equal(editApproved.status, "approved");
    assert.deepEqual(editApproved.input, {
      name: "Corrected Company Name",
      failOnExec: false,
    });
    assert.deepEqual(editApproved.originalInput, {
      name: "Original Draft Name",
      failOnExec: false,
    });
    assert.equal(editApproved.editedBy, owner.actor.id);

    const [editedCompany] = await db
      .select()
      .from(companies)
      .where(
        and(
          eq(companies.organizationId, organizationId),
          eq(companies.name, "Corrected Company Name"),
        ),
      );
    assert.ok(editedCompany);

    const [resolvedEvent] = await db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.organizationId, organizationId),
          eq(outbox.aggregateId, editPending.approvalId),
          eq(outbox.type, "workspace.approval.resolved"),
        ),
      );
    assert.equal((resolvedEvent?.payload as { edited?: boolean }).edited, true);
    assert.deepEqual(
      (resolvedEvent?.actor as { personalAi?: unknown }).personalAi,
      personalOwner.actor.kind === "user" ? personalOwner.actor.personalAi : null,
    );

    // Reject via Personal AI also requires expectedVersion.
    const rejectPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "testmod.company.external",
        { name: "To Reject" },
        agent,
        randomUUID(),
      ),
    );
    await assert.rejects(
      runtime.execute(
        "workspace.approval.reject",
        { id: rejectPending.approvalId },
        personalOwner,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );
    const personalRejected = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.reject",
        {
          id: rejectPending.approvalId,
          expectedVersion: 1,
          note: "Not needed",
        },
        personalOwner,
        randomUUID(),
      ),
    );
    assert.equal(personalRejected.status, "rejected");

    // Clean up in-memory test helper unused imports check: InMemoryEventBus imported? Let's keep file clean.
    void InMemoryEventBus;
    void workspaceManifest;
  },
);

test(
  "an action's approval summary is shown to a permitted reviewer, says when it is unavailable, and keeps the request out of a batch",
  { skip },
  async () => {
    const plugins = new PluginRegistry();
    const actions = new ActionRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const runtime = new ActionRuntime(db, actions, bus);
    const Letter = z.strictObject({
      text: z.string().min(1).max(200),
      mode: z.enum(["ok", "throw", "sql", "none"]).default("ok"),
    });
    const letters: ServerPlugin = {
      manifest: {
        name: "letters",
        version: "0.5.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["letters:send"],
        publishes: [],
        subscribes: [],
        actions: ["letters.letter.send", "letters.note.send"],
      },
      install({ actions: registry }) {
        registry.register("letters", {
          name: "letters.letter.send",
          description: "Send a letter",
          permission: "letters:send",
          mutation: true,
          riskTier: "external_effect",
          agentInvocable: true,
          input: Letter,
          output: z.strictObject({ sent: z.literal(true) }),
          approvalSummary: async (input, ctx) => {
            if (input.mode === "throw")
              throw new ActionError("NOT_FOUND", "The letter is gone");
            // A failing query must not poison the reviewer's transaction.
            if (input.mode === "sql")
              await ctx.tx.execute(sql`select * from no_such_table_for_letters`);
            if (input.mode === "none") return null;
            return {
              record: null,
              fields: [{ label: "To", value: "A customer" }],
              excerpt: input.text,
              excerptCut: false,
              warning: null,
            };
          },
          handler: async () => ({ sent: true as const }),
        });
        // The same kind of action without a description of itself.
        registry.register("letters", {
          name: "letters.note.send",
          description: "Send a note",
          permission: "letters:send",
          mutation: true,
          riskTier: "external_effect",
          agentInvocable: true,
          input: z.strictObject({ text: z.string() }),
          output: z.strictObject({ sent: z.literal(true) }),
          handler: async () => ({ sent: true as const }),
        });
      },
    };
    for (const plugin of [workspacePlugin, letters]) {
      plugins.register(plugin.manifest);
      plugin.install({
        configurations: new ConfigurationRegistry(),
        actions,
        attributes: new AttributeRegistry(plugins),
        bus,
        execute: runtime.execute.bind(runtime),
        ports: new PortRegistry(plugins),
      });
    }
    const organizationId = randomUUID();
    const owner = await seedMember(organizationId, "owner", [
      "agent:manage",
      "letters:send",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const outsider = await seedMember(organizationId, "owner", [
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const agentId = `agent:letters-${randomUUID().slice(0, 8)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Letter writer",
        description: "Asks to send letters",
        responsibleUserId: owner.actor.id,
      },
      owner,
      randomUUID(),
    );
    const agent: Principal = {
      organizationId,
      actor: { kind: "agent", id: agentId, runId: "run-letters" },
      permissions: ["letters:send"],
    };
    const hold = async (action: string, input: unknown) =>
      PendingApprovalOutcome.parse(
        await runtime.execute(action, input, agent, randomUUID()),
      ).approvalId;
    const get = async (id: string, as: Principal = owner) =>
      WorkspaceApproval.parse(
        await runtime.execute("workspace.approval.get", { id }, as),
      );
    const ok = await hold("letters.letter.send", { text: "Dear customer" });
    const plain = await hold("letters.note.send", { text: "A note" });

    // The reviewer who could send the letter sees what approving will do.
    const reviewed = await get(ok);
    assert.equal(reviewed.reviewIndividually, true);
    assert.equal(reviewed.summaryUnavailable, undefined);
    assert.deepEqual(reviewed.summary, {
      record: null,
      fields: [{ label: "To", value: "A customer" }],
      excerpt: "Dear customer",
      excerptCut: false,
      warning: null,
    });
    // A reviewer without the action's permission is shown nothing, and is not
    // told that something is missing: they could not approve it either.
    const hidden = await get(ok, outsider);
    assert.equal(hidden.summary, undefined);
    assert.equal(hidden.summaryUnavailable, undefined);
    assert.equal(hidden.reviewIndividually, true);
    // An action that does not describe itself is unchanged.
    const unchanged = await get(plain);
    assert.equal(unchanged.summary, undefined);
    assert.equal(unchanged.reviewIndividually, undefined);
    // The list says which requests are read one at a time, and never carries a summary.
    const page = WorkspaceApprovalPage.parse(
      await runtime.execute("workspace.approval.list", { status: "pending" }, owner),
    );
    assert.deepEqual(
      page.rows.map((row) => [row.id, row.reviewIndividually, row.summary]).sort(),
      [
        [ok, true, undefined],
        [plain, undefined, undefined],
      ].sort(),
    );
    // An agent cannot read approvals at all, with or without the permission.
    for (const permissions of [["letters:send"], ["letters:send", APPROVAL_READ]])
      await assert.rejects(
        runtime.execute("workspace.approval.get", { id: ok }, { ...agent, permissions }),
        (error) => error instanceof ActionError && error.code === "FORBIDDEN",
      );

    // A summary that throws, fails a query or has nothing to say is reported
    // as unavailable, never as absent.
    for (const mode of ["throw", "sql", "none"] as const) {
      const id = await hold("letters.letter.send", { text: "Dear customer", mode });
      const view = await get(id);
      assert.equal(view.summary, undefined, mode);
      assert.equal(view.summaryUnavailable, true, mode);
      assert.equal(view.reviewIndividually, true, mode);
      // The failed query ran in a savepoint: the reviewer's own transaction
      // keeps working afterwards.
      await db.transaction(async (tx) => {
        const again = WorkspaceApproval.parse(
          await actions.invoke("workspace.approval.get", { id }, { ...owner, tx }),
        );
        assert.equal(again.summaryUnavailable, true, mode);
        const [row] = await tx
          .select({ id: workspaceApprovals.id })
          .from(workspaceApprovals)
          .where(eq(workspaceApprovals.id, id));
        assert.equal(row?.id, id);
      });
    }

    // A batch refuses the request that must be read, and approves the other.
    const batch = BatchApproveWorkspaceApprovalsResult.parse(
      await runtime.execute(
        "workspace.approval.batchApprove",
        { ids: [ok, plain] },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(batch.approvedCount, 1);
    assert.equal(batch.failedCount, 1);
    const refused = batch.results.find((result) => result.id === ok)!;
    assert.equal(refused.ok, false);
    assert.equal(!refused.ok && refused.code, "INVALID_INPUT");
    assert.match(
      !refused.ok ? refused.message : "",
      /Review this request individually/,
    );
    assert.equal(batch.results.find((result) => result.id === plain)!.ok, true);
    assert.equal((await get(ok)).status, "pending");
    // Opened and approved on its own, it runs.
    const approved = WorkspaceApproval.parse(
      await runtime.execute("workspace.approval.approve", { id: ok }, owner, randomUUID()),
    );
    assert.equal(approved.status, "approved");
    // A resolved request carries no summary and no flag.
    const resolved = await get(ok);
    assert.equal(resolved.summary, undefined);
    assert.equal(resolved.reviewIndividually, undefined);
  },
);

test(
  "resumable runner-step checkpoints: request, summary, batch refuse, approve, claimResume, double-resume conflict, and reject abandoned",
  { skip },
  async () => {
    const { runtime } = buildPlatform();
    const organizationId = randomUUID();
    const owner = await seedMember(organizationId, "owner", [
      "agent:manage",
      APPROVAL_READ,
      APPROVAL_MANAGE,
      APPROVAL_CHECKPOINT,
    ]);
    const ownerWithoutCheckpointPerm = await seedMember(organizationId, "owner", [
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const editor = await seedMember(organizationId, "editor", [
      APPROVAL_CHECKPOINT,
    ]);
    const otherEditor = await seedMember(organizationId, "editor", [
      APPROVAL_CHECKPOINT,
    ]);
    const viewer = await seedMember(organizationId, "viewer", [
      APPROVAL_CHECKPOINT,
    ]);

    const sampleCheckpoint = {
      pipelineId: "deploy-pipeline",
      stepIndex: 1,
      totalSteps: 3,
      stepTitle: "Push production tag",
      commandPreview: "git push origin v2.1.0",
      workingDir: "/workspace/app",
      remainingSteps: [
        {
          stepIndex: 2,
          title: "Verify release",
          kind: "script" as const,
          spec: { scriptPath: "./verify.sh" },
        },
      ],
      resumeContext: { tag: "v2.1.0" },
    };

    // Viewer cannot request a checkpoint even if granted permission.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.requestCheckpoint",
        { checkpoint: sampleCheckpoint },
        viewer,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Editor cannot spoof another user's ownerUserId.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.requestCheckpoint",
        {
          checkpoint: { ...sampleCheckpoint, ownerUserId: owner.actor.id },
        },
        editor,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Editor requests checkpoint -> succeeds, captures ownerUserId = editor.actor.id.
    const requested = RequestApprovalCheckpointResult.parse(
      await runtime.execute(
        "workspace.approval.requestCheckpoint",
        {
          checkpoint: sampleCheckpoint,
          reason: "Confirm release push",
        },
        editor,
        randomUUID(),
      ),
    );
    assert.equal(requested.status, "pending_approval");
    assert.equal(requested.version, 1);

    // Outbox has workspace.approval.requested.
    const requestedEvents = await db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.organizationId, organizationId),
          eq(outbox.aggregateId, requested.approvalId),
          eq(outbox.type, "workspace.approval.requested"),
        ),
      );
    assert.equal(requestedEvents.length, 1);

    // List shows reviewIndividually: true and checkpointState: "awaiting_approval".
    const listed = WorkspaceApprovalPage.parse(
      await runtime.execute("workspace.approval.list", { status: "pending" }, owner),
    );
    const listedRow = listed.rows.find((r) => r.id === requested.approvalId);
    assert.ok(listedRow);
    assert.equal(listedRow.action, RUNNER_STEP_CHECKPOINT_ACTION);
    assert.equal(listedRow.reviewIndividually, true);
    assert.equal(listedRow.checkpointState, "awaiting_approval");

    // Get without approval:checkpoint hides summary.
    const hiddenView = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: requested.approvalId },
        ownerWithoutCheckpointPerm,
      ),
    );
    assert.equal(hiddenView.summary, undefined);
    assert.equal(hiddenView.reviewIndividually, true);

    // Get with approval:checkpoint builds summary with stepTitle, commandPreview, workingDir, remainingSteps.length.
    const detailView = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: requested.approvalId },
        owner,
      ),
    );
    assert.equal(detailView.reviewIndividually, true);
    assert.ok(detailView.summary);
    assert.equal(detailView.summary.excerpt, "git push origin v2.1.0");
    assert.equal(detailView.summary.excerptCut, false);
    assert.ok(
      detailView.summary.fields.some(
        (f) => f.label === "Step" && f.value === "Push production tag",
      ),
    );
    assert.ok(
      detailView.summary.fields.some(
        (f) => f.label === "Working dir" && f.value === "/workspace/app",
      ),
    );
    assert.ok(
      detailView.summary.fields.some(
        (f) => f.label === "Remaining steps" && f.value === "1",
      ),
    );
    assert.ok(
      detailView.summary.fields.some(
        (f) =>
          f.label === "Next step 3" &&
          f.value.includes("[script] Verify release") &&
          f.value.includes("./verify.sh"),
      ),
    );

    // batchApprove refuses checkpoint approvals (reviewIndividually: true).
    const batch = BatchApproveWorkspaceApprovalsResult.parse(
      await runtime.execute(
        "workspace.approval.batchApprove",
        { ids: [requested.approvalId] },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(batch.approvedCount, 0);
    assert.equal(batch.failedCount, 1);
    assert.equal(batch.results[0]!.ok, false);
    if (!batch.results[0]!.ok) {
      assert.equal(batch.results[0]!.code, "INVALID_INPUT");
      assert.match(batch.results[0]!.message, /Review this request individually/);
    }

    // Reviewer missing approval:checkpoint cannot approve.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.approve",
        { id: requested.approvalId, expectedVersion: 1 },
        ownerWithoutCheckpointPerm,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Editing a runner-step checkpoint during approval is rejected.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.approve",
        {
          id: requested.approvalId,
          expectedVersion: 1,
          input: { commandPreview: "echo tampered" },
        },
        owner,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    // Individual approve transitions status -> "approved", checkpointState -> "ready_to_resume".
    const approved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        {
          id: requested.approvalId,
          expectedVersion: 1,
          note: "Ship it",
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(approved.status, "approved");
    assert.equal(approved.checkpointState, "ready_to_resume");
    assert.equal(approved.version, 2);
    assert.equal(approved.executionReceiptKey, `approval:${requested.approvalId}`);

    const [receipt] = await db
      .select()
      .from(actionReceipts)
      .where(
        and(
          eq(actionReceipts.organizationId, organizationId),
          eq(actionReceipts.key, `approval:${requested.approvalId}`),
        ),
      );
    assert.ok(receipt);
    assert.equal(receipt.action, RUNNER_STEP_CHECKPOINT_ACTION);

    // Another editor who does not own the checkpoint cannot claimResume.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.claimResume",
        { id: requested.approvalId, expectedVersion: 2 },
        otherEditor,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Stale expectedVersion fails with CONFLICT.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.claimResume",
        { id: requested.approvalId, expectedVersion: 1 },
        editor,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Checkpoint owner claims resume atomically.
    const claimed = ClaimApprovalCheckpointResumeResult.parse(
      await runtime.execute(
        "workspace.approval.claimResume",
        { id: requested.approvalId, expectedVersion: 2 },
        editor,
        randomUUID(),
      ),
    );
    assert.equal(claimed.approvalId, requested.approvalId);
    assert.equal(claimed.version, 3);
    assert.equal(claimed.checkpoint.pipelineId, "deploy-pipeline");
    assert.equal(claimed.checkpoint.ownerUserId, editor.actor.id);
    assert.equal(claimed.checkpoint.remainingSteps.length, 1);

    const afterClaim = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: requested.approvalId },
        owner,
      ),
    );
    assert.equal(afterClaim.checkpointState, "resumed");
    assert.equal(afterClaim.version, 3);

    // Double-resume is rejected with CONFLICT.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.claimResume",
        { id: requested.approvalId, expectedVersion: 3 },
        editor,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Rejecting a checkpoint approval sets checkpointState -> "abandoned".
    const toReject = RequestApprovalCheckpointResult.parse(
      await runtime.execute(
        "workspace.approval.requestCheckpoint",
        { checkpoint: sampleCheckpoint },
        editor,
        randomUUID(),
      ),
    );
    const rejected = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.reject",
        {
          id: toReject.approvalId,
          expectedVersion: 1,
          note: "Cancel deploy",
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(rejected.status, "rejected");
    assert.equal(rejected.checkpointState, "abandoned");
    await assert.rejects(
      runtime.execute(
        "workspace.approval.claimResume",
        { id: toReject.approvalId, expectedVersion: 2 },
        editor,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Agent calling workspace.approval.requestCheckpoint executes without double-interception
    // even when internal_write is set to "approve", unless explicitly "deny".
    const agentId = `agent:cp-${randomUUID().slice(0, 8)}`;
    const registeredAgent = AgentIdentity.parse(
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Checkpoint agent",
          description: "Requests runner checkpoints",
          responsibleUserId: editor.actor.id,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            internal_write: "approve",
          },
        },
        owner,
        randomUUID(),
      ),
    );
    const agentPrincipal: Principal = {
      organizationId,
      actor: { kind: "agent", id: agentId, runId: "run-cp-1" },
      permissions: [APPROVAL_CHECKPOINT],
    };
    const agentCp = RequestApprovalCheckpointResult.parse(
      await runtime.execute(
        "workspace.approval.requestCheckpoint",
        { checkpoint: sampleCheckpoint, reason: "Agent gate" },
        agentPrincipal,
        randomUUID(),
      ),
    );
    const agentCpRow = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: agentCp.approvalId },
        owner,
      ),
    );
    assert.equal(agentCpRow.action, RUNNER_STEP_CHECKPOINT_ACTION);
    assert.equal(agentCpRow.checkpoint?.ownerUserId, editor.actor.id);

    // Explicit "deny" override still blocks the agent.
    await runtime.execute(
      "workspace.agent.setPolicy",
      {
        agentId,
        expectedVersion: registeredAgent.version,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          actionOverrides: {
            "workspace.approval.requestCheckpoint": "deny",
          },
        },
      },
      owner,
      randomUUID(),
    );
    await assert.rejects(
      runtime.execute(
        "workspace.approval.requestCheckpoint",
        { checkpoint: sampleCheckpoint },
        agentPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Unregistered agent fails closed even when supplying ownerUserId.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.requestCheckpoint",
        {
          checkpoint: { ...sampleCheckpoint, ownerUserId: owner.actor.id },
        },
        {
          organizationId,
          actor: { kind: "agent", id: `unregistered-cp-${randomUUID()}`, runId: "run-unreg" },
          permissions: [APPROVAL_CHECKPOINT],
        },
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // claimResume fails closed on service actors and on agents missing/mismatching runId.
    const autoAgentId = `agent:cp-auto-${randomUUID().slice(0, 8)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId: autoAgentId,
        name: "Auto Checkpoint Agent",
        description: "Requests and resumes checkpoints",
        responsibleUserId: editor.actor.id,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          internal_write: "auto",
        },
      },
      owner,
      randomUUID(),
    );
    const runBoundAgent: Principal = {
      organizationId,
      actor: { kind: "agent", id: autoAgentId, runId: "run-resume-1" },
      permissions: [APPROVAL_CHECKPOINT],
    };
    const runlessAgent: Principal = {
      organizationId,
      actor: { kind: "agent", id: autoAgentId },
      permissions: [APPROVAL_CHECKPOINT],
    };

    const runBoundCp = RequestApprovalCheckpointResult.parse(
      await runtime.execute(
        "workspace.approval.requestCheckpoint",
        { checkpoint: sampleCheckpoint, reason: "Run-bound gate" },
        runBoundAgent,
        randomUUID(),
      ),
    );
    const runBoundApproved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: runBoundCp.approvalId, expectedVersion: 1 },
        owner,
        randomUUID(),
      ),
    );

    // External registered MCP agent without runId can request a checkpoint (stamped with identity.ownerUserId).
    const nullRunCp = RequestApprovalCheckpointResult.parse(
      await runtime.execute(
        "workspace.approval.requestCheckpoint",
        { checkpoint: sampleCheckpoint, reason: "Runless MCP gate" },
        runlessAgent,
        randomUUID(),
      ),
    );
    const nullRunCpRow = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: nullRunCp.approvalId },
        owner,
      ),
    );
    assert.equal(nullRunCpRow.checkpoint?.ownerUserId, editor.actor.id);
    const nullRunApproved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: nullRunCp.approvalId, expectedVersion: 1 },
        owner,
        randomUUID(),
      ),
    );

    // Service actor is always rejected (even if id matches row.agentId).
    await assert.rejects(
      runtime.execute(
        "workspace.approval.claimResume",
        { id: runBoundCp.approvalId, expectedVersion: runBoundApproved.version },
        {
          organizationId,
          actor: { kind: "service", id: autoAgentId },
          permissions: [APPROVAL_CHECKPOINT],
        },
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Agent missing runId is rejected even when row.runId is null (no null === null match).
    await assert.rejects(
      runtime.execute(
        "workspace.approval.claimResume",
        { id: nullRunCp.approvalId, expectedVersion: nullRunApproved.version },
        runlessAgent,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Agent with mismatched runId is rejected.
    await assert.rejects(
      runtime.execute(
        "workspace.approval.claimResume",
        { id: runBoundCp.approvalId, expectedVersion: runBoundApproved.version },
        {
          organizationId,
          actor: { kind: "agent", id: autoAgentId, runId: "run-resume-other" },
          permissions: [APPROVAL_CHECKPOINT],
        },
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Originating agent with matching runId claims resume cleanly.
    const agentClaimed = ClaimApprovalCheckpointResumeResult.parse(
      await runtime.execute(
        "workspace.approval.claimResume",
        { id: runBoundCp.approvalId, expectedVersion: runBoundApproved.version },
        runBoundAgent,
        randomUUID(),
      ),
    );
    assert.equal(agentClaimed.approvalId, runBoundCp.approvalId);
    assert.equal(agentClaimed.version, runBoundApproved.version + 1);

    // Owning user (identity.ownerUserId) CAN claim resume on a runless MCP agent checkpoint.
    const ownerClaimedRunless = ClaimApprovalCheckpointResumeResult.parse(
      await runtime.execute(
        "workspace.approval.claimResume",
        { id: nullRunCp.approvalId, expectedVersion: nullRunApproved.version },
        editor,
        randomUUID(),
      ),
    );
    assert.equal(ownerClaimedRunless.approvalId, nullRunCp.approvalId);
    assert.equal(ownerClaimedRunless.version, nullRunApproved.version + 1);
  },
);
