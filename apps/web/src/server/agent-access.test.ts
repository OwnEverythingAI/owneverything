import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  DocumentRecord,
  DocumentSpace,
  ChannelRecord,
  MessageRecord,
} from "@owneverything/contracts";
import {
  agentCallableActionsForPrincipal,
  managedAgents,
  personalAiCallableActionsForPrincipal,
  setManagedAgentAccess,
  setWorkspaceAppEnabled,
  type Principal,
} from "@owneverything/core";
import { user } from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import { serverPlugin as messaging } from "@owneverything/mod-messaging/server";
import { createPlatform } from "./platform.ts";
import { rolePermissions } from "./workspace.ts";
import { and, eq } from "drizzle-orm";
const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";

test(
  "managed agents require explicit live grants, retain attribution, and cannot administer or read files",
  { skip },
  async () => {
    const p = createPlatform(url!, [documents, messaging]);
    try {
      await p.migrate();
      const organizationId = randomUUID();
      await setWorkspaceAppEnabled(p.db, organizationId, "messaging", true);
      async function human() {
        const id = randomUUID(),
          now = new Date();
        await p.db
          .insert(user)
          .values({
            id,
            name: "Access owner",
            email: `${id}@example.test`,
            createdAt: now,
            updatedAt: now,
          });
        await setMembership(p.db, organizationId, id, "owner");
        return {
          organizationId,
          actor: { kind: "user" as const, id },
          permissions: rolePermissions.owner,
        };
      }
      const owner = await human(),
        responsible = await human();
      const agent: Principal = {
        organizationId,
        actor: { kind: "agent", id: randomUUID() },
        permissions: rolePermissions.owner,
      };
      const call = (
        actor: Principal,
        action: string,
        input: unknown,
        key = randomUUID(),
      ) => p.runtime.execute(action, input, actor, key);
      let space = DocumentSpace.parse(
        await call(owner, "documents.space.create", {
          name: "Private notes",
          visibility: "private",
        }),
      );
      let channel = ChannelRecord.parse(
        await call(owner, "messaging.channel.create", {
          name: "Private updates",
          visibility: "private",
        }),
      );
      space = DocumentSpace.parse(
        await call(owner, "documents.space.share", {
          id: space.id,
          userId: responsible.actor.id,
          role: "editor",
          expectedVersion: space.version,
        }),
      );
      channel = ChannelRecord.parse(
        await call(owner, "messaging.channel.share", {
          channelId: channel.id,
          userId: responsible.actor.id,
          add: true,
          expectedVersion: channel.version,
        }),
      );
      const configure = async (
        documentSpaceIds: string[],
        channelIds: string[],
        enabled = true,
      ) =>
        p.db.transaction((tx) =>
          setManagedAgentAccess(
            { ...owner, tx },
            {
              agentId: agent.actor.id,
              ownerUserId: responsible.actor.id,
              enabled,
              documentSpaceIds,
              channelIds,
            },
          ),
        );
      await assert.rejects(
        call(agent, "documents.space.access", { id: space.id }),
        /managed agent/i,
      );
      await configure([], []);
      await assert.rejects(
        call(agent, "documents.document.create", {
          spaceId: space.id,
          title: "Plan",
        }),
        /grant/,
      );
      await configure([space.id], [channel.id]);
      const input = {
          spaceId: space.id,
          title: "Plan",
          body: "Review the launch",
        },
        key = randomUUID();
      const doc = DocumentRecord.parse(
        await call(agent, "documents.document.create", input, key),
      );
      assert.equal(
        (
          (await call(agent, "documents.document.get", { id: doc.id })) as {
            body: string;
          }
        ).body,
        input.body,
      );
      const messageInput = {
          channelId: channel.id,
          body: "Plan is ready",
          documentId: doc.id,
        },
        messageKey = randomUUID();
      const sent = MessageRecord.parse(
        await call(agent, "messaging.message.send", messageInput, messageKey),
      );
      assert.deepEqual(sent.author, agent.actor);
      assert.match(sent.authorName, /agent/i);
      const file = DocumentRecord.parse(
        await call(owner, "documents.file.create", {
          spaceId: space.id,
          title: "Attachment",
          file: { fileName: "a.txt", data: "YQ==" },
        }),
      );
      await assert.rejects(
        call(agent, "documents.document.get", { id: file.id }),
        /pages/,
      );
      const listed = (await call(agent, "documents.document.list", {
        spaceId: space.id,
      })) as { id: string }[];
      assert.deepEqual(
        listed.map((d) => d.id),
        [doc.id],
      );
      const denied: [string, unknown][] = [
        ["documents.space.create", { name: "Extra", visibility: "workspace" }],
        [
          "documents.space.share",
          {
            id: space.id,
            userId: owner.actor.id,
            role: "editor",
            expectedVersion: space.version,
          },
        ],
        [
          "documents.document.update",
          {
            id: doc.id,
            title: "Changed",
            body: "Changed",
            expectedVersion: doc.version,
          },
        ],
        [
          "documents.file.create",
          {
            spaceId: space.id,
            title: "File",
            file: { fileName: "a.txt", data: "YQ==" },
          },
        ],
        ["documents.file.download", { id: doc.id, version: 1 }],
        ["documents.revision.get", { id: doc.id, version: 1 }],
        [
          "messaging.channel.create",
          { name: "Extra", visibility: "workspace" },
        ],
        [
          "messaging.channel.share",
          {
            channelId: channel.id,
            userId: owner.actor.id,
            add: true,
            expectedVersion: channel.version,
          },
        ],
        ["messaging.direct.open", { userId: owner.actor.id }],
      ];
      for (const [name, value] of denied)
        await assert.rejects(call(agent, name, value));
      await assert.rejects(
        call(
          { ...agent, organizationId: randomUUID() },
          "documents.document.get",
          { id: doc.id },
        ),
        /managed agent|unavailable/i,
      );

      // Authorization surrounds customer overrides and cached mutation results.
      let overrides = 0;
      p.actions.override({
        plugin: "documents",
        action: "documents.document.create",
        handler: async (_i, _c, next) => {
          overrides++;
          return next();
        },
      });
      await configure([], [channel.id]);
      await assert.rejects(
        call(agent, "documents.document.create", input, key),
        /grant/,
      );
      assert.equal(overrides, 0);
      await configure([space.id], [channel.id]);
      await call(agent, "documents.document.create", input, key);
      assert.equal(overrides, 0);

      await configure([space.id], [channel.id], false);
      await assert.rejects(
        call(agent, "documents.document.create", input, key),
        /managed agent/i,
      );
      await configure([space.id], [channel.id]);
      await setMembership(p.db, organizationId, responsible.actor.id, "viewer");
      await assert.rejects(
        call(agent, "documents.document.create", input, key),
        /grant/,
      );
      await assert.rejects(
        call(agent, "messaging.message.send", {
          channelId: channel.id,
          body: "Denied",
        }),
        /grant/,
      );
      await setMembership(p.db, organizationId, responsible.actor.id, "owner");
      await call(owner, "documents.space.share", {
        id: space.id,
        userId: responsible.actor.id,
        role: null,
        expectedVersion: space.version,
      });
      await call(owner, "messaging.channel.share", {
        channelId: channel.id,
        userId: responsible.actor.id,
        add: false,
        expectedVersion: channel.version,
      });
      await assert.rejects(
        call(agent, "documents.document.create", input, key),
        /unavailable/,
      );
      await assert.rejects(
        call(agent, "messaging.channel.get", { channelId: channel.id }),
        /unavailable/,
      );
      let messageOverrides = 0;
      p.actions.override({
        plugin: "messaging",
        action: "messaging.message.send",
        handler: async (_i, _c, next) => {
          messageOverrides++;
          return next();
        },
      });
      await assert.rejects(
        call(agent, "messaging.message.send", messageInput, messageKey),
        /unavailable/,
      );
      assert.equal(messageOverrides, 0);
      await setMembership(p.db, organizationId, responsible.actor.id, null);
      await assert.rejects(
        call(agent, "documents.space.access", { id: space.id }),
        /responsible/,
      );
      await p.db
        .update(managedAgents)
        .set({ enabled: false })
        .where(
          and(
            eq(managedAgents.organizationId, organizationId),
            eq(managedAgents.agentId, agent.actor.id),
          ),
        );
      await assert.rejects(
        call(agent, "messaging.channel.get", { channelId: channel.id }),
        /managed agent/i,
      );
    } finally {
      await p.close();
    }
  },
);

test(
  "managed project grants constrain reads and task creation without changing operator agents",
  { skip },
  async () => {
    const { serverPlugin: projects } =
      await import("@owneverything/mod-projects/server");
    const p = createPlatform(url!, [projects, documents, messaging]);
    try {
      await p.migrate();
      const organizationId = randomUUID(),
        id = randomUUID(),
        now = new Date();
      await setWorkspaceAppEnabled(p.db, organizationId, "messaging", true);
      await p.db
        .insert(user)
        .values({
          id,
          name: "Project owner",
          email: `${id}@example.test`,
          createdAt: now,
          updatedAt: now,
        });
      await setMembership(p.db, organizationId, id, "owner");
      const owner: Principal = {
        organizationId,
        actor: { kind: "user", id },
        permissions: rolePermissions.owner,
      };
      const agent: Principal = {
        ...owner,
        actor: { kind: "agent", id: randomUUID() },
      };
      const call = (
        actor: Principal,
        action: string,
        input: unknown,
        key = randomUUID(),
      ) => p.runtime.execute(action, input, actor, key);
      const project = (await call(owner, "projects.project.create", {
        name: "Scoped project",
      })) as { id: string };
      const other = (await call(owner, "projects.project.create", {
        name: "Other project",
      })) as { id: string };
      const configure = (projectIds: string[], enabled = true) =>
        p.db.transaction((tx) =>
          setManagedAgentAccess(
            { ...owner, tx },
            {
              agentId: agent.actor.id,
              ownerUserId: id,
              enabled,
              documentSpaceIds: [],
              channelIds: [],
              projectIds,
            },
          ),
        );
      await configure([project.id]);
      await call(agent, "projects.project.get", { id: project.id });
    await call(agent, "projects.project.assertVersion", { id: project.id, expectedVersion: 1 });
    await assert.rejects(call(agent, "projects.project.assertVersion", { id: other.id, expectedVersion: 1 }), /grant/);
      const input = { projectId: project.id, title: "Scoped task" },
        key = randomUUID();
      const task = (await call(agent, "projects.task.create", input, key)) as {
        id: string;
      };
      await call(agent, "projects.task.list", { projectId: project.id });
      assert.equal(
        (await call(agent, "projects.task.get", { id: task.id }) as { id: string }).id,
        task.id,
      );
      const otherTask = await call(owner, "projects.task.create", {
        projectId: other.id, title: "Outside the grant",
      }) as { id: string };
      await assert.rejects(call(agent, "projects.task.get", { id: otherTask.id }), /grant/);
      await assert.rejects(
        call({ ...agent, organizationId: randomUUID() }, "projects.task.get", { id: task.id }),
        /not available/,
      );
      await assert.rejects(
        call(agent, "projects.project.get", { id: other.id }),
        /grant/,
      );
      await assert.rejects(
        call(agent, "projects.task.create", { ...input, projectId: other.id }),
        /grant/,
      );
      await assert.rejects(
        call(agent, "projects.task.list", { projectId: other.id }),
        /grant/,
      );
      await assert.rejects(
        call(agent, "projects.project.list", {}),
        /managed agents/,
      );
      await assert.rejects(
        call(agent, "projects.project.create", { name: "Forbidden" }),
        /managed agents/,
      );
      await assert.rejects(
        call(agent, "projects.project.update", {
          id: project.id,
          name: "Forbidden",
          expectedVersion: 1,
        }),
        /managed agents/,
      );
      await call(agent, "projects.task.update", {
        id: task.id,
        title: "Updated by agent",
        expectedVersion: 1,
      });
      await assert.rejects(
        call(agent, "projects.task.update", {
          id: otherTask.id,
          title: "Forbidden",
          expectedVersion: 1,
        }),
        /grant/,
      );
      await assert.rejects(
        call(
          { ...agent, organizationId: randomUUID() },
          "projects.project.get",
          { id: project.id },
        ),
        /managed agent/i,
      );
      await assert.rejects(
        call(
          { ...agent, organizationId: randomUUID() },
          "projects.project.list",
          {},
        ),
        /managed agents/,
      );
      const operator: Principal = {
        ...owner,
        actor: { kind: "agent", id: randomUUID() },
      };
      await call(operator, "projects.project.get", { id: other.id });
      await call(operator, "projects.project.list", {});
      let overrideCalls = 0;
      p.actions.override({
        plugin: "projects",
        action: "projects.task.create",
        handler: async (_i, _c, next) => {
          overrideCalls++;
          return next();
        },
      });
      await configure([]);
      await assert.rejects(call(agent, "projects.task.get", { id: task.id }), /grant/);
      await assert.rejects(
        call(agent, "projects.task.create", input, key),
        /grant/,
      );
      assert.equal(overrideCalls, 0);
      await configure([project.id], false);
      await assert.rejects(call(agent, "projects.task.get", { id: task.id }), /managed agent/i);
      await assert.rejects(
        call(agent, "projects.project.get", { id: project.id }),
        /managed agent/i,
      );
      await assert.rejects(
        call(agent, "projects.project.list", {}),
        /managed agents/,
      );
      await configure([project.id]);
      await setMembership(p.db, organizationId, id, "viewer");
      await call(agent, "projects.project.get", { id: project.id });
      await assert.rejects(
        call(agent, "projects.task.create", input, key),
        /grant/,
      );
      await setMembership(p.db, organizationId, id, null);
      await assert.rejects(
        call(agent, "projects.project.get", { id: project.id }),
        /responsible/,
      );
    } finally {
      await p.close();
    }
  },
);

test(
  "documents.space.create allows Personal AI Connections for members, blocks viewers with FORBIDDEN, and excludes autonomous agents",
  { skip },
  async () => {
    const p = createPlatform(url!, [documents]);
    try {
      await p.migrate();
      const organizationId = randomUUID();
      async function seed(role: "owner" | "editor" | "viewer") {
        const id = randomUUID();
        const now = new Date();
        await p.db.insert(user).values({
          id,
          name: `Member ${role}`,
          email: `${id}@example.test`,
          createdAt: now,
          updatedAt: now,
        });
        await setMembership(p.db, organizationId, id, role);
        return {
          organizationId,
          actor: {
            kind: "user" as const,
            id,
            personalAi: {
              tokenId: `tok-${role}`,
              name: "Personal AI",
              authMethod: "oauth" as const,
            },
          },
          permissions: rolePermissions[role],
        } satisfies Principal;
      }

      const editor = await seed("editor");
      const viewer = await seed("viewer");
      const created = DocumentSpace.parse(
        await p.runtime.execute(
          "documents.space.create",
          { name: "Team Wiki", visibility: "workspace" },
          editor,
          randomUUID(),
        ),
      );
      assert.equal(created.name, "Team Wiki");
      assert.equal(created.ownerId, editor.actor.id);

      // Even if a caller carries documents:write permission, viewer membership is rejected by authorize.
      await assert.rejects(
        p.runtime.execute(
          "documents.space.create",
          { name: "Blocked Space", visibility: "workspace" },
          { ...viewer, permissions: [...viewer.permissions, "documents:write"] },
          randomUUID(),
        ),
        /Read-only membership/,
      );

      // Autonomous managed agents cannot see or execute documents.space.create.
      const managedAgent: Principal = {
        organizationId,
        actor: { kind: "agent", id: `agent:${randomUUID()}` },
        permissions: rolePermissions.owner,
        managedAgent: true,
      };
      assert.ok(
        personalAiCallableActionsForPrincipal(p.actions, editor).some(
          (a) => a.name === "documents.space.create",
        ),
      );
      assert.ok(
        !agentCallableActionsForPrincipal(p.actions, managedAgent).some(
          (a) => a.name === "documents.space.create",
        ),
      );
      await assert.rejects(
        p.runtime.execute(
          "documents.space.create",
          { name: "Agent Space", visibility: "workspace" },
          managedAgent,
          randomUUID(),
        ),
      );
    } finally {
      await p.close();
    }
  },
);
