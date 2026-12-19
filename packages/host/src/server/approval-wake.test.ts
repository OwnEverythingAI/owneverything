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
  workspaceApprovals,
  type ServerPlugin,
  type WorkerLoopDefinition,
} from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { user } from "@owneverything/core/auth";
import { teamPlugin } from "@owneverything/core/auth/team";
import { workspacePlugin } from "@owneverything/core/workspace";
import { createPlatform } from "./platform.ts";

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
