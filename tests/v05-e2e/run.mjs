import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { loadPlaywrightChromium } from "./lib/browser.mjs";
import { getComposeServices } from "./lib/cli.mjs";
import { parseCliArgs, resolveRuntimeConfig } from "./lib/config.mjs";
import { loadPostgresDriver } from "./lib/db.mjs";
import { HttpClient, resolveContractAction } from "./lib/http.mjs";
import { McpClient } from "./lib/mcp.mjs";
import {
  createCliRunnerShim,
  startMockLlmServer,
  startMockWebhookRunner,
  startReferenceExternalApp,
} from "./lib/mocks.mjs";
import {
  canSatisfyRequires,
  createHarness,
  SecretRegistry,
  TestRegistry,
} from "./lib/runner.mjs";

// Tier 1 (60 tests)
import { registerTier1A1 } from "./tests/tier1-a1-shell.mjs";
import { registerTier1A2 } from "./tests/tier1-a2-catalog.mjs";
import { registerTier1A3 } from "./tests/tier1-a3-gating.mjs";
import { registerTier1A4 } from "./tests/tier1-a4-partial-update.mjs";
import { registerTier1A5 } from "./tests/tier1-a5-worker-compose.mjs";
import { registerTier1A6 } from "./tests/tier1-a6-agent-runner.mjs";
import { registerTier1A7 } from "./tests/tier1-a7-triggers.mjs";
import { registerTier1A8 } from "./tests/tier1-a8-mcp.mjs";
import { registerTier1A9 } from "./tests/tier1-a9-approvals.mjs";
import { registerTier1A10 } from "./tests/tier1-a10-budgets.mjs";
import { registerTier1A11 } from "./tests/tier1-a11-memory.mjs";
import { registerTier1A12 } from "./tests/tier1-a12-external-app.mjs";

// Tier 2 (60 tests)
import { registerTier2A1 } from "./tests/tier2-a1-shell.mjs";
import { registerTier2A2 } from "./tests/tier2-a2-catalog.mjs";
import { registerTier2A3 } from "./tests/tier2-a3-gating.mjs";
import { registerTier2A4 } from "./tests/tier2-a4-partial-update.mjs";
import { registerTier2A5 } from "./tests/tier2-a5-worker-compose.mjs";
import { registerTier2A6 } from "./tests/tier2-a6-agent-runner.mjs";
import { registerTier2A7 } from "./tests/tier2-a7-triggers.mjs";
import { registerTier2A8 } from "./tests/tier2-a8-mcp.mjs";
import { registerTier2A9 } from "./tests/tier2-a9-approvals.mjs";
import { registerTier2A10 } from "./tests/tier2-a10-budgets.mjs";
import { registerTier2A11 } from "./tests/tier2-a11-memory.mjs";
import { registerTier2A12 } from "./tests/tier2-a12-external-app.mjs";

// Tier 3 (14 tests), Tier 4 (7 tests), & Tier 5 (15 tests)
import { registerTier3 } from "./tests/tier3-pairwise.mjs";
import { registerTier4 } from "./tests/tier4-workflows.mjs";
import { registerTier5 } from "./tests/tier5-adversarial.mjs";

function buildRegistry() {
  const registry = new TestRegistry();
  registerTier1A1(registry);
  registerTier1A2(registry);
  registerTier1A3(registry);
  registerTier1A4(registry);
  registerTier1A5(registry);
  registerTier1A6(registry);
  registerTier1A7(registry);
  registerTier1A8(registry);
  registerTier1A9(registry);
  registerTier1A10(registry);
  registerTier1A11(registry);
  registerTier1A12(registry);

  registerTier2A1(registry);
  registerTier2A2(registry);
  registerTier2A3(registry);
  registerTier2A4(registry);
  registerTier2A5(registry);
  registerTier2A6(registry);
  registerTier2A7(registry);
  registerTier2A8(registry);
  registerTier2A9(registry);
  registerTier2A10(registry);
  registerTier2A11(registry);
  registerTier2A12(registry);

  registerTier3(registry);
  registerTier4(registry);
  registerTier5(registry);
  return registry;
}

function summarizeCounts(cases) {
  const byTier = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 };
  for (const c of cases) byTier[c.tier] = (byTier[c.tier] ?? 0) + 1;
  return {
    total: cases.length,
    tier1: byTier[1],
    tier2: byTier[2],
    tier3: byTier[3],
    tier4: byTier[4],
    tier5: byTier[5],
  };
}

function printUsage() {
  console.log(`OwnEverything v0.5 Opaque-Box E2E Suite

Usage:
  node run.mjs [options]

Options:
  --tier <1|2|3|4|5|all>      Filter by tier (comma-separated, default: 1,2,3,4)
  --feature <A1..A12|F7..F24> Filter by area, feature ID, or test ID
  --list                      List matching tests and exit 0
  --json                      Output --list, --dry-run, or run results as JSON
  --dry-run                   Validate preconditions & print execution plan without running
  --self-test                 Run harness self-tests (in-process HTTP/MCP, mocks, Playwright/PG resolve, compose)
  --base-url <url>            Target an already-running OwnEverything deployment
  --repo <path>               Explicit repository root path
  --skip-build                Skip checking/running pnpm build
  --keep                      Preserve disposable DBs on exit
  --headless <true|false>     Run Chromium headless (default: true)
  --help                      Show this help message
`);
}

async function runSelfTest(config, registry) {
  const checks = [];
  const record = (name, detail) => checks.push({ name, status: "PASS", detail });

  // 1. Registry counts
  const counts = summarizeCounts(registry.cases);
  assert.deepEqual(counts, { total: 156, tier1: 60, tier2: 60, tier3: 14, tier4: 7, tier5: 15 });
  record("registry_counts", counts);

  // 2. createRequire resolution of @playwright/test & postgres
  const chromium = loadPlaywrightChromium(config.repoRoot);
  assert.equal(typeof chromium.launch, "function");
  const pg = loadPostgresDriver(config.repoRoot);
  assert.equal(typeof pg, "function");
  record("dependency_resolution", { playwright: "ok", postgres: "ok" });

  // 3. docker compose services
  const compose = await getComposeServices(config.repoRoot);
  assert.deepEqual(compose.services, ["postgres", "app"]);
  record("compose_services", compose.services);

  // 4. Secret leak scanner (including 8-char secrets and multi-match safety)
  const secrets = new SecretRegistry();
  secrets.add("test_pw", "SuperSecretPassword123!");
  secrets.add("short_pw", "secret12");
  assert.equal(secrets.scanText("clean output", "test").length, 0);
  assert.equal(secrets.scanText("leaked SuperSecretPassword123!", "test").length, 1);
  assert.equal(secrets.scanText("leaked secret12", "test").length, 1);
  assert.equal(
    secrets.scanText("token oe_agent_abcdefghijklmnopqrstuvwxyz0123456789ABCDEF", "test").length,
    1,
  );
  assert.equal(
    secrets.scanText(
      "two oe_agent_abcdefghijklmnopqrstuvwxyz0123456789ABCDEF and oe_run_abcdefghijklmnopqrstuvwxyz0123456789ABCDEF",
      "test",
    ).length,
    2,
  );
  record("secret_leak_scanner", "ok");

  // 5. Ephemeral in-process HTTP + MCP server exercising HttpClient, McpClient (JSON + SSE), & mocks
  const epSecret = "whsec_ephemeral_self_test_secret_12345";
  const epServer = await new Promise((resolve, reject) => {
    const srv = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (d) => chunks.push(d));
      req.on("end", () => {
        const raw = Buffer.concat(chunks);
        const body = raw.length ? JSON.parse(raw.toString("utf8")) : null;
        if (req.url === "/api/health") {
          res.writeHead(200, { "content-type": "application/json", "cache-control": "no-store" });
          res.end(JSON.stringify({ status: "ok", mode: "local", database: "ok" }));
          return;
        }
        if (req.url === "/api/setup") {
          if (req.headers["origin"] !== `http://127.0.0.1:${srv.address().port}`) {
            res.writeHead(403, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "Untrusted request origin" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ complete: true }));
          return;
        }
        if (req.url === "/api/auth/sign-in/email") {
          res.writeHead(200, {
            "content-type": "application/json",
            "set-cookie": ["better-auth.session_token=selftest_cookie; HttpOnly; Path=/"],
          });
          res.end(JSON.stringify({ user: { email: body.email } }));
          return;
        }
        if (req.url === "/api/actions") {
          if (!req.headers["cookie"]?.includes("selftest_cookie")) {
            res.writeHead(401, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: "Unauthorized" }));
            return;
          }
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ result: { echo: body.action, input: body.input } }));
          return;
        }
        if (req.url === "/api/mcp") {
          if (req.headers["authorization"] !== "Bearer oe_agent_selftest_token_12345678901234567890") {
            res.writeHead(401, {
              "content-type": "application/json",
              "www-authenticate": 'Bearer realm="owneverything"',
            });
            res.end(JSON.stringify({ error: "A valid agent credential is required" }));
            return;
          }
          if (body.method === "initialize") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } },
              }),
            );
            return;
          }
          if (body.method === "tools/list") {
            // Exercise SSE parsing
            res.writeHead(200, { "content-type": "text/event-stream" });
            res.end(
              `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { tools: [{ name: "projects.task.list" }] },
              })}\n\n`,
            );
            return;
          }
          if (body.method === "tools/call") {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: body.id,
                result: { content: [{ type: "text", text: JSON.stringify({ ok: true, tool: body.params.name }) }] },
              }),
            );
            return;
          }
        }
        res.writeHead(404);
        res.end();
      });
    });
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => resolve(srv));
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "owneverything-e2e-selftest-"));
  const mockLlm = await startMockLlmServer({
    expectedApiKey: "sk-ant-selftest-key",
    scriptedTurns: [{ text: "hello from mock llm", inputTokens: 100, outputTokens: 25 }],
  });
  const mockWebhook = await startMockWebhookRunner({ webhookSecret: epSecret });
  const refApp = await startReferenceExternalApp({ webhookSecret: epSecret });

  try {
    const port = epServer.address().port;
    const baseUrl = `http://127.0.0.1:${port}`;
    const httpClient = new HttpClient(baseUrl, { secretRegistry: secrets });
    const h = await httpClient.health();
    assert.equal(h.status, 200);
    const setupRes = await httpClient.setupWorkspace({
      code: "0".repeat(64),
      name: "Test",
      email: "a@b.local",
      password: "Password12345!",
    });
    assert.equal(setupRes.status, 200);
    const signInRes = await httpClient.signIn("a@b.local", "Password12345!");
    assert.equal(signInRes.status, 200);
    const actRes = await httpClient.action("workspace.app.list", {});
    assert.equal(actRes.echo, "workspace.app.list");

    const badMcp = new McpClient(baseUrl, "oe_agent_wrong");
    const unauth = await badMcp.rawPost({ jsonrpc: "2.0", id: 1, method: "tools/list" });
    assert.equal(unauth.status, 401);

    const mcp = new McpClient(baseUrl, "oe_agent_selftest_token_12345678901234567890");
    await mcp.initialize();
    const tools = await mcp.listTools();
    assert.equal(tools[0].name, "projects.task.list");
    const callRes = await mcp.callReadTool("projects.task.list", {});
    assert.equal(callRes.ok, true);
    record("http_mcp_client", "ok");

    // Test mock LLM
    const llmRes = await fetch(`${mockLlm.baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": "sk-ant-selftest-key" },
      body: JSON.stringify({ model: "claude-sonnet-4-6", messages: [] }),
    });
    assert.equal(llmRes.status, 200);
    const llmJson = await llmRes.json();
    assert.equal(llmJson.usage.input_tokens, 100);

    // Test reference external app + webhook HMAC
    const manifestRes = await fetch(`${refApp.baseUrl}/app.json`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.id, "ref-ext-app");
    const badWh = await fetch(`${refApp.baseUrl}/webhooks/events`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-owneverything-signature": "sha256=bad" },
      body: JSON.stringify({ type: "projects.project.created" }),
    });
    assert.equal(badWh.status, 401);
    assert.equal(refApp.rejectedEvents.length, 1);

    // Test CLI shim creation + execution against ephemeral MCP (and unique randomUUID retryKeys)
    const shim = createCliRunnerShim(tmpDir, {
      mcpTool: "projects.task.create",
      mcpInput: { title: "Self-test" },
      mcpIsMutation: true,
    });
    const { execFile } = await import("node:child_process");
    const { promisify } = await import("node:util");
    const execShim = () =>
      promisify(execFile)(shim.scriptPath, [], {
        env: {
          ...process.env,
          OWNEVERYTHING_MCP_URL: `${baseUrl}/api/mcp`,
          OWNEVERYTHING_RUN_TOKEN: "oe_agent_selftest_token_12345678901234567890",
        },
      });
    const { stdout: shimOut1 } = await execShim();
    const { stdout: shimOut2 } = await execShim();
    assert.equal(JSON.parse(shimOut1).ok, true);
    assert.equal(JSON.parse(shimOut2).ok, true);
    const invocations = shim.readInvocations();
    assert.equal(invocations.length, 2);
    assert.equal(invocations[0].mcpCallStatus, 200);
    assert.notEqual(invocations[0].retryKey, invocations[1].retryKey);
    record("mock_fixtures", "ok");

    // Verify plugin-api.json contract probe helper works cleanly
    const resolved = await resolveContractAction(
      httpClient,
      ["workspace.app.list"],
      { pluginApiPath: config.pluginApiPath, description: "self-test" },
    );
    assert.equal(resolved, "workspace.app.list");
    record("contract_probe", "ok");
  } finally {
    await new Promise((r) => epServer.close(() => r()));
    await mockLlm.close();
    await mockWebhook.close();
    await refApp.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  return { ok: true, checks };
}

async function main() {
  const cli = parseCliArgs();
  if (cli.help) {
    printUsage();
    process.exit(0);
  }

  const config = resolveRuntimeConfig(cli);
  const registry = buildRegistry();
  const selected = registry.filter({ tiers: config.tiers, features: config.features });
  if (config.features && config.features.length > 0 && selected.length === 0) {
    throw new Error(
      `--feature filter matched 0 tests: ${config.features.join(", ")}`,
    );
  }

  if (config.list) {
    const counts = summarizeCounts(selected);
    if (config.json) {
      console.log(
        JSON.stringify(
          {
            counts,
            tests: selected.map((t) => ({
              id: t.id,
              tier: t.tier,
              area: t.area,
              features: t.features,
              requires: t.requires,
              status: t.status,
              title: t.title,
            })),
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `Total: ${counts.total} (T1=${counts.tier1}, T2=${counts.tier2}, T3=${counts.tier3}, T4=${counts.tier4}, T5=${counts.tier5})`,
      );
      for (const t of selected) {
        console.log(
          `[T${t.tier}] ${t.id.padEnd(10)} (${t.features.join(",")}) [${t.requires.join(",")}] — ${t.title}`,
        );
      }
    }
    process.exit(0);
  }

  if (config.selfTest) {
    const result = await runSelfTest(config, registry);
    if (config.json) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log("Self-test PASSED:");
      for (const c of result.checks) {
        console.log(`  [PASS] ${c.name}: ${JSON.stringify(c.detail)}`);
      }
    }
    process.exit(0);
  }

  if (config.dryRun) {
    const plan = {
      mode: config.isolatedMode ? "isolated-temp-db" : "external-base-url",
      baseUrl: config.baseUrl ?? "(ephemeral 127.0.0.1)",
      repoRoot: config.repoRoot,
      serverBuildExists: fs.existsSync(config.serverEntry),
      databaseUrlConfigured: Boolean(config.databaseUrl),
      counts: summarizeCounts(selected),
      tests: selected.map((t) => ({
        id: t.id,
        tier: t.tier,
        skipReason: canSatisfyRequires(t, config),
        title: t.title,
      })),
    };
    if (config.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(
        `Dry-run plan (${plan.mode}) — ${plan.counts.total} tests (T1=${plan.counts.tier1}, T2=${plan.counts.tier2}, T3=${plan.counts.tier3}, T4=${plan.counts.tier4}, T5=${plan.counts.tier5})`,
      );
      console.log(`  Repo root: ${plan.repoRoot}`);
      console.log(`  Server build exists: ${plan.serverBuildExists}`);
      console.log(`  DATABASE_URL configured: ${plan.databaseUrlConfigured}`);
    }
    process.exit(0);
  }

  if (config.isolatedMode && !fs.existsSync(config.serverEntry)) {
    if (config.skipBuild) {
      throw new Error(`Server build missing at ${config.serverEntry} and --skip-build was set.`);
    }
    throw new Error(
      `Server build missing at ${config.serverEntry}. Run "pnpm build" in ${config.repoRoot} before running E2E tests.`,
    );
  }

  const secretRegistry = new SecretRegistry();
  const harness = createHarness(config, secretRegistry);
  const results = [];
  let passed = 0;
  let failed = 0;
  let skipped = 0;

  try {
    for (const tc of selected) {
      const skipReason = canSatisfyRequires(tc, config);
      if (skipReason) {
        skipped += 1;
        results.push({ id: tc.id, tier: tc.tier, status: "SKIP", reason: skipReason });
        if (!config.json) console.log(`[SKIP] ${tc.id} — ${skipReason}`);
        continue;
      }

      const started = performance.now();
      try {
        await tc.run(harness);
        const durationMs = Math.round(performance.now() - started);
        passed += 1;
        results.push({ id: tc.id, tier: tc.tier, status: "PASS", durationMs });
        if (!config.json) console.log(`[PASS] ${tc.id} (${durationMs}ms) — ${tc.title}`);
      } catch (err) {
        const durationMs = Math.round(performance.now() - started);
        failed += 1;
        results.push({
          id: tc.id,
          tier: tc.tier,
          status: "FAIL",
          durationMs,
          error: err?.stack ?? err?.message ?? String(err),
        });
        if (!config.json) {
          console.error(`[FAIL] ${tc.id} (${durationMs}ms) — ${tc.title}`);
          console.error(`       ${err?.message ?? err}`);
        }
      }
    }
  } finally {
    await harness.cleanup();
  }

  const summary = {
    counts: summarizeCounts(selected),
    passed,
    failed,
    skipped,
    results,
  };
  if (config.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`\nSummary: ${passed} passed, ${failed} failed, ${skipped} skipped (of ${selected.length})`);
  }

  process.exit(failed > 0 ? 1 : 0);
}

main().catch((err) => {
  console.error(err?.stack ?? err?.message ?? String(err));
  process.exit(1);
});
