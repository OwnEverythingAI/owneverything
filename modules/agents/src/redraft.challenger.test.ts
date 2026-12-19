import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  WorkspaceApproval,
  type EventEnvelope,
  type TrustGrantRule,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  PluginRegistry,
  PortRegistry,
  WorkerLoopRegistry,
  coreSchema,
  createDb,
  migrateCore,
  type Db,
  type EventBus,
  type EventHandler,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import { migrateAgents } from "./migrate.ts";
import { runs } from "./schema.ts";
import { createAgentsServerPlugin } from "./server.ts";

const dbUrl = process.env["DATABASE_URL"];
const skip = dbUrl ? false : "DATABASE_URL not set";

let connection: ReturnType<typeof createDb>;

before(async () => {
  if (!dbUrl) return;
  connection = createDb(dbUrl);
  await migrateCore(connection.db);
  await migrateAgents(connection.db);
});

after(async () => {
  if (connection) await connection.close();
});

function createControlledBus(db: Db) {
  const subs: Array<{ type: string; handler: EventHandler<unknown> }> = [];
  const published: EventEnvelope<unknown>[] = [];
  const bus: EventBus & {
    forSubscriber: (name: string) => EventBus;
    deliver: (event: EventEnvelope<unknown>) => Promise<void>;
  } = {
    async publish(event, options) {
      published.push(event);
      const executor = options?.tx ?? db;
      await executor.insert(coreSchema.outbox).values({
        id: event.id,
        organizationId: event.organizationId,
        aggregateId: event.aggregateId,
        type: event.type,
        occurredAt: new Date(event.occurredAt),
        actor: event.actor,
        payload: event.payload ?? null,
        nextAttemptAt: new Date(),
      });
    },
    subscribe(type, handler) {
      const entry = { type, handler: handler as EventHandler<unknown> };
      subs.push(entry);
      return {
        unsubscribe() {
          const idx = subs.indexOf(entry);
          if (idx >= 0) subs.splice(idx, 1);
        },
      };
    },
    forSubscriber() {
      return bus;
    },
    async deliver(event) {
      for (const sub of subs) {
        if (sub.type === "*" || sub.type === event.type) {
          await sub.handler(event);
        }
      }
    },
  };
  return { bus, published };
}

test(
  "Challenger: concurrent duplicate redraft event deliveries and distinct-key enqueueRedraft produce at most 1 linked agents_runs row, and attempt 2 refuses 3rd redraft",
  { skip },
  async () => {
    const db = connection.db;
    const rolePermissions = {
      owner: [...workspacePlugin.manifest.permissions, "agents:manage", "chaldrafts:write"],
      editor: ["approval:read", "approval:manage", "chaldrafts:write"],
      viewer: ["approval:read"],
    } as const;
    const encryptionKey = randomBytes(32).toString("base64");
    const plugins = new PluginRegistry();
    const configurations = new ConfigurationRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const { bus, published } = createControlledBus(db);
    const ports = new PortRegistry(plugins);
    const workers = new WorkerLoopRegistry(plugins);

    const draftPlugin: ServerPlugin = {
      manifest: {
        name: "chaldrafts",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["chaldrafts:write"],
        publishes: [],
        subscribes: [],
        actions: ["chaldrafts.publish"],
      },
      install({ actions: reg }) {
        reg.register("chaldrafts", {
          name: "chaldrafts.publish",
          description: "Publish draft",
          permission: "chaldrafts:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: true,
          agentInvocable: true,
          allowPolicyGrant: true,
          input: z.strictObject({ title: z.string() }),
          output: z.strictObject({
            ok: z.boolean().optional(),
            status: z.literal("pending_approval").optional(),
            approvalId: z.string().optional(),
          }),
          approvalPolicyFacts: () => ({
            recipientCount: 1,
            audienceDefinitionHash: "hash-aud-chal-redraft-0123456789",
            senderId: "sender-1",
          }),
          handler: async () => ({ ok: true }),
        });
      },
    };

    const agentsPlugin = createAgentsServerPlugin({ encryptionKey, rolePermissions });
    const runtime = new ActionRuntime(db, actions, bus, ports);
    for (const p of [workspacePlugin, agentsPlugin, draftPlugin]) plugins.register(p.manifest);
    for (const p of [workspacePlugin, agentsPlugin, draftPlugin]) {
      p.install({
        actions,
        configurations,
        attributes,
        bus: bus.forSubscriber(p.manifest.name),
        execute: runtime.execute.bind(runtime),
        ports,
        workers,
      });
    }

    const organizationId = `chal-redraft-${randomUUID()}`;
    const ownerId = randomUUID();
    const agentId = "agent:chal-redraft";
    await db.execute(sql`
      insert into auth_user (id, name, email, email_verified, created_at, updated_at)
      values (${ownerId}, 'Chal Owner', ${`${ownerId}@example.test`}, true, now(), now())
    `);
    await db.execute(sql`
      insert into memberships (organization_id, user_id, version, role)
      values (${organizationId}, ${ownerId}, 1, 'owner')
    `);
    const ownerP: Principal = {
      organizationId,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    try {
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Chal Redraft",
          responsibleUserId: ownerId,
          autonomyPolicy: { ...DEFAULT_AGENT_AUTONOMY_POLICY, external_effect: "auto" },
        },
        ownerP,
        randomUUID(),
      );
      await runtime.execute(
        "agents.profile.save",
        {
          agentId,
          runnerKind: "webhook",
          systemInstructions: "Draft concisely.",
          webhookConfig: { url: "http://127.0.0.1:4399/hook", timeoutMs: 5000 },
          triggers: [{ kind: "event", pattern: "*", enabled: true }],
          permissions: ["chaldrafts:write"],
        },
        ownerP,
        randomUUID(),
      );

      // Publish active "auto" Trust Grant
      const grant: TrustGrantRule = {
        id: "tg-chal-redraft",
        name: "Auto Publish",
        enabled: true,
        actor: { kind: "agent", agentId },
        action: "chaldrafts.publish",
        mode: "auto",
        duration: "30d",
        expiresAt: new Date(Date.now() + 20 * 86_400_000).toISOString(),
        budget: { maxExecutionsPerWindow: 10, maxRecipientsPerExecution: 5, windowHours: 24 },
        pinnedScope: {
          audienceDefinitionHash: "hash-aud-chal-redraft-0123456789",
          senderIds: ["sender-1"],
          allowedRecipientScope: "pinned_audience",
        },
        createdByUserId: ownerId,
      };
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          expectedRevision: null,
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [grant],
          },
        },
        ownerP,
        randomUUID(),
      );

      // Normal agent submission (no runId -> lands pending only if forced, or use forceApproval to seed initial pending)
      const initialPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "chaldrafts.publish",
          { title: "v0" },
          {
            organizationId,
            actor: { kind: "agent", id: agentId },
            permissions: ["chaldrafts:write"],
            forceApproval: true,
          },
          randomUUID(),
        ),
      );

      // Reject with redraft
      await runtime.execute(
        "workspace.approval.reject",
        { id: initialPending.approvalId, expectedVersion: 1, requestRedraft: true, redraftFeedback: "Revise v1" },
        ownerP,
        randomUUID(),
      );
      const ev1 = published.find(
        (e) => e.organizationId === organizationId && e.type === "workspace.approval.redraft_requested",
      )!;
      assert.ok(ev1);

      // Concurrent duplicate event deliveries AND concurrent enqueueRedraft with distinct idempotency keys
      await Promise.all([
        bus.deliver(ev1),
        bus.deliver(ev1),
        bus.deliver(ev1),
        runtime.execute(
          "agents.worker.enqueueRedraft",
          {
            approvalId: initialPending.approvalId,
            agentId,
            runId: null,
            action: "chaldrafts.publish",
            redraftAttempt: 1,
          },
          { organizationId, actor: { kind: "service", id: "agents.worker" }, permissions: ["agents:run"] },
          randomUUID(),
        ),
        runtime.execute(
          "agents.worker.enqueueRedraft",
          {
            approvalId: initialPending.approvalId,
            agentId,
            runId: null,
            action: "chaldrafts.publish",
            redraftAttempt: 1,
          },
          { organizationId, actor: { kind: "service", id: "agents.worker" }, permissions: ["agents:run"] },
          randomUUID(),
        ),
      ]);

      const linkedRuns1 = await db
        .select()
        .from(runs)
        .where(and(eq(runs.organizationId, organizationId), eq(runs.redraftedFromApprovalId, initialPending.approvalId)));
      assert.equal(linkedRuns1.length, 1, "Must produce at most 1 linked agents_runs row");

      // Claim run 1 and submit redraftAttempt=1 -> MUST land pending despite "auto" Trust Grant!
      const claim1 = (await runtime.execute(
        "agents.worker.claimRun",
        {},
        { organizationId, actor: { kind: "service", id: "agents.worker" }, permissions: ["agents:run"] },
        randomUUID(),
      )) as { claim: { run: { id: string } } | null };
      assert.equal(claim1.claim?.run.id, linkedRuns1[0]!.id);

      const pending1 = PendingApprovalOutcome.parse(
        await runtime.execute(
          "chaldrafts.publish",
          { title: "v1" },
          { organizationId, actor: { kind: "agent", id: agentId, runId: linkedRuns1[0]!.id }, permissions: ["chaldrafts:write"] },
          randomUUID(),
        ),
      );
      await runtime.execute(
        "agents.run.complete",
        { runId: linkedRuns1[0]!.id, status: "completed", summary: "v1" },
        { organizationId, actor: { kind: "agent", id: agentId, runId: linkedRuns1[0]!.id }, permissions: ["agents:report"] },
        randomUUID(),
      );

      // Reject attempt 1 -> attempt 2
      await runtime.execute(
        "workspace.approval.reject",
        { id: pending1.approvalId, expectedVersion: 1, requestRedraft: true, redraftFeedback: "Revise v2" },
        ownerP,
        randomUUID(),
      );
      const ev2 = published.find(
        (e) =>
          e.organizationId === organizationId &&
          e.type === "workspace.approval.redraft_requested" &&
          (e.payload as { approvalId?: string }).approvalId === pending1.approvalId,
      )!;
      await Promise.all([bus.deliver(ev2), bus.deliver(ev2)]);
      const linkedRuns2 = await db
        .select()
        .from(runs)
        .where(and(eq(runs.organizationId, organizationId), eq(runs.redraftedFromApprovalId, pending1.approvalId)));
      assert.equal(linkedRuns2.length, 1);

      const claim2 = (await runtime.execute(
        "agents.worker.claimRun",
        {},
        { organizationId, actor: { kind: "service", id: "agents.worker" }, permissions: ["agents:run"] },
        randomUUID(),
      )) as { claim: { run: { id: string } } | null };
      assert.equal(claim2.claim?.run.id, linkedRuns2[0]!.id);

      // Attempt 2 resubmission STILL lands pending under auto Trust Grant
      const pending2 = PendingApprovalOutcome.parse(
        await runtime.execute(
          "chaldrafts.publish",
          { title: "v2" },
          { organizationId, actor: { kind: "agent", id: agentId, runId: linkedRuns2[0]!.id }, permissions: ["chaldrafts:write"] },
          randomUUID(),
        ),
      );
      const view2 = WorkspaceApproval.parse(
        await runtime.execute("workspace.approval.get", { id: pending2.approvalId }, ownerP),
      );
      assert.equal(view2.status, "pending");
      assert.equal(view2.redraftAttempt, 2);

      // Attempt 2 MUST refuse requestRedraft: true
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.approval.reject",
            { id: pending2.approvalId, expectedVersion: 1, requestRedraft: true, redraftFeedback: "v3" },
            ownerP,
            randomUUID(),
          ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );
    } finally {
      await db.delete(runs).where(eq(runs.organizationId, organizationId));
      await db.delete(coreSchema.outbox).where(eq(coreSchema.outbox.organizationId, organizationId));
      await db.delete(coreSchema.workspaceApprovals).where(eq(coreSchema.workspaceApprovals.organizationId, organizationId));
      await db.delete(coreSchema.configurationRevisions).where(eq(coreSchema.configurationRevisions.organizationId, organizationId));
      await db.delete(coreSchema.actionReceipts).where(eq(coreSchema.actionReceipts.organizationId, organizationId));
      await db.delete(coreSchema.workspaceApps).where(eq(coreSchema.workspaceApps.organizationId, organizationId));
      await db.delete(coreSchema.memberships).where(eq(coreSchema.memberships.organizationId, organizationId));
      await db.delete(coreSchema.user).where(eq(coreSchema.user.id, ownerId));
    }
  },
);
