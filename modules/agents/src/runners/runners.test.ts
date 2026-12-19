import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "drizzle-orm";
import { z } from "zod";
import {
  AgentRun,
  ClaimedRunResult,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  PLUGIN_API_VERSION,
  ScheduleLineagePort,
  matchesEventPattern,
  type AgentRunRequest,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  PluginRegistry,
  PortRegistry,
  PostgresOutboxEventBus,
  WorkerLoopRegistry,
  createDb,
  migrateCore,
  setWorkspaceAppEnabled,
  type Principal,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import { createAgentsServerPlugin } from "../server.ts";
import { runAgentRunOnce } from "../runs.ts";
import {
  createBuiltinAgentRunner,
  createCliAgentRunner,
  createWebhookAgentRunner,
  signWebhookPayload,
} from "./index.ts";
import {
  createOllamaManagedAgentProvider,
  createOpenAICompatibleManagedAgentProvider,
} from "../providers/openai-compatible.ts";

function sampleRequest(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    runId: randomUUID(),
    organizationId: "org-1",
    agentId: "agent:test-runner",
    attempt: 1,
    runnerKind: "builtin",
    trigger: { kind: "manual" },
    instructions: "Follow workspace rules.",
    promptContext: "Handle the test task.",
    allowWebFetch: true,
    allowedActions: ["sample.read", "sample.external"],
    permissions: ["sample:read", "sample:write"],
    autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
    budgetRemainingMicroUsd: 1_000_000,
    rateLimits: {
      maxConcurrentRuns: 2,
      maxRunsPerHour: 30,
      maxActionsPerRun: 25,
      maxActionsPerHour: 200,
    },
    memoryScopes: ["workspace"],
    deadlineAt: new Date(Date.now() + 60_000).toISOString(),
    ...overrides,
  };
}

test("matchesEventPattern supports exact, wildcard *, prefix.*, and segment globs", () => {
  assert.equal(matchesEventPattern("*", "crm.deal.won"), true);
  assert.equal(matchesEventPattern("crm.*", "crm.deal.won"), true);
  assert.equal(matchesEventPattern("crm.*", "support.ticket.created"), false);
  assert.equal(matchesEventPattern("crm.*.won", "crm.deal.won"), true);
  assert.equal(matchesEventPattern("crm.*.won", "crm.deal.lost"), false);
  assert.equal(matchesEventPattern("support.ticket.created", "support.ticket.created"), true);
  assert.equal(matchesEventPattern("support.ticket.created", "support.ticket.updated"), false);
});

test("ollama and openai_compatible provider validation supports baseUrl and keyless local Ollama", async () => {
  const seenUrls: string[] = [];
  const ollama = createOllamaManagedAgentProvider(async (url, init) => {
    seenUrls.push(String(url));
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), null);
    if (String(url).endsWith("/models/llama3.2")) {
      return new Response("not found", { status: 404 });
    }
    return Response.json({ data: [{ id: "llama3.2" }] });
  });
  await ollama.validate({ baseUrl: "http://127.0.0.1:11434", model: "llama3.2" });
  assert.deepEqual(seenUrls, [
    "http://127.0.0.1:11434/v1/models/llama3.2",
    "http://127.0.0.1:11434/v1/models",
  ]);

  const compat = createOpenAICompatibleManagedAgentProvider(async (url, init) => {
    const headers = new Headers(init?.headers);
    assert.equal(headers.get("authorization"), "Bearer test-compat-key");
    return Response.json({ id: "gpt-oss" });
  });
  await compat.validate({
    baseUrl: "http://127.0.0.1:18080/v1",
    apiKey: "test-compat-key",
    model: "gpt-oss",
  });

  await assert.rejects(() =>
    compat.validate({
      baseUrl: "http://169.254.169.254/latest",
      model: "gpt-oss",
    }),
  );
});

test("builtin runner handles Anthropic multi-turn tools, pending_approval, and SSRF web_fetch blocking", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:read", "sample:write"],
    publishes: [],
    subscribes: [],
    actions: ["sample.read", "sample.external"],
  });
  const actions = new ActionRegistry(plugins);
  actions.register("sample", {
    name: "sample.read",
    description: "Read item",
    permission: "sample:read",
    mutation: false,
    input: z.strictObject({ id: z.string() }),
    output: z.object({ title: z.string() }),
    handler: async () => ({ title: "ok" }),
  });
  actions.register("sample", {
    name: "sample.external",
    description: "Send external message",
    permission: "sample:write",
    mutation: true,
    riskTier: "external_effect",
    agentInvocable: true,
    input: z.strictObject({ body: z.string() }),
    output: z.object({ sent: z.boolean() }),
    handler: async () => ({ sent: true }),
  });

  const approvalId = randomUUID();
  const executed: { name: string; input: unknown }[] = [];
  let turn = 0;
  let webFetchBlockedSeen = false;

  const runner = createBuiltinAgentRunner({
    actions,
    getEnabledApps: async () => ["sample"],
    resolveConnection: async () => ({
      provider: "anthropic",
      baseUrl: null,
      apiKey: "sk-ant-secret-key-123456",
      inputRate: 1_000_000,
      outputRate: 2_000_000,
      connectionVersion: 1,
    }),
    execute: async (name, input) => {
      executed.push({ name, input });
      if (name === "sample.read") return { title: "Customer ticket" };
      return { status: "pending_approval", approvalId };
    },
    resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
    fetcher: async (url, init) => {
      assert.equal(url, "https://api.anthropic.com/v1/messages");
      const body = JSON.parse(String(init?.body)) as {
        messages: { role: string; content: unknown }[];
      };
      turn++;
      if (turn === 1) {
        return Response.json({
          content: [
            {
              type: "tool_use",
              id: "call_1",
              name: "sample__read",
              input: { id: "t-1" },
            },
            {
              type: "tool_use",
              id: "call_2",
              name: "web_fetch",
              input: { url: "http://169.254.169.254/latest/meta-data/" },
            },
            {
              type: "tool_use",
              id: "call_3",
              name: "sample__external",
              input: { body: "Reply text" },
            },
          ],
          usage: { input_tokens: 100, output_tokens: 50 },
        });
      }
      const lastUser = body.messages.at(-1)!;
      const toolResults = lastUser.content as { content: string }[];
      webFetchBlockedSeen = toolResults.some((r) =>
        r.content.includes("Blocked outbound"),
      );
      assert.ok(
        toolResults.some((r) => r.content.includes("pending_approval")),
      );
      return Response.json({
        content: [
          {
            type: "text",
            text: "Read ticket and queued reply using sk-ant-secret-key-123456.",
          },
        ],
        usage: { input_tokens: 80, output_tokens: 20 },
      });
    },
  });

  const outcome = await runner.execute(
    sampleRequest({
      connectionId: randomUUID(),
      model: "claude-sonnet-4-6",
    }),
  );

  assert.equal(outcome.status, "completed");
  assert.equal(webFetchBlockedSeen, true);
  assert.deepEqual(outcome.pendingApprovalIds, [approvalId]);
  assert.equal(outcome.usage?.inputTokens, 180);
  assert.equal(outcome.usage?.outputTokens, 70);
  assert.equal(outcome.usage?.costMicroUsd, 320);
  assert.doesNotMatch(outcome.summary ?? "", /sk-ant-secret-key-123456/);
  assert.equal(executed.length, 2);
});

test("builtin runner supports OpenAI and keyless Ollama chat completions", async () => {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);

  for (const [provider, baseUrl, expectedUrl, apiKey] of [
    ["openai", null, "https://api.openai.com/v1/chat/completions", "sk-openai-secret"],
    ["ollama", "http://127.0.0.1:11434", "http://127.0.0.1:11434/v1/chat/completions", null],
  ] as const) {
    let calledUrl = "";
    let authHeader: string | null = null;
    const runner = createBuiltinAgentRunner({
      actions,
      getEnabledApps: async () => [],
      resolveConnection: async () => ({
        provider,
        baseUrl,
        apiKey,
        inputRate: 0,
        outputRate: 0,
        connectionVersion: 1,
      }),
      execute: async () => ({}),
      fetcher: async (url, init) => {
        calledUrl = String(url);
        authHeader = new Headers(init?.headers).get("authorization");
        return Response.json({
          choices: [{ message: { content: `${provider} done` } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      },
    });
    const outcome = await runner.execute(
      sampleRequest({
        connectionId: randomUUID(),
        model: "test-model",
      }),
    );
    assert.equal(outcome.status, "completed");
    assert.equal(calledUrl, expectedUrl);
    assert.equal(authHeader, apiKey ? `Bearer ${apiKey}` : null);
    assert.equal(outcome.summary, `${provider} done`);
  }
});

test("webhook runner signs HMAC-SHA256 wakeups, handles errors as uncertain, and blocks SSRF metadata", async () => {
  const secret = "webhook-signing-secret-123";
  let seenSig = "";
  let seenTs = "";
  let seenBody = "";
  const runner = createWebhookAgentRunner({
    resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
    fetcher: async (_url, init) => {
      const headers = new Headers(init?.headers);
      assert.equal(headers.get("x-owneverything-event"), "agent.run.wakeup");
      seenTs = headers.get("x-owneverything-timestamp") ?? "";
      seenSig = headers.get("x-owneverything-signature") ?? "";
      seenBody = String(init?.body ?? "");
      return Response.json({ accepted: true }, { status: 202 });
    },
  });

  const runToken = "oe_run_testtokenvalue123456789012345678901234567";
  const ok = await runner.execute(
    sampleRequest({
      runnerKind: "webhook",
      mcpUrl: "https://app.example.test/api/mcp",
      runToken,
      webhookUrl: "https://external-agent.example.test/wakeup",
      webhookSecret: secret,
    }),
  );
  assert.equal(ok.status, "running");
  assert.equal(seenSig, signWebhookPayload(secret, seenTs, seenBody));
  const expected = `sha256=${createHmac("sha256", secret).update(`${seenTs}.${seenBody}`).digest("hex")}`;
  assert.equal(seenSig, expected);
  assert.equal(JSON.parse(seenBody).runToken, runToken);

  const failedDelivery = await createWebhookAgentRunner({
    resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
    fetcher: async () => new Response("bad gateway", { status: 502 }),
  }).execute(
    sampleRequest({
      runnerKind: "webhook",
      webhookUrl: "https://external-agent.example.test/wakeup",
    }),
  );
  assert.equal(failedDelivery.status, "uncertain");

  const ssrfBlocked = await createWebhookAgentRunner().execute(
    sampleRequest({
      runnerKind: "webhook",
      webhookUrl: "http://169.254.169.254/latest/meta-data/",
    }),
  );
  assert.equal(ssrfBlocked.status, "failed");
  assert.equal(ssrfBlocked.error?.code, "SSRF_BLOCKED");
});

test("cli runner writes 0600 MCP config, scrubs host secrets from env & output, cleans up temp dir, and handles timeout", async () => {
  const scratchDir = await mkdtemp(join(tmpdir(), "oe-cli-mock-"));
  const mockScript = join(scratchDir, "mock-cli.mjs");
  const recordFile = join(scratchDir, "recorded.json");

  await writeFile(
    mockScript,
    `
    import { readFileSync, statSync, writeFileSync } from "node:fs";
    const cfgPath = process.env.OWNEVERYTHING_MCP_CONFIG;
    const cfgStat = statSync(cfgPath);
    const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
    writeFileSync(${JSON.stringify(recordFile)}, JSON.stringify({
      mode: cfgStat.mode & 0o777,
      cfgPath,
      mcpUrl: cfg.mcpServers.owneverything.url,
      auth: cfg.mcpServers.owneverything.headers.Authorization,
      hasDbUrl: "DATABASE_URL" in process.env,
      hasAgentKey: "OWNEVERYTHING_AGENT_ENCRYPTION_KEY" in process.env,
      hasAuthSecret: "OWNEVERYTHING_AUTH_SECRET" in process.env,
    }));
    console.log(JSON.stringify({
      summary: "Done with token " + cfg.mcpServers.owneverything.headers.Authorization,
      usage: { inputTokens: 12, outputTokens: 8, costMicroUsd: 25 }
    }));
    `,
  );

  const prevDb = process.env["DATABASE_URL"];
  const prevKey = process.env["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"];
  const prevAuth = process.env["OWNEVERYTHING_AUTH_SECRET"];
  process.env["DATABASE_URL"] = "postgres://secret:secret@localhost/secret";
  process.env["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"] = "secret-enc-key";
  process.env["OWNEVERYTHING_AUTH_SECRET"] = "secret-auth";

  try {
    const runner = createCliAgentRunner({
      cliCommands: {
        claude: { command: process.execPath, args: [mockScript] },
      },
    });
    const runToken = "oe_run_cliSecretToken123456789012345678901234";
    const outcome = await runner.execute(
      sampleRequest({
        runnerKind: "cli",
        cliPreset: "claude",
        mcpUrl: "http://127.0.0.1:3000/api/mcp",
        runToken,
      }),
    );
    assert.equal(outcome.status, "completed");
    assert.doesNotMatch(outcome.summary ?? "", /oe_run_cliSecretToken/);
    assert.match(outcome.summary ?? "", /\[REDACTED\]/);
    assert.deepEqual(outcome.usage, {
      inputTokens: 12,
      outputTokens: 8,
      costMicroUsd: 25,
      selfReported: true,
    });

    const { readFile } = await import("node:fs/promises");
    const recorded = JSON.parse(await readFile(recordFile, "utf8")) as {
      mode: number;
      cfgPath: string;
      mcpUrl: string;
      auth: string;
      hasDbUrl: boolean;
      hasAgentKey: boolean;
      hasAuthSecret: boolean;
    };
    assert.equal(recorded.mode, 0o600);
    assert.equal(recorded.mcpUrl, "http://127.0.0.1:3000/api/mcp");
    assert.equal(recorded.auth, `Bearer ${runToken}`);
    assert.equal(recorded.hasDbUrl, false);
    assert.equal(recorded.hasAgentKey, false);
    assert.equal(recorded.hasAuthSecret, false);
    await assert.rejects(() => stat(recorded.cfgPath));

    // Timeout test -> uncertain + cleanup
    const slowScript = join(scratchDir, "slow-cli.mjs");
    await writeFile(slowScript, "setTimeout(() => {}, 10000);");
    const slowOutcome = await createCliAgentRunner({
      cliCommands: {
        codex: { command: process.execPath, args: [slowScript] },
      },
    }).execute(
      sampleRequest({
        runnerKind: "cli",
        cliPreset: "codex",
        cliTimeoutMs: 100,
        mcpUrl: "http://127.0.0.1:3000/api/mcp",
        runToken,
      }),
    );
    assert.equal(slowOutcome.status, "uncertain");
    assert.equal(slowOutcome.error?.code, "CLI_TIMEOUT");
  } finally {
    if (prevDb === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = prevDb;
    if (prevKey === undefined) delete process.env["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"];
    else process.env["OWNEVERYTHING_AGENT_ENCRYPTION_KEY"] = prevKey;
    if (prevAuth === undefined) delete process.env["OWNEVERYTHING_AUTH_SECRET"];
    else process.env["OWNEVERYTHING_AUTH_SECRET"] = prevAuth;
    await rm(scratchDir, { recursive: true, force: true });
  }
});

test("cli runner handles EPIPE cleanly on fast-exiting subprocesses with 512 KiB promptContext and cleans up temp dirs", async () => {
  const scratchDir = await mkdtemp(join(tmpdir(), "oe-cli-epipe-"));
  const exitFailScript = join(scratchDir, "fast-fail.mjs");
  const exitOkScript = join(scratchDir, "fast-ok.mjs");
  await writeFile(exitFailScript, "process.exit(1);");
  await writeFile(exitOkScript, "process.exit(0);");

  const largePrompt = "x".repeat(512 * 1024);
  const runToken = "oe_run_epipeTestToken123456789012345678901234";

  try {
    const beforeDirs = new Set(
      (await readdir(tmpdir())).filter((name) =>
        name.startsWith("oe-agent-cli-"),
      ),
    );

    const failOutcome = await createCliAgentRunner({
      cliCommands: {
        claude: { command: process.execPath, args: [exitFailScript] },
      },
    }).execute(
      sampleRequest({
        runnerKind: "cli",
        cliPreset: "claude",
        promptContext: largePrompt,
        mcpUrl: "http://127.0.0.1:3000/api/mcp",
        runToken,
      }),
    );
    assert.equal(failOutcome.status, "failed");
    assert.equal(failOutcome.error?.code, "CLI_EXIT_ERROR");

    const okOutcome = await createCliAgentRunner({
      cliCommands: {
        claude: { command: process.execPath, args: [exitOkScript] },
      },
    }).execute(
      sampleRequest({
        runnerKind: "cli",
        cliPreset: "claude",
        promptContext: largePrompt,
        mcpUrl: "http://127.0.0.1:3000/api/mcp",
        runToken,
      }),
    );
    assert.equal(okOutcome.status, "completed");

    const leakedDirs = (await readdir(tmpdir())).filter(
      (name) => name.startsWith("oe-agent-cli-") && !beforeDirs.has(name),
    );
    assert.deepEqual(leakedDirs, []);
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
});

test("cli runner injects Codex MCP flags via env token without argv leaks and supports agy command override JSON output", async () => {
  const { chmod, readFile } = await import("node:fs/promises");
  const scratchDir = await mkdtemp(join(tmpdir(), "oe-cli-presets-"));
  const codexBin = join(scratchDir, "mock-codex");
  const agyBin = join(scratchDir, "agy");
  const codexRecord = join(scratchDir, "codex-record.json");
  const agyRecord = join(scratchDir, "agy-record.json");

  await writeFile(
    codexBin,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(codexRecord)}, JSON.stringify({
  argv: process.argv.slice(2),
  runToken: process.env.OWNEVERYTHING_RUN_TOKEN,
  hasOpenAiKey: "OPENAI_API_KEY" in process.env,
  hasDbUrl: "DATABASE_URL" in process.env,
}));
console.log(JSON.stringify({ summary: "Codex checked " + process.env.OWNEVERYTHING_RUN_TOKEN }));
`,
  );
  await chmod(codexBin, 0o755);

  await writeFile(
    agyBin,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(agyRecord)}, JSON.stringify({
  argv: process.argv.slice(2),
  hasRunTokenEnv: "OWNEVERYTHING_RUN_TOKEN" in process.env,
  hasMcpConfig: Boolean(process.env.OWNEVERYTHING_MCP_CONFIG),
}));
console.log(JSON.stringify({ status: "SUCCESS", response: "Antigravity finished " + process.env.OWNEVERYTHING_AGENT_ID }));
`,
  );
  await chmod(agyBin, 0o755);

  const prevOpenAi = process.env["OPENAI_API_KEY"];
  const prevDb = process.env["DATABASE_URL"];
  process.env["OPENAI_API_KEY"] = "sk-test-should-scrub";
  process.env["DATABASE_URL"] = "postgres://secret:secret@localhost/secret";

  try {
    const runToken = "oe_run_byosSecretToken12345678901234567890";
    const runner = createCliAgentRunner({
      cliCommands: {
        codex: { command: codexBin },
        openclaw: { command: agyBin },
      },
    });

    const codexOutcome = await runner.execute(
      sampleRequest({
        runnerKind: "cli",
        cliPreset: "codex",
        mcpUrl: "https://workspace.example.com/api/mcp",
        runToken,
      }),
    );
    assert.equal(codexOutcome.status, "completed");
    assert.doesNotMatch(codexOutcome.summary ?? "", /oe_run_byosSecretToken/);
    assert.match(codexOutcome.summary ?? "", /\[REDACTED\]/);

    const codexRecorded = JSON.parse(await readFile(codexRecord, "utf8")) as {
      argv: string[];
      runToken: string;
      hasOpenAiKey: boolean;
      hasDbUrl: boolean;
    };
    assert.equal(codexRecorded.runToken, runToken);
    assert.equal(codexRecorded.hasOpenAiKey, false);
    assert.equal(codexRecorded.hasDbUrl, false);
    assert.equal(codexRecorded.argv.join(" ").includes(runToken), false);
    assert.deepEqual(codexRecorded.argv.slice(0, 6), [
      "-c",
      'mcp_servers.owneverything.url="https://workspace.example.com/api/mcp"',
      "-c",
      'mcp_servers.owneverything.bearer_token_env_var="OWNEVERYTHING_RUN_TOKEN"',
      "exec",
      "--skip-git-repo-check",
    ]);

    const agyOutcome = await runner.execute(
      sampleRequest({
        runnerKind: "cli",
        cliPreset: "openclaw",
        mcpUrl: "https://workspace.example.com/api/mcp",
        runToken,
      }),
    );
    assert.equal(agyOutcome.status, "completed");
    assert.equal(agyOutcome.summary, "Antigravity finished agent:test-runner");

    const agyRecorded = JSON.parse(await readFile(agyRecord, "utf8")) as {
      argv: string[];
      hasRunTokenEnv: boolean;
      hasMcpConfig: boolean;
    };
    assert.equal(agyRecorded.hasRunTokenEnv, false);
    assert.equal(agyRecorded.hasMcpConfig, true);
    assert.equal(agyRecorded.argv[0], "-p");
    assert.deepEqual(agyRecorded.argv.slice(2), ["--output-format", "json"]);
  } finally {
    if (prevOpenAi === undefined) delete process.env["OPENAI_API_KEY"];
    else process.env["OPENAI_API_KEY"] = prevOpenAi;
    if (prevDb === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = prevDb;
    await rm(scratchDir, { recursive: true, force: true });
  }
});

test("builtin runner halts runaway tool loops after maxActionsPerRun is exceeded while still allowing cooperative completion", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:read"],
    publishes: [],
    subscribes: [],
    actions: ["sample.read"],
  });
  const actions = new ActionRegistry(plugins);
  actions.register("sample", {
    name: "sample.read",
    description: "Read item",
    permission: "sample:read",
    mutation: false,
    input: z.strictObject({ id: z.string() }),
    output: z.object({ title: z.string() }),
    handler: async () => ({ title: "ok" }),
  });

  let executedCount = 0;
  let llmCalls = 0;
  const settled: unknown[] = [];
  const attemptId = randomUUID();

  const runawayRunner = createBuiltinAgentRunner({
    actions,
    getEnabledApps: async () => ["sample"],
    resolveConnection: async () => ({
      provider: "openai_compatible",
      baseUrl: "http://127.0.0.1:18080/v1",
      apiKey: "sk-runaway-test",
      inputRate: 1_000_000,
      outputRate: 1_000_000,
      connectionVersion: 1,
    }),
    reserveAttempt: async () => ({ allowed: true, attemptId }),
    settleAttempt: async (_orgId, input) => {
      settled.push(input);
    },
    execute: async () => {
      executedCount += 1;
      return { title: "ok" };
    },
    fetcher: async () => {
      llmCalls += 1;
      return Response.json({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: `call_${llmCalls}`,
                  type: "function",
                  function: {
                    name: "sample__read",
                    arguments: JSON.stringify({ id: "t-1" }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
    },
  });

  const runawayOutcome = await runawayRunner.execute(
    sampleRequest({
      connectionId: randomUUID(),
      model: "gpt-4o-mini",
      allowedActions: ["sample.read"],
      permissions: ["sample:read"],
      rateLimits: {
        maxConcurrentRuns: 1,
        maxRunsPerHour: 10,
        maxActionsPerRun: 3,
        maxActionsPerHour: 50,
      },
    }),
  );

  assert.equal(runawayOutcome.status, "failed");
  assert.equal(runawayOutcome.error?.code, "ACTION_RATE_LIMIT_EXCEEDED");
  assert.equal(executedCount, 3);
  assert.equal(runawayOutcome.usage?.actionCalls, 3);
  assert.equal(llmCalls, 5);
  assert.deepEqual(settled, [
    {
      attemptId,
      status: "settled",
      inputTokens: 50,
      outputTokens: 25,
      costMicroUsd: 75,
      outcome: "Action limit per run exceeded",
    },
  ]);

  // Cooperative model stops calling tools after receiving the rate-limit tool error
  let coopTurn = 0;
  let coopExecuted = 0;
  const coopRunner = createBuiltinAgentRunner({
    actions,
    getEnabledApps: async () => ["sample"],
    resolveConnection: async () => ({
      provider: "openai_compatible",
      baseUrl: "http://127.0.0.1:18080/v1",
      apiKey: "sk-coop-test",
      inputRate: 0,
      outputRate: 0,
      connectionVersion: 1,
    }),
    execute: async () => {
      coopExecuted += 1;
      return { title: "ok" };
    },
    fetcher: async () => {
      coopTurn += 1;
      if (coopTurn <= 3) {
        return Response.json({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: `coop_${coopTurn}`,
                    type: "function",
                    function: {
                      name: "sample__read",
                      arguments: JSON.stringify({ id: "t-1" }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      }
      return Response.json({
        choices: [{ message: { content: "Stopped after hitting action limit." } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
    },
  });

  const coopOutcome = await coopRunner.execute(
    sampleRequest({
      connectionId: randomUUID(),
      model: "gpt-4o-mini",
      allowedActions: ["sample.read"],
      permissions: ["sample:read"],
      rateLimits: {
        maxConcurrentRuns: 1,
        maxRunsPerHour: 10,
        maxActionsPerRun: 2,
        maxActionsPerHour: 50,
      },
    }),
  );

  assert.equal(coopOutcome.status, "completed");
  assert.equal(coopOutcome.summary, "Stopped after hitting action limit.");
  assert.equal(coopExecuted, 2);
  assert.equal(coopOutcome.usage?.actionCalls, 2);
});

test("builtin runner fails with ACTION_RATE_LIMIT_EXCEEDED when maxActionsPerRun is exceeded on the final turn (default maxTurns)", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:read"],
    publishes: [],
    subscribes: [],
    actions: ["sample.read"],
  });
  const actions = new ActionRegistry(plugins);
  actions.register("sample", {
    name: "sample.read",
    description: "Read item",
    permission: "sample:read",
    mutation: false,
    input: z.strictObject({ id: z.string() }),
    output: z.object({ title: z.string() }),
    handler: async () => ({ title: "ok" }),
  });

  let executedCount = 0;
  let llmCalls = 0;
  const settled: unknown[] = [];
  const attemptId = randomUUID();

  // Default maxTurns is 12; with maxActionsPerRun = 11 and 1 tool call per turn,
  // rateLimitExceeded is triggered on turn === maxTurns - 1 (turn 11).
  const finalTurnRunner = createBuiltinAgentRunner({
    actions,
    getEnabledApps: async () => ["sample"],
    resolveConnection: async () => ({
      provider: "openai_compatible",
      baseUrl: "http://127.0.0.1:18080/v1",
      apiKey: "sk-final-turn-test",
      inputRate: 1_000_000,
      outputRate: 1_000_000,
      connectionVersion: 1,
    }),
    reserveAttempt: async () => ({ allowed: true, attemptId }),
    settleAttempt: async (_orgId, input) => {
      settled.push(input);
    },
    execute: async () => {
      executedCount += 1;
      return { title: "ok" };
    },
    fetcher: async () => {
      llmCalls += 1;
      return Response.json({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: `final_call_${llmCalls}`,
                  type: "function",
                  function: {
                    name: "sample__read",
                    arguments: JSON.stringify({ id: "t-1" }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
    },
  });

  const finalTurnOutcome = await finalTurnRunner.execute(
    sampleRequest({
      connectionId: randomUUID(),
      model: "gpt-4o-mini",
      allowedActions: ["sample.read"],
      permissions: ["sample:read"],
      rateLimits: {
        maxConcurrentRuns: 1,
        maxRunsPerHour: 10,
        maxActionsPerRun: 11,
        maxActionsPerHour: 50,
      },
    }),
  );

  assert.equal(finalTurnOutcome.status, "failed");
  assert.equal(finalTurnOutcome.error?.code, "ACTION_RATE_LIMIT_EXCEEDED");
  assert.equal(executedCount, 11);
  assert.equal(finalTurnOutcome.usage?.actionCalls, 11);
  assert.equal(llmCalls, 12);
  assert.deepEqual(settled, [
    {
      attemptId,
      status: "settled",
      inputTokens: 120,
      outputTokens: 60,
      costMicroUsd: 180,
      outcome: "Action limit per run exceeded",
    },
  ]);

  // Also verify cooperative summary completion on turn === maxTurns - 1
  let coopLastTurnCalls = 0;
  let coopLastTurnExecuted = 0;
  const coopLastTurnRunner = createBuiltinAgentRunner({
    actions,
    maxTurns: 4,
    getEnabledApps: async () => ["sample"],
    resolveConnection: async () => ({
      provider: "openai_compatible",
      baseUrl: "http://127.0.0.1:18080/v1",
      apiKey: "sk-final-coop-test",
      inputRate: 0,
      outputRate: 0,
      connectionVersion: 1,
    }),
    execute: async () => {
      coopLastTurnExecuted += 1;
      return { title: "ok" };
    },
    fetcher: async () => {
      coopLastTurnCalls += 1;
      if (coopLastTurnCalls <= 3) {
        return Response.json({
          choices: [
            {
              message: {
                content: null,
                tool_calls: [
                  {
                    id: `coop_last_${coopLastTurnCalls}`,
                    type: "function",
                    function: {
                      name: "sample__read",
                      arguments: JSON.stringify({ id: "t-1" }),
                    },
                  },
                ],
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      }
      return Response.json({
        choices: [{ message: { content: "Completed cooperatively on final turn." } }],
        usage: { prompt_tokens: 10, completion_tokens: 5 },
      });
    },
  });

  const coopLastTurnOutcome = await coopLastTurnRunner.execute(
    sampleRequest({
      connectionId: randomUUID(),
      model: "gpt-4o-mini",
      allowedActions: ["sample.read"],
      permissions: ["sample:read"],
      rateLimits: {
        maxConcurrentRuns: 1,
        maxRunsPerHour: 10,
        maxActionsPerRun: 2,
        maxActionsPerHour: 50,
      },
    }),
  );

  assert.equal(coopLastTurnOutcome.status, "completed");
  assert.equal(coopLastTurnOutcome.summary, "Completed cooperatively on final turn.");
  assert.equal(coopLastTurnExecuted, 2);
  assert.equal(coopLastTurnOutcome.usage?.actionCalls, 2);
  assert.equal(coopLastTurnCalls, 4);
});

test("builtin runner halts mid-run with BUDGET_EXCEEDED when cumulative cost reaches budgetRemainingMicroUsd", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:read"],
    publishes: [],
    subscribes: [],
    actions: ["sample.read"],
  });
  const actions = new ActionRegistry(plugins);
  actions.register("sample", {
    name: "sample.read",
    description: "Read item",
    permission: "sample:read",
    mutation: false,
    input: z.strictObject({ id: z.string() }),
    output: z.object({ title: z.string() }),
    handler: async () => ({ title: "ok" }),
  });

  let llmCalls = 0;
  let executedCalls = 0;
  const settled: unknown[] = [];
  const attemptId = randomUUID();

  const runner = createBuiltinAgentRunner({
    actions,
    getEnabledApps: async () => ["sample"],
    resolveConnection: async () => ({
      provider: "openai_compatible",
      baseUrl: "http://127.0.0.1:18080/v1",
      apiKey: "sk-midcap-test",
      inputRate: 1_000_000,
      outputRate: 1_000_000,
      connectionVersion: 1,
    }),
    reserveAttempt: async () => ({ allowed: true, attemptId }),
    settleAttempt: async (_orgId, input) => {
      settled.push(input);
    },
    execute: async () => {
      executedCalls += 1;
      return { title: "ok" };
    },
    fetcher: async () => {
      llmCalls += 1;
      return Response.json({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: `call_${llmCalls}`,
                  type: "function",
                  function: {
                    name: "sample__read",
                    arguments: JSON.stringify({ id: "t-1" }),
                  },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 5000, completion_tokens: 5000 },
      });
    },
  });

  const outcome = await runner.execute(
    sampleRequest({
      connectionId: randomUUID(),
      model: "gpt-4o-mini",
      allowedActions: ["sample.read"],
      permissions: ["sample:read"],
      budgetRemainingMicroUsd: 6000,
    }),
  );

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "BUDGET_EXCEEDED");
  assert.equal(llmCalls, 1);
  assert.equal(executedCalls, 0);
  assert.equal(outcome.usage?.costMicroUsd, 10_000);
  assert.deepEqual(settled, [
    {
      attemptId,
      status: "settled",
      inputTokens: 5000,
      outputTokens: 5000,
      costMicroUsd: 10_000,
      outcome: "Monthly budget cap reached mid-run",
    },
  ]);
});

test("cli, webhook, and builtin runners respect pre-aborted AbortSignal and cli kills grandchild process group on timeout", async () => {
  const scratchDir = await mkdtemp(join(tmpdir(), "oe-cli-abort-"));
  const markerFile = join(scratchDir, "should-not-exist");
  const preAbortScript = join(scratchDir, "pre-abort.mjs");
  await writeFile(
    preAbortScript,
    `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(markerFile)}, "ran");`,
  );

  try {
    const ac = new AbortController();
    ac.abort();

    const cliPreAborted = await createCliAgentRunner({
      cliCommands: {
        claude: { command: process.execPath, args: [preAbortScript] },
      },
    }).execute(
      sampleRequest({
        runnerKind: "cli",
        mcpUrl: "http://127.0.0.1:3000/api/mcp",
        runToken: "oe_run_preAbortToken12345678901234567890123",
      }),
      { signal: ac.signal },
    );
    assert.equal(cliPreAborted.status, "failed");
    assert.equal(cliPreAborted.error?.code, "CLI_ABORTED");
    await assert.rejects(() => stat(markerFile));

    let webhookFetched = false;
    const whPreAborted = await createWebhookAgentRunner({
      fetcher: async () => {
        webhookFetched = true;
        return Response.json({ ok: true });
      },
    }).execute(
      sampleRequest({
        runnerKind: "webhook",
        webhookUrl: "https://external-agent.example.test/wakeup",
      }),
      { signal: ac.signal },
    );
    assert.equal(whPreAborted.status, "failed");
    assert.equal(whPreAborted.error?.code, "WEBHOOK_ABORTED");
    assert.equal(webhookFetched, false);

    let builtinFetched = false;
    const builtinPreAborted = await createBuiltinAgentRunner({
      actions: new ActionRegistry(new PluginRegistry()),
      getEnabledApps: async () => [],
      resolveConnection: async () => ({
        provider: "openai_compatible",
        baseUrl: "http://127.0.0.1:18080/v1",
        apiKey: "sk-test",
        inputRate: 0,
        outputRate: 0,
        connectionVersion: 1,
      }),
      execute: async () => ({}),
      fetcher: async () => {
        builtinFetched = true;
        return Response.json({});
      },
    }).execute(
      sampleRequest({
        connectionId: randomUUID(),
        model: "gpt-4o-mini",
      }),
      { signal: ac.signal },
    );
    assert.equal(builtinPreAborted.status, "failed");
    assert.equal(builtinPreAborted.error?.code, "BUILTIN_ABORTED");
    assert.equal(builtinFetched, false);

    // CLI timeout kills grandchild process group promptly without hanging 15s on pipes
    const gcPidFile = join(scratchDir, "gc.pid");
    const gcScript = join(scratchDir, "gc.sh");
    await writeFile(
      gcScript,
      `#!/bin/sh\nsleep 15 &\necho $! > ${JSON.stringify(gcPidFile)}\nwait\n`,
      { mode: 0o755 },
    );
    const t0 = performance.now();
    const gcOutcome = await createCliAgentRunner({
      cliCommands: { claude: { command: gcScript, args: [] } },
    }).execute(
      sampleRequest({
        runnerKind: "cli",
        cliTimeoutMs: 250,
        mcpUrl: "http://127.0.0.1:3000/api/mcp",
        runToken: "oe_run_gcTimeoutToken1234567890123456789012",
      }),
    );
    const elapsed = performance.now() - t0;
    assert.equal(gcOutcome.status, "uncertain");
    assert.equal(gcOutcome.error?.code, "CLI_TIMEOUT");
    assert.ok(elapsed < 5000, `Expected prompt process-group kill, took ${elapsed}ms`);

    const { readFile } = await import("node:fs/promises");
    const gcPid = Number((await readFile(gcPidFile, "utf8")).trim());
    let alive = true;
    try {
      process.kill(gcPid, 0);
    } catch {
      alive = false;
    }
    if (alive) process.kill(gcPid, "SIGKILL");
    assert.equal(alive, false, "Grandchild process must be killed with process group");
  } finally {
    await rm(scratchDir, { recursive: true, force: true });
  }
});

test("builtin runner invokes live updateAttemptUsage and halts mid-loop even when static budgetRemainingMicroUsd is high", async () => {
  const plugins = new PluginRegistry();
  plugins.register({
    name: "sample",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: [],
    permissions: ["sample:read"],
    publishes: [],
    subscribes: [],
    actions: ["sample.read"],
  });
  const actions = new ActionRegistry(plugins);
  actions.register("sample", {
    name: "sample.read",
    description: "Read item",
    permission: "sample:read",
    mutation: false,
    input: z.strictObject({}),
    output: z.object({ ok: z.boolean() }),
    handler: async () => ({ ok: true }),
  });

  const usageCalls: { cumulativeCostMicroUsd: number; requireHeadroom: boolean }[] = [];
  let settledPayload:
    | { status: string; costMicroUsd?: number | undefined }
    | undefined;
  let llmTurns = 0;

  const runner = createBuiltinAgentRunner({
    actions,
    getEnabledApps: async () => ["sample"],
    resolveConnection: async () => ({
      provider: "openai_compatible",
      baseUrl: "http://127.0.0.1:18080/v1",
      apiKey: "sk-live-budget",
      inputRate: 1_000_000,
      outputRate: 1_000_000,
      connectionVersion: 1,
    }),
    reserveAttempt: async () => ({ allowed: true, attemptId: randomUUID() }),
    updateAttemptUsage: async (_orgId, input) => {
      usageCalls.push({
        cumulativeCostMicroUsd: input.cumulativeCostMicroUsd,
        requireHeadroom: input.requireHeadroom,
      });
      // Simulate concurrent run consuming remaining budget on the second check (pre-turn 1)
      return usageCalls.length >= 2
        ? {
            exceeded: true,
            budgetRemainingMicroUsd: 0,
            reason: "Concurrent spend exhausted cap",
          }
        : { exceeded: false, budgetRemainingMicroUsd: 5_000 };
    },
    settleAttempt: async (_orgId, input) => {
      settledPayload = { status: input.status, costMicroUsd: input.costMicroUsd };
    },
    execute: async () => ({ ok: true }),
    fetcher: async () => {
      llmTurns++;
      return Response.json({
        choices: [
          {
            message: {
              content: null,
              tool_calls: [
                {
                  id: `call_${llmTurns}`,
                  type: "function",
                  function: { name: "sample__read", arguments: "{}" },
                },
              ],
            },
          },
        ],
        usage: { prompt_tokens: 2500, completion_tokens: 2500 },
      });
    },
  });

  const outcome = await runner.execute(
    sampleRequest({
      connectionId: randomUUID(),
      model: "gpt-4o-mini",
      budgetRemainingMicroUsd: 1_000_000,
    }),
  );

  assert.equal(outcome.status, "failed");
  assert.equal(outcome.error?.code, "BUDGET_EXCEEDED");
  assert.equal(llmTurns, 1);
  assert.equal(usageCalls.length, 2);
  assert.deepEqual(usageCalls[0], { cumulativeCostMicroUsd: 5000, requireHeadroom: true });
  assert.deepEqual(usageCalls[1], { cumulativeCostMicroUsd: 5000, requireHeadroom: true });
  assert.equal(settledPayload?.status, "settled");
  assert.equal(settledPayload?.costMicroUsd, 5000);
});

test("cli runner supports gemini and ollama presets (default and custom model) with env overrides and scrubbed env", async () => {
  const { chmod, readFile } = await import("node:fs/promises");
  const scratchDir = await mkdtemp(join(tmpdir(), "oe-cli-gemini-ollama-"));
  const geminiBin = join(scratchDir, "mock-gemini");
  const ollamaBin = join(scratchDir, "mock-ollama");
  const geminiRecord = join(scratchDir, "gemini-record.json");
  const ollamaRecord = join(scratchDir, "ollama-record.json");

  await writeFile(
    geminiBin,
    `#!${process.execPath}
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(geminiRecord)}, JSON.stringify({
  argv: process.argv.slice(2),
  preset: process.env.OWNEVERYTHING_CLI_PRESET,
  hasDbUrl: "DATABASE_URL" in process.env,
}));
console.log(JSON.stringify({ response: "Gemini completed " + process.env.OWNEVERYTHING_RUN_ID }));
`,
  );
  await chmod(geminiBin, 0o755);

  await writeFile(
    ollamaBin,
    `#!${process.execPath}
import { readFileSync, writeFileSync } from "node:fs";
const existing = (() => {
  try { return JSON.parse(readFileSync(${JSON.stringify(ollamaRecord)}, "utf8")); }
  catch { return []; }
})();
existing.push({
  argv: process.argv.slice(2),
  preset: process.env.OWNEVERYTHING_CLI_PRESET,
  hasDbUrl: "DATABASE_URL" in process.env,
});
writeFileSync(${JSON.stringify(ollamaRecord)}, JSON.stringify(existing));
console.log("Ollama summary output");
`,
  );
  await chmod(ollamaBin, 0o755);

  const prevGemini = process.env["OWNEVERYTHING_CLI_COMMAND_GEMINI"];
  const prevOllama = process.env["OWNEVERYTHING_CLI_COMMAND_OLLAMA"];
  const prevDb = process.env["DATABASE_URL"];
  process.env["OWNEVERYTHING_CLI_COMMAND_GEMINI"] = geminiBin;
  process.env["OWNEVERYTHING_CLI_COMMAND_OLLAMA"] = ollamaBin;
  process.env["DATABASE_URL"] = "postgres://secret:secret@localhost/secret";

  try {
    const runner = createCliAgentRunner();
    const runToken = "oe_run_geminiOllamaSecret1234567890123456789";

    const geminiReq = sampleRequest({
      runnerKind: "cli",
      cliPreset: "gemini",
      mcpUrl: "https://workspace.example.com/api/mcp",
      runToken,
    });
    const geminiOutcome = await runner.execute(geminiReq);
    assert.equal(geminiOutcome.status, "completed");
    assert.equal(geminiOutcome.summary, `Gemini completed ${geminiReq.runId}`);

    const geminiRecorded = JSON.parse(await readFile(geminiRecord, "utf8")) as {
      argv: string[];
      preset: string;
      hasDbUrl: boolean;
    };
    assert.equal(geminiRecorded.preset, "gemini");
    assert.equal(geminiRecorded.hasDbUrl, false);
    assert.equal(geminiRecorded.argv[0], "-p");
    assert.equal(geminiRecorded.argv[2], "--output-format");
    assert.equal(geminiRecorded.argv[3], "json");

    // Default ollama model (llama3.2)
    const ollamaDefaultOutcome = await runner.execute(
      sampleRequest({
        runnerKind: "cli",
        cliPreset: "ollama",
        mcpUrl: "https://workspace.example.com/api/mcp",
        runToken,
      }),
    );
    assert.equal(ollamaDefaultOutcome.status, "completed");
    assert.equal(ollamaDefaultOutcome.summary, "Ollama summary output");

    // Custom ollama model
    const ollamaCustomOutcome = await runner.execute(
      sampleRequest({
        runnerKind: "cli",
        cliPreset: "ollama",
        model: "qwen2.5-coder:14b",
        mcpUrl: "https://workspace.example.com/api/mcp",
        runToken,
      }),
    );
    assert.equal(ollamaCustomOutcome.status, "completed");

    const ollamaCalls = JSON.parse(await readFile(ollamaRecord, "utf8")) as Array<{
      argv: string[];
      preset: string;
      hasDbUrl: boolean;
    }>;
    assert.equal(ollamaCalls.length, 2);
    assert.equal(ollamaCalls[0]!.argv[0], "run");
    assert.equal(ollamaCalls[0]!.argv[1], "llama3.2");
    assert.equal(ollamaCalls[0]!.hasDbUrl, false);
    assert.equal(ollamaCalls[1]!.argv[0], "run");
    assert.equal(ollamaCalls[1]!.argv[1], "qwen2.5-coder:14b");
  } finally {
    if (prevGemini === undefined) delete process.env["OWNEVERYTHING_CLI_COMMAND_GEMINI"];
    else process.env["OWNEVERYTHING_CLI_COMMAND_GEMINI"] = prevGemini;
    if (prevOllama === undefined) delete process.env["OWNEVERYTHING_CLI_COMMAND_OLLAMA"];
    else process.env["OWNEVERYTHING_CLI_COMMAND_OLLAMA"] = prevOllama;
    if (prevDb === undefined) delete process.env["DATABASE_URL"];
    else process.env["DATABASE_URL"] = prevDb;
    await rm(scratchDir, { recursive: true, force: true });
  }
});

const dbUrl = process.env["DATABASE_URL"];

test(
  "paired_desktop agent runs are skipped by cloud worker + nextWakeAt, and agents.paired.claimRun/reportRun enforce agents:paired and ownership",
  { skip: dbUrl ? false : "DATABASE_URL not set" },
  async () => {
    const { db, close } = createDb(dbUrl!);
    const rolePermissions = {
      owner: [
        ...workspacePlugin.manifest.permissions,
        "agents:manage",
        "agents:paired",
      ],
      editor: ["approval:checkpoint", "agents:paired"],
      viewer: ["customer:read"],
    } as const;
    const encryptionKey = randomBytes(32).toString("base64");
    const plugins = new PluginRegistry();
    const configurations = new ConfigurationRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const ports = new PortRegistry(plugins);
    const workers = new WorkerLoopRegistry(plugins);
    const runtime = new ActionRuntime(db, actions, bus, ports);
    const agentsPlugin = createAgentsServerPlugin({
      encryptionKey,
      rolePermissions,
      gatewayUrl: "https://workspace.example.test/api/mcp",
    });

    for (const p of [workspacePlugin, agentsPlugin]) {
      plugins.register(p.manifest);
      p.install({
        actions,
        configurations,
        attributes,
        bus: bus.forSubscriber(p.manifest.name),
        execute: runtime.execute.bind(runtime),
        ports,
        workers,
      });
    }

    const seedMember = async (
      organizationId: string,
      role: "owner" | "editor" | "viewer",
    ): Promise<Principal> => {
      const id = randomUUID();
      await db.execute(sql`
        insert into auth_user (id, name, email, email_verified, created_at, updated_at)
        values (${id}, ${`Agent ${role}`}, ${`${id}@example.test`}, false, now(), now())
      `);
      await db.execute(sql`
        insert into memberships (organization_id, user_id, version, role)
        values (${organizationId}, ${id}, 1, ${role})
      `);
      return {
        organizationId,
        actor: { kind: "user", id },
        permissions: [...rolePermissions[role]],
      };
    };

    try {
      await migrateCore(db);
      await agentsPlugin.migrate?.(db);

      const organizationId = `paired-agents-${randomUUID()}`;
      const owner = await seedMember(organizationId, "owner");
      const editorA = await seedMember(organizationId, "editor");
      const editorB = await seedMember(organizationId, "editor");
      const viewer = await seedMember(organizationId, "viewer");

      const as = (p: Principal) => (action: string, input: unknown) =>
        runtime.execute(action, input, p, randomUUID());

      await as(owner)("workspace.agent.register", {
        agentId: "agent:paired-editor-a",
        name: "Paired Editor A",
        responsibleUserId: editorA.actor.id,
      });
      await as(owner)("agents.profile.save", {
        agentId: "agent:paired-editor-a",
        runnerKind: "cli",
        executionTarget: "paired_desktop",
        cliConfig: { preset: "gemini", timeoutMs: 60_000 },
        permissions: ["customer:read"],
      });

      const pairedRun = AgentRun.parse(
        await as(owner)("agents.run.trigger", {
          agentId: "agent:paired-editor-a",
          promptContext: "Run locally on paired desktop",
        }),
      );
      assert.equal(pairedRun.executionTarget, "paired_desktop");
      assert.equal(pairedRun.status, "queued");

      // Cloud worker must NEVER claim or fail a paired_desktop run.
      const cloudWorked = await runAgentRunOnce(
        { runtime, db, ports },
        organizationId,
      );
      assert.equal(cloudWorked, false);
      const stillQueued = AgentRun.parse(
        await as(owner)("agents.run.get", { runId: pairedRun.id }),
      );
      assert.equal(stillQueued.status, "queued");

      // Viewer does not have agents:paired and is denied.
      await assert.rejects(
        () => as(viewer)("agents.paired.claimRun", {}),
        (err) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // Editor B does not own Editor A's paired agent, so claim returns null.
      const editorBClaim = ClaimedRunResult.parse(
        await as(editorB)("agents.paired.claimRun", {}),
      );
      assert.equal(editorBClaim.claim, null);

      // Workspace owner also cannot claim another member's explicitly owned paired agent run.
      const ownerClaimOther = ClaimedRunResult.parse(
        await as(owner)("agents.paired.claimRun", {}),
      );
      assert.equal(ownerClaimOther.claim, null);

      // Editor A claims their own paired_desktop run and gets a scoped oe_run_ token.
      const editorAClaim = ClaimedRunResult.parse(
        await as(editorA)("agents.paired.claimRun", {}),
      );
      assert.ok(editorAClaim.claim);
      assert.equal(editorAClaim.claim.run.id, pairedRun.id);
      assert.equal(editorAClaim.claim.run.status, "running");
      assert.equal(editorAClaim.claim.request.cliPreset, "gemini");
      assert.match(editorAClaim.runToken ?? "", /^oe_run_/);
      assert.ok(editorAClaim.leaseToken);

      // While paired_desktop run is running with a lease, cloud agent-runs nextWakeAt stays null!
      const agentRunsLoop = workers
        .list()
        .find((l) => l.plugin === "agents" && l.id === "agent-runs");
      assert.ok(agentRunsLoop?.nextWakeAt);
      const wake = await agentRunsLoop.nextWakeAt({
        db,
        organizationId,
        ports,
      });
      assert.equal(wake, null);

      // Editor B and workspace owner cannot report completion on Editor A's owned paired run.
      await assert.rejects(
        () =>
          as(editorB)("agents.paired.reportRun", {
            runId: pairedRun.id,
            leaseToken: editorAClaim.leaseToken,
            status: "completed",
            summary: "Hijacked",
          }),
        (err) => err instanceof ActionError && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          as(owner)("agents.paired.reportRun", {
            runId: pairedRun.id,
            leaseToken: editorAClaim.leaseToken,
            status: "completed",
            summary: "Owner hijack",
          }),
        (err) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // Missing leaseToken is rejected with CONFLICT (no optional bypass).
      await assert.rejects(
        () =>
          as(editorA)("agents.paired.reportRun", {
            runId: pairedRun.id,
            status: "completed",
            summary: "Missing lease",
          }),
        (err) => err instanceof ActionError && err.code === "CONFLICT",
      );

      // Mismatched leaseToken is rejected with CONFLICT.
      await assert.rejects(
        () =>
          as(editorA)("agents.paired.reportRun", {
            runId: pairedRun.id,
            leaseToken: randomUUID(),
            status: "completed",
            summary: "Stale lease",
          }),
        (err) => err instanceof ActionError && err.code === "CONFLICT",
      );

      // Editor A reports completion -> status completed.
      const completed = AgentRun.parse(
        await as(editorA)("agents.paired.reportRun", {
          runId: pairedRun.id,
          leaseToken: editorAClaim.leaseToken,
          status: "completed",
          summary: "Finished locally via Gemini CLI",
        }),
      );
      assert.equal(completed.status, "completed");
      assert.equal(completed.summary, "Finished locally via Gemini CLI");

      // Personal AI (Bearer oe_user_) owner principal can invoke workspace.approval.list,
      // workspace.approval.get, and agents.run.list (personalAiCallable: true).
      const personalOwner: Principal = {
        organizationId,
        actor: {
          kind: "user",
          id: owner.actor.id,
          personalAi: {
            tokenId: randomUUID(),
            name: "Paired Desktop",
            authMethod: "token",
          },
        },
        permissions: [
          ...owner.permissions,
          "approval:read",
          "approval:checkpoint",
        ],
      };
      const checkpointCreated = (await as(personalOwner)(
        "workspace.approval.requestCheckpoint",
        {
          reason: "Approve local step",
          checkpoint: {
            pipelineId: "pipe-1",
            stepIndex: 0,
            totalSteps: 1,
            stepTitle: "Step 1",
            commandPreview: "echo hi",
            remainingSteps: [],
          },
        },
      )) as { approvalId: string };
      const approvalsList = (await as(personalOwner)(
        "workspace.approval.list",
        { limit: 10 },
      )) as { rows: Array<{ id: string }> };
      assert.ok(
        approvalsList.rows.some((r) => r.id === checkpointCreated.approvalId),
      );
      const approvalDetail = (await as(personalOwner)(
        "workspace.approval.get",
        { id: checkpointCreated.approvalId },
      )) as { id: string };
      assert.equal(approvalDetail.id, checkpointCreated.approvalId);
      const runsList = (await as(personalOwner)("agents.run.list", {
        limit: 10,
      })) as Array<{ id: string }>;
      assert.ok(runsList.some((r) => r.id === pairedRun.id));
    } finally {
      await close();
    }
  },
);

test(
  "agents.worker.enqueueFromEvent and tickHeartbeats touch inserted paired_desktop runs and touch nothing when enqueued is 0",
  { skip: dbUrl ? false : "DATABASE_URL not set" },
  async () => {
    const { db, close } = createDb(dbUrl!);
    const rolePermissions = {
      owner: [
        ...workspacePlugin.manifest.permissions,
        "agents:manage",
        "agents:paired",
      ],
      editor: ["approval:checkpoint", "agents:paired"],
      viewer: ["customer:read"],
    } as const;
    const encryptionKey = randomBytes(32).toString("base64");
    const plugins = new PluginRegistry();
    const configurations = new ConfigurationRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const ports = new PortRegistry(plugins);
    const workers = new WorkerLoopRegistry(plugins);
    const committed: Array<{ action: string; touched: readonly { module: string; type: string; id: string }[] }> = [];
    const runtime = new ActionRuntime(db, actions, bus, ports, {
      onMutationCommitted: (ev) => {
        committed.push({ action: ev.action, touched: ev.touched });
      },
    });
    const agentsPlugin = createAgentsServerPlugin({
      encryptionKey,
      rolePermissions,
    });

    for (const p of [workspacePlugin, agentsPlugin]) {
      plugins.register(p.manifest);
      p.install({
        actions,
        configurations,
        attributes,
        bus: bus.forSubscriber(p.manifest.name),
        execute: runtime.execute.bind(runtime),
        ports,
        workers,
      });
    }

    try {
      await migrateCore(db);
      await agentsPlugin.migrate?.(db);

      const organizationId = `paired-touch-${randomUUID()}`;
      const ownerId = randomUUID();
      await db.execute(sql`
        insert into auth_user (id, name, email, email_verified, created_at, updated_at)
        values (${ownerId}, 'Touch Owner', ${`${ownerId}@example.test`}, false, now(), now())
      `);
      await db.execute(sql`
        insert into memberships (organization_id, user_id, version, role)
        values (${organizationId}, ${ownerId}, 1, 'owner')
      `);
      await setWorkspaceAppEnabled(db, organizationId, "crm", true);

      const ownerPrincipal: Principal = {
        organizationId,
        actor: { kind: "user", id: ownerId },
        permissions: [...rolePermissions.owner],
      };
      const workerPrincipal: Principal = {
        organizationId,
        actor: { kind: "service", id: "agents.worker" },
        permissions: ["agents:run"],
      };

      await runtime.execute(
        "workspace.agent.register",
        {
          agentId: "agent:paired-event-hb",
          name: "Paired Event + Heartbeat",
          responsibleUserId: ownerId,
        },
        ownerPrincipal,
        randomUUID(),
      );
      await runtime.execute(
        "agents.profile.save",
        {
          agentId: "agent:paired-event-hb",
          runnerKind: "cli",
          executionTarget: "paired_desktop",
          cliConfig: { preset: "gemini", timeoutMs: 60_000 },
          triggers: [
            { kind: "event", pattern: "crm.deal.won", enabled: true },
            { kind: "heartbeat", intervalMinutes: 5, prompt: "Check", enabled: true },
          ],
          permissions: ["customer:read"],
        },
        ownerPrincipal,
        randomUUID(),
      );

      // 1. Non-matching event -> enqueued: 0 -> touched is [].
      committed.length = 0;
      const noopEvent = (await runtime.execute(
        "agents.worker.enqueueFromEvent",
        {
          eventId: randomUUID(),
          eventType: "projects.task.updated",
          aggregateId: randomUUID(),
          occurredAt: new Date().toISOString(),
          actor: { kind: "user", id: ownerId },
          payload: null,
        },
        workerPrincipal,
        randomUUID(),
      )) as { enqueued: number };
      assert.equal(noopEvent.enqueued, 0);
      assert.deepEqual(committed.at(-1)?.touched, []);

      // 2. Matching event -> enqueues paired_desktop run -> touched contains agents:run.
      committed.length = 0;
      const matchedEvent = (await runtime.execute(
        "agents.worker.enqueueFromEvent",
        {
          eventId: randomUUID(),
          eventType: "crm.deal.won",
          aggregateId: randomUUID(),
          occurredAt: new Date().toISOString(),
          actor: { kind: "user", id: ownerId },
          payload: { ok: true },
        },
        workerPrincipal,
        randomUUID(),
      )) as { enqueued: number };
      assert.equal(matchedEvent.enqueued, 1);
      assert.equal(committed.at(-1)?.touched.length, 1);
      assert.equal(committed.at(-1)?.touched[0]?.module, "agents");
      assert.equal(committed.at(-1)?.touched[0]?.type, "run");

      // 3. Future heartbeat -> enqueued: 0 -> touched is [].
      committed.length = 0;
      const noopHb = (await runtime.execute(
        "agents.worker.tickHeartbeats",
        {},
        workerPrincipal,
        randomUUID(),
      )) as { enqueued: number };
      assert.equal(noopHb.enqueued, 0);
      assert.deepEqual(committed.at(-1)?.touched, []);

      // 4. Due heartbeat -> enqueues paired_desktop run -> touched contains agents:run.
      await db.execute(sql`
        update agents_profiles
        set next_heartbeat_at = ${new Date(Date.now() - 60_000).toISOString()}
        where organization_id = ${organizationId} and agent_id = 'agent:paired-event-hb'
      `);
      committed.length = 0;
      const matchedHb = (await runtime.execute(
        "agents.worker.tickHeartbeats",
        {},
        workerPrincipal,
        randomUUID(),
      )) as { enqueued: number };
      assert.equal(matchedHb.enqueued, 1);
      assert.equal(committed.at(-1)?.touched.length, 1);
      assert.equal(committed.at(-1)?.touched[0]?.module, "agents");
      assert.equal(committed.at(-1)?.touched[0]?.type, "run");
    } finally {
      await close();
    }
  },
);

test(
  "agents.run.trigger forbids forged schedule lineage and ScheduleLineagePort returns server-derived lineage",
  { skip: !process.env["DATABASE_URL"] ? "DATABASE_URL not set" : false },
  async () => {
    const { db, close } = createDb(process.env["DATABASE_URL"]!);
    const rolePermissions = {
      owner: [
        ...workspacePlugin.manifest.permissions,
        "agents:manage",
        "agents:run",
        "agents:report",
        "agents:paired",
      ],
      editor: ["approval:checkpoint", "agents:paired"],
      viewer: [],
    } as const;
    const encryptionKey = randomBytes(32).toString("base64");
    const plugins = new PluginRegistry();
    const configurations = new ConfigurationRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const ports = new PortRegistry(plugins);
    const workers = new WorkerLoopRegistry(plugins);
    const runtime = new ActionRuntime(db, actions, bus, ports);
    const agentsPlugin = createAgentsServerPlugin({
      encryptionKey,
      rolePermissions,
    });

    for (const p of [workspacePlugin, agentsPlugin]) {
      plugins.register(p.manifest);
      p.install({
        actions,
        configurations,
        attributes,
        bus: bus.forSubscriber(p.manifest.name),
        execute: runtime.execute.bind(runtime),
        ports,
        workers,
      });
    }

    try {
      await migrateCore(db);
      await agentsPlugin.migrate?.(db);

      const organizationId = `lineage-${randomUUID()}`;
      const ownerId = randomUUID();
      await db.execute(sql`
        insert into auth_user (id, name, email, email_verified, created_at, updated_at)
        values (${ownerId}, 'Lineage Owner', ${`${ownerId}@example.test`}, false, now(), now())
      `);
      await db.execute(sql`
        insert into memberships (organization_id, user_id, version, role)
        values (${organizationId}, ${ownerId}, 1, 'owner')
      `);
      await setWorkspaceAppEnabled(db, organizationId, "agents", true);

      const ownerPrincipal: Principal = {
        organizationId,
        actor: { kind: "user", id: ownerId },
        permissions: [...rolePermissions.owner],
      };

      await runtime.execute(
        "workspace.agent.register",
        {
          agentId: "agent:lineage-test",
          name: "Lineage Test Agent",
          responsibleUserId: ownerId,
        },
        ownerPrincipal,
        randomUUID(),
      );
      await runtime.execute(
        "agents.profile.save",
        {
          agentId: "agent:lineage-test",
          runnerKind: "cli",
          cliConfig: { preset: "gemini", timeoutMs: 60_000 },
          triggers: [],
          permissions: [],
        },
        ownerPrincipal,
        randomUUID(),
      );

      // 1. Caller cannot forge scheduleId / scheduleDefinitionHash on agents.run.trigger input.
      await assert.rejects(
        () =>
          runtime.execute(
            "agents.run.trigger",
            {
              agentId: "agent:lineage-test",
              triggerKind: "manual",
              promptContext: "Attempted forge",
              scheduleId: randomUUID(),
              scheduleDefinitionHash: "a".repeat(64),
            },
            ownerPrincipal,
            randomUUID(),
          ),
        (err) => err instanceof z.ZodError,
      );

      // 2. Direct manual run has null lineage via ScheduleLineagePort.
      const manualRun = AgentRun.parse(
        await runtime.execute(
          "agents.run.trigger",
          {
            agentId: "agent:lineage-test",
            triggerKind: "manual",
            promptContext: "Plain manual run",
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      const lineagePort = ports.get(ScheduleLineagePort);
      assert.ok(lineagePort);
      assert.equal(
        await lineagePort.lookupRunLineage(db, {
          organizationId,
          runId: manualRun.id,
        }),
        null,
      );

      // 3. Mismatched actor.automation vs server lineage symbol is rejected.
      const scheduleLineageSym = Symbol.for(
        "owneverything.automations.scheduleLineage",
      );
      const schedId = randomUUID();
      const schedRunId = randomUUID();
      const defHash = "b".repeat(64);
      await assert.rejects(
        () =>
          runtime.execute(
            "agents.run.trigger",
            {
              agentId: "agent:lineage-test",
              triggerKind: "manual",
              promptContext: "Mismatched actor",
            },
            {
              ...ownerPrincipal,
              [scheduleLineageSym]: {
                scheduleId: schedId,
                scheduleRunId: schedRunId,
                scheduleDefinitionHash: defHash,
                triggerKind: "cron",
              },
            } as Principal,
            randomUUID(),
          ),
        (err) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // 4. Authoritative server-side schedule lineage records and resolves cleanly.
      const scheduledAgentRun = AgentRun.parse(
        await runtime.execute(
          "agents.run.trigger",
          {
            agentId: "agent:lineage-test",
            triggerKind: "manual",
            promptContext: "Scheduled run",
            triggerRef: `schedule:${schedId}:${schedRunId}`,
          },
          {
            organizationId,
            actor: {
              kind: "user",
              id: ownerId,
              automation: { id: schedId, revisionId: schedId },
            },
            permissions: ["agents:manage"],
            [scheduleLineageSym]: {
              scheduleId: schedId,
              scheduleRunId: schedRunId,
              scheduleDefinitionHash: defHash,
              triggerKind: "cron",
            },
          } as Principal,
          randomUUID(),
        ),
      );
      const byRun = await lineagePort.lookupRunLineage(db, {
        organizationId,
        runId: scheduledAgentRun.id,
      });
      assert.deepEqual(byRun, {
        scheduleId: schedId,
        scheduleRunId: schedRunId,
        scheduleDefinitionHash: defHash,
        triggerKind: "cron",
        responsibleMemberId: ownerId,
        agentId: "agent:lineage-test",
      });
      const bySched = await lineagePort.lookupRunLineage(db, {
        organizationId,
        scheduleId: schedId,
      });
      assert.deepEqual(bySched, byRun);
    } finally {
      await close();
    }
  },
);
