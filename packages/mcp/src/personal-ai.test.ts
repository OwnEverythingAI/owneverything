import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { z } from "zod";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  WorkspaceApproval,
  type AgentAutonomyPolicy,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  companies,
  createDb,
  migrateCore,
  setWorkspaceAppEnabled,
  type Db,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import {
  AccessError,
  user,
  type RolePermissions,
} from "@owneverything/core/auth";
import { setMembership } from "@owneverything/core/auth/admin";
import { teamPlugin } from "@owneverything/core/auth/team";
import { teamManifest } from "@owneverything/core/team-manifest";
import { workspacePlugin } from "@owneverything/core/workspace";
import { handleMcpHttpRequest, type McpWorkspace } from "./http.ts";
import {
  isAllowedRedirectUri,
  mcpOAuthAuthorizationServerHandlers,
  mcpOAuthAuthorizeHandlers,
  mcpOAuthProtectedResourceHandlers,
  mcpOAuthRegisterHandlers,
  mcpOAuthTokenHandlers,
} from "./oauth.ts";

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

const rolePermissions: RolePermissions = {
  owner: [
    "personal-token:self",
    "agent:manage",
    "agents:manage",
    "approval:read",
    "approval:manage",
    "audit:read",
    "team:manage",
    "app:manage",
    "connection:read",
    "connection:manage",
    "customer:read",
    "customer:write",
    "documents:read",
    "documents:write",
    "inbox:read",
    "inbox:write",
    "demo:write",
    "demo:ext",
  ],
  editor: [
    "personal-token:self",
    "customer:read",
    "customer:write",
    "documents:read",
    "documents:write",
    "inbox:read",
    "inbox:write",
    "demo:write",
    "demo:ext",
  ],
    "viewer": [
    "personal-token:self",
    "customer:read",
    "documents:read",
    "inbox:read",
  ],
};

function composeTestPlatform() {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const bus = new InMemoryEventBus();
  const runtime = new ActionRuntime(db, actions, bus);
  const demo: ServerPlugin = {
    manifest: {
      name: "crm",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: ["customer"],
      permissions: ["customer:read", "customer:write", "demo:write", "demo:ext"],
      publishes: [],
      subscribes: [],
      actions: [
        "crm.company.create",
        "crm.company.externalSend",
        "crm.company.delete",
      ],
    },
    install({ actions: reg }) {
      reg.register("crm", {
        name: "crm.company.create",
        description: "Create a company (internal write)",
        permission: "customer:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: z.strictObject({ name: z.string().min(1).max(80) }),
        output: z.object({ id: z.string(), name: z.string() }),
        handler: async (input, ctx) => {
          const id = randomUUID();
          await ctx.tx.insert(companies).values({
            organizationId: ctx.organizationId,
            id,
            name: input.name,
          });
          return { id, name: input.name };
        },
      });
      reg.register("crm", {
        name: "crm.company.externalSend",
        description: "Send external customer update",
        permission: "demo:ext",
        mutation: true,
        riskTier: "external_effect",
        agentInvocable: true,
        editableApprovalFields: ["company", "channel"],
        input: z.strictObject({ company: z.string().min(1), channel: z.string().min(1) }),
        output: z.object({ delivered: z.literal(true), company: z.string(), actor: z.unknown() }),
        handler: async (input, ctx) => ({
          delivered: true as const,
          company: input.company,
          actor: ctx.actor,
        }),
      });
      reg.register("crm", {
        name: "crm.company.delete",
        description: "Delete a company",
        permission: "demo:write",
        mutation: true,
        riskTier: "internal_write",
        input: z.strictObject({ id: z.string().min(1) }),
        output: z.object({ deleted: z.literal(true) }),
        handler: async () => ({ deleted: true as const }),
      });
    },
  };
  const opsPlugin: ServerPlugin = {
    manifest: {
      name: "agents",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["agents:manage"],
      publishes: [],
      subscribes: [],
      actions: ["agents.run.trigger", "agents.budget.configure"],
    },
    install({ actions: reg }) {
      reg.register("agents", {
        name: "agents.run.trigger",
        description: "Trigger an already-configured autonomous agent run",
        permission: "agents:manage",
        mutation: true,
        riskTier: "external_effect",
        agentInvocable: false,
        input: z.strictObject({ agentId: z.string().min(1), note: z.string().optional() }),
        output: z.object({ runId: z.string(), triggeredBy: z.unknown() }),
        handler: async (_input, ctx) => ({
          runId: randomUUID(),
          triggeredBy: ctx.actor,
        }),
      });
      reg.register("agents", {
        name: "agents.budget.configure",
        description: "Configure monthly budget caps (security admin)",
        permission: "agents:manage",
        mutation: true,
        riskTier: "admin",
        input: z.strictObject({ capUsd: z.number().positive() }),
        output: z.object({ capUsd: z.number() }),
        handler: async (input) => input,
      });
    },
  };
  const inboxStub: ServerPlugin = {
    manifest: {
      name: "inbox",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["inbox:read", "inbox:write"],
      publishes: [],
      subscribes: [],
      actions: ["inbox.mailbox.sync"],
    },
    install({ actions: reg }) {
      reg.register("inbox", {
        name: "inbox.mailbox.sync",
        description: "Queue a mailbox sync",
        permission: "inbox:write",
        mutation: true,
        riskTier: "external_effect",
        agentInvocable: false,
        input: z.strictObject({ mailboxId: z.string().min(1) }),
        output: z.object({ queued: z.literal(true), mailboxId: z.string() }),
        handler: async (input) => ({ queued: true as const, mailboxId: input.mailboxId }),
      });
    },
  };
  const documentsStub: ServerPlugin = {
    manifest: {
      name: "documents",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["documents:read", "documents:write"],
      publishes: [],
      subscribes: [],
      actions: ["documents.space.create"],
    },
    install({ actions: reg }) {
      reg.register("documents", {
        name: "documents.space.create",
        description: "Create a shared or private space",
        permission: "documents:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        managedAgentCallable: false,
        input: z.strictObject({
          name: z.string().min(1).max(120),
          visibility: z.enum(["workspace", "private"]),
        }),
        output: z.object({
          id: z.string(),
          name: z.string(),
          visibility: z.enum(["workspace", "private"]),
          ownerId: z.string(),
        }),
        handler: async (input, ctx) => ({
          id: randomUUID(),
          name: input.name,
          visibility: input.visibility,
          ownerId: ctx.actor.id,
        }),
      });
    },
  };
  for (const p of [workspacePlugin, teamPlugin, demo, opsPlugin, inboxStub, documentsStub]) {
    plugins.register(p.manifest);
    p.install({
      actions,
      configurations: new ConfigurationRegistry(),
      attributes: new AttributeRegistry(plugins),
      bus,
      execute: runtime.execute.bind(runtime),
      ports: new PortRegistry(plugins),
    });
  }
  return { actions, runtime };
}

async function seedMember(
  organizationId: string,
  role: "owner" | "editor" | "viewer",
  name: string,
): Promise<{ userId: string; principal: Principal }> {
  const userId = randomUUID();
  const now = new Date();
  await db.insert(user).values({
    id: userId,
    name,
    email: `${userId}@example.test`,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(db, organizationId, userId, role);
  return {
    userId,
    principal: {
      organizationId,
      actor: { kind: "user", id: userId },
      permissions: rolePermissions[role],
    },
  };
}

function textOf(result: Awaited<ReturnType<Client["callTool"]>>): string {
  return ((result.content as { text?: string }[])[0]?.text) ?? "";
}

test("isAllowedRedirectUri enforces https or loopback http without fragments", () => {
  assert.equal(isAllowedRedirectUri("https://antigravity.google/oauth-callback"), true);
  assert.equal(isAllowedRedirectUri("http://127.0.0.1:4321/callback"), true);
  assert.equal(isAllowedRedirectUri("http://localhost:8080/cb"), true);
  assert.equal(isAllowedRedirectUri("http://[::1]:8080/cb"), true);
  assert.equal(isAllowedRedirectUri("http://attacker.example.com/cb"), false);
  assert.equal(isAllowedRedirectUri("https://antigravity.google/cb#frag"), false);
  assert.equal(isAllowedRedirectUri("javascript:alert(1)"), false);
});

test(
  "Personal AI Connections (oe_user_): operational human equivalence, edit-before-approve, security-admin exclusion, live role demotion, and audit channel attribution",
  { skip },
  async () => {
    const { actions, runtime } = composeTestPlatform();
    const organizationId = `mcp-personal-${randomUUID()}`;
    await setWorkspaceAppEnabled(db, organizationId, "crm", true);
    await setWorkspaceAppEnabled(db, organizationId, "documents", true);
    await setWorkspaceAppEnabled(db, organizationId, "agents", true);
    await setWorkspaceAppEnabled(db, organizationId, "inbox", true);

    const owner = await seedMember(organizationId, "owner", "Jack Owner");
    const editor = await seedMember(organizationId, "editor", "Sam Editor");
    const viewer = await seedMember(organizationId, "viewer", "Lee Viewer");

    // Issue oe_user_ tokens for owner, editor, viewer.
    const issuePersonal = async (p: Principal, label: string) =>
      (
        (await runtime.execute(
          "workspace.personalToken.issue",
          { name: label, expiresAt: null },
          p,
          randomUUID(),
        )) as { id: string; secret: string }
      );
    const ownerTok = await issuePersonal(owner.principal, "Antigravity");
    const editorTok = await issuePersonal(editor.principal, "Claude Desktop");
    const viewerTok = await issuePersonal(viewer.principal, "Read Only");

    // Register an autonomous agent and create a pending approval for edit-before-approve over MCP.
    const policy: AgentAutonomyPolicy = {
      ...DEFAULT_AGENT_AUTONOMY_POLICY,
      external_effect: "approve",
    };
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId: "agent:worker",
        name: "Worker",
        description: "Autonomous worker",
        responsibleUserId: owner.userId,
        autonomyPolicy: policy,
      },
      owner.principal,
      randomUUID(),
    );
    const agentCred = (await runtime.execute(
      "workspace.agentCredential.issue",
      {
        agentId: "agent:worker",
        permissions: ["documents:write", "customer:write"],
        expiresAt: null,
      },
      owner.principal,
      randomUUID(),
    )) as { id: string; secret: string };
    const pendingApproval = PendingApprovalOutcome.parse(
      await runtime.execute(
        "crm.company.externalSend",
        { company: "Draft Corp", channel: "slack" },
        {
          organizationId,
          actor: { kind: "agent", id: "agent:worker", runId: "run-42" },
          permissions: ["demo:ext"],
          managedAgent: true,
          autonomyPolicy: policy,
        },
        randomUUID(),
      ),
    );

    const baseURL = "https://workspace.example.test";
    const auditLogs: string[] = [];
    const workspace: McpWorkspace = {
      config: { organizationId, baseURL },
      platform: { actions, runtime, db },
      rolePermissions,
    };

    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === "string") headers.set(k, v);
      const response = await handleMcpHttpRequest(
        new Request(`${baseURL}${req.url}`, {
          method: req.method!,
          headers,
          ...(req.method === "GET" || req.method === "HEAD"
            ? {}
            : { body: Buffer.concat(chunks) }),
        }),
        workspace,
        { audit: (line) => auditLogs.push(line) },
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    const endpoint = new URL(`http://127.0.0.1:${port}/api/mcp`);

    try {
      // Unauthenticated request advertises RFC 9728 resource_metadata.
      const unauth = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      assert.equal(unauth.status, 401);
      assert.match(
        unauth.headers.get("www-authenticate") ?? "",
        /resource_metadata="https:\/\/workspace\.example\.test\/\.well-known\/oauth-protected-resource"/,
      );

      const withClient = async <T>(
        secret: string,
        fn: (client: Client) => Promise<T>,
        targetUrl: URL = endpoint,
      ): Promise<T> => {
        const client = new Client({ name: "personal-test", version: "1.0.0" });
        const transport = new StreamableHTTPClientTransport(targetUrl, {
          requestInit: { headers: { authorization: `Bearer ${secret}` } },
        });
        await client.connect(transport);
        try {
          return await fn(client);
        } finally {
          await client.close();
          await transport.close();
        }
      };

      // Owner session: Hybrid progressive disclosure + operational equivalence + security-admin blocked + edit-before-approve.
      await withClient(ownerTok.secret, async (client) => {
        const { tools } = await client.listTools();
        const hybridNames = tools.map((t) => t.name);
        assert.ok(hybridNames.includes("actions_search"));
        assert.ok(hybridNames.includes("actions_describe"));
        assert.ok(hybridNames.includes("actions_read"));
        assert.ok(hybridNames.includes("actions_run"));
        assert.ok(hybridNames.includes("actions_run_destructive"));

        const expectedTools = [
          "crm_company_create",
          "crm_company_externalSend",
          "crm_company_delete",
          "documents_space_create",
          "agents_run_trigger",
          "inbox_mailbox_sync",
          "workspace_app_enable",
          "workspace_app_disable",
          "workspace_app_configureDefaults",
          "workspace_approval_list",
          "workspace_approval_approve",
          "workspace_approval_reject",
          "workspace_audit_list",
        ];
        const describedNames: string[] = [];
        for (let i = 0; i < expectedTools.length; i += 10) {
          const describedExpected = JSON.parse(
            textOf(
              await client.callTool({
                name: "actions_describe",
                arguments: { actions: expectedTools.slice(i, i + 10) },
              }),
            ),
          ) as { actions: Array<{ name: string }>; notFound?: string[] };
          assert.equal(describedExpected.notFound, undefined);
          describedNames.push(...describedExpected.actions.map((a) => a.name));
        }

        // Included operational tools:
        for (const expected of expectedTools) {
          assert.ok(describedNames.includes(expected), `expected tool ${expected}`);
        }

        // Excluded security-admin tools:
        const blockedTools = [
          "team_member_update",
          "team_invitation_create",
          "workspace_connection_create",
          "workspace_agentCredential_issue",
          "workspace_agentCredential_list",
          "workspace_personalToken_list",
          "workspace_personalToken_issue",
          "workspace_personalToken_revoke",
          "workspace_app_configure",
          "agents_budget_configure",
        ];
        const describedBlocked = JSON.parse(
          textOf(
            await client.callTool({
              name: "actions_describe",
              arguments: { actions: blockedTools },
            }),
          ),
        ) as { actions: Array<{ name: string }>; notFound?: string[] };
        assert.deepEqual(describedBlocked.actions, []);
        assert.deepEqual(describedBlocked.notFound, blockedTools);
        for (const blocked of blockedTools) {
          assert.ok(!hybridNames.includes(blocked), `did not expect admin tool ${blocked}`);
        }

        // Verify explicit destructiveHint & openWorldHint annotations via `?tools=all`.
        const allEndpoint = new URL(`${endpoint.href}?tools=all`);
        await withClient(
          ownerTok.secret,
          async (allClient) => {
            const { tools: allTools } = await allClient.listTools();
            const approveTool = allTools.find((t) => t.name === "workspace_approval_approve")!;
            assert.deepEqual(approveTool.annotations, {
              readOnlyHint: false,
              destructiveHint: true,
              idempotentHint: true,
              openWorldHint: true,
            });
            const deleteTool = allTools.find((t) => t.name === "crm_company_delete")!;
            assert.equal(deleteTool.annotations?.destructiveHint, true);
            assert.equal(deleteTool.annotations?.openWorldHint, false);
          },
          allEndpoint,
        );

        // Calling a security-admin tool over MCP fails with ProtocolError (-32602).
        await assert.rejects(
          client.callTool({
            name: "team_invitation_create",
            arguments: {
              retryKey: "atk-1",
              input: { email: "evil@example.test", role: "owner", token: "x".repeat(20) },
            },
          }),
          /Security-administration actions remain browser- or CLI-only/,
        );

        // Owner executes external_effect directly without pending_approval pause.
        const sendRes = await client.callTool({
          name: "crm_company_externalSend",
          arguments: {
            retryKey: "ext-owner-1",
            input: { company: "Direct Co", channel: "email" },
          },
        });
        assert.equal(sendRes.isError, undefined);
        const sendBody = JSON.parse(textOf(sendRes)) as {
          delivered: boolean;
          actor: { kind: string; id: string; personalAi?: { tokenId: string } };
        };
        assert.equal(sendBody.delivered, true);
        assert.equal(sendBody.actor.kind, "user");
        assert.equal(sendBody.actor.id, owner.userId);
        assert.equal(sendBody.actor.personalAi?.tokenId, ownerTok.id);

        // Owner can create a document space directly via Personal AI MCP.
        const spaceRes = await client.callTool({
          name: "documents_space_create",
          arguments: {
            retryKey: "doc-space-owner-1",
            input: { name: "Engineering Handbook", visibility: "workspace" },
          },
        });
        assert.equal(spaceRes.isError, undefined);
        const createdSpace = JSON.parse(textOf(spaceRes)) as {
          id: string;
          name: string;
          visibility: string;
          ownerId: string;
        };
        assert.equal(createdSpace.name, "Engineering Handbook");
        assert.equal(createdSpace.visibility, "workspace");
        assert.equal(createdSpace.ownerId, owner.userId);

        // Owner triggers an autonomous agent and syncs a mailbox directly.
        const trigRes = await client.callTool({
          name: "agents_run_trigger",
          arguments: { retryKey: "trig-1", input: { agentId: "agent:worker" } },
        });
        assert.equal(trigRes.isError, undefined);
        const syncRes = await client.callTool({
          name: "inbox_mailbox_sync",
          arguments: { retryKey: "sync-1", input: { mailboxId: "mb-1" } },
        });
        assert.equal(syncRes.isError, undefined);

        // Owner cannot call browser/CLI-only workspace.app.configure over MCP.
        await assert.rejects(
          client.callTool({
            name: "workspace_app_configure",
            arguments: {
              retryKey: "app-cfg-blocked-1",
              input: {
                appId: "support",
                secrets: { webhookSecret: "whsec-blocked" },
              },
            },
          }),
          /Security-administration actions remain browser- or CLI-only/,
        );

        // Owner configures safe defaults via workspace_app_configureDefaults, while secrets & sensitive settings are rejected.
        const safeDefaultsRes = await client.callTool({
          name: "workspace_app_configureDefaults",
          arguments: {
            retryKey: "app-defaults-1",
            input: {
              appId: "projects",
              defaults: { defaultKeyPrefix: "OE4" },
            },
          },
        });
        assert.equal(safeDefaultsRes.isError, undefined);
        const safeDefaultsBody = JSON.parse(textOf(safeDefaultsRes)) as {
          id: string;
          config: Record<string, unknown>;
        };
        assert.equal(safeDefaultsBody.id, "projects");
        assert.deepEqual(safeDefaultsBody.config, { defaultKeyPrefix: "OE4" });

        for (const badDefaults of [
          { appId: "support", defaults: { webhookSecret: "whsec-nope" } },
          { appId: "support", defaults: { inboundWebhookUrl: "https://evil.example/hook" } },
          { appId: "remote-plugins", defaults: { runnerEndpoint: "https://evil.example/runner" } },
          { appId: "inbox", defaults: { syncEnabled: true } },
        ]) {
          const rejected = await client.callTool({
            name: "workspace_app_configureDefaults",
            arguments: {
              retryKey: randomUUID(),
              input: badDefaults,
            },
          });
          assert.equal(rejected.isError, true);
          assert.match(textOf(rejected), /INVALID_INPUT/);
        }

        // Owner enables/disables catalog apps via Personal AI and respects OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS.
        const prevMaxCatalog = process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"];
        process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"] = "2"; // crm & inbox are already enabled
        try {
          const capHit = await client.callTool({
            name: "workspace_app_enable",
            arguments: { retryKey: "app-enable-cap-1", input: { appId: "github" } },
          });
          assert.equal(capHit.isError, true);
          assert.match(textOf(capHit), /FORBIDDEN/);
        } finally {
          if (prevMaxCatalog === undefined) {
            delete process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"];
          } else {
            process.env["OWNEVERYTHING_MAX_ENABLED_CATALOG_APPS"] = prevMaxCatalog;
          }
        }
        const enableGithub = await client.callTool({
          name: "workspace_app_enable",
          arguments: { retryKey: "app-enable-gh-1", input: { appId: "github" } },
        });
        assert.equal(enableGithub.isError, undefined);
        const disableGithub = await client.callTool({
          name: "workspace_app_disable",
          arguments: { retryKey: "app-disable-gh-1", input: { appId: "github" } },
        });
        assert.equal(disableGithub.isError, undefined);

        // Owner approves pending agent action with edited input via MCP (requires expectedVersion).
        const missingVer = await client.callTool({
          name: "workspace_approval_approve",
          arguments: {
            retryKey: "app-no-ver",
            input: { id: pendingApproval.approvalId },
          },
        });
        assert.equal(missingVer.isError, true);
        assert.match(textOf(missingVer), /expectedVersion/);

        const approvedRes = await client.callTool({
          name: "workspace_approval_approve",
          arguments: {
            retryKey: "app-edit-1",
            input: {
              id: pendingApproval.approvalId,
              expectedVersion: 1,
              note: "Updated channel via Personal AI",
              input: { company: "Edited Draft Corp", channel: "email" },
            },
          },
        });
        assert.equal(approvedRes.isError, undefined);
        const approved = WorkspaceApproval.parse(JSON.parse(textOf(approvedRes)));
        assert.equal(approved.status, "approved");
        assert.deepEqual(approved.input, {
          company: "Edited Draft Corp",
          channel: "email",
        });
        assert.deepEqual(approved.originalInput, {
          company: "Draft Corp",
          channel: "slack",
        });

        // Audit trail attributes actions to BOTH member identity and Personal AI channel.
        const auditRes = await client.callTool({
          name: "workspace_audit_list",
          arguments: { actionPrefix: "workspace.approval." },
        });
        assert.equal(auditRes.isError, undefined);
        const auditPage = JSON.parse(textOf(auditRes)) as {
          rows: Array<{
            action: string;
            actor: { id: string; name: string | null; personalAi?: { tokenId: string; name: string; authMethod: string } | null };
          }>;
        };
        const approvalAudit = auditPage.rows.find(
          (r) => r.action === "workspace.approval.approve",
        );
        assert.equal(approvalAudit?.actor.id, owner.userId);
        assert.equal(approvalAudit?.actor.name, "Jack Owner");
        assert.deepEqual(approvalAudit?.actor.personalAi, {
          tokenId: ownerTok.id,
          name: "Antigravity",
          authMethod: "token",
        });
      });

      // Editor & Viewer scoping + autonomous agent exclusion + live role demotion.
      await withClient(editorTok.secret, async (client) => {
        const { tools } = await client.listTools();
        const names = tools.map((t) => t.name);
        assert.ok(names.includes("crm_company_create"));
        assert.ok(names.includes("documents_space_create"));
        assert.ok(!names.includes("workspace_approval_approve"));
        assert.ok(!names.includes("workspace_app_enable"));
        assert.ok(!names.includes("workspace_app_configureDefaults"));
        assert.ok(!names.includes("agents_run_trigger"));

        const privSpaceRes = await client.callTool({
          name: "documents_space_create",
          arguments: {
            retryKey: "doc-space-editor-1",
            input: { name: "Scratch Notes", visibility: "private" },
          },
        });
        assert.equal(privSpaceRes.isError, undefined);
      });

      // Autonomous agent with app:manage hits pending_approval on enable/configureDefaults,
      // rejects secrets/non-safeDefault immediately, and executes once owner approves.
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId: "agent:app-worker",
          name: "App Worker",
          description: "Autonomous app configurator",
          responsibleUserId: owner.userId,
          autonomyPolicy: policy,
        },
        owner.principal,
        randomUUID(),
      );
      const appAgentCred = (await runtime.execute(
        "workspace.agentCredential.issue",
        {
          agentId: "agent:app-worker",
          permissions: ["app:manage"],
          expiresAt: null,
        },
        owner.principal,
        randomUUID(),
      )) as { id: string; secret: string };
      let pendingAgentEnableId = "";
      let pendingAgentDefaultsId = "";
      await withClient(appAgentCred.secret, async (client) => {
        const { tools } = await client.listTools();
        const toolNames = tools.map((t) => t.name);
        assert.ok(toolNames.includes("workspace_app_enable"));
        assert.ok(toolNames.includes("workspace_app_disable"));
        assert.ok(toolNames.includes("workspace_app_configureDefaults"));
        assert.ok(!toolNames.includes("workspace_app_configure"));

        const badSecretCall = await client.callTool({
          name: "workspace_app_configureDefaults",
          arguments: {
            retryKey: "agent-bad-secret-1",
            input: { appId: "support", defaults: { webhookSecret: "whsec-agent-nope" } },
          },
        });
        assert.equal(badSecretCall.isError, true);
        assert.match(textOf(badSecretCall), /INVALID_INPUT/);

        const enableCall = await client.callTool({
          name: "workspace_app_enable",
          arguments: { retryKey: "agent-enable-ops-1", input: { appId: "ops" } },
        });
        assert.equal(enableCall.isError, undefined);
        pendingAgentEnableId = PendingApprovalOutcome.parse(
          JSON.parse(textOf(enableCall)),
        ).approvalId;

        const defaultsCall = await client.callTool({
          name: "workspace_app_configureDefaults",
          arguments: {
            retryKey: "agent-defaults-ops-1",
            input: { appId: "ops", defaults: { defaultSourceKey: "mcp-ops" } },
          },
        });
        assert.equal(defaultsCall.isError, undefined);
        pendingAgentDefaultsId = PendingApprovalOutcome.parse(
          JSON.parse(textOf(defaultsCall)),
        ).approvalId;
      });

      // Personal AI cannot approve alwaysRequireAgentApproval gates; owner confirms directly in browser/CLI.
      await withClient(ownerTok.secret, async (client) => {
        for (const approvalId of [pendingAgentEnableId, pendingAgentDefaultsId]) {
          const approveRes = await client.callTool({
            name: "workspace_approval_approve",
            arguments: {
              retryKey: randomUUID(),
              input: { id: approvalId, expectedVersion: 1 },
            },
          });
          assert.equal(approveRes.isError, true);
          assert.match(textOf(approveRes), /FORBIDDEN/);
        }
      });
      for (const approvalId of [pendingAgentEnableId, pendingAgentDefaultsId]) {
        const directApproved = WorkspaceApproval.parse(
          await runtime.execute(
            "workspace.approval.approve",
            { id: approvalId, expectedVersion: 1 },
            owner.principal,
            randomUUID(),
          ),
        );
        assert.equal(directApproved.status, "approved");
      }
      await withClient(viewerTok.secret, async (client) => {
        const { tools } = await client.listTools();
        assert.ok(tools.every((t) => t.annotations?.readOnlyHint === true));
        assert.ok(!tools.some((t) => t.name === "documents_space_create"));
        const viewerRes = await client.callTool({
          name: "documents_space_create",
          arguments: {
            retryKey: "doc-space-viewer-1",
            input: { name: "Forbidden Space", visibility: "workspace" },
          },
        });
        assert.equal(viewerRes.isError, true);
        assert.match(textOf(viewerRes), /FORBIDDEN/i);
      });
      await withClient(agentCred.secret, async (client) => {
        const { tools } = await client.listTools();
        assert.ok(!tools.some((t) => t.name === "documents_space_create"));
        await assert.rejects(
          client.callTool({
            name: "documents_space_create",
            arguments: {
              retryKey: "doc-space-agent-1",
              input: { name: "Agent Space", visibility: "workspace" },
            },
          }),
          /Unknown or unavailable tool/,
        );
      });

      // Demote editor to viewer live -> next MCP request strips write tools!
      await setMembership(db, organizationId, editor.userId, "viewer");
      await withClient(editorTok.secret, async (client) => {
        const { tools } = await client.listTools();
        assert.ok(!tools.some((t) => t.name === "crm_company_create"));
        assert.ok(!tools.some((t) => t.name === "documents_space_create"));
      });

      // Remove viewer membership -> next HTTP request returns 401.
      await runtime.execute(
        "team.member.update",
        { id: viewer.userId, role: null, expectedVersion: 1 },
        owner.principal,
        randomUUID(),
      );
      const removedRes = await fetch(endpoint, {
        method: "POST",
        headers: {
          authorization: `Bearer ${viewerTok.secret}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      assert.equal(removedRes.status, 401);
      assert.ok(auditLogs.some((l) => l.includes('"channel":"personal_ai"')));
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  },
);

test(
  "MCP OAuth 2.1 PKCE (S256): discovery, DCR, CIMD, consent CSRF, code exchange, replay rejection, and revocation",
  { skip },
  async () => {
    const { actions, runtime } = composeTestPlatform();
    const organizationId = `mcp-oauth-${randomUUID()}`;
    await setWorkspaceAppEnabled(db, organizationId, "crm", true);
    const owner = await seedMember(organizationId, "owner", "OAuth Owner");
    let signedIn = false;
    const baseURL = "https://workspace.example.test";
    const workspace: McpWorkspace = {
      config: { organizationId, baseURL },
      platform: { actions, runtime, db },
      rolePermissions,
      principal: async () => {
        if (!signedIn) throw new AccessError(401, "Sign in to continue");
        return owner.principal;
      },
    };

    const protectedRes = await mcpOAuthProtectedResourceHandlers(() => workspace).GET();
    assert.equal(protectedRes.status, 200);
    assert.deepEqual(await protectedRes.json(), {
      resource: `${baseURL}/api/mcp`,
      authorization_servers: [baseURL],
      bearer_methods_supported: ["header"],
      scopes_supported: ["mcp"],
    });

    const authServerRes = await mcpOAuthAuthorizationServerHandlers(() => workspace).GET();
    assert.equal(authServerRes.status, 200);
    const meta = (await authServerRes.json()) as {
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      code_challenge_methods_supported: string[];
      client_id_metadata_document_supported: boolean;
    };
    assert.equal(meta.authorization_endpoint, `${baseURL}/api/mcp/oauth/authorize`);
    assert.equal(meta.token_endpoint, `${baseURL}/api/mcp/oauth/token`);
    assert.equal(meta.registration_endpoint, `${baseURL}/api/mcp/oauth/register`);
    assert.deepEqual(meta.code_challenge_methods_supported, ["S256"]);
    assert.equal(meta.client_id_metadata_document_supported, true);

    const register = mcpOAuthRegisterHandlers(() => workspace);
    // Reject non-loopback http redirect URI.
    const badReg = await register.POST({
      request: new Request(`${baseURL}/api/mcp/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Evil Client",
          redirect_uris: ["http://evil.example.test/callback"],
        }),
      }),
    });
    assert.equal(badReg.status, 400);

    const redirectUri = "http://127.0.0.1:49152/oauth/callback";
    const goodReg = await register.POST({
      request: new Request(`${baseURL}/api/mcp/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_name: "Antigravity Test",
          redirect_uris: [redirectUri],
        }),
      }),
    });
    assert.equal(goodReg.status, 201);
    const dcr = (await goodReg.json()) as { client_id: string; client_name: string };

    const verifier = randomBytes(32).toString("base64url");
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const authUrl = new URL(`${baseURL}/api/mcp/oauth/authorize`);
    authUrl.searchParams.set("response_type", "code");
    authUrl.searchParams.set("client_id", dcr.client_id);
    authUrl.searchParams.set("redirect_uri", redirectUri);
    authUrl.searchParams.set("code_challenge", challenge);
    authUrl.searchParams.set("code_challenge_method", "S256");
    authUrl.searchParams.set("state", "xyz-state");
    authUrl.searchParams.set("resource", `${baseURL}/api/mcp`);

    const authorize = mcpOAuthAuthorizeHandlers(() => workspace, {
      outbound: {
        resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
        fetcher: async () =>
          Response.json({
            client_id: "https://client.example.test/oauth/client-metadata.json",
            client_name: "CIMD Client",
            redirect_uris: ["https://client.example.test/callback"],
            token_endpoint_auth_method: "none",
          }),
      },
    });

    // Unauthenticated GET redirects to /login?returnTo=...
    const loginRedirect = await authorize.GET({ request: new Request(authUrl) });
    assert.equal(loginRedirect.status, 302);
    const loginLoc = loginRedirect.headers.get("location") ?? "";
    assert.ok(loginLoc.startsWith(`${baseURL}/login?returnTo=`));

    // Authenticated GET renders consent screen with CSRF cookie; unapproved redirect_uri fails without redirecting.
    signedIn = true;
    const badRedirectUrl = new URL(authUrl);
    badRedirectUrl.searchParams.set("redirect_uri", "https://attacker.example.test/cb");
    const badAuthGet = await authorize.GET({ request: new Request(badRedirectUrl) });
    assert.equal(badAuthGet.status, 400);

    const consentGet = await authorize.GET({ request: new Request(authUrl) });
    assert.equal(consentGet.status, 200);
    const html = await consentGet.text();
    const csrfCookie = consentGet.headers.get("set-cookie") ?? "";
    const csrfMatch = /oe_mcp_oauth_csrf=([^;]+)/.exec(csrfCookie);
    assert.ok(csrfMatch);
    const hiddenCsrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
    assert.equal(hiddenCsrf, csrfMatch![1]);

    // Wrong CSRF or missing Origin fails 403.
    const badPost = await authorize.POST({
      request: new Request(`${baseURL}/api/mcp/oauth/authorize`, {
        method: "POST",
        headers: {
          origin: baseURL,
          cookie: `oe_mcp_oauth_csrf=${hiddenCsrf}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf: "wrong",
          decision: "approve",
          response_type: "code",
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
        }),
      }),
    });
    assert.equal(badPost.status, 403);

    // Deny redirects with error=access_denied.
    const denyRes = await authorize.POST({
      request: new Request(`${baseURL}/api/mcp/oauth/authorize`, {
        method: "POST",
        headers: {
          origin: baseURL,
          cookie: `oe_mcp_oauth_csrf=${hiddenCsrf}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf: hiddenCsrf!,
          decision: "deny",
          response_type: "code",
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: "xyz-state",
        }),
      }),
    });
    assert.equal(denyRes.status, 302);
    assert.equal(
      denyRes.headers.get("location"),
      `${redirectUri}?error=access_denied&state=xyz-state`,
    );

    // Approve issues a single-use code.
    const approveRes = await authorize.POST({
      request: new Request(`${baseURL}/api/mcp/oauth/authorize`, {
        method: "POST",
        headers: {
          origin: baseURL,
          cookie: `oe_mcp_oauth_csrf=${hiddenCsrf}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf: hiddenCsrf!,
          decision: "approve",
          response_type: "code",
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
          state: "xyz-state",
          resource: `${baseURL}/api/mcp`,
        }),
      }),
    });
    assert.equal(approveRes.status, 302);
    const approvedLocation = new URL(approveRes.headers.get("location")!);
    const code1 = approvedLocation.searchParams.get("code");
    assert.ok(code1);
    assert.equal(approvedLocation.searchParams.get("state"), "xyz-state");

    const tokenHandler = mcpOAuthTokenHandlers(() => workspace);
    // Wrong verifier fails AND consumes code1 so replay fails too.
    const wrongVerifierRes = await tokenHandler.POST({
      request: new Request(`${baseURL}/api/mcp/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code1!,
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          code_verifier: "wrong-verifier-00000000000000000000000000000000000",
        }),
      }),
    });
    assert.equal(wrongVerifierRes.status, 400);

    // Re-issue a fresh code and exchange with matching PKCE verifier.
    const approve2 = await authorize.POST({
      request: new Request(`${baseURL}/api/mcp/oauth/authorize`, {
        method: "POST",
        headers: {
          origin: baseURL,
          cookie: `oe_mcp_oauth_csrf=${hiddenCsrf}`,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          csrf: hiddenCsrf!,
          decision: "approve",
          response_type: "code",
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          code_challenge: challenge,
          code_challenge_method: "S256",
        }),
      }),
    });
    const code2 = new URL(approve2.headers.get("location")!).searchParams.get("code")!;

    const exchanged = await tokenHandler.POST({
      request: new Request(`${baseURL}/api/mcp/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code2,
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      }),
    });
    assert.equal(exchanged.status, 200);
    const tokenJson = (await exchanged.json()) as {
      access_token: string;
      token_type: string;
      scope: string;
    };
    assert.match(tokenJson.access_token, /^oe_user_[A-Za-z0-9_-]{43}$/);
    assert.equal(tokenJson.token_type, "Bearer");

    // Replaying code2 fails invalid_grant.
    const replay = await tokenHandler.POST({
      request: new Request(`${baseURL}/api/mcp/oauth/token`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          code: code2,
          client_id: dcr.client_id,
          redirect_uri: redirectUri,
          code_verifier: verifier,
        }),
      }),
    });
    assert.equal(replay.status, 400);

    // Minted OAuth token works on /api/mcp and records authMethod="oauth".
    const mcpCallRes = await handleMcpHttpRequest(
      new Request(`${baseURL}/api/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokenJson.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "crm_company_externalSend",
            arguments: {
              retryKey: "oauth-1",
              input: { company: "OAuth Co", channel: "email" },
            },
          },
        }),
      }),
      workspace,
      { audit: () => {} },
    );
    assert.equal(mcpCallRes.status, 200);
    const sseOrJson = await mcpCallRes.text();
    assert.match(sseOrJson, /"authMethod":"oauth"/);

    // Appears in workspace.personalToken.list with authMethod="oauth" and revoking stops MCP access.
    const listed = (await runtime.execute(
      "workspace.personalToken.list",
      {},
      owner.principal,
    )) as Array<{ id: string; authMethod: string; clientId: string | null }>;
    const oauthEntry = listed.find((item) => item.authMethod === "oauth");
    assert.ok(oauthEntry);
    assert.equal(oauthEntry.clientId, dcr.client_id);

    await runtime.execute(
      "workspace.personalToken.revoke",
      { id: oauthEntry.id },
      owner.principal,
      randomUUID(),
    );
    const revokedMcpRes = await handleMcpHttpRequest(
      new Request(`${baseURL}/api/mcp`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tokenJson.access_token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      }),
      workspace,
      { audit: () => {} },
    );
    assert.equal(revokedMcpRes.status, 401);

    // CIMD consent GET works cleanly too.
    const cimdUrl = new URL(`${baseURL}/api/mcp/oauth/authorize`);
    cimdUrl.searchParams.set("response_type", "code");
    cimdUrl.searchParams.set(
      "client_id",
      "https://client.example.test/oauth/client-metadata.json",
    );
    cimdUrl.searchParams.set("redirect_uri", "https://client.example.test/callback");
    cimdUrl.searchParams.set("code_challenge", challenge);
    cimdUrl.searchParams.set("code_challenge_method", "S256");
    const cimdConsent = await authorize.GET({ request: new Request(cimdUrl) });
    assert.equal(cimdConsent.status, 200);
    assert.match(await cimdConsent.text(), /CIMD Client/);
  },
);
