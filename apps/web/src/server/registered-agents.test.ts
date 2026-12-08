import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AgentIdentity,
  MemoryResult,
  MemoryThread,
  ProjectRecord,
} from "@owneverything/contracts";
import {
  actionReceipts,
  authenticateAgentCredential,
  type Principal,
} from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { corePlugins } from "@owneverything/host/server";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import { serverPlugin as memory } from "@owneverything/mod-memory/server";
import { serverPlugin as messaging } from "@owneverything/mod-messaging/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";

const { skip } = skipWithoutDatabase();
let t: TestPlatform;
before(async () => {
  if (skip) return;
  t = await createTestPlatform({
    plugins: [
      ...corePlugins,
      projects,
      support,
      messaging,
      documents,
      memory,
    ],
  });
});
after(async () => {
  await t?.close();
});

type Identity = z.infer<typeof AgentIdentity>;
const agentPermissions = [
  "project:read",
  "project:write",
  "messaging:read",
  "documents:read",
  "memory:read",
];
const brief = {
  title: "Customer export",
  problem: "The customer needs a workspace export.",
  constraints: "CSV first.",
  acceptanceCriteria: "Export includes every authorized row.",
  openQuestions: "",
};

/** A fresh workspace with two owners, an editor, a viewer and a project. */
async function setup() {
  const organizationId = randomUUID();
  await enableApps(t.platform, organizationId, ["messaging", "support"]);
  const owner = await createMember(t.platform, organizationId, "owner");
  const second = await createMember(t.platform, organizationId, "owner");
  const editor = await createMember(t.platform, organizationId, "editor");
  const viewer = await createMember(t.platform, organizationId, "viewer");
  const asOwner = call(t.platform, owner.principal);
  const project = ProjectRecord.parse(
    await asOwner("projects.project.create", { name: "Portal" }),
  );
  const agentId = `agent:helper-${randomUUID().slice(0, 8)}`;
  const agent = agentPrincipal(organizationId, agentPermissions, agentId);
  return {
    organizationId,
    owner,
    second,
    editor,
    viewer,
    asOwner,
    asSecond: call(t.platform, second.principal),
    asEditor: call(t.platform, editor.principal),
    asAgent: call(t.platform, agent),
    agent,
    project,
    agentId,
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

async function register(s: Setup, responsibleUserId = s.editor.userId) {
  return AgentIdentity.parse(
    await s.asOwner("workspace.agent.register", {
      agentId: s.agentId,
      name: "Support helper",
      description: "Reads briefs and proposes fixes.",
      responsibleUserId,
    }),
  );
}
async function grant(s: Setup, grants: object): Promise<Identity> {
  const current = AgentIdentity.parse(
    await s.asOwner("workspace.agent.get", { agentId: s.agentId }),
  );
  return AgentIdentity.parse(
    await s.asOwner("workspace.agent.setGrants", {
      agentId: s.agentId,
      expectedVersion: current.version,
      grants,
    }),
  );
}
async function current(s: Setup) {
  return AgentIdentity.parse(
    await s.asOwner("workspace.agent.get", { agentId: s.agentId }),
  );
}
async function events(organizationId: string) {
  const rows = await t.platform.db.execute(
    sql`select payload from outbox where organization_id = ${organizationId}
      and type = 'workspace.agent.changed' order by occurred_at, id`,
  );
  return [...rows] as { payload: unknown }[];
}

test(
  "owners register and update identities with expected versions; receipts and events carry metadata only",
  { skip },
  async () => {
    const s = await setup();
    const key = randomUUID();
    const registered = AgentIdentity.parse(
      await s.asOwner(
        "workspace.agent.register",
        {
          agentId: s.agentId,
          name: "Support helper",
          description: "Reads briefs.",
          responsibleUserId: s.editor.userId,
        },
        key,
      ),
    );
    assert.equal(registered.version, 1);
    assert.equal(registered.enabled, true);
    assert.equal(registered.active, true);
    assert.equal(registered.responsibleUserId, s.editor.userId);
    assert.deepEqual(registered.grants, {
      projects: [],
      channels: [],
      documentSpaces: [],
      briefs: false,
    });
    const [receipt] = await t.platform.db
      .select()
      .from(actionReceipts)
      .where(eq(actionReceipts.key, key));
    assert.equal(receipt?.action, "workspace.agent.register");
    assert.deepEqual(receipt?.actor, { kind: "user", id: s.owner.userId });

    await expectActionError(
      s.asOwner("workspace.agent.register", {
        agentId: s.agentId,
        name: "Duplicate",
        responsibleUserId: s.editor.userId,
      }),
      "CONFLICT",
    );
    // Module identity IDs cannot be registered.
    await assert.rejects(
      s.asOwner("workspace.agent.register", {
        agentId: "onboarding:not-a-slug",
        name: "Wrong prefix",
        responsibleUserId: s.editor.userId,
      }),
      /agent: followed by/,
    );
    const updated = AgentIdentity.parse(
      await s.asOwner("workspace.agent.update", {
        agentId: s.agentId,
        expectedVersion: 1,
        name: "Escalation helper",
        description: "",
      }),
    );
    assert.equal(updated.version, 2);
    assert.equal(updated.name, "Escalation helper");
    await expectActionError(
      s.asOwner("workspace.agent.update", {
        agentId: s.agentId,
        expectedVersion: 1,
        name: "Stale",
      }),
      "CONFLICT",
    );
    const page = z
      .object({ rows: z.array(AgentIdentity), nextAfter: z.string().nullable() })
      .parse(await s.asOwner("workspace.agent.list", {}));
    assert.deepEqual(
      page.rows.map((r) => r.agentId),
      [s.agentId],
    );
    const published = await events(s.organizationId);
    assert.deepEqual(
      published.map((e) => (e.payload as { change: string }).change),
      ["registered", "updated"],
    );
    for (const e of published)
      assert.deepEqual(Object.keys(e.payload as object).sort(), [
        "agentId",
        "change",
        "version",
      ]);
  },
);

test(
  "the responsible member must be a current owner or editor",
  { skip },
  async () => {
    const s = await setup();
    for (const responsibleUserId of [s.viewer.userId, randomUUID()])
      await expectActionError(
        s.asOwner("workspace.agent.register", {
          agentId: s.agentId,
          name: "Helper",
          responsibleUserId,
        }),
        "INVALID_INPUT",
        /owner or editor/,
      );
    const registered = await register(s, s.owner.userId);
    assert.equal(registered.responsibleUserId, s.owner.userId);
  },
);

test(
  "only live owners administer; editors and the identity itself cannot",
  { skip },
  async () => {
    const s = await setup();
    await register(s);
    // Even an agent principal carrying the permission is refused.
    const privileged = call(
      t.platform,
      agentPrincipal(s.organizationId, ["agent:manage"], s.agentId),
    );
    const editor = call(t.platform, {
      ...s.editor.principal,
      permissions: [...s.editor.principal.permissions, "agent:manage"],
    });
    const service = call(
      t.platform,
      servicePrincipal(s.organizationId, ["agent:manage"]),
    );
    for (const caller of [privileged, editor, service]) {
      for (const [action, input] of [
        ["workspace.agent.list", {}],
        ["workspace.agent.get", { agentId: s.agentId }],
        [
          "workspace.agent.register",
          { agentId: "agent:other", name: "Other", responsibleUserId: s.editor.userId },
        ],
        ["workspace.agent.disable", { agentId: s.agentId, expectedVersion: 1 }],
        [
          "workspace.agent.setGrants",
          { agentId: s.agentId, expectedVersion: 1, grants: { briefs: true } },
        ],
        [
          "workspace.agent.reassign",
          { agentId: s.agentId, expectedVersion: 1, responsibleUserId: s.owner.userId },
        ],
        [
          "workspace.agentCredential.issue",
          { agentId: s.agentId, permissions: ["project:read"] },
        ],
      ] as const)
        await expectActionError(caller(action, input), "FORBIDDEN");
    }
    assert.equal((await current(s)).version, 1);
  },
);

test(
  "grants are explicit, checked against the granting owner, and rechecked live in each module",
  { skip },
  async () => {
    const s = await setup();
    await register(s);
    // Nothing is granted yet: the project is invisible to the agent.
    await expectActionError(
      s.asAgent("projects.project.get", { id: s.project.id }),
      "FORBIDDEN",
    );
    // A private channel the granting owner cannot read is refused.
    const hidden = z
      .object({ id: z.string() })
      .parse(
        await s.asEditor("messaging.channel.create", {
          name: "Editor only",
          visibility: "private",
        }),
      );
    await expectActionError(
      grant(s, { channels: [hidden.id] }),
      "INVALID_INPUT",
      /channel you can read/,
    );
    await expectActionError(
      grant(s, { projects: [{ id: randomUUID(), access: "read" }] }),
      "INVALID_INPUT",
    );
    const channel = z
      .object({ id: z.string() })
      .parse(
        await s.asOwner("messaging.channel.create", {
          name: "Portal delivery",
          visibility: "workspace",
        }),
      );
    const space = z
      .object({ id: z.string() })
      .parse(
        await s.asOwner("documents.space.create", {
          name: "Portal notes",
          visibility: "workspace",
        }),
      );
    const granted = await grant(s, {
      projects: [{ id: s.project.id, access: "read" }],
      channels: [channel.id],
      documentSpaces: [space.id],
    });
    assert.deepEqual(granted.grants, {
      projects: [{ id: s.project.id, access: "read" }],
      channels: [channel.id],
      documentSpaces: [space.id],
      briefs: false,
    });
    assert.equal(
      ProjectRecord.parse(await s.asAgent("projects.project.get", { id: s.project.id })).id,
      s.project.id,
    );
    // Channels and spaces are read-only for registered identities.
    assert.deepEqual(
      z
        .object({ write: z.boolean() })
        .parse(await s.asAgent("messaging.channel.access", { channelId: channel.id }))
        .write,
      false,
    );
    assert.deepEqual(
      await s.asAgent("documents.space.access", { id: space.id }),
      { write: false, manage: false },
    );
    // A propose grant allows reading the project, never direct task creation.
    const proposed = await grant(s, { projects: [{ id: s.project.id, access: "propose" }] });
    assert.deepEqual(proposed.grants.projects, [{ id: s.project.id, access: "propose" }]);
    assert.equal(
      ProjectRecord.parse(await s.asAgent("projects.project.get", { id: s.project.id })).id,
      s.project.id,
    );
    await expectActionError(
      s.asAgent("projects.task.create", { projectId: s.project.id, title: "Direct" }),
      "FORBIDDEN",
    );
    // Removing the grant takes effect on the next call.
    await grant(s, {});
    await expectActionError(
      s.asAgent("projects.project.get", { id: s.project.id }),
      "FORBIDDEN",
    );
    await expectActionError(
      s.asAgent("messaging.channel.access", { channelId: channel.id }),
      "FORBIDDEN",
    );
  },
);

test(
  "the brief grant controls naming and live reads through memory.brief.get",
  { skip },
  async () => {
    const s = await setup();
    await register(s);
    const teamId = "T123";
    const slackChannel = `C${randomUUID().slice(0, 8).toUpperCase()}`;
    const channel = MemoryResult.parse(
      await s.asOwner("memory.channel.create", {
        teamId,
        channelId: slackChannel,
        name: "Customer discussion",
        workspaceUrl: "https://example.slack.com",
      }),
    );
    await call(
      t.platform,
      servicePrincipal(s.organizationId, ["memory:capture"], "memory.slack"),
    )("memory.message.capture", {
      teamId,
      channelId: slackChannel,
      ts: "1800000000.000001",
      rootTs: "1800000000.000001",
      revision: "1800000000.000001",
      authorId: "UEXTERNAL",
      text: "Private source text",
      deleted: false,
    });
    const thread = async () =>
      z
        .array(MemoryThread)
        .parse(await s.asOwner("memory.thread.list", { channelId: channel.id }))[0]!;
    let th = await thread();
    await s.asOwner("memory.brief.save", {
      id: th.id,
      expectedVersion: th.version,
      brief,
    });
    th = await thread();
    const approve = () =>
      s.asOwner("memory.brief.approve", {
        id: th.id,
        expectedVersion: th.version,
        sourceVersion: th.sourceVersion,
        agentId: s.agentId,
      });
    await expectActionError(approve(), "INVALID_INPUT", /not granted access to briefs/);
    await grant(s, { briefs: true });
    await approve();
    const read = MemoryThread.parse(await s.asAgent("memory.brief.get", { id: th.id }));
    assert.equal(read.agentId, s.agentId);
    // Revoking the brief grant applies on the next read.
    await grant(s, { briefs: false });
    await expectActionError(s.asAgent("memory.brief.get", { id: th.id }), "FORBIDDEN");
    await expectActionError(s.asAgent("memory.brief.list", {}), "FORBIDDEN");
    await grant(s, { briefs: true });

    // Disabling blocks brief reads and credentials until re-enabled.
    const issued = z
      .object({ secret: z.string() })
      .parse(
        await s.asOwner("workspace.agentCredential.issue", {
          agentId: s.agentId,
          permissions: ["memory:read"],
        }),
      );
    assert.ok(
      await authenticateAgentCredential(t.platform.db, s.organizationId, issued.secret),
    );
    let identity = await current(s);
    identity = AgentIdentity.parse(
      await s.asOwner("workspace.agent.disable", {
        agentId: s.agentId,
        expectedVersion: identity.version,
      }),
    );
    assert.equal(identity.enabled, false);
    assert.equal(identity.active, false);
    assert.equal(
      await authenticateAgentCredential(t.platform.db, s.organizationId, issued.secret),
      null,
    );
    await expectActionError(s.asAgent("memory.brief.get", { id: th.id }), "FORBIDDEN");
    await expectActionError(
      s.asOwner("workspace.agentCredential.rotate", {
        agentId: s.agentId,
        expectedVersion: 1,
      }),
      "INVALID_INPUT",
    );
    await expectActionError(
      s.asOwner("workspace.agent.disable", {
        agentId: s.agentId,
        expectedVersion: identity.version,
      }),
      "CONFLICT",
    );
    await s.asOwner("workspace.agent.enable", {
      agentId: s.agentId,
      expectedVersion: identity.version,
    });
    assert.ok(
      await authenticateAgentCredential(t.platform.db, s.organizationId, issued.secret),
    );
    MemoryThread.parse(await s.asAgent("memory.brief.get", { id: th.id }));
  },
);

test(
  "demoting or removing the responsible member disables access; another owner reassigns with a receipt",
  { skip },
  async () => {
    const s = await setup();
    await register(s);
    await grant(s, { projects: [{ id: s.project.id, access: "read" }] });
    const issued = z
      .object({ secret: z.string() })
      .parse(
        await s.asOwner("workspace.agentCredential.issue", {
          agentId: s.agentId,
          permissions: ["project:read"],
        }),
      );
    await s.asAgent("projects.project.get", { id: s.project.id });
    await setMembership(t.platform.db, s.organizationId, s.editor.userId, "viewer");
    assert.equal((await current(s)).active, false);
    await expectActionError(
      s.asAgent("projects.project.get", { id: s.project.id }),
      "FORBIDDEN",
    );
    assert.equal(
      await authenticateAgentCredential(t.platform.db, s.organizationId, issued.secret),
      null,
    );
    await setMembership(t.platform.db, s.organizationId, s.editor.userId, null);
    await expectActionError(
      s.asAgent("projects.project.get", { id: s.project.id }),
      "FORBIDDEN",
    );
    // Takeover: another owner names a new responsible member explicitly.
    const before = await current(s);
    await expectActionError(
      s.asSecond("workspace.agent.reassign", {
        agentId: s.agentId,
        expectedVersion: before.version,
        responsibleUserId: s.viewer.userId,
      }),
      "INVALID_INPUT",
    );
    const key = randomUUID();
    const reassigned = z
      .object({ responsibleUserId: z.string(), previousResponsibleUserId: z.string(), active: z.boolean() })
      .parse(
        await s.asSecond(
          "workspace.agent.reassign",
          {
            agentId: s.agentId,
            expectedVersion: before.version,
            responsibleUserId: s.second.userId,
          },
          key,
        ),
      );
    assert.equal(reassigned.responsibleUserId, s.second.userId);
    assert.equal(reassigned.previousResponsibleUserId, s.editor.userId);
    assert.equal(reassigned.active, true);
    const [receipt] = await t.platform.db
      .select()
      .from(actionReceipts)
      .where(eq(actionReceipts.key, key));
    assert.equal(receipt?.action, "workspace.agent.reassign");
    assert.deepEqual(receipt?.actor, { kind: "user", id: s.second.userId });
    assert.equal(
      (receipt?.result as { previousResponsibleUserId: string }).previousResponsibleUserId,
      s.editor.userId,
    );
    await s.asAgent("projects.project.get", { id: s.project.id });
    assert.ok(
      await authenticateAgentCredential(t.platform.db, s.organizationId, issued.secret),
    );
    const changes = (await events(s.organizationId)).map(
      (e) => (e.payload as { change: string }).change,
    );
    assert.equal(changes.at(-1), "reassigned");
  },
);

test(
  "registered identities are isolated per workspace",
  { skip },
  async () => {
    const s = await setup();
    await register(s);
    await grant(s, { projects: [{ id: s.project.id, access: "read" }] });
    const other = await setup();
    const asOtherOwner = other.asOwner;
    await expectActionError(
      asOtherOwner("workspace.agent.get", { agentId: s.agentId }),
      "NOT_FOUND",
    );
    assert.deepEqual(
      z
        .object({ rows: z.array(z.unknown()) })
        .parse(await asOtherOwner("workspace.agent.list", {})).rows,
      [],
    );
    // The same agent ID acting in another workspace has no fallback access.
    const elsewhere: Principal = agentPrincipal(
      other.organizationId,
      agentPermissions,
      s.agentId,
    );
    await expectActionError(
      call(t.platform, elsewhere)("projects.project.get", { id: other.project.id }),
      "FORBIDDEN",
    );
    // Another workspace may register the same slug independently.
    const own = AgentIdentity.parse(
      await asOtherOwner("workspace.agent.register", {
        agentId: s.agentId,
        name: "Their helper",
        responsibleUserId: other.owner.userId,
      }),
    );
    assert.equal(own.version, 1);
    await expectActionError(
      call(t.platform, elsewhere)("projects.project.get", { id: s.project.id }),
      "FORBIDDEN",
    );
  },
);

test(
  "workspace.agent.update preserves omitted fields",
  { skip },
  async () => {
    const s = await setup();
    const reg = await register(s);
    assert.equal(reg.description, "Reads briefs and proposes fixes.");
    const renamed = AgentIdentity.parse(
      await s.asOwner("workspace.agent.update", {
        agentId: s.agentId,
        expectedVersion: reg.version,
        name: "Renamed helper",
      }),
    );
    assert.equal(renamed.name, "Renamed helper");
    assert.equal(renamed.description, "Reads briefs and proposes fixes.");
    const redescribed = AgentIdentity.parse(
      await s.asOwner("workspace.agent.update", {
        agentId: s.agentId,
        expectedVersion: renamed.version,
        description: "Updated description",
      }),
    );
    assert.equal(redescribed.name, "Renamed helper");
    assert.equal(redescribed.description, "Updated description");
    await assert.rejects(
      s.asOwner("workspace.agent.update", {
        agentId: s.agentId,
        expectedVersion: redescribed.version,
        name: "",
      }),
    );
    await expectActionError(
      s.asOwner("workspace.agent.update", {
        agentId: s.agentId,
        expectedVersion: renamed.version,
        name: "Stale",
      }),
      "CONFLICT",
    );
  },
);
