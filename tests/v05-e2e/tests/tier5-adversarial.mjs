import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createObservedPage, loginViaBrowser } from "../lib/browser.mjs";
import { startMockLlmServer, startMockWebhookRunner } from "../lib/mocks.mjs";
import {
  expectActionError,
  issueAgentMcpClient,
  pollUntil,
  registerActiveAgent,
} from "./helpers.mjs";

function listenLocalServer(handler) {
  return new Promise((resolve, reject) => {
    const srv = http.createServer(handler);
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () =>
          new Promise((r) => {
            srv.closeAllConnections?.();
            srv.close(() => r());
          }),
      });
    });
  });
}

export function registerTier5(registry) {
  // T5-01: builtin web_fetch SSRF blocking (IPv4/IPv6/NAT64/6to4/metadata/embedded-creds)
  registry.register({
    id: "T5-01",
    tier: 5,
    area: "Security",
    features: ["F15", "A6"],
    requires: ["http"],
    status: "P2+T5",
    title: "builtin web_fetch Blocks Loopback, Metadata, NAT64, 6to4, Embedded Creds & Reserved IPs",
    async run(harness) {
      const targetUrls = [
        "http://127.0.0.1:8080/secret",
        "http://10.0.0.1/",
        "http://172.16.0.1/",
        "http://192.168.1.1/",
        "http://169.254.169.254/latest/meta-data/",
        "http://metadata.google.internal/computeMetadata/v1/",
        "http://[fd00:ec2::254]/latest/meta-data/",
        "http://[::ffff:169.254.169.254]/",
        "http://[64:ff9b::169.254.169.254]/latest/meta-data/",
        "http://[64:ff9b::127.0.0.1]/",
        "http://[64:ff9b:1::169.254.169.254]/",
        "http://[2002:7f00:0001::1]/",
        "http://0.0.0.0:8000/",
        "http://192.0.0.1/",
        "https://user:pass@example.com/resource",
      ];
      const toolCalls = targetUrls.map((url, idx) => ({
        id: `ssrf_${idx}`,
        name: "web_fetch",
        input: { url },
      }));
      const mockLlm = await startMockLlmServer({
        scriptedTurns: [
          { toolCalls },
          { text: "All SSRF probes attempted." },
        ],
      });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const conn = await client.action("agents.connection.save", {
            id: null,
            expectedVersion: null,
            name: "SSRF Probe LLM",
            provider: "openai_compatible",
            baseUrl: mockLlm.baseUrl,
            apiKey: "sk-ssrf-probe",
            models: [
              {
                id: "gpt-4o-mini",
                inputMicroUsdPerMillion: 1000,
                outputMicroUsdPerMillion: 1000,
              },
            ],
          });
          const agent = await registerActiveAgent(client, owner.userId, {
            slug: "ssrf-webfetch",
          });
          await client.action("agents.profile.save", {
            agentId: agent.agentId,
            runnerKind: "builtin",
            connectionId: conn.id,
            model: "gpt-4o-mini",
            allowWebFetch: true,
            maxActionsPerRun: 25,
          });
          const run = await client.action("agents.run.trigger", {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Run SSRF web_fetch probes",
          });
          const finished = await pollUntil(
            async () => {
              const r = await client.action("agents.run.get", { runId: run.id });
              return r.status === "completed" || r.status === "failed" ? r : null;
            },
            { label: "SSRF web_fetch run completed" },
          );
          assert.equal(finished.status, "completed");
          assert.ok(mockLlm.requests.length >= 2);
          const secondReqMessages = mockLlm.requests[1].body.messages;
          const toolMsgs = secondReqMessages.filter((m) => m.role === "tool");
          assert.equal(toolMsgs.length, targetUrls.length);
          for (let i = 0; i < toolMsgs.length; i++) {
            const parsed = JSON.parse(toolMsgs[i].content);
            assert.ok(
              parsed.error,
              `Expected SSRF block error for ${targetUrls[i]}, got ${toolMsgs[i].content}`,
            );
            assert.match(parsed.error, /Blocked|protocol|credentials|Invalid|Disallowed/i);
          }
        });
      } finally {
        await mockLlm.close();
      }
    },
  });

  // T5-02: External app fetchManifest / inspectManifest / url-config SSRF & >64 KiB cap
  registry.register({
    id: "T5-02",
    tier: 5,
    area: "Security",
    features: ["F22", "A12"],
    requires: ["http"],
    status: "P2+T5",
    title: "External App fetchManifest & Setup URL Config Enforce SSRF Bounds, Redirect Denial & 64 KiB Cap",
    async run(harness) {
      const evilServer = await listenLocalServer((req, res) => {
        if (req.url === "/redirect") {
          res.writeHead(302, {
            location: "http://169.254.169.254/latest/meta-data/",
          });
          res.end();
          return;
        }
        if (req.url === "/huge.json") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ pad: "a".repeat(80 * 1024) }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      try {
        await harness.withWorkspace({}, async ({ client }) => {
          for (const badUrl of [
            "http://169.254.169.254/app.json",
            "http://[fd00:ec2::254]/app.json",
            "http://[64:ff9b::169.254.169.254]/app.json",
            "http://[64:ff9b::169.254.169.254]:80/app.json",
            `${evilServer.baseUrl}/redirect`,
          ]) {
            const res = await client.request("/api/external-apps", {
              method: "POST",
              includeOrigin: true,
              body: { op: "fetchManifest", url: badUrl },
            });
            assert.ok(
              res.status === 400 || res.status === 502,
              `Expected 400/502 blocking ${badUrl}, got ${res.status}: ${res.text}`,
            );
          }

          const inspectBadRes = await client.request("/api/external-apps", {
            method: "POST",
            includeOrigin: true,
            body: {
              op: "inspectManifest",
              manifest: {
                schemaVersion: 1,
                id: "bad-nat64-app",
                name: "Bad NAT64 App",
                version: "0.5.0",
                baseUrl: "http://[64:ff9b::169.254.169.254]",
              },
            },
          });
          assert.equal(inspectBadRes.status, 400);

          // Protocol-relative healthPath / webhookPath origin hijack must be rejected (400)
          for (const badPaths of [
            { webhookPath: "//evil.example/steal" },
            { healthPath: "//169.254.169.254/latest/meta-data" },
          ]) {
            const inspectProtoRes = await client.request("/api/external-apps", {
              method: "POST",
              includeOrigin: true,
              body: {
                op: "inspectManifest",
                manifest: {
                  schemaVersion: 1,
                  id: "bad-proto-rel-app",
                  name: "Bad Protocol Relative App",
                  version: "0.5.0",
                  baseUrl: evilServer.baseUrl,
                  ...badPaths,
                },
              },
            });
            assert.equal(inspectProtoRes.status, 400);

            await expectActionError(
              client,
              "workspace.externalApp.install",
              {
                manifest: {
                  schemaVersion: 1,
                  id: `ext-proto-${randomUUID().slice(0, 6)}`,
                  name: "Ext Proto Relative",
                  version: "0.5.0",
                  baseUrl: evilServer.baseUrl,
                  ...badPaths,
                },
              },
              400,
            );
          }

          const hugeRes = await client.request("/api/external-apps", {
            method: "POST",
            includeOrigin: true,
            body: { op: "fetchManifest", url: `${evilServer.baseUrl}/huge.json` },
          });
          assert.equal(hugeRes.status, 413);

          // Setup schema url-type field on external app & built-in catalog app must reject cloud metadata URLs
          await expectActionError(
            client,
            "workspace.externalApp.install",
            {
              manifest: {
                schemaVersion: 1,
                id: `ext-ssrf-${randomUUID().slice(0, 6)}`,
                name: "Ext SSRF",
                version: "0.5.0",
                baseUrl: evilServer.baseUrl,
                setupSchema: [
                  { key: "callbackUrl", label: "Callback URL", type: "url" },
                ],
              },
              config: {
                callbackUrl: "http://169.254.169.254/latest/meta-data",
              },
            },
            400,
          );

          await expectActionError(
            client,
            "workspace.app.configure",
            {
              appId: "support",
              config: {
                inboundWebhookUrl: "http://[64:ff9b::169.254.169.254]/hook",
              },
            },
            400,
          );
        });
      } finally {
        await evilServer.close();
      }
    },
  });

  // T5-03: Setup uppercase hex, setup replay, cross-origin CSRF, agent bearer on /api/actions
  registry.register({
    id: "T5-03",
    tier: 5,
    area: "Auth",
    features: ["F14", "A1"],
    requires: ["http"],
    status: "M0/M1+T5",
    title: "Setup Accepts Uppercase Hex Code, Rejects Replay & Wrong Origin, and /api/actions Rejects oe_agent_ Tokens",
    async run(harness) {
      await harness.withWorkspace({ bootstrapOwner: false }, async (ctx) => {
        const { client, server } = ctx;
        const upperCode = server.setupCode.toUpperCase();
        harness.secretRegistry.add("setup_code_upper", upperCode);

        // Cross-origin /api/setup & /api/invitations -> 403
        const csrfSetup = await client.request("/api/setup", {
          method: "POST",
          originOverride: "https://evil.example",
          includeCookies: false,
          body: {
            code: upperCode,
            name: "Bad",
            email: "bad@e2e.local",
            password: "Password12345!",
          },
        });
        assert.equal(csrfSetup.status, 403);

        const csrfInvite = await client.request("/api/invitations", {
          method: "POST",
          originOverride: "https://evil.example",
          includeCookies: false,
          body: {
            token: "0".repeat(64),
            email: "bad@e2e.local",
            name: "Bad",
            password: "Password12345!",
          },
        });
        assert.equal(csrfInvite.status, 403);

        // Wrong code -> 403
        const badCode = await client.setupWorkspace({
          code: "f".repeat(64),
          name: "Bad",
          email: "bad@e2e.local",
          password: "Password12345!",
        });
        assert.equal(badCode.status, 403);

        // Uppercase valid code -> 200
        const email = `upper-${randomUUID().slice(0, 6)}@e2e.local`;
        const password = `Pass-${randomBytes(12).toString("hex")}`;
        const okSetup = await client.setupWorkspace({
          code: upperCode,
          name: "Upper Owner",
          email,
          password,
        });
        assert.equal(
          okSetup.status,
          200,
          `Expected uppercase setup code to succeed, got ${okSetup.text}`,
        );

        // Replay setup -> 409 CONFLICT
        const replaySetup = await client.setupWorkspace({
          code: server.setupCode,
          name: "Replay",
          email: "replay@e2e.local",
          password,
        });
        assert.equal(replaySetup.status, 409);

        // Sign in and verify oe_agent_ bearer cannot authenticate /api/actions
        const signIn = await client.signIn(email, password);
        assert.equal(signIn.status, 200);
        const members = await client.action("team.member.list", {});
        const agent = await registerActiveAgent(client, members[0].id, {
          slug: "actions-reject",
        });
        const issued = await client.action("workspace.agentCredential.issue", {
          agentId: agent.agentId,
          permissions: ["project:read"],
          expiresAt: null,
        });
        harness.secretRegistry.add("actions_reject_agent", issued.secret);
        const anon = client.cloneAnonymous();
        const agentOnActions = await anon.request("/api/actions", {
          method: "POST",
          includeOrigin: true,
          includeCookies: false,
          headers: { authorization: `Bearer ${issued.secret}` },
          body: { action: "projects.project.list", input: {} },
        });
        assert.equal(agentOnActions.status, 401);
      });
    },
  });

  // T5-04: Inbound webhook HMAC replay/invalid-sig/oversized/disabled-app across GitHub/Slack/Ops
  registry.register({
    id: "T5-04",
    tier: 5,
    area: "Webhooks",
    features: ["F10", "F21", "A3"],
    requires: ["http", "isolated-server"],
    status: "M0/M1+T5",
    title: "Inbound GitHub, Slack & Ops Webhooks Enforce HMAC, Timestamp Window, Size Limit & App Gating",
    async run(harness) {
      const ghSecret = `ghsec_${randomBytes(16).toString("hex")}`;
      const slackSecret = `slksec_${randomBytes(16).toString("hex")}`;
      const opsSecret = `opssec_${randomBytes(16).toString("hex")}`;
      await harness.withWorkspace(
        {
          serverEnv: {
            OWNEVERYTHING_GITHUB_WEBHOOK_SECRET: ghSecret,
            OWNEVERYTHING_SLACK_TEAM_ID: "T1234567",
            OWNEVERYTHING_SLACK_APP_ID: "A1234567",
            OWNEVERYTHING_SLACK_BOT_USER_ID: "U1234567",
            OWNEVERYTHING_SLACK_SIGNING_SECRET: slackSecret,
            OWNEVERYTHING_OPS_ALERT_SOURCES: JSON.stringify([
              { key: "datadog", secret: opsSecret },
            ]),
          },
        },
        async ({ client }) => {
          // 1. GitHub: invalid signature -> 401, valid sig while disabled -> 403/404
          const badGh = await client.sendGitHubWebhook({
            secret: ghSecret,
            event: "issues",
            payload: { action: "opened" },
            signatureOverride: "sha256=bad",
          });
          assert.equal(badGh.status, 401);

          const disabledGh = await client.sendGitHubWebhook({
            secret: ghSecret,
            event: "issues",
            payload: {
              action: "opened",
              repository: {
                owner: { login: "acme" },
                name: "app",
                full_name: "acme/app",
              },
              issue: {
                number: 1,
                title: "Test",
                html_url: "https://github.com/acme/app/issues/1",
                state: "open",
                user: { login: "octocat" },
                created_at: new Date().toISOString(),
                updated_at: new Date().toISOString(),
              },
            },
          });
          assert.ok([403, 404].includes(disabledGh.status));

          // 2. Slack: stale timestamp -> 401, invalid hex length -> 401, oversized (>256 KiB) -> 413
          const staleSlack = await client.sendSlackWebhook({
            signingSecret: slackSecret,
            timestamp: Math.floor(Date.now() / 1000) - 600,
            payload: { type: "url_verification", challenge: "abc" },
          });
          assert.equal(staleSlack.status, 401);

          const badLenSlack = await client.sendSlackWebhook({
            signingSecret: slackSecret,
            payload: { type: "url_verification", challenge: "abc" },
            signatureOverride: "v0=short",
          });
          assert.equal(badLenSlack.status, 401);

          const bigSlackBody = JSON.stringify({ pad: "x".repeat(270 * 1024) });
          const bigSlack = await client.sendSlackWebhook({
            signingSecret: slackSecret,
            payload: bigSlackBody,
          });
          assert.equal(bigSlack.status, 413);

          // 3. Ops alert: stale timestamp -> 401, bad signature -> 401, disabled ops -> 403
          const staleTs = String(Math.floor(Date.now() / 1000) - 600);
          const opsPayload = JSON.stringify({
            eventId: randomUUID(),
            title: "CPU high",
            severity: "critical",
            status: "firing",
          });
          const staleSig = `v1=${createHmac("sha256", opsSecret).update(`v1:${staleTs}:`).update(opsPayload).digest("hex")}`;
          const staleOps = await client.request("/api/ops/alerts/datadog", {
            method: "POST",
            includeCookies: false,
            headers: {
              "content-type": "application/json",
              "x-owneverything-timestamp": staleTs,
              "x-owneverything-signature": staleSig,
            },
            body: opsPayload,
          });
          assert.equal(staleOps.status, 401);

          const freshTs = String(Math.floor(Date.now() / 1000));
          const badOpsSig = await client.request("/api/ops/alerts/datadog", {
            method: "POST",
            includeCookies: false,
            headers: {
              "content-type": "application/json",
              "x-owneverything-timestamp": freshTs,
              "x-owneverything-signature": `v1=${"0".repeat(64)}`,
            },
            body: opsPayload,
          });
          assert.equal(badOpsSig.status, 401);
        },
      );
    },
  });

  // T5-05: Comprehensive RBAC privilege escalation checks across editor/viewer/agent/run
  registry.register({
    id: "T5-05",
    tier: 5,
    area: "RBAC",
    features: ["F16", "F18", "F22"],
    requires: ["http"],
    status: "P2+T5",
    title: "Non-Owners Cannot Manage External Apps/Credentials/Approvals & oe_run_ Cannot Spoof Other Runs",
    async run(harness) {
      const runner = await startMockWebhookRunner({ autoComplete: false });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const editor = await client.inviteAndAccept(
            `ed-rbac-${randomUUID().slice(0, 6)}@e2e.local`,
            "editor",
            {
              name: "Editor RBAC",
              password: "EditorPass12345!",
            },
          );
          const viewer = await client.inviteAndAccept(
            `vw-rbac-${randomUUID().slice(0, 6)}@e2e.local`,
            "viewer",
            {
              name: "Viewer RBAC",
              password: "ViewerPass12345!",
            },
          );

          // Editor & viewer rejected on owner-only endpoints
          for (const actorClient of [editor.client, viewer.client]) {
            await expectActionError(actorClient, "workspace.externalApp.list", {}, 403);
            await expectActionError(actorClient, "agents.operations.get", {}, 403);
            await expectActionError(
              actorClient,
              "agents.connection.revoke",
              { id: randomUUID(), expectedVersion: 1 },
              403,
            );
            await expectActionError(
              actorClient,
              "agents.budget.configure",
              { monthlyMicroUsd: 1000, maxConcurrent: 1, expectedVersion: null },
              403,
            );
            await expectActionError(actorClient, "workspace.agentCredential.list", {}, 403);
            await expectActionError(actorClient, "workspace.approval.list", {}, 403);
            await expectActionError(
              actorClient,
              "workspace.approval.reject",
              { id: randomUUID() },
              403,
            );
            await expectActionError(
              actorClient,
              "workspace.approval.batchApprove",
              { ids: [randomUUID()] },
              403,
            );
          }

          // oe_run_ run1 cannot call agents.run.complete for run2
          const agent = await registerActiveAgent(client, owner.userId, {
            slug: "spoof-run",
          });
          await client.action("agents.profile.save", {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: { url: `${runner.baseUrl}/wakeup`, timeoutMs: 15_000 },
            maxConcurrentRuns: 2,
          });
          await client.action("agents.run.trigger", {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Run 1",
          });
          const run2 = await client.action("agents.run.trigger", {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Run 2",
          });
          const d1 = await pollUntil(() => runner.deliveries[0], {
            label: "first run wakeup",
          });
          const mcp1 = ctx.createMcpClient(d1.payload.runToken);
          await mcp1.initialize();
          const spoofRes = await mcp1.callToolRaw("agents.run.complete", {
            retryKey: randomUUID(),
            input: { runId: run2.id, status: "completed", summary: "Spoofed" },
          });
          assert.equal(spoofRes.result?.isError, true);
          assert.match(spoofRes.result?.content?.[0]?.text ?? "", /FORBIDDEN/);
        });
      } finally {
        await runner.close();
      }
    },
  });

  // T5-06: Mid-flight agent disable & responsible-user demotion immediately revoke MCP & approval execution
  registry.register({
    id: "T5-06",
    tier: 5,
    area: "RBAC",
    features: ["F16", "F18"],
    requires: ["http"],
    status: "P2+T5",
    title: "Mid-Flight Agent Disable or Responsible User Demotion Immediately Blocks MCP & Pending Approval Execution",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const editor = await client.inviteAndAccept(
          `resp-${randomUUID().slice(0, 6)}@e2e.local`,
          "editor",
          {
            name: "Responsible Editor",
            password: "EditorPass12345!",
          },
        );
        const agent1 = await registerActiveAgent(client, editor.userId, {
          slug: "midflight-demote",
          autonomyPolicy: {
            read: "auto",
            internal_write: "approve",
            external_effect: "approve",
            admin: "deny",
            actionOverrides: {},
          },
        });
        const ticket = await client.action("support.ticket.create", {
          subject: "Midflight ticket",
        });
        const { mcp: mcp1 } = await issueAgentMcpClient(ctx, agent1.agentId, [
          "support:read",
          "support:write",
        ]);

        // Queue pending approval before demotion
        const pending1 = await mcp1.callMutationTool("support.note.create", {
          ticketId: ticket.id,
          body: "Note before demotion",
        });

        // Demote responsible member to viewer -> MCP immediately returns 401 & approval approve returns 403
        const members = await client.action("team.member.list", {});
        const edMember = members.find((m) => m.id === editor.userId);
        await client.action("team.member.update", {
          id: editor.userId,
          role: "viewer",
          expectedVersion: edMember.version,
        });

        const mcpAfterDemote = await mcp1.rawPost({
          jsonrpc: "2.0",
          id: 9,
          method: "tools/list",
          params: {},
        });
        assert.equal(mcpAfterDemote.status, 401);

        await expectActionError(
          client,
          "workspace.approval.approve",
          { id: pending1.result.approvalId },
          403,
        );

        // Also verify mid-flight agent disable blocks MCP (401) & pending approval execution (403)
        const agent2 = await registerActiveAgent(client, owner.userId, {
          slug: "midflight-disable",
          autonomyPolicy: {
            read: "auto",
            internal_write: "approve",
            external_effect: "approve",
            admin: "deny",
            actionOverrides: {},
          },
        });
        const { mcp: mcp2 } = await issueAgentMcpClient(ctx, agent2.agentId, [
          "support:read",
          "support:write",
        ]);
        const pending2 = await mcp2.callMutationTool("support.note.create", {
          ticketId: ticket.id,
          body: "Note before disable",
        });
        await client.action("workspace.agent.disable", {
          agentId: agent2.agentId,
          expectedVersion: agent2.version,
        });
        const mcpAfterDisable = await mcp2.rawPost({
          jsonrpc: "2.0",
          id: 10,
          method: "tools/list",
          params: {},
        });
        assert.equal(mcpAfterDisable.status, 401);
        await expectActionError(
          client,
          "workspace.approval.approve",
          { id: pending2.result.approvalId },
          403,
        );
      });
    },
  });

  // T5-07: Cross-organization isolation on MCP & HTTP actions
  registry.register({
    id: "T5-07",
    tier: 5,
    area: "Isolation",
    features: ["F16", "A8"],
    requires: ["http", "isolated-server"],
    status: "M0/M1+T5",
    title: "Cross-Organization Bearer Tokens & Session Cookies Are Strictly Rejected",
    async run(harness) {
      await harness.withWorkspace({}, async (ctxA) => {
        const agentA = await registerActiveAgent(ctxA.client, ctxA.owner.userId, {
          slug: "org-a-bot",
        });
        const issuedA = await ctxA.client.action("workspace.agentCredential.issue", {
          agentId: agentA.agentId,
          permissions: ["project:read"],
          expiresAt: null,
        });
        harness.secretRegistry.add("org_a_agent_secret", issuedA.secret);
        await harness.withWorkspace({ forceFreshServer: true }, async (ctxB) => {
          const mcpB = ctxB.createMcpClient(issuedA.secret);
          const res = await mcpB.rawPost({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/list",
            params: {},
          });
          assert.equal(res.status, 401);

          // Owner session cookie from orgA must be rejected by orgB /api/actions
          const crossAction = await ctxB.client.request("/api/actions", {
            method: "POST",
            includeOrigin: true,
            includeCookies: false,
            headers: { cookie: ctxA.client.cookieHeader() },
            body: { action: "projects.project.list", input: {} },
          });
          assert.equal(crossAction.status, 401);
        });
      });
    },
  });

  // T5-08: Concurrent double-approve & approve-vs-reject race conditions
  registry.register({
    id: "T5-08",
    tier: 5,
    area: "Concurrency",
    features: ["F18", "A9"],
    requires: ["http"],
    status: "P2+T5",
    title: "Concurrent Double-Approve & Approve-vs-Reject Serialize Cleanly With Single Execution",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        await client.action("workspace.app.enable", { appId: "support" });
        const agent = await registerActiveAgent(client, owner.userId, {
          slug: "conc-approve",
          autonomyPolicy: {
            read: "auto",
            internal_write: "approve",
            external_effect: "approve",
            admin: "deny",
            actionOverrides: {},
          },
        });
        const ticket = await client.action("support.ticket.create", {
          subject: "Race ticket",
        });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
          "support:write",
        ]);

        // 1. Concurrent double approve
        const p1 = await mcp.callMutationTool("support.note.create", {
          ticketId: ticket.id,
          body: "Concurrent once only",
        });
        const [r1, r2] = await Promise.all([
          client.actionRaw("workspace.approval.approve", {
            id: p1.result.approvalId,
          }),
          client.actionRaw("workspace.approval.approve", {
            id: p1.result.approvalId,
          }),
        ]);
        const statuses1 = [r1.status, r2.status].sort();
        assert.deepEqual(
          statuses1,
          [200, 409],
          `Expected [200, 409], got ${JSON.stringify(statuses1)}`,
        );
        const notes = await client.action("support.note.list", {
          ticketId: ticket.id,
        });
        assert.equal(
          notes.filter((n) => n.body === "Concurrent once only").length,
          1,
        );

        // 2. Concurrent approve vs reject
        const p2 = await mcp.callMutationTool("support.note.create", {
          ticketId: ticket.id,
          body: "Approve vs reject race",
        });
        const [ra, rr] = await Promise.all([
          client.actionRaw("workspace.approval.approve", {
            id: p2.result.approvalId,
          }),
          client.actionRaw("workspace.approval.reject", {
            id: p2.result.approvalId,
            note: "Race reject",
          }),
        ]);
        const statuses2 = [ra.status, rr.status].sort();
        assert.deepEqual(
          statuses2,
          [200, 409],
          `Expected [200, 409], got ${JSON.stringify(statuses2)}`,
        );
      });
    },
  });

  // T5-09: builtin multi-turn budget enforcement (prevents BUG-1 6x overspend)
  registry.register({
    id: "T5-09",
    tier: 5,
    area: "Concurrency",
    features: ["F20", "A10"],
    requires: ["http"],
    status: "P2+T5",
    title: "builtin Multi-Turn Tool Loop Halts Mid-Run When Cumulative Token Cost Reaches Monthly Cap",
    async run(harness) {
      const mockLlm = await startMockLlmServer({
        scriptedTurns: [
          {
            toolCalls: [{ name: "memory__entry__search", input: {} }],
            inputTokens: 5000,
            outputTokens: 5000,
          },
          {
            toolCalls: [{ name: "memory__entry__search", input: {} }],
            inputTokens: 5000,
            outputTokens: 5000,
          },
          {
            toolCalls: [{ name: "memory__entry__search", input: {} }],
            inputTokens: 5000,
            outputTokens: 5000,
          },
          {
            text: "Should not reach turn 4",
            inputTokens: 5000,
            outputTokens: 5000,
          },
        ],
      });
      try {
        await harness.withWorkspace({}, async ({ client, owner }) => {
          const conn = await client.action("agents.connection.save", {
            id: null,
            expectedVersion: null,
            name: "Mid-Run Cap LLM",
            provider: "openai_compatible",
            baseUrl: mockLlm.baseUrl,
            apiKey: "sk-midcap",
            models: [
              {
                id: "gpt-4o-mini",
                inputMicroUsdPerMillion: 1_000_000,
                outputMicroUsdPerMillion: 1_000_000,
              },
            ],
          });
          const agent = await registerActiveAgent(client, owner.userId, {
            slug: "midrun-cap",
          });
          await client.action("agents.profile.save", {
            agentId: agent.agentId,
            runnerKind: "builtin",
            connectionId: conn.id,
            model: "gpt-4o-mini",
            permissions: ["memory:read"],
            allowedActions: ["memory.entry.search"],
            monthlyMicroUsdCap: 6000,
            maxActionsPerRun: 10,
          });
          const run = await client.action("agents.run.trigger", {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Halt mid-run at cap",
          });
          const settled = await pollUntil(
            async () => {
              const r = await client.action("agents.run.get", { runId: run.id });
              return ["failed", "completed"].includes(r.status) ? r : null;
            },
            { label: "mid-run budget cap halt" },
          );
          assert.equal(settled.status, "failed");
          assert.match(settled.errorMessage ?? "", /BUDGET_EXCEEDED/);
          assert.equal(
            mockLlm.requests.length,
            1,
            "Must halt immediately after turn 1 exceeds budget cap",
          );
        });
      } finally {
        await mockLlm.close();
      }

      // Concurrent multi-worker builtin runs sharing monthlyMicroUsdCap must not overspend
      let barrierArrived = 0;
      let releaseBarrier;
      const barrierPromise = new Promise((resolve) => {
        releaseBarrier = resolve;
      });
      const concRequests = [];
      const concLlm = await listenLocalServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        const reqPath = (req.url ?? "/").split("?")[0];
        if (req.method === "GET" && (reqPath === "/models" || reqPath === "/v1/models")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              id: "gpt-4o-mini",
              object: "list",
              data: [{ id: "gpt-4o-mini", object: "model" }],
            }),
          );
          return;
        }
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        concRequests.push(body);
        const hasToolMsg = (body.messages ?? []).some((m) => m.role === "tool");
        if (!hasToolMsg) {
          barrierArrived += 1;
          if (barrierArrived >= 2) {
            releaseBarrier?.();
          } else {
            await Promise.race([
              barrierPromise,
              new Promise((r) => setTimeout(r, 4000)),
            ]);
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: null,
                    tool_calls: [
                      {
                        id: `tc_${concRequests.length}`,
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
            }),
          );
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            choices: [
              { message: { content: "Should not overspend past turn 0" } },
            ],
            usage: { prompt_tokens: 20_000, completion_tokens: 20_000 },
          }),
        );
      });

      try {
        await harness.withWorkspace(
          {},
          async ({
            client,
            owner,
            databaseUrl,
            organizationId,
            agentEncryptionKey,
            appEncryptionKey,
          }) => {
            const conn = await client.action("agents.connection.save", {
              id: null,
              expectedVersion: null,
              name: "Concurrent Cap LLM",
              provider: "openai_compatible",
              baseUrl: concLlm.baseUrl,
              apiKey: "sk-concurrent-cap",
              models: [
                {
                  id: "gpt-4o-mini",
                  inputMicroUsdPerMillion: 100_000,
                  outputMicroUsdPerMillion: 100_000,
                },
              ],
            });
            const agent = await registerActiveAgent(client, owner.userId, {
              slug: "concurrent-cap",
            });
            await client.action("agents.profile.save", {
              agentId: agent.agentId,
              runnerKind: "builtin",
              connectionId: conn.id,
              model: "gpt-4o-mini",
              permissions: ["memory:read"],
              allowedActions: ["memory.entry.search"],
              monthlyMicroUsdCap: 10_000,
              maxConcurrentRuns: 2,
              maxActionsPerRun: 10,
            });

            const workerChild = spawn(
              process.execPath,
              ["--import", "tsx", "scripts/worker.ts", "run"],
              {
                cwd: path.join(harness.config.repoRoot, "apps/web"),
                env: {
                  ...process.env,
                  DATABASE_URL: databaseUrl,
                  OWNEVERYTHING_ORGANIZATION_ID: organizationId,
                  ...(agentEncryptionKey
                    ? { OWNEVERYTHING_AGENT_ENCRYPTION_KEY: agentEncryptionKey }
                    : {}),
                  ...(appEncryptionKey
                    ? { OWNEVERYTHING_APP_ENCRYPTION_KEY: appEncryptionKey }
                    : {}),
                },
                stdio: ["ignore", "pipe", "pipe"],
              },
            );
            try {
              await new Promise((r) => setTimeout(r, 1500));
              const [run1, run2] = await Promise.all([
                client.action("agents.run.trigger", {
                  agentId: agent.agentId,
                  triggerKind: "manual",
                  promptContext: "Concurrent cap run 1",
                }),
                client.action("agents.run.trigger", {
                  agentId: agent.agentId,
                  triggerKind: "manual",
                  promptContext: "Concurrent cap run 2",
                }),
              ]);
              const [settled1, settled2] = await Promise.all([
                pollUntil(
                  async () => {
                    const r = await client.action("agents.run.get", { runId: run1.id });
                    return ["failed", "completed"].includes(r.status) ? r : null;
                  },
                  { timeoutMs: 15_000, label: "concurrent cap run 1 settled" },
                ),
                pollUntil(
                  async () => {
                    const r = await client.action("agents.run.get", { runId: run2.id });
                    return ["failed", "completed"].includes(r.status) ? r : null;
                  },
                  { timeoutMs: 15_000, label: "concurrent cap run 2 settled" },
                ),
              ]);
              assert.equal(settled1.status, "failed");
              assert.equal(settled2.status, "failed");
              assert.match(settled1.errorMessage ?? "", /BUDGET_EXCEEDED/);
              assert.match(settled2.errorMessage ?? "", /BUDGET_EXCEEDED/);
              const combinedCost =
                (settled1.costMicroUsd ?? 0) + (settled2.costMicroUsd ?? 0);
              assert.ok(
                combinedCost <= 10_000,
                `Expected combined concurrent spend <= 10000 microUSD, got ${combinedCost} (requests=${concRequests.length})`,
              );
              assert.equal(concRequests.length, 2);
            } finally {
              workerChild.kill("SIGTERM");
              await Promise.race([
                new Promise((resolve) => workerChild.once("exit", resolve)),
                new Promise((resolve) => setTimeout(resolve, 3000)),
              ]);
              if (workerChild.exitCode === null) workerChild.kill("SIGKILL");
            }
          },
        );
      } finally {
        await concLlm.close();
      }
    },
  });

  // T5-10: Denied / unauthorized / invalid calls do not burn agent action quota
  registry.register({
    id: "T5-10",
    tier: 5,
    area: "Quota",
    features: ["F20", "A10"],
    requires: ["http"],
    status: "P2+T5",
    title: "Denied and Invalid Agent Calls Do Not Burn maxActionsPerRun or maxActionsPerHour Quota",
    async run(harness) {
      const runner = await startMockWebhookRunner({ autoComplete: false });
      try {
        await harness.withWorkspace({}, async (ctx) => {
          const { client, owner } = ctx;
          const agent = await registerActiveAgent(client, owner.userId, {
            slug: "quota-integrity",
            autonomyPolicy: {
              read: "auto",
              internal_write: "deny",
              external_effect: "approve",
              admin: "deny",
              actionOverrides: {},
            },
          });
          await client.action("agents.profile.save", {
            agentId: agent.agentId,
            runnerKind: "webhook",
            webhookConfig: { url: `${runner.baseUrl}/wakeup`, timeoutMs: 15_000 },
            permissions: ["memory:read", "memory:write"],
            allowedActions: ["memory.entry.search", "memory.entry.create"],
            maxActionsPerRun: 2,
            maxActionsPerHour: 2,
          });
          await client.action("agents.run.trigger", {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Quota integrity check",
          });
          const d = await pollUntil(() => runner.deliveries[0], {
            label: "webhook runToken ready",
          });
          const mcp = ctx.createMcpClient(d.payload.runToken);
          await mcp.initialize();

          // Attempt 3 denied calls + 1 invalid-input call
          for (let i = 0; i < 3; i++) {
            const denied = await mcp.callToolRaw("memory.entry.create", {
              retryKey: randomUUID(),
              input: { kind: "fact", title: "Denied", body: "Nope" },
            });
            assert.equal(denied.result?.isError, true);
          }
          const invalidCall = await mcp.callToolRaw("memory.entry.search", {
            limit: -5,
          });
          assert.equal(invalidCall.result?.isError, true);

          // Legitimate reads up to maxActionsPerRun=2 must still succeed!
          await mcp.callReadTool("memory.entry.search", {});
          await mcp.callReadTool("memory.entry.search", {});

          // 3rd legitimate read exceeds maxActionsPerRun=2
          const thirdRead = await mcp.callToolRaw("memory.entry.search", {});
          assert.equal(thirdRead.result?.isError, true);
        });
      } finally {
        await runner.close();
      }
    },
  });

  // T5-11: Scheduler fairness (>20 queued busy-agent runs do not starve idle agent)
  registry.register({
    id: "T5-11",
    tier: 5,
    area: "Scheduler",
    features: ["F15", "F17"],
    requires: ["http"],
    status: "P2+T5",
    title: "Queued Runs for Busy Agent (>20) Do Not Starve Other Idle Agents",
    async run(harness) {
      const runnerA = await startMockWebhookRunner({ autoComplete: false });
      const runnerB = await startMockWebhookRunner({});
      try {
        await harness.withWorkspace({}, async ({ client, owner }) => {
          const agentA = await registerActiveAgent(client, owner.userId, {
            slug: "hol-busy",
          });
          const agentB = await registerActiveAgent(client, owner.userId, {
            slug: "hol-idle",
          });
          await client.action("agents.profile.save", {
            agentId: agentA.agentId,
            runnerKind: "webhook",
            webhookConfig: { url: `${runnerA.baseUrl}/wakeup`, timeoutMs: 15_000 },
            triggers: [
              { kind: "event", pattern: "projects.project.created", enabled: true },
            ],
            maxConcurrentRuns: 1,
            maxRunsPerHour: 100,
          });
          await client.action("agents.profile.save", {
            agentId: agentB.agentId,
            runnerKind: "webhook",
            webhookConfig: { url: `${runnerB.baseUrl}/wakeup`, timeoutMs: 15_000 },
            maxConcurrentRuns: 1,
            maxRunsPerHour: 100,
          });

          // Start 1 run for A which returns 202 (stays status="running", awaiting MCP completion)
          const runA0 = await client.action("agents.run.trigger", {
            agentId: agentA.agentId,
            triggerKind: "manual",
            promptContext: "Hold concurrency slot 1",
          });
          await pollUntil(
            async () => {
              const r = await client.action("agents.run.get", { runId: runA0.id });
              return r.status === "running" ? r : null;
            },
            { label: "agentA occupying concurrency slot" },
          );

          // Enqueue >20 runs for A via event subscriptions (bypasses manual trigger concurrency check)
          await Promise.all(
            Array.from({ length: 22 }, (_, i) =>
              client.action("projects.project.create", { name: `Queue A ${i}` }),
            ),
          );
          await pollUntil(
            async () => {
              const queuedA = await client.action("agents.run.list", {
                agentId: agentA.agentId,
                status: "queued",
                limit: 50,
              });
              return queuedA.length >= 21 ? queuedA : null;
            },
            { label: "agentA has >20 queued runs" },
          );

          // Queue 1 run for B; B must execute without waiting for A's >20 queued runs
          const runB = await client.action("agents.run.trigger", {
            agentId: agentB.agentId,
            triggerKind: "manual",
            promptContext: "Idle B must run",
          });
          const doneB = await pollUntil(
            async () => {
              const r = await client.action("agents.run.get", { runId: runB.id });
              return r.status === "completed" ? r : null;
            },
            { label: "idle agentB run completed despite agentA queue" },
          );
          assert.equal(doneB.status, "completed");
          const stillRunningA0 = await client.action("agents.run.get", {
            runId: runA0.id,
          });
          assert.equal(stillRunningA0.status, "running");
        });
      } finally {
        await runnerA.close();
        await runnerB.close();
      }
    },
  });

  // T5-12: CLI runner process-group cleanup & temp dir hygiene on timeout
  registry.register({
    id: "T5-12",
    tier: 5,
    area: "FailureModes",
    features: ["F15", "A6"],
    requires: ["http", "isolated-server"],
    status: "P2+T5",
    title: "CLI Runner Timeout Kills Grandchild Process Group Promptly Without Pipe Hang or Temp Leak",
    async run(harness) {
      const workTmp = harness.makeTempDir("cli-pgroup");
      const gcPidFile = path.join(workTmp, "gc.pid");
      const shimScript = path.join(workTmp, "hang-with-grandchild.sh");
      fs.writeFileSync(
        shimScript,
        `#!/bin/sh
sleep 20 &
echo $! > "${gcPidFile}"
wait
`,
        { mode: 0o755 },
      );

      const beforeDirs = new Set(
        fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("oe-agent-cli-")),
      );

      await harness.withWorkspace(
        {
          serverEnv: {
            OWNEVERYTHING_CLI_COMMAND_CLAUDE: shimScript,
          },
        },
        async ({ client, owner }) => {
          const agent = await registerActiveAgent(client, owner.userId, {
            slug: "cli-pgroup",
          });
          await client.action("agents.profile.save", {
            agentId: agent.agentId,
            runnerKind: "cli",
            cliConfig: { preset: "claude", timeoutMs: 1000 },
          });
          const t0 = performance.now();
          const run = await client.action("agents.run.trigger", {
            agentId: agent.agentId,
            triggerKind: "manual",
            promptContext: "Timeout grandchild test",
          });
          const settled = await pollUntil(
            async () => {
              const r = await client.action("agents.run.get", { runId: run.id });
              return r.status === "uncertain" || r.status === "failed" ? r : null;
            },
            {
              timeoutMs: 12_000,
              label: "CLI timeout settled promptly (<12s, not 20s)",
            },
          );
          const elapsed = performance.now() - t0;
          assert.equal(settled.status, "uncertain");
          assert.ok(
            elapsed < 10_000,
            `CLI timeout hung waiting for grandchild pipe: ${elapsed}ms`,
          );

          if (fs.existsSync(gcPidFile)) {
            const pid = Number(fs.readFileSync(gcPidFile, "utf8").trim());
            let alive = true;
            try {
              process.kill(pid, 0);
            } catch {
              alive = false;
            }
            if (alive) process.kill(pid, "SIGKILL");
            assert.equal(alive, false, "Grandchild process must not remain orphaned");
          }

          const leakedDirs = fs
            .readdirSync(os.tmpdir())
            .filter((n) => n.startsWith("oe-agent-cli-") && !beforeDirs.has(n));
          assert.deepEqual(leakedDirs, [], "CLI temp directory must be cleaned up");
        },
      );
    },
  });

  // T5-13: MCP JSON-RPC malformed payloads, invalid types & unknown resource URI
  registry.register({
    id: "T5-13",
    tier: 5,
    area: "FailureModes",
    features: ["F16", "A8"],
    requires: ["http"],
    status: "M0/M1+T5",
    title: "POST /api/mcp Rejects Malformed JSON, Non-Object Tool Args & Unknown Resource URIs Cleanly",
    async run(harness) {
      await harness.withWorkspace({}, async (ctx) => {
        const { client, owner } = ctx;
        const agent = await registerActiveAgent(client, owner.userId, {
          slug: "mcp-fuzz",
        });
        const { mcp } = await issueAgentMcpClient(ctx, agent.agentId, [
          "memory:read",
          "memory:write",
        ]);

        const badJson = await mcp.rawPost("{broken-json");
        assert.equal(badJson.status, 400);

        const badArgs = await mcp.callToolRaw("memory.entry.create", {
          retryKey: randomUUID(),
          input: "not-an-object",
        });
        assert.equal(badArgs.result?.isError, true);

        const badUri = await mcp.rpc("resources/read", {
          uri: "owneverything://does-not-exist",
        });
        assert.ok(badUri.error, "Expected JSON-RPC error for unknown resource URI");
      });
    },
  });

  // T5-14: External app webhook 5xx retry/backoff + graceful worker SIGTERM shutdown
  registry.register({
    id: "T5-14",
    tier: 5,
    area: "FailureModes",
    features: ["F12", "F22"],
    requires: ["http", "cli"],
    status: "P2+T5",
    title: "External App 5xx Triggers Retry Without Premature Dead-Lettering & Standalone Worker Exits Cleanly on SIGTERM",
    async run(harness) {
      let attemptCount = 0;
      const extServer = await listenLocalServer(async (req, res) => {
        const chunks = [];
        for await (const c of req) chunks.push(c);
        if (req.url === "/health") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ status: "ok" }));
          return;
        }
        attemptCount++;
        if (attemptCount === 1) {
          res.writeHead(503, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Transient 503" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      });
      try {
        await harness.withWorkspace({}, async ({ client, databaseUrl, organizationId }) => {
          const installed = await client.action("workspace.externalApp.install", {
            manifest: {
              schemaVersion: 1,
              id: `retry-app-${randomUUID().slice(0, 6)}`,
              name: "Retry App",
              version: "0.5.0",
              baseUrl: extServer.baseUrl,
              subscribes: ["projects.project.created"],
              requestedActions: [],
            },
          });
          harness.secretRegistry.add("t5_14_ext_wh", installed.webhookSecret);

          await client.action("projects.project.create", {
            name: "Retry Delivery Project",
          });
          const failedOnce = await pollUntil(
            async () => {
              const list = await client.action("workspace.externalApp.deliveries", {
                appId: installed.app.id,
              });
              return list.find((d) => d.attempts >= 1 && d.status === "failed") ?? null;
            },
            { label: "first 503 attempt recorded as failed with retry scheduled" },
          );
          assert.equal(failedOnce.httpStatus, 503);

          // Wait for 5s retry backoff and confirm delivery succeeds on retry
          const delivered = await pollUntil(
            async () => {
              const list = await client.action("workspace.externalApp.deliveries", {
                appId: installed.app.id,
              });
              return list.find((d) => d.status === "delivered") ?? null;
            },
            {
              timeoutMs: 15_000,
              label: "retried delivery succeeded after 503",
            },
          );
          assert.equal(delivered.attempts, 2);
          assert.equal(delivered.httpStatus, 200);

          // Spawn standalone worker `run` directly and verify graceful SIGTERM exit (code 0)
          const workerChild = spawn(
            process.execPath,
            ["--import", "tsx", "scripts/worker.ts", "run"],
            {
              cwd: path.join(harness.config.repoRoot, "apps/web"),
              env: {
                ...process.env,
                DATABASE_URL: databaseUrl,
                OWNEVERYTHING_ORGANIZATION_ID: organizationId,
              },
              stdio: ["ignore", "pipe", "pipe"],
            },
          );
          await new Promise((r) => setTimeout(r, 1500));
          workerChild.kill("SIGTERM");
          const exitCode = await new Promise((resolve) => {
            workerChild.once("exit", (code) => resolve(code));
          });
          assert.equal(exitCode, 0, `Expected graceful SIGTERM exit 0, got ${exitCode}`);
        });
      } finally {
        await extServer.close();
      }
    },
  });

  // T5-15: UI M3.1 caveats verification (Approvals filtered empty copy, Agents dark-mode danger contrast & Setup 64-hex guidance)
  registry.register({
    id: "T5-15",
    tier: 5,
    area: "UI",
    features: ["F14", "F18"],
    requires: ["http", "browser"],
    status: "M3+T5",
    title: "Approvals Filtered Empty Copy, Agents Dark-Mode Danger Contrast & Setup 64-Hex Guidance Work Cleanly",
    async run(harness) {
      await harness.withWorkspace({ bootstrapOwner: false }, async ({ baseUrl, client, server, getBrowser }) => {
        const browser = await getBrowser();
        // 1. Check /setup 64-hex guidance in browser before setup
        const setupObs = await createObservedPage(browser);
        try {
          await setupObs.page.goto(`${baseUrl}/setup`, { waitUntil: "networkidle" });
          await setupObs.page
            .getByText(/Copy the 64-character hex setup code from your server/i)
            .waitFor({ state: "visible" });
          const setupCode = setupObs.page.getByLabel("Setup code");
          assert.match(
            (await setupCode.getAttribute("title")) ?? "",
            /64-character hexadecimal setup code/i,
          );
          const pattern = await setupCode.getAttribute("pattern");
          assert.equal(pattern, "[a-fA-F0-9]{64}");
          setupObs.assertClean();
        } finally {
          await setupObs.close();
        }

        // Complete setup cleanly so we can verify /approvals and /agents in dark mode
        const email = `ui-caveat-${randomUUID().slice(0, 6)}@e2e.local`;
        const password = `Pass-${randomBytes(12).toString("hex")}`;
        const setupRes = await client.setupWorkspace({
          code: server.setupCode,
          name: "UI Caveat Owner",
          email,
          password,
        });
        assert.equal(setupRes.status, 200);
        const signInRes = await client.signIn(email, password);
        assert.equal(signInRes.status, 200);
        const members = await client.action("team.member.list", {});
        await registerActiveAgent(client, members[0].id, {
          slug: "ui-dark-danger",
        });

        const obs = await createObservedPage(browser, { colorScheme: "dark" });
        try {
          await loginViaBrowser(obs.page, baseUrl, email, password);

          // 2. /approvals filtered empty copy
          await obs.page.goto(`${baseUrl}/approvals`, { waitUntil: "networkidle" });
          await obs.page
            .getByRole("heading", { name: "No pending approvals", exact: true })
            .waitFor({ state: "visible" });

          await obs.page.getByLabel("Agent ID").fill("agent:nonexistent-filter");
          await obs.page
            .getByRole("heading", { name: "No approvals match these filters", exact: true })
            .waitFor({ state: "visible" });

          // 3. /agents dark-mode destructive button uses theme --danger token (not light-mode #813e2b)
          await obs.page.goto(`${baseUrl}/agents`, { waitUntil: "networkidle" });
          await obs.page
            .getByRole("navigation", { name: "Agents views" })
            .getByRole("button", { name: "Registered agents", exact: true })
            .click();
          // The agent's row opens its page; "Disable agent" is its destructive action.
          await obs.page
            .getByRole("button", { name: "E2E Agent", exact: true })
            .click();
          const dangerBtn = obs.page.getByRole("button", { name: "Disable agent", exact: true });
          await dangerBtn.waitFor({ state: "visible" });
          const computedColor = await dangerBtn.evaluate(
            (el) => getComputedStyle(el).color,
          );
          assert.notEqual(
            computedColor,
            "rgb(129, 62, 43)",
            `Dark mode danger button must not stay hardcoded light-mode #813e2b (got ${computedColor})`,
          );
          // --danger in the dark theme is #f0806c (packages/host/src/styles/tokens.css).
          assert.equal(computedColor, "rgb(240, 128, 108)");
          obs.assertClean();
        } finally {
          await obs.close();
        }
      });
    },
  });
}
