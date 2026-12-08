import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  AgentIdentity,
  CompleteCycleResult,
  NotificationPage,
  ProjectCycle,
  ProjectMilestone,
  ProjectRecord,
  TaskActivityEntry,
  TaskComment,
  TaskCommentPage,
  TaskMentionCandidate,
  TaskRecord,
  TaskSearchResult,
} from "@owneverything/contracts";
import {
  actionReceipts,
  coreSchema,
  setManagedAgentAccess,
} from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { corePlugins } from "@owneverything/host/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import {
  call,
  composePlatform,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";

const skip = skipWithoutDatabase();
const today = "2026-11-01";

async function setup() {
  const testPlatform = await createTestPlatform({
    plugins: [...corePlugins, projects],
  });
  const { platform, organizationId } = testPlatform;
  const owner = await createMember(platform, organizationId, "owner");
  const editor = await createMember(platform, organizationId, "editor");
  const viewer = await createMember(platform, organizationId, "viewer");
  return {
    ...testPlatform,
    owner,
    editor,
    viewer,
    asOwner: call(platform, owner.principal),
    asEditor: call(platform, editor.principal),
    asViewer: call(platform, viewer.principal),
  };
}

test("Phase 2 action catalog sets agentInvocable and managedAgentCallable flags per SPEC", async () => {
  const platform = composePlatform([projects]);
  try {
    const byName = new Map(
      platform.actions.describe().map((a) => [a.name, a]),
    );
    for (const readAction of [
      "projects.cycle.list",
      "projects.cycle.get",
      "projects.milestone.list",
      "projects.comment.list",
      "projects.comment.mentionable",
    ]) {
      const def = byName.get(readAction);
      assert.ok(def, `${readAction} should be registered`);
      assert.equal(def.mutation, false);
      assert.equal(def.riskTier, "read");
    }
    for (const opCycleMutation of [
      "projects.cycle.create",
      "projects.cycle.update",
      "projects.cycle.complete",
    ]) {
      const def = byName.get(opCycleMutation);
      assert.ok(def, `${opCycleMutation} should be registered`);
      assert.equal(def.mutation, true);
      assert.equal(def.agentInvocable, true);
      assert.equal(def.managedAgentCallable, false);
    }
    for (const agentCallableMutation of [
      "projects.milestone.create",
      "projects.milestone.update",
      "projects.task.triage",
      "projects.comment.create",
      "projects.comment.update",
    ]) {
      const def = byName.get(agentCallableMutation);
      assert.ok(def, `${agentCallableMutation} should be registered`);
      assert.equal(def.mutation, true);
      assert.equal(def.agentInvocable, true);
      assert.equal(def.managedAgentCallable, true);
    }
    for (const nonAgentMutation of [
      "projects.milestone.delete",
      "projects.comment.delete",
    ]) {
      const def = byName.get(nonAgentMutation);
      assert.ok(def, `${nonAgentMutation} should be registered`);
      assert.equal(def.mutation, true);
      assert.equal(def.agentInvocable, false);
      assert.equal(def.managedAgentCallable, false);
    }
  } finally {
    await platform.close();
  }
});

test(
  "cycles enforce single-active lock, roll over unfinished tasks atomically, and reject completed edits",
  skip,
  async () => {
    const {
      platform,
      organizationId,
      owner,
      editor,
      asOwner,
      asEditor,
      asViewer,
      close,
    } = await setup();
    try {
      const project = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Linear Cycles" }),
      );
      const c1 = ProjectCycle.parse(
        await asEditor("projects.cycle.create", {
          startDate: "2026-11-01",
          endDate: "2026-11-14",
          status: "active",
        }),
      );
      assert.equal(c1.number, 1);
      assert.equal(c1.name, "Cycle 1");
      assert.equal(c1.status, "active");

      // Single-active-cycle lock on create and update
      await expectActionError(
        asEditor("projects.cycle.create", {
          startDate: "2026-11-15",
          endDate: "2026-11-28",
          status: "active",
        }),
        "CONFLICT",
        /already active/,
      );

      const c2 = ProjectCycle.parse(
        await asEditor("projects.cycle.create", {
          name: "Sprint 2",
          startDate: "2026-11-15",
          endDate: "2026-11-28",
        }),
      );
      assert.equal(c2.number, 2);
      assert.equal(c2.status, "upcoming");

      const c3 = ProjectCycle.parse(
        await asEditor("projects.cycle.create", {
          startDate: "2026-11-29",
          endDate: "2026-12-12",
        }),
      );
      assert.equal(c3.number, 3);

      await expectActionError(
        asEditor("projects.cycle.update", {
          id: c2.id,
          expectedVersion: c2.version,
          status: "active",
        }),
        "CONFLICT",
        /already active/,
      );

      // Merged date validation on update
      await expectActionError(
        asEditor("projects.cycle.update", {
          id: c2.id,
          expectedVersion: c2.version,
          startDate: "2026-12-01",
        }),
        "INVALID_INPUT",
        /End date/,
      );

      // Pre-check collision when activateTarget=true on non-active cycle while another cycle is active
      await expectActionError(
        asEditor("projects.cycle.complete", {
          id: c2.id,
          expectedVersion: c2.version,
          targetCycleId: c3.id,
          activateTarget: true,
        }),
        "CONFLICT",
        /already active/,
      );

      // Tasks in Cycle 1: 1 done, 2 unfinished
      const tDone = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: project.id,
          title: "Done in C1",
          status: "done",
          cycleId: c1.id,
        }),
      );
      const tOpen1 = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: project.id,
          title: "Open 1 in C1",
          status: "todo",
          cycleId: c1.id,
        }),
      );
      const tOpen2 = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: project.id,
          title: "Open 2 in C1",
          status: "in_progress",
          cycleId: c1.id,
        }),
      );

      const listed = z
        .array(ProjectCycle)
        .parse(await asViewer("projects.cycle.list", {}));
      assert.equal(listed.length, 3);
      assert.equal(listed[0]!.totalTasks, 3);
      assert.equal(listed[0]!.completedTasks, 1);

      // Pagination via after cursor
      const page1 = z
        .array(ProjectCycle)
        .parse(await asViewer("projects.cycle.list", { limit: 2 }));
      const page2 = z
        .array(ProjectCycle)
        .parse(
          await asViewer("projects.cycle.list", {
            after: page1[1]!.id,
            limit: 2,
          }),
        );
      assert.deepEqual(
        [...page1, ...page2].map((c) => c.id),
        [c1.id, c2.id, c3.id],
      );

      // Complete Cycle 1 with autoRollover -> earliest upcoming (c2) and activateTarget: true
      const completeKey = randomUUID();
      const completed = CompleteCycleResult.parse(
        await asEditor(
          "projects.cycle.complete",
          {
            id: c1.id,
            expectedVersion: c1.version,
            activateTarget: true,
          },
          completeKey,
        ),
      );
      assert.equal(completed.completedCycle.status, "completed");
      assert.equal(completed.completedCycle.totalTasks, 1);
      assert.equal(completed.completedCycle.completedTasks, 1);
      assert.equal(completed.targetCycle?.id, c2.id);
      assert.equal(completed.targetCycle?.status, "active");
      assert.equal(completed.targetCycle?.totalTasks, 2);
      assert.equal(completed.rolledOverCount, 2);

      // Verify rolled-over tasks and activity
      const open1After = TaskRecord.parse(
        await asEditor("projects.task.get", { id: tOpen1.id }),
      );
      const open2After = TaskRecord.parse(
        await asEditor("projects.task.get", { id: tOpen2.id }),
      );
      const doneAfter = TaskRecord.parse(
        await asEditor("projects.task.get", { id: tDone.id }),
      );
      assert.equal(open1After.cycleId, c2.id);
      assert.equal(open2After.cycleId, c2.id);
      assert.equal(doneAfter.cycleId, c1.id);

      const activity = z
        .array(TaskActivityEntry)
        .parse(await asEditor("projects.task.activity", { taskId: tOpen1.id }));
      assert.deepEqual(activity[0]!.changes, [
        { field: "cycle", from: c1.id, to: c2.id },
      ]);

      // Touches recorded for completed cycle, target cycle, and rolled-over tasks
      const [receipt] = await platform.db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, organizationId),
            eq(actionReceipts.key, completeKey),
          ),
        );
      assert.ok(receipt);
      const touchedIds = new Set(
        receipt.touched.map((t) => `${t.type}:${t.id}`),
      );
      assert.ok(touchedIds.has(`cycle:${c1.id}`));
      assert.ok(touchedIds.has(`cycle:${c2.id}`));
      assert.ok(touchedIds.has(`task:${tOpen1.id}`));
      assert.ok(touchedIds.has(`task:${tOpen2.id}`));

      // Completed cycles cannot be edited or re-completed
      await expectActionError(
        asEditor("projects.cycle.update", {
          id: c1.id,
          expectedVersion: completed.completedCycle.version,
          name: "Nope",
        }),
        "CONFLICT",
      );
      await expectActionError(
        asEditor("projects.cycle.complete", {
          id: c1.id,
          expectedVersion: completed.completedCycle.version,
        }),
        "CONFLICT",
      );

      // Complete Cycle 2 with explicit targetCycleId: null -> sends unfinished tasks to backlog (cycleId=null)
      const completed2 = CompleteCycleResult.parse(
        await asEditor("projects.cycle.complete", {
          id: c2.id,
          expectedVersion: completed.targetCycle!.version,
          targetCycleId: null,
        }),
      );
      assert.equal(completed2.targetCycle, null);
      assert.equal(completed2.rolledOverCount, 2);
      const backlogged = TaskRecord.parse(
        await asEditor("projects.task.get", { id: tOpen1.id }),
      );
      assert.equal(backlogged.cycleId, null);

      // Managed agent cannot invoke operator-only cycle mutations
      const agentId = randomUUID();
      await platform.db.transaction((tx) =>
        setManagedAgentAccess(
          { ...owner.principal, tx },
          {
            agentId,
            ownerUserId: owner.userId,
            enabled: true,
            projectIds: [project.id],
            channelIds: [],
            documentSpaceIds: [],
          },
        ),
      );
      const asAgent = call(platform, {
        ...editor.principal,
        actor: { kind: "agent", id: agentId },
      });
      await expectActionError(
        asAgent("projects.cycle.create", {
          startDate: "2026-12-15",
          endDate: "2026-12-28",
        }),
        "FORBIDDEN",
      );
      // Read actions work for active managed agent
      assert.ok(
        z.array(ProjectCycle).parse(await asAgent("projects.cycle.list", {}))
          .length >= 3,
      );

      // Tenant isolation
      const foreign = await createMember(platform, randomUUID(), "owner");
      const asForeign = call(platform, foreign.principal);
      assert.deepEqual(await asForeign("projects.cycle.list", {}), []);
      assert.equal(await asForeign("projects.cycle.get", { id: c1.id }), null);
      await expectActionError(
        asForeign("projects.cycle.update", {
          id: c3.id,
          expectedVersion: c3.version,
          name: "Hijack",
        }),
        "CONFLICT",
      );
      await expectActionError(
        asOwner("projects.task.create", {
          projectId: project.id,
          title: "Foreign cycle",
          cycleId: (
            await asForeign("projects.cycle.create", {
              startDate: "2026-11-01",
              endDate: "2026-11-10",
            }).then((r) => ProjectCycle.parse(r))
          ).id,
        }),
        "INVALID_INPUT",
      );
      void editor;
    } finally {
      await close();
    }
  },
);

test(
  "milestones enforce same-project validation, support bulk updates, and clear tasks cleanly on delete",
  skip,
  async () => {
    const {
      platform,
      organizationId,
      asEditor,
      asViewer,
      close,
    } = await setup();
    try {
      const p1 = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Alpha" }),
      );
      const p2 = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Beta" }),
      );
      const m1 = ProjectMilestone.parse(
        await asEditor("projects.milestone.create", {
          projectId: p1.id,
          name: "M1 Launch",
          targetDate: "2026-12-01",
        }),
      );
      const m2 = ProjectMilestone.parse(
        await asEditor("projects.milestone.create", {
          projectId: p1.id,
          name: "M2 GA",
        }),
      );
      assert.equal(m1.position, 0);
      assert.equal(m2.position, 1);

      const t1 = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: p1.id,
          title: "Alpha 1",
          milestoneId: m1.id,
        }),
      );
      const t2 = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: p1.id,
          title: "Alpha 2",
          status: "done",
        }),
      );
      const tOther = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: p2.id,
          title: "Beta 1",
        }),
      );

      // Cross-project milestone rejected on create, update, and bulkUpdate
      await expectActionError(
        asEditor("projects.task.create", {
          projectId: p2.id,
          title: "Cross project",
          milestoneId: m1.id,
        }),
        "INVALID_INPUT",
        /Milestone/,
      );
      await expectActionError(
        asEditor("projects.task.update", {
          id: tOther.id,
          expectedVersion: tOther.version,
          milestoneId: m1.id,
        }),
        "INVALID_INPUT",
        /Milestone/,
      );
      await expectActionError(
        asEditor("projects.task.bulkUpdate", {
          tasks: [
            { id: t2.id, expectedVersion: t2.version },
            { id: tOther.id, expectedVersion: tOther.version },
          ],
          changes: { milestoneId: m1.id },
        }),
        "INVALID_INPUT",
        /project/,
      );

      // Same-project bulkUpdate with milestoneId + cycleId succeeds
      const cycle = ProjectCycle.parse(
        await asEditor("projects.cycle.create", {
          name: "C1",
          startDate: "2026-11-01",
          endDate: "2026-11-14",
        }),
      );
      const bulkUpdated = z.array(TaskRecord).parse(
        await asEditor("projects.task.bulkUpdate", {
          tasks: [
            { id: t1.id, expectedVersion: t1.version },
            { id: t2.id, expectedVersion: t2.version },
          ],
          changes: { milestoneId: m1.id, cycleId: cycle.id },
        }),
      );
      assert.ok(
        bulkUpdated.every(
          (t) => t.milestoneId === m1.id && t.cycleId === cycle.id,
        ),
      );

      // Search includes cycleName and milestoneName
      const search = TaskSearchResult.parse(
        await asViewer("projects.task.search", {
          projectId: p1.id,
          milestoneId: m1.id,
          includeCompleted: true,
          today,
        }),
      );
      assert.equal(search.rows.length, 2);
      assert.equal(search.rows[0]!.cycleName, "C1");
      assert.equal(search.rows[0]!.milestoneName, "M1 Launch");

      // Milestone counts
      const list = z.array(ProjectMilestone).parse(
        await asViewer("projects.milestone.list", { projectId: p1.id }),
      );
      assert.equal(list[0]!.totalTasks, 2);
      assert.equal(list[0]!.completedTasks, 1);

      // Update milestone
      const updatedM1 = ProjectMilestone.parse(
        await asEditor("projects.milestone.update", {
          id: m1.id,
          expectedVersion: m1.version,
          status: "active",
        }),
      );
      assert.equal(updatedM1.status, "active");

      // Delete milestone clears milestoneId on tasks and records activity + outbox + touches
      const deleteKey = randomUUID();
      await asEditor(
        "projects.milestone.delete",
        { id: m1.id, expectedVersion: updatedM1.version },
        deleteKey,
      );
      const t1After = TaskRecord.parse(
        await asEditor("projects.task.get", { id: t1.id }),
      );
      assert.equal(t1After.milestoneId, null);
      const act = z
        .array(TaskActivityEntry)
        .parse(await asEditor("projects.task.activity", { taskId: t1.id }));
      assert.deepEqual(act[0]!.changes, [
        { field: "milestone", from: m1.id, to: null },
      ]);

      const [receipt] = await platform.db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, organizationId),
            eq(actionReceipts.key, deleteKey),
          ),
        );
      assert.ok(receipt);
      const touched = new Set(receipt.touched.map((t) => `${t.type}:${t.id}`));
      assert.ok(touched.has(`milestone:${m1.id}`));
      assert.ok(touched.has(`project:${p1.id}`));
      assert.ok(touched.has(`task:${t1.id}`));
      assert.ok(touched.has(`task:${t2.id}`));

      const outboxEvents = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(
          and(
            eq(coreSchema.outbox.organizationId, organizationId),
            eq(coreSchema.outbox.type, "projects.milestone.changed"),
          ),
        );
      assert.equal(outboxEvents.length, 4);
    } finally {
      await close();
    }
  },
);

test(
  "triage queue supports accept, decline, duplicate (with grant checks), snooze, and includeTriage search filtering",
  skip,
  async () => {
    const {
      platform,
      owner,
      editor,
      asOwner,
      asEditor,
      asViewer,
      close,
    } = await setup();
    try {
      const p1 = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Intake" }),
      );
      const p2 = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Restricted" }),
      );
      const cycle = ProjectCycle.parse(
        await asEditor("projects.cycle.create", {
          startDate: "2026-11-01",
          endDate: "2026-11-14",
        }),
      );
      const original = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: p1.id,
          title: "Original bug",
        }),
      );
      assert.equal(original.triageState, null);
      const secretOriginal = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: p2.id,
          title: "Secret original",
        }),
      );

      const pending1 = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: p1.id,
          title: "Triage accept me",
          triageState: "pending",
        }),
      );
      const pending2 = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: p1.id,
          title: "Triage decline me",
          triageState: "pending",
        }),
      );
      const pending3 = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: p1.id,
          title: "Triage duplicate me",
          triageState: "pending",
        }),
      );
      const pending4 = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: p1.id,
          title: "Triage snooze me",
          triageState: "pending",
        }),
      );

      // includeTriage: false excludes pending/declined, keeps null
      const withoutTriage = TaskSearchResult.parse(
        await asViewer("projects.task.search", {
          projectId: p1.id,
          includeTriage: false,
          today,
        }),
      );
      assert.deepEqual(
        withoutTriage.rows.map((r) => r.id),
        [original.id],
      );
      // Default (omitted includeTriage) keeps returning all tasks
      const allByDefault = TaskSearchResult.parse(
        await asViewer("projects.task.search", { projectId: p1.id, today }),
      );
      assert.equal(allByDefault.rows.length, 5);

      // Accept
      const accepted = TaskRecord.parse(
        await asEditor("projects.task.triage", {
          id: pending1.id,
          expectedVersion: pending1.version,
          action: "accept",
          priority: "high",
          assigneeId: editor.userId,
          cycleId: cycle.id,
        }),
      );
      assert.equal(accepted.triageState, "accepted");
      assert.equal(accepted.priority, "high");
      assert.equal(accepted.assigneeId, editor.userId);
      assert.equal(accepted.cycleId, cycle.id);

      // Decline -> moves to cancelled workflow status
      const declined = TaskRecord.parse(
        await asEditor("projects.task.triage", {
          id: pending2.id,
          expectedVersion: pending2.version,
          action: "decline",
        }),
      );
      assert.equal(declined.triageState, "declined");
      assert.equal(declined.statusCategory, "cancelled");

      // Snooze
      const snoozed = TaskRecord.parse(
        await asEditor("projects.task.triage", {
          id: pending4.id,
          expectedVersion: pending4.version,
          action: "snooze",
          snoozeUntil: "2026-11-20",
        }),
      );
      assert.equal(snoozed.triageState, "snoozed");
      assert.equal(snoozed.dueDate, "2026-11-20");

      // includeTriage: false now includes original, accepted, snoozed (not declined/pending)
      const afterResolution = TaskSearchResult.parse(
        await asViewer("projects.task.search", {
          projectId: p1.id,
          includeTriage: false,
          today,
        }),
      );
      assert.deepEqual(
        new Set(afterResolution.rows.map((r) => r.id)),
        new Set([original.id, accepted.id, snoozed.id]),
      );

      // Managed agent duplicate check enforces read grant on duplicateOfTaskId
      const agentId = randomUUID();
      await platform.db.transaction((tx) =>
        setManagedAgentAccess(
          { ...owner.principal, tx },
          {
            agentId,
            ownerUserId: owner.userId,
            enabled: true,
            projectIds: [p1.id],
            channelIds: [],
            documentSpaceIds: [],
          },
        ),
      );
      const asAgent = call(platform, {
        ...editor.principal,
        actor: { kind: "agent", id: agentId },
      });
      await expectActionError(
        asAgent("projects.task.triage", {
          id: pending3.id,
          expectedVersion: pending3.version,
          action: "duplicate",
          duplicateOfTaskId: secretOriginal.id,
        }),
        "FORBIDDEN",
      );

      // Duplicate self rejected
      await expectActionError(
        asEditor("projects.task.triage", {
          id: pending3.id,
          expectedVersion: pending3.version,
          action: "duplicate",
          duplicateOfTaskId: pending3.id,
        }),
        "INVALID_INPUT",
      );

      // Valid duplicate
      const duplicated = TaskRecord.parse(
        await asAgent("projects.task.triage", {
          id: pending3.id,
          expectedVersion: pending3.version,
          action: "duplicate",
          duplicateOfTaskId: original.id,
        }),
      );
      assert.equal(duplicated.triageState, "declined");
      assert.equal(duplicated.statusCategory, "cancelled");
      assert.deepEqual(duplicated.references, [
        { module: "projects", type: "task", id: original.id },
      ]);

      void asOwner;
    } finally {
      await close();
    }
  },
);

test(
  "comments support tuple cursor pagination, @member and @agent:<slug> mentions, notifications, author-only edits/deletes, and revoked agent guards",
  skip,
  async () => {
    const {
      platform,
      organizationId,
      owner,
      editor,
      viewer,
      asOwner,
      asEditor,
      asViewer,
      close,
    } = await setup();
    try {
      const project = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Discussions" }),
      );
      const task = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: project.id,
          title: "Discuss\nwith\tcontrol\x07chars",
        }),
      );

      // Register an active agent owned by owner, and a disabled agent
      const bot = AgentIdentity.parse(
        await asOwner("workspace.agent.register", {
          agentId: "agent:triage-bot",
          name: "Triage Bot",
          responsibleUserId: owner.userId,
        }),
      );
      await asOwner("workspace.agent.setGrants", {
        agentId: bot.agentId,
        expectedVersion: bot.version,
        grants: {
          projects: [{ id: project.id, access: "write" }],
          channels: [],
          documentSpaces: [],
          briefs: false,
        },
      });
      await asOwner("workspace.agent.register", {
        agentId: "agent:disabled-bot",
        name: "Disabled Bot",
        responsibleUserId: owner.userId,
      });
      const disabledLatest = AgentIdentity.parse(
        await asOwner("workspace.agent.get", { agentId: "agent:disabled-bot" }),
      );
      await asOwner("workspace.agent.disable", {
        agentId: "agent:disabled-bot",
        expectedVersion: disabledLatest.version,
      });

      // Mentionable gates members on member:read and filters out inactive agents
      const withoutMemberRead = z.array(TaskMentionCandidate).parse(
        await call(platform, {
          ...viewer.principal,
          permissions: ["project:read"],
        })("projects.comment.mentionable", { taskId: task.id }),
      );
      assert.equal(
        withoutMemberRead.some((c) => c.kind === "user"),
        false,
      );
      assert.deepEqual(
        withoutMemberRead.map((c) => c.id),
        ["agent:triage-bot"],
      );

      const withMemberRead = z.array(TaskMentionCandidate).parse(
        await asViewer("projects.comment.mentionable", { taskId: task.id }),
      );
      assert.ok(withMemberRead.some((c) => c.id === owner.userId && c.kind === "user"));
      assert.ok(withMemberRead.some((c) => c.id === "agent:triage-bot" && c.kind === "agent"));

      // Invalid explicit mention rejected
      await expectActionError(
        asEditor("projects.comment.create", {
          taskId: task.id,
          body: "Hello @disabled-bot",
          mentionIds: ["agent:disabled-bot"],
        }),
        "INVALID_INPUT",
      );

      // Create comment mentioning viewer + inline @agent:triage-bot
      const c1 = TaskComment.parse(
        await asEditor("projects.comment.create", {
          taskId: task.id,
          body: "Hey @viewer and @agent:triage-bot please review",
          mentionIds: [viewer.userId],
        }),
      );
      assert.deepEqual(
        c1.mentions.map((m) => [m.id, m.kind]),
        [
          [viewer.userId, "user"],
          ["agent:triage-bot", "agent"],
        ],
      );

      // Notifications created for viewer (comment-mention) and bot owner (agent-mention), control chars stripped
      const viewerNotifs = NotificationPage.parse(
        await asViewer("workspace.notification.list", { status: "unread" }),
      );
      assert.equal(viewerNotifs.rows.length, 1);
      assert.equal(viewerNotifs.rows[0]!.kind, "comment-mention");
      assert.equal(
        viewerNotifs.rows[0]!.summary,
        "Discuss with control chars",
      );

      const ownerNotifs = NotificationPage.parse(
        await asOwner("workspace.notification.list", { status: "unread" }),
      );
      assert.equal(ownerNotifs.rows.length, 1);
      assert.equal(ownerNotifs.rows[0]!.kind, "agent-mention");

      // Outbox ProjectCommentChanged strips display names from mentions
      const commentOutbox = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(
          and(
            eq(coreSchema.outbox.organizationId, organizationId),
            eq(coreSchema.outbox.type, "projects.comment.changed"),
          ),
        );
      assert.equal(commentOutbox.length, 1);
      assert.deepEqual(
        (commentOutbox[0]!.payload as { mentions: unknown[] }).mentions,
        [
          { id: viewer.userId, kind: "user" },
          { id: "agent:triage-bot", kind: "agent" },
        ],
      );

      // Author-only update and delete
      await expectActionError(
        asOwner("projects.comment.update", {
          id: c1.id,
          expectedVersion: c1.version,
          body: "Hijack",
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        asOwner("projects.comment.delete", {
          id: c1.id,
          expectedVersion: c1.version,
        }),
        "FORBIDDEN",
      );

      const c1Edited = TaskComment.parse(
        await asEditor("projects.comment.update", {
          id: c1.id,
          expectedVersion: c1.version,
          body: "Edited body",
        }),
      );
      assert.equal(c1Edited.version, 2);
      assert.ok(c1Edited.editedAt);

      // Stale version conflict
      await expectActionError(
        asEditor("projects.comment.update", {
          id: c1.id,
          expectedVersion: 1,
          body: "Stale",
        }),
        "CONFLICT",
      );

      // Delete comment tombstones and resolves mention notifications
      const c1Deleted = TaskComment.parse(
        await asEditor("projects.comment.delete", {
          id: c1.id,
          expectedVersion: c1Edited.version,
        }),
      );
      assert.equal(c1Deleted.body, "");
      assert.deepEqual(c1Deleted.mentions, []);
      assert.ok(c1Deleted.deletedAt);

      const viewerUnreadAfter = NotificationPage.parse(
        await asViewer("workspace.notification.list", { status: "unread" }),
      );
      const ownerUnreadAfter = NotificationPage.parse(
        await asOwner("workspace.notification.list", { status: "unread" }),
      );
      assert.equal(viewerUnreadAfter.rows.length, 0);
      assert.equal(ownerUnreadAfter.rows.length, 0);

      // Comment with zero mentions deletes cleanly (resolveNotifications guard)
      const c2 = TaskComment.parse(
        await asEditor("projects.comment.create", {
          taskId: task.id,
          body: "No mentions here",
        }),
      );
      const c2Deleted = TaskComment.parse(
        await asEditor("projects.comment.delete", {
          id: c2.id,
          expectedVersion: c2.version,
        }),
      );
      assert.ok(c2Deleted.deletedAt);

      // Tuple cursor pagination with identical created_at timestamps
      const c3 = TaskComment.parse(
        await asEditor("projects.comment.create", {
          taskId: task.id,
          body: "Third comment",
        }),
      );
      const c4 = TaskComment.parse(
        await asEditor("projects.comment.create", {
          taskId: task.id,
          body: "Fourth comment",
        }),
      );
      const sameTime = new Date("2026-11-05T12:00:00.000Z");
      await platform.db.execute(
        `update project_task_comments set created_at = '${sameTime.toISOString()}' where organization_id = '${organizationId}' and task_id = '${task.id}'`,
      );
      const p1 = TaskCommentPage.parse(
        await asViewer("projects.comment.list", { taskId: task.id, limit: 2 }),
      );
      assert.equal(p1.rows.length, 2);
      assert.ok(p1.nextCursor);
      const p2 = TaskCommentPage.parse(
        await asViewer("projects.comment.list", {
          taskId: task.id,
          after: p1.nextCursor,
          limit: 2,
        }),
      );
      assert.equal(p2.rows.length, 2);
      assert.equal(p2.nextCursor, null);
      assert.deepEqual(
        new Set([...p1.rows, ...p2.rows].map((r) => r.id)),
        new Set([c1.id, c2.id, c3.id, c4.id]),
      );

      // Invalid after cursor rejected
      await expectActionError(
        asViewer("projects.comment.list", {
          taskId: task.id,
          after: randomUUID(),
        }),
        "INVALID_INPUT",
      );

      // Managed agent comment + revoked grant guard
      const asBot = call(platform, {
        ...owner.principal,
        actor: { kind: "agent", id: bot.agentId },
        managedAgent: true,
      });
      const botComment = TaskComment.parse(
        await asBot("projects.comment.create", {
          taskId: task.id,
          body: "Automated note",
        }),
      );
      assert.equal(botComment.authorName, "Triage Bot");

      // Revoke bot's grant
      const botLatest = AgentIdentity.parse(
        await asOwner("workspace.agent.get", { agentId: bot.agentId }),
      );
      await asOwner("workspace.agent.setGrants", {
        agentId: bot.agentId,
        expectedVersion: botLatest.version,
        grants: {
          projects: [],
          channels: [],
          documentSpaces: [],
          briefs: false,
        },
      });
      await expectActionError(
        asBot("projects.comment.update", {
          id: botComment.id,
          expectedVersion: botComment.version,
          body: "Should be blocked after revocation",
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        asBot("projects.comment.list", { taskId: task.id }),
        "FORBIDDEN",
      );

      // Demoting responsible member to viewer excludes agent from mentionable
      const bot2 = AgentIdentity.parse(
        await asOwner("workspace.agent.register", {
          agentId: "agent:editor-bot",
          name: "Editor Bot",
          responsibleUserId: editor.userId,
        }),
      );
      void bot2;
      await setMembership(platform.db, organizationId, editor.userId, "viewer");
      const afterDemotion = z.array(TaskMentionCandidate).parse(
        await asViewer("projects.comment.mentionable", { taskId: task.id }),
      );
      assert.equal(
        afterDemotion.some((c) => c.id === "agent:editor-bot"),
        false,
      );
    } finally {
      await close();
    }
  },
);
