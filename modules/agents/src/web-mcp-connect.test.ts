import { test } from "node:test";
import assert from "node:assert/strict";
import {
  allocateUniqueAgentId,
  buildMcpClientConfig,
  resolvePresetPermissions,
  slugifyClientName,
} from "./mcp-connect-model.ts";

test("slugifyClientName and allocateUniqueAgentId produce valid unique agent IDs", () => {
  assert.equal(slugifyClientName("My AI Assistant"), "my-ai-assistant");
  assert.equal(slugifyClientName("!!!"), "ai-assistant");
  const existing = new Set(["agent:my-ai-assistant", "agent:my-ai-assistant-2"]);
  assert.equal(
    allocateUniqueAgentId("My AI Assistant", existing),
    "agent:my-ai-assistant-3",
  );
});

test("resolvePresetPermissions intersects preset permissions with held permissions", () => {
  const resolved = resolvePresetPermissions("crm-memory", [
    "customer:read",
    "customer:write",
    "memory:read",
    "memory:write",
    "agents:manage",
  ]);
  assert.deepEqual(resolved, [
    "customer:read",
    "customer:write",
    "memory:read",
    "memory:write",
  ]);
});

test("buildMcpClientConfig generates standard HTTP MCP JSON with bearer auth", () => {
  const parsed = JSON.parse(
    buildMcpClientConfig("https://app.example.com/api/mcp", "oe_agent_test"),
  ) as {
    mcpServers: {
      owneverything: { url: string; headers: { Authorization: string } };
    };
  };
  assert.equal(
    parsed.mcpServers.owneverything.url,
    "https://app.example.com/api/mcp",
  );
  assert.equal(
    parsed.mcpServers.owneverything.headers.Authorization,
    "Bearer oe_agent_test",
  );
});
