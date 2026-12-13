import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { resolveContractAction } from "../lib/http.mjs";

export const STARTER_NAV_LABELS = [
  "Home",
  "Projects",
  "Documents",
  "Memory",
  "Agents",
  "Approvals",
  "App Catalog",
  "Notifications",
  "Audit",
  "Team",
];

export const DISABLED_CATALOG_LABELS = [
  "CRM",
  "Support",
  "Messages",
  "Calendar",
  "Inbox",
  "GitHub",
  "Ops",
  "Reports",
  "Automations",
  "Capture",
  "Outbound",
  "Studio",
  "Remote Plugins",
];

export const CATALOG_APP_IDS = [
  "crm",
  "support",
  "messaging",
  "calendar",
  "inbox",
  "github",
  "ops",
  "reports",
  "automations",
  "capture",
  "outbound",
  "studio",
  "remote-plugins",
];

export const STARTER_APP_IDS = ["projects", "documents", "memory", "agents"];

export async function expectActionError(client, action, input, expectedStatus, messagePattern = null) {
  const res = await client.actionRaw(action, input);
  assert.equal(
    res.status,
    expectedStatus,
    `Expected HTTP ${expectedStatus} from ${action}, got ${res.status}: ${res.text}`,
  );
  if (messagePattern) {
    const errText = res.json?.error ?? res.text;
    assert.match(errText, messagePattern, `Unexpected error message from ${action}: ${errText}`);
  }
  return res;
}

export async function pollUntil(fn, { timeoutMs = 10_000, intervalMs = 150, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const value = await fn();
      if (value) return value;
    } catch (err) {
      lastError = err;
    }
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(
    `Timed out waiting for ${label}${lastError ? `: ${lastError.message}` : ""}`,
  );
}

export async function registerActiveAgent(
  client,
  responsibleUserId,
  {
    slug = `bot-${randomUUID().slice(0, 8)}`,
    name = "E2E Agent",
    description = "Opaque-box test agent",
    autonomyPolicy = undefined,
  } = {},
) {
  const agentId = slug.startsWith("agent:") ? slug : `agent:${slug}`;
  const agent = await client.action("workspace.agent.register", {
    agentId,
    name,
    description,
    responsibleUserId,
    ...(autonomyPolicy ? { autonomyPolicy } : {}),
  });
  return agent;
}

export async function issueAgentMcpClient(
  ctx,
  agentId,
  permissions,
) {
  const issued = await ctx.client.action("workspace.agentCredential.issue", {
    agentId,
    permissions,
    expiresAt: null,
  });
  assert.ok(issued.secret && issued.secret.startsWith("oe_agent_"), "Expected oe_agent_ secret on initial issue");
  const mcp = ctx.createMcpClient(issued.secret);
  await mcp.initialize();
  return { issued, mcp };
}

export async function resolvePhase2Actions(ctx, actionMap) {
  const resolved = {};
  for (const [key, spec] of Object.entries(actionMap)) {
    resolved[key] = await resolveContractAction(ctx.client, spec.candidates, {
      pluginApiPath: ctx.pluginApiPath ?? ctx.harness?.config?.pluginApiPath ?? null,
      probeInput: spec.probeInput ?? {},
      description: spec.description ?? key,
    });
  }
  return resolved;
}
