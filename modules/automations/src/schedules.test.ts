import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  ClaimApprovalCheckpointResumeResult,
  ClaimPairedScheduledRunsResult,
  DeletedScheduledJob,
  PLUGIN_API_VERSION,
  RequestApprovalCheckpointResult,
  ScheduledJob,
  ScheduledJobList,
  ScheduledJobRun,
  ScheduledJobRunList,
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
  setWorkspaceAppEnabled,
  type Db,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import { scheduledJobs, scheduledRuns } from "./schema.ts";
import {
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

function buildModuleHarness(scriptPlugin?: ServerPlugin) {
  const plugins = new PluginRegistry();
  const configurations = new ConfigurationRegistry();
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db);
  const ports = new PortRegistry(plugins);
  const workers = new WorkerLoopRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);
  const automations = createAutomationsPlugin({ rolePermissions });

  for (const plugin of [
    workspacePlugin,
    automations,
    ...(scriptPlugin ? [scriptPlugin] : []),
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

    // Paired desktop ownership & checkpoint resume flow.
    const pairedJob = ScheduledJob.parse(
      await callAs(ownerA)("automations.schedule.create", {
        name: "Editor Paired Job",
        scheduleKind: "once",
        delaySeconds: 300,
        mode: "script",
        executionTarget: "paired_desktop",
        ownerUserId: editor.actor.id,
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
    const pairedRun = ScheduledJobRun.parse(
      await callAs(ownerA)("automations.schedule.trigger", { id: pairedJob.id }),
    );

    // Viewer denied, Owner B sees 0, Owner A sees 0 (owned by editor).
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
        await callAs(ownerA)("automations.schedule.claimPaired", {}),
      ).runs.length,
      0,
    );

    const claimed = ClaimPairedScheduledRunsResult.parse(
      await callAs(editor)("automations.schedule.claimPaired", {}),
    );
    assert.equal(claimed.runs.length, 1);
    assert.equal(claimed.runs[0]!.run.id, pairedRun.id);
    const leaseToken = claimed.runs[0]!.run.leaseToken!;

    const cp = RequestApprovalCheckpointResult.parse(
      await callAs(editor)("workspace.approval.requestCheckpoint", {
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
      await callAs(editor)("automations.schedule.reportPaired", {
        runId: pairedRun.id,
        leaseToken,
        approvalId: cp.approvalId,
        pausedForApproval: true,
      }),
    );
    assert.equal(pausedPaired.status, "paused_approval");

    const approved = WorkspaceApproval.parse(
      await callAs(ownerA)("workspace.approval.approve", {
        id: cp.approvalId,
        expectedVersion: 1,
      }),
    );
    assert.equal(approved.checkpointState, "ready_to_resume");

    const resumedCp = ClaimApprovalCheckpointResumeResult.parse(
      await callAs(editor)("workspace.approval.claimResume", {
        id: cp.approvalId,
        expectedVersion: approved.version,
      }),
    );
    assert.equal(resumedCp.checkpoint.scheduleRunId, pairedRun.id);

    const completed = ScheduledJobRun.parse(
      await callAs(editor)("automations.schedule.reportPaired", {
        runId: pairedRun.id,
        leaseToken,
        exitCode: 0,
        stdout: "Deployed successfully",
      }),
    );
    assert.equal(completed.status, "succeeded");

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
    assert.equal(scriptCalls.length, 2);
  },
);
