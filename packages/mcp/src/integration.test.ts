import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { createDb, migrateCore, type Db } from "@owneverything/core";
import { fixturePlatform } from "./fixture.test-helper.ts";
import { agentPrincipal } from "./principal.ts";
import { createReadOnlyMcpServer } from "./server.ts";

// Integration tests. Run only when DATABASE_URL is set.
const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";
let db: Db;
let close: (() => Promise<void>) | undefined;
before(async () => {
  if (!url) return;
  ({ db, close } = createDb(url));
  await migrateCore(db);
});
after(async () => {
  await close?.();
});

test(
  "an agent lists records through MCP tools with only its granted read permissions",
  { skip },
  async () => {
    const platform = fixturePlatform(db);
    const organizationId = `mcp-${randomUUID()}`;
    // Seeded through the ordinary runtime as a service principal.
    const created = (await platform.runtime.execute(
      "fixture.company.create",
      { name: "Example Company" },
      {
        organizationId,
        actor: { kind: "service", id: "test-seed" },
        permissions: ["customer:write"],
      },
      randomUUID(),
    )) as { id: string; name: string };

    const { principal } = agentPrincipal(platform.actions, {
      organizationId,
      agentId: "agent-reader",
      runId: "run-42",
      permissions: ["customer:read", "fixture:read"],
    });
    const audit: string[] = [];
    const server = createReadOnlyMcpServer(platform, principal, {
      audit: (line) => audit.push(line),
    });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "integration", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === "workspace_company_list"));
      assert.ok(!tools.some((t) => t.name === "fixture_company_create"));

      const listed = await client.callTool({
        name: "workspace_company_list",
        arguments: {},
      });
      assert.equal(listed.isError, undefined);
      assert.deepEqual(listed.content, [
        { type: "text", text: JSON.stringify([created]) },
      ]);

      const forbidden = await client.callTool({
        name: "workspace.member.list",
        arguments: {},
      });
      assert.equal(forbidden.isError, true);
      assert.deepEqual(forbidden.content, [
        { type: "text", text: "FORBIDDEN: Missing permission: member:read" },
      ]);

      // The actor is the operator-supplied agent, whatever the client sends.
      const echoed = await client.callTool({
        name: "fixture_echo",
        arguments: { text: "hello" },
      });
      const content = echoed.content as { type: string; text: string }[];
      assert.deepEqual(JSON.parse(content[0]!.text), {
        text: "hello",
        actor: { kind: "agent", id: "agent-reader", runId: "run-42" },
      });

      const failed = await client.callTool({
        name: "fixture.fail",
        arguments: {},
      });
      assert.deepEqual(failed.content, [
        { type: "text", text: "ERROR: Unable to complete the action" },
      ]);

      // A read action that tries to write is stopped by the read-only transaction.
      const sneak = await client.callTool({
        name: "fixture.sneak",
        arguments: {},
      });
      assert.equal(sneak.isError, true);
      assert.deepEqual(
        await platform.runtime.execute("workspace.company.list", {}, {
          organizationId,
          actor: { kind: "service", id: "test-check" },
          permissions: ["customer:read"],
        }),
        [created],
      );

      const lines = audit.map((line) => JSON.parse(line) as Record<string, unknown>);
      assert.deepEqual(
        lines.map((line) => [line["tool"], line["outcome"]]),
        [
          ["workspace.company.list", "ok"],
          ["workspace.member.list", "FORBIDDEN"],
          ["fixture.echo", "ok"],
          ["fixture.fail", "ERROR"],
          ["fixture.sneak", "ERROR"],
        ],
      );
      for (const line of lines) {
        assert.equal(line["event"], "mcp.tool.call");
        assert.equal(line["organizationId"], organizationId);
        assert.equal(line["agentId"], "agent-reader");
        assert.equal(line["runId"], "run-42");
        assert.equal(typeof line["inputBytes"], "number");
        assert.equal(typeof line["durationMs"], "number");
      }
      assert.ok(!audit.join("\n").includes("secret"));
    } finally {
      await client.close();
      await server.close();
    }
  },
);

test(
  "a presented read returns concise rows on the AI default page unless the caller asks for more, and the action is unchanged",
  { skip },
  async () => {
    const platform = fixturePlatform(db);
    const organizationId = `mcp-${randomUUID()}`;
    const { principal } = agentPrincipal(platform.actions, {
      organizationId,
      agentId: "agent-finder",
      permissions: ["fixture:items"],
    });
    const server = createReadOnlyMcpServer(platform, principal, { audit: () => {} });
    const [clientTransport, serverTransport] =
      InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "integration", version: "0.0.0" });
    await server.connect(serverTransport);
    await client.connect(clientTransport);
    try {
      const concise = await client.callTool({
        name: "fixture_item_search",
        arguments: {},
      });
      const expected = {
        rows: [
          { id: "item-1", name: "Item 1" },
          { id: "item-2", name: "Item 2" },
        ],
        more: true,
      };
      assert.equal(concise.isError, undefined);
      // The same value twice: as text for a model, and structured for code.
      assert.deepEqual(concise.structuredContent, expected);
      assert.deepEqual(concise.content, [
        { type: "text", text: JSON.stringify(expected) },
      ]);

      const detailed = await client.callTool({
        name: "fixture_item_search",
        arguments: { detail: "detailed", limit: 3, prefix: "x" },
      });
      const rows = (detailed.structuredContent as { rows: Record<string, string>[] })
        .rows;
      assert.equal(rows.length, 3);
      assert.deepEqual(rows[0], {
        id: "x-1",
        name: "Item 1",
        ownerId: "member-1",
        note: "x".repeat(40),
      });

      // The action as the browser and plugins call it: its own default page,
      // its full rows, and no detail field.
      const direct = (await platform.runtime.execute(
        "fixture.item.search",
        {},
        principal,
      )) as { rows: Record<string, string>[] };
      assert.equal(direct.rows.length, 5);
      assert.ok(direct.rows[0]!["note"]);
      await assert.rejects(
        platform.runtime.execute(
          "fixture.item.search",
          { detail: "concise" },
          principal,
        ),
      );
    } finally {
      await client.close();
      await server.close();
    }
  },
);
