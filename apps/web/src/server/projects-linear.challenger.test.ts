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
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";

const skip = skipWithoutDatabase();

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

test(
  "cycles: concurrent active create/update, rollover edge cases, partial date validation, completed immutability",
  skip,
  async () => {
    const { asEditor, close } = await setup();
    try {
      // 1. Concurrent cycle creates with status: "active" -> strictly 1 succeeds, rest CONFLICT
      const createResults = await Promise.allSettled(
        Array.from({ length: 4 }, (_, i) =>
          asEditor("projects.cycle.create", {
            name: `Concurrent Active ${i}`,
            startDate: "2026-11-01",
            endDate: "2026-11-14",
            status: "active",
          }),
        ),
      );
      const createdFulfilled = createResults.filter(
        (r) => r.status === "fulfilled",
      );
      const createdRejected = createResults.filter(
        (r): r is PromiseRejectedResult => r.status === "rejected",
      );
      assert.equal(createdFulfilled.length, 1);
      assert.equal(createdRejected.length, 3);
      for (const r of createdRejected) {
        assert.equal((r.reason as { code?: string }).code, "CONFLICT");
      }

      const active = ProjectCycle.parse(createdFulfilled[0]!.value);

      // 2. Create two upcoming cycles and concurrently try to activate both
      const u1 = ProjectCycle.parse(
        await asEditor("projects.cycle.create", {
          startDate: "2026-11-15",
          endDate: "2026-11-28",
        }),
      );
      const u2 = ProjectCycle.parse(
        await asEditor("projects.cycle.create", {
          startDate: "2026-11-29",
          endDate: "2026-12-12",
        }),
      );

      // Partial endDate < stored startDate rejected
      await expectActionError(
        asEditor("projects.cycle.update", {
          id: u1.id,
          expectedVersion: u1.version,
          endDate: "2026-11-10",
        }),
        "INVALID_INPUT",
        /End date/,
      );

      // Partial startDate > stored endDate rejected
      await expectActionError(
        asEditor("projects.cycle.update", {
          id: u1.id,
          expectedVersion: u1.version,
          startDate: "2026-12-01",
        }),
        "INVALID_INPUT",
        /End date/,
      );

      // Complete active cycle with activateTarget=true rolls into u1 and activates u1
      const c1 = CompleteCycleResult.parse(
        await asEditor("projects.cycle.complete", {
          id: active.id,
          expectedVersion: active.version,
          activateTarget: true,
        }),
      );
      assert.equal(c1.completedCycle.status, "completed");
      assert.equal(c1.targetCycle?.id, u1.id);
      assert.equal(c1.targetCycle?.status, "active");

      // Completed cycle immutability: partial update and completion both rejected
      await expectActionError(
        asEditor("projects.cycle.update", {
          id: active.id,
          expectedVersion: c1.completedCycle.version,
          endDate: "2026-11-15",
        }),
        "CONFLICT",
      );

      // Concurrent update trying to activate u2 while u1 is active -> CONFLICT
      await expectActionError(
        asEditor("projects.cycle.update", {
          id: u2.id,
          expectedVersion: u2.version,
          status: "active",
        }),
        "CONFLICT",
      );

      // Completing upcoming u2 with activateTarget=true rolling into already-active u1 succeeds cleanly
      const c2 = CompleteCycleResult.parse(
        await asEditor("projects.cycle.complete", {
          id: u2.id,
          expectedVersion: u2.version,
          targetCycleId: u1.id,
          activateTarget: true,
        }),
      );
      assert.equal(c2.completedCycle.status, "completed");
      assert.equal(c2.targetCycle?.id, u1.id);
      assert.equal(c2.targetCycle?.status, "active");

      // Concurrent complete of u1 (no upcoming left)
      const u1Latest = ProjectCycle.parse(
        await asEditor("projects.cycle.get", { id: u1.id }),
      );
      const completeRace = await Promise.allSettled([
        asEditor("projects.cycle.complete", {
          id: u1.id,
          expectedVersion: u1Latest.version,
          activateTarget: true,
        }),
        asEditor("projects.cycle.complete", {
          id: u1.id,
          expectedVersion: u1Latest.version,
          activateTarget: true,
        }),
      ]);
      assert.equal(
        completeRace.filter((r) => r.status === "fulfilled").length,
        1,
      );
      assert.equal(
        completeRace.filter((r) => r.status === "rejected").length,
        1,
      );
    } finally {
      await close();
    }
  },
);

test(
  "milestones: cross-project boundaries via create/update/triage/bulkUpdate and delete cleanup",
  skip,
  async () => {
    const { platform, organizationId, asEditor, close } = await setup();
    try {
      const pA = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Project A" }),
      );
      const pB = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Project B" }),
      );
      const mB = ProjectMilestone.parse(
        await asEditor("projects.milestone.create", {
          projectId: pB.id,
          name: "B Milestone",
        }),
      );
      const mA = ProjectMilestone.parse(
        await asEditor("projects.milestone.create", {
          projectId: pA.id,
          name: "A Milestone",
        }),
      );

      const tA = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: pA.id,
          title: "Task in A",
          triageState: "pending",
        }),
      );

      // task.create in project A with milestone from project B -> rejected
      await expectActionError(
        asEditor("projects.task.create", {
          projectId: pA.id,
          title: "Bad cross create",
          milestoneId: mB.id,
        }),
        "INVALID_INPUT",
      );

      // task.update in project A with milestone from project B -> rejected
      await expectActionError(
        asEditor("projects.task.update", {
          id: tA.id,
          expectedVersion: tA.version,
          milestoneId: mB.id,
        }),
        "INVALID_INPUT",
      );

      // task.triage in project A with milestone from project B -> rejected
      await expectActionError(
        asEditor("projects.task.triage", {
          id: tA.id,
          expectedVersion: tA.version,
          action: "accept",
          milestoneId: mB.id,
        }),
        "INVALID_INPUT",
      );

      // task.bulkUpdate with only project A task and project B milestone -> rejected
      await expectActionError(
        asEditor("projects.task.bulkUpdate", {
          tasks: [{ id: tA.id, expectedVersion: tA.version }],
          changes: { milestoneId: mB.id },
        }),
        "INVALID_INPUT",
      );

      // UpdateTask forbids projectId (tasks cannot move across projects while retaining milestoneId)
      await assert.rejects(
        () =>
          asEditor("projects.task.update", {
            id: tA.id,
            expectedVersion: tA.version,
            projectId: pB.id,
          }),
        /Unrecognized key/i,
      );

      // Assign mA to tA, then delete mA -> clears milestoneId, records activity and touches
      const tAWithMilestone = TaskRecord.parse(
        await asEditor("projects.task.triage", {
          id: tA.id,
          expectedVersion: tA.version,
          action: "accept",
          milestoneId: mA.id,
        }),
      );
      assert.equal(tAWithMilestone.milestoneId, mA.id);

      const delKey = randomUUID();
      await asEditor(
        "projects.milestone.delete",
        { id: mA.id, expectedVersion: mA.version },
        delKey,
      );
      const tAAfterDelete = TaskRecord.parse(
        await asEditor("projects.task.get", { id: tA.id }),
      );
      assert.equal(tAAfterDelete.milestoneId, null);

      const activity = z
        .array(TaskActivityEntry)
        .parse(await asEditor("projects.task.activity", { taskId: tA.id }));
      assert.deepEqual(activity[0]!.changes, [
        { field: "milestone", from: mA.id, to: null },
      ]);

      const [receipt] = await platform.db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, organizationId),
            eq(actionReceipts.key, delKey),
          ),
        );
      assert.ok(receipt);
      const touched = new Set(receipt.touched.map((t) => `${t.type}:${t.id}`));
      assert.ok(touched.has(`milestone:${mA.id}`));
      assert.ok(touched.has(`project:${pA.id}`));
      assert.ok(touched.has(`task:${tA.id}`));
    } finally {
      await close();
    }
  },
);

test(
  "comments: natural timestamp microsecond cursor pagination does not duplicate or loop",
  skip,
  async () => {
    const { platform, organizationId, asEditor, asViewer, close } = await setup();
    try {
      const project = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Cursor Bug Probe" }),
      );
      const task = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: project.id,
          title: "Comments with sub-millisecond timestamps",
        }),
      );

      // Natural Postgres DEFAULT now() produces sub-millisecond microseconds;
      // cursor pagination must still advance without duplicating c1.
      const c1 = TaskComment.parse(
        await asEditor("projects.comment.create", {
          taskId: task.id,
          body: "First",
        }),
      );
      const c2 = TaskComment.parse(
        await asEditor("projects.comment.create", {
          taskId: task.id,
          body: "Second",
        }),
      );
      const c3 = TaskComment.parse(
        await asEditor("projects.comment.create", {
          taskId: task.id,
          body: "Third",
        }),
      );

      const page1 = TaskCommentPage.parse(
        await asViewer("projects.comment.list", { taskId: task.id, limit: 1 }),
      );
      assert.equal(page1.rows.length, 1);
      assert.equal(page1.rows[0]!.id, c1.id);
      assert.ok(page1.nextCursor);

      const page2 = TaskCommentPage.parse(
        await asViewer("projects.comment.list", {
          taskId: task.id,
          after: page1.nextCursor,
          limit: 1,
        }),
      );
      assert.equal(page2.rows.length, 1);
      assert.notEqual(
        page2.rows[0]!.id,
        c1.id,
        "Cursor pagination must advance past c1 even when created_at has non-zero microseconds",
      );
      assert.equal(page2.rows[0]!.id, c2.id);

      const page3 = TaskCommentPage.parse(
        await asViewer("projects.comment.list", {
          taskId: task.id,
          after: page2.nextCursor!,
          limit: 1,
        }),
      );
      assert.equal(page3.rows.length, 1);
      assert.equal(page3.rows[0]!.id, c3.id);
      assert.equal(page3.nextCursor, null);
      void platform;
      void organizationId;
    } finally {
      await close();
    }
  },
);

test(
  "comments & mentions: boundary parsing, downgraded/revoked agents, tombstone rejection, self-mention delete",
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
        await asEditor("projects.project.create", { name: "Mentions Probe" }),
      );
      const task = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: project.id,
          title: "Mention boundaries",
        }),
      );

      const bot = AgentIdentity.parse(
        await asOwner("workspace.agent.register", {
          agentId: "agent:my-bot",
          name: "My Bot",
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

      // Single-char slug agent
      await asOwner("workspace.agent.register", {
        agentId: "agent:a",
        name: "Single Char Bot",
        responsibleUserId: owner.userId,
      });

      // Email-like and prefix-attached tokens must NOT mention agent:my-bot
      const nonMention = TaskComment.parse(
        await asEditor("projects.comment.create", {
          taskId: task.id,
          body: "Contact email@agent:my-bot or foo_bar@agent:my-bot or hey @agent:my-bot-extra",
        }),
      );
      assert.deepEqual(nonMention.mentions, []);

      // Valid boundary tokens (parens, punctuation, start of string, single-char slug)
      const validMentions = TaskComment.parse(
        await asEditor("projects.comment.create", {
          taskId: task.id,
          body: "@agent:a please check with (@agent:my-bot).",
        }),
      );
      assert.deepEqual(
        validMentions.mentions.map((m) => m.id).sort(),
        ["agent:a", "agent:my-bot"],
      );

      // Self-mention only -> zero notifications -> delete succeeds cleanly (resolveNotifications guard)
      const selfOnly = TaskComment.parse(
        await asEditor("projects.comment.create", {
          taskId: task.id,
          body: "Self note",
          mentionIds: [editor.userId],
        }),
      );
      const selfDeleted = TaskComment.parse(
        await asEditor("projects.comment.delete", {
          id: selfOnly.id,
          expectedVersion: selfOnly.version,
        }),
      );
      assert.ok(selfDeleted.deletedAt);

      // Tombstone edit and re-delete rejection
      await expectActionError(
        asEditor("projects.comment.update", {
          id: selfOnly.id,
          expectedVersion: selfDeleted.version,
          body: "Resurrect",
        }),
        "INVALID_INPUT",
      );
      await expectActionError(
        asEditor("projects.comment.delete", {
          id: selfOnly.id,
          expectedVersion: selfDeleted.version,
        }),
        "INVALID_INPUT",
      );

      // Managed agent creates comment, then is downgraded to "read" -> cannot update
      const asBot = call(platform, {
        ...owner.principal,
        actor: { kind: "agent", id: bot.agentId },
        managedAgent: true,
      });
      const botComment = TaskComment.parse(
        await asBot("projects.comment.create", {
          taskId: task.id,
          body: "Bot comment",
        }),
      );

      const botV2 = AgentIdentity.parse(
        await asOwner("workspace.agent.get", { agentId: bot.agentId }),
      );
      await asOwner("workspace.agent.setGrants", {
        agentId: bot.agentId,
        expectedVersion: botV2.version,
        grants: {
          projects: [{ id: project.id, access: "read" }],
          channels: [],
          documentSpaces: [],
          briefs: false,
        },
      });
      await expectActionError(
        asBot("projects.comment.update", {
          id: botComment.id,
          expectedVersion: botComment.version,
          body: "Should fail when downgraded to read",
        }),
        "FORBIDDEN",
      );

      // Downgraded to propose -> still cannot create or update comments
      const botV3 = AgentIdentity.parse(
        await asOwner("workspace.agent.get", { agentId: bot.agentId }),
      );
      await asOwner("workspace.agent.setGrants", {
        agentId: bot.agentId,
        expectedVersion: botV3.version,
        grants: {
          projects: [{ id: project.id, access: "propose" }],
          channels: [],
          documentSpaces: [],
          briefs: false,
        },
      });
      await expectActionError(
        asBot("projects.comment.create", {
          taskId: task.id,
          body: "Should fail with propose grant",
        }),
        "FORBIDDEN",
      );

      // Orphaned owner (removed from workspace) excludes registered agent from mentionable
      const botTemp = AgentIdentity.parse(
        await asOwner("workspace.agent.register", {
          agentId: "agent:temp-owner-bot",
          name: "Temp Owner Bot",
          responsibleUserId: editor.userId,
        }),
      );
      void botTemp;
      await platform.db.execute(
        `delete from memberships where organization_id = '${organizationId}' and user_id = '${editor.userId}'`,
      );
      const mentionable = z.array(TaskMentionCandidate).parse(
        await asViewer("projects.comment.mentionable", { taskId: task.id }),
      );
      assert.equal(
        mentionable.some((c) => c.id === "agent:temp-owner-bot"),
        false,
      );
      void NotificationPage;
    } finally {
      await close();
    }
  },
);

test(
  "triage: cross-org isolation, managed agent grant enforcement, uppercase self-duplicate",
  skip,
  async () => {
    const { platform, owner, editor, asOwner, asEditor, close } = await setup();
    try {
      const p1 = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Triage P1" }),
      );
      const p2 = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Triage P2" }),
      );
      const pending = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: p1.id,
          title: "Pending triage",
          triageState: "pending",
        }),
      );
      const p2Task = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: p2.id,
          title: "Ungranted original",
        }),
      );

      // Managed agent with write on p1 only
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
        managedAgent: true,
      });

      // Duplicate pointing to ungranted p2 task -> FORBIDDEN
      await expectActionError(
        asAgent("projects.task.triage", {
          id: pending.id,
          expectedVersion: pending.version,
          action: "duplicate",
          duplicateOfTaskId: p2Task.id,
        }),
        "FORBIDDEN",
      );

      // Uppercase self-duplicate -> INVALID_INPUT
      await expectActionError(
        asEditor("projects.task.triage", {
          id: pending.id,
          expectedVersion: pending.version,
          action: "duplicate",
          duplicateOfTaskId: pending.id.toUpperCase(),
        }),
        "INVALID_INPUT",
      );

      // Foreign org task / duplicateOfTaskId isolation
      const foreign = await createMember(platform, randomUUID(), "owner");
      const asForeign = call(platform, foreign.principal);
      const foreignProject = ProjectRecord.parse(
        await asForeign("projects.project.create", { name: "Foreign" }),
      );
      const foreignTask = TaskRecord.parse(
        await asForeign("projects.task.create", {
          projectId: foreignProject.id,
          title: "Foreign task",
          triageState: "pending",
        }),
      );

      await expectActionError(
        asEditor("projects.task.triage", {
          id: pending.id,
          expectedVersion: pending.version,
          action: "duplicate",
          duplicateOfTaskId: foreignTask.id,
        }),
        "INVALID_INPUT",
      );
      await expectActionError(
        asForeign("projects.task.triage", {
          id: pending.id,
          expectedVersion: pending.version,
          action: "accept",
        }),
        "CONFLICT",
      );
      void asOwner;
      void setMembership;
    } finally {
      await close();
    }
  },
);

test(
  "cycles & bulkUpdate: rollover respects per-project doneCategories and bulkUpdate clears cycle/milestone without clobbering other fields",
  skip,
  async () => {
    const { asOwner, asEditor, close } = await setup();
    try {
      const pDefault = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Default Done" }),
      );
      const pStrict = ProjectRecord.parse(
        await asEditor("projects.project.create", { name: "Strict Done" }),
      );
      // Configure pStrict so only "completed" counts as done (cancelled is NOT done)
      await asOwner("projects.workflow.publish", {
        projectId: pStrict.id,
        expectedRevision: null,
        statusMapping: {},
        content: {
          statuses: [
            { key: "todo", name: "To do", category: "unstarted" },
            { key: "done", name: "Done", category: "completed" },
            { key: "cancelled", name: "Cancelled", category: "cancelled" },
          ],
          defaultStatus: "todo",
          doneCategories: ["completed"],
        },
      });

      const c1 = ProjectCycle.parse(
        await asEditor("projects.cycle.create", {
          startDate: "2026-11-01",
          endDate: "2026-11-14",
          status: "active",
        }),
      );
      const c2 = ProjectCycle.parse(
        await asEditor("projects.cycle.create", {
          startDate: "2026-11-15",
          endDate: "2026-11-28",
        }),
      );
      const m1 = ProjectMilestone.parse(
        await asEditor("projects.milestone.create", {
          projectId: pDefault.id,
          name: "M1",
        }),
      );

      const tDefaultCancelled = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: pDefault.id,
          title: "Cancelled in default project",
          status: "cancelled",
          cycleId: c1.id,
          milestoneId: m1.id,
          estimate: 5,
        }),
      );
      const tStrictCancelled = TaskRecord.parse(
        await asEditor("projects.task.create", {
          projectId: pStrict.id,
          title: "Cancelled in strict project",
          status: "cancelled",
          cycleId: c1.id,
        }),
      );

      const rolled = CompleteCycleResult.parse(
        await asEditor("projects.cycle.complete", {
          id: c1.id,
          expectedVersion: c1.version,
        }),
      );
      assert.equal(rolled.rolledOverCount, 1);
      assert.equal(rolled.targetCycle?.id, c2.id);

      const defaultAfter = TaskRecord.parse(
        await asEditor("projects.task.get", { id: tDefaultCancelled.id }),
      );
      const strictAfter = TaskRecord.parse(
        await asEditor("projects.task.get", { id: tStrictCancelled.id }),
      );
      assert.equal(defaultAfter.cycleId, c1.id);
      assert.equal(strictAfter.cycleId, c2.id);

      // bulkUpdate clearing cycleId & milestoneId preserves estimate and status
      const cleared = z.array(TaskRecord).parse(
        await asEditor("projects.task.bulkUpdate", {
          tasks: [
            { id: defaultAfter.id, expectedVersion: defaultAfter.version },
            { id: strictAfter.id, expectedVersion: strictAfter.version },
          ],
          changes: { cycleId: null, milestoneId: null },
        }),
      );
      assert.equal(cleared[0]!.cycleId, null);
      assert.equal(cleared[0]!.milestoneId, null);
      assert.equal(cleared[0]!.estimate, 5);
      assert.equal(cleared[1]!.cycleId, null);
    } finally {
      await close();
    }
  },
);
