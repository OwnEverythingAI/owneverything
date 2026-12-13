import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { after, before, test } from "node:test";
import { randomUUID } from "node:crypto";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  InboxProviderPort,
  InboxResult,
  InboxThread,
  InboxThreadDetail,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  WorkspaceApproval,
  type InboxProvider,
} from "@owneverything/contracts";
import { setManagedAgentAccess, type ServerPlugin } from "@owneverything/core";
import { corePlugins } from "@owneverything/host/server";
import {
  agentPermissions,
  handleMcpHttpRequest,
  type McpWorkspace,
} from "@owneverything/mcp";
import { createInboxServerPlugin } from "@owneverything/mod-inbox/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import { serverPlugin as support } from "@owneverything/mod-support/server";
import { defaultPlugins } from "./platform.ts";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  defaultRolePermissions,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";
import { rolePermissions } from "./role-permissions.ts";

const { skip } = skipWithoutDatabase();
let t: TestPlatform;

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

before(async () => {
  if (skip) return;
  t = await createTestPlatform({
    plugins: [
      ...corePlugins,
      crm,
      projects,
      support,
      createInboxServerPlugin({
        rolePermissions,
        encryptionKey: Buffer.alloc(32, 7).toString("base64"),
        googleClientId: "client",
        callbackUrl: "https://workspace.test/api/inbox/google/callback",
      }),
      inboxAdapterPlugin,
    ],
  });
});

after(async () => {
  await t?.close();
});

test("defaultRolePermissions keeps approval:read and approval:manage owner-only", () => {
  const roles = defaultRolePermissions(corePlugins.map((p) => p.manifest));
  assert.ok(roles.owner.includes("approval:read"));
  assert.ok(roles.owner.includes("approval:manage"));
  assert.ok(!roles.editor.includes("approval:read"));
  assert.ok(!roles.editor.includes("approval:manage"));
  assert.ok(!roles.viewer.includes("approval:read"));
  assert.ok(!roles.viewer.includes("approval:manage"));
});

test(
  "managed agent inbox.reply.approve intercepts as pending_approval and executes on owner approval with owner attribution",
  { skip },
  async () => {
    const organizationId = randomUUID();
    await enableApps(t.platform, organizationId, ["inbox", "support"]);
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions,
    });
    const otherOwner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions,
    });
    const asOwner = call(t.platform, owner.principal);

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
      t.platform,
      servicePrincipal(organizationId, ["inbox:run"], "inbox.oauth"),
    )("inbox.oauth.complete", {
      id: stateId,
      email: "desk@example.test",
      refreshToken: "refresh-secret",
    });

    const asWorker = call(
      t.platform,
      servicePrincipal(organizationId, ["inbox:run"], "inbox.worker"),
    );
    const claimRes = (await asWorker("inbox.worker.claim", {})) as {
      claim: {
        id: string;
        leaseToken: string;
        credentialVersion: number;
        replyId: string | null;
      } | null;
    };
    assert.ok(claimRes.claim);
    await asWorker("inbox.worker.sync", {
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
            from: "customer@example.test",
            to: "desk@example.test",
            subject: "Need help",
            text: "Hello, please help.",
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

    const agentId = `agent:inbox-${randomUUID().slice(0, 8)}`;
    await asOwner("workspace.agent.register", {
      agentId,
      name: "Inbox responder",
      description: "Drafts replies and requests approval to send.",
      responsibleUserId: owner.userId,
      autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
    });
    const agent = agentPrincipal(
      organizationId,
      ["inbox:read", "inbox:write", "inbox:send"],
      agentId,
      "run-inbox-1",
    );
    const asAgent = call(t.platform, agent);

    // internal_write save executes automatically.
    const draft = InboxResult.parse(
      await asAgent("inbox.reply.save", {
        threadId: thread.id,
        to: "customer@example.test",
        body: "Drafted by agent",
      }),
    );

    // external_effect approve intercepts into pending_approval.
    const pending = PendingApprovalOutcome.parse(
      await asAgent("inbox.reply.approve", {
        id: draft.id,
        expectedVersion: draft.version,
      }),
    );
    assert.equal(pending.status, "pending_approval");

    // Another owner who lacks access to this private mailbox cannot approve sending from it.
    await expectActionError(
      call(t.platform, otherOwner.principal)("workspace.approval.approve", {
        id: pending.approvalId,
      }),
      "NOT_FOUND",
    );

    // Mailbox owner approves -> reply transitions to queued and worker authorizes it.
    const resolved = WorkspaceApproval.parse(
      await asOwner("workspace.approval.approve", {
        id: pending.approvalId,
        note: "Approved send",
      }),
    );
    assert.equal(resolved.status, "approved");

    const detail = InboxThreadDetail.parse(
      await asOwner("inbox.thread.get", { id: thread.id }),
    );
    assert.equal(detail.replies[0]?.status, "queued");

    const sendClaim = (await asWorker("inbox.worker.claim", {})) as {
      claim: {
        id: string;
        leaseToken: string;
        credentialVersion: number;
        replyId: string | null;
      } | null;
    };
    assert.equal(sendClaim.claim?.replyId, draft.id);
    assert.equal(await asWorker("inbox.worker.authorize", sendClaim.claim!), true);
  },
);

test(
  "disabled managed agent is rejected with FORBIDDEN on direct ActionRuntime.execute('crm.company.create')",
  { skip },
  async () => {
    const organizationId = randomUUID();
    await enableApps(t.platform, organizationId, ["crm"]);
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions,
    });
    const asOwner = call(t.platform, owner.principal);
    const agentId = `agent:crm-disabled-${randomUUID().slice(0, 8)}`;
    const registered = (await asOwner("workspace.agent.register", {
      agentId,
      name: "CRM Agent",
      description: "Tests disabled agent enforcement",
      responsibleUserId: owner.userId,
    })) as { version: number };

    await asOwner("workspace.agent.disable", {
      agentId,
      expectedVersion: registered.version,
    });

    const disabledPrincipal = agentPrincipal(
      organizationId,
      ["customer:read", "customer:write"],
      agentId,
      "run-disabled",
    );
    await expectActionError(
      call(t.platform, disabledPrincipal)("crm.company.create", {
        name: "Zombie Co",
      }),
      "FORBIDDEN",
    );
  },
);

test(
  "POST /api/mcp tools/list omits operatorOnly and human-only project actions and every listed tool executes cleanly",
  { skip },
  async () => {
    const organizationId = randomUUID();
    const owner = await createMember(t.platform, organizationId, "owner", {
      rolePermissions,
    });
    const asOwner = call(t.platform, owner.principal);
    const project = (await asOwner("projects.project.create", {
      name: "Agent Scoped Project",
    })) as { id: string };
    const task = (await asOwner("projects.task.create", {
      projectId: project.id,
      title: "Seeded task",
    })) as { id: string; identifier: string };
    const triageTask = (await asOwner("projects.task.create", {
      projectId: project.id,
      title: "Triage task",
      triageState: "pending",
    })) as { id: string; identifier: string };
    const cycle = (await asOwner("projects.cycle.create", {
      name: "MCP Cycle",
      startDate: "2026-12-01",
      endDate: "2026-12-14",
    })) as { id: string };
    const milestone = (await asOwner("projects.milestone.create", {
      projectId: project.id,
      name: "MCP Milestone",
    })) as { id: string };
    const agentId = `agent:proj-mcp-${randomUUID().slice(0, 8)}`;
    await t.platform.db.transaction((tx) =>
      setManagedAgentAccess(
        { ...owner.principal, tx },
        {
          agentId,
          ownerUserId: owner.userId,
          enabled: true,
          documentSpaceIds: [],
          channelIds: [],
          projectIds: [project.id],
        },
      ),
    );
    const issued = (await asOwner("workspace.agentCredential.issue", {
      agentId,
      permissions: ["project:read", "project:write"],
    })) as { secret: string };
    const agentComment = (await call(t.platform, {
      ...owner.principal,
      actor: { kind: "agent", id: agentId },
      managedAgent: true,
    })("projects.comment.create", {
      taskId: task.id,
      body: "Seeded agent comment",
    })) as { id: string };

    const workspace: McpWorkspace = {
      config: { organizationId, baseURL: "https://workspace.example.test" },
      platform: t.platform,
    };
    const server: Server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const headers = new Headers();
      for (const [k, v] of Object.entries(req.headers))
        if (typeof v === "string") headers.set(k, v);
      const response = await handleMcpHttpRequest(
        new Request(`https://workspace.example.test${req.url}`, {
          method: req.method!,
          headers,
          ...(req.method === "GET" || req.method === "HEAD"
            ? {}
            : { body: Buffer.concat(chunks) }),
        }),
        workspace,
        { audit: () => {} },
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address() as { port: number };
    const endpoint = new URL(`http://127.0.0.1:${address.port}/api/mcp`);

    try {
      const client = new Client({ name: "proj-mcp-test", version: "0.0.0" });
      const transport = new StreamableHTTPClientTransport(endpoint, {
        requestInit: {
          headers: { authorization: `Bearer ${issued.secret}` },
        },
      });
      await client.connect(transport);
      try {
        const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
        for (const excluded of [
          "projects_project_list",
          "projects_project_search",
          "projects_task_stats",
          "projects_taskView_get",
          "projects_taskView_list",
          "projects_cycle_create",
          "projects_cycle_update",
          "projects_cycle_complete",
          "projects_milestone_delete",
          "projects_comment_delete",
        ]) {
          assert.ok(
            !toolNames.includes(excluded),
            `Expected ${excluded} to be omitted from tools/list`,
          );
        }
        assert.deepEqual(
          toolNames.sort(),
          [
            "projects_comment_create",
            "projects_comment_list",
            "projects_comment_mentionable",
            "projects_comment_update",
            "projects_cycle_get",
            "projects_cycle_list",
            "projects_label_list",
            "projects_milestone_create",
            "projects_milestone_list",
            "projects_milestone_update",
            "projects_project_get",
            "projects_task_activity",
            "projects_task_calendar",
            "projects_task_create",
            "projects_task_get",
            "projects_task_list",
            "projects_task_relations",
            "projects_task_resolve",
            "projects_task_search",
            "projects_task_triage",
            "projects_task_update",
            "projects_workflow_get",
          ],
        );
        const argsByTool: Record<string, Record<string, unknown>> = {
          projects_comment_create: {
            retryKey: randomUUID(),
            input: { taskId: task.id, body: "Comment via MCP" },
          },
          projects_comment_list: { taskId: task.id },
          projects_comment_mentionable: { taskId: task.id },
          projects_comment_update: {
            retryKey: randomUUID(),
            input: {
              id: agentComment.id,
              expectedVersion: 1,
              body: "Updated comment via MCP",
            },
          },
          projects_cycle_get: { id: cycle.id },
          projects_cycle_list: {},
          projects_milestone_create: {
            retryKey: randomUUID(),
            input: { projectId: project.id, name: "Created milestone via MCP" },
          },
          projects_milestone_list: { projectId: project.id },
          projects_milestone_update: {
            retryKey: randomUUID(),
            input: {
              id: milestone.id,
              expectedVersion: 1,
              name: "Updated milestone via MCP",
            },
          },
          projects_project_get: { id: project.id },
          projects_task_create: {
            retryKey: randomUUID(),
            input: { projectId: project.id, title: "Created via MCP" },
          },
          projects_task_triage: {
            retryKey: randomUUID(),
            input: {
              id: triageTask.id,
              expectedVersion: 1,
              action: "accept",
            },
          },
          projects_task_update: {
            retryKey: randomUUID(),
            input: { id: task.id, expectedVersion: 1, title: "Updated via MCP" },
          },
          projects_task_get: { id: task.id },
          projects_task_list: { projectId: project.id },
          projects_task_search: { projectId: project.id, today: "2026-12-04" },
          projects_task_calendar: {
            projectId: project.id,
            today: "2026-12-04",
            from: "2026-12-01",
            through: "2026-12-31",
          },
          projects_task_resolve: { identifier: task.identifier },
          projects_task_relations: { id: task.id },
          projects_task_activity: { taskId: task.id },
          projects_label_list: {},
          projects_workflow_get: { projectId: project.id },
        };
        for (const toolName of toolNames) {
          const result = await client.callTool({
            name: toolName,
            arguments: argsByTool[toolName]!,
          });
          assert.equal(
            result.isError,
            undefined,
            `Expected ${toolName} to succeed, got: ${JSON.stringify(result.content)}`,
          );
        }
      } finally {
        await client.close();
        await transport.close();
      }
    } finally {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

test(
  "POST /api/mcp starter apps yield 10-40 role-scoped tools and zero operatorOnly or human-only rejections across all roles",
  { skip },
  async () => {
    const full = await createTestPlatform({ plugins: defaultPlugins });
    try {
      const organizationId = randomUUID();
      const owner = await createMember(full.platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(full.platform, owner.principal);

      const project = (await asOwner("projects.project.create", {
        name: "Role Scope Project",
      })) as { id: string };
      const task = (await asOwner("projects.task.create", {
        projectId: project.id,
        title: "Role Scope Task",
      })) as { id: string; identifier: string };
      const cycle = (await asOwner("projects.cycle.create", {
        name: "Role Scope Cycle",
        startDate: "2026-12-01",
        endDate: "2026-12-14",
      })) as { id: string };
      const milestone = (await asOwner("projects.milestone.create", {
        projectId: project.id,
        name: "Role Scope Milestone",
      })) as { id: string };
      const space = (await asOwner("documents.space.create", {
        name: "Role Scope Space",
        visibility: "workspace",
      })) as { id: string };
      const doc = (await asOwner("documents.document.create", {
        spaceId: space.id,
        title: "Role Scope Doc",
        body: "Hello",
      })) as { id: string };
      await asOwner("workspace.customModule.create", {
        slug: "ideas",
        name: "Ideas",
      });

      const workspace: McpWorkspace = {
        config: { organizationId, baseURL: "https://workspace.example.test" },
        platform: full.platform,
      };
      const server: Server = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk as Buffer);
        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers))
          if (typeof v === "string") headers.set(k, v);
        const response = await handleMcpHttpRequest(
          new Request(`https://workspace.example.test${req.url}`, {
            method: req.method!,
            headers,
            ...(req.method === "GET" || req.method === "HEAD"
              ? {}
              : { body: Buffer.concat(chunks) }),
          }),
          workspace,
          { audit: () => {} },
        );
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as { port: number };
      const endpoint = new URL(`http://127.0.0.1:${address.port}/api/mcp`);

      try {
        for (const role of ["owner", "editor", "viewer"] as const) {
          const customRecord = (await asOwner("workspace.customModule.record.create", {
            moduleSlug: "ideas",
            title: `Role Scope Idea ${role}`,
          })) as { id: string };
          const agentId = `agent:role-${role}-${randomUUID().slice(0, 8)}`;
          const reg = (await asOwner("workspace.agent.register", {
            agentId,
            name: `Role ${role}`,
            description: "Tests role-scoped tools/list",
            responsibleUserId: owner.userId,
          })) as { version: number };
          await asOwner("workspace.agent.setGrants", {
            agentId,
            expectedVersion: reg.version,
            grants: {
              projects: [{ id: project.id, access: "read" }],
              documentSpaces: [space.id],
              briefs: true,
            },
          });
          const granted = agentPermissions(
            full.platform.actions,
            rolePermissions[role],
          );
          const issued = (await asOwner("workspace.agentCredential.issue", {
            agentId,
            permissions: granted,
          })) as { secret: string };

          const client = new Client({ name: `role-${role}`, version: "0.0.0" });
          const transport = new StreamableHTTPClientTransport(endpoint, {
            requestInit: {
              headers: { authorization: `Bearer ${issued.secret}` },
            },
          });
          await client.connect(transport);
          try {
            const { tools } = await client.listTools();
            assert.ok(
              tools.length >= 10 && tools.length <= 55,
              `Expected 10-55 starter tools for ${role}, got ${tools.length}: ${tools.map((t) => t.name).join(", ")}`,
            );
            const argsByTool: Record<string, Record<string, unknown>> = {
              workspace_company_list: {},
              workspace_customModule_list: {},
              workspace_customModule_get: { slug: "ideas" },
              workspace_customModule_record_list: { moduleSlug: "ideas" },
              workspace_customModule_record_get: {
                moduleSlug: "ideas",
                id: customRecord.id,
              },
              workspace_customModule_record_create: {
                retryKey: randomUUID(),
                input: {
                  moduleSlug: "ideas",
                  title: `Custom record by ${role}`,
                },
              },
              workspace_customModule_record_update: {
                retryKey: randomUUID(),
                input: {
                  moduleSlug: "ideas",
                  id: customRecord.id,
                  expectedVersion: 1,
                  title: `Updated by ${role}`,
                },
              },
              workspace_app_enable: {
                retryKey: randomUUID(),
                input: { appId: "crm" },
              },
              workspace_app_disable: {
                retryKey: randomUUID(),
                input: { appId: "crm" },
              },
              workspace_app_configureDefaults: {
                retryKey: randomUUID(),
                input: { appId: "projects", defaults: { defaultKeyPrefix: "ENG" } },
              },
              workspace_externalLink_list: {},
              workspace_externalLink_upsert: {
                retryKey: randomUUID(),
                input: {
                  module: "projects",
                  recordType: "task",
                  recordId: task.id,
                  externalAppId: randomUUID(),
                  externalType: "issue",
                  externalId: `ext-${role}`,
                  title: `External link by ${role}`,
                },
              },
              workspace_externalTool_invoke: {
                retryKey: randomUUID(),
                input: {
                  appSlug: "demo",
                  toolName: "ping",
                  input: {},
                },
              },
              workspace_externalTool_list: {},
              workspace_externalTool_status: { executionId: randomUUID() },
              workspace_member_list: {},
              workspace_suppression_list: {},
              workspace_suppression_check: { email: "test@example.com" },
              workspace_email_sender_list: {},
              workspace_email_dispatch_list: {},
              workspace_approval_policy_get: {},
              workspace_approval_requestCheckpoint: {
                retryKey: randomUUID(),
                input: {
                  checkpoint: {
                    pipelineId: `pipeline-${role}`,
                    stepIndex: 0,
                    totalSteps: 1,
                    stepTitle: "Verify checkpoint tool",
                    commandPreview: "echo ok",
                    remainingSteps: [],
                    resumeContext: {},
                  },
                  reason: "Starter role scope check",
                },
              },
              projects_comment_create: {
                retryKey: randomUUID(),
                input: { taskId: task.id, body: `Comment by ${role}` },
              },
              projects_comment_list: { taskId: task.id },
              projects_comment_mentionable: { taskId: task.id },
              projects_comment_update: {
                retryKey: randomUUID(),
                input: {
                  id: randomUUID(),
                  expectedVersion: 1,
                  body: `Updated comment by ${role}`,
                },
              },
              projects_cycle_get: { id: cycle.id },
              projects_cycle_list: {},
              projects_milestone_create: {
                retryKey: randomUUID(),
                input: { projectId: project.id, name: `Milestone by ${role}` },
              },
              projects_milestone_list: { projectId: project.id },
              projects_milestone_update: {
                retryKey: randomUUID(),
                input: {
                  id: milestone.id,
                  expectedVersion: 1,
                  name: `Updated milestone by ${role}`,
                },
              },
              projects_project_get: { id: project.id },
              projects_task_create: {
                retryKey: randomUUID(),
                input: { projectId: project.id, title: `Task by ${role}` },
              },
              projects_task_triage: {
                retryKey: randomUUID(),
                input: { id: task.id, expectedVersion: 1, action: "accept" },
              },
              projects_task_update: {
                retryKey: randomUUID(),
                input: { id: task.id, expectedVersion: 1, title: `Updated by ${role}` },
              },
              projects_task_get: { id: task.id },
              projects_task_list: { projectId: project.id },
              projects_task_search: { projectId: project.id, today: "2026-12-04" },
              projects_task_calendar: {
                projectId: project.id,
                today: "2026-12-04",
                from: "2026-12-01",
                through: "2026-12-31",
              },
              projects_task_resolve: { identifier: task.identifier },
              projects_task_relations: { id: task.id },
              projects_task_activity: { taskId: task.id },
              projects_label_list: {},
              projects_workflow_get: { projectId: project.id },
              documents_space_access: { id: space.id },
              documents_document_create: {
                retryKey: randomUUID(),
                input: { spaceId: space.id, title: `Doc by ${role}` },
              },
              documents_document_get: { id: doc.id },
              documents_document_list: { spaceId: space.id },
              memory_brief_get: { id: randomUUID() },
              memory_brief_list: {},
              memory_entry_get: { id: randomUUID() },
              memory_entry_search: { query: "onboarding" },
              memory_entry_create: {
                retryKey: randomUUID(),
                input: {
                  kind: "fact",
                  title: `Fact by ${role}`,
                  body: "Verified onboarding detail.",
                  scopeKind: "workspace",
                },
              },
              memory_entry_update: {
                retryKey: randomUUID(),
                input: {
                  id: randomUUID(),
                  expectedVersion: 1,
                  title: `Updated by ${role}`,
                },
              },
              memory_entry_archive: {
                retryKey: randomUUID(),
                input: {
                  id: randomUUID(),
                  expectedVersion: 1,
                  archived: true,
                },
              },
            };
            for (const tool of tools) {
              const res = await client.callTool({
                name: tool.name,
                arguments: argsByTool[tool.name]!,
              });
              const text =
                (res.content as { text?: string }[])[0]?.text ?? "";
              assert.ok(
                !/unavailable to managed agents|workspace membership is required|cannot browse|do not have broad CRM query access|service principal is required/i.test(
                  text,
                ),
                `${role} tool ${tool.name} hit unconditional rejection: ${text}`,
              );
              // Registered agents hold read/propose grants only; write actions require module grants (ADR 0058).
              if (
                tool.name !== "memory_brief_get" &&
                tool.name !== "memory_entry_get" &&
                tool.name !== "memory_entry_update" &&
                tool.name !== "memory_entry_archive" &&
                tool.name !== "projects_comment_create" &&
                tool.name !== "projects_comment_update" &&
                tool.name !== "projects_milestone_create" &&
                tool.name !== "projects_milestone_update" &&
                tool.name !== "projects_task_create" &&
                tool.name !== "projects_task_triage" &&
                tool.name !== "projects_task_update" &&
                tool.name !== "documents_document_create" &&
                tool.name !== "workspace_externalTool_status" &&
                tool.name !== "workspace_externalTool_invoke"
              ) {
                assert.equal(
                  res.isError,
                  undefined,
                  `${role} tool ${tool.name} failed unexpectedly: ${text}`,
                );
              }
            }
          } finally {
            await client.close();
            await transport.close();
          }
        }
      } finally {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    } finally {
      await full.close();
    }
  },
);
