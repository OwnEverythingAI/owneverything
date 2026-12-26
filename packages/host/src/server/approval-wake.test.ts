import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { eq, and, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ApprovalPolicyConfigurationV2,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  DEFAULT_APPROVAL_POLICY_V2,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  WorkspaceApproval,
} from "@owneverything/contracts";
import {
  actionReceipts,
  workspaceApprovals,
  workspaceNotificationDeliveries,
  type ServerPlugin,
  type WorkerLoopDefinition,
} from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { user } from "@owneverything/core/auth";
import { teamPlugin } from "@owneverything/core/auth/team";
import { workspacePlugin } from "@owneverything/core/workspace";
import { collectWakeActionNames, createPlatform } from "./platform.ts";

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test(
  "collectWakeActionNames wakes idle-safe approval-lifecycle on pending_approval and expires overdue rows cleanly",
  { skip },
  async () => {
    const organizationId = `wake-${randomUUID()}`;
    const ownerId = randomUUID();
    let nextWakeCalls = 0;
    let runOnceCalls = 0;
    let workedRuns = 0;
    let lastWakeAt: Date | null | undefined;
    let lastRunWorked: boolean | undefined;
    const readLastWakeAt = (): Date | null | undefined => lastWakeAt;

    const spiedWorkspace: ServerPlugin = {
      ...workspacePlugin,
      install(ctx) {
        const origWorkers = ctx.workers;
        workspacePlugin.install({
          ...ctx,
          ...(origWorkers
            ? {
                workers: {
                  register(plugin: string, loop: WorkerLoopDefinition) {
                    if (loop.id === "approval-lifecycle") {
                      origWorkers.register(plugin, {
                        ...loop,
                        async nextWakeAt(wakeCtx) {
                          const wakeAt = await loop.nextWakeAt!(wakeCtx);
                          nextWakeCalls += 1;
                          lastWakeAt = wakeAt;
                          return wakeAt;
                        },
                        async runOnce(runCtx) {
                          const worked = await loop.runOnce(runCtx);
                          runOnceCalls += 1;
                          if (worked) workedRuns += 1;
                          lastRunWorked = worked;
                          return worked;
                        },
                      });
                      return;
                    }
                    origWorkers.register(plugin, loop);
                  },
                } as typeof origWorkers,
              }
            : {}),
        });
      },
    };

    const wakeProbePlugin: ServerPlugin = {
      manifest: {
        name: "wakeprobe",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["wakeprobe:write"],
        publishes: [],
        subscribes: [],
        actions: ["wakeprobe.extSend", "wakeprobe.emitPendingResult"],
      },
      install({ actions }) {
        actions.register("wakeprobe", {
          name: "wakeprobe.extSend",
          description: "Non-workspace external-effect action to verify pendingApprovalId wake routing",
          permission: "wakeprobe:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: true,
          agentInvocable: true,
          input: z.strictObject({ target: z.string().min(1) }),
          output: z.strictObject({ ok: z.literal(true) }),
          handler: async () => ({ ok: true as const }),
        });

        actions.register("wakeprobe", {
          name: "wakeprobe.emitPendingResult",
          description: "Non-workspace mutation returning status=pending_approval to verify result wake routing",
          permission: "wakeprobe:write",
          mutation: true,
          riskTier: "internal_write",
          input: z.strictObject({ approvalId: z.uuid() }),
          output: z.strictObject({
            status: z.literal("pending_approval"),
            pendingApprovalId: z.uuid(),
          }),
          handler: async (input) => ({
            status: "pending_approval" as const,
            pendingApprovalId: input.approvalId,
          }),
        });
      },
    };

    const platform = createPlatform(url!, [
      teamPlugin,
      spiedWorkspace,
      wakeProbePlugin,
    ]);

    try {
      await platform.migrate();
      const now = new Date();
      await platform.db.insert(user).values({
        id: ownerId,
        name: "Wake Owner",
        email: `${ownerId}@example.test`,
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      });
      await setMembership(platform.db, organizationId, ownerId, "owner");

      const ownerPrincipal = {
        organizationId,
        actor: { kind: "user" as const, id: ownerId },
        permissions: [
          "agent:manage",
          "approval:read",
          "approval:manage",
          "configuration:publish",
          "wakeprobe:write",
        ],
      };

      const agentId = `agent:wake-${randomUUID().slice(0, 8)}`;
      await platform.runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Wake Probe Agent",
          description: "Triggers non-workspace pending approvals",
          responsibleUserId: ownerId,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        ownerPrincipal,
        randomUUID(),
      );

      // Start event-driven workers when no timed pending rows exist.
      platform.events.start({ mode: "event-driven" });
      platform.workers.start(organizationId, { mode: "event-driven" });

      for (let i = 0; i < 40 && nextWakeCalls < 1; i += 1) {
        await sleep(25);
      }
      assert.equal(runOnceCalls, 1);
      assert.equal(lastRunWorked, false);
      assert.equal(nextWakeCalls, 1);
      assert.equal(lastWakeAt, null);

      // Confirm zero idle polling when no timed pending approvals exist.
      await sleep(150);
      assert.equal(runOnceCalls, 1);
      assert.equal(nextWakeCalls, 1);

      // Publish Extra Check with expiresAfterHours=1 on wakeprobe.extSend.
      await platform.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            extraChecks: [
              {
                id: "wake-ttl-1h",
                name: "1h TTL on wakeprobe",
                enabled: true,
                actions: ["wakeprobe.extSend"],
                effect: "require_approval",
                expiresAfterHours: 1,
              },
            ],
          }),
          expectedRevision: null,
        },
        ownerPrincipal,
        randomUUID(),
      );

      // Wait for the policy.publish wake on workspace.* to settle, then record baseline.
      for (let i = 0; i < 40 && nextWakeCalls < 2; i += 1) {
        await sleep(25);
      }
      const wakesBeforeExtSend = nextWakeCalls;
      const runsBeforeExtSend = runOnceCalls;

      // Creating a timed pending approval on a non-workspace plugin emits
      // "workspace.approval.requested" via collectWakeActionNames and wakes approval-lifecycle.
      const pending = PendingApprovalOutcome.parse(
        await platform.runtime.execute(
          "wakeprobe.extSend",
          { target: "ext@example.test" },
          {
            organizationId,
            actor: { kind: "agent", id: agentId },
            permissions: ["wakeprobe:write"],
          },
          randomUUID(),
        ),
      );

      for (let i = 0; i < 40 && nextWakeCalls <= wakesBeforeExtSend; i += 1) {
        await sleep(25);
      }
      assert.equal(nextWakeCalls, wakesBeforeExtSend + 1);
      assert.equal(runOnceCalls, runsBeforeExtSend + 1);
      const wakeDate = readLastWakeAt();
      assert.ok(wakeDate instanceof Date);

      const pendingView = WorkspaceApproval.parse(
        await platform.runtime.execute(
          "workspace.approval.get",
          { id: pending.approvalId },
          ownerPrincipal,
        ),
      );
      assert.ok(pendingView.expiresAt);
      assert.equal(
        wakeDate.getTime(),
        Date.parse(pendingView.expiresAt) + 5,
      );

      // Timer is armed for ~1h in the future; confirm zero idle polling.
      await sleep(150);
      assert.equal(nextWakeCalls, wakesBeforeExtSend + 1);
      assert.equal(runOnceCalls, runsBeforeExtSend + 1);

      // Backdate expiresAt to simulate an overdue row, then trigger a non-workspace
      // mutation returning status="pending_approval" so collectWakeActionNames wakes
      // approval-lifecycle and sweeps the overdue row to "expired".
      await platform.db
        .update(workspaceApprovals)
        .set({ expiresAt: sql`clock_timestamp() - interval '1 minute'` })
        .where(
          and(
            eq(workspaceApprovals.organizationId, organizationId),
            eq(workspaceApprovals.id, pending.approvalId),
          ),
        );

      const wakesBeforePendingResult = nextWakeCalls;
      const workedBeforePendingResult = workedRuns;
      await platform.runtime.execute(
        "wakeprobe.emitPendingResult",
        { approvalId: randomUUID() },
        ownerPrincipal,
        randomUUID(),
      );

      for (let i = 0; i < 40 && nextWakeCalls <= wakesBeforePendingResult; i += 1) {
        await sleep(25);
      }
      assert.equal(workedRuns, workedBeforePendingResult + 1);
      assert.equal(lastRunWorked, false);
      assert.equal(nextWakeCalls, wakesBeforePendingResult + 1);
      assert.equal(readLastWakeAt(), null);

      const expiredView = WorkspaceApproval.parse(
        await platform.runtime.execute(
          "workspace.approval.get",
          { id: pending.approvalId },
          ownerPrincipal,
        ),
      );
      assert.equal(expiredView.status, "expired");
      assert.equal(expiredView.resolvedBy, "system:expiry");
    } finally {
      await platform.close();
    }
  },
);

test("collectWakeActionNames routes pendingApprovalId, pending_veto, runNow, veto, and vetoSweep executions", () => {
  const pendingVetoWake = collectWakeActionNames({
    organizationId: "org-1",
    action: "broadcasts.campaign.schedule",
    touched: [],
    input: {},
    result: {
      status: "pending_approval",
      approvalId: "11111111-1111-4111-8111-111111111111",
      autoRunsAt: "2026-12-19T02:00:00.000Z",
    },
    pendingApprovalId: "11111111-1111-4111-8111-111111111111",
  });
  assert.ok(pendingVetoWake.includes("broadcasts.campaign.schedule"));
  assert.ok(pendingVetoWake.includes("workspace.approval.requested"));

  const runNowWake = collectWakeActionNames({
    organizationId: "org-1",
    action: "workspace.approval.runNow",
    touched: [{ module: "broadcasts", type: "campaign", id: "camp-1" }],
    input: {},
    result: { action: "broadcasts.campaign.schedule" },
  });
  assert.ok(runNowWake.includes("workspace.approval.runNow"));
  assert.ok(runNowWake.includes("broadcasts.campaign.schedule"));

  const vetoWake = collectWakeActionNames({
    organizationId: "org-1",
    action: "workspace.approval.veto",
    touched: [],
    input: {},
    result: { action: "broadcasts.campaign.schedule", status: "vetoed" },
  });
  assert.deepEqual(vetoWake, ["workspace.approval.veto"]);

  const plainRejectWake = collectWakeActionNames({
    organizationId: "org-1",
    action: "workspace.approval.reject",
    touched: [],
    input: { id: "11111111-1111-4111-8111-111111111111" },
    result: { action: "broadcasts.campaign.schedule", status: "rejected" },
  });
  assert.deepEqual(plainRejectWake, ["workspace.approval.reject"]);

  const redraftRejectWake = collectWakeActionNames({
    organizationId: "org-1",
    action: "workspace.approval.reject",
    touched: [],
    input: {
      id: "11111111-1111-4111-8111-111111111111",
      requestRedraft: true,
      redraftFeedback: "Please tighten tone",
    },
    result: { action: "broadcasts.campaign.schedule", status: "rejected" },
  });
  assert.deepEqual(redraftRejectWake, [
    "workspace.approval.reject",
    "workspace.approval.redraft_requested",
  ]);

  const noopSweepWake = collectWakeActionNames({
    organizationId: "org-1",
    action: "workspace.approval.expireSweep",
    touched: [],
    input: {},
    result: {
      expiredCount: 0,
      vetoExecutedCount: 0,
      vetoEscalatedCount: 0,
    },
  });
  assert.deepEqual(noopSweepWake, ["workspace.approval.expireSweep"]);

  const expiryOnlySweepWake = collectWakeActionNames({
    organizationId: "org-1",
    action: "workspace.approval.expireSweep",
    touched: [],
    input: {},
    result: {
      expiredCount: 1,
      vetoExecutedCount: 0,
      vetoEscalatedCount: 0,
    },
  });
  assert.ok(expiryOnlySweepWake.includes("workspace.approval.expireSweep"));
  assert.ok(expiryOnlySweepWake.includes("workspace.approval.expired"));

  const escalatedOnlySweepWake = collectWakeActionNames({
    organizationId: "org-1",
    action: "workspace.approval.expireSweep",
    touched: [],
    input: {},
    result: {
      expiredCount: 0,
      vetoExecutedCount: 0,
      vetoEscalatedCount: 1,
    },
  });
  assert.ok(escalatedOnlySweepWake.includes("workspace.approval.expired"));

  const vetoSweepWake = collectWakeActionNames({
    organizationId: "org-1",
    action: "workspace.approval.expireSweep",
    touched: [{ module: "broadcasts", type: "campaign", id: "camp-2" }],
    input: {},
    result: {
      expiredCount: 0,
      vetoExecutedCount: 1,
      vetoEscalatedCount: 0,
    },
  });
  assert.ok(vetoSweepWake.includes("workspace.approval.expireSweep"));
  assert.ok(vetoSweepWake.includes("broadcasts.campaign.vetoElapsed"));
  assert.equal(vetoSweepWake.includes("workspace.approval.expired"), false);
});

test(
  "expiry-only workspace.approval.expireSweep emits workspace.approval.expired and wakes listeners without waking on 0-count sweeps",
  { skip },
  async () => {
    const organizationId = `expiry-wake-${randomUUID()}`;
    const ownerId = randomUUID();
    let automationsRunOnceCalls = 0;

    const automationsProbePlugin: ServerPlugin = {
      manifest: {
        name: "automations",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["automations:read"],
        publishes: [],
        subscribes: [],
        actions: [],
      },
      install({ workers }) {
        workers?.register("automations", {
          id: "scheduled-jobs",
          description: "Wakes on workspace.approval.expired",
          wakeActions: ["workspace.approval.expired"],
          async nextWakeAt() {
            return null;
          },
          async runOnce() {
            automationsRunOnceCalls += 1;
            return false;
          },
        });
      },
    };

    const wakeProbePlugin: ServerPlugin = {
      manifest: {
        name: "wakeprobe",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["wakeprobe:write"],
        publishes: [],
        subscribes: [],
        actions: ["wakeprobe.extSend"],
      },
      install({ actions }) {
        actions.register("wakeprobe", {
          name: "wakeprobe.extSend",
          description: "Creates pending approval to test expiry-only sweep wake",
          permission: "wakeprobe:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: true,
          agentInvocable: true,
          input: z.strictObject({ target: z.string().min(1) }),
          output: z.strictObject({ ok: z.literal(true) }),
          handler: async () => ({ ok: true as const }),
        });
      },
    };

    const platform = createPlatform(url!, [
      teamPlugin,
      workspacePlugin,
      automationsProbePlugin,
      wakeProbePlugin,
    ]);

    try {
      await platform.migrate();
      const now = new Date();
      await platform.db.insert(user).values({
        id: ownerId,
        name: "Expiry Wake Owner",
        email: `${ownerId}@example.test`,
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      });
      await setMembership(platform.db, organizationId, ownerId, "owner");

      const ownerPrincipal = {
        organizationId,
        actor: { kind: "user" as const, id: ownerId },
        permissions: [
          "agent:manage",
          "app:manage",
          "approval:read",
          "approval:manage",
          "configuration:publish",
          "wakeprobe:write",
        ],
      };

      await platform.runtime.execute(
        "workspace.app.enable",
        { appId: "automations" },
        ownerPrincipal,
        randomUUID(),
      );

      const agentId = `agent:expiry-${randomUUID().slice(0, 8)}`;
      await platform.runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Expiry Wake Agent",
          description: "Creates timed pending approval for expiry wake test",
          responsibleUserId: ownerId,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        ownerPrincipal,
        randomUUID(),
      );

      await platform.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            extraChecks: [
              {
                id: "expiry-ttl-1h",
                name: "1h TTL on wakeprobe",
                enabled: true,
                actions: ["wakeprobe.extSend"],
                effect: "require_approval",
                expiresAfterHours: 1,
              },
            ],
          }),
          expectedRevision: null,
        },
        ownerPrincipal,
        randomUUID(),
      );

      platform.workers.start(organizationId, { mode: "event-driven" });

      for (let i = 0; i < 40 && automationsRunOnceCalls < 1; i += 1) {
        await sleep(25);
      }
      assert.equal(automationsRunOnceCalls, 1);

      // 0-count expireSweep must not wake listeners.
      const noopSweep = (await platform.runtime.execute(
        "workspace.approval.expireSweep",
        { limit: 10 },
        {
          organizationId,
          actor: { kind: "service", id: "workspace:approval-lifecycle" },
          permissions: ["approval:manage"],
        },
        randomUUID(),
      )) as { expiredCount: number };
      assert.equal(noopSweep.expiredCount, 0);
      await sleep(150);
      assert.equal(automationsRunOnceCalls, 1);

      const pending = PendingApprovalOutcome.parse(
        await platform.runtime.execute(
          "wakeprobe.extSend",
          { target: "ext@example.test" },
          {
            organizationId,
            actor: { kind: "agent", id: agentId },
            permissions: ["wakeprobe:write"],
          },
          randomUUID(),
        ),
      );

      await platform.db
        .update(workspaceApprovals)
        .set({ expiresAt: sql`clock_timestamp() - interval '1 minute'` })
        .where(
          and(
            eq(workspaceApprovals.organizationId, organizationId),
            eq(workspaceApprovals.id, pending.approvalId),
          ),
        );

      const runsBeforeExpirySweep = automationsRunOnceCalls;
      const expirySweep = (await platform.runtime.execute(
        "workspace.approval.expireSweep",
        { limit: 10 },
        {
          organizationId,
          actor: { kind: "service", id: "workspace:approval-lifecycle" },
          permissions: ["approval:manage"],
        },
        randomUUID(),
      )) as { expiredCount: number };
      assert.equal(expirySweep.expiredCount, 1);

      for (
        let i = 0;
        i < 40 && automationsRunOnceCalls <= runsBeforeExpirySweep;
        i += 1
      ) {
        await sleep(25);
      }
      assert.ok(
        automationsRunOnceCalls > runsBeforeExpirySweep,
        "expected listener for workspace.approval.expired to wake after expiry-only expireSweep",
      );
    } finally {
      await platform.close();
    }
  },
);

test(
  "real workspace.approval.expireSweep execution emits broadcasts.campaign.vetoElapsed via touched records and wakes downstream broadcasts worker",
  { skip },
  async () => {
    const organizationId = `veto-wake-${randomUUID()}`;
    const ownerId = randomUUID();
    const campaignId = randomUUID();
    let broadcastsRunOnceCalls = 0;
    let scheduledCampaignCalls = 0;

    const broadcastsProbePlugin: ServerPlugin = {
      manifest: {
        name: "broadcasts",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["broadcasts:write"],
        publishes: [],
        subscribes: [],
        actions: ["broadcasts.campaign.schedule"],
      },
      install({ actions, workers }) {
        actions.register("broadcasts", {
          name: "broadcasts.campaign.schedule",
          description: "Test action touching a broadcasts campaign record on veto execution",
          permission: "broadcasts:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: true,
          agentInvocable: true,
          allowPolicyGrant: true,
          approvalPolicyFacts: async () => ({
            audienceDefinitionHash: "audhash_1234567890abcdef",
            senderId: "sender-1",
            recipientCount: 10,
            recipientScope: "pinned_audience",
          }),
          input: z.strictObject({ campaignId: z.string().min(1) }),
          output: z.strictObject({
            scheduled: z.literal(true),
            campaignId: z.string(),
          }),
          handler: async (input, ctx) => {
            scheduledCampaignCalls += 1;
            ctx.touch?.({
              module: "broadcasts",
              type: "campaign",
              id: input.campaignId,
            });
            return { scheduled: true as const, campaignId: input.campaignId };
          },
        });

        workers?.register("broadcasts", {
          id: "campaign-sender",
          description: "Wakes on broadcasts.campaign.vetoElapsed",
          wakeActions: ["broadcasts.campaign.vetoElapsed"],
          async nextWakeAt() {
            return null;
          },
          async runOnce() {
            broadcastsRunOnceCalls += 1;
            return false;
          },
        });
      },
    };

    const platform = createPlatform(url!, [
      teamPlugin,
      // This test runs expireSweep explicitly and inspects its receipt. Keep
      // the background approval worker from claiming the same due row first.
      {
        ...workspacePlugin,
        install({ workers: _workers, ...context }) {
          workspacePlugin.install(context);
        },
      },
      broadcastsProbePlugin,
    ]);

    try {
      await platform.migrate();
      const now = new Date();
      await platform.db.insert(user).values({
        id: ownerId,
        name: "Veto Wake Owner",
        email: `${ownerId}@example.test`,
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
      });
      await setMembership(platform.db, organizationId, ownerId, "owner");

      const ownerPrincipal = {
        organizationId,
        actor: { kind: "user" as const, id: ownerId },
        permissions: [
          "agent:manage",
          "app:manage",
          "approval:read",
          "approval:manage",
          "configuration:publish",
          "broadcasts:write",
        ],
      };

      await platform.runtime.execute(
        "workspace.app.enable",
        { appId: "broadcasts" },
        ownerPrincipal,
        randomUUID(),
      );

      const agentId = `agent:veto-${randomUUID().slice(0, 8)}`;
      await platform.runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Veto Wake Agent",
          description: "Schedules campaign under bounded veto_window trust grant",
          responsibleUserId: ownerId,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        ownerPrincipal,
        randomUUID(),
      );

      await platform.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            trustGrants: [
              {
                id: "grant-broadcasts-veto",
                name: "Broadcasts 5m veto window",
                enabled: true,
                actor: { kind: "agent", agentId },
                action: "broadcasts.campaign.schedule",
                mode: "veto_window",
                vetoWindowMinutes: 5,
                duration: "30d",
                expiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
                budget: {
                  maxExecutionsPerWindow: 5,
                  windowHours: 24,
                  maxRecipientsPerExecution: 10,
                },
                pinnedScope: {
                  audienceDefinitionHash: "audhash_1234567890abcdef",
                  senderIds: ["sender-1"],
                  allowedRecipientScope: "pinned_audience",
                },
                createdByUserId: ownerId,
              },
            ],
          }),
          expectedRevision: null,
        },
        ownerPrincipal,
        randomUUID(),
      );

      platform.workers.start(organizationId, { mode: "event-driven" });

      for (let i = 0; i < 40 && broadcastsRunOnceCalls < 1; i += 1) {
        await sleep(25);
      }
      assert.equal(broadcastsRunOnceCalls, 1);

      const pending = PendingApprovalOutcome.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.schedule",
          { campaignId },
          {
            organizationId,
            actor: { kind: "agent", id: agentId },
            permissions: ["broadcasts:write"],
          },
          randomUUID(),
        ),
      );
      assert.ok(pending.autoRunsAt);

      const pendingView = WorkspaceApproval.parse(
        await platform.runtime.execute(
          "workspace.approval.get",
          { id: pending.approvalId },
          ownerPrincipal,
        ),
      );
      assert.equal(pendingView.status, "pending_veto");

      await platform.db.insert(workspaceNotificationDeliveries).values({
        organizationId,
        id: randomUUID(),
        kind: "approval-veto-window",
        provider: "slack",
        connectionId: "conn-slack-veto-wake",
        subjectId: pending.approvalId,
        subjectVersion: pendingView.version,
        recipientId: ownerId,
        address: "C01234567",
        status: "sent",
        sentAt: sql`clock_timestamp() - interval '5 minutes 30 seconds'`,
      });

      await platform.db
        .update(workspaceApprovals)
        .set({
          requestedAt: sql`clock_timestamp() - interval '6 minutes'`,
          vetoExpiresAt: sql`clock_timestamp() - interval '1 minute'`,
        })
        .where(
          and(
            eq(workspaceApprovals.organizationId, organizationId),
            eq(workspaceApprovals.id, pending.approvalId),
          ),
        );

      const broadcastsRunsBeforeSweep = broadcastsRunOnceCalls;
      const sweepReceiptKey = randomUUID();
      const sweepResult = (await platform.runtime.execute(
        "workspace.approval.expireSweep",
        { limit: 10 },
        {
          organizationId,
          actor: { kind: "service", id: "workspace:approval-lifecycle" },
          permissions: ["approval:manage"],
        },
        sweepReceiptKey,
      )) as {
        expiredCount: number;
        vetoExecutedCount?: number;
        vetoEscalatedCount?: number;
      };

      const [rowAfter] = await platform.db
        .select()
        .from(workspaceApprovals)
        .where(eq(workspaceApprovals.id, pending.approvalId));
      assert.deepEqual(
        {
          sweepResult,
          scheduledCampaignCalls,
          status: rowAfter?.status,
          vetoAttempts: rowAfter?.vetoAttempts,
          deliveryEscalationRequired: rowAfter?.deliveryEscalationRequired,
        },
        {
          sweepResult: {
            expiredCount: 0,
            vetoExecutedCount: 1,
            vetoEscalatedCount: 0,
            grantLifecycleUpdatedCount: 0,
            executedActions: ["broadcasts.campaign.schedule"],
          },
          scheduledCampaignCalls: 1,
          status: "approved",
          vetoAttempts: 0,
          deliveryEscalationRequired: false,
        },
      );

      const [sweepReceipt] = await platform.db
        .select({ touched: actionReceipts.touched })
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, organizationId),
            eq(actionReceipts.key, sweepReceiptKey),
          ),
        )
        .limit(1);
      assert.ok(sweepReceipt);
      assert.ok(
        sweepReceipt.touched.some(
          (ref) =>
            ref.module === "broadcasts" &&
            ref.type === "campaign" &&
            ref.id === campaignId,
        ),
      );

      const wakeActions = collectWakeActionNames({
        organizationId,
        action: "workspace.approval.expireSweep",
        input: { limit: 10 },
        result: sweepResult,
        touched: sweepReceipt.touched,
      });
      assert.ok(wakeActions.includes("broadcasts.campaign.vetoElapsed"));

      for (
        let i = 0;
        i < 40 && broadcastsRunOnceCalls <= broadcastsRunsBeforeSweep;
        i += 1
      ) {
        await sleep(25);
      }
      assert.ok(
        broadcastsRunOnceCalls > broadcastsRunsBeforeSweep,
        "expected downstream broadcasts worker loop to wake after veto-elapsed sweep",
      );

      const approvedView = WorkspaceApproval.parse(
        await platform.runtime.execute(
          "workspace.approval.get",
          { id: pending.approvalId },
          ownerPrincipal,
        ),
      );
      assert.equal(approvedView.status, "approved");
      assert.equal(approvedView.resolvedBy, "system:veto-elapsed");
    } finally {
      await platform.close();
    }
  },
);
