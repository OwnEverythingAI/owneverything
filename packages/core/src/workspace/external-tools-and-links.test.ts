import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  AutomationApprovalPort,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  ExternalToolDescriptor,
  ExternalToolExecutionView,
  ExternalToolPort,
  InvokeExternalToolResult,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  WorkspaceApproval,
  WorkspaceExternalLink,
  type AutomationApprovalStanding,
  type ExternalToolService,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  AttributeRegistry,
  type Principal,
} from "../actions/registry.ts";
import {
  ActionRuntime,
  EXTERNAL_TOOL_INVOKE_ACTION,
  resolveExternalToolAutonomyDecision,
} from "../actions/runtime.ts";
import { setMembership } from "../auth/admin.ts";
import { memberships, user } from "../auth/schema.ts";
import { ConfigurationRegistry } from "../configuration/registry.ts";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import { actionReceipts } from "../db/records.ts";
import { InMemoryEventBus } from "../events/in-memory.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { PortRegistry } from "../plugins/ports.ts";
import { managedAgents } from "./agent-schema.ts";
import { workspaceApprovals } from "./approval-schema.ts";
import { APPROVAL_MANAGE, APPROVAL_READ } from "./approvals.ts";
import { CONNECTION_MANAGE, CONNECTION_READ } from "./connections.ts";
import { upsertWorkspaceExternalLinkInTx } from "./external-links.ts";
import { workspaceManifest } from "./manifest.ts";
import { personalMcpTokens } from "./personal-token-schema.ts";
import { personalTokenHash } from "./personal-tokens.ts";
import { workspacePlugin } from "./plugin.ts";

function makeTool(
  overrides: Partial<ExternalToolDescriptor> = {},
): ExternalToolDescriptor {
  const appSlug = overrides.appSlug ?? "documenso";
  const toolName = overrides.toolName ?? "send_envelope";
  return {
    appId: overrides.appId ?? randomUUID(),
    appSlug,
    appName: overrides.appName ?? "Documenso",
    toolName,
    canonicalName: `ext.${appSlug}.${toolName}`,
    mcpName: `ext_${appSlug}_${toolName}`,
    description: "Send an e-signature envelope",
    source: "http",
    riskTier: "external_effect",
    defaultApproval: "always_approve",
    inputSchema: { type: "object", properties: { envelopeId: { type: "string" } } },
    ...overrides,
  };
}

function makeExecutionView(
  organizationId: string,
  appSlug: string,
  toolName: string,
  idempotencyKey: string,
  approvalId: string | null = null,
): ExternalToolExecutionView {
  const now = new Date().toISOString();
  return {
    id: randomUUID(),
    organizationId,
    appId: randomUUID(),
    appSlug,
    toolName,
    canonicalName: `ext.${appSlug}.${toolName}`,
    source: "http",
    status: "queued",
    approvalId,
    idempotencyKey,
    attempts: 0,
    result: null,
    error: null,
    externalLinkId: null,
    startedAt: null,
    completedAt: null,
    createdAt: now,
    updatedAt: now,
  };
}

test("resolveExternalToolAutonomyDecision honors agent tool overrides, action deny, and tool defaultApproval", () => {
  const action = {
    name: EXTERNAL_TOOL_INVOKE_ACTION,
    riskTier: "external_effect" as const,
  };
  const canonical = "ext.documenso.send_envelope";

  // Default policy (external_effect = approve) -> approve
  assert.equal(
    resolveExternalToolAutonomyDecision(
      DEFAULT_AGENT_AUTONOMY_POLICY,
      action,
      canonical,
      { defaultApproval: "auto" },
    ),
    "approve",
  );

  // Even when external_effect = auto, tool defaultApproval = always_approve requires approve
  assert.equal(
    resolveExternalToolAutonomyDecision(
      { ...DEFAULT_AGENT_AUTONOMY_POLICY, external_effect: "auto" },
      action,
      canonical,
      { defaultApproval: "always_approve" },
    ),
    "approve",
  );

  // Explicit agent override to "auto" relaxes tool defaultApproval = always_approve
  assert.equal(
    resolveExternalToolAutonomyDecision(
      {
        ...DEFAULT_AGENT_AUTONOMY_POLICY,
        external_effect: "approve",
        toolApprovalOverrides: { [canonical]: "auto" },
      },
      action,
      canonical,
      { defaultApproval: "always_approve" },
    ),
    "auto",
  );

  // Explicit agent override to "deny" denies even if external_effect = auto
  assert.equal(
    resolveExternalToolAutonomyDecision(
      {
        ...DEFAULT_AGENT_AUTONOMY_POLICY,
        external_effect: "auto",
        toolApprovalOverrides: { [canonical]: "deny" },
      },
      action,
      canonical,
      { defaultApproval: "auto" },
    ),
    "deny",
  );

  // Explicit agent override to "always_approve" forces approve even if external_effect = auto and tool default = auto
  assert.equal(
    resolveExternalToolAutonomyDecision(
      {
        ...DEFAULT_AGENT_AUTONOMY_POLICY,
        external_effect: "auto",
        toolApprovalOverrides: { [canonical]: "always_approve" },
      },
      action,
      canonical,
      { defaultApproval: "auto" },
    ),
    "approve",
  );

  // Tier deny still denies when no agent tool override is set
  assert.equal(
    resolveExternalToolAutonomyDecision(
      { ...DEFAULT_AGENT_AUTONOMY_POLICY, external_effect: "deny" },
      action,
      canonical,
      { defaultApproval: "always_approve" },
    ),
    "deny",
  );
});

test("workspace external tool actions enforce RBAC, reconfirmation conflict, always_approve for agents, Personal AI and automations, and approval resolution", async () => {
  const organizationId = randomUUID();
  const ownerId = randomUUID();
  const editorId = randomUUID();
  const viewerId = randomUUID();

  const roles = new Map<string, "owner" | "editor" | "viewer">([
    [ownerId, "owner"],
    [editorId, "editor"],
    [viewerId, "viewer"],
  ]);

  const sendTool = makeTool({
    appSlug: "documenso",
    toolName: "send_envelope",
    defaultApproval: "always_approve",
  });
  const createDraftTool = makeTool({
    appSlug: "documenso",
    toolName: "create_draft",
    defaultApproval: "auto",
  });
  const driftedMcpTool = makeTool({
    appSlug: "github-mcp",
    toolName: "create_issue",
    source: "mcp",
    defaultApproval: "auto",
    requiresReconfirmation: true,
  });
  const toolsByKey = new Map<string, ExternalToolDescriptor>([
    ["documenso.send_envelope", sendTool],
    ["documenso.create_draft", createDraftTool],
    ["github-mcp.create_issue", driftedMcpTool],
  ]);

  const enqueuedCalls: Array<{
    appSlug: string;
    toolName: string;
    input: Record<string, unknown>;
    idempotencyKey: string;
    approvalId: string | null | undefined;
  }> = [];
  const executions = new Map<string, ExternalToolExecutionView>();

  const stubService: ExternalToolService = {
    async listEnabledTools() {
      return [...toolsByKey.values()];
    },
    async findTool(_db, _orgId, appSlug, toolName) {
      return toolsByKey.get(`${appSlug}.${toolName}`) ?? null;
    },
    async executeReadTool() {
      return { ok: true, result: {} };
    },
    async enqueueWriteExecutionInTx(ctx, input) {
      enqueuedCalls.push({
        appSlug: input.appSlug,
        toolName: input.toolName,
        input: input.input,
        idempotencyKey: input.idempotencyKey,
        approvalId: input.approvalId,
      });
      const view = makeExecutionView(
        ctx.organizationId,
        input.appSlug,
        input.toolName,
        input.idempotencyKey,
        input.approvalId ?? null,
      );
      executions.set(view.id, view);
      return view;
    },
    async getExecutionStatus(_db, _orgId, executionId) {
      return executions.get(executionId) ?? null;
    },
    async listDynamicAutomationEvents() {
      return [];
    },
  };

  // In-memory fake Drizzle DB supporting memberships, managedAgents, workspaceApprovals, actionReceipts, personalMcpTokens, and workspaceApps.
  const approvalStore = new Map<string, Record<string, unknown>>();
  const receiptStore = new Map<string, Record<string, unknown>>();
  const personalTokenStore = new Map<string, Record<string, unknown>>();

  function matchRows(table: unknown): Array<Record<string, unknown>> {
    if (table === memberships) {
      // Return roles dynamically via select tracking below
      return [];
    }
    if (table === managedAgents) return [];
    if (table === workspaceApprovals) return [...approvalStore.values()];
    if (table === actionReceipts) return [...receiptStore.values()];
    if (table === personalMcpTokens) return [...personalTokenStore.values()];
    return [];
  }

  function collectSqlText(node: unknown, out: string[] = []): string {
    if (!node || typeof node !== "object") return out.join("");
    if (Array.isArray(node)) {
      for (const item of node) collectSqlText(item, out);
      return out.join("");
    }
    const rec = node as Record<string, unknown>;
    if (Array.isArray(rec["value"])) {
      for (const item of rec["value"]) {
        if (typeof item === "string") out.push(item);
      }
    }
    if (Array.isArray(rec["queryChunks"])) {
      for (const chunk of rec["queryChunks"]) {
        collectSqlText(chunk, out);
      }
    }
    return out.join("");
  }

  // Extract bound string values from Drizzle SQL condition trees without cycling through PgTable.
  function collectBoundStrings(node: unknown, out = new Set<string>()): Set<string> {
    if (!node || typeof node !== "object") return out;
    if (Array.isArray(node)) {
      for (const item of node) collectBoundStrings(item, out);
      return out;
    }
    const rec = node as Record<string, unknown>;
    if ("value" in rec) {
      if (typeof rec["value"] === "string") {
        out.add(rec["value"]);
      } else if (Array.isArray(rec["value"])) {
        for (const item of rec["value"]) {
          if (typeof item === "string") out.add(item);
        }
      }
    }
    if (Array.isArray(rec["queryChunks"])) {
      for (const chunk of rec["queryChunks"]) {
        collectBoundStrings(chunk, out);
      }
    }
    return out;
  }

  // Track which user role is requested via a lightweight query inspector.
  function createFakeExecutor() {
    const executor = {
      execute: async (query: unknown) => {
        const text = collectSqlText(query);
        if (text.includes("clock_timestamp()") || text.includes("now()")) {
          return [{ now: new Date().toISOString() }];
        }
        return [];
      },
      select: () => ({
        from: (table: unknown) => ({
          where: (condition: unknown) => {
            const resolveRows = (): Array<Record<string, unknown>> => {
              const bound = collectBoundStrings(condition);
              if (table === memberships) {
                for (const [uid, role] of roles.entries()) {
                  if (bound.has(uid)) {
                    return [{ role }];
                  }
                }
                return [];
              }
              if (table === workspaceApprovals) {
                const all = [...approvalStore.values()];
                const filtered = all.filter((row) => {
                  const id = String(row["id"] ?? "");
                  const idem = String(row["idempotencyKey"] ?? "");
                  return (id && bound.has(id)) || (idem && bound.has(idem));
                });
                return filtered;
              }
              if (table === actionReceipts) {
                const all = [...receiptStore.values()];
                return all.filter((row) => {
                  const key = String(row["key"] ?? "");
                  return key && bound.has(key);
                });
              }
              if (table === personalMcpTokens) {
                const all = [...personalTokenStore.values()];
                return all.filter((row) => {
                  const id = String(row["id"] ?? "");
                  const orgId = String(row["organizationId"] ?? "");
                  return id && bound.has(id) && (!orgId || bound.has(orgId));
                });
              }
              return matchRows(table);
            };
            const promise = Promise.resolve(resolveRows());
            return Object.assign(promise, {
              for: async () => resolveRows(),
              orderBy: () => ({
                limit: async () => resolveRows(),
              }),
              limit: async () => resolveRows(),
            });
          },
        }),
      }),
      insert: (table: unknown) => ({
        values: (row: Record<string, unknown>) => {
          if (table === workspaceApprovals) {
            approvalStore.set(String(row["id"]), {
              ...row,
              originalInput: row["originalInput"] ?? null,
              editedBy: row["editedBy"] ?? null,
              resolvedBy: row["resolvedBy"] ?? null,
              resolvedAt: row["resolvedAt"] ?? null,
              resolutionNote: row["resolutionNote"] ?? null,
              executionReceiptKey: row["executionReceiptKey"] ?? null,
            });
          } else if (table === actionReceipts) {
            receiptStore.set(String(row["key"]), row);
          } else if (table === personalMcpTokens) {
            personalTokenStore.set(String(row["id"]), {
              ...row,
              revokedAt: row["revokedAt"] ?? null,
              expiresAt: row["expiresAt"] ?? null,
            });
          }
          return Promise.resolve([row]);
        },
      }),
      update: (table: unknown) => ({
        set: (patch: Record<string, unknown>) => ({
          where: (condition: unknown) => ({
            returning: async () => {
              if (table === workspaceApprovals) {
                const bound = collectBoundStrings(condition);
                for (const [id, existing] of approvalStore.entries()) {
                  if (bound.has(id)) {
                    const updated = { ...existing, ...patch };
                    approvalStore.set(id, updated);
                    return [updated];
                  }
                }
              }
              return [];
            },
          }),
        }),
      }),
      transaction: async <T,>(fn: (tx: unknown) => Promise<T>): Promise<T> =>
        fn(executor),
    };
    return executor;
  }

  const fakeDb = createFakeExecutor() as unknown as Db;
  const plugins = new PluginRegistry();
  plugins.register(workspaceManifest);
  plugins.register({
    name: "stub-remote",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: [],
    publishes: [],
    subscribes: [],
    actions: [],
    provides: [ExternalToolPort.key],
  });
  const ports = new PortRegistry(plugins);
  ports.provide("stub-remote", ExternalToolPort, stubService);
  // Stands in for the Automations module: what it says of the rule that asked.
  plugins.register({
    name: "stub-automations",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: [],
    publishes: [],
    subscribes: [],
    actions: [],
    provides: [AutomationApprovalPort.key],
  });
  let ruleStanding: AutomationApprovalStanding = {
    ok: false,
    reason: "unset",
  };
  const standingRequests: Array<{ automationId: string; retryKey: string | null }> =
    [];
  ports.provide("stub-automations", AutomationApprovalPort, {
    async standing(_db, request) {
      standingRequests.push({
        automationId: request.automationId,
        retryKey: request.retryKey,
      });
      return ruleStanding;
    },
  });
  const actions = new ActionRegistry(plugins);
  const bus = new InMemoryEventBus();
  const publishedEvents: Array<{ type: string; payload: unknown }> = [];
  bus.subscribe("workspace.approval.requested", async (event) => {
    publishedEvents.push({ type: event.type, payload: event.payload });
  });
  bus.subscribe("workspace.approval.resolved", async (event) => {
    publishedEvents.push({ type: event.type, payload: event.payload });
  });

  workspacePlugin.install({
    configurations: new ConfigurationRegistry(),
    actions,
    attributes: new AttributeRegistry(plugins),
    bus,
    execute: () => Promise.reject(new Error("unused")),
    ports,
  });

  const runtime = new ActionRuntime(fakeDb, actions, bus, ports);

  // Verify manifest & action metadata
  assert.ok(
    workspaceManifest.publishes.includes("workspace.external_tool.completed"),
  );
  const described = new Map(actions.describe().map((a) => [a.name, a]));
  assert.equal(described.get("workspace.externalTool.list")?.agentInvocable, true);
  assert.equal(
    described.get("workspace.externalTool.list")?.managedAgentCallable,
    true,
  );
  assert.equal(
    described.get("workspace.externalTool.list")?.personalAiCallable,
    true,
  );
  assert.equal(
    described.get("workspace.externalTool.invoke")?.riskTier,
    "external_effect",
  );
  assert.equal(
    described.get("workspace.externalLink.delete")?.agentInvocable,
    false,
  );

  const ownerPrincipal: Principal = {
    organizationId,
    actor: { kind: "user", id: ownerId },
    permissions: [
      CONNECTION_READ,
      CONNECTION_MANAGE,
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ],
  };
  const editorPrincipal: Principal = {
    organizationId,
    actor: { kind: "user", id: editorId },
    permissions: [CONNECTION_READ, CONNECTION_MANAGE],
  };
  const viewerPrincipal: Principal = {
    organizationId,
    actor: { kind: "user", id: viewerId },
    permissions: [CONNECTION_READ, CONNECTION_MANAGE],
  };

  // 1. Viewer can list tools
  const listed = (await runtime.execute(
    "workspace.externalTool.list",
    {},
    viewerPrincipal,
  )) as { tools: ExternalToolDescriptor[] };
  assert.equal(listed.tools.length, 3);

  // 2. Viewer is FORBIDDEN from invoking external write tools (even if permission array contained connection:manage)
  await assert.rejects(
    () =>
      runtime.execute(
        EXTERNAL_TOOL_INVOKE_ACTION,
        {
          appSlug: "documenso",
          toolName: "create_draft",
          input: { title: "NDA" },
        },
        viewerPrincipal,
        randomUUID(),
      ),
    (err) => err instanceof ActionError && err.code === "FORBIDDEN",
  );

  // 3. Editor can invoke a tool directly (enqueues in tx) and read status
  const draftKey = randomUUID();
  const queued = InvokeExternalToolResult.parse(
    await runtime.execute(
      EXTERNAL_TOOL_INVOKE_ACTION,
      {
        appSlug: "documenso",
        toolName: "create_draft",
        input: { title: "MSA" },
      },
      editorPrincipal,
      draftKey,
    ),
  );
  assert.equal(queued.status, "queued");
  assert.ok(queued.executionId);
  assert.equal(enqueuedCalls.length, 1);
  assert.equal(enqueuedCalls[0]!.idempotencyKey, draftKey);
  assert.equal(enqueuedCalls[0]!.approvalId, null);

  const statusView = ExternalToolExecutionView.parse(
    await runtime.execute(
      "workspace.externalTool.status",
      { executionId: queued.executionId! },
      viewerPrincipal,
    ),
  );
  assert.equal(statusView.id, queued.executionId);
  assert.equal(statusView.status, "queued");

  await assert.rejects(
    () =>
      runtime.execute(
        "workspace.externalTool.status",
        { executionId: randomUUID() },
        viewerPrincipal,
      ),
    (err) => err instanceof ActionError && err.code === "NOT_FOUND",
  );

  // 4. MCP tool with requiresReconfirmation throws CONFLICT
  await assert.rejects(
    () =>
      runtime.execute(
        EXTERNAL_TOOL_INVOKE_ACTION,
        {
          appSlug: "github-mcp",
          toolName: "create_issue",
          input: { title: "Bug" },
        },
        editorPrincipal,
        randomUUID(),
      ),
    (err) => err instanceof ActionError && err.code === "CONFLICT",
  );

  // 5. Autonomous Agent with external_effect="auto" still pauses on tool with defaultApproval="always_approve"
  const autoAgentPrincipal: Principal = {
    organizationId,
    actor: { kind: "agent", id: "agent:sales-ops" },
    permissions: [CONNECTION_READ, CONNECTION_MANAGE],
    autonomyPolicy: {
      ...DEFAULT_AGENT_AUTONOMY_POLICY,
      external_effect: "auto",
    },
  };
  const agentPending = PendingApprovalOutcome.parse(
    await runtime.execute(
      EXTERNAL_TOOL_INVOKE_ACTION,
      {
        appSlug: "documenso",
        toolName: "send_envelope",
        input: { envelopeId: "env_123" },
        reason: "Send signed MSA to customer",
      },
      autoAgentPrincipal,
      randomUUID(),
    ),
  );
  assert.equal(agentPending.status, "pending_approval");
  assert.equal(enqueuedCalls.length, 1);
  const storedAgentApproval = approvalStore.get(agentPending.approvalId);
  assert.equal(storedAgentApproval?.["reason"], "Send signed MSA to customer");

  // 6. Autonomous Agent with explicit toolApprovalOverrides["ext.documenso.send_envelope"]="deny" is FORBIDDEN
  const deniedAgentPrincipal: Principal = {
    ...autoAgentPrincipal,
    autonomyPolicy: {
      ...DEFAULT_AGENT_AUTONOMY_POLICY,
      external_effect: "auto",
      toolApprovalOverrides: { "ext.documenso.send_envelope": "deny" },
    },
  };
  await assert.rejects(
    () =>
      runtime.execute(
        EXTERNAL_TOOL_INVOKE_ACTION,
        {
          appSlug: "documenso",
          toolName: "send_envelope",
          input: { envelopeId: "env_456" },
        },
        deniedAgentPrincipal,
        randomUUID(),
      ),
    (err) => err instanceof ActionError && err.code === "FORBIDDEN",
  );

  // 7. Personal AI Connection calling defaultApproval="auto" executes directly
  await fakeDb.insert(personalMcpTokens).values({
    organizationId,
    id: "pat-conn-42",
    userId: editorId,
    name: "Claude Desktop",
    authMethod: "oauth",
    secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
  });
  await fakeDb.insert(personalMcpTokens).values({
    organizationId,
    id: "pat-viewer-1",
    userId: viewerId,
    name: "Viewer Client",
    authMethod: "token",
    secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
  });
  const personalAiEditor: Principal = {
    organizationId,
    actor: {
      kind: "user",
      id: editorId,
      personalAi: {
        tokenId: "pat-conn-42",
        name: "Claude Desktop",
        authMethod: "oauth",
      },
    },
    permissions: [CONNECTION_READ, CONNECTION_MANAGE],
  };
  const personalAuto = InvokeExternalToolResult.parse(
    await runtime.execute(
      EXTERNAL_TOOL_INVOKE_ACTION,
      {
        appSlug: "documenso",
        toolName: "create_draft",
        input: { title: "Draft via Personal AI" },
      },
      personalAiEditor,
      randomUUID(),
    ),
  );
  assert.equal(personalAuto.status, "queued");
  assert.equal(enqueuedCalls.length, 2);

  // 8. Personal AI Connection calling defaultApproval="always_approve" pauses in workspace_approvals
  const personalAlwaysKey = randomUUID();
  const personalPending = PendingApprovalOutcome.parse(
    await runtime.execute(
      EXTERNAL_TOOL_INVOKE_ACTION,
      {
        appSlug: "documenso",
        toolName: "send_envelope",
        input: { envelopeId: "env_789" },
        reason: "Send Q4 renewal envelope",
      },
      personalAiEditor,
      personalAlwaysKey,
    ),
  );
  assert.equal(personalPending.status, "pending_approval");
  assert.equal(enqueuedCalls.length, 2);
  const storedPersonalApproval = approvalStore.get(personalPending.approvalId);
  assert.equal(storedPersonalApproval?.["agentId"], "personal-ai:pat-conn-42");
  assert.equal(storedPersonalApproval?.["reason"], "Send Q4 renewal envelope");

  // Replaying Personal AI call with same idempotencyKey returns same pending_approval idempotently
  const personalReplay = PendingApprovalOutcome.parse(
    await runtime.execute(
      EXTERNAL_TOOL_INVOKE_ACTION,
      {
        appSlug: "documenso",
        toolName: "send_envelope",
        input: { envelopeId: "env_789" },
        reason: "Send Q4 renewal envelope",
      },
      personalAiEditor,
      personalAlwaysKey,
    ),
  );
  assert.equal(personalReplay.approvalId, personalPending.approvalId);

  // Personal AI Connection for a viewer is rejected BEFORE creating an approval
  const personalAiViewer: Principal = {
    organizationId,
    actor: {
      kind: "user",
      id: viewerId,
      personalAi: {
        tokenId: "pat-viewer-1",
        name: "Viewer Client",
        authMethod: "token",
      },
    },
    permissions: [CONNECTION_READ, CONNECTION_MANAGE],
  };
  const approvalsBeforeViewer = approvalStore.size;
  await assert.rejects(
    () =>
      runtime.execute(
        EXTERNAL_TOOL_INVOKE_ACTION,
        {
          appSlug: "documenso",
          toolName: "send_envelope",
          input: { envelopeId: "env_nope" },
        },
        personalAiViewer,
        randomUUID(),
      ),
    (err) => err instanceof ActionError && err.code === "FORBIDDEN",
  );
  assert.equal(approvalStore.size, approvalsBeforeViewer);

  // 9. Owner approves the personal-ai:* pending approval smoothly without a managedAgents row
  const resolved = WorkspaceApproval.parse(
    await runtime.execute(
      "workspace.approval.approve",
      {
        id: personalPending.approvalId,
        expectedVersion: 1,
        note: "Confirmed with legal",
      },
      ownerPrincipal,
      randomUUID(),
    ),
  );
  assert.equal(resolved.status, "approved");
  assert.equal(
    resolved.executionReceiptKey,
    `approval:${personalPending.approvalId}`,
  );
  assert.equal(enqueuedCalls.length, 3);
  assert.equal(
    enqueuedCalls[2]!.idempotencyKey,
    `approval:${personalPending.approvalId}`,
  );
  assert.equal(enqueuedCalls[2]!.approvalId, personalPending.approvalId);
  assert.ok(
    publishedEvents.some((e) => e.type === "workspace.approval.requested"),
  );
  assert.ok(
    publishedEvents.some((e) => e.type === "workspace.approval.resolved"),
  );

  // 10. ADR 0078: an automation acts as its responsible member with an
  //     automation marker. A defaultApproval="auto" tool still runs directly.
  const ruleId = randomUUID();
  const automationEditor: Principal = {
    organizationId,
    actor: {
      kind: "user",
      id: editorId,
      automation: { id: ruleId, revisionId: randomUUID() },
    },
    permissions: [CONNECTION_READ, CONNECTION_MANAGE],
  };
  const enqueuedBeforeAutomation = enqueuedCalls.length;
  const automationAuto = InvokeExternalToolResult.parse(
    await runtime.execute(
      EXTERNAL_TOOL_INVOKE_ACTION,
      {
        appSlug: "documenso",
        toolName: "create_draft",
        input: { title: "Draft from a rule" },
        reason: "Automation rule: Draft a renewal",
      },
      automationEditor,
      `automation:${ruleId}:rev:event-1`,
    ),
  );
  assert.equal(automationAuto.status, "queued");
  assert.equal(enqueuedCalls.length, enqueuedBeforeAutomation + 1);

  // 11. The same automation calling a defaultApproval="always_approve" tool
  //     pauses in workspace_approvals and queues nothing.
  const automationKey = `automation:${ruleId}:rev:event-2`;
  const automationInput = {
    appSlug: "documenso",
    toolName: "send_envelope",
    input: { envelopeId: "env_rule_1" },
    reason: "Automation rule: Send the renewal",
  };
  const automationPending = PendingApprovalOutcome.parse(
    await runtime.execute(
      EXTERNAL_TOOL_INVOKE_ACTION,
      automationInput,
      automationEditor,
      automationKey,
    ),
  );
  assert.equal(automationPending.status, "pending_approval");
  assert.equal(enqueuedCalls.length, enqueuedBeforeAutomation + 1);
  const storedAutomationApproval = approvalStore.get(
    automationPending.approvalId,
  );
  assert.equal(storedAutomationApproval?.["agentId"], `automation:${ruleId}`);
  assert.equal(storedAutomationApproval?.["runId"], null);
  assert.equal(
    storedAutomationApproval?.["reason"],
    "Automation rule: Send the renewal",
  );
  assert.equal(storedAutomationApproval?.["status"], "pending");

  // A redelivered event reuses the retry key and gets the same request back.
  const automationReplay = PendingApprovalOutcome.parse(
    await runtime.execute(
      EXTERNAL_TOOL_INVOKE_ACTION,
      automationInput,
      automationEditor,
      automationKey,
    ),
  );
  assert.equal(automationReplay.approvalId, automationPending.approvalId);
  assert.equal(enqueuedCalls.length, enqueuedBeforeAutomation + 1);

  // A rule whose responsible member is a viewer is refused before any
  // approval is created.
  const approvalsBeforeViewerRule = approvalStore.size;
  await assert.rejects(
    () =>
      runtime.execute(
        EXTERNAL_TOOL_INVOKE_ACTION,
        automationInput,
        {
          organizationId,
          actor: {
            kind: "user",
            id: viewerId,
            automation: { id: randomUUID(), revisionId: randomUUID() },
          },
          permissions: [CONNECTION_READ, CONNECTION_MANAGE],
        },
        randomUUID(),
      ),
    (err) => err instanceof ActionError && err.code === "FORBIDDEN",
  );
  assert.equal(approvalStore.size, approvalsBeforeViewerRule);

  // 12. The same member invoking the same tool by hand, in the browser or
  //     the CLI, stays direct: no marker, no approval.
  const approvalsBeforeDirect = approvalStore.size;
  const directByHand = InvokeExternalToolResult.parse(
    await runtime.execute(
      EXTERNAL_TOOL_INVOKE_ACTION,
      {
        appSlug: "documenso",
        toolName: "send_envelope",
        input: { envelopeId: "env_by_hand" },
      },
      editorPrincipal,
      randomUUID(),
    ),
  );
  assert.equal(directByHand.status, "queued");
  assert.equal(approvalStore.size, approvalsBeforeDirect);
  assert.equal(enqueuedCalls.length, enqueuedBeforeAutomation + 2);

  // 13. Approval asks the Automations module whether the rule that asked may
  //     still act. A rule that was removed, disabled or changed is refused,
  //     and the request stays pending for someone to reject.
  const approveAutomationRequest = () =>
    runtime.execute(
      "workspace.approval.approve",
      { id: automationPending.approvalId, expectedVersion: 1 },
      ownerPrincipal,
      randomUUID(),
    );
  const refusedWith = (code: string, pattern: RegExp) => (err: unknown) =>
    err instanceof ActionError && err.code === code && pattern.test(err.message);
  const stillPendingAndUnqueued = () => {
    assert.equal(
      approvalStore.get(automationPending.approvalId)?.["status"],
      "pending",
    );
    assert.equal(enqueuedCalls.length, enqueuedBeforeAutomation + 2);
  };

  ruleStanding = {
    ok: false,
    reason: "The automation that made this request was removed. Reject the request.",
  };
  await assert.rejects(approveAutomationRequest, refusedWith("CONFLICT", /was removed/));
  stillPendingAndUnqueued();
  assert.deepEqual(standingRequests.at(-1), {
    automationId: ruleId,
    retryKey: automationKey,
  });

  // The rule stands, but its responsible member lost the action's permission.
  ruleStanding = {
    ok: true,
    responsibleMemberId: editorId,
    permissions: [CONNECTION_READ],
  };
  await assert.rejects(
    approveAutomationRequest,
    refusedWith("FORBIDDEN", /no longer has connection:manage/),
  );
  stillPendingAndUnqueued();

  // The member kept a permission on paper but was demoted to viewer: the
  // action's own rule for who may call it refuses them.
  roles.set(editorId, "viewer");
  ruleStanding = {
    ok: true,
    responsibleMemberId: editorId,
    permissions: [CONNECTION_READ, CONNECTION_MANAGE],
  };
  await assert.rejects(
    approveAutomationRequest,
    refusedWith("FORBIDDEN", /may no longer make this call/),
  );
  stillPendingAndUnqueued();
  roles.set(editorId, "editor");

  // 14. With the rule and its member in good standing, an owner approves the
  //     request: the call is queued once, keyed to the approval.
  const automationResolved = WorkspaceApproval.parse(
    await runtime.execute(
      "workspace.approval.approve",
      { id: automationPending.approvalId, expectedVersion: 1 },
      ownerPrincipal,
      randomUUID(),
    ),
  );
  assert.equal(automationResolved.status, "approved");
  assert.equal(automationResolved.agentId, `automation:${ruleId}`);
  assert.equal(enqueuedCalls.length, enqueuedBeforeAutomation + 3);
  const approvedCall = enqueuedCalls.at(-1)!;
  assert.equal(
    approvedCall.idempotencyKey,
    `approval:${automationPending.approvalId}`,
  );
  assert.equal(approvedCall.approvalId, automationPending.approvalId);
  assert.deepEqual(approvedCall.input, { envelopeId: "env_rule_1" });
});

// Postgres integration tests for workspace_external_links. Run only when DATABASE_URL is set.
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

async function seedMember(
  organizationId: string,
  role: "owner" | "editor" | "viewer",
  permissions: readonly string[],
): Promise<Principal> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(user).values({
    id,
    name: `Link ${role}`,
    email: `${id}@example.test`,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(db, organizationId, id, role);
  return { organizationId, actor: { kind: "user", id }, permissions };
}

test(
  "workspace_external_links supports idempotent upsert, filtering, RBAC, and delete",
  { skip },
  async () => {
    const plugins = new PluginRegistry();
    plugins.register(workspaceManifest);
    const actions = new ActionRegistry(plugins);
    const ports = new PortRegistry(plugins);
    const bus = new InMemoryEventBus();
    workspacePlugin.install({
      configurations: new ConfigurationRegistry(),
      actions,
      attributes: new AttributeRegistry(plugins),
      bus,
      execute: () => Promise.reject(new Error("unused")),
      ports,
    });
    const runtime = new ActionRuntime(db, actions, bus, ports);

    const organizationId = `extlinks-${randomUUID()}`;
    const editor = await seedMember(organizationId, "editor", [
      CONNECTION_READ,
      CONNECTION_MANAGE,
    ]);
    const viewer = await seedMember(organizationId, "viewer", [
      CONNECTION_READ,
      CONNECTION_MANAGE,
    ]);

    const appId = randomUUID();
    const dealId = randomUUID();

    // Viewer cannot upsert
    await assert.rejects(
      () =>
        runtime.execute(
          "workspace.externalLink.upsert",
          {
            module: "crm",
            recordType: "deal",
            recordId: dealId,
            externalAppId: appId,
            externalType: "envelope",
            externalId: "env_1",
            title: "MSA v1",
            status: "Sent",
            badgeTone: "info",
            deepLinkUrl: "https://sign.example.test/envelopes/env_1",
            metadata: { recipients: 2 },
          },
          viewer,
          randomUUID(),
        ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Editor creates link
    const created = WorkspaceExternalLink.parse(
      await runtime.execute(
        "workspace.externalLink.upsert",
        {
          module: "crm",
          recordType: "deal",
          recordId: dealId,
          externalAppId: appId,
          externalType: "envelope",
          externalId: "env_1",
          title: "MSA v1",
          status: "Sent",
          badgeTone: "info",
          deepLinkUrl: "https://sign.example.test/envelopes/env_1",
          metadata: { recipients: 2 },
        },
        editor,
        randomUUID(),
      ),
    );
    assert.equal(created.status, "Sent");
    assert.equal(created.badgeTone, "info");

    // Idempotent upsert via helper updates same row in place
    const updated = await upsertWorkspaceExternalLinkInTx(db, organizationId, {
      module: "crm",
      recordType: "deal",
      recordId: dealId,
      externalAppId: appId,
      externalAppSlug: "documenso",
      externalType: "envelope",
      externalId: "env_1",
      title: "MSA v1",
      status: "Completed",
      badgeTone: "success",
      deepLinkUrl: "https://sign.example.test/envelopes/env_1",
      metadata: { recipients: 2, signed: true },
    });
    assert.equal(updated.id, created.id);
    assert.equal(updated.status, "Completed");
    assert.equal(updated.badgeTone, "success");
    assert.equal(updated.externalAppSlug, "documenso");

    // Viewer can list links filtered by record or externalAppId
    const byRecord = z.array(WorkspaceExternalLink).parse(
      await runtime.execute(
        "workspace.externalLink.list",
        { module: "crm", recordType: "deal", recordId: dealId },
        viewer,
      ),
    );
    assert.equal(byRecord.length, 1);
    assert.equal(byRecord[0]!.id, created.id);

    const byApp = z.array(WorkspaceExternalLink).parse(
      await runtime.execute(
        "workspace.externalLink.list",
        { externalAppId: appId },
        viewer,
      ),
    );
    assert.equal(byApp.length, 1);

    // Viewer cannot delete; editor can delete
    await assert.rejects(
      () =>
        runtime.execute(
          "workspace.externalLink.delete",
          { id: created.id },
          viewer,
          randomUUID(),
        ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    const deleted = WorkspaceExternalLink.parse(
      await runtime.execute(
        "workspace.externalLink.delete",
        { id: created.id },
        editor,
        randomUUID(),
      ),
    );
    assert.equal(deleted.id, created.id);

    await assert.rejects(
      () =>
        runtime.execute(
          "workspace.externalLink.delete",
          { id: created.id },
          editor,
          randomUUID(),
        ),
      (err) => err instanceof ActionError && err.code === "NOT_FOUND",
    );
  },
);
