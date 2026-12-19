import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ClaimApprovalCheckpointResumeResult,
  ClaimPairedScheduledRunsResult,
  DeletedScheduledJob,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  RequestApprovalCheckpointResult,
  ScheduledJob,
  ScheduledJobList,
  ScheduledJobRun,
  ScheduledJobRunList,
  ScheduleStandingPort,
  ScriptRunnerPort,
  WorkspaceApproval,
  type ScriptRunnerExecutionInput,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  PluginRegistry,
  PortRegistry,
  PostgresOutboxEventBus,
  WorkerLoopRegistry,
  createDb,
  migrateCore,
  personalMcpTokens,
  personalTokenHash,
  setWorkspaceAppEnabled,
  workspaceApprovals,
  type Db,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import { serviceId } from "./index.ts";
import { scheduledJobs, scheduledRuns } from "./schema.ts";
import {
  computeScheduleDefinitionHash,
  createAutomationsPlugin,
  nextScheduledJobWakeAt,
  parseGatekeeperOutput,
  runScheduledJobsOnce,
} from "./server.ts";

test("parseGatekeeperOutput handles silent ticks, JSON wake payloads, plain text, and non-zero exits", () => {
  assert.deepEqual(parseGatekeeperOutput(0, "", "agent:ops"), {
    outcome: "silent_tick",
    wakeAgent: false,
    stdoutSummary: null,
  });
  assert.deepEqual(parseGatekeeperOutput(0, "   \n\t  ", "agent:ops"), {
    outcome: "silent_tick",
    wakeAgent: false,
    stdoutSummary: null,
  });
  assert.deepEqual(
    parseGatekeeperOutput(0, '{"wakeAgent":false,"reason":"no changes"}', "agent:ops"),
    {
      outcome: "silent_tick",
      wakeAgent: false,
      stdoutSummary: '{"wakeAgent":false,"reason":"no changes"}',
    },
  );
  assert.deepEqual(
    parseGatekeeperOutput(
      0,
      JSON.stringify({
        wakeAgent: true,
        prompt: "Review new items",
        payload: { count: 4 },
      }),
      null,
    ),
    {
      outcome: "succeeded",
      wakeAgent: true,
      prompt: "Review new items",
      payload: { count: 4 },
      stdoutSummary:
        '{"wakeAgent":true,"prompt":"Review new items","payload":{"count":4}}',
    },
  );
  assert.deepEqual(parseGatekeeperOutput(0, "3 anomalies detected", "agent:ops"), {
    outcome: "succeeded",
    wakeAgent: true,
    prompt: "3 anomalies detected",
    stdoutSummary: "3 anomalies detected",
  });
  assert.deepEqual(parseGatekeeperOutput(0, "3 anomalies detected", null), {
    outcome: "succeeded",
    wakeAgent: false,
    prompt: "3 anomalies detected",
    stdoutSummary: "3 anomalies detected",
  });
  assert.deepEqual(parseGatekeeperOutput(1, '{"wakeAgent":true}', "agent:ops"), {
    outcome: "failed",
    wakeAgent: false,
    stdoutSummary: '{"wakeAgent":true}',
  });
});

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
let db: Db;
let closeDb: (() => Promise<void>) | undefined;

const rolePermissions = {
  owner: [
    ...workspacePlugin.manifest.permissions,
    "automations:read",
    "automations:paired",
    "configuration:publish",
  ],
  editor: [
    "approval:checkpoint",
    "automations:read",
    "automations:paired",
  ],
  viewer: ["automations:read"],
} as const;

before(async () => {
  if (!url) return;
  ({ db, close: closeDb } = createDb(url));
  await migrateCore(db);
  await createAutomationsPlugin({ rolePermissions }).migrate?.(db);
});

after(async () => {
  await closeDb?.();
});

async function seedMember(
  organizationId: string,
  role: "owner" | "editor" | "viewer",
): Promise<Principal> {
  const id = randomUUID();
  await db.execute(sql`
    insert into auth_user (id, name, email, email_verified, created_at, updated_at)
    values (${id}, ${`Sched ${role}`}, ${`${id}@example.test`}, false, now(), now())
  `);
  await db.execute(sql`
    insert into memberships (organization_id, user_id, version, role)
    values (${organizationId}, ${id}, 1, ${role})
  `);
  return {
    organizationId,
    actor: { kind: "user", id },
    permissions: [...rolePermissions[role]],
  };
}

function buildModuleHarness(
  scriptPlugin?: ServerPlugin,
  extraPlugins: readonly ServerPlugin[] = [],
  grants: {
    readonly owner: readonly string[];
    readonly editor: readonly string[];
    readonly viewer: readonly string[];
  } = rolePermissions,
) {
  const plugins = new PluginRegistry();
  const configurations = new ConfigurationRegistry();
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db);
  const ports = new PortRegistry(plugins);
  const workers = new WorkerLoopRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);
  const automations = createAutomationsPlugin({ rolePermissions: grants });

  for (const plugin of [
    workspacePlugin,
    automations,
    ...(scriptPlugin ? [scriptPlugin] : []),
    ...extraPlugins,
  ]) {
    plugins.register(plugin.manifest);
    plugin.install({
      actions,
      configurations,
      attributes,
      bus: bus.forSubscriber(plugin.manifest.name),
      execute: runtime.execute.bind(runtime),
      ports,
      workers,
    });
  }

  return { runtime, ports, workers };
}

test(
  "scheduled jobs module integration: TZ cron, one-shot, nextWakeAt, script sandbox, silent tick, paired owner isolation, offline expiry, and checkpoint resume",
  { skip },
  async () => {
    let scriptMode: "silent" | "text" | "fail" = "silent";
    const scriptCalls: ScriptRunnerExecutionInput[] = [];
    const scriptPlugin: ServerPlugin = {
      manifest: {
        name: "test-script-runner",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [ScriptRunnerPort.key],
      },
      install({ ports }) {
        ports.provide("test-script-runner", ScriptRunnerPort, {
          async run(input) {
            scriptCalls.push(input);
            if (scriptMode === "silent") return { exitCode: 0, stdout: "" };
            if (scriptMode === "text") return { exitCode: 0, stdout: "ok output" };
            return { exitCode: 1, stdout: "", stderr: "script failed" };
          },
        });
      },
    };

    const { runtime, ports } = buildModuleHarness(scriptPlugin);
    const organizationId = randomUUID();
    await setWorkspaceAppEnabled(db, organizationId, "automations", true);

    const ownerA = await seedMember(organizationId, "owner");
    const ownerB = await seedMember(organizationId, "owner");
    const editor = await seedMember(organizationId, "editor");
    const viewer = await seedMember(organizationId, "viewer");

    const callAs =
      (principal: Principal) => (name: string, input: unknown) =>
        runtime.execute(name, input, principal, randomUUID());

    // Idle nextWakeAt is null.
    assert.equal(await nextScheduledJobWakeAt({ db, organizationId }), null);

    // Invalid IANA TZ & impossible date rejected.
    await assert.rejects(
      callAs(ownerA)("automations.schedule.create", {
        name: "Bad TZ",
        scheduleKind: "cron",
        cronExpression: "0 9 * * *",
        timeZone: "Invalid/Zone",
        mode: "script",
        scriptConfig: { commandId: "noop" },
      }),
      (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );
    await assert.rejects(
      callAs(ownerA)("automations.schedule.create", {
        name: "Impossible Date",
        scheduleKind: "cron",
        cronExpression: "0 0 31 2 *",
        timeZone: "America/New_York",
        mode: "script",
        scriptConfig: { commandId: "noop" },
      }),
      (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    // Create IANA TZ cron schedule + check nextWakeAt + pause/resume.
    const cronJob = ScheduledJob.parse(
      await callAs(ownerA)("automations.schedule.create", {
        name: "NY Script Check",
        scheduleKind: "cron",
        cronExpression: "30 2 * * *",
        timeZone: "America/New_York",
        mode: "script",
        scriptConfig: { commandId: "check" },
      }),
    );
    assert.ok(cronJob.nextRunAt);
    assert.ok((await nextScheduledJobWakeAt({ db, organizationId })) instanceof Date);

    const paused = ScheduledJob.parse(
      await callAs(ownerA)("automations.schedule.pause", {
        id: cronJob.id,
        expectedVersion: cronJob.version,
      }),
    );
    assert.ok(paused.pausedAt);
    assert.equal(await nextScheduledJobWakeAt({ db, organizationId }), null);

    const resumed = ScheduledJob.parse(
      await callAs(ownerA)("automations.schedule.resume", {
        id: cronJob.id,
        expectedVersion: paused.version,
      }),
    );
    assert.equal(resumed.pausedAt, null);

    // Force cronJob due and runScheduledJobsOnce -> silent_tick.
    await db
      .update(scheduledJobs)
      .set({ nextRunAt: new Date(Date.now() - 60_000).toISOString() })
      .where(
        and(
          eq(scheduledJobs.organizationId, organizationId),
          eq(scheduledJobs.id, cronJob.id),
        ),
      );
    scriptMode = "silent";
    const worked = await runScheduledJobsOnce(
      { db, runtime, ports, grants: rolePermissions },
      organizationId,
    );
    assert.equal(worked, true);
    const cronRuns = ScheduledJobRunList.parse(
      await callAs(ownerA)("automations.schedule.runs", { scheduleId: cronJob.id }),
    );
    assert.equal(cronRuns.runs.length, 1);
    assert.equal(cronRuns.runs[0]!.status, "silent_tick");

    // One-shot "once" with runAt in the past fires once and disables job.
    const onceJob = ScheduledJob.parse(
      await callAs(ownerA)("automations.schedule.create", {
        name: "Once Run",
        scheduleKind: "once",
        runAt: new Date(Date.now() - 5000).toISOString(),
        mode: "script",
        scriptConfig: { commandId: "once-cmd" },
      }),
    );
    scriptMode = "text";
    await runScheduledJobsOnce(
      { db, runtime, ports, grants: rolePermissions },
      organizationId,
    );
    const listAfterOnce = ScheduledJobList.parse(
      await callAs(ownerA)("automations.schedule.list", {}),
    );
    const updatedOnce = listAfterOnce.schedules.find((s) => s.id === onceJob.id)!;
    assert.equal(updatedOnce.enabled, false);
    assert.equal(updatedOnce.nextRunAt, null);
    assert.equal(updatedOnce.lastOutcome, "succeeded");

    // Idle poll mode writes ZERO action_receipts rows.
    const receiptsBeforeIdle = (await db.execute(
      sql`select count(*)::int as c from action_receipts where organization_id = ${organizationId}`,
    )) as unknown as Array<{ c: number }>;
    assert.equal(
      await runScheduledJobsOnce(
        { db, runtime, ports, grants: rolePermissions },
        organizationId,
      ),
      false,
    );
    const receiptsAfterIdle = (await db.execute(
      sql`select count(*)::int as c from action_receipts where organization_id = ${organizationId}`,
    )) as unknown as Array<{ c: number }>;
    assert.equal(
      receiptsAfterIdle[0]!.c,
      receiptsBeforeIdle[0]!.c,
      "idle poll must write zero action_receipts",
    );

    // Paired desktop ownership invariant: admin cannot push paired_desktop schedule onto another user.
    await assert.rejects(
      callAs(ownerA)("automations.schedule.create", {
        name: "Push Onto Editor Denied",
        scheduleKind: "once",
        delaySeconds: 300,
        mode: "script",
        executionTarget: "paired_desktop",
        ownerUserId: editor.actor.id,
        scriptConfig: { commandId: "noop" },
      }),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Paired desktop ownership & checkpoint resume flow (owned by ownerA).
    const pairedJob = ScheduledJob.parse(
      await callAs(ownerA)("automations.schedule.create", {
        name: "Owner A Paired Job",
        scheduleKind: "once",
        delaySeconds: 300,
        mode: "script",
        executionTarget: "paired_desktop",
        prompt: "Secret paired prompt",
        scriptConfig: {
          steps: [
            { title: "Prep", kind: "script", spec: { scriptPath: "./prep.sh" } },
            {
              title: "Deploy",
              kind: "script",
              spec: { scriptPath: "./deploy.sh" },
              requiresApproval: true,
            },
          ],
          timeoutMs: 60_000,
        },
      }),
    );
    assert.equal(pairedJob.ownerUserId, ownerA.actor.id);
    const pairedRun = ScheduledJobRun.parse(
      await callAs(ownerA)("automations.schedule.trigger", { id: pairedJob.id }),
    );
    assert.equal(pairedRun.leaseToken, null);

    // Viewer denied, Owner B & Editor see 0 on claimPaired, and list redacts prompt/scriptConfig for non-owners.
    await assert.rejects(
      callAs(viewer)("automations.schedule.claimPaired", {}),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
    assert.equal(
      ClaimPairedScheduledRunsResult.parse(
        await callAs(ownerB)("automations.schedule.claimPaired", {}),
      ).runs.length,
      0,
    );
    assert.equal(
      ClaimPairedScheduledRunsResult.parse(
        await callAs(editor)("automations.schedule.claimPaired", {}),
      ).runs.length,
      0,
    );
    const listAsOwnerB = ScheduledJobList.parse(
      await callAs(ownerB)("automations.schedule.list", {}),
    ).schedules.find((s) => s.id === pairedJob.id)!;
    assert.equal(listAsOwnerB.prompt, "");
    assert.equal(listAsOwnerB.scriptConfig, null);

    // Non-owner cannot update, pause, resume, trigger, or delete another active owner's paired_desktop job.
    await assert.rejects(
      callAs(ownerB)("automations.schedule.update", {
        id: pairedJob.id,
        expectedVersion: pairedJob.version,
        executionTarget: "cloud",
      }),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      callAs(ownerB)("automations.schedule.pause", {
        id: pairedJob.id,
        expectedVersion: pairedJob.version,
      }),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      callAs(ownerB)("automations.schedule.resume", {
        id: pairedJob.id,
        expectedVersion: pairedJob.version,
      }),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      callAs(ownerB)("automations.schedule.trigger", {
        id: pairedJob.id,
      }),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );
    await assert.rejects(
      callAs(ownerB)("automations.schedule.delete", {
        id: pairedJob.id,
        expectedVersion: pairedJob.version,
      }),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    const claimed = ClaimPairedScheduledRunsResult.parse(
      await callAs(ownerA)("automations.schedule.claimPaired", {}),
    );
    assert.equal(claimed.runs.length, 1);
    assert.equal(claimed.runs[0]!.run.id, pairedRun.id);
    const leaseToken = claimed.runs[0]!.run.leaseToken!;
    assert.ok(leaseToken);

    // automations.schedule.runs must NEVER expose leaseToken!
    const runsWhileClaimed = ScheduledJobRunList.parse(
      await callAs(ownerA)("automations.schedule.runs", { scheduleId: pairedJob.id }),
    );
    assert.equal(runsWhileClaimed.runs[0]!.leaseToken, null);

    const cp = RequestApprovalCheckpointResult.parse(
      await callAs(ownerA)("workspace.approval.requestCheckpoint", {
        checkpoint: {
          pipelineId: `schedule:${pairedJob.id}`,
          scheduleId: pairedJob.id,
          scheduleRunId: pairedRun.id,
          stepIndex: 1,
          totalSteps: 2,
          stepTitle: "Deploy",
          commandPreview: "./deploy.sh",
          remainingSteps: [
            {
              stepIndex: 1,
              title: "Deploy",
              kind: "script",
              spec: { scriptPath: "./deploy.sh" },
            },
          ],
          resumeContext: {},
        },
      }),
    );

    const pausedPaired = ScheduledJobRun.parse(
      await callAs(ownerA)("automations.schedule.reportPaired", {
        runId: pairedRun.id,
        leaseToken,
        approvalId: cp.approvalId,
        pausedForApproval: true,
      }),
    );
    assert.equal(pausedPaired.status, "paused_approval");
    assert.equal(pausedPaired.leaseToken, null);

    const approved = WorkspaceApproval.parse(
      await callAs(ownerA)("workspace.approval.approve", {
        id: cp.approvalId,
        expectedVersion: 1,
      }),
    );
    assert.equal(approved.checkpointState, "ready_to_resume");

    const resumedCp = ClaimApprovalCheckpointResumeResult.parse(
      await callAs(ownerA)("workspace.approval.claimResume", {
        id: cp.approvalId,
        expectedVersion: approved.version,
      }),
    );
    assert.equal(resumedCp.checkpoint.scheduleRunId, pairedRun.id);

    // Mismatched approvalId on reportPaired is rejected with CONFLICT.
    await assert.rejects(
      callAs(ownerA)("automations.schedule.reportPaired", {
        runId: pairedRun.id,
        leaseToken,
        approvalId: randomUUID(),
        exitCode: 0,
        stdout: "Should mismatch",
      }),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    const completed = ScheduledJobRun.parse(
      await callAs(ownerA)("automations.schedule.reportPaired", {
        runId: pairedRun.id,
        leaseToken,
        approvalId: cp.approvalId,
        exitCode: 0,
        stdout: "Deployed successfully",
      }),
    );
    assert.equal(completed.status, "succeeded");
    assert.equal(completed.leaseToken, null);
    assert.equal(completed.stdoutSummary, "Deployed successfully");
    // Non-owner cannot read paired stdoutSummary via runs list.
    const runsAsOwnerB = ScheduledJobRunList.parse(
      await callAs(ownerB)("automations.schedule.runs", { scheduleId: pairedJob.id }),
    );
    assert.equal(runsAsOwnerB.runs.find((r) => r.id === pairedRun.id)?.stdoutSummary, null);

    // Offline expiry sweep.
    const expiredRun = ScheduledJobRun.parse(
      await callAs(ownerA)("automations.schedule.trigger", { id: pairedJob.id }),
    );
    await db
      .update(scheduledRuns)
      .set({ leaseExpiresAt: new Date(Date.now() - 5000).toISOString() })
      .where(
        and(
          eq(scheduledRuns.organizationId, organizationId),
          eq(scheduledRuns.id, expiredRun.id),
        ),
      );
    await runScheduledJobsOnce(
      { db, runtime, ports, grants: rolePermissions },
      organizationId,
    );
    const expiredList = ScheduledJobRunList.parse(
      await callAs(ownerA)("automations.schedule.runs", {
        scheduleId: pairedJob.id,
        status: "skipped_offline",
      }),
    );
    assert.ok(expiredList.runs.some((r) => r.id === expiredRun.id));

    // Per-job dispatch savepoint isolation + aborted signal cleanup + cloud lease sweep.
    const brokenJobId = randomUUID();
    const pastIso = new Date(Date.now() - 10_000).toISOString();
    await db.insert(scheduledJobs).values({
      organizationId,
      id: brokenJobId,
      name: "Broken Cron Job",
      enabled: true,
      pausedAt: null,
      pausedReason: null,
      scheduleKind: "cron",
      cronExpression: "invalid cron expr",
      timeZone: "UTC",
      runAt: null,
      mode: "script",
      executionTarget: "cloud",
      ownerUserId: null,
      agentId: null,
      threadMode: "fresh",
      threadKey: null,
      prompt: "",
      scriptConfigJson: { commandId: "broken", timeoutMs: 60_000 },
      nextRunAt: pastIso,
      lastRunAt: null,
      lastOutcome: null,
      responsibleMemberId: ownerA.actor.id,
      version: 1,
      createdAt: pastIso,
      updatedAt: pastIso,
    });
    const healthySibling = ScheduledJob.parse(
      await callAs(ownerA)("automations.schedule.create", {
        name: "Healthy Sibling",
        scheduleKind: "once",
        runAt: pastIso,
        mode: "script",
        scriptConfig: { commandId: "sibling" },
      }),
    );
    scriptMode = "text";
    await runScheduledJobsOnce(
      { db, runtime, ports, grants: rolePermissions },
      organizationId,
    );
    const [brokenRow] = await db
      .select()
      .from(scheduledJobs)
      .where(
        and(
          eq(scheduledJobs.organizationId, organizationId),
          eq(scheduledJobs.id, brokenJobId),
        ),
      );
    assert.equal(brokenRow?.enabled, false);
    assert.ok(brokenRow?.pausedReason);
    const siblingRuns = ScheduledJobRunList.parse(
      await callAs(ownerA)("automations.schedule.runs", { scheduleId: healthySibling.id }),
    );
    assert.equal(siblingRuns.runs[0]?.status, "succeeded");

    // Aborted signal settles claimed cloud runs as failed instead of leaving them running.
    const abortJob = ScheduledJob.parse(
      await callAs(ownerA)("automations.schedule.create", {
        name: "Aborted Cloud Job",
        scheduleKind: "once",
        runAt: new Date(Date.now() - 1000).toISOString(),
        mode: "script",
        scriptConfig: { commandId: "aborted" },
      }),
    );
    const ac = new AbortController();
    ac.abort();
    await runScheduledJobsOnce(
      { db, runtime, ports, grants: rolePermissions },
      organizationId,
      ac.signal,
    );
    const abortedRuns = ScheduledJobRunList.parse(
      await callAs(ownerA)("automations.schedule.runs", { scheduleId: abortJob.id }),
    );
    assert.equal(abortedRuns.runs[0]?.status, "failed");
    assert.match(abortedRuns.runs[0]?.error ?? "", /aborted/i);

    // Stale running cloud run past leaseExpiresAt is swept to failed.
    const staleCloudRunId = randomUUID();
    const staleIso = new Date(Date.now() - 15_000).toISOString();
    await db.insert(scheduledRuns).values({
      organizationId,
      id: staleCloudRunId,
      scheduleId: abortJob.id,
      idempotencyKey: `stale-cloud:${staleCloudRunId}`,
      triggerKind: "manual",
      scheduledFor: staleIso,
      mode: "script",
      executionTarget: "cloud",
      status: "running",
      agentRunId: null,
      approvalId: null,
      exitCode: null,
      stdoutSummary: null,
      error: null,
      leaseToken: null,
      leaseExpiresAt: staleIso,
      startedAt: staleIso,
      finishedAt: null,
      createdAt: staleIso,
      updatedAt: staleIso,
    });
    await runScheduledJobsOnce(
      { db, runtime, ports, grants: rolePermissions },
      organizationId,
    );
    const staleSweptRuns = ScheduledJobRunList.parse(
      await callAs(ownerA)("automations.schedule.runs", { scheduleId: abortJob.id }),
    );
    const sweptCloud = staleSweptRuns.runs.find((r) => r.id === staleCloudRunId);
    assert.equal(sweptCloud?.status, "failed");
    assert.match(sweptCloud?.error ?? "", /lease expired/i);

    // Clean up deleted jobs -> nextWakeAt returns null.
    for (const j of ScheduledJobList.parse(
      await callAs(ownerA)("automations.schedule.list", {}),
    ).schedules) {
      DeletedScheduledJob.parse(
        await callAs(ownerA)("automations.schedule.delete", {
          id: j.id,
          expectedVersion: j.version,
        }),
      );
    }
    assert.equal(await nextScheduledJobWakeAt({ db, organizationId }), null);
    assert.equal(scriptCalls.length, 3);
  },
);

test(
  "multi-checkpoint paired_desktop pipeline advances approvalId across approved+resumed steps and rejects unapproved advancement",
  { skip },
  async () => {
    const { runtime } = buildModuleHarness();
    const organizationId = `multi-cp-${randomUUID()}`;
    const owner = await seedMember(organizationId, "owner");
    await setWorkspaceAppEnabled(db, organizationId, "automations", true);

    const callAs = (p: Principal) => (action: string, input: unknown) =>
      runtime.execute(action, input, p, randomUUID());

    const job = ScheduledJob.parse(
      await callAs(owner)("automations.schedule.create", {
        name: "Multi-Checkpoint Pipeline",
        scheduleKind: "once",
        delaySeconds: 600,
        mode: "script",
        executionTarget: "paired_desktop",
        ownerUserId: owner.actor.id,
        scriptConfig: {
          steps: [
            { title: "Step 1", kind: "script", spec: { scriptPath: "./s1.sh" } },
            { title: "Step 2", kind: "script", spec: { scriptPath: "./s2.sh" }, requiresApproval: true },
            { title: "Step 3", kind: "script", spec: { scriptPath: "./s3.sh" }, requiresApproval: true },
          ],
        },
      }),
    );

    const triggered = ScheduledJobRun.parse(
      await callAs(owner)("automations.schedule.trigger", { id: job.id }),
    );
    const claimed = ClaimPairedScheduledRunsResult.parse(
      await callAs(owner)("automations.schedule.claimPaired", {}),
    );
    assert.equal(claimed.runs.length, 1);
    const leaseToken = claimed.runs[0]!.run.leaseToken!;

    // Step 2 requests first checkpoint.
    const cp2 = RequestApprovalCheckpointResult.parse(
      await callAs(owner)("workspace.approval.requestCheckpoint", {
        checkpoint: {
          pipelineId: `schedule:${job.id}`,
          scheduleId: job.id,
          scheduleRunId: triggered.id,
          stepIndex: 1,
          totalSteps: 3,
          stepTitle: "Step 2",
          commandPreview: "./s2.sh",
          remainingSteps: [
            {
              stepIndex: 1,
              title: "Step 2",
              kind: "script",
              spec: { scriptPath: "./s2.sh" },
            },
            {
              stepIndex: 2,
              title: "Step 3",
              kind: "script",
              spec: { scriptPath: "./s3.sh" },
            },
          ],
          resumeContext: {},
        },
      }),
    );
    const pausedStep2 = ScheduledJobRun.parse(
      await callAs(owner)("automations.schedule.reportPaired", {
        runId: triggered.id,
        leaseToken,
        approvalId: cp2.approvalId,
        pausedForApproval: true,
      }),
    );
    assert.equal(pausedStep2.status, "paused_approval");
    assert.equal(pausedStep2.approvalId, cp2.approvalId);

    // Step 3 requests second checkpoint.
    const cp3 = RequestApprovalCheckpointResult.parse(
      await callAs(owner)("workspace.approval.requestCheckpoint", {
        checkpoint: {
          pipelineId: `schedule:${job.id}`,
          scheduleId: job.id,
          scheduleRunId: triggered.id,
          stepIndex: 2,
          totalSteps: 3,
          stepTitle: "Step 3",
          commandPreview: "./s3.sh",
          remainingSteps: [
            {
              stepIndex: 2,
              title: "Step 3",
              kind: "script",
              spec: { scriptPath: "./s3.sh" },
            },
          ],
          resumeContext: {},
        },
      }),
    );

    // Cannot advance to Step 3 while Step 2 is still pending.
    await assert.rejects(
      callAs(owner)("automations.schedule.reportPaired", {
        runId: triggered.id,
        leaseToken,
        approvalId: cp3.approvalId,
        pausedForApproval: true,
      }),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Approve Step 2 (ready_to_resume), still cannot advance until claimResume transitions to resumed.
    const approvedStep2 = WorkspaceApproval.parse(
      await callAs(owner)("workspace.approval.approve", {
        id: cp2.approvalId,
        expectedVersion: 1,
      }),
    );
    await assert.rejects(
      callAs(owner)("automations.schedule.reportPaired", {
        runId: triggered.id,
        leaseToken,
        approvalId: cp3.approvalId,
        pausedForApproval: true,
      }),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Claim resume on Step 2 -> reject unknown or non-pending approvalId before valid Step 3 pause!
    ClaimApprovalCheckpointResumeResult.parse(
      await callAs(owner)("workspace.approval.claimResume", {
        id: cp2.approvalId,
        expectedVersion: approvedStep2.version,
      }),
    );
    await assert.rejects(
      callAs(owner)("automations.schedule.reportPaired", {
        runId: triggered.id,
        leaseToken,
        approvalId: randomUUID(),
        pausedForApproval: true,
      }),
      (err) => err instanceof ActionError && err.code === "NOT_FOUND",
    );
    const nonPendingCp = RequestApprovalCheckpointResult.parse(
      await callAs(owner)("workspace.approval.requestCheckpoint", {
        checkpoint: {
          pipelineId: `schedule:${job.id}:extra`,
          scheduleId: job.id,
          scheduleRunId: triggered.id,
          stepIndex: 2,
          totalSteps: 3,
          stepTitle: "Extra",
          commandPreview: "./extra.sh",
          remainingSteps: [],
          resumeContext: {},
        },
      }),
    );
    await callAs(owner)("workspace.approval.approve", {
      id: nonPendingCp.approvalId,
      expectedVersion: 1,
    });
    await assert.rejects(
      callAs(owner)("automations.schedule.reportPaired", {
        runId: triggered.id,
        leaseToken,
        approvalId: nonPendingCp.approvalId,
        pausedForApproval: true,
      }),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );
    const pausedStep3 = ScheduledJobRun.parse(
      await callAs(owner)("automations.schedule.reportPaired", {
        runId: triggered.id,
        leaseToken,
        approvalId: cp3.approvalId,
        pausedForApproval: true,
      }),
    );
    assert.equal(pausedStep3.status, "paused_approval");
    assert.equal(pausedStep3.approvalId, cp3.approvalId);

    // Approve + claimResume Step 3 -> reportPaired succeeds!
    const approvedStep3 = WorkspaceApproval.parse(
      await callAs(owner)("workspace.approval.approve", {
        id: cp3.approvalId,
        expectedVersion: 1,
      }),
    );
    ClaimApprovalCheckpointResumeResult.parse(
      await callAs(owner)("workspace.approval.claimResume", {
        id: cp3.approvalId,
        expectedVersion: approvedStep3.version,
      }),
    );
    const finished = ScheduledJobRun.parse(
      await callAs(owner)("automations.schedule.reportPaired", {
        runId: triggered.id,
        leaseToken,
        approvalId: cp3.approvalId,
        exitCode: 0,
        stdout: "All 3 steps finished",
      }),
    );
    assert.equal(finished.status, "succeeded");
    assert.equal(finished.stdoutSummary, "All 3 steps finished");
  },
);

test(
  "scheduled jobs attribute agents.run.trigger with actor.automation and minimal grants, hide leaseToken outside claimPaired, and reject spoofed approvalId on fresh runs",
  { skip },
  async () => {
    const capturedTriggers: Array<{
      actor: Principal["actor"];
      permissions: readonly string[];
    }> = [];
    const mockAgentsPlugin: ServerPlugin = {
      manifest: {
        name: "agents",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["agents:manage"],
        publishes: [],
        subscribes: [],
        actions: ["agents.run.trigger"],
      },
      install({ actions }) {
        actions.register("agents", {
          name: "agents.run.trigger",
          description: "Test agent run trigger",
          permission: "agents:manage",
          mutation: true,
          riskTier: "external_effect",
          input: z.strictObject({
            agentId: z.string(),
            triggerKind: z.string(),
            promptContext: z.string(),
            triggerRef: z.string().optional(),
          }),
          output: z.object({ id: z.string() }),
          handler: async (_input, ctx) => {
            capturedTriggers.push({
              actor: ctx.actor,
              permissions: ctx.permissions,
            });
            return { id: randomUUID() };
          },
        });
      },
    };

    const grants = {
      owner: [...rolePermissions.owner, "agents:manage"],
      editor: [...rolePermissions.editor, "configuration:publish"],
      viewer: rolePermissions.viewer,
    } as const;
    const { runtime, ports } = buildModuleHarness(
      undefined,
      [mockAgentsPlugin],
      grants,
    );
    const organizationId = `sched-hardening-${randomUUID()}`;
    await setWorkspaceAppEnabled(db, organizationId, "automations", true);
    await setWorkspaceAppEnabled(db, organizationId, "agents", true);

    const owner = await seedMember(organizationId, "owner");
    const ownerPrincipal: Principal = {
      ...owner,
      permissions: [...grants.owner],
    };
    const callAs =
      (principal: Principal) => (name: string, input: unknown) =>
        runtime.execute(name, input, principal, randomUUID());

    // 1. Fresh paired_desktop run rejects spoofed approvalId with CONFLICT (no run.approvalId === null bypass).
    const pairedAgentJob = ScheduledJob.parse(
      await callAs(ownerPrincipal)("automations.schedule.create", {
        name: "Paired Agent Trigger",
        scheduleKind: "once",
        delaySeconds: 300,
        mode: "script",
        executionTarget: "paired_desktop",
        agentId: "agent:paired-check",
        scriptConfig: { commandId: "paired-check" },
      }),
    );
    const triggeredPaired = ScheduledJobRun.parse(
      await callAs(ownerPrincipal)("automations.schedule.trigger", {
        id: pairedAgentJob.id,
      }),
    );
    assert.equal(triggeredPaired.leaseToken, null);

    const claimed = ClaimPairedScheduledRunsResult.parse(
      await callAs(ownerPrincipal)("automations.schedule.claimPaired", {}),
    );
    assert.equal(claimed.runs.length, 1);
    const leaseToken = claimed.runs[0]!.run.leaseToken!;
    assert.ok(leaseToken);

    await assert.rejects(
      callAs(ownerPrincipal)("automations.schedule.reportPaired", {
        runId: triggeredPaired.id,
        leaseToken,
        approvalId: randomUUID(),
        exitCode: 0,
        stdout: "Spoofed approval completion",
      }),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Legitimate paired gatekeeper completion triggers agents.run.trigger with actor.automation + ["agents:manage"].
    const pairedReported = ScheduledJobRun.parse(
      await callAs(ownerPrincipal)("automations.schedule.reportPaired", {
        runId: triggeredPaired.id,
        leaseToken,
        exitCode: 0,
        stdout: "Anomaly detected",
      }),
    );
    assert.equal(pairedReported.status, "succeeded");
    assert.equal(pairedReported.leaseToken, null);
    assert.ok(pairedReported.agentRunId);
    assert.equal(capturedTriggers.length, 1);
    assert.deepEqual(capturedTriggers[0]!.permissions, ["agents:manage"]);
    assert.deepEqual(capturedTriggers[0]!.actor, {
      kind: "user",
      id: ownerPrincipal.actor.id,
      automation: {
        id: pairedAgentJob.id,
        revisionId: pairedAgentJob.id,
      },
    });

    // 2. Cloud dispatch returns leaseToken: null, and triggerAgentForJob passes actor.automation + ["agents:manage"].
    const cloudDispatchJob = ScheduledJob.parse(
      await callAs(ownerPrincipal)("automations.schedule.create", {
        name: "Cloud Dispatch Lease Check",
        scheduleKind: "once",
        runAt: new Date(Date.now() - 5000).toISOString(),
        mode: "agent",
        executionTarget: "cloud",
        agentId: "agent:cloud-dispatch",
        prompt: "Check lease view",
      }),
    );
    const workerPrincipal: Principal = {
      organizationId,
      actor: { kind: "service", id: serviceId },
      permissions: ["automations:run"],
    };
    const dispatched = (await runtime.execute(
      "automations.schedule.dispatch",
      {},
      workerPrincipal,
      `dispatch-check:${randomUUID()}`,
    )) as { claimedCount: number; cloudRuns: Array<{ run: ScheduledJobRun }> };
    assert.equal(dispatched.claimedCount, 1);
    assert.equal(dispatched.cloudRuns.length, 1);
    assert.equal(dispatched.cloudRuns[0]!.run.scheduleId, cloudDispatchJob.id);
    assert.equal(dispatched.cloudRuns[0]!.run.leaseToken, null);

    // Run a second cloud agent job through runScheduledJobsOnce -> triggerAgentForJob.
    const cloudAgentJob = ScheduledJob.parse(
      await callAs(ownerPrincipal)("automations.schedule.create", {
        name: "Cloud Agent Trigger",
        scheduleKind: "once",
        runAt: new Date(Date.now() - 5000).toISOString(),
        mode: "agent",
        executionTarget: "cloud",
        agentId: "agent:cloud-runner",
        prompt: "Run cloud check",
      }),
    );
    const worked = await runScheduledJobsOnce(
      { db, runtime, ports, grants },
      organizationId,
    );
    assert.equal(worked, true);
    assert.equal(capturedTriggers.length, 2);
    assert.deepEqual(capturedTriggers[1]!.permissions, ["agents:manage"]);
    assert.deepEqual(capturedTriggers[1]!.actor, {
      kind: "user",
      id: ownerPrincipal.actor.id,
      automation: {
        id: cloudAgentJob.id,
        revisionId: cloudAgentJob.id,
      },
    });
  },
);

test(
  "reportPaired rejects cross-run/cross-owner checkpoints and settling paused_approval runs before approved+resumed",
  { skip },
  async () => {
    const { runtime } = buildModuleHarness();
    const organizationId = `h2-cp-${randomUUID()}`;
    const ownerA = await seedMember(organizationId, "owner");
    const ownerB = await seedMember(organizationId, "owner");
    await setWorkspaceAppEnabled(db, organizationId, "automations", true);

    const callAs = (p: Principal) => (action: string, input: unknown) =>
      runtime.execute(action, input, p, randomUUID());

    const jobA = ScheduledJob.parse(
      await callAs(ownerA)("automations.schedule.create", {
        name: "Owner A Paired Pipeline",
        scheduleKind: "once",
        delaySeconds: 600,
        mode: "script",
        executionTarget: "paired_desktop",
        ownerUserId: ownerA.actor.id,
        scriptConfig: {
          steps: [
            {
              title: "Deploy",
              kind: "script",
              spec: { scriptPath: "./deploy.sh" },
              requiresApproval: true,
            },
          ],
        },
      }),
    );

    const runA = ScheduledJobRun.parse(
      await callAs(ownerA)("automations.schedule.trigger", { id: jobA.id }),
    );
    const runOther = ScheduledJobRun.parse(
      await callAs(ownerA)("automations.schedule.trigger", { id: jobA.id }),
    );
    const claimed = ClaimPairedScheduledRunsResult.parse(
      await callAs(ownerA)("automations.schedule.claimPaired", { limit: 1 }),
    );
    assert.equal(claimed.runs.length, 1);
    assert.equal(claimed.runs[0]!.run.id, runA.id);
    const leaseTokenA = claimed.runs[0]!.run.leaseToken!;

    // (a1) Pending checkpoint bound to a different scheduleRunId throws CONFLICT.
    const wrongRunCp = RequestApprovalCheckpointResult.parse(
      await callAs(ownerA)("workspace.approval.requestCheckpoint", {
        checkpoint: {
          pipelineId: `schedule:${jobA.id}`,
          scheduleId: jobA.id,
          scheduleRunId: runOther.id,
          stepIndex: 0,
          totalSteps: 1,
          stepTitle: "Deploy",
          commandPreview: "./deploy.sh",
          remainingSteps: [],
          resumeContext: {},
        },
      }),
    );
    await assert.rejects(
      callAs(ownerA)("automations.schedule.reportPaired", {
        runId: runA.id,
        leaseToken: leaseTokenA,
        approvalId: wrongRunCp.approvalId,
        pausedForApproval: true,
      }),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // (a2) Pending checkpoint owned by a different ownerUserId throws CONFLICT.
    const wrongOwnerCp = RequestApprovalCheckpointResult.parse(
      await callAs(ownerB)("workspace.approval.requestCheckpoint", {
        checkpoint: {
          pipelineId: `schedule:${jobA.id}`,
          scheduleId: jobA.id,
          scheduleRunId: runA.id,
          stepIndex: 0,
          totalSteps: 1,
          stepTitle: "Deploy",
          commandPreview: "./deploy.sh",
          remainingSteps: [],
          resumeContext: {},
        },
      }),
    );
    await assert.rejects(
      callAs(ownerA)("automations.schedule.reportPaired", {
        runId: runA.id,
        leaseToken: leaseTokenA,
        approvalId: wrongOwnerCp.approvalId,
        pausedForApproval: true,
      }),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Pause runA with a valid matching checkpoint.
    const validCp = RequestApprovalCheckpointResult.parse(
      await callAs(ownerA)("workspace.approval.requestCheckpoint", {
        checkpoint: {
          pipelineId: `schedule:${jobA.id}`,
          scheduleId: jobA.id,
          scheduleRunId: runA.id,
          stepIndex: 0,
          totalSteps: 1,
          stepTitle: "Deploy",
          commandPreview: "./deploy.sh",
          remainingSteps: [],
          resumeContext: {},
        },
      }),
    );
    const paused = ScheduledJobRun.parse(
      await callAs(ownerA)("automations.schedule.reportPaired", {
        runId: runA.id,
        leaseToken: leaseTokenA,
        approvalId: validCp.approvalId,
        pausedForApproval: true,
      }),
    );
    assert.equal(paused.status, "paused_approval");

    // (b1) Settling paused_approval as succeeded or silent_tick while approval is still pending throws CONFLICT.
    await assert.rejects(
      callAs(ownerA)("automations.schedule.reportPaired", {
        runId: runA.id,
        leaseToken: leaseTokenA,
        exitCode: 0,
        stdout: "Should not succeed while pending",
      }),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );
    await assert.rejects(
      callAs(ownerA)("automations.schedule.reportPaired", {
        runId: runA.id,
        leaseToken: leaseTokenA,
        exitCode: 0,
        stdout: "",
      }),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // (b2) Settling paused_approval as succeeded while approval is rejected throws CONFLICT.
    await callAs(ownerA)("workspace.approval.reject", {
      id: validCp.approvalId,
      expectedVersion: 1,
      note: "Denied",
    });
    await assert.rejects(
      callAs(ownerA)("automations.schedule.reportPaired", {
        runId: runA.id,
        leaseToken: leaseTokenA,
        exitCode: 0,
        stdout: "Should not succeed after rejection",
      }),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Reporting failed on paused_approval (e.g. runner aborted after rejection) settles cleanly.
    const failedRun = ScheduledJobRun.parse(
      await callAs(ownerA)("automations.schedule.reportPaired", {
        runId: runA.id,
        leaseToken: leaseTokenA,
        exitCode: 1,
        error: "Approval rejected",
      }),
    );
    assert.equal(failedRun.status, "failed");
  },
);

test(
  "ScheduleStandingPort enforces enabled/allowOneShotDisabled and definition hash pinning, and sweep cleans up vetoed/expired paused runs",
  { skip },
  async () => {
    const grants = {
      owner: [...rolePermissions.owner, "agents:manage"],
      editor: [...rolePermissions.editor, "configuration:publish"],
      viewer: rolePermissions.viewer,
    } as const;
    const { runtime, ports } = buildModuleHarness(undefined, [], grants);
    const organizationId = `sched-standing-${randomUUID()}`;
    await setWorkspaceAppEnabled(db, organizationId, "automations", true);

    const owner = await seedMember(organizationId, "owner");
    const ownerPrincipal: Principal = {
      ...owner,
      permissions: [...grants.owner],
    };
    const callAs =
      (principal: Principal) => (name: string, input: unknown) =>
        runtime.execute(name, input, principal, randomUUID());

    const standingPort = ports.get(ScheduleStandingPort);
    assert.ok(standingPort);

    // 1. One-shot schedule auto-disables on dispatch; allowOneShotDisabled=true allows it, omitted refuses.
    const oneShotJob = ScheduledJob.parse(
      await callAs(ownerPrincipal)("automations.schedule.create", {
        name: "One-Shot Standing",
        scheduleKind: "once",
        runAt: new Date(Date.now() - 5000).toISOString(),
        mode: "script",
        executionTarget: "paired_desktop",
        scriptConfig: { commandId: "one-shot-cmd" },
      }),
    );
    const hashBeforeDispatch = computeScheduleDefinitionHash(oneShotJob);
    const activeStanding = await standingPort.standing(db, {
      organizationId,
      scheduleId: oneShotJob.id,
      expectedDefinitionHash: hashBeforeDispatch,
    });
    assert.equal(activeStanding.ok, true);
    if (activeStanding.ok) {
      assert.equal(activeStanding.scheduleDefinitionHash, hashBeforeDispatch);
      assert.equal(activeStanding.responsibleMemberId, owner.actor.id);
    }

    const workerPrincipal: Principal = {
      organizationId,
      actor: { kind: "service", id: serviceId },
      permissions: ["automations:run"],
    };
    await runtime.execute(
      "automations.schedule.dispatch",
      {},
      workerPrincipal,
      randomUUID(),
    );

    const deniedDisabled = await standingPort.standing(db, {
      organizationId,
      scheduleId: oneShotJob.id,
    });
    assert.equal(deniedDisabled.ok, false);

    const allowedOneShot = await standingPort.standing(db, {
      organizationId,
      scheduleId: oneShotJob.id,
      expectedDefinitionHash: hashBeforeDispatch,
      allowOneShotDisabled: true,
    });
    assert.equal(allowedOneShot.ok, true);

    // 2. Cron schedule disabled is refused even with allowOneShotDisabled=true, and edit changes hash.
    const cronJob = ScheduledJob.parse(
      await callAs(ownerPrincipal)("automations.schedule.create", {
        name: "Cron Standing",
        scheduleKind: "cron",
        cronExpression: "0 9 * * *",
        mode: "agent",
        agentId: "agent:cron-standing",
        prompt: "Initial prompt",
      }),
    );
    const initialCronHash = computeScheduleDefinitionHash(cronJob);
    const editedCronJob = ScheduledJob.parse(
      await callAs(ownerPrincipal)("automations.schedule.update", {
        id: cronJob.id,
        expectedVersion: cronJob.version,
        prompt: "Changed prompt",
      }),
    );
    const updatedCronHash = computeScheduleDefinitionHash(editedCronJob);
    assert.notEqual(updatedCronHash, initialCronHash);

    const hashMismatch = await standingPort.standing(db, {
      organizationId,
      scheduleId: cronJob.id,
      expectedDefinitionHash: initialCronHash,
    });
    assert.equal(hashMismatch.ok, false);

    await callAs(ownerPrincipal)("automations.schedule.update", {
      id: cronJob.id,
      expectedVersion: editedCronJob.version,
      enabled: false,
    });
    const disabledCron = await standingPort.standing(db, {
      organizationId,
      scheduleId: cronJob.id,
      allowOneShotDisabled: true,
    });
    assert.equal(disabledCron.ok, false);

    // Manually disabled / unrun one-shot schedule stays blocked even with allowOneShotDisabled=true.
    const unrunOneShot = ScheduledJob.parse(
      await callAs(ownerPrincipal)("automations.schedule.create", {
        name: "Unrun One-Shot",
        scheduleKind: "once",
        runAt: new Date(Date.now() + 600_000).toISOString(),
        mode: "agent",
        agentId: "agent:unrun-oneshot",
        prompt: "Never dispatched",
        enabled: false,
      }),
    );
    const unrunDisabled = await standingPort.standing(db, {
      organizationId,
      scheduleId: unrunOneShot.id,
      allowOneShotDisabled: true,
    });
    assert.equal(unrunDisabled.ok, false);

    // 3. Sweep fails paused_approval scheduled_runs when checkpoint approval is vetoed or expired.
    const pairedJob = ScheduledJob.parse(
      await callAs(ownerPrincipal)("automations.schedule.create", {
        name: "Checkpoint Veto/Expired Sweep",
        scheduleKind: "cron",
        cronExpression: "0 10 * * *",
        mode: "script",
        executionTarget: "paired_desktop",
        scriptConfig: { commandId: "sweep-check" },
      }),
    );
    for (const terminalStatus of ["vetoed", "expired"] as const) {
      const triggered = ScheduledJobRun.parse(
        await callAs(ownerPrincipal)("automations.schedule.trigger", {
          id: pairedJob.id,
        }),
      );
      const claimed = ClaimPairedScheduledRunsResult.parse(
        await callAs(ownerPrincipal)("automations.schedule.claimPaired", {
          limit: 10,
        }),
      );
      const claimItem = claimed.runs.find((r) => r.run.id === triggered.id);
      assert.ok(claimItem?.run.leaseToken);

      const cp = RequestApprovalCheckpointResult.parse(
        await callAs(ownerPrincipal)("workspace.approval.requestCheckpoint", {
          checkpoint: {
            pipelineId: `schedule:${pairedJob.id}`,
            scheduleId: pairedJob.id,
            scheduleRunId: triggered.id,
            stepIndex: 0,
            totalSteps: 1,
            stepTitle: "Step 1",
            commandPreview: "./step1.sh",
            remainingSteps: [],
            resumeContext: {},
          },
        }),
      );
      await callAs(ownerPrincipal)("automations.schedule.reportPaired", {
        runId: triggered.id,
        leaseToken: claimItem.run.leaseToken,
        approvalId: cp.approvalId,
        pausedForApproval: true,
      });
      await db
        .update(workspaceApprovals)
        .set({ status: terminalStatus })
        .where(
          and(
            eq(workspaceApprovals.organizationId, organizationId),
            eq(workspaceApprovals.id, cp.approvalId),
          ),
        );

      const ran = await runScheduledJobsOnce(
        { db, runtime, ports, grants },
        organizationId,
      );
      assert.equal(ran, true);

      const [sweptRun] = await db
        .select()
        .from(scheduledRuns)
        .where(
          and(
            eq(scheduledRuns.organizationId, organizationId),
            eq(scheduledRuns.id, triggered.id),
          ),
        );
      assert.equal(sweptRun?.status, "failed");
      assert.equal(sweptRun?.leaseToken, null);
      assert.equal(sweptRun?.leaseExpiresAt, null);
      assert.equal(
        sweptRun?.error,
        terminalStatus === "vetoed"
          ? "Checkpoint approval vetoed"
          : "Checkpoint approval expired",
      );
    }

    // 4. reportPaired accepts action-level pending and pending_veto approvals, and sweep cleans up vetoed/expired transitions.
    for (const { approvalStatus, terminalStatus } of [
      { approvalStatus: "pending", terminalStatus: "expired" },
      { approvalStatus: "pending_veto", terminalStatus: "vetoed" },
    ] as const) {
      const triggered = ScheduledJobRun.parse(
        await callAs(ownerPrincipal)("automations.schedule.trigger", {
          id: pairedJob.id,
        }),
      );
      const claimed = ClaimPairedScheduledRunsResult.parse(
        await callAs(ownerPrincipal)("automations.schedule.claimPaired", {
          limit: 10,
        }),
      );
      const claimItem = claimed.runs.find((r) => r.run.id === triggered.id);
      assert.ok(claimItem?.run.leaseToken);

      const foreignApprovalId = randomUUID();
      await db.insert(workspaceApprovals).values({
        organizationId,
        id: foreignApprovalId,
        agentId: pairedJob.agentId ?? "agent:paired",
        runId: randomUUID(),
        action: "crm.deal.update",
        riskTier: "internal_write",
        input: { id: randomUUID() },
        permissions: ["crm:write"],
        status: approvalStatus,
        requesterKind: "user",
        requesterId: owner.actor.id,
        requestedByMemberId: owner.actor.id,
        fingerprint: randomUUID(),
      });
      await assert.rejects(
        () =>
          callAs(ownerPrincipal)("automations.schedule.reportPaired", {
            runId: triggered.id,
            leaseToken: claimItem.run.leaseToken!,
            approvalId: foreignApprovalId,
            pausedForApproval: true,
          }),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );

      // Caller-controlled idempotencyKey without server originKind="schedule" + runId/originRefId is rejected.
      const forgedKeyApprovalId = randomUUID();
      await db.insert(workspaceApprovals).values({
        organizationId,
        id: forgedKeyApprovalId,
        agentId: pairedJob.agentId ?? "agent:paired",
        runId: null,
        originKind: "interactive",
        originRefId: null,
        idempotencyKey: `step-action:${triggered.id}:forged`,
        action: "crm.deal.update",
        riskTier: "internal_write",
        input: { id: randomUUID() },
        permissions: ["crm:write"],
        status: approvalStatus,
        requesterKind: "user",
        requesterId: owner.actor.id,
        requestedByMemberId: owner.actor.id,
        fingerprint: randomUUID(),
      });
      await assert.rejects(
        () =>
          callAs(ownerPrincipal)("automations.schedule.reportPaired", {
            runId: triggered.id,
            leaseToken: claimItem.run.leaseToken!,
            approvalId: forgedKeyApprovalId,
            pausedForApproval: true,
          }),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );

      assert.ok(standingPort.verifyPairedRunLease);
      const validLease = await standingPort.verifyPairedRunLease(db, {
        organizationId,
        scheduleRunId: triggered.id,
        leaseToken: claimItem.run.leaseToken!,
        callerUserId: owner.actor.id,
      });
      assert.equal(validLease.ok, true);
      if (validLease.ok) {
        assert.equal(validLease.scheduleId, pairedJob.id);
        assert.equal(
          validLease.scheduleDefinitionHash,
          computeScheduleDefinitionHash(pairedJob),
        );
      }
      const wrongUserLease = await standingPort.verifyPairedRunLease(db, {
        organizationId,
        scheduleRunId: triggered.id,
        leaseToken: claimItem.run.leaseToken!,
        callerUserId: "wrong-user",
      });
      assert.equal(wrongUserLease.ok, false);
      const wrongTokenLease = await standingPort.verifyPairedRunLease(db, {
        organizationId,
        scheduleRunId: triggered.id,
        leaseToken: randomUUID(),
        callerUserId: owner.actor.id,
      });
      assert.equal(wrongTokenLease.ok, false);

      const actionApprovalId = randomUUID();
      await db.insert(workspaceApprovals).values({
        organizationId,
        id: actionApprovalId,
        agentId: pairedJob.agentId ?? "agent:paired",
        runId: triggered.id,
        originKind: "schedule",
        originRefId: triggered.id,
        idempotencyKey: `step-action:${triggered.id}:0`,
        action: "crm.deal.update",
        riskTier: "internal_write",
        input: { id: randomUUID() },
        permissions: ["crm:write"],
        status: approvalStatus,
        requesterKind: "user",
        requesterId: owner.actor.id,
        requestedByMemberId: owner.actor.id,
        fingerprint: randomUUID(),
      });

      const pausedRun = ScheduledJobRun.parse(
        await callAs(ownerPrincipal)("automations.schedule.reportPaired", {
          runId: triggered.id,
          leaseToken: claimItem.run.leaseToken!,
          approvalId: actionApprovalId,
          pausedForApproval: true,
        }),
      );
      assert.equal(pausedRun.status, "paused_approval");
      assert.equal(pausedRun.approvalId, actionApprovalId);

      // Consecutive action approval within the same paused run succeeds once prior action approval is approved.
      await db
        .update(workspaceApprovals)
        .set({ status: "approved" })
        .where(
          and(
            eq(workspaceApprovals.organizationId, organizationId),
            eq(workspaceApprovals.id, actionApprovalId),
          ),
        );
      const nextActionApprovalId = randomUUID();
      await db.insert(workspaceApprovals).values({
        organizationId,
        id: nextActionApprovalId,
        agentId: pairedJob.agentId ?? "agent:paired",
        runId: triggered.id,
        originKind: "schedule",
        originRefId: triggered.id,
        idempotencyKey: `step-action:${triggered.id}:1`,
        action: "crm.deal.update",
        riskTier: "internal_write",
        input: { id: randomUUID() },
        permissions: ["crm:write"],
        status: approvalStatus,
        requesterKind: "user",
        requesterId: owner.actor.id,
        requestedByMemberId: owner.actor.id,
        fingerprint: randomUUID(),
      });
      const pausedAgain = ScheduledJobRun.parse(
        await callAs(ownerPrincipal)("automations.schedule.reportPaired", {
          runId: triggered.id,
          leaseToken: claimItem.run.leaseToken!,
          approvalId: nextActionApprovalId,
          pausedForApproval: true,
        }),
      );
      assert.equal(pausedAgain.status, "paused_approval");
      assert.equal(pausedAgain.approvalId, nextActionApprovalId);

      await db
        .update(workspaceApprovals)
        .set({ status: terminalStatus })
        .where(
          and(
            eq(workspaceApprovals.organizationId, organizationId),
            eq(workspaceApprovals.id, nextActionApprovalId),
          ),
        );

      const immediateWake = await nextScheduledJobWakeAt({ db, organizationId });
      assert.ok(immediateWake && immediateWake.getTime() === 0);

      const ran = await runScheduledJobsOnce(
        { db, runtime, ports, grants },
        organizationId,
      );
      assert.equal(ran, true);

      const [sweptRun] = await db
        .select()
        .from(scheduledRuns)
        .where(
          and(
            eq(scheduledRuns.organizationId, organizationId),
            eq(scheduledRuns.id, triggered.id),
          ),
        );
      assert.equal(sweptRun?.status, "failed");
      assert.equal(
        sweptRun?.error,
        terminalStatus === "vetoed"
          ? "Checkpoint approval vetoed"
          : "Checkpoint approval expired",
      );
    }

    // 5. Paired schedule with responsibleMemberId !== ownerUserId still allows ownerUserId's checkpoint approval.
    const editor = await seedMember(organizationId, "editor");
    const editorPrincipal: Principal = {
      ...editor,
      permissions: [...grants.editor],
    };
    const editorPaired = ScheduledJob.parse(
      await callAs(editorPrincipal)("automations.schedule.create", {
        name: "Editor Paired Job",
        scheduleKind: "cron",
        cronExpression: "0 11 * * *",
        mode: "script",
        executionTarget: "paired_desktop",
        scriptConfig: { commandId: "editor-cmd" },
      }),
    );
    await db
      .update(scheduledJobs)
      .set({ responsibleMemberId: owner.actor.id })
      .where(
        and(
          eq(scheduledJobs.organizationId, organizationId),
          eq(scheduledJobs.id, editorPaired.id),
        ),
      );

    const editorTriggered = ScheduledJobRun.parse(
      await callAs(editorPrincipal)("automations.schedule.trigger", {
        id: editorPaired.id,
      }),
    );
    const editorClaimed = ClaimPairedScheduledRunsResult.parse(
      await callAs(editorPrincipal)("automations.schedule.claimPaired", {
        limit: 10,
      }),
    );
    const editorClaim = editorClaimed.runs.find(
      (r) => r.run.id === editorTriggered.id,
    );
    assert.ok(editorClaim?.run.leaseToken);
    const editorCp = RequestApprovalCheckpointResult.parse(
      await callAs(editorPrincipal)("workspace.approval.requestCheckpoint", {
        checkpoint: {
          pipelineId: `schedule:${editorPaired.id}`,
          scheduleId: editorPaired.id,
          scheduleRunId: editorTriggered.id,
          stepIndex: 0,
          totalSteps: 1,
          stepTitle: "Editor step",
          commandPreview: "./editor.sh",
          remainingSteps: [],
          resumeContext: {},
        },
      }),
    );
    const editorPaused = ScheduledJobRun.parse(
      await callAs(editorPrincipal)("automations.schedule.reportPaired", {
        runId: editorTriggered.id,
        leaseToken: editorClaim.run.leaseToken,
        approvalId: editorCp.approvalId,
        pausedForApproval: true,
      }),
    );
    assert.equal(editorPaused.status, "paused_approval");
    assert.equal(editorPaused.approvalId, editorCp.approvalId);
  },
);

test(
  "paired action-step personalAi approval pause, resumeAfterApproval lease reactivation, and subsequent ActionRuntime execution",
  { skip },
  async () => {
    const executedSteps: string[] = [];
    const customGrants = {
      owner: [...rolePermissions.owner, "pairedtest:write"],
      editor: [...rolePermissions.editor],
      viewer: [...rolePermissions.viewer],
    } as const;
    const stepPlugin: ServerPlugin = {
      manifest: {
        name: "pairedtest",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["pairedtest:write"],
        publishes: [],
        subscribes: [],
        actions: ["pairedtest.stepSend"],
      },
      install({ actions }) {
        actions.register("pairedtest", {
          name: "pairedtest.stepSend",
          description: "Send paired test step",
          permission: "pairedtest:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: true,
          governanceCategories: ["external_send"],
          input: z.strictObject({ stepName: z.string() }),
          output: z.strictObject({ sent: z.string() }),
          approvalPolicyFacts: async () => ({
            externalSend: true,
            recipientCount: 1,
          }),
          handler: async (input: { stepName: string }) => {
            executedSteps.push(input.stepName);
            return { sent: input.stepName };
          },
        });
      },
    };

    const { runtime, ports } = buildModuleHarness(
      undefined,
      [stepPlugin],
      customGrants,
    );
    const organizationId = randomUUID();
    await setWorkspaceAppEnabled(db, organizationId, "automations", true);
    const baseOwner = await seedMember(organizationId, "owner");
    const owner: Principal = {
      ...baseOwner,
      permissions: [...customGrants.owner],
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
          trustGrants: [],
        },
      },
      owner,
      randomUUID(),
    );

    const pairedJob = ScheduledJob.parse(
      await runtime.execute(
        "automations.schedule.create",
        {
          name: "Paired Action Step Resume Job",
          scheduleKind: "cron",
          cronExpression: "0 12 * * *",
          mode: "script",
          executionTarget: "paired_desktop",
          scriptConfig: { commandId: "paired-action-step-cmd" },
        },
        owner,
        randomUUID(),
      ),
    );
    const triggeredRun = ScheduledJobRun.parse(
      await runtime.execute(
        "automations.schedule.trigger",
        { id: pairedJob.id },
        owner,
        randomUUID(),
      ),
    );
    const claimed = ClaimPairedScheduledRunsResult.parse(
      await runtime.execute(
        "automations.schedule.claimPaired",
        { limit: 10 },
        owner,
        randomUUID(),
      ),
    );
    const claimItem = claimed.runs.find((r) => r.run.id === triggeredRun.id);
    assert.ok(claimItem?.run.leaseToken);
    const leaseToken = claimItem.run.leaseToken;

    const desktopTokenId = randomUUID();
    await db.insert(personalMcpTokens).values({
      organizationId,
      id: desktopTokenId,
      userId: owner.actor.id,
      name: "Desktop Action Step Token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });
    const personalAiPrincipal: Principal = {
      organizationId,
      actor: {
        kind: "user",
        id: owner.actor.id,
        personalAi: {
          tokenId: desktopTokenId,
          name: "Desktop Action Step Token",
          authMethod: "token",
        },
      },
      permissions: [...customGrants.owner],
    };

    // Step 1 submits a personalAi action-step approval with pairedScheduleLease.
    const step1Pending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "pairedtest.stepSend",
        { stepName: "step-1" },
        personalAiPrincipal,
        randomUUID(),
        {
          pairedScheduleLease: {
            scheduleRunId: triggeredRun.id,
            leaseToken,
          },
        },
      ),
    );

    const paused = ScheduledJobRun.parse(
      await runtime.execute(
        "automations.schedule.reportPaired",
        {
          runId: triggeredRun.id,
          leaseToken,
          approvalId: step1Pending.approvalId,
          pausedForApproval: true,
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(paused.status, "paused_approval");
    assert.equal(paused.approvalId, step1Pending.approvalId);

    const standingPort = ports.get(ScheduleStandingPort);
    assert.ok(standingPort?.verifyPairedRunLease);
    const pausedLeaseCheck = await standingPort.verifyPairedRunLease(db, {
      organizationId,
      scheduleRunId: triggeredRun.id,
      leaseToken,
      callerUserId: owner.actor.id,
    });
    assert.equal(pausedLeaseCheck.ok, false);

    // Approve the action-step approval, then reactivate the run with resumeAfterApproval.
    await runtime.execute(
      "workspace.approval.approve",
      { id: step1Pending.approvalId },
      owner,
      randomUUID(),
    );
    assert.deepEqual(executedSteps, ["step-1"]);

    const reactivated = ScheduledJobRun.parse(
      await runtime.execute(
        "automations.schedule.reportPaired",
        {
          runId: triggeredRun.id,
          leaseToken,
          approvalId: step1Pending.approvalId,
          resumeAfterApproval: true,
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(reactivated.status, "running");

    // Both renewPairedLease and verifyPairedRunLease / ActionRuntime.execute with lease headers succeed.
    const renewed = (await runtime.execute(
      "automations.schedule.renewPairedLease",
      { scheduleRunId: triggeredRun.id, leaseToken, leaseSeconds: 120 },
      owner,
      randomUUID(),
    )) as { scheduleRunId: string; leaseExpiresAt: string };
    assert.equal(renewed.scheduleRunId, triggeredRun.id);
    assert.ok(renewed.leaseExpiresAt);

    const activeLeaseCheck = await standingPort.verifyPairedRunLease(db, {
      organizationId,
      scheduleRunId: triggeredRun.id,
      leaseToken,
      callerUserId: owner.actor.id,
    });
    assert.equal(activeLeaseCheck.ok, true);
    if (activeLeaseCheck.ok) {
      assert.equal(activeLeaseCheck.scheduleId, pairedJob.id);
    }

    const step2Pending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "pairedtest.stepSend",
        { stepName: "step-2" },
        personalAiPrincipal,
        randomUUID(),
        {
          pairedScheduleLease: {
            scheduleRunId: triggeredRun.id,
            leaseToken,
          },
        },
      ),
    );
    assert.ok(step2Pending.approvalId);

    // Consecutive action approval after resumeAfterApproval: pause on approval_2 -> approve -> resumeAfterApproval -> final settlement.
    const pausedStep2 = ScheduledJobRun.parse(
      await runtime.execute(
        "automations.schedule.reportPaired",
        {
          runId: triggeredRun.id,
          leaseToken,
          approvalId: step2Pending.approvalId,
          pausedForApproval: true,
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(pausedStep2.status, "paused_approval");
    assert.equal(pausedStep2.approvalId, step2Pending.approvalId);

    await runtime.execute(
      "workspace.approval.approve",
      { id: step2Pending.approvalId },
      owner,
      randomUUID(),
    );
    assert.deepEqual(executedSteps, ["step-1", "step-2"]);

    const reactivatedStep2 = ScheduledJobRun.parse(
      await runtime.execute(
        "automations.schedule.reportPaired",
        {
          runId: triggeredRun.id,
          leaseToken,
          approvalId: step2Pending.approvalId,
          resumeAfterApproval: true,
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(reactivatedStep2.status, "running");

    const settledRun = ScheduledJobRun.parse(
      await runtime.execute(
        "automations.schedule.reportPaired",
        {
          runId: triggeredRun.id,
          leaseToken,
          approvalId: step2Pending.approvalId,
          exitCode: 0,
          stdout: "all paired steps completed",
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(settledRun.status, "succeeded");
    assert.equal(settledRun.approvalId, step2Pending.approvalId);

    // lookupScheduledRunLineage returns authoritative server-derived lineage for valid runs and null for unknown/cross-org runs.
    assert.ok(standingPort.lookupScheduledRunLineage);
    const lineage = await standingPort.lookupScheduledRunLineage(db, {
      organizationId,
      scheduleRunId: triggeredRun.id,
    });
    assert.ok(lineage);
    assert.equal(lineage.scheduleId, pairedJob.id);
    assert.equal(lineage.scheduleRunId, triggeredRun.id);
    assert.equal(lineage.responsibleMemberId, owner.actor.id);
    assert.match(lineage.scheduleDefinitionHash, /^[0-9a-f]{64}$/);

    assert.equal(
      await standingPort.lookupScheduledRunLineage(db, {
        organizationId,
        scheduleRunId: randomUUID(),
      }),
      null,
    );
    assert.equal(
      await standingPort.lookupScheduledRunLineage(db, {
        organizationId: randomUUID(),
        scheduleRunId: triggeredRun.id,
      }),
      null,
    );
  },
);

test(
  "automations.schedule.runs supports exact runId lookup past the 100-run window",
  { skip },
  async () => {
    const { runtime } = buildModuleHarness();
    const organizationId = randomUUID();
    await setWorkspaceAppEnabled(db, organizationId, "automations", true);
    const owner = await seedMember(organizationId, "owner");

    const job = ScheduledJob.parse(
      await runtime.execute(
        "automations.schedule.create",
        {
          name: "Exact RunId Lookup Job",
          scheduleKind: "cron",
          cronExpression: "0 9 * * *",
          mode: "script",
          executionTarget: "paired_desktop",
          scriptConfig: { commandId: "exact-runid-cmd" },
        },
        owner,
        randomUUID(),
      ),
    );

    const oldRunId = randomUUID();
    const baseMs = Date.now() - 200_000;
    await db.insert(scheduledRuns).values({
      organizationId,
      id: oldRunId,
      scheduleId: job.id,
      idempotencyKey: `old-${oldRunId}`,
      triggerKind: "manual",
      scheduledFor: new Date(baseMs).toISOString(),
      mode: "script",
      executionTarget: "paired_desktop",
      status: "paused_approval",
      approvalId: randomUUID(),
      createdAt: new Date(baseMs).toISOString(),
      updatedAt: new Date(baseMs).toISOString(),
    });

    const newerRows = Array.from({ length: 105 }, (_, i) => {
      const id = randomUUID();
      const ts = new Date(baseMs + (i + 1) * 1_000).toISOString();
      return {
        organizationId,
        id,
        scheduleId: job.id,
        idempotencyKey: `new-${i}-${id}`,
        triggerKind: "schedule" as const,
        scheduledFor: ts,
        mode: "script" as const,
        executionTarget: "paired_desktop" as const,
        status: "succeeded" as const,
        createdAt: ts,
        updatedAt: ts,
      };
    });
    await db.insert(scheduledRuns).values(newerRows);

    const top100 = ScheduledJobRunList.parse(
      await runtime.execute(
        "automations.schedule.runs",
        { scheduleId: job.id, limit: 100 },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(top100.runs.length, 100);
    assert.equal(
      top100.runs.some((r) => r.id === oldRunId),
      false,
    );

    const exact = ScheduledJobRunList.parse(
      await runtime.execute(
        "automations.schedule.runs",
        { scheduleId: job.id, runId: oldRunId },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(exact.runs.length, 1);
    assert.equal(exact.runs[0]?.id, oldRunId);
    assert.equal(exact.runs[0]?.status, "paused_approval");
  },
);
