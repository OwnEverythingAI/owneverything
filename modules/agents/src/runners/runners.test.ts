import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  DEFAULT_AGENT_AUTONOMY_POLICY,
  PLUGIN_API_VERSION,
  matchesEventPattern,
  type AgentRunRequest,
} from "@owneverything/contracts";
import { ActionRegistry, PluginRegistry } from "@owneverything/core";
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
