import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import {
  ActionError,
  ActionRegistry,
  type Principal,
} from "../actions/registry.ts";
import { ActionRuntime } from "../actions/runtime.ts";
import { setMembership } from "../auth/admin.ts";
import { user } from "../auth/schema.ts";
import { ConfigurationRegistry } from "../configuration/registry.ts";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import { InMemoryEventBus } from "../events/in-memory.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { PortRegistry } from "../plugins/ports.ts";
import type { WorkspaceRole } from "./members.ts";
import { workspaceManifest } from "./manifest.ts";
import { workspacePlugin } from "./plugin.ts";

function makeStubDb(rolesByMember: ReadonlyMap<string, WorkspaceRole>): Db {
  const selectChain = (orgUserRoles: ReadonlyMap<string, WorkspaceRole>) => {
    const chain = {
      from: () => chain,
      where: () => {
        const rows = [...orgUserRoles.values()].map((role) => ({ role }));
        return Promise.resolve(rows.slice(0, 1));
      },
    };
    return chain;
  };
  let activeMemberKey = "";
  const tx = {
    select: () => {
      const single = new Map<string, WorkspaceRole>();
      const role = rolesByMember.get(activeMemberKey);
      if (role) single.set(activeMemberKey, role);
      return selectChain(single);
    },
  };
  return {
    transaction: async <T>(fn: (executor: typeof tx) => Promise<T>) => fn(tx),
    // Helper hook for test cases to bind the expected lookup key before calling execute.
    __setLookupKey(key: string) {
      activeMemberKey = key;
    },
  } as unknown as Db & { __setLookupKey(key: string): void };
}

function buildRuntime(db: Db) {
  const plugins = new PluginRegistry();
  plugins.register(workspaceManifest);
  const actions = new ActionRegistry(plugins);
  const runtime = new ActionRuntime(db, actions);
  workspacePlugin.install({
    configurations: new ConfigurationRegistry(),
    actions,
    attributes: new (class {
      register() {}
    })() as never,
    bus: new InMemoryEventBus(),
    execute: runtime.execute.bind(runtime),
    ports: new PortRegistry(plugins),
  });
  return { actions, runtime };
}

test("workspace.member.whoami returns memberId, live role, organizationId, and tokenId for oe_user_ Personal AI and null tokenId for browser session", async () => {
  const roles = new Map<string, WorkspaceRole>([
    ["org-1:user-owner", "owner"],
    ["org-1:user-editor", "editor"],
    ["org-1:user-viewer", "viewer"],
  ]);
  const db = makeStubDb(roles) as Db & { __setLookupKey(key: string): void };
  const { actions, runtime } = buildRuntime(db);

  const action = actions.get("workspace.member.whoami");
  assert.equal(action.permission, "member:read");
  assert.equal(action.mutation, false);
  assert.equal(action.riskTier, "read");
  assert.equal(action.agentInvocable, false);
  assert.equal(action.managedAgentCallable, false);
  assert.equal(action.personalAiCallable, true);

  // Personal AI Connection (oe_user_) principal returns tokenId and live role.
  db.__setLookupKey("org-1:user-owner");
  const personalOwner: Principal = {
    organizationId: "org-1",
    actor: {
      kind: "user",
      id: "user-owner",
      personalAi: {
        tokenId: "tok-oe-user-1",
        name: "Desktop App",
        authMethod: "token",
      },
    },
    permissions: ["member:read"],
  };
  assert.deepEqual(
    await runtime.execute("workspace.member.whoami", {}, personalOwner),
    {
      memberId: "user-owner",
      role: "owner",
      organizationId: "org-1",
      tokenId: "tok-oe-user-1",
    },
  );

  // Browser session principal returns tokenId: null and live role.
  db.__setLookupKey("org-1:user-editor");
  const browserEditor: Principal = {
    organizationId: "org-1",
    actor: { kind: "user", id: "user-editor" },
    permissions: ["member:read"],
  };
  assert.deepEqual(
    await runtime.execute("workspace.member.whoami", {}, browserEditor),
    {
      memberId: "user-editor",
      role: "editor",
      organizationId: "org-1",
      tokenId: null,
    },
  );

  // Viewer with member:read returns role: "viewer".
  db.__setLookupKey("org-1:user-viewer");
  const personalViewer: Principal = {
    organizationId: "org-1",
    actor: {
      kind: "user",
      id: "user-viewer",
      personalAi: {
        tokenId: "tok-oe-user-viewer",
        name: "Read Client",
        authMethod: "oauth",
      },
    },
    permissions: ["member:read"],
  };
  assert.deepEqual(
    await runtime.execute("workspace.member.whoami", {}, personalViewer),
    {
      memberId: "user-viewer",
      role: "viewer",
      organizationId: "org-1",
      tokenId: "tok-oe-user-viewer",
    },
  );

  // Removed member is rejected with FORBIDDEN by liveMember.
  db.__setLookupKey("org-1:user-removed");
  await assert.rejects(
    runtime.execute("workspace.member.whoami", {}, {
      organizationId: "org-1",
      actor: { kind: "user", id: "user-removed" },
      permissions: ["member:read"],
    }),
    (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
  );

  // Missing member:read permission is rejected with FORBIDDEN.
  await assert.rejects(
    runtime.execute("workspace.member.whoami", {}, {
      organizationId: "org-1",
      actor: { kind: "user", id: "user-owner" },
      permissions: ["customer:read"],
    }),
    (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
  );
});

const dbUrl = process.env["DATABASE_URL"];
const skipDb = dbUrl ? false : "DATABASE_URL not set";
let realDb: Db;
let closeDb: (() => Promise<void>) | undefined;

before(async () => {
  if (!dbUrl) return;
  ({ db: realDb, close: closeDb } = createDb(dbUrl));
  await migrateCore(realDb);
});

after(async () => {
  await closeDb?.();
});

test(
  "workspace.member.whoami reads live membership role from Postgres",
  { skip: skipDb },
  async () => {
    const organizationId = `whoami-${randomUUID()}`;
    const userId = randomUUID();
    const now = new Date();
    await realDb.insert(user).values({
      id: userId,
      name: "Whoami User",
      email: `${userId}@example.test`,
      createdAt: now,
      updatedAt: now,
    });
    await setMembership(realDb, organizationId, userId, "editor");
    const { runtime } = buildRuntime(realDb);

    assert.deepEqual(
      await runtime.execute("workspace.member.whoami", {}, {
        organizationId,
        actor: {
          kind: "user",
          id: userId,
          personalAi: {
            tokenId: "tok-db-1",
            name: "Desktop",
            authMethod: "token",
          },
        },
        permissions: ["member:read"],
      }),
      {
        memberId: userId,
        role: "editor",
        organizationId,
        tokenId: "tok-db-1",
      },
    );

    assert.deepEqual(
      await runtime.execute("workspace.member.whoami", {}, {
        organizationId,
        actor: { kind: "user", id: userId },
        permissions: ["member:read"],
      }),
      {
        memberId: userId,
        role: "editor",
        organizationId,
        tokenId: null,
      },
    );
  },
);
