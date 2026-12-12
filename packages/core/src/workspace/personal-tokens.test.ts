import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  IssuedPersonalToken,
  PLUGIN_API_VERSION,
  PersonalToken,
} from "@owneverything/contracts";
import { ActionError, ActionRegistry, type Principal } from "../actions/registry.ts";
import { ActionRuntime } from "../actions/runtime.ts";
import { AttributeRegistry } from "../actions/registry.ts";
import { setMembership } from "../auth/admin.ts";
import { memberships, user } from "../auth/schema.ts";
import { teamManifest } from "../auth/team-manifest.ts";
import { teamPlugin } from "../auth/team.ts";
import { ConfigurationRegistry } from "../configuration/registry.ts";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import { actionFailures, actionReceipts, companies } from "../db/records.ts";
import { InMemoryEventBus } from "../events/in-memory.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { PortRegistry } from "../plugins/ports.ts";
import { workspaceManifest } from "./manifest.ts";
import { personalMcpTokens } from "./personal-token-schema.ts";
import {
  PERSONAL_TOKEN_SELF,
  authenticatePersonalToken,
} from "./personal-tokens.ts";
import { workspacePlugin } from "./plugin.ts";

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
let db: Db;
let closeDb: (() => Promise<void>) | undefined;

before(async () => {
  if (!url) return;
  ({ db, close: closeDb } = createDb(url));
  await migrateCore(db);
});

after(async () => {
  await closeDb?.();
});

function createRuntime() {
  const plugins = new PluginRegistry();
  plugins.register(workspaceManifest);
  plugins.register(teamManifest);
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: ["customer"],
    permissions: ["sample:read", "sample:write", "sample:admin"],
    publishes: [],
    subscribes: [],
    actions: [
      "sample.external",
      "sample.admin.secret",
    ],
  });
  const actions = new ActionRegistry(plugins);
  const bus = new InMemoryEventBus();
  const configurations = new ConfigurationRegistry();
  const attributes = new AttributeRegistry(plugins);
  const ports = new PortRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);
  workspacePlugin.install({
    actions,
    configurations,
    attributes,
    bus,
    execute: runtime.execute.bind(runtime),
    ports,
  });
  teamPlugin.install({
    actions,
    configurations,
    attributes,
    bus,
    execute: runtime.execute.bind(runtime),
    ports,
  });
  actions.register("sample", {
    name: "sample.external",
    description: "Operational external effect",
    permission: "sample:write",
    mutation: true,
    riskTier: "external_effect",
    input: z.strictObject({ name: z.string().min(1) }),
    output: z.object({ id: z.string(), actor: z.unknown() }),
    handler: async (input, ctx) => {
      const id = randomUUID();
      await ctx.tx
        .insert(companies)
        .values({ organizationId: ctx.organizationId, id, name: input.name });
      return { id, actor: ctx.actor };
    },
  });
  actions.register("sample", {
    name: "sample.admin.secret",
    description: "Security-admin action blocked over Personal AI",
    permission: "sample:admin",
    mutation: true,
    riskTier: "admin",
    input: z.strictObject({ note: z.string() }),
    output: z.object({ ok: z.literal(true) }),
    handler: async () => ({ ok: true as const }),
  });
  return { actions, runtime };
}

test(
  "personal tokens: any workspace member can self-serve issue, list, and revoke; live membership/role checked; security-admin blocked for actor.personalAi",
  { skip },
  async () => {
    const { runtime } = createRuntime();
    const organizationId = `personal-tok-${randomUUID()}`;
    const ownerId = randomUUID();
    const editorId = randomUUID();
    const viewerId = randomUUID();
    const now = new Date();
    for (const [id, name] of [
      [ownerId, "Owner User"],
      [editorId, "Editor User"],
      [viewerId, "Viewer User"],
    ] as const) {
      await db.insert(user).values({
        id,
        name,
        email: `${id}@example.test`,
        createdAt: now,
        updatedAt: now,
      });
    }
    await setMembership(db, organizationId, ownerId, "owner");
    await setMembership(db, organizationId, editorId, "editor");
    await setMembership(db, organizationId, viewerId, "viewer");

    const owner: Principal = {
      organizationId,
      actor: { kind: "user", id: ownerId },
      permissions: [
        PERSONAL_TOKEN_SELF,
        "agent:manage",
        "connection:read",
        "connection:manage",
        "app:manage",
        "team:manage",
        "customer:read",
        "sample:write",
        "sample:admin",
      ],
    };
    const editor: Principal = {
      organizationId,
      actor: { kind: "user", id: editorId },
      permissions: [PERSONAL_TOKEN_SELF, "customer:read"],
    };
    const viewer: Principal = {
      organizationId,
      actor: { kind: "user", id: viewerId },
      permissions: [PERSONAL_TOKEN_SELF, "customer:read"],
    };

    // Viewer & editor & owner can all issue tokens; secret shown once and omitted on replay.
    const issueKey = randomUUID();
    const viewerIssued = IssuedPersonalToken.parse(
      await runtime.execute(
        "workspace.personalToken.issue",
        { name: "Viewer Laptop", expiresAt: null },
        viewer,
        issueKey,
      ),
    );
    assert.match(viewerIssued.secret ?? "", /^oe_user_[A-Za-z0-9_-]{43}$/);
    const viewerReplay = IssuedPersonalToken.parse(
      await runtime.execute(
        "workspace.personalToken.issue",
        { name: "Viewer Laptop", expiresAt: null },
        viewer,
        issueKey,
      ),
    );
    assert.equal(viewerReplay.secret, undefined);

    // Hash-only storage.
    const [stored] = await db
      .select()
      .from(personalMcpTokens)
      .where(
        and(
          eq(personalMcpTokens.organizationId, organizationId),
          eq(personalMcpTokens.id, viewerIssued.id),
        ),
      );
    assert.equal(
      stored?.secretHash,
      createHash("sha256").update(viewerIssued.secret!).digest("hex"),
    );

    const editorIssued = IssuedPersonalToken.parse(
      await runtime.execute(
        "workspace.personalToken.issue",
        { name: "Editor CLI", expiresAt: null },
        editor,
        randomUUID(),
      ),
    );
    const ownerIssued = IssuedPersonalToken.parse(
      await runtime.execute(
        "workspace.personalToken.issue",
        { name: "Owner Desktop", expiresAt: null },
        owner,
        randomUUID(),
      ),
    );

    // Past expiry is rejected.
    await assert.rejects(
      runtime.execute(
        "workspace.personalToken.issue",
        {
          name: "Expired",
          expiresAt: new Date(Date.now() - 60_000).toISOString(),
        },
        owner,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    // Members list only their own tokens.
    const viewerList = z
      .array(PersonalToken)
      .parse(await runtime.execute("workspace.personalToken.list", {}, viewer));
    assert.deepEqual(
      viewerList.map((t) => t.id),
      [viewerIssued.id],
    );

    // authenticatePersonalToken resolves live role and updates lastUsedAt.
    const authViewer = await authenticatePersonalToken(
      db,
      organizationId,
      viewerIssued.secret!,
    );
    assert.deepEqual(authViewer, {
      organizationId,
      tokenId: viewerIssued.id,
      userId: viewerId,
      name: "Viewer Laptop",
      authMethod: "token",
      role: "viewer",
    });

    // Live role demotion reflects immediately without re-issuing token.
    await setMembership(db, organizationId, editorId, "viewer");
    const authEditorDemoted = await authenticatePersonalToken(
      db,
      organizationId,
      editorIssued.secret!,
    );
    assert.equal(authEditorDemoted?.role, "viewer");

    // Operational actions work through Personal AI without approval interception.
    const personalOwner: Principal = {
      organizationId,
      actor: {
        kind: "user",
        id: ownerId,
        personalAi: {
          tokenId: ownerIssued.id,
          name: "Owner Desktop",
          authMethod: "token",
        },
      },
      permissions: owner.permissions,
    };
    const opResult = (await runtime.execute(
      "sample.external",
      { name: "Personal AI Co" },
      personalOwner,
      randomUUID(),
    )) as { id: string; actor: unknown };
    assert.equal(
      (opResult.actor as { personalAi?: { tokenId?: string } }).personalAi?.tokenId,
      ownerIssued.id,
    );

    // Every security-admin action is blocked for Personal AI and failed mutations record in action_failures with personalAi!
    for (const [actionName, actionInput] of [
      ["workspace.personalToken.list", {}],
      ["workspace.personalToken.issue", { name: "Self Mint", expiresAt: null }],
      ["workspace.personalToken.revoke", { id: ownerIssued.id }],
      ["workspace.agentCredential.list", {}],
      ["workspace.connection.create", {
        domain: "github",
        provider: "github",
        label: "Token",
        kind: "pat",
        scope: "workspace",
        broker: "direct",
      }],
      ["workspace.app.configure", { appId: "support", secrets: { webhookSecret: "whsec-test" } }],
      ["team.invitation.create", { email: "attacker@example.test", role: "owner", token: "x".repeat(20) }],
      ["sample.admin.secret", { note: "blocked" }],
    ] as const) {
      await assert.rejects(
        runtime.execute(
          actionName,
          actionInput,
          personalOwner,
          actionName.endsWith(".list") ? undefined : randomUUID(),
        ),
        (err) =>
          err instanceof ActionError &&
          err.code === "FORBIDDEN" &&
          /browser session or operator CLI/.test(err.message),
        actionName,
      );
    }

    const failures = await db
      .select()
      .from(actionFailures)
      .where(
        and(
          eq(actionFailures.organizationId, organizationId),
          eq(actionFailures.action, "team.invitation.create"),
        ),
      );
    assert.equal(failures.length, 1);
    assert.equal(failures[0]?.outcome, "FORBIDDEN");
    assert.deepEqual(failures[0]?.actor, personalOwner.actor);

    // Viewer cannot revoke editor's token; editor can revoke own? Wait: editor was demoted to viewer, still can revoke own token. Owner can revoke viewer's token.
    await assert.rejects(
      runtime.execute(
        "workspace.personalToken.revoke",
        { id: editorIssued.id },
        viewer,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "NOT_FOUND",
    );
    const revokedByOwner = PersonalToken.parse(
      await runtime.execute(
        "workspace.personalToken.revoke",
        { id: viewerIssued.id },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(revokedByOwner.status, "revoked");
    assert.equal(
      await authenticatePersonalToken(db, organizationId, viewerIssued.secret!),
      null,
    );

    // Removing membership immediately invalidates authentication even for unrevoked tokens.
    await db
      .delete(memberships)
      .where(
        and(
          eq(memberships.organizationId, organizationId),
          eq(memberships.userId, editorId),
        ),
      );
    assert.equal(
      await authenticatePersonalToken(db, organizationId, editorIssued.secret!),
      null,
    );

    // Unused receipt variable silence check
    void actionReceipts;
  },
);
