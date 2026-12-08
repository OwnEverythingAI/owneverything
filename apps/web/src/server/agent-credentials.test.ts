import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  actionReceipts,
  agentCredentials,
  authenticateAgentCredential,
  companies,
  managedAgents,
  type ActionContext,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { memberships } from "@owneverything/core/auth";
import { corePlugins } from "@owneverything/host/server";
import { handleMcpHttpRequest, type McpWorkspace } from "@owneverything/mcp";
import {
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";

/** One agent-invocable mutation and one ordinary mutation over shared companies. */
const proposals: ServerPlugin = {
  manifest: {
    name: "proposals",
    version: "0.1.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: ["customer"],
    permissions: ["proposal:write", "proposal:admin"],
    publishes: [],
    subscribes: [],
    actions: ["proposals.company.propose", "proposals.company.force"],
  },
  install({ actions }) {
    const create = async (name: string, ctx: ActionContext) => {
      const [row] = await ctx.tx
        .insert(companies)
        .values({ organizationId: ctx.organizationId, id: randomUUID(), name })
        .returning({ id: companies.id, name: companies.name });
      return { ...row!, actor: ctx.actor };
    };
    const output = z.object({ id: z.string(), name: z.string(), actor: z.unknown() });
    actions.register("proposals", {
      name: "proposals.company.propose",
      description: "Propose a company.",
      permission: "proposal:write",
      mutation: true,
      agentInvocable: true,
      input: z.strictObject({ name: z.string().min(1).max(50) }),
      output,
      handler: (input, ctx) => create(input.name, ctx),
    });
    actions.register("proposals", {
      name: "proposals.company.force",
      description: "Create a company without review.",
      permission: "proposal:write",
      mutation: true,
      input: z.strictObject({ name: z.string().min(1).max(50) }),
      output,
      handler: (input, ctx) => create(input.name, ctx),
    });
  },
};

const { skip } = skipWithoutDatabase();
let t: TestPlatform;
before(async () => {
  if (skip) return;
  t = await createTestPlatform({ plugins: [...corePlugins, proposals] });
});
after(async () => {
  await t?.close();
});

const baseURL = "https://workspace.example.test";
const workspace = (organizationId: string): McpWorkspace => ({
  config: { organizationId, baseURL },
  platform: t.platform,
});
const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

/** A fresh workspace with an owner, an editor and one enabled managed identity. */
async function setup() {
  const organizationId = randomUUID();
  const owner = await createMember(t.platform, organizationId, "owner");
  const editor = await createMember(t.platform, organizationId, "editor");
  const responsible = await createMember(t.platform, organizationId, "editor");
  const agentId = `agent-${randomUUID()}`;
  await t.platform.db.insert(managedAgents).values({
    organizationId,
    agentId,
    ownerUserId: responsible.userId,
    enabled: true,
  });
  const run = (principal: Principal) =>
    (action: string, input: unknown, key: string = randomUUID()) =>
      t.platform.runtime.execute(action, input, principal, key);
  return {
    organizationId,
    owner,
    editor,
    responsible,
    agentId,
    asOwner: run(owner.principal),
    asEditor: run(editor.principal),
  };
}

type Issued = {
  agentId: string;
  version: number;
  permissions: string[];
  status: string;
  secret?: string;
};

test(
  "owners issue, list, rotate and revoke credentials; only hashes are stored and receipts omit the secret",
  { skip },
  async () => {
    const s = await setup();
    const key = randomUUID();
    const issued = (await s.asOwner(
      "workspace.agentCredential.issue",
      { agentId: s.agentId, permissions: ["customer:read", "proposal:write", "customer:read"] },
      key,
    )) as Issued;
    assert.match(issued.secret!, /^oe_agent_[A-Za-z0-9_-]{43}$/);
    assert.equal(issued.version, 1);
    assert.equal(issued.status, "active");
    assert.deepEqual(issued.permissions, ["customer:read", "proposal:write"]);

    // Hash-only storage.
    const [row] = await t.platform.db
      .select()
      .from(agentCredentials)
      .where(eq(agentCredentials.agentId, s.agentId));
    assert.equal(row!.secretHash, sha256(issued.secret!));
    assert.ok(!JSON.stringify(row).includes(issued.secret!));
    assert.equal(row!.createdBy, s.owner.userId);

    // The receipt omits the plaintext; a replay returns the result without it.
    const [receipt] = await t.platform.db
      .select()
      .from(actionReceipts)
      .where(
        and(
          eq(actionReceipts.organizationId, s.organizationId),
          eq(actionReceipts.key, key),
        ),
      );
    assert.ok(!JSON.stringify(receipt!.result).includes(issued.secret!));
    assert.equal("secret" in (receipt!.result as object), false);
    const replay = (await s.asOwner(
      "workspace.agentCredential.issue",
      { agentId: s.agentId, permissions: ["customer:read", "proposal:write", "customer:read"] },
      key,
    )) as Issued;
    assert.equal(replay.secret, undefined);
    assert.equal(replay.version, 1);
    // No event carries it either.
    const events = await t.platform.db.execute(
      `select payload from outbox where organization_id = '${s.organizationId}'`,
    );
    assert.ok(!JSON.stringify(events).includes(issued.secret!));
    assert.ok(JSON.stringify(events).includes('"change":"issued"'));

    await expectActionError(
      s.asOwner("workspace.agentCredential.issue", {
        agentId: s.agentId,
        permissions: ["customer:read"],
      }),
      "CONFLICT",
      /rotate or revoke/,
    );
    const authenticated = await authenticateAgentCredential(
      t.platform.db,
      s.organizationId,
      issued.secret!,
    );
    assert.deepEqual(authenticated, {
      organizationId: s.organizationId,
      agentId: s.agentId,
      version: 1,
      permissions: ["customer:read", "proposal:write"],
      autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
    });

    await expectActionError(
      s.asOwner("workspace.agentCredential.rotate", {
        agentId: s.agentId,
        expectedVersion: 2,
      }),
      "CONFLICT",
    );
    const rotated = (await s.asOwner("workspace.agentCredential.rotate", {
      agentId: s.agentId,
      expectedVersion: 1,
    })) as Issued;
    assert.equal(rotated.version, 2);
    assert.deepEqual(rotated.permissions, ["customer:read", "proposal:write"]);
    assert.notEqual(rotated.secret, issued.secret);
    assert.equal(
      await authenticateAgentCredential(t.platform.db, s.organizationId, issued.secret!),
      null,
    );
    assert.equal(
      (await authenticateAgentCredential(t.platform.db, s.organizationId, rotated.secret!))
        ?.version,
      2,
    );

    const listed = (await s.asOwner("workspace.agentCredential.list", {
      agentId: s.agentId,
    })) as (Issued & { revokedBy: string | null; lastUsedAt: string | null })[];
    assert.deepEqual(
      listed.map((c) => [c.version, c.status]),
      [
        [2, "active"],
        [1, "revoked"],
      ],
    );
    assert.equal(listed[1]!.revokedBy, s.owner.userId);
    assert.ok(listed[0]!.lastUsedAt);
    assert.ok(!JSON.stringify(listed).includes("oe_agent_"));

    const revoked = (await s.asOwner("workspace.agentCredential.revoke", {
      agentId: s.agentId,
      expectedVersion: 2,
    })) as Issued;
    assert.equal(revoked.status, "revoked");
    await expectActionError(
      s.asOwner("workspace.agentCredential.revoke", {
        agentId: s.agentId,
        expectedVersion: 2,
      }),
      "CONFLICT",
    );
    const rows = await t.platform.db
      .select({ hash: agentCredentials.secretHash })
      .from(agentCredentials)
      .where(eq(agentCredentials.agentId, s.agentId));
    assert.deepEqual(rows, [{ hash: null }, { hash: null }]);
    assert.equal(
      await authenticateAgentCredential(t.platform.db, s.organizationId, rotated.secret!),
      null,
    );
    // After revocation a new credential can be issued, as the next version.
    const again = (await s.asOwner("workspace.agentCredential.issue", {
      agentId: s.agentId,
      permissions: ["customer:read"],
    })) as Issued;
    assert.equal(again.version, 3);
  },
);

test(
  "issuance requires a live owner, grantable permissions and an enabled identity with a current responsible member",
  { skip },
  async () => {
    const s = await setup();
    const issue = (permissions: string[], agentId = s.agentId) => ({
      agentId,
      permissions,
    });
    // Editors lack agent:manage; a removed owner fails the live check.
    await expectActionError(
      s.asEditor("workspace.agentCredential.issue", issue(["customer:read"])),
      "FORBIDDEN",
      /agent:manage/,
    );
    await expectActionError(
      t.platform.runtime.execute(
        "workspace.agentCredential.issue",
        issue(["customer:read"]),
        { ...s.owner.principal, actor: { kind: "service", id: "operator" } },
        randomUUID(),
      ),
      "FORBIDDEN",
    );
    // A write permission that guards no agent-invocable action, and one the issuer lacks.
    await expectActionError(
      s.asOwner("workspace.agentCredential.issue", issue(["customer:write"])),
      "INVALID_INPUT",
      /customer:write/,
    );
    await expectActionError(
      t.platform.runtime.execute(
        "workspace.agentCredential.issue",
        issue(["customer:read", "proposal:write"]),
        { ...s.owner.principal, permissions: ["agent:manage", "customer:read"] },
        randomUUID(),
      ),
      "INVALID_INPUT",
      /proposal:write/,
    );
    await expectActionError(
      s.asOwner("workspace.agentCredential.issue", {
        ...issue(["customer:read"]),
        expiresAt: "2020-01-01T00:00:00Z",
      }),
      "INVALID_INPUT",
      /future/,
    );
    await expectActionError(
      s.asOwner("workspace.agentCredential.issue", issue(["customer:read"], "unknown")),
      "INVALID_INPUT",
      /enabled managed agent/,
    );
    const identity = and(
      eq(managedAgents.organizationId, s.organizationId),
      eq(managedAgents.agentId, s.agentId),
    );
    await t.platform.db.update(managedAgents).set({ enabled: false }).where(identity);
    await expectActionError(
      s.asOwner("workspace.agentCredential.issue", issue(["customer:read"])),
      "INVALID_INPUT",
      /enabled managed agent/,
    );
    await t.platform.db.update(managedAgents).set({ enabled: true }).where(identity);

    // Every authentication rechecks the identity, responsible member and expiry.
    const { secret } = (await s.asOwner(
      "workspace.agentCredential.issue",
      issue(["customer:read"]),
    )) as Issued;
    const check = () =>
      authenticateAgentCredential(t.platform.db, s.organizationId, secret!);
    assert.ok(await check());
    assert.equal(
      await authenticateAgentCredential(t.platform.db, randomUUID(), secret!),
      null,
    );
    await t.platform.db.update(managedAgents).set({ enabled: false }).where(identity);
    assert.equal(await check(), null);
    await t.platform.db.update(managedAgents).set({ enabled: true }).where(identity);
    assert.ok(await check());
    await t.platform.db
      .delete(memberships)
      .where(
        and(
          eq(memberships.organizationId, s.organizationId),
          eq(memberships.userId, s.responsible.userId),
        ),
      );
    assert.equal(await check(), null);
    await t.platform.db
      .insert(memberships)
      .values({ organizationId: s.organizationId, userId: s.responsible.userId, role: "editor" });
    assert.ok(await check());
    await t.platform.db
      .update(agentCredentials)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(agentCredentials.agentId, s.agentId));
    assert.equal(await check(), null);
    assert.equal(
      await authenticateAgentCredential(t.platform.db, s.organizationId, "oe_agent_short"),
      null,
    );
  },
);

/** An MCP client whose HTTP requests reach the route handler directly. */
async function connect(
  organizationId: string,
  secret: string,
  audit: string[],
) {
  const transport = new StreamableHTTPClientTransport(new URL(`${baseURL}/api/mcp`), {
    authProvider: { token: async () => secret },
    fetch: (url, init) =>
      handleMcpHttpRequest(new Request(url, init), workspace(organizationId), {
        audit: (line) => audit.push(line),
      }),
  });
  const client = new Client({ name: "remote-agent-test", version: "0.0.0" });
  await client.connect(transport);
  return client;
}

const text = (result: { content?: unknown }) =>
  JSON.parse((result.content as { text: string }[])[0]!.text) as Record<string, unknown>;

test(
  "the HTTP transport serves agent-invocable mutations with receipts, intersects permissions and audits every call",
  { skip },
  async () => {
    const s = await setup();
    const { secret } = (await s.asOwner("workspace.agentCredential.issue", {
      agentId: s.agentId,
      permissions: ["customer:read", "proposal:write"],
    })) as Issued;
    // A plugin removed later must not widen or break the stored list.
    await t.platform.db
      .update(agentCredentials)
      .set({ permissions: ["customer:read", "proposal:write", "gone:read"] })
      .where(eq(agentCredentials.agentId, s.agentId));
    const audit: string[] = [];
    const client = await connect(s.organizationId, secret!, audit);
    try {
      const { tools } = await client.listTools();
      const names = tools.map((tool) => tool.name);
      assert.ok(names.includes("workspace_company_list"));
      assert.ok(names.includes("proposals_company_propose"));
      assert.ok(!names.includes("proposals_company_force"));
      assert.ok(!names.includes("workspace_agentCredential_issue"));

      const args = { retryKey: "proposal-1", input: { name: "Proposed Company" } };
      const first = text(
        await client.callTool({ name: "proposals.company.propose", arguments: args }),
      );
      assert.deepEqual(first["actor"], { kind: "agent", id: s.agentId });
      const retried = text(
        await client.callTool({ name: "proposals.company.propose", arguments: args }),
      );
      assert.equal(retried["id"], first["id"]);
      const created = await t.platform.db
        .select()
        .from(companies)
        .where(eq(companies.organizationId, s.organizationId));
      assert.equal(created.length, 1);
      const receipts = await t.platform.db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, s.organizationId),
            eq(actionReceipts.action, "proposals.company.propose"),
          ),
        );
      assert.equal(receipts.length, 1);
      assert.deepEqual(receipts[0]!.actor, { kind: "agent", id: s.agentId });
      assert.match(receipts[0]!.key, /^mcp:[0-9a-f]{16}:proposal-1$/);

      // An unflagged mutation is not a tool, whatever the permissions.
      await assert.rejects(
        client.callTool({
          name: "proposals.company.force",
          arguments: { retryKey: "x", input: { name: "Forced" } },
        }),
        /agent-invocable mutations only/,
      );
      // member:read was never granted to the credential.
      const forbidden = await client.callTool({
        name: "workspace.member.list",
        arguments: {},
      });
      assert.deepEqual(forbidden.content, [
        { type: "text", text: "FORBIDDEN: Missing permission: member:read" },
      ]);
      const listed = await client.callTool({
        name: "workspace.company.list",
        arguments: {},
      });
      assert.equal(listed.isError, undefined);
    } finally {
      await client.close();
    }

    const calls = audit
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line["event"] === "mcp.tool.call");
    assert.deepEqual(
      calls.map((line) => [line["tool"], line["outcome"]]),
      [
        ["proposals.company.propose", "ok"],
        ["proposals.company.propose", "ok"],
        ["proposals.company.force", "UNKNOWN_TOOL"],
        ["workspace.member.list", "FORBIDDEN"],
        ["workspace.company.list", "ok"],
      ],
    );
    for (const line of calls) {
      assert.deepEqual(Object.keys(line).sort(), [
        "agentId",
        "credentialVersion",
        "durationMs",
        "event",
        "inputBytes",
        "organizationId",
        "outcome",
        "runId",
        "time",
        "tool",
        "transport",
      ]);
      assert.equal(line["transport"], "http");
      assert.equal(line["credentialVersion"], 1);
      assert.equal(line["agentId"], s.agentId);
      assert.equal(line["organizationId"], s.organizationId);
      assert.equal(line["runId"], null);
      assert.equal(typeof line["inputBytes"], "number");
    }
    assert.ok(!audit.join("\n").includes(secret!));

    // Revocation takes effect on the next request.
    await s.asOwner("workspace.agentCredential.revoke", {
      agentId: s.agentId,
      expectedVersion: 1,
    });
    await assert.rejects(connect(s.organizationId, secret!, audit));
    assert.ok(audit.some((line) => JSON.parse(line).event === "mcp.auth.rejected"));
    assert.ok(!audit.join("\n").includes(secret!));
  },
);

test(
  "the HTTP route refuses missing credentials, foreign origins, oversized bodies and demo mode",
  { skip },
  async () => {
    const s = await setup();
    const { secret } = (await s.asOwner("workspace.agentCredential.issue", {
      agentId: s.agentId,
      permissions: ["customer:read"],
    })) as Issued;
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    const post = (headers: Record<string, string>, payload = body) =>
      handleMcpHttpRequest(
        new Request(`${baseURL}/api/mcp`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            ...headers,
          },
          body: payload,
        }),
        workspace(s.organizationId),
        { audit: () => {} },
      );
    const missing = await post({});
    assert.equal(missing.status, 401);
    assert.match(missing.headers.get("www-authenticate") ?? "", /^Bearer/);
    assert.equal(missing.headers.get("cache-control"), "no-store");
    assert.equal((await post({ authorization: "Bearer oe_agent_wrong" })).status, 401);
    assert.equal(
      (await post({ authorization: `Bearer ${secret}`, origin: "https://elsewhere.example" }))
        .status,
      403,
    );
    const large = await post(
      { authorization: `Bearer ${secret}` },
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: { pad: "x".repeat(70_000) } }),
    );
    assert.equal(large.status, 413);
    const demo = await handleMcpHttpRequest(
      new Request(`${baseURL}/api/mcp`, { method: "POST", body }),
      null,
    );
    assert.equal(demo.status, 404);
  },
);
