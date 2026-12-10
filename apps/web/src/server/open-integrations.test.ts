import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import {
  Client,
  StreamableHTTPClientTransport,
} from "@modelcontextprotocol/client";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  AutomationCatalog,
  AutomationRun,
  BUNDLED_INTEGRATION_PACKS,
  CompanyRecord,
  ConfigurationRevision,
  DealRecord,
  ExternalAppCatalogState,
  ExternalAppInstallResult,
  ExternalAppView,
  ExternalToolDescriptor,
  ExternalToolExecutionView,
  ExternalToolPort,
  InvokeExternalToolResult,
  IssuedPersonalToken,
  PendingApprovalOutcome,
  ProjectRecord,
  TaskRecord,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceExternalLink,
  type AutomationDraft,
} from "@owneverything/contracts";
import {
  ActionError,
  coreSchema,
  safeOutboundFetch,
  setWorkspaceAppEnabled,
  validateOutboundTarget,
} from "@owneverything/core";
import { setMembership } from "@owneverything/core/auth/admin";
import { corePlugins, handleInboundHook } from "@owneverything/host/server";
import { handleMcpHttpRequest, type McpWorkspace } from "@owneverything/mcp";
import { createAutomationsPlugin } from "@owneverything/mod-automations/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import { serverPlugin as projects } from "@owneverything/mod-projects/server";
import {
  clearOutboundSuppressionCache,
  createRemotePluginsServerPlugin,
  runExternalToolWorkerStep,
} from "@owneverything/mod-remote-plugins/server";
import {
  externalApps,
  externalToolExecutions,
} from "@owneverything/mod-remote-plugins/schema";
import {
  call,
  createMember,
  createTestPlatform,
  skipWithoutDatabase,
  type TestPlatform,
} from "@owneverything/testing";
import { rolePermissions } from "./role-permissions.ts";

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

interface MockExternalServer {
  server: Server;
  port: number;
  hostPort: string;
  baseUrl: string;
  requests: RecordedRequest[];
  close(): Promise<void>;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): void {
  res.writeHead(status, {
    "content-type": "application/json",
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

async function startMockServer(
  handler: (
    req: IncomingMessage,
    res: ServerResponse,
    body: unknown,
    requests: RecordedRequest[],
  ) => void | Promise<void>,
): Promise<MockExternalServer> {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    const body = await readJsonBody(req);
    requests.push({
      method: req.method ?? "GET",
      url: req.url ?? "/",
      headers: { ...req.headers },
      body,
    });
    await handler(req, res, body, requests);
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", resolve),
  );
  const address = server.address() as { port: number };
  const port = address.port;
  return {
    server,
    port,
    hostPort: `127.0.0.1:${port}`,
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
    async close() {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

interface MockSuite {
  documenso: MockExternalServer & { sendRequests: RecordedRequest[] };
  posthog: MockExternalServer & { queryRequests: RecordedRequest[] };
  listmonk: MockExternalServer;
  calcom: MockExternalServer;
  formbricks: MockExternalServer;
  n8n: MockExternalServer & { mcpCalls: RecordedRequest[] };
  allHostPorts: string;
  closeAll(): Promise<void>;
}

async function startAllMockServers(): Promise<MockSuite> {
  const documensoSendRequests: RecordedRequest[] = [];
  const documensoBase = await startMockServer((req, res, body, requests) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/v1/documents") {
      sendJson(res, 200, {
        documents: [{ id: "doc-9001", title: "Enterprise MSA", status: "DRAFT" }],
        totalPages: 1,
      });
      return;
    }
    const sendMatch = /^\/api\/v1\/documents\/([^/]+)\/send$/.exec(url.pathname);
    if (req.method === "POST" && sendMatch) {
      documensoSendRequests.push(requests.at(-1)!);
      const docId = decodeURIComponent(sendMatch[1]!);
      sendJson(res, 200, {
        id: docId,
        title: "Enterprise MSA",
        status: "PENDING",
        internalAuditSecret: "should-be-stripped-by-pick",
      });
      return;
    }
    const getMatch = /^\/api\/v1\/documents\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && getMatch) {
      sendJson(res, 200, {
        id: decodeURIComponent(getMatch[1]!),
        title: "Enterprise MSA",
        status: "PENDING",
        recipients: [{ email: "buyer@acme.test", signingStatus: "NOT_SIGNED" }],
      });
      return;
    }
    sendJson(res, 404, { error: `Unhandled Documenso path ${url.pathname}` });
  });

  const posthogQueryRequests: RecordedRequest[] = [];
  const posthogBase = await startMockServer((req, res, body, requests) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/users/@me/") {
      sendJson(res, 200, { email: "analytics@example.test" });
      return;
    }
    if (
      req.method === "POST" &&
      /^\/api\/projects\/[^/]+\/query\/$/.test(url.pathname)
    ) {
      posthogQueryRequests.push(requests.at(-1)!);
      const queryPayload = body as {
        query?: { kind?: string; query?: string };
      } | null;
      sendJson(res, 200, {
        columns: ["event", "total"],
        results: [
          ["deal_viewed", 42],
          ["contract_opened", 17],
        ],
        hogql: queryPayload?.query?.query ?? "",
        unpickedDebugField: "must-not-appear-in-projected-output",
      });
      return;
    }
    if (
      req.method === "GET" &&
      /^\/api\/projects\/[^/]+\/insights\/$/.test(url.pathname)
    ) {
      sendJson(res, 200, { results: [{ id: 1, name: "Weekly Active Deals" }], count: 1 });
      return;
    }
    if (req.method === "POST" && url.pathname === "/capture/") {
      sendJson(res, 200, { status: 1 });
      return;
    }
    sendJson(res, 404, { error: `Unhandled PostHog path ${url.pathname}` });
  });

  const listmonk = await startMockServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/health") {
      sendJson(res, 200, { data: true });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/lists") {
      sendJson(res, 200, {
        data: { results: [{ id: 1, name: "Customer Updates" }], total: 1 },
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/campaigns") {
      sendJson(res, 200, { data: { results: [], total: 0 } });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/subscribers") {
      sendJson(res, 200, {
        data: { id: 101, email: "buyer@acme.test", status: "enabled" },
      });
      return;
    }
    if (
      req.method === "PUT" &&
      /^\/api\/campaigns\/[^/]+\/status$/.test(url.pathname)
    ) {
      sendJson(res, 200, {
        data: { id: 7, name: "Q4 Launch", status: "running" },
      });
      return;
    }
    sendJson(res, 404, { error: `Unhandled Listmonk path ${url.pathname}` });
  });

  const calcom = await startMockServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/v2/me") {
      sendJson(res, 200, { status: "success", data: { id: 1 } });
      return;
    }
    if (req.method === "GET" && url.pathname === "/v2/bookings") {
      sendJson(res, 200, {
        status: "success",
        data: [{ uid: "bk-1", title: "Kickoff Call" }],
      });
      return;
    }
    if (req.method === "GET" && url.pathname === "/v2/event-types") {
      sendJson(res, 200, { status: "success", data: [{ id: 10, slug: "demo" }] });
      return;
    }
    const cancelMatch = /^\/v2\/bookings\/([^/]+)\/cancel$/.exec(url.pathname);
    if (req.method === "POST" && cancelMatch) {
      sendJson(res, 200, {
        status: "success",
        data: {
          uid: decodeURIComponent(cancelMatch[1]!),
          status: "cancelled",
          title: "Kickoff Call",
        },
      });
      return;
    }
    sendJson(res, 404, { error: `Unhandled Cal.com path ${url.pathname}` });
  });

  const formbricks = await startMockServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/api/v1/management/surveys") {
      sendJson(res, 200, { data: [{ id: "srv-1", name: "Onboarding NPS" }] });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/v1/management/responses") {
      sendJson(res, 200, { data: [] });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/v1/management/webhooks") {
      sendJson(res, 200, {
        data: {
          id: "wh-1",
          url: "https://workspace.example.test/api/hooks/test",
          triggers: ["responseFinished"],
        },
      });
      return;
    }
    sendJson(res, 404, { error: `Unhandled Formbricks path ${url.pathname}` });
  });

  const n8nMcpCalls: RecordedRequest[] = [];
  const n8nBase = await startMockServer((req, res, body, requests) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/healthz") {
      sendJson(res, 200, { status: "ok" });
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/v1/workflows") {
      sendJson(res, 200, {
        data: [{ id: "wf-1", name: "Customer Onboarding Sync", active: true }],
      });
      return;
    }
    if (req.method === "POST" && url.pathname.startsWith("/webhook/")) {
      sendJson(res, 200, { ok: true, executionId: "n8n-exec-1" });
      return;
    }
    if (req.method === "POST" && url.pathname === "/mcp") {
      const rpc = body as {
        jsonrpc?: string;
        id?: string | number;
        method?: string;
        params?: Record<string, unknown>;
      } | null;
      if (rpc?.method === "initialize") {
        sendJson(
          res,
          200,
          {
            jsonrpc: "2.0",
            id: rpc.id ?? 1,
            result: {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "mock-n8n-mcp", version: "1.0.0" },
            },
          },
          { "Mcp-Session-Id": "mock-n8n-session-1" },
        );
        return;
      }
      if (rpc?.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (rpc?.method === "tools/list") {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: rpc.id ?? 2,
          result: {
            tools: [
              {
                name: "run_workflow",
                description: "Execute an n8n workflow via Streamable HTTP MCP.",
                inputSchema: {
                  type: "object",
                  properties: {
                    workflowId: { type: "string" },
                  },
                  required: ["workflowId"],
                },
              },
            ],
          },
        });
        return;
      }
      if (rpc?.method === "tools/call") {
        n8nMcpCalls.push(requests.at(-1)!);
        const toolName = String(rpc.params?.["name"] ?? "");
        const toolArgs = (rpc.params?.["arguments"] ?? {}) as Record<
          string,
          unknown
        >;
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: rpc.id ?? 3,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  toolName,
                  workflowId: toolArgs["workflowId"] ?? null,
                  executionId: "mcp-exec-77",
                  status: "succeeded",
                }),
              },
            ],
            structuredContent: {
              toolName,
              workflowId: toolArgs["workflowId"] ?? null,
              executionId: "mcp-exec-77",
              status: "succeeded",
            },
          },
        });
        return;
      }
      sendJson(res, 400, {
        jsonrpc: "2.0",
        id: rpc?.id ?? null,
        error: { code: -32601, message: `Unsupported MCP method: ${rpc?.method}` },
      });
      return;
    }
    sendJson(res, 404, { error: `Unhandled n8n path ${url.pathname}` });
  });

  const servers = [
    documensoBase,
    posthogBase,
    listmonk,
    calcom,
    formbricks,
    n8nBase,
  ];
  return {
    documenso: { ...documensoBase, sendRequests: documensoSendRequests },
    posthog: { ...posthogBase, queryRequests: posthogQueryRequests },
    listmonk,
    calcom,
    formbricks,
    n8n: { ...n8nBase, mcpCalls: n8nMcpCalls },
    allHostPorts: servers.map((s) => s.hostPort).join(","),
    async closeAll() {
      await Promise.all(servers.map((s) => s.close()));
    },
  };
}

function withAllowedPrivateHosts<T>(
  value: string | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const previous = process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"];
  if (value === undefined) {
    delete process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"];
  } else {
    process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"] = value;
  }
  return fn().finally(() => {
    if (previous === undefined) {
      delete process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"];
    } else {
      process.env["OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS"] = previous;
    }
  });
}

if (!process.env["DATABASE_URL"]) {
  test.skip(
    "INT-4 Open Integrations full Postgres end-to-end suite (set DATABASE_URL to run)",
    () => {},
  );
} else {
  const encryptionKey = randomBytes(32).toString("base64");
  const baseURL = "https://workspace.example.test";

  let t: TestPlatform;
  let mocks: MockSuite;
  let mcpServer: Server;
  let mcpGatewayUrl = "";
  let currentOrg = "";

  const mcpWorkspace = (organizationId: string): McpWorkspace => ({
    config: { organizationId, baseURL },
    platform: t.platform,
    rolePermissions,
  });

  before(async () => {
    mocks = await startAllMockServers();

    mcpServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
      }
      const response = await handleMcpHttpRequest(
        new Request(`${baseURL}${req.url}`, {
          method: req.method!,
          headers,
          ...(chunks.length > 0 ? { body: Buffer.concat(chunks) } : {}),
        }),
        mcpWorkspace(currentOrg),
        { audit: () => {} },
      );
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    });
    await new Promise<void>((resolve) =>
      mcpServer.listen(0, "127.0.0.1", resolve),
    );
    const address = mcpServer.address() as { port: number };
    mcpGatewayUrl = `http://127.0.0.1:${address.port}/api/mcp`;

    t = await createTestPlatform({
      plugins: [
        ...corePlugins,
        crm,
        projects,
        createAutomationsPlugin({ rolePermissions, events: [] }),
        createRemotePluginsServerPlugin({
          rolePermissions,
          externalAppGatewayUrl: mcpGatewayUrl,
          encryptionKey,
        }),
      ],
    });
  });

  after(async () => {
    if (mcpServer) {
      mcpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
    }
    if (mocks) {
      await mocks.closeAll();
    }
    await t?.close();
  });

  test(
    "INT-4.1 Cloud vs. 2-Container Self-Hosted SSRF policy enforces OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS and unconditionally blocks metadata and *.internal",
    skipWithoutDatabase(),
    async () => {
      const org = `open-int-ssrf-${randomUUID()}`;
      const owner = await createMember(t.platform, org, "owner", {
        rolePermissions,
      });
      const executeOwner = call(t.platform, owner.principal);

      // Install PostHog pointed at local mock server so we can also assert live tool execution policy.
      await executeOwner("workspace.externalApp.install", {
        manifest: BUNDLED_INTEGRATION_PACKS["posthog"],
        baseUrl: mocks.posthog.baseUrl,
        enabled: true,
        trustTier: "curated",
        secrets: { apiKey: "phx_ssrf_test_key" },
      });

      const externalToolService = t.platform.ports.get(ExternalToolPort);
      assert.ok(externalToolService);

      // 1. Cloud mode (OWNEVERYTHING_ALLOWED_PRIVATE_HOSTS unset): rejects private/loopback targets.
      await withAllowedPrivateHosts(undefined, async () => {
        await assert.rejects(
          () =>
            safeOutboundFetch(
              `${mocks.posthog.baseUrl}/api/users/@me/`,
              { method: "GET" },
              { useEnvAllowedPrivateHosts: true },
            ),
          /Blocked loopback|loopback/i,
        );
        await assert.rejects(
          () =>
            validateOutboundTarget("http://10.0.0.15:8080/health", {
              useEnvAllowedPrivateHosts: true,
            }),
          /private network/i,
        );
        await assert.rejects(
          () =>
            validateOutboundTarget("http://169.254.169.254/latest/meta-data/", {
              useEnvAllowedPrivateHosts: true,
            }),
          /link-local|metadata/i,
        );
        await assert.rejects(
          () =>
            validateOutboundTarget("http://metadata.google.internal/", {
              useEnvAllowedPrivateHosts: true,
            }),
          /Blocked outbound host/i,
        );
        await assert.rejects(
          () =>
            validateOutboundTarget("http://postgres.internal:5432/", {
              useEnvAllowedPrivateHosts: true,
            }),
          /Blocked outbound host/i,
        );

        // Live external read tool execution against loopback fails in Cloud mode.
        const cloudReadResult = await externalToolService.executeReadTool(
          t.platform.db,
          org,
          {
            appSlug: "posthog",
            toolName: "run_query",
            input: { projectId: "42", query: "SELECT 1" },
            actor: owner.principal.actor,
          },
        );
        assert.equal(cloudReadResult.ok, false);
        assert.match(cloudReadResult.error ?? "", /loopback|Blocked/i);
      });

      // 2. 2-Container Self-Hosted mode: exact host:port allowed, unlisted port rejected,
      //    and cloud metadata + *.internal remain unconditionally blocked even if explicitly listed.
      await withAllowedPrivateHosts(
        `${mocks.posthog.hostPort},169.254.169.254:80,metadata.google.internal:80,sibling.internal:9000`,
        async () => {
          const allowedRes = await safeOutboundFetch(
            `${mocks.posthog.baseUrl}/api/users/@me/`,
            { method: "GET" },
            { useEnvAllowedPrivateHosts: true },
          );
          assert.equal(allowedRes.status, 200);
          await allowedRes.body?.cancel();

          // Exact host:port check: a different local port must still be blocked.
          await assert.rejects(
            () =>
              safeOutboundFetch(
                `${mocks.documenso.baseUrl}/api/v1/documents`,
                { method: "GET" },
                { useEnvAllowedPrivateHosts: true },
              ),
            /Blocked loopback|loopback/i,
          );

          // Unconditionally blocked targets stay blocked even when present in env allowlist.
          await assert.rejects(
            () =>
              validateOutboundTarget(
                "http://169.254.169.254/latest/meta-data/",
                { useEnvAllowedPrivateHosts: true },
              ),
            /link-local|metadata/i,
          );
          await assert.rejects(
            () =>
              validateOutboundTarget(
                "http://metadata.google.internal/computeMetadata/v1/",
                { useEnvAllowedPrivateHosts: true },
              ),
            /Blocked outbound host/i,
          );
          await assert.rejects(
            () =>
              validateOutboundTarget("http://sibling.internal:9000/api", {
                useEnvAllowedPrivateHosts: true,
              }),
            /Blocked outbound host/i,
          );

          // Live external read tool execution now succeeds against allowlisted 127.0.0.1:<port>.
          const selfHostedReadResult =
            await externalToolService.executeReadTool(t.platform.db, org, {
              appSlug: "posthog",
              toolName: "run_query",
              input: { projectId: "42", query: "SELECT 1" },
              actor: owner.principal.actor,
            });
          assert.equal(selfHostedReadResult.ok, true);
          assert.deepEqual(selfHostedReadResult.result, {
            columns: ["event", "total"],
            results: [
              ["deal_viewed", 42],
              ["contract_opened", 17],
            ],
          });
        },
      );
    },
  );

  test(
    "INT-4.2 All 6 curated starter packs install, seed defaultApproval, expose ADR 0064 mcpNames, resolve curated verifiedRead, and execute n8n Streamable HTTP MCP",
    skipWithoutDatabase(),
    async () => {
      const org = `open-int-packs-${randomUUID()}`;
      const owner = await createMember(t.platform, org, "owner", {
        rolePermissions,
      });
      const executeOwner = call(t.platform, owner.principal);

      assert.deepEqual(
        Object.keys(BUNDLED_INTEGRATION_PACKS).sort(),
        [
          "calcom",
          "documenso",
          "formbricks",
          "instantly",
          "listmonk",
          "n8n",
          "posthog",
          "umami",
        ],
      );

      const n8nPinnedHash = createHash("sha256")
        .update("mock-n8n-run-workflow-v1")
        .digest("hex");

      const installedApps = {
        documenso: ExternalAppInstallResult.parse(
          await executeOwner("workspace.externalApp.install", {
            manifest: BUNDLED_INTEGRATION_PACKS["documenso"],
            baseUrl: mocks.documenso.baseUrl,
            enabled: true,
            trustTier: "curated",
            secrets: {
              apiKey: "doc_api_key_secret_12345",
              webhookSecret: "doc_whsec_secret_12345",
            },
          }),
        ),
        calcom: ExternalAppInstallResult.parse(
          await executeOwner("workspace.externalApp.install", {
            manifest: BUNDLED_INTEGRATION_PACKS["calcom"],
            baseUrl: mocks.calcom.baseUrl,
            enabled: true,
            trustTier: "curated",
            secrets: {
              apiKey: "cal_live_secret_12345",
              webhookSecret: "cal_whsec_secret_12345",
            },
          }),
        ),
        listmonk: ExternalAppInstallResult.parse(
          await executeOwner("workspace.externalApp.install", {
            manifest: BUNDLED_INTEGRATION_PACKS["listmonk"],
            baseUrl: mocks.listmonk.baseUrl,
            enabled: true,
            trustTier: "curated",
            config: { username: "api-bot" },
            secrets: {
              apiToken: "listmonk_token_secret_12345",
              webhookSecret: "listmonk_bearer_secret_12345",
            },
          }),
        ),
        posthog: ExternalAppInstallResult.parse(
          await executeOwner("workspace.externalApp.install", {
            manifest: BUNDLED_INTEGRATION_PACKS["posthog"],
            baseUrl: mocks.posthog.baseUrl,
            enabled: true,
            trustTier: "curated",
            config: { projectApiKey: "phc_project_capture_key" },
            secrets: {
              apiKey: "phx_personal_secret_12345",
              webhookSecret: "ph_wh_secret_12345",
            },
          }),
        ),
        formbricks: ExternalAppInstallResult.parse(
          await executeOwner("workspace.externalApp.install", {
            manifest: BUNDLED_INTEGRATION_PACKS["formbricks"],
            baseUrl: mocks.formbricks.baseUrl,
            enabled: true,
            trustTier: "curated",
            secrets: {
              apiKey: "fb_mgmt_secret_12345",
              webhookSecret: `whsec_${randomBytes(24).toString("base64")}`,
            },
          }),
        ),
        n8n: ExternalAppInstallResult.parse(
          await executeOwner("workspace.externalApp.install", {
            manifest: BUNDLED_INTEGRATION_PACKS["n8n"],
            baseUrl: mocks.n8n.baseUrl,
            enabled: true,
            trustTier: "curated",
            secrets: {
              apiKey: "n8n_api_secret_12345",
              webhookSecret: "n8n_wh_secret_12345",
            },
            confirmedMcpToolHashes: {
              run_workflow: n8nPinnedHash,
            },
          }),
        ),
      };

      const catalogState = ExternalAppCatalogState.parse(
        await executeOwner("workspace.externalApp.list", {}),
      );
      assert.equal(catalogState.supported, true);
      assert.equal(catalogState.apps.length, 6);
      for (const app of catalogState.apps) {
        assert.equal(app.schemaVersion, 2);
        assert.equal(app.trustTier, "curated");
        assert.equal(app.enabled, true);
        assert.ok(
          app.inboundHookPath?.startsWith("/api/hooks/oe_hook_"),
          `Expected inboundHookPath for ${app.slug}`,
        );
      }

      // Verify defaultApproval: "always_approve" is seeded in Postgres on documenso.send_envelope & listmonk.send_campaign.
      const [documensoRow] = await t.platform.db
        .select({ toolApprovalOverrides: externalApps.toolApprovalOverrides })
        .from(externalApps)
        .where(
          and(
            eq(externalApps.organizationId, org),
            eq(externalApps.id, installedApps.documenso.app.id),
          ),
        );
      assert.equal(
        documensoRow?.toolApprovalOverrides["ext.documenso.send_envelope"],
        "always_approve",
      );

      const [listmonkRow] = await t.platform.db
        .select({ toolApprovalOverrides: externalApps.toolApprovalOverrides })
        .from(externalApps)
        .where(
          and(
            eq(externalApps.organizationId, org),
            eq(externalApps.id, installedApps.listmonk.app.id),
          ),
        );
      assert.equal(
        listmonkRow?.toolApprovalOverrides["ext.listmonk.send_campaign"],
        "always_approve",
      );

      // Verify workspace.externalTool.list exposes all expected tools with ADR 0064 mcpNames.
      const toolListResult = z
        .object({ tools: z.array(ExternalToolDescriptor) })
        .parse(await executeOwner("workspace.externalTool.list", {}));

      const byCanonical = new Map(
        toolListResult.tools.map((tool) => [tool.canonicalName, tool]),
      );

      const expectedCanonicalToMcp: Record<string, string> = {
        "ext.documenso.list_documents": "ext_documenso_list_documents",
        "ext.documenso.get_document": "ext_documenso_get_document",
        "ext.documenso.send_envelope": "ext_documenso_send_envelope",
        "ext.calcom.list_bookings": "ext_calcom_list_bookings",
        "ext.calcom.get_event_types": "ext_calcom_get_event_types",
        "ext.calcom.cancel_booking": "ext_calcom_cancel_booking",
        "ext.listmonk.list_lists": "ext_listmonk_list_lists",
        "ext.listmonk.list_campaigns": "ext_listmonk_list_campaigns",
        "ext.listmonk.add_subscriber": "ext_listmonk_add_subscriber",
        "ext.listmonk.send_campaign": "ext_listmonk_send_campaign",
        "ext.posthog.run_query": "ext_posthog_run_query",
        "ext.posthog.list_insights": "ext_posthog_list_insights",
        "ext.posthog.capture_event": "ext_posthog_capture_event",
        "ext.formbricks.list_surveys": "ext_formbricks_list_surveys",
        "ext.formbricks.list_responses": "ext_formbricks_list_responses",
        "ext.formbricks.create_webhook": "ext_formbricks_create_webhook",
        "ext.n8n.list_workflows": "ext_n8n_list_workflows",
        "ext.n8n.trigger_webhook": "ext_n8n_trigger_webhook",
        "ext.n8n.run_workflow": "ext_n8n_run_workflow",
      };

      for (const [canonicalName, expectedMcpName] of Object.entries(
        expectedCanonicalToMcp,
      )) {
        const descriptor = byCanonical.get(canonicalName);
        assert.ok(descriptor, `Missing expected external tool ${canonicalName}`);
        assert.equal(descriptor.mcpName, expectedMcpName);
      }

      // Curated defaultApproval: "always_approve" tools.
      assert.equal(
        byCanonical.get("ext.documenso.send_envelope")?.defaultApproval,
        "always_approve",
      );
      assert.equal(
        byCanonical.get("ext.listmonk.send_campaign")?.defaultApproval,
        "always_approve",
      );

      // PostHog POST query resolves as riskTier: "read" with verifiedRead: true for curated tier.
      const posthogRunQuery = byCanonical.get("ext.posthog.run_query");
      assert.equal(posthogRunQuery?.riskTier, "read");
      assert.equal(posthogRunQuery?.verifiedRead, true);

      // Exercise n8n mock Streamable HTTP MCP endpoint via workspace.externalTool.invoke + worker.
      await withAllowedPrivateHosts(mocks.allHostPorts, async () => {
        const initialMcpCalls = mocks.n8n.mcpCalls.length;
        const invoked = InvokeExternalToolResult.parse(
          await executeOwner("workspace.externalTool.invoke", {
            appSlug: "n8n",
            toolName: "run_workflow",
            input: { workflowId: "wf-1" },
          }),
        );
        assert.equal(invoked.status, "queued");
        assert.ok(invoked.executionId);

        const didWork = await runExternalToolWorkerStep({
          db: t.platform.db,
          bus: t.platform.events,
          organizationId: org,
          encryptionKey,
        });
        assert.equal(didWork, true);
        assert.equal(mocks.n8n.mcpCalls.length, initialMcpCalls + 1);
        assert.equal(
          mocks.n8n.mcpCalls.at(-1)?.headers["x-n8n-api-key"],
          "n8n_api_secret_12345",
        );

        const execView = ExternalToolExecutionView.parse(
          await executeOwner("workspace.externalTool.status", {
            executionId: invoked.executionId,
          }),
        );
        assert.equal(execView.status, "succeeded");
        assert.equal(execView.source, "mcp");
        assert.deepEqual(
          (execView.result as { structuredContent?: unknown })
            ?.structuredContent,
          {
            toolName: "run_workflow",
            workflowId: "wf-1",
            executionId: "mcp-exec-77",
            status: "succeeded",
          },
        );
      });
    },
  );

  test(
    "INT-4.3 90-second Hero Loop: Personal AI MCP -> PostHog verifiedRead -> Documenso always_approve -> Approvals Inbox -> Worker + ExternalLink -> Signed /api/hooks/$hookToken -> Automation Task + Dedupe + Un-enabled Ignored",
    skipWithoutDatabase(),
    async () => {
      const org = `open-int-hero-${randomUUID()}`;
      currentOrg = org;
      const owner = await createMember(t.platform, org, "owner", {
        rolePermissions,
      });
      const executeOwner = call(t.platform, owner.principal);

      // Enable CRM, Projects, and Automations for the hero loop workspace.
      await setWorkspaceAppEnabled(t.platform.db, org, "crm", true);
      await setWorkspaceAppEnabled(t.platform.db, org, "projects", true);
      await setWorkspaceAppEnabled(t.platform.db, org, "automations", true);

      // Seed a real CRM Company, CRM Deal, and Onboarding Project.
      const company = CompanyRecord.parse(
        await executeOwner("crm.company.create", {
          name: "Acme Open Integrations Corp",
        }),
      );
      const deal = DealRecord.parse(
        await executeOwner("crm.deal.create", {
          name: "Acme Enterprise Annual",
          companyId: company.id,
          valueMinor: 4800000,
          currency: "USD",
          stage: "proposal",
        }),
      );
      const project = ProjectRecord.parse(
        await executeOwner("projects.project.create", {
          name: "Customer Onboarding",
          ownerId: owner.userId,
          companyId: company.id,
        }),
      );

      // Install PostHog, Documenso, and Listmonk curated packs pointing at local mock servers.
      const documensoApiKey = `doc_hero_api_${randomUUID()}`;
      const documensoWebhookSecret = `doc_hero_whsec_${randomUUID()}`;
      const posthogApiKey = `phx_hero_api_${randomUUID()}`;

      await executeOwner("workspace.externalApp.install", {
        manifest: BUNDLED_INTEGRATION_PACKS["posthog"],
        baseUrl: mocks.posthog.baseUrl,
        enabled: true,
        trustTier: "curated",
        secrets: { apiKey: posthogApiKey },
      });
      const installedDocumenso = ExternalAppInstallResult.parse(
        await executeOwner("workspace.externalApp.install", {
          manifest: BUNDLED_INTEGRATION_PACKS["documenso"],
          baseUrl: mocks.documenso.baseUrl,
          enabled: true,
          trustTier: "curated",
          secrets: {
            apiKey: documensoApiKey,
            webhookSecret: documensoWebhookSecret,
          },
        }),
      );
      await executeOwner("workspace.externalApp.install", {
        manifest: BUNDLED_INTEGRATION_PACKS["listmonk"],
        baseUrl: mocks.listmonk.baseUrl,
        enabled: true,
        trustTier: "curated",
        config: { username: "hero-bot" },
        secrets: { apiToken: `listmonk_hero_${randomUUID()}` },
      });

      assert.ok(installedDocumenso.app.inboundHookPath);
      const hookToken = installedDocumenso.app.inboundHookPath.slice(
        "/api/hooks/".length,
      );
      assert.ok(hookToken.startsWith("oe_hook_"));

      // Issue a real Personal AI Connection token (oe_user_...) for the owner.
      const personalToken = IssuedPersonalToken.parse(
        await executeOwner("workspace.personalToken.issue", {
          name: "Hero Loop Personal AI",
          expiresAt: null,
        }),
      );
      assert.ok(personalToken.secret?.startsWith("oe_user_"));
      const personalSecret = personalToken.secret;

      try {
        await withAllowedPrivateHosts(mocks.allHostPorts, async () => {
        const documensoSendsBefore = mocks.documenso.sendRequests.length;
        const posthogQueriesBefore = mocks.posthog.queryRequests.length;

        // 1. Connect MCP Client over StreamableHTTPClientTransport to /api/mcp.
        const client = new Client({
          name: "open-integrations-hero-test",
          version: "1.0.0",
        });
        const transport = new StreamableHTTPClientTransport(
          new URL(mcpGatewayUrl),
          {
            requestInit: {
              headers: {
                authorization: `Bearer ${personalSecret}`,
              },
            },
          },
        );
        await client.connect(transport);
        let pendingApprovalId = "";
        try {
          const listed = await client.listTools();
          const listedNames = listed.tools.map((tool) => tool.name);
          assert.ok(listedNames.includes("actions_search"));
          const extSearch = await client.callTool({
            name: "actions_search",
            arguments: { app: "ext" },
          });
          assert.equal(extSearch.isError, undefined);
          const extSearchBody = JSON.parse(
            (extSearch.content as { type: string; text?: string }[])[0]?.text ??
              "{}",
          ) as { actions: Array<{ name: string }> };
          const toolNames = extSearchBody.actions.map((tool) => tool.name);
          assert.ok(toolNames.includes("ext_posthog_run_query"));
          assert.ok(toolNames.includes("ext_documenso_send_envelope"));
          assert.ok(toolNames.includes("ext_listmonk_send_campaign"));

          // 2. Call ext_posthog_run_query (curated POST verifiedRead) -> runs inline without approval!
          const queryCall = await client.callTool({
            name: "ext_posthog_run_query",
            arguments: {
              projectId: "42",
              query: "SELECT event, count() AS total FROM events GROUP BY event",
            },
          });
          assert.equal(queryCall.isError, undefined);
          assert.equal(
            mocks.posthog.queryRequests.length,
            posthogQueriesBefore + 1,
          );
          assert.equal(
            mocks.posthog.queryRequests.at(-1)?.headers["authorization"],
            `Bearer ${posthogApiKey}`,
          );
          const queryText =
            (queryCall.content as { type: string; text?: string }[])[0]
              ?.text ?? "{}";
          const queryResult = JSON.parse(queryText) as Record<string, unknown>;
          assert.deepEqual(queryResult, {
            columns: ["event", "total"],
            results: [
              ["deal_viewed", 42],
              ["contract_opened", 17],
            ],
          });
          assert.equal("unpickedDebugField" in queryResult, false);

          // 3. Call ext_documenso_send_envelope (curated defaultApproval: "always_approve") ->
          //    pauses for approval and does NOT send any HTTP request to Documenso yet!
          const sendCall = await client.callTool({
            name: "ext_documenso_send_envelope",
            arguments: {
              retryKey: `hero-documenso-send-${randomUUID()}`,
              input: {
                documentId: "doc-9001",
                dealId: deal.id,
                title: "Enterprise MSA",
                sendEmail: true,
                sendCompletionEmails: true,
              },
            },
          });
          assert.equal(sendCall.isError, undefined);
          const sendText =
            (sendCall.content as { type: string; text?: string }[])[0]
              ?.text ?? "{}";
          const pending = PendingApprovalOutcome.parse(JSON.parse(sendText));
          assert.equal(pending.status, "pending_approval");
          pendingApprovalId = pending.approvalId;

          // Mock Documenso MUST NOT have received any send request before approval!
          assert.equal(
            mocks.documenso.sendRequests.length,
            documensoSendsBefore,
          );
        } finally {
          await client.close();
          await transport.close();
        }

        // 4. Approve via workspace.approval.approve -> enqueues remote_external_tool_executions
        //    without making any external HTTP call inside the Postgres transaction.
        const approvalsPage = WorkspaceApprovalPage.parse(
          await executeOwner("workspace.approval.list", { status: "pending" }),
        );
        const approvalRow = approvalsPage.rows.find(
          (row) => row.id === pendingApprovalId,
        );
        assert.ok(approvalRow);
        assert.equal(approvalRow.action, "workspace.externalTool.invoke");
        assert.equal(approvalRow.riskTier, "external_effect");

        const approved = WorkspaceApproval.parse(
          await executeOwner("workspace.approval.approve", {
            id: approvalRow.id,
            expectedVersion: approvalRow.version,
          }),
        );
        assert.equal(approved.status, "approved");

        const queuedRows = await t.platform.db
          .select()
          .from(externalToolExecutions)
          .where(
            and(
              eq(externalToolExecutions.organizationId, org),
              eq(externalToolExecutions.approvalId, approvalRow.id),
            ),
          );
        assert.equal(queuedRows.length, 1);
        const queuedExecution = queuedRows[0]!;
        assert.equal(queuedExecution.status, "queued");
        assert.equal(queuedExecution.appSlug, "documenso");
        assert.equal(queuedExecution.toolName, "send_envelope");

        // Still ZERO external HTTP requests made during workspace.approval.approve tx!
        assert.equal(mocks.documenso.sendRequests.length, documensoSendsBefore);

        // 5. Run runExternalToolWorkerStep -> executes POST /api/v1/documents/doc-9001/send ONCE,
        //    transitions execution to succeeded, and creates workspace_external_links on the CRM Deal.
        const ranStep = await runExternalToolWorkerStep({
          db: t.platform.db,
          bus: t.platform.events,
          organizationId: org,
          encryptionKey,
        });
        assert.equal(ranStep, true);
        assert.equal(
          mocks.documenso.sendRequests.length,
          documensoSendsBefore + 1,
        );
        const sentReq = mocks.documenso.sendRequests.at(-1)!;
        assert.equal(sentReq.method, "POST");
        assert.equal(sentReq.url, "/api/v1/documents/doc-9001/send");
        assert.equal(
          sentReq.headers["authorization"],
          `Bearer ${documensoApiKey}`,
        );
        assert.equal(sentReq.headers["x-owneverything-origin-workspace"], org);
        assert.deepEqual(sentReq.body, {
          sendEmail: true,
          sendCompletionEmails: true,
        });

        const statusAfterWorker = ExternalToolExecutionView.parse(
          await executeOwner("workspace.externalTool.status", {
            executionId: queuedExecution.id,
          }),
        );
        assert.equal(statusAfterWorker.status, "succeeded");
        assert.equal(statusAfterWorker.attempts, 1);
        assert.deepEqual(statusAfterWorker.result, {
          id: "doc-9001",
          title: "Enterprise MSA",
          status: "PENDING",
        });
        assert.ok(statusAfterWorker.externalLinkId);

        const linksAfterSend = z
          .array(WorkspaceExternalLink)
          .parse(
            await executeOwner("workspace.externalLink.list", {
              module: "crm",
              recordType: "deal",
              recordId: deal.id,
            }),
          );
        assert.equal(linksAfterSend.length, 1);
        assert.equal(linksAfterSend[0]!.id, statusAfterWorker.externalLinkId);
        assert.equal(
          linksAfterSend[0]!.externalAppId,
          installedDocumenso.app.id,
        );
        assert.equal(linksAfterSend[0]!.externalType, "envelope");
        assert.equal(linksAfterSend[0]!.externalId, "doc-9001");
        assert.equal(linksAfterSend[0]!.title, "Contract: Enterprise MSA");
        assert.equal(linksAfterSend[0]!.status, "Sent");
        assert.equal(linksAfterSend[0]!.badgeTone, "info");
        assert.equal(
          linksAfterSend[0]!.deepLinkUrl,
          `${mocks.documenso.baseUrl}/documents/doc-9001`,
        );

        // 6. Enable "document_signed" on Documenso and publish an Automation rule triggered by
        //    ext.documenso.document_signed that creates a Project onboarding task.
        const configuredDocumenso = ExternalAppView.parse(
          await executeOwner("workspace.externalApp.configure", {
            id: installedDocumenso.app.id,
            expectedVersion: installedDocumenso.app.rowVersion,
            enabledWebhookEvents: ["document_signed"],
          }),
        );
        assert.deepEqual(configuredDocumenso.enabledWebhookEvents, [
          "document_signed",
        ]);

        const automationCatalog = AutomationCatalog.parse(
          await executeOwner("automations.catalog", {}),
        );
        const signedEventSchema = automationCatalog.events.find(
          (evt) => evt.type === "ext.documenso.document_signed",
        );
        assert.ok(signedEventSchema);
        assert.ok(
          signedEventSchema.fields.some((field) => field.name === "title"),
        );
        assert.ok(
          signedEventSchema.fields.some(
            (field) => field.name === "recipientEmail",
          ),
        );

        const onboardingRule: AutomationDraft = {
          id: randomUUID(),
          name: "Create onboarding task when Documenso contract is signed",
          enabled: true,
          event: "ext.documenso.document_signed",
          conditions: [],
          action: "projects.task.create",
          input: [
            { property: "projectId", value: project.id },
            { property: "title", field: "title" },
            { property: "description", field: "recipientEmail" },
            { property: "assigneeId", value: owner.userId },
          ],
        };
        ConfigurationRevision.parse(
          await executeOwner("automations.configuration.publish", {
            content: { automations: [onboardingRule] },
            expectedRevision: null,
          }),
        );

        // 7. Send signed POST /api/hooks/<hookToken> (hmac_sha256_hex) with document.completed.
        //    Clear the in-memory 10s outbound echo suppression cache to simulate the recipient
        //    signing the envelope after the ADR 0072 echo-suppression window elapses.
        clearOutboundSuppressionCache();

        const hostWorkspace = {
          config: { organizationId: org, baseURL },
          platform: t.platform,
        } as unknown as Parameters<typeof handleInboundHook>[2];

        const signedPayload = JSON.stringify({
          id: "deliv-documenso-signed-9001",
          event: "document.completed",
          payload: {
            id: "doc-9001",
            title: "Enterprise MSA",
            status: "COMPLETED",
            recipients: [{ email: "buyer@acme.test" }],
          },
        });
        const signedSignature = createHmac("sha256", documensoWebhookSecret)
          .update(signedPayload)
          .digest("hex");

        const hookRes = await handleInboundHook(
          new Request(`${baseURL}/api/hooks/${hookToken}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-documenso-signature": signedSignature,
            },
            body: signedPayload,
          }),
          hookToken,
          hostWorkspace,
        );
        assert.equal(hookRes.status, 202);
        assert.deepEqual(await hookRes.json(), {
          status: "accepted",
          eventType: "ext.documenso.document_signed",
          deliveryKey: "deliv-documenso-signed-9001",
        });

        // Verify CRM Deal's workspace_external_links row transitioned to Signed / success.
        const linksAfterSigned = z
          .array(WorkspaceExternalLink)
          .parse(
            await executeOwner("workspace.externalLink.list", {
              module: "crm",
              recordType: "deal",
              recordId: deal.id,
            }),
          );
        assert.equal(linksAfterSigned.length, 1);
        assert.equal(linksAfterSigned[0]!.status, "Signed");
        assert.equal(linksAfterSigned[0]!.badgeTone, "success");

        // Drain outbox -> Automation rule creates the Project onboarding task!
        await t.platform.events.drain();

        const tasksAfterSign = z
          .array(TaskRecord)
          .parse(
            await executeOwner("projects.task.list", { projectId: project.id }),
          );
        assert.equal(tasksAfterSign.length, 1);
        assert.equal(tasksAfterSign[0]!.title, "Enterprise MSA");
        assert.equal(tasksAfterSign[0]!.description, "buyer@acme.test");
        assert.equal(tasksAfterSign[0]!.assigneeId, owner.userId);

        const automationRuns = z
          .array(AutomationRun)
          .parse(
            await executeOwner("automations.run.list", {
              automationId: onboardingRule.id,
            }),
          );
        assert.equal(automationRuns.length, 1);
        assert.equal(automationRuns[0]!.outcome, "succeeded");
        assert.equal(
          automationRuns[0]!.eventType,
          "ext.documenso.document_signed",
        );

        // 8. Re-send identical signed webhook delivery -> returns 200 duplicate & does NOT duplicate task!
        const dupRes = await handleInboundHook(
          new Request(`${baseURL}/api/hooks/${hookToken}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-documenso-signature": signedSignature,
            },
            body: signedPayload,
          }),
          hookToken,
          hostWorkspace,
        );
        assert.equal(dupRes.status, 200);
        assert.deepEqual(await dupRes.json(), {
          status: "duplicate",
          deliveryKey: "deliv-documenso-signed-9001",
        });

        await t.platform.events.drain();
        const tasksAfterDup = z
          .array(TaskRecord)
          .parse(
            await executeOwner("projects.task.list", { projectId: project.id }),
          );
        assert.equal(tasksAfterDup.length, 1);

        // 9. Send un-enabled event type (document.rejected) -> returns 202 ignored without publishing!
        const rejectedPayload = JSON.stringify({
          id: "deliv-documenso-rejected-9001",
          event: "document.rejected",
          payload: {
            id: "doc-9001",
            title: "Enterprise MSA",
            status: "REJECTED",
            recipients: [{ email: "buyer@acme.test" }],
          },
        });
        const rejectedSignature = createHmac("sha256", documensoWebhookSecret)
          .update(rejectedPayload)
          .digest("hex");

        const ignoredRes = await handleInboundHook(
          new Request(`${baseURL}/api/hooks/${hookToken}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-documenso-signature": rejectedSignature,
            },
            body: rejectedPayload,
          }),
          hookToken,
          hostWorkspace,
        );
        assert.equal(ignoredRes.status, 202);
        assert.deepEqual(await ignoredRes.json(), {
          status: "ignored",
          reason: "event_not_enabled",
        });

        await t.platform.events.drain();

        // External link status remains Signed / success and task count stays 1.
        const linksAfterIgnored = z
          .array(WorkspaceExternalLink)
          .parse(
            await executeOwner("workspace.externalLink.list", {
              module: "crm",
              recordType: "deal",
              recordId: deal.id,
            }),
          );
        assert.equal(linksAfterIgnored.length, 1);
        assert.equal(linksAfterIgnored[0]!.status, "Signed");
        assert.equal(linksAfterIgnored[0]!.badgeTone, "success");

        const tasksAfterIgnored = z
          .array(TaskRecord)
          .parse(
            await executeOwner("projects.task.list", { projectId: project.id }),
          );
        assert.equal(tasksAfterIgnored.length, 1);

        // 10. ADR 0078: an Automation that invokes an always_approve external tool pauses in
        //     the Approvals Inbox like an agent's call, and runs only after approval.
        const gatedRule: AutomationDraft = {
          id: randomUUID(),
          name: "Send the countersigned copy",
          enabled: true,
          event: "ext.documenso.document_signed",
          conditions: [],
          action: "ext.documenso.send_envelope",
          input: [{ property: "documentId", field: "documentId" }],
        };
        let rulesRevision = 1;
        const publishRules = async (automations: AutomationDraft[]) => {
          rulesRevision = ConfigurationRevision.parse(
            await executeOwner("automations.configuration.publish", {
              content: { automations },
              expectedRevision: rulesRevision,
            }),
          ).revision;
        };
        await publishRules([onboardingRule, gatedRule]);

        /** A signed "document completed" delivery for one document. */
        const deliverSigned = async (documentId: string) => {
          clearOutboundSuppressionCache();
          const body = JSON.stringify({
            id: `deliv-documenso-signed-${documentId}`,
            event: "document.completed",
            payload: {
              id: documentId,
              title: "Order form",
              status: "COMPLETED",
              recipients: [{ email: "buyer@acme.test" }],
            },
          });
          const res = await handleInboundHook(
            new Request(`${baseURL}/api/hooks/${hookToken}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-documenso-signature": createHmac(
                  "sha256",
                  documensoWebhookSecret,
                )
                  .update(body)
                  .digest("hex"),
              },
              body,
            }),
            hookToken,
            hostWorkspace,
          );
          assert.equal(res.status, 202);
          await t.platform.events.drain();
        };
        const automationRequests = async () =>
          WorkspaceApprovalPage.parse(
            await executeOwner("workspace.approval.list", { status: "pending" }),
          ).rows.filter((row) => row.agentId === `automation:${gatedRule.id}`);
        const executionsFor = async (documentId: string) =>
          (
            await t.platform.db
              .select()
              .from(externalToolExecutions)
              .where(eq(externalToolExecutions.organizationId, org))
          ).filter(
            (row) =>
              (row.input as { documentId?: string }).documentId === documentId,
          );

        clearOutboundSuppressionCache();
        const sendsBeforeAutomation = mocks.documenso.sendRequests.length;
        await deliverSigned("doc-9002");

        const automationApprovals = await automationRequests();
        assert.equal(automationApprovals.length, 1);
        const automationApproval = automationApprovals[0]!;
        assert.equal(automationApproval.action, "workspace.externalTool.invoke");
        assert.equal(
          automationApproval.reason,
          "Automation rule: Send the countersigned copy",
        );
        assert.deepEqual(automationApproval.input, {
          appSlug: "documenso",
          toolName: "send_envelope",
          input: { documentId: "doc-9002" },
          reason: "Automation rule: Send the countersigned copy",
        });

        // Nothing was queued or sent while the request waits.
        const queuedBeforeApproval = await t.platform.db
          .select()
          .from(externalToolExecutions)
          .where(
            and(
              eq(externalToolExecutions.organizationId, org),
              eq(externalToolExecutions.status, "queued"),
            ),
          );
        assert.equal(queuedBeforeApproval.length, 0);
        assert.equal(mocks.documenso.sendRequests.length, sendsBeforeAutomation);

        // The run log records that the rule asked; the call is in the inbox.
        const gatedRuns = z
          .array(AutomationRun)
          .parse(
            await executeOwner("automations.run.list", {
              automationId: gatedRule.id,
            }),
          );
        assert.equal(gatedRuns.length, 1);
        assert.equal(gatedRuns[0]!.outcome, "succeeded");

        // A request is honoured only while the rule that made it may still
        // act. Each refusal leaves it pending, with nothing queued.
        const approveRequest = (execute = executeOwner) =>
          execute("workspace.approval.approve", {
            id: automationApproval.id,
            expectedVersion: automationApproval.version,
          });
        const refused = (code: string, pattern: RegExp) => (err: unknown) =>
          err instanceof ActionError &&
          err.code === code &&
          pattern.test(err.message);

        // The rule is disabled.
        await publishRules([onboardingRule, { ...gatedRule, enabled: false }]);
        await assert.rejects(approveRequest(), refused("CONFLICT", /is disabled/));

        // The rule was edited: the stored input came from the rule as it was.
        await publishRules([
          onboardingRule,
          {
            ...gatedRule,
            input: [...gatedRule.input, { property: "title", field: "title" }],
          },
        ]);
        await assert.rejects(
          approveRequest(),
          refused("CONFLICT", /changed after it made this request/),
        );

        // The rule was removed.
        await publishRules([onboardingRule]);
        await assert.rejects(approveRequest(), refused("CONFLICT", /was removed/));

        // Published again exactly as it was when it asked, the rule stands.
        await publishRules([onboardingRule, gatedRule]);

        // Its responsible member is demoted, then leaves the workspace.
        const secondOwner = await createMember(t.platform, org, "owner", {
          rolePermissions,
        });
        const executeSecondOwner = call(t.platform, secondOwner.principal);
        await setMembership(t.platform.db, org, owner.userId, "viewer");
        await assert.rejects(
          approveRequest(executeSecondOwner),
          refused("FORBIDDEN", /responsible member no longer has connection:manage/),
        );
        await setMembership(t.platform.db, org, owner.userId, null);
        await assert.rejects(
          approveRequest(executeSecondOwner),
          refused("CONFLICT", /no longer has workspace access/),
        );
        await setMembership(t.platform.db, org, owner.userId, "owner");

        assert.equal((await automationRequests()).length, 1);
        assert.equal((await executionsFor("doc-9002")).length, 0);

        // Approval queues the execution, keyed to the approval.
        const automationApproved = WorkspaceApproval.parse(
          await executeOwner("workspace.approval.approve", {
            id: automationApproval.id,
            expectedVersion: automationApproval.version,
          }),
        );
        assert.equal(automationApproved.status, "approved");
        const queuedAfterApproval = await t.platform.db
          .select()
          .from(externalToolExecutions)
          .where(
            and(
              eq(externalToolExecutions.organizationId, org),
              eq(externalToolExecutions.approvalId, automationApproval.id),
            ),
          );
        assert.equal(queuedAfterApproval.length, 1);
        assert.equal(queuedAfterApproval[0]!.status, "queued");
        assert.equal(queuedAfterApproval[0]!.toolName, "send_envelope");
        assert.deepEqual(queuedAfterApproval[0]!.input, {
          documentId: "doc-9002",
        });

        // 11. The owner's per-tool setting decides, not the pack's default.
        //     Set to run automatically, the rule's call is queued at once.
        let documensoRow = configuredDocumenso.rowVersion;
        const setSendEnvelope = async (mode: "auto" | "deny") => {
          documensoRow = ExternalAppView.parse(
            await executeOwner("workspace.externalApp.configure", {
              id: installedDocumenso.app.id,
              expectedVersion: documensoRow,
              toolApprovalOverrides: { "ext.documenso.send_envelope": mode },
            }),
          ).rowVersion;
        };
        await setSendEnvelope("auto");
        await deliverSigned("doc-9003");
        assert.equal((await automationRequests()).length, 0);
        const autoExecutions = await executionsFor("doc-9003");
        assert.equal(autoExecutions.length, 1);
        assert.equal(autoExecutions[0]!.status, "queued");
        assert.equal(autoExecutions[0]!.approvalId, null);

        //     Set to deny, the call is refused: no request, nothing queued,
        //     and the run is recorded as failed.
        await setSendEnvelope("deny");
        await deliverSigned("doc-9004");
        assert.equal((await automationRequests()).length, 0);
        assert.equal((await executionsFor("doc-9004")).length, 0);
        const runsAfterDeny = z
          .array(AutomationRun)
          .parse(
            await executeOwner("automations.run.list", {
              automationId: gatedRule.id,
            }),
          );
        const deniedRun = runsAfterDeny.find((run) => run.outcome === "failed");
        assert.ok(deniedRun, "the denied call is a failed run");
        assert.match(deniedRun.error ?? "", /send_envelope/);
        assert.equal(
          runsAfterDeny.filter((run) => run.outcome === "succeeded").length,
          2,
        );
      });
      } finally {
        await t.platform.db
          .delete(coreSchema.configurationRevisions)
          .where(eq(coreSchema.configurationRevisions.organizationId, org));
      }
    },
  );

  test(
    "INT-4.4 Instantly webhooks move a contact's card up its status ladder only, matched on the exact email (Postgres)",
    skipWithoutDatabase(),
    async () => {
      const org = `open-int-instantly-${randomUUID()}`;
      currentOrg = org;
      const owner = await createMember(t.platform, org, "owner", {
        rolePermissions,
      });
      const executeOwner = call(t.platform, owner.principal);
      const webhookSecret = `instantly_whsec_${randomUUID()}`;
      const contactId = randomUUID();
      const leadEmail = "grace@example.test";

      // No base URL: the pack is locked to Instantly's own, and nothing here
      // calls it.
      const installed = ExternalAppInstallResult.parse(
        await executeOwner("workspace.externalApp.install", {
          manifest: BUNDLED_INTEGRATION_PACKS["instantly"],
          enabled: true,
          trustTier: "curated",
          secrets: { apiKey: `instantly_key_${randomUUID()}`, webhookSecret },
          enabledWebhookEvents: [
            "reply_received",
            "lead_interested",
            "email_bounced",
            "lead_unsubscribed",
          ],
        }),
      );
      assert.equal(installed.app.baseUrl, "https://api.instantly.ai");
      const hookToken = installed.app.inboundHookPath!.slice(
        "/api/hooks/".length,
      );

      // The card `add_lead_to_campaign` leaves on the contact.
      await executeOwner("workspace.externalLink.upsert", {
        externalAppId: installed.app.id,
        module: "crm",
        recordType: "contact",
        recordId: contactId,
        externalType: "lead",
        externalId: leadEmail,
        title: `Instantly lead ${leadEmail}`,
        status: "Submitted",
      });
      const cardStatus = async () =>
        z
          .array(WorkspaceExternalLink)
          .parse(
            await executeOwner("workspace.externalLink.list", {
              module: "crm",
              recordType: "contact",
              recordId: contactId,
            }),
          )
          .map((link) => link.status);

      const hostWorkspace = {
        config: { organizationId: org, baseURL },
        platform: t.platform,
      } as unknown as Parameters<typeof handleInboundHook>[2];
      let second = 0;
      const deliver = async (
        eventType: string,
        email = leadEmail,
        secret = webhookSecret,
      ) => {
        clearOutboundSuppressionCache();
        second += 1;
        const res = await handleInboundHook(
          new Request(`${baseURL}/api/hooks/${hookToken}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-instantly-webhook-secret": secret,
            },
            body: JSON.stringify({
              timestamp: `2026-12-10T10:00:${String(second).padStart(2, "0")}.000Z`,
              event_type: eventType,
              workspace: randomUUID(),
              campaign_id: randomUUID(),
              campaign_name: "Q4 founders outreach",
              lead_email: email,
            }),
          }),
          hookToken,
          hostWorkspace,
        );
        return res.status;
      };

      assert.equal(await deliver("reply_received", leadEmail, "wrong"), 401);
      assert.deepEqual(await cardStatus(), ["Submitted"]);

      // Another capitalisation is accepted and published, and finds no card.
      assert.equal(await deliver("reply_received", "Grace@Example.test"), 202);
      assert.deepEqual(await cardStatus(), ["Submitted"]);

      assert.equal(await deliver("reply_received"), 202);
      assert.deepEqual(await cardStatus(), ["Replied"]);
      assert.equal(await deliver("lead_interested"), 202);
      assert.deepEqual(await cardStatus(), ["Interested"]);
      // A later reply does not pull the card back.
      assert.equal(await deliver("reply_received"), 202);
      assert.deepEqual(await cardStatus(), ["Interested"]);
      assert.equal(await deliver("lead_unsubscribed"), 202);
      assert.deepEqual(await cardStatus(), ["Unsubscribed"]);
      // Nothing replaces the do-not-contact signal.
      for (const event of ["reply_received", "lead_interested", "email_bounced"]) {
        assert.equal(await deliver(event), 202);
        assert.deepEqual(await cardStatus(), ["Unsubscribed"]);
      }
    },
  );
}
