import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq, inArray } from "drizzle-orm";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { z } from "zod";
import {
  AgentConnection,
  AgentIdentity,
  AgentProfile,
  AgentRoleTemplate,
  AgentRun,
  AppId,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  InboxResult,
  InboxThread,
  InboxProviderPort,
  PLUGIN_API_VERSION,
  WorkspaceApprovalPage,
  type InboxProvider,
} from "@owneverything/contracts";
import {
  ActionError,
  actionFailures,
  actionReceipts,
  authenticateRunCredential,
  coreSchema,
  listEnabledAppIds,
  retryKeyHash,
  setWorkspaceAppEnabled,
  workspaceNotifications,
  type ServerPlugin,
} from "@owneverything/core";
import { corePlugins } from "@owneverything/host/server";
import { handleMcpHttpRequest, type McpWorkspace } from "@owneverything/mcp";
import { createAgentsServerPlugin } from "@owneverything/mod-agents/server";
import {
  ollamaManagedAgentProviderPlugin,
  openAICompatibleManagedAgentProviderPlugin,
} from "@owneverything/mod-agents/providers";
import {
  runAgentHeartbeatsOnce,
  runAgentRunOnce,
  runManagedAgentOnce,
} from "@owneverything/mod-agents/worker";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as documents } from "@owneverything/mod-documents/server";
import { serverPlugin as github } from "@owneverything/mod-github/server";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import { createMemoryServerPlugin } from "@owneverything/mod-memory/server";
import { serverPlugin as messaging } from "@owneverything/mod-messaging/server";
import { serverPlugin as ops } from "@owneverything/mod-ops/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import {
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import {
  ClaimedRunResult,
  resolveRunActionsAndPermissions,
} from "../../../../modules/agents/src/runs.ts";
import {
  actionWindows,
  profiles,
  runs,
} from "../../../../modules/agents/src/schema.ts";
import { AGENT_ROLE_TEMPLATES } from "../../../../modules/agents/src/templates.ts";
import { rolePermissions } from "./role-permissions.ts";

const { skip } = skipWithoutDatabase();
const encKey = randomBytes(32).toString("base64");

async function startMcpHttpServer(
  getWorkspace: () => McpWorkspace | null,
): Promise<{ endpoint: URL; close: () => Promise<void> }> {
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (typeof v === "string") headers.set(k, v);
    }
    const response = await handleMcpHttpRequest(
      new Request(`http://127.0.0.1${req.url}`, {
        method: req.method!,
        headers,
        ...(req.method === "GET" || req.method === "HEAD"
          ? {}
          : { body: Buffer.concat(chunks) }),
      }),
      getWorkspace(),
      { audit: () => {} },
    );
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as { port: number };
  return {
    endpoint: new URL(`http://127.0.0.1:${addr.port}/api/mcp`),
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

test(
  "keyless Ollama + worker loops run without OWNEVERYTHING_AGENT_ENCRYPTION_KEY",
  { skip },
  async () => {
    const f = await createTestPlatform({
      plugins: [
        ...corePlugins,
        projects,
        createAgentsServerPlugin({
          rolePermissions,
          fetcher: async (url, init) => {
            if (String(url).includes("/models")) {
              return Response.json({ id: "llama3.2" });
            }
            const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
            assert.equal(body["model"], "llama3.2");
            return Response.json({
              choices: [{ message: { content: "Keyless Ollama completed task." } }],
              usage: { prompt_tokens: 15, completion_tokens: 5 },
            });
          },
        }),
        ollamaManagedAgentProviderPlugin(async () =>
          Response.json({ id: "llama3.2" }),
        ),
        openAICompatibleManagedAgentProviderPlugin(),
      ],
    });
    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);

      const conn = AgentConnection.parse(
        await asOwner("agents.connection.save", {
          id: null,
          expectedVersion: null,
          name: "Local Ollama",
          provider: "ollama",
          baseUrl: "http://127.0.0.1:11434/v1",
          models: [
            {
              id: "llama3.2",
              inputMicroUsdPerMillion: 0,
              outputMicroUsdPerMillion: 0,
            },
          ],
        }),
      );
      assert.equal(conn.provider, "ollama");
      assert.equal(conn.baseUrl, "http://127.0.0.1:11434/v1");

      await asOwner("agents.connection.validate", {
        id: conn.id,
        expectedVersion: conn.version,
      });
      assert.equal(await runManagedAgentOnce(f.platform, f.organizationId), true);

      const statuses = await f.platform.workers.inspect(f.organizationId);
      const runsLoop = statuses.find((s) => s.id === "agent-runs");
      const hbLoop = statuses.find((s) => s.id === "agent-heartbeats");
      assert.equal(runsLoop?.ready, true);
      assert.equal(hbLoop?.ready, true);

      await asOwner("workspace.agent.register", {
        agentId: "agent:ollama-local",
        name: "Ollama Helper",
        responsibleUserId: owner.userId,
      });
      await asOwner("agents.profile.save", {
        agentId: "agent:ollama-local",
        runnerKind: "builtin",
        connectionId: conn.id,
        model: "llama3.2",
        systemInstructions: "Summarize tasks.",
      });
      const triggered = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId: "agent:ollama-local",
          triggerKind: "manual",
          promptContext: "Say hello",
        }),
      );
      assert.equal(triggered.status, "queued");
      const loopResults = await f.platform.workers.runOnce(f.organizationId);
      assert.ok(
        loopResults.some((r) => r.id === "agent-runs" && r.status === "ran"),
      );
      const completed = AgentRun.parse(
        await asOwner("agents.run.get", { runId: triggered.id }),
      );
      assert.equal(completed.status, "completed");
      assert.equal(completed.summary, "Keyless Ollama completed task.");
    } finally {
      await f.close();
    }
  },
);

test(
  "role templates instantiate, write grants + projects.task.update enforce scoping, and builtin runner handles tools + pending_approval + 100% monthly cap auto-pause",
  { skip },
  async () => {
    let llmTurn = 0;
    let currentProjectId = "";
    let currentTaskId = "";
    let currentDraftId = "";
    let currentDraftVersion = 1;

    const inboxAdapterPlugin: ServerPlugin = {
      manifest: {
        name: "test-mail",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [InboxProviderPort.key],
      },
      install({ ports }) {
        const provider: InboxProvider = {
          sync: async () => ({
            reset: false,
            cursor: {
              phase: "history",
              historyId: "1",
              pageToken: null,
              baseline: null,
            },
            complete: true,
            deletedIds: [],
            messages: [],
          }),
          send: async () => ({ id: "sent-1" }),
        };
        ports.provide("test-mail", InboxProviderPort, provider);
      },
    };

    const f = await createTestPlatform({
      plugins: [
        ...corePlugins,
        crm,
        projects,
        support,
        documents,
        messaging,
        createMemoryServerPlugin({ rolePermissions }),
        createInboxServerPlugin({
          rolePermissions,
          encryptionKey: Buffer.alloc(32, 7).toString("base64"),
          googleClientId: "client",
          callbackUrl: "https://workspace.test/api/inbox/google/callback",
        }),
        inboxAdapterPlugin,
        createAgentsServerPlugin({
          encryptionKey: encKey,
          rolePermissions,
          fetcher: async () => {
            llmTurn++;
            if (llmTurn === 1) {
              return Response.json({
                content: [
                  {
                    type: "tool_use",
                    id: "t1",
                    name: "projects__task__update",
                    input: {
                      id: currentTaskId,
                      expectedVersion: 1,
                      status: "in_progress",
                    },
                  },
                  {
                    type: "tool_use",
                    id: "t2",
                    name: "inbox__reply__approve",
                    input: {
                      id: currentDraftId,
                      expectedVersion: currentDraftVersion,
                    },
                  },
                ],
                usage: { input_tokens: 1000, output_tokens: 500 },
              });
            }
            return Response.json({
              content: [
                {
                  type: "text",
                  text: "Updated task and queued external reply for approval.",
                },
              ],
              usage: { input_tokens: 500, output_tokens: 500 },
            });
          },
        }),
      ],
    });

    try {
      await enableApps(f.platform, f.organizationId, [
        "crm",
        "support",
        "messaging",
        "inbox",
      ]);
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);

      const templates = z
        .array(AgentRoleTemplate)
        .parse(await asOwner("agents.template.list", {}));
      assert.deepEqual(
        templates.map((t) => t.id).sort(),
        [
          "engineering-pm",
          "onboarding-coordinator",
          "sales-crm-assistant",
          "support-triager",
        ],
      );

      // Instantiate all 4 templates
      for (const tpl of templates) {
        const res = z
          .object({ identity: AgentIdentity, profile: AgentProfile })
          .parse(
            await asOwner("agents.template.instantiate", {
              templateId: tpl.id,
              responsibleUserId: owner.userId,
            }),
          );
        assert.equal(res.profile.roleTemplateId, tpl.id);
      }

      // Create workspace resources & verify write vs propose grant enforcement
      const project = z
        .object({ id: z.string() })
        .parse(await asOwner("projects.project.create", { name: "Eng Core" }));
      currentProjectId = project.id;
      const task = z
        .object({ id: z.string(), version: z.number() })
        .parse(
          await asOwner("projects.task.create", {
            projectId: project.id,
            title: "Verify task update",
          }),
        );
      currentTaskId = task.id;

      // Setup mailbox + inbound thread for external_effect approval test
      const mailbox = InboxResult.parse(
        await asOwner("inbox.mailbox.create", { name: "Support Desk" }),
      );
      const oauthStart = (await asOwner("inbox.oauth.start", {
        id: mailbox.id,
        expectedVersion: 1,
      })) as { url: string };
      const stateId = new URL(oauthStart.url).searchParams.get("state")!;
      await asOwner("inbox.oauth.consume", { id: stateId });
      await call(
        f.platform,
        servicePrincipal(f.organizationId, ["inbox:run"], "inbox.oauth"),
      )("inbox.oauth.complete", {
        id: stateId,
        email: "desk@example.test",
        refreshToken: "refresh-secret",
      });
      const asInboxWorker = call(
        f.platform,
        servicePrincipal(f.organizationId, ["inbox:run"], "inbox.worker"),
      );
      const claimRes = (await asInboxWorker("inbox.worker.claim", {})) as {
        claim: {
          id: string;
          leaseToken: string;
          credentialVersion: number;
          replyId: string | null;
        };
      };
      await asInboxWorker("inbox.worker.sync", {
        ...claimRes.claim,
        page: {
          reset: false,
          cursor: {
            phase: "history",
            historyId: "1",
            pageToken: null,
            baseline: null,
          },
          complete: true,
          deletedIds: [],
          messages: [
            {
              id: "msg-1",
              threadId: "thr-1",
              internetMessageId: "<m1@example.test>",
              from: "cust@example.test",
              to: "desk@example.test",
              subject: "Help needed",
              text: "Please help",
              sentAt: new Date().toISOString(),
              outbound: false,
              hasAttachments: false,
            },
          ],
        },
      });
      const [thread] = (
        (await asOwner("inbox.thread.list", { mailboxId: mailbox.id })) as unknown[]
      ).map((r) => InboxThread.parse(r));
      assert.ok(thread);
      const draft = InboxResult.parse(
        await asOwner("inbox.reply.save", {
          threadId: thread.id,
          to: "cust@example.test",
          body: "Draft response for review",
        }),
      );
      currentDraftId = draft.id;
      currentDraftVersion = draft.version;

      // Configure connection & budget cap on engineering-pm
      const conn = AgentConnection.parse(
        await asOwner("agents.connection.save", {
          id: null,
          expectedVersion: null,
          name: "Anthropic Main",
          provider: "anthropic",
          apiKey: "sk-ant-test-key-0001",
          models: [
            {
              id: "claude-sonnet-4-6",
              inputMicroUsdPerMillion: 1_000_000,
              outputMicroUsdPerMillion: 1_000_000,
            },
          ],
        }),
      );

      // Grant write on project to engineering-pm, and propose-only to onboarding-coordinator
      const pmIdentity = AgentIdentity.parse(
        await asOwner("workspace.agent.get", {
          agentId: "agent:engineering-pm",
        }),
      );
      await asOwner("workspace.agent.setGrants", {
        agentId: "agent:engineering-pm",
        expectedVersion: pmIdentity.version,
        grants: {
          projects: [{ id: currentProjectId, access: "write" }],
        },
      });
      const onbIdentity = AgentIdentity.parse(
        await asOwner("workspace.agent.get", {
          agentId: "agent:onboarding-coordinator",
        }),
      );
      await asOwner("workspace.agent.setGrants", {
        agentId: "agent:onboarding-coordinator",
        expectedVersion: onbIdentity.version,
        grants: {
          projects: [{ id: currentProjectId, access: "propose" }],
        },
      });
      // Propose-only agent is blocked from projects.task.update
      await expectActionError(
        call(f.platform, {
          organizationId: f.organizationId,
          actor: { kind: "agent", id: "agent:onboarding-coordinator" },
          permissions: ["project:read", "project:write"],
          managedAgent: true,
        })(
          "projects.task.update",
          { id: currentTaskId, expectedVersion: 1, status: "done" },
          randomUUID(),
        ),
        "FORBIDDEN",
      );

      // Configure engineering-pm with monthly cap 7000: reservation (5096) fits, settlement (2500) completes, then a 2nd run hits cap/auto-pause
      const pmProfile = AgentProfile.parse(
        await asOwner("agents.profile.get", {
          agentId: "agent:engineering-pm",
        }),
      );
      await asOwner("agents.profile.save", {
        agentId: "agent:engineering-pm",
        expectedVersion: pmProfile.version,
        runnerKind: "builtin",
        connectionId: conn.id,
        model: "claude-sonnet-4-6",
        systemInstructions: "Manage tasks and approvals.",
        triggers: [],
        permissions: ["project:read", "project:write", "inbox:read", "inbox:send"],
        allowedActions: null,
        monthlyMicroUsdCap: 7000,
      });

      const run1 = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId: "agent:engineering-pm",
          triggerKind: "manual",
          promptContext: "Update task and approve draft",
        }),
      );
      assert.equal(
        await runAgentRunOnce(f.platform, f.organizationId, {}),
        true,
      );
      const finished1 = AgentRun.parse(
        await asOwner("agents.run.get", { runId: run1.id }),
      );
      assert.equal(finished1.status, "completed", finished1.errorMessage ?? "");
      assert.equal(finished1.pendingApprovalIds.length, 1);

      const approvals = WorkspaceApprovalPage.parse(
        await asOwner("workspace.approval.list", { status: "pending" }),
      );
      assert.equal(approvals.rows.length, 1);
      assert.equal(approvals.rows[0]!.action, "inbox.reply.approve");

      // Trigger run2 while cap is 7000, then lower cap to 2000 (< 2500 spent) so claimRun hits 100% cap and auto-pauses
      const run2 = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId: "agent:engineering-pm",
          triggerKind: "manual",
          promptContext: "Second run hits 100% monthly cap",
        }),
      );
      const pmProfile2 = AgentProfile.parse(
        await asOwner("agents.profile.get", {
          agentId: "agent:engineering-pm",
        }),
      );
      await asOwner("agents.profile.save", {
        agentId: "agent:engineering-pm",
        expectedVersion: pmProfile2.version,
        runnerKind: "builtin",
        connectionId: conn.id,
        model: "claude-sonnet-4-6",
        systemInstructions: "Manage tasks.",
        triggers: [],
        permissions: ["project:read", "project:write"],
        allowedActions: null,
        monthlyMicroUsdCap: 2000,
      });
      await runAgentRunOnce(f.platform, f.organizationId, {});
      const pausedRun2 = AgentRun.parse(
        await asOwner("agents.run.get", { runId: run2.id }),
      );
      assert.equal(pausedRun2.status, "paused");
      await expectActionError(
        asOwner("agents.run.trigger", {
          agentId: "agent:engineering-pm",
          triggerKind: "manual",
          promptContext: "Blocked while paused",
        }),
        "FORBIDDEN",
        /paused/i,
      );
      const pausedProfile = AgentProfile.parse(
        await asOwner("agents.profile.get", {
          agentId: "agent:engineering-pm",
        }),
      );
      assert.ok(pausedProfile.pausedAt);
      assert.equal(pausedProfile.pausedReason, "monthly_budget_exceeded");

      // Owner raises cap and resumes
      await asOwner("agents.profile.save", {
        agentId: "agent:engineering-pm",
        expectedVersion: pausedProfile.version,
        runnerKind: "builtin",
        connectionId: conn.id,
        model: "claude-sonnet-4-6",
        systemInstructions: "Manage tasks.",
        triggers: [],
        permissions: ["project:read", "project:write"],
        allowedActions: null,
        monthlyMicroUsdCap: 100_000,
      });
      const resumed = AgentProfile.parse(
        await asOwner("agents.agent.resume", {
          agentId: "agent:engineering-pm",
        }),
      );
      assert.equal(resumed.pausedAt, null);
    } finally {
      await f.close();
    }
  },
);

test(
  "webhook & cli runners, wildcard triggers, heartbeats, @mentions, and cross-runner action-rate limits over /api/mcp",
  { skip },
  async () => {
    const scratchDir = await mkdtemp(join(tmpdir(), "oe-agos-cli-"));
    let mcpServer: Awaited<ReturnType<typeof startMcpHttpServer>> | undefined;
    let f: Awaited<ReturnType<typeof createTestPlatform>> | undefined;
    try {
      const cliScript = join(scratchDir, "cli-mcp-runner.mjs");
      const mcpClientUrl = import.meta.resolve("@modelcontextprotocol/client");
      await writeFile(
        cliScript,
        `
      import { readFileSync } from "node:fs";
      import { Client, StreamableHTTPClientTransport } from ${JSON.stringify(mcpClientUrl)};

      const cfg = JSON.parse(readFileSync(process.env.OWNEVERYTHING_MCP_CONFIG, "utf8"));
      const srv = cfg.mcpServers.owneverything;
      const client = new Client({ name: "cli-test", version: "0.5.0" });
      const transport = new StreamableHTTPClientTransport(new URL(srv.url), {
        requestInit: { headers: srv.headers },
      });
      await client.connect(transport);
      try {
        // First tool call succeeds (actionCount = 1)
        const r1 = await client.callTool({ name: "support.ticket.list", arguments: {} });
        if (r1.isError) throw new Error("first call failed: " + JSON.stringify(r1));
        // Second tool call hits maxActionsPerRun = 1 -> FORBIDDEN!
        const r2 = await client.callTool({ name: "support.ticket.list", arguments: {} });
        if (!r2.isError) throw new Error("expected rate limit error on second call");
        // agents.run.complete remains callable even after hitting maxActionsPerRun!
        const done = await client.callTool({
          name: "agents.run.complete",
          arguments: {
            retryKey: "complete-1",
            input: {
              runId: process.env.OWNEVERYTHING_RUN_ID,
              status: "completed",
              summary: "CLI hit action cap cleanly",
              usage: { inputTokens: 33, outputTokens: 11, costMicroUsd: 44 }
            }
          }
        });
        if (done.isError) throw new Error("complete failed: " + JSON.stringify(done));
      } finally {
        await client.close();
        await transport.close();
      }
      `,
      );

      const webhookSecret = "hmac-webhook-secret-987654";
      const receivedWakeups: { sig: string; ts: string; body: string }[] = [];
      let mcpWorkspace: McpWorkspace | null = null;
      mcpServer = await startMcpHttpServer(() => mcpWorkspace);
      const activeMcpServer = mcpServer;

      f = await createTestPlatform({
        plugins: [
          ...corePlugins,
          support,
          messaging,
          createAgentsServerPlugin({
            encryptionKey: encKey,
            rolePermissions,
            gatewayUrl: activeMcpServer.endpoint.toString(),
            cliCommands: {
              claude: { command: process.execPath, args: [cliScript] },
            },
            fetcher: async (url, init) => {
              const body = String(init?.body ?? "");
              const headers = new Headers(init?.headers);
              receivedWakeups.push({
                sig: headers.get("x-owneverything-signature") ?? "",
                ts: headers.get("x-owneverything-timestamp") ?? "",
                body,
              });
              const parsed = JSON.parse(body) as {
                runId: string;
                runToken: string;
                mcpUrl: string;
              };
              // Call /api/mcp with oe_run_ and complete the run!
              const client = new Client({ name: "webhook-cb", version: "0.5.0" });
              const transport = new StreamableHTTPClientTransport(
                new URL(parsed.mcpUrl),
                {
                  requestInit: {
                    headers: { authorization: `Bearer ${parsed.runToken}` },
                  },
                },
              );
              await client.connect(transport);
              try {
                const tools = await client.listTools();
                assert.ok(tools.tools.some((t) => t.name === "support_ticket_list"));
                assert.ok(tools.tools.some((t) => t.name === "agents_run_complete"));
                const res = await client.callTool({
                  name: "agents.run.complete",
                  arguments: {
                    retryKey: `wh-${parsed.runId}`,
                    input: {
                      runId: parsed.runId,
                      status: "completed",
                      summary: "Webhook finished via MCP",
                      usage: { inputTokens: 50, outputTokens: 20, costMicroUsd: 70 },
                    },
                  },
                });
                assert.equal(res.isError, undefined);
              } finally {
                await client.close();
                await transport.close();
              }
              return Response.json({ ok: true });
            },
          }),
        ],
      });

      mcpWorkspace = {
        config: {
          organizationId: f.organizationId,
          baseURL: activeMcpServer.endpoint.origin,
        },
        platform: f.platform,
      };
      await enableApps(f.platform, f.organizationId, ["support", "messaging"]);
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);

      // 1. Webhook agent subscribed to wildcard `support.*` + heartbeat + @mention
      await asOwner("workspace.agent.register", {
        agentId: "agent:webhook-triager",
        name: "Webhook Triager",
        responsibleUserId: owner.userId,
      });
      await asOwner("agents.profile.save", {
        agentId: "agent:webhook-triager",
        runnerKind: "webhook",
        webhookConfig: {
          url: "http://127.0.0.1:19999/wakeup",
          secret: webhookSecret,
          timeoutMs: 10_000,
        },
        triggers: [
          { kind: "event", pattern: "support.*", enabled: true },
          { kind: "heartbeat", intervalMinutes: 1, prompt: "Heartbeat", enabled: true },
          { kind: "mention", enabled: true },
        ],
        permissions: ["support:read"],
        allowedActions: ["support.ticket.list"],
        maxConcurrentRuns: 1,
        maxRunsPerHour: 10,
        maxActionsPerRun: 5,
        maxActionsPerHour: 20,
      });

      // Emit a support ticket event -> outbox drain enqueues webhook run
      await asOwner("support.ticket.create", {
        subject: "Need help with billing",
        description: "Billing question",
      });
      await f.platform.events.drain();
      const runsAfterEvent = z
        .array(AgentRun)
        .parse(
          await asOwner("agents.run.list", {
            agentId: "agent:webhook-triager",
          }),
        );
      assert.equal(runsAfterEvent.length, 1);
      assert.equal(runsAfterEvent[0]!.triggerKind, "event");

      assert.equal(
        await runAgentRunOnce(f.platform, f.organizationId, {
          gatewayUrl: mcpServer.endpoint.toString(),
        }),
        true,
      );
      assert.equal(receivedWakeups.length, 1);
      const expectedSig = `sha256=${createHmac("sha256", webhookSecret).update(`${receivedWakeups[0]!.ts}.${receivedWakeups[0]!.body}`).digest("hex")}`;
      assert.equal(receivedWakeups[0]!.sig, expectedSig);

      const whCompleted = AgentRun.parse(
        await asOwner("agents.run.get", { runId: runsAfterEvent[0]!.id }),
      );
      assert.equal(whCompleted.status, "completed");
      assert.equal(whCompleted.summary, "Webhook finished via MCP");
      assert.equal(whCompleted.usageSelfReported, true);
      assert.equal(whCompleted.costMicroUsd, 70);
      // Verify oe_run_ was revoked after completion
      const issuedPayload = JSON.parse(receivedWakeups[0]!.body) as {
        runToken: string;
      };
      assert.equal(
        await authenticateRunCredential(
          f.platform.db,
          f.organizationId,
          issuedPayload.runToken,
        ),
        null,
      );

      // Verify @mention in messaging triggers agent
      const channel = z
        .object({ id: z.string() })
        .parse(
          await asOwner("messaging.channel.create", {
            name: "ops-triage",
            visibility: "workspace",
          }),
        );
      await asOwner("messaging.message.send", {
        channelId: channel.id,
        body: "Hey @agent:webhook-triager please inspect",
      });
      await f.platform.events.drain();
      const runsAfterMention = z
        .array(AgentRun)
        .parse(
          await asOwner("agents.run.list", {
            agentId: "agent:webhook-triager",
          }),
        );
      assert.ok(runsAfterMention.some((r) => r.triggerKind === "mention"));

      // Verify heartbeat tick
      await f.platform.db.execute(
        // force heartbeat due
        (await import("drizzle-orm")).sql`update agents_profiles set next_heartbeat_at = '2000-01-01T00:00:00.000Z' where organization_id = ${f.organizationId}`,
      );
      assert.equal(
        await runAgentHeartbeatsOnce(f.platform, f.organizationId),
        true,
      );
      const runsAfterHb = z
        .array(AgentRun)
        .parse(
          await asOwner("agents.run.list", {
            agentId: "agent:webhook-triager",
          }),
        );
      assert.ok(runsAfterHb.some((r) => r.triggerKind === "heartbeat"));

      // 2. CLI runner with maxActionsPerRun = 1 calling /api/mcp + agents.run.complete
      await asOwner("workspace.agent.register", {
        agentId: "agent:cli-enforcer",
        name: "CLI Enforcer",
        responsibleUserId: owner.userId,
      });
      await asOwner("agents.profile.save", {
        agentId: "agent:cli-enforcer",
        runnerKind: "cli",
        cliConfig: { preset: "claude", timeoutMs: 30_000 },
        triggers: [],
        permissions: ["support:read"],
        allowedActions: ["support.ticket.list"],
        maxConcurrentRuns: 1,
        maxRunsPerHour: 1,
        maxActionsPerRun: 1,
        maxActionsPerHour: 5,
      });

      const cliRun = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId: "agent:cli-enforcer",
          triggerKind: "manual",
          promptContext: "Test CLI rate limit",
        }),
      );
      // maxRunsPerHour = 1 blocks a second trigger immediately
      await expectActionError(
        asOwner("agents.run.trigger", {
          agentId: "agent:cli-enforcer",
          triggerKind: "manual",
          promptContext: "Second run blocked",
        }),
        "FORBIDDEN",
        /Hourly run limit/,
      );

      // Drain webhook queued runs or cancel them first so claimRun picks cliRun
      await f.platform.db
        .update(runs)
        .set({ status: "cancelled" })
        .where(
          and(
            eq(runs.organizationId, f.organizationId),
            eq(runs.agentId, "agent:webhook-triager"),
            eq(runs.status, "queued"),
          ),
        );

      assert.equal(
        await runAgentRunOnce(f.platform, f.organizationId, {
          gatewayUrl: mcpServer.endpoint.toString(),
        }),
        true,
      );
      const cliDone = AgentRun.parse(
        await asOwner("agents.run.get", { runId: cliRun.id }),
      );
      assert.equal(cliDone.status, "completed", cliDone.errorMessage ?? "");
      assert.equal(cliDone.summary, "CLI hit action cap cleanly");
      assert.equal(cliDone.actionCount, 1);
      assert.equal(cliDone.usageSelfReported, true);
      assert.equal(cliDone.costMicroUsd, 44);

      // Verify action_receipts for agents.worker.claimRun never contain oe_run_ or webhookSecret
      const claimReceipts = await f.platform.db
        .select({ result: actionReceipts.result })
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, f.organizationId),
            eq(actionReceipts.action, "agents.worker.claimRun"),
          ),
        );
      assert.ok(claimReceipts.length >= 2);
      for (const row of claimReceipts) {
        const serialized = JSON.stringify(row.result);
        assert.doesNotMatch(serialized, /oe_run_/);
        assert.doesNotMatch(serialized, /webhookSecret/);
        assert.doesNotMatch(serialized, new RegExp(webhookSecret));
      }
    } finally {
      await mcpServer?.close();
      await f?.close();
      await rm(scratchDir, { recursive: true, force: true });
    }
  },
);

test(
  "all 4 AGENT_ROLE_TEMPLATES resolve 100% of declared allowedActions with suggestedApps enabled",
  { skip },
  async () => {
    const f = await createTestPlatform({
      plugins: [
        ...corePlugins,
        crm,
        projects,
        support,
        documents,
        messaging,
        github,
        ops,
        createMemoryServerPlugin({ rolePermissions }),
        createInboxServerPlugin({
          rolePermissions,
          encryptionKey: Buffer.alloc(32, 7).toString("base64"),
          googleClientId: "client",
          callbackUrl: "https://workspace.test/api/inbox/google/callback",
        }),
        createAgentsServerPlugin({
          encryptionKey: encKey,
          rolePermissions,
        }),
      ],
    });
    try {
      const allSuggestedApps = [
        ...new Set(AGENT_ROLE_TEMPLATES.flatMap((t) => t.suggestedApps)),
      ].map((id) => AppId.parse(id));
      await enableApps(f.platform, f.organizationId, allSuggestedApps);
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);
      const enabledApps = await listEnabledAppIds(f.platform.db, f.organizationId);

      for (const tpl of AGENT_ROLE_TEMPLATES) {
        await asOwner("agents.template.instantiate", {
          templateId: tpl.id,
          responsibleUserId: owner.userId,
        });
        const agentId = `agent:${tpl.defaultSlug}`;
        const [profileRow] = await f.platform.db
          .select()
          .from(profiles)
          .where(
            and(
              eq(profiles.organizationId, f.organizationId),
              eq(profiles.agentId, agentId),
            ),
          );
        assert.ok(profileRow, `missing profile for ${tpl.id}`);
        const resolved = resolveRunActionsAndPermissions(
          f.platform.actions,
          profileRow,
          "owner",
          tpl.autonomyPolicy,
          enabledApps,
          rolePermissions,
          false,
        );

        for (const declared of tpl.allowedActions) {
          if (declared.endsWith(".*")) {
            const prefix = declared.slice(0, -1);
            assert.ok(
              resolved.allowedActions.some((a) => a.startsWith(prefix)),
              `${tpl.id} missing wildcard match for ${declared}`,
            );
          } else {
            assert.ok(
              resolved.allowedActions.includes(declared),
              `${tpl.id} missing declared action ${declared}`,
            );
          }
        }
      }
    } finally {
      await f.close();
    }
  },
);

test(
  "agents.worker.claimRun idempotent replay omits secrets, and consumeActionQuota rolls back hourly failures and exempts receipt replays",
  { skip },
  async () => {
    const f = await createTestPlatform({
      plugins: [
        ...corePlugins,
        support,
        createAgentsServerPlugin({
          encryptionKey: encKey,
          rolePermissions,
          gatewayUrl: "http://127.0.0.1:3000/api/mcp",
        }),
      ],
    });
    try {
      await enableApps(f.platform, f.organizationId, ["support"]);
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);
      const asWorker = call(
        f.platform,
        servicePrincipal(f.organizationId, ["agents:run"], "agents.worker"),
      );
      const webhookSecret = "claim-replay-hmac-secret-1234";

      await asOwner("workspace.agent.register", {
        agentId: "agent:quota-claim-tester",
        name: "Quota & Claim Tester",
        responsibleUserId: owner.userId,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          read: "auto",
          internal_write: "auto",
          external_effect: "approve",
          admin: "deny",
        },
      });
      await asOwner("agents.profile.save", {
        agentId: "agent:quota-claim-tester",
        runnerKind: "webhook",
        webhookConfig: {
          url: "http://127.0.0.1:19998/wakeup",
          secret: webhookSecret,
          timeoutMs: 10_000,
        },
        triggers: [],
        permissions: ["support:read", "support:write"],
        allowedActions: ["support.ticket.list", "support.ticket.create"],
        maxConcurrentRuns: 2,
        maxRunsPerHour: 10,
        maxActionsPerRun: 1,
        maxActionsPerHour: 1,
      });

      const triggered = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId: "agent:quota-claim-tester",
          triggerKind: "manual",
          promptContext: "Test claimRun replay and quota atomicity",
        }),
      );

      // 1. Direct claimRun + idempotent replay
      const claimKey = `claim-replay-${randomUUID()}`;
      const firstClaim = ClaimedRunResult.parse(
        await f.platform.runtime.execute(
          "agents.worker.claimRun",
          {},
          servicePrincipal(f.organizationId, ["agents:run"], "agents.worker"),
          claimKey,
        ),
      );
      assert.ok(firstClaim.claim);
      assert.ok(firstClaim.runToken?.startsWith("oe_run_"));
      assert.equal(firstClaim.webhookSecret, webhookSecret);

      const replayedClaim = ClaimedRunResult.parse(
        await f.platform.runtime.execute(
          "agents.worker.claimRun",
          {},
          servicePrincipal(f.organizationId, ["agents:run"], "agents.worker"),
          claimKey,
        ),
      );
      assert.equal(replayedClaim.claim?.run.id, firstClaim.claim.run.id);
      assert.equal(replayedClaim.runToken, undefined);
      assert.equal(replayedClaim.webhookSecret, undefined);

      const [claimReceipt] = await f.platform.db
        .select({ result: actionReceipts.result })
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, f.organizationId),
            eq(actionReceipts.key, claimKey),
          ),
        );
      assert.ok(claimReceipt);
      const serializedClaimReceipt = JSON.stringify(claimReceipt.result);
      assert.doesNotMatch(serializedClaimReceipt, /oe_run_/);
      assert.doesNotMatch(serializedClaimReceipt, /webhookSecret/);
      assert.doesNotMatch(serializedClaimReceipt, new RegExp(webhookSecret));

      // 2. Execute 1 mutation (hits both maxActionsPerRun=1 and maxActionsPerHour=1)
      const agentPrincipal = {
        organizationId: f.organizationId,
        actor: {
          kind: "agent" as const,
          id: "agent:quota-claim-tester",
          runId: triggered.id,
        },
        permissions: ["support:read", "support:write"],
        allowedActions: [
          "support.ticket.list",
          "support.ticket.create",
          "agents.run.complete",
        ],
        managedAgent: true,
      };
      const ticketKey = `ticket-create-${randomUUID()}`;
      const createdTicket = (await f.platform.runtime.execute(
        "support.ticket.create",
        { subject: "Quota replay ticket", description: "Initial call" },
        agentPrincipal,
        ticketKey,
      )) as { id: string };
      assert.ok(createdTicket.id);

      const [runAfterFirst] = await f.platform.db
        .select()
        .from(runs)
        .where(eq(runs.id, triggered.id));
      assert.equal(runAfterFirst!.actionCount, 1);

      // 3. Idempotent replay with same key succeeds even though actionCount === maxActionsPerRun === 1
      const replayedTicket = (await f.platform.runtime.execute(
        "support.ticket.create",
        { subject: "Quota replay ticket", description: "Initial call" },
        agentPrincipal,
        ticketKey,
      )) as { id: string };
      assert.equal(replayedTicket.id, createdTicket.id);

      const [runAfterReplay] = await f.platform.db
        .select()
        .from(runs)
        .where(eq(runs.id, triggered.id));
      assert.equal(runAfterReplay!.actionCount, 1);

      const [windowAfterReplay] = await f.platform.db
        .select()
        .from(actionWindows)
        .where(
          and(
            eq(actionWindows.organizationId, f.organizationId),
            eq(actionWindows.agentId, "agent:quota-claim-tester"),
          ),
        );
      assert.equal(windowAfterReplay!.actionCount, 1);

      // 4. Raise maxActionsPerRun on the running run to 5 while keeping maxActionsPerHour = 1;
      // a fresh call hits maxActionsPerHour=1 and must roll back runs.actionCount so it stays 1!
      await f.platform.db
        .update(runs)
        .set({ maxActions: 5 })
        .where(eq(runs.id, triggered.id));

      await expectActionError(
        f.platform.runtime.execute(
          "support.ticket.list",
          {},
          agentPrincipal,
        ),
        "FORBIDDEN",
        /Hourly action limit/,
      );

      const [runAfterHourlyReject] = await f.platform.db
        .select()
        .from(runs)
        .where(eq(runs.id, triggered.id));
      assert.equal(
        runAfterHourlyReject!.actionCount,
        1,
        "runs.actionCount must roll back when maxActionsPerHour rejects",
      );

      // Clean up running run via agents.run.complete
      await asWorker("agents.worker.finishRun", {
        runId: triggered.id,
        status: "completed",
        summary: "Done",
      });
    } finally {
      await f.close();
    }
  },
);

test(
  "agents.run.trigger persists autoPauseForBudget (profile, outbox event, notification) even when throwing FORBIDDEN",
  { skip },
  async () => {
    const f = await createTestPlatform({
      plugins: [
        ...corePlugins,
        createAgentsServerPlugin({
          encryptionKey: encKey,
          rolePermissions,
          fetcher: async () =>
            Response.json({
              content: [{ type: "text", text: "Completed run costing 1000 microUSD." }],
              usage: { input_tokens: 600, output_tokens: 400 },
            }),
        }),
      ],
    });
    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);

      const conn = AgentConnection.parse(
        await asOwner("agents.connection.save", {
          id: null,
          expectedVersion: null,
          name: "Anthropic Bug4",
          provider: "anthropic",
          apiKey: "sk-ant-test-key-bug4",
          models: [
            {
              id: "claude-sonnet-4-6",
              inputMicroUsdPerMillion: 1_000_000,
              outputMicroUsdPerMillion: 1_000_000,
            },
          ],
        }),
      );

      await asOwner("workspace.agent.register", {
        agentId: "agent:budget-trigger-pause",
        name: "Budget Trigger Pause",
        responsibleUserId: owner.userId,
      });
      const initialProfile = AgentProfile.parse(
        await asOwner("agents.profile.save", {
          agentId: "agent:budget-trigger-pause",
          runnerKind: "builtin",
          connectionId: conn.id,
          model: "claude-sonnet-4-6",
          systemInstructions: "Track budget cap.",
          triggers: [],
          permissions: [],
          monthlyMicroUsdCap: 100_000,
        }),
      );

      const run1 = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId: "agent:budget-trigger-pause",
          triggerKind: "manual",
          promptContext: "Spend 1000 microUSD",
        }),
      );
      assert.equal(
        await runAgentRunOnce(f.platform, f.organizationId, {}),
        true,
      );
      const finished1 = AgentRun.parse(
        await asOwner("agents.run.get", { runId: run1.id }),
      );
      assert.equal(finished1.status, "completed");
      assert.equal(finished1.costMicroUsd, 1000);

      // Lower monthlyMicroUsdCap below spent (500 < 1000) and call agents.run.trigger
      await asOwner("agents.profile.save", {
        agentId: "agent:budget-trigger-pause",
        expectedVersion: initialProfile.version,
        runnerKind: "builtin",
        connectionId: conn.id,
        model: "claude-sonnet-4-6",
        systemInstructions: "Track budget cap.",
        triggers: [],
        permissions: [],
        monthlyMicroUsdCap: 500,
      });

      await expectActionError(
        asOwner("agents.run.trigger", {
          agentId: "agent:budget-trigger-pause",
          triggerKind: "manual",
          promptContext: "Should reject and persist auto-pause",
        }),
        "FORBIDDEN",
        /Agent monthly budget cap reached/,
      );

      const [pausedProfile] = await f.platform.db
        .select()
        .from(profiles)
        .where(
          and(
            eq(profiles.organizationId, f.organizationId),
            eq(profiles.agentId, "agent:budget-trigger-pause"),
          ),
        );
      assert.ok(pausedProfile?.pausedAt, "agents_profiles.pausedAt must persist");
      assert.equal(pausedProfile.pausedReason, "monthly_budget_exceeded");

      const pausedEvents = await f.platform.db
        .select()
        .from(coreSchema.outbox)
        .where(
          and(
            eq(coreSchema.outbox.organizationId, f.organizationId),
            eq(coreSchema.outbox.type, "agents.agent.paused"),
            eq(coreSchema.outbox.aggregateId, "agent:budget-trigger-pause"),
          ),
        );
      assert.equal(
        pausedEvents.length,
        1,
        "agents.agent.paused outbox event must persist",
      );

      const pausedNotifications = await f.platform.db
        .select()
        .from(workspaceNotifications)
        .where(
          and(
            eq(workspaceNotifications.organizationId, f.organizationId),
            eq(workspaceNotifications.recipientId, owner.userId),
            eq(workspaceNotifications.source, "agents"),
            eq(workspaceNotifications.kind, "agent.paused"),
          ),
        );
      assert.equal(
        pausedNotifications.length,
        1,
        "agent.paused owner notification must persist",
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "agents.worker.enqueueFromEvent prioritizes @mention trigger rules over earlier event wildcard rules",
  { skip },
  async () => {
    const f = await createTestPlatform({
      plugins: [
        ...corePlugins,
        messaging,
        createAgentsServerPlugin({
          encryptionKey: encKey,
          rolePermissions,
        }),
      ],
    });
    try {
      await enableApps(f.platform, f.organizationId, ["messaging"]);
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);

      await asOwner("workspace.agent.register", {
        agentId: "agent:mention-priority",
        name: "Mention Priority Agent",
        responsibleUserId: owner.userId,
      });
      await asOwner("agents.profile.save", {
        agentId: "agent:mention-priority",
        runnerKind: "webhook",
        webhookConfig: {
          url: "http://127.0.0.1:19996/wakeup",
          timeoutMs: 10_000,
        },
        triggers: [
          { kind: "event", pattern: "*", enabled: true },
          { kind: "mention", enabled: true },
        ],
        permissions: ["messaging:read"],
      });

      const channel = z
        .object({ id: z.string() })
        .parse(
          await asOwner("messaging.channel.create", {
            name: "mention-priority-room",
            visibility: "workspace",
          }),
        );
      // Drain channel creation event before sending the @mention message
      await f.platform.events.drain();

      await asOwner("messaging.message.send", {
        channelId: channel.id,
        body: "Paging @agent:mention-priority for triage",
      });
      await f.platform.events.drain();

      const enqueuedRuns = z
        .array(AgentRun)
        .parse(
          await asOwner("agents.run.list", {
            agentId: "agent:mention-priority",
          }),
        );
      const mentionRun = enqueuedRuns.find((r) =>
        r.triggerRef?.startsWith("messaging.message.created:"),
      );
      assert.ok(mentionRun, "expected run triggered by messaging.message.created");
      assert.equal(mentionRun.triggerKind, "mention");
      assert.match(mentionRun.promptContext, /^Mentioned in messaging\.message\.created/);
    } finally {
      await f.close();
    }
  },
);

test(
  "agents.run.trigger handles 15 concurrent budget-cap triggers (> max:10 pool) without deadlock and emits exactly 1 pause event & notification",
  { skip },
  async () => {
    const f = await createTestPlatform({
      plugins: [
        ...corePlugins,
        createAgentsServerPlugin({
          encryptionKey: encKey,
          rolePermissions,
          fetcher: async () =>
            Response.json({
              content: [{ type: "text", text: "Completed run costing 1000 microUSD." }],
              usage: { input_tokens: 600, output_tokens: 400 },
            }),
        }),
      ],
    });
    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);

      const conn = AgentConnection.parse(
        await asOwner("agents.connection.save", {
          id: null,
          expectedVersion: null,
          name: "Anthropic Concurrency",
          provider: "anthropic",
          apiKey: "sk-ant-test-key-concurrency",
          models: [
            {
              id: "claude-sonnet-4-6",
              inputMicroUsdPerMillion: 1_000_000,
              outputMicroUsdPerMillion: 1_000_000,
            },
          ],
        }),
      );

      const agentId = "agent:budget-concurrency";
      await asOwner("workspace.agent.register", {
        agentId,
        name: "Budget Concurrency Agent",
        responsibleUserId: owner.userId,
      });
      const initialProfile = AgentProfile.parse(
        await asOwner("agents.profile.save", {
          agentId,
          runnerKind: "builtin",
          connectionId: conn.id,
          model: "claude-sonnet-4-6",
          systemInstructions: "Track budget cap.",
          triggers: [],
          permissions: [],
          monthlyMicroUsdCap: 100_000,
        }),
      );

      const run1 = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId,
          triggerKind: "manual",
          promptContext: "Spend 1000 microUSD",
        }),
      );
      assert.equal(
        await runAgentRunOnce(f.platform, f.organizationId, {}),
        true,
      );
      const finished1 = AgentRun.parse(
        await asOwner("agents.run.get", { runId: run1.id }),
      );
      assert.equal(finished1.status, "completed");
      assert.equal(finished1.costMicroUsd, 1000);

      // Lower monthlyMicroUsdCap to 500 (< 1000 spent) while keeping agent unpaused.
      await asOwner("agents.profile.save", {
        agentId,
        expectedVersion: initialProfile.version,
        runnerKind: "builtin",
        connectionId: conn.id,
        model: "claude-sonnet-4-6",
        systemInstructions: "Track budget cap.",
        triggers: [],
        permissions: [],
        monthlyMicroUsdCap: 500,
      });

      const triggerKeys = Array.from({ length: 15 }, () => randomUUID());
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        Promise.allSettled(
          triggerKeys.map((key) =>
            asOwner(
              "agents.run.trigger",
              {
                agentId,
                triggerKind: "manual",
                promptContext: "Concurrent trigger over budget",
              },
              key,
            ),
          ),
        ),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Pool deadlock: 15 concurrent triggers timed out")),
            15_000,
          );
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });

      assert.equal(settled.length, 15);
      for (const outcome of settled) {
        assert.equal(outcome.status, "rejected");
        assert.ok(
          outcome.reason instanceof ActionError,
          `Expected ActionError, got ${String(outcome.reason)}`,
        );
        assert.equal(outcome.reason.code, "FORBIDDEN");
      }

      const [pausedProfile] = await f.platform.db
        .select()
        .from(profiles)
        .where(
          and(
            eq(profiles.organizationId, f.organizationId),
            eq(profiles.agentId, agentId),
          ),
        );
      assert.ok(pausedProfile?.pausedAt, "agents_profiles.pausedAt must be set");
      assert.equal(pausedProfile.pausedReason, "monthly_budget_exceeded");

      const pausedEvents = await f.platform.db
        .select()
        .from(coreSchema.outbox)
        .where(
          and(
            eq(coreSchema.outbox.organizationId, f.organizationId),
            eq(coreSchema.outbox.type, "agents.agent.paused"),
            eq(coreSchema.outbox.aggregateId, agentId),
          ),
        );
      assert.equal(
        pausedEvents.length,
        1,
        "must emit exactly 1 agents.agent.paused outbox event",
      );

      const pausedNotifications = await f.platform.db
        .select()
        .from(workspaceNotifications)
        .where(
          and(
            eq(workspaceNotifications.organizationId, f.organizationId),
            eq(workspaceNotifications.recipientId, owner.userId),
            eq(workspaceNotifications.source, "agents"),
            eq(workspaceNotifications.kind, "agent.paused"),
          ),
        );
      assert.equal(
        pausedNotifications.length,
        1,
        "must persist exactly 1 agent.paused notification",
      );

      const triggerReceipts = await f.platform.db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, f.organizationId),
            inArray(actionReceipts.key, triggerKeys),
          ),
        );
      assert.equal(triggerReceipts.length, 0, "aborted triggers must write 0 action_receipts");

      const triggerFailures = await f.platform.db
        .select()
        .from(actionFailures)
        .where(
          and(
            eq(actionFailures.organizationId, f.organizationId),
            eq(actionFailures.action, "agents.run.trigger"),
            inArray(actionFailures.keyHash, triggerKeys.map(retryKeyHash)),
          ),
        );
      assert.equal(triggerFailures.length, 15, "must record 15 action_failures");
      for (const failure of triggerFailures) {
        assert.equal(failure.outcome, "FORBIDDEN");
      }

      const queuedRuns = await f.platform.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.organizationId, f.organizationId),
            eq(runs.agentId, agentId),
            eq(runs.status, "queued"),
          ),
        );
      assert.equal(queuedRuns.length, 0, "must queue 0 runs");
    } finally {
      await f.close();
    }
  },
);

test(
  "agents.worker.enqueueFromEvent matches @mention boundaries without prefix or email false positives",
  { skip },
  async () => {
    const f = await createTestPlatform({
      plugins: [
        ...corePlugins,
        messaging,
        createAgentsServerPlugin({
          encryptionKey: encKey,
          rolePermissions,
        }),
      ],
    });
    try {
      await enableApps(f.platform, f.organizationId, ["messaging"]);
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);

      for (const [agentId, name] of [
        ["agent:alice", "Alice Agent"],
        ["agent:alice-bot", "Alice Bot Agent"],
      ] as const) {
        await asOwner("workspace.agent.register", {
          agentId,
          name,
          responsibleUserId: owner.userId,
        });
        await asOwner("agents.profile.save", {
          agentId,
          runnerKind: "webhook",
          webhookConfig: {
            url: "http://127.0.0.1:19996/wakeup",
            timeoutMs: 10_000,
          },
          triggers: [{ kind: "mention", enabled: true }],
          permissions: ["messaging:read"],
        });
      }

      const channel = z
        .object({ id: z.string() })
        .parse(
          await asOwner("messaging.channel.create", {
            name: "mention-boundary-room",
            visibility: "workspace",
          }),
        );
      await f.platform.events.drain();

      // 1. Prefix collision + email address: only agent:alice-bot should queue.
      await asOwner("messaging.message.send", {
        channelId: channel.id,
        body: "Hey @alice-bot please check, and email ops@alice.com",
      });
      await f.platform.events.drain();

      const aliceRunsAfterBotMsg = z
        .array(AgentRun)
        .parse(await asOwner("agents.run.list", { agentId: "agent:alice" }));
      assert.equal(
        aliceRunsAfterBotMsg.length,
        0,
        "@alice must not match @alice-bot or ops@alice.com",
      );

      const botRunsAfterBotMsg = z
        .array(AgentRun)
        .parse(await asOwner("agents.run.list", { agentId: "agent:alice-bot" }));
      assert.equal(botRunsAfterBotMsg.length, 1);
      assert.equal(botRunsAfterBotMsg[0]!.triggerKind, "mention");

      // 2. Exact boundary mention for @alice: agent:alice should queue; agent:alice-bot stays at 1.
      await asOwner("messaging.message.send", {
        channelId: channel.id,
        body: "Hey @alice, please check",
      });
      await f.platform.events.drain();

      const aliceRunsAfterAliceMsg = z
        .array(AgentRun)
        .parse(await asOwner("agents.run.list", { agentId: "agent:alice" }));
      assert.equal(aliceRunsAfterAliceMsg.length, 1);
      assert.equal(aliceRunsAfterAliceMsg[0]!.triggerKind, "mention");

      const botRunsAfterAliceMsg = z
        .array(AgentRun)
        .parse(await asOwner("agents.run.list", { agentId: "agent:alice-bot" }));
      assert.equal(botRunsAfterAliceMsg.length, 1);
    } finally {
      await f.close();
    }
  },
);

test(
  "agents.run.trigger enforces workspace-wide monthly budget cap configured via agents.budget.configure",
  { skip },
  async () => {
    let llmCalls = 0;
    const f = await createTestPlatform({
      plugins: [
        ...corePlugins,
        createAgentsServerPlugin({
          encryptionKey: encKey,
          rolePermissions,
          fetcher: async () => {
            llmCalls += 1;
            return Response.json({
              content: [{ type: "text", text: "Completed run costing 1000 microUSD." }],
              usage: { input_tokens: 1_000_000, output_tokens: 0 },
            });
          },
        }),
      ],
    });
    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);

      const wsBudget = z
        .object({
          monthlyMicroUsd: z.number(),
          maxConcurrent: z.number(),
          version: z.number(),
        })
        .parse(
          await asOwner("agents.budget.configure", {
            monthlyMicroUsd: 1_000,
            maxConcurrent: 1,
            expectedVersion: null,
          }),
        );
      assert.equal(wsBudget.monthlyMicroUsd, 1_000);

      const conn = AgentConnection.parse(
        await asOwner("agents.connection.save", {
          id: null,
          expectedVersion: null,
          name: "Anthropic Workspace Budget",
          provider: "anthropic",
          apiKey: "sk-ant-test-key-ws-budget",
          models: [
            {
              id: "claude-sonnet-4-6",
              inputMicroUsdPerMillion: 1_000,
              outputMicroUsdPerMillion: 1_000,
            },
          ],
        }),
      );

      const agentId = "agent:ws-budget-check";
      await asOwner("workspace.agent.register", {
        agentId,
        name: "Workspace Budget Agent",
        responsibleUserId: owner.userId,
      });
      // Notice profile.monthlyMicroUsdCap is null; only workspace-wide budget applies.
      await asOwner("agents.profile.save", {
        agentId,
        runnerKind: "builtin",
        connectionId: conn.id,
        model: "claude-sonnet-4-6",
        systemInstructions: "Respect workspace monthly budget.",
        triggers: [],
        permissions: [],
        monthlyMicroUsdCap: null,
      });

      const run1 = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId,
          triggerKind: "manual",
          promptContext: "Spend 1000 microUSD",
        }),
      );
      assert.equal(
        await runAgentRunOnce(f.platform, f.organizationId, {}),
        true,
      );
      const finished1 = AgentRun.parse(
        await asOwner("agents.run.get", { runId: run1.id }),
      );
      assert.equal(finished1.status, "completed");
      assert.equal(finished1.costMicroUsd, 1_000);
      assert.equal(llmCalls, 1);

      // Run 2 must be rejected cleanly by agents.run.trigger with FORBIDDEN
      await expectActionError(
        asOwner("agents.run.trigger", {
          agentId,
          triggerKind: "manual",
          promptContext: "Should be blocked by workspace budget",
        }),
        "FORBIDDEN",
        /Workspace monthly budget cap reached/,
      );
      assert.equal(llmCalls, 1);

      const queuedRuns = await f.platform.db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.organizationId, f.organizationId),
            eq(runs.agentId, agentId),
            eq(runs.status, "queued"),
          ),
        );
      assert.equal(queuedRuns.length, 0, "Workspace budget exhaustion must not queue run");

      // Raising workspace budget allows triggering again without requiring agent resume
      await asOwner("agents.budget.configure", {
        monthlyMicroUsd: 5_000,
        maxConcurrent: 1,
        expectedVersion: wsBudget.version,
      });
      const run3 = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId,
          triggerKind: "manual",
          promptContext: "Allowed after raising workspace budget",
        }),
      );
      assert.equal(run3.status, "queued");
    } finally {
      await f.close();
    }
  },
);

test(
  "agents.run.trigger returns NOT_FOUND for unknown agentId and FORBIDDEN for disabled agent",
  { skip },
  async () => {
    const f = await createTestPlatform({
      plugins: [...corePlugins, createAgentsServerPlugin({ encryptionKey: encKey, rolePermissions })],
    });
    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);

      await expectActionError(
        asOwner("agents.run.trigger", {
          agentId: "agent:does-not-exist",
          triggerKind: "mention",
          promptContext: "@agent:does-not-exist hello",
        }),
        "NOT_FOUND",
        /unavailable/i,
      );

      const agent = await asOwner("workspace.agent.register", {
        agentId: "agent:disabled-trigger-test",
        name: "Disabled Trigger Test",
        responsibleUserId: owner.userId,
      });
      await asOwner("workspace.agent.disable", {
        agentId: "agent:disabled-trigger-test",
        expectedVersion: (agent as { version: number }).version,
      });

      await expectActionError(
        asOwner("agents.run.trigger", {
          agentId: "agent:disabled-trigger-test",
          triggerKind: "manual",
          promptContext: "Should be forbidden when disabled",
        }),
        "FORBIDDEN",
        /enabled agent/i,
      );
    } finally {
      await f.close();
    }
  },
);

test(
  "agents.worker.claimRun avoids head-of-line starvation past 20 queued runs and tickHeartbeats uses shortest enabled interval",
  { skip },
  async () => {
    const f = await createTestPlatform({
      plugins: [
        ...corePlugins,
        createAgentsServerPlugin({ encryptionKey: encKey, rolePermissions }),
      ],
    });
    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);
      const asWorker = call(
        f.platform,
        servicePrincipal(f.organizationId, ["agents:run"], "agents.worker"),
      );

      // Register busy agent A (maxConcurrentRuns=1) and idle agent B
      await asOwner("workspace.agent.register", {
        agentId: "agent:hol-busy",
        name: "Busy Agent",
        responsibleUserId: owner.userId,
      });
      await asOwner("agents.profile.save", {
        agentId: "agent:hol-busy",
        runnerKind: "webhook",
        webhookConfig: { url: "http://127.0.0.1:19999/wakeup", timeoutMs: 10_000 },
        triggers: [
          {
            kind: "heartbeat",
            intervalMinutes: 60,
            prompt: "Hourly prompt",
            enabled: true,
          },
          {
            kind: "heartbeat",
            intervalMinutes: 5,
            prompt: "Five-minute prompt",
            enabled: true,
          },
        ],
        maxConcurrentRuns: 1,
        maxRunsPerHour: 100,
      });

      await asOwner("workspace.agent.register", {
        agentId: "agent:hol-idle",
        name: "Idle Agent",
        responsibleUserId: owner.userId,
      });
      await asOwner("agents.profile.save", {
        agentId: "agent:hol-idle",
        runnerKind: "webhook",
        webhookConfig: { url: "http://127.0.0.1:19999/wakeup", timeoutMs: 10_000 },
        maxConcurrentRuns: 1,
        maxRunsPerHour: 100,
      });

      // Verify tickHeartbeats selects the shortest enabled interval (5m, not 60m)
      await f.platform.db
        .update(profiles)
        .set({ nextHeartbeatAt: new Date(Date.now() - 60_000).toISOString() })
        .where(
          and(
            eq(profiles.organizationId, f.organizationId),
            eq(profiles.agentId, "agent:hol-busy"),
          ),
        );
      await runAgentHeartbeatsOnce(f.platform, f.organizationId);
      const hbRuns = z
        .array(AgentRun)
        .parse(
          await asOwner("agents.run.list", { agentId: "agent:hol-busy" }),
        );
      assert.equal(hbRuns.length, 1);
      assert.equal(hbRuns[0]!.triggerKind, "heartbeat");
      assert.equal(hbRuns[0]!.promptContext, "Five-minute prompt");

      // Claim 1 run for A so A occupies its concurrency slot, then insert 22 more queued runs for A before B's run
      const firstClaim = ClaimedRunResult.parse(
        await asWorker("agents.worker.claimRun", {}),
      );
      assert.equal(firstClaim.claim?.run.agentId, "agent:hol-busy");

      const baseMs = Date.now();
      for (let i = 0; i < 22; i++) {
        const ts = new Date(baseMs + i).toISOString();
        await f.platform.db.insert(runs).values({
          organizationId: f.organizationId,
          id: randomUUID(),
          agentId: "agent:hol-busy",
          runnerKind: "webhook",
          triggerKind: "manual",
          status: "queued",
          attempt: 1,
          promptContext: `Queued A ${i}`,
          pendingApprovalIdsJson: [],
          actionCount: 0,
          maxActions: 25,
          usageSelfReported: false,
          createdBy: owner.userId,
          version: 1,
          createdAt: ts,
          updatedAt: ts,
        });
      }

      const runB = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId: "agent:hol-idle",
          triggerKind: "manual",
          promptContext: "Idle B run behind >20 queued A runs",
        }),
      );

      const secondClaim = ClaimedRunResult.parse(
        await asWorker("agents.worker.claimRun", {}),
      );
      assert.equal(secondClaim.claim?.run.id, runB.id);
      assert.equal(secondClaim.claim?.run.agentId, "agent:hol-idle");
    } finally {
      await f.close();
    }
  },
);

test(
  "concurrent builtin runs sharing monthlyMicroUsdCap halt mid-loop without overspending cap",
  { skip },
  async () => {
    let barrierArrived = 0;
    let releaseBarrier: (() => void) | undefined;
    const barrierPromise = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });
    let llmRequests = 0;

    const f = await createTestPlatform({
      plugins: [
        ...corePlugins,
        createMemoryServerPlugin({ rolePermissions }),
        createAgentsServerPlugin({
          encryptionKey: encKey,
          rolePermissions,
          fetcher: async (_url, init) => {
            llmRequests += 1;
            const body = JSON.parse(String(init?.body ?? "{}")) as {
              messages?: { role?: string }[];
            };
            const hasToolMessage = (body.messages ?? []).some(
              (m) => m.role === "tool",
            );
            if (!hasToolMessage) {
              barrierArrived += 1;
              if (barrierArrived >= 2) {
                releaseBarrier?.();
              } else {
                await Promise.race([
                  barrierPromise,
                  new Promise((r) => setTimeout(r, 3000)),
                ]);
              }
              return Response.json({
                choices: [
                  {
                    message: {
                      content: null,
                      tool_calls: [
                        {
                          id: `tc_${llmRequests}`,
                          type: "function",
                          function: {
                            name: "memory__entry__search",
                            arguments: "{}",
                          },
                        },
                      ],
                    },
                  },
                ],
                usage: { prompt_tokens: 25_000, completion_tokens: 25_000 },
              });
            }
            return Response.json({
              choices: [
                {
                  message: { content: "Should not overspend past turn 0" },
                },
              ],
              usage: { prompt_tokens: 20_000, completion_tokens: 20_000 },
            });
          },
        }),
      ],
    });
    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);

      const conn = AgentConnection.parse(
        await asOwner("agents.connection.save", {
          id: null,
          expectedVersion: null,
          name: "Concurrent Cap LLM",
          provider: "openai_compatible",
          baseUrl: "http://127.0.0.1:18080/v1",
          apiKey: "sk-concurrent-cap",
          models: [
            {
              id: "gpt-4o-mini",
              inputMicroUsdPerMillion: 100_000,
              outputMicroUsdPerMillion: 100_000,
            },
          ],
        }),
      );

      const agentId = "agent:concurrent-budget";
      await asOwner("workspace.agent.register", {
        agentId,
        name: "Concurrent Budget Agent",
        responsibleUserId: owner.userId,
      });
      await asOwner("agents.profile.save", {
        agentId,
        runnerKind: "builtin",
        connectionId: conn.id,
        model: "gpt-4o-mini",
        systemInstructions: "Stay within concurrent budget.",
        permissions: ["memory:read"],
        allowedActions: ["memory.entry.search"],
        monthlyMicroUsdCap: 10_000,
        maxConcurrentRuns: 2,
        maxActionsPerRun: 10,
      });

      const run1 = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId,
          triggerKind: "manual",
          promptContext: "Concurrent run 1",
        }),
      );
      const run2 = AgentRun.parse(
        await asOwner("agents.run.trigger", {
          agentId,
          triggerKind: "manual",
          promptContext: "Concurrent run 2",
        }),
      );

      const [ran1, ran2] = await Promise.all([
        runAgentRunOnce(f.platform, f.organizationId, {}),
        runAgentRunOnce(f.platform, f.organizationId, {}),
      ]);
      assert.equal(ran1, true);
      assert.equal(ran2, true);

      const finished1 = AgentRun.parse(
        await asOwner("agents.run.get", { runId: run1.id }),
      );
      const finished2 = AgentRun.parse(
        await asOwner("agents.run.get", { runId: run2.id }),
      );
      assert.equal(finished1.status, "failed");
      assert.equal(finished2.status, "failed");
      assert.match(finished1.errorMessage ?? "", /BUDGET_EXCEEDED/);
      assert.match(finished2.errorMessage ?? "", /BUDGET_EXCEEDED/);

      const totalSpent =
        (finished1.costMicroUsd ?? 0) + (finished2.costMicroUsd ?? 0);
      assert.ok(
        totalSpent <= 10_000,
        `Expected combined concurrent spend <= 10000 microUSD cap, got ${totalSpent} (llmRequests=${llmRequests})`,
      );
      assert.equal(llmRequests, 2);
    } finally {
      await f.close();
    }
  },
);
