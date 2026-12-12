import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ProjectRecord,
  TaskRecord,
  CompanyRecord,
  DealRecord,
  OnboardingTemplate,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  actionReceipts,
  coreSchema,
  setManagedAgentAccess,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import {
  call,
  createMember,
  createTestPlatform,
  drainEvents,
  expectActionError,
  inspectEvents,
  servicePrincipal,
  skipWithoutDatabase,
  type Platform,
} from "@owneverything/testing";
import { defaultPlugins } from "./platform.ts";
import { onboardingExample } from "./onboarding-plugin.example.ts";

const skip = skipWithoutDatabase();
const operator = (organizationId: string = randomUUID()): Principal =>
  servicePrincipal(
    organizationId,
    [...crm.manifest.permissions, ...projects.manifest.permissions],
    "test-operator",
  );
const addMember = async (
  platform: Platform,
  organizationId: string,
  name = "Example member",
) => (await createMember(platform, organizationId, "editor", { name })).userId;
function override(
  action: string,
  handler: Parameters<
    Parameters<ServerPlugin["install"]>[0]["actions"]["override"]
  >[0]["handler"],
): ServerPlugin {
  return {
    manifest: {
      name: "test-policy",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["onboarding:run", "project:write"],
      actions: [],
      publishes: [],
      subscribes: [],
    },
    install({ actions }) {
      actions.override({ plugin: "test-policy", action, handler });
    },
  };
}

test(
  "Projects runs without CRM, persists edits, and enforces versions, permissions and tenant links",
  skip,
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [projects],
    });
    const actor = operator(organizationId);
    const execute = call(platform, actor);
    try {
      // createTestPlatform already migrated; running again must be a no-op.
      await platform.migrate();
      assert.throws(
        () => platform.actions.get("crm.deal.create"),
        /Unknown action/,
      );
      const member = await addMember(platform, actor.organizationId);
      const foreignMember = await addMember(platform, randomUUID());
      const record = ProjectRecord.parse(
        await execute("projects.project.create", {
          name: "Persistent project",
          ownerId: member,
        }),
      );
      const task = TaskRecord.parse(
        await execute("projects.task.create", {
          projectId: record.id,
          title: "First task",
          assigneeId: member,
          dueDate: "2026-11-01",
        }),
      );
      const updated = TaskRecord.parse(
        await execute("projects.task.update", {
          id: task.id,
          expectedVersion: task.version,
          title: task.title,
          assigneeId: member,
          status: "done",
          dueDate: task.dueDate,
        }),
      );
      assert.equal(updated.status, "done");
      assert.equal(updated.version, 2);
      await assert.rejects(
        execute("projects.task.update", {
          id: task.id,
          expectedVersion: 1,
          title: "Stale",
        }),
        /refresh/,
      );
      await assert.rejects(
        execute("projects.project.update", {
          id: record.id,
          expectedVersion: 9,
          name: "Stale",
        }),
        /refresh/,
      );
      await assert.rejects(
        execute("projects.task.create", {
          projectId: record.id,
          title: "Foreign owner",
          assigneeId: foreignMember,
        }),
        /assignee/,
      );
      const other = call(platform, operator());
      assert.deepEqual(await other("projects.project.list", {}), []);
      assert.deepEqual(
        await other("projects.task.list", { projectId: record.id }),
        [],
      );
      await assert.rejects(
        other("projects.task.create", {
          projectId: record.id,
          title: "Wrong workspace",
        }),
        /not available/,
      );
      await assert.rejects(
        other("projects.project.create", {
          name: "Wrong company",
          companyId: randomUUID(),
        }),
        /Company/,
      );
      const viewer = { ...actor, permissions: ["project:read"] };
      assert.equal(TaskRecord.parse(await call(platform, viewer)("projects.task.get", { id: task.id })).status, "done");
      assert.equal(await other("projects.task.get", { id: task.id }), null);
      assert.equal(await execute("projects.task.get", { id: randomUUID() }), null);
      await expectActionError(call(platform, { ...actor, permissions: [] })("projects.task.get", { id: task.id }), "FORBIDDEN");
      assert.equal(
        z
          .array(ProjectRecord)
          .parse(
            await call(platform, viewer)("projects.project.list", {}),
          ).length,
        1,
      );
      await expectActionError(
        call(platform, viewer)("projects.task.update", {
          id: task.id,
          expectedVersion: 2,
          title: "Denied",
        }),
        "FORBIDDEN",
        /permission/,
      );
      const connected = await createTestPlatform({
        plugins: [projects],
        organizationId,
        migrate: false,
      });
      try {
        assert.equal(
          z
            .array(TaskRecord)
            .parse(
              await call(connected.platform, actor)("projects.task.list", {
                projectId: record.id,
              }),
            )[0]?.status,
          "done",
        );
      } finally {
        await connected.close();
      }
      await setMembership(platform.db, actor.organizationId, member, null);
      await assert.rejects(
        execute("projects.task.create", {
          projectId: record.id,
          title: "Removed member",
          assigneeId: member,
        }),
        /assignee/,
      );
    } finally {
      await close();
    }
  },
);

test(
  "won deals produce one onboarding project with persisted assignments, tasks and provenance",
  skip,
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    try {
      const actor: Principal = {
        ...operator(organizationId),
        actor: { kind: "user", id: await addMember(platform, organizationId) },
      };
      const execute = call(platform, actor);
      const company = CompanyRecord.parse(
        await execute("crm.company.create", {
          name: "Example onboarding company",
        }),
      );
      const deal = DealRecord.parse(
        await execute("crm.deal.create", {
          name: "New agreement",
          companyId: company.id,
          stage: "won",
          valueMinor: 120000,
          currency: "USD",
        }),
      );
      assert.equal(
        z.array(ProjectRecord).parse(await execute("projects.project.list", {}))
          .length,
        0,
      );
      await drainEvents(platform);
      const [project] = z
        .array(ProjectRecord)
        .parse(await execute("projects.project.list", { sourceDealId: deal.id }));
      assert.ok(project);
      assert.equal(project.ownerId, actor.actor.id);
      assert.equal(project.companyId, company.id);
      assert.equal(project.onboarding?.triggeredBy.id, actor.actor.id);
      const taskRows = z
        .array(TaskRecord)
        .parse(await execute("projects.task.list", { projectId: project.id }));
      assert.equal(taskRows.length, 3);
      assert.ok(taskRows.every((task) => task.assigneeId === actor.actor.id));
      assert.equal(
        taskRows.find((task) => task.title === "Schedule the kickoff")?.dueDate,
        new Date(Date.parse(project.onboarding!.occurredAt) + 2 * 86_400_000)
          .toISOString()
          .slice(0, 10),
      );
      const task = taskRows[0]!;
      await execute("projects.task.update", {
        id: task.id,
        expectedVersion: task.version,
        title: task.title,
        status: "done",
      });
      const { version, ...fields } = deal;
      const reopened = DealRecord.parse(
        await execute("crm.deal.update", {
          ...fields,
          stage: "negotiation",
          expectedVersion: version,
        }),
      );
      await execute("crm.deal.update", {
        ...fields,
        stage: "won",
        expectedVersion: reopened.version,
      });
      await drainEvents(platform);
      assert.equal(
        z
          .array(ProjectRecord)
          .parse(await execute("projects.project.list", { sourceDealId: deal.id }))
          .length,
        1,
      );
      assert.equal(
        z
          .array(TaskRecord)
          .parse(await execute("projects.task.list", { projectId: project.id }))
          .find((row) => row.id === task.id)?.status,
        "done",
      );
      const receipt = (await platform.db.select().from(actionReceipts)).find(
        (row) =>
          row.organizationId === actor.organizationId &&
          row.action === "projects.onboarding.create",
      );
      assert.deepEqual(receipt?.actor, {
        kind: "service",
        id: "projects.onboarding",
      });
      const editor = {
        ...actor,
        permissions: ["project:read", "project:write"],
      };
      await expectActionError(
        call(platform, editor)(
          "projects.onboarding.create",
          project.onboarding!,
        ),
        "FORBIDDEN",
        /permission/,
      );
      await expectActionError(
        call(platform, editor)("projects.project.create", {
          name: "Forged origin",
          companyId: company.id,
          onboarding: project.onboarding,
        }),
        "FORBIDDEN",
        /provenance/,
      );
    } finally {
      await close();
    }
  },
);

test(
  "customer template and assignment plugins apply together; retries and upgrades preserve existing plans",
  skip,
  async () => {
    const setup = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    const { organizationId } = setup;
    const actor = operator(organizationId);
    let owner: string;
    let companyId: string;
    try {
      owner = await addMember(setup.platform, organizationId, "Delivery lead");
      companyId = CompanyRecord.parse(
        await call(setup.platform, actor)("crm.company.create", {
          name: "Example custom onboarding",
        }),
      ).id;
    } finally {
      await setup.close();
    }
    const { platform, close } = await createTestPlatform({
      plugins: [crm, projects, onboardingExample(owner!)],
      organizationId,
      migrate: false,
    });
    const execute = call(platform, actor);
    const input = {
      eventId: randomUUID(),
      occurredAt: "2026-10-27T23:30:00.000Z",
      triggeredBy: actor.actor,
      deal: {
        dealId: randomUUID(),
        customerId: companyId!,
        valueMinor: 1500000,
        currency: "USD",
      },
    };
    try {
      const [a, b] = await Promise.all([
        execute("projects.onboarding.create", input),
        execute("projects.onboarding.create", { ...input, eventId: randomUUID() }),
      ]);
      const project = ProjectRecord.parse(a);
      assert.equal(ProjectRecord.parse(b).id, project.id);
      assert.equal(project.ownerId, owner!);
      assert.equal(
        project.onboarding?.template.key,
        "customer-onboarding.delivery",
      );
      const taskRows = z
        .array(TaskRecord)
        .parse(await execute("projects.task.list", { projectId: project.id }));
      assert.equal(taskRows.length, 4);
      assert.ok(taskRows.every((task) => task.assigneeId === owner!));
      assert.equal(
        taskRows.find((task) => task.title.includes("success criteria"))
          ?.dueDate,
        "2026-11-17",
      );
      const upgraded = await createTestPlatform({
        plugins: [
          crm,
          projects,
          override("projects.onboarding.template", async () => {
            throw new Error("New policy must not run for an existing handoff");
          }),
        ],
        organizationId,
        migrate: false,
      });
      try {
        assert.deepEqual(
          await call(upgraded.platform, actor)("projects.onboarding.create", {
            ...input,
            eventId: randomUUID(),
          }),
          project,
        );
      } finally {
        await upgraded.close();
      }
    } finally {
      await close();
    }
  },
);

test(
  "failed task overrides roll back the full handoff, surface a failed event, and can be retried",
  skip,
  async () => {
    let reject = true;
    const failure = override(
      "projects.task.create",
      async (_input, _ctx, next) => {
        const result = await next();
        if (reject) throw new Error("Simulated customer policy failure");
        return result;
      },
    );
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [crm, projects, failure],
      enableApps: ["crm"],
      outbox: { maxAttempts: 1 },
    });
    const actor = operator(organizationId);
    const execute = call(platform, actor);
    try {
      const company = CompanyRecord.parse(
        await execute("crm.company.create", { name: "Retry example" }),
      );
      const deal = DealRecord.parse(
        await execute("crm.deal.create", {
          name: "Retry agreement",
          companyId: company.id,
          stage: "won",
          valueMinor: 100,
          currency: "USD",
        }),
      );
      await drainEvents(platform);
      assert.deepEqual(await execute("projects.project.list", {}), []);
      const records = await platform.db.select().from(coreSchema.outbox);
      assert.equal(
        records.filter(
          (row) =>
            row.organizationId === actor.organizationId &&
            row.type.startsWith("projects."),
        ).length,
        0,
      );
      assert.equal(
        (await platform.db.select().from(actionReceipts)).filter(
          (row) =>
            row.organizationId === actor.organizationId &&
            row.action === "projects.onboarding.create",
        ).length,
        0,
      );
      const failed = (await inspectEvents(platform)).failures.find(
        (row) => row.organizationId === actor.organizationId,
      );
      assert.ok(failed);
      assert.match(failed.lastError!, /policy failure/);
      reject = false;
      assert.equal(await platform.events.retryFailed(failed.id), true);
      await drainEvents(platform);
      const [project] = z
        .array(ProjectRecord)
        .parse(await execute("projects.project.list", { sourceDealId: deal.id }));
      assert.ok(project);
      assert.equal(
        project.ownerId,
        null,
        "Service-triggered wins remain unassigned by default",
      );
      assert.equal(
        z
          .array(TaskRecord)
          .parse(await execute("projects.task.list", { projectId: project.id }))
          .length,
        3,
      );
      assert.equal(await platform.events.retryFailed(failed.id), false);
    } finally {
      await close();
    }
  },
);

test(
  "invalid template and assignment overrides cannot leave partial onboarding rows",
  skip,
  async () => {
    const setup = await createTestPlatform({
      plugins: defaultPlugins,
      enableApps: ["crm"],
    });
    const { organizationId } = setup;
    const actor = operator(organizationId);
    let companyId: string;
    try {
      companyId = CompanyRecord.parse(
        await call(setup.platform, actor)("crm.company.create", {
          name: "Invalid policy example",
        }),
      ).id;
    } finally {
      await setup.close();
    }
    const cases = [
      override("projects.onboarding.template", async (_input, _ctx, next) => {
        const template = OnboardingTemplate.parse(await next());
        return { ...template, tasks: [template.tasks[0], template.tasks[0]] };
      }),
      override("projects.onboarding.assign", async () => ({
        ownerId: null,
        taskAssignees: {},
      })),
      onboardingExample(randomUUID()),
    ];
    for (const policy of cases) {
      const { platform, close } = await createTestPlatform({
        plugins: [crm, projects, policy],
        organizationId,
        migrate: false,
      });
      const execute = call(platform, actor);
      try {
        await assert.rejects(
          execute("projects.onboarding.create", {
            eventId: randomUUID(),
            occurredAt: new Date().toISOString(),
            triggeredBy: actor.actor,
            deal: {
              dealId: randomUUID(),
              customerId: companyId!,
              valueMinor: 100,
              currency: "USD",
            },
          }),
        );
        assert.deepEqual(await execute("projects.project.list", {}), []);
      } finally {
        await close();
      }
    }
  },
);

test(
  "projects.task.list defaults to workspace-wide tasks when projectId is omitted and enforces tenant and managed-agent boundaries",
  skip,
  async () => {
    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [projects],
    });
    try {
      const owner = await createMember(platform, organizationId, "owner");
      const foreignOrg = randomUUID();
      const foreign = await createMember(platform, foreignOrg, "owner");
      const runOwner = call(platform, owner.principal);
      const runForeign = call(platform, foreign.principal);

      const projectA = ProjectRecord.parse(
        await runOwner("projects.project.create", {
          name: "Project Alpha",
          key: "ALP",
        }),
      );
      const projectB = ProjectRecord.parse(
        await runOwner("projects.project.create", {
          name: "Project Beta",
          key: "BET",
        }),
      );
      const foreignProject = ProjectRecord.parse(
        await runForeign("projects.project.create", {
          name: "Foreign Project",
          key: "FOR",
        }),
      );

      const taskA = TaskRecord.parse(
        await runOwner("projects.task.create", {
          projectId: projectA.id,
          title: "Alpha task",
        }),
      );
      const taskB = TaskRecord.parse(
        await runOwner("projects.task.create", {
          projectId: projectB.id,
          title: "Beta task",
        }),
      );
      await runForeign("projects.task.create", {
        projectId: foreignProject.id,
        title: "Foreign task",
      });

      // Calling projects.task.list with {} returns tasks across all workspace projects, never other tenants.
      const allTasks = (
        (await runOwner("projects.task.list", {})) as unknown[]
      ).map((t) => TaskRecord.parse(t));
      assert.deepEqual(
        allTasks.map((t) => t.id),
        [taskA.id, taskB.id].sort(),
      );

      // Pagination across projects works with `after` and `limit`.
      const page1 = (
        (await runOwner("projects.task.list", { limit: 1 })) as unknown[]
      ).map((t) => TaskRecord.parse(t));
      assert.equal(page1.length, 1);
      const page2 = (
        (await runOwner("projects.task.list", {
          limit: 1,
          after: page1[0]!.id,
        })) as unknown[]
      ).map((t) => TaskRecord.parse(t));
      assert.deepEqual(
        [page1[0]!.id, page2[0]!.id],
        [taskA.id, taskB.id].sort(),
      );

      // Filtering by projectId still scopes to that single project.
      const onlyA = (
        (await runOwner("projects.task.list", {
          projectId: projectA.id,
        })) as unknown[]
      ).map((t) => TaskRecord.parse(t));
      assert.deepEqual(
        onlyA.map((t) => t.id),
        [taskA.id],
      );

      // Managed agents must still specify a granted projectId.
      const managedAgentId = `agent:${randomUUID()}`;
      await platform.db.transaction((tx) =>
        setManagedAgentAccess(
          { ...owner.principal, tx },
          {
            agentId: managedAgentId,
            ownerUserId: owner.userId,
            enabled: true,
            documentSpaceIds: [],
            channelIds: [],
            projectIds: [projectA.id],
          },
        ),
      );
      const managedAgent: Principal = {
        organizationId,
        actor: { kind: "agent", id: managedAgentId, runId: randomUUID() },
        permissions: ["project:read"],
        managedAgent: true,
      };
      const grantedTasks = (
        (await call(platform, managedAgent)("projects.task.list", {
          projectId: projectA.id,
        })) as unknown[]
      ).map((t) => TaskRecord.parse(t));
      assert.deepEqual(
        grantedTasks.map((t) => t.id),
        [taskA.id],
      );
      await expectActionError(
        call(platform, managedAgent)("projects.task.list", {}),
        "FORBIDDEN",
      );
    } finally {
      await close();
    }
  },
);
