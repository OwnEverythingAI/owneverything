import { createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { McpClient } from "./mcp.mjs";

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function listenHttpServer(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      resolve({
        server,
        port,
        baseUrl: `http://127.0.0.1:${port}`,
        close() {
          return new Promise((res) => server.close(() => res()));
        },
      });
    });
  });
}

/**
 * Local OpenAI + Anthropic compatible mock LLM server for deterministic
 * multi-turn tool calling and token-cost budget accounting with zero external network I/O.
 */
export async function startMockLlmServer({
  expectedApiKey = null,
  scriptedTurns = null,
  defaultInputTokens = 1000,
  defaultOutputTokens = 500,
} = {}) {
  const requests = [];
  let turnIndex = 0;

  const instance = await listenHttpServer(async (req, res) => {
    const raw = await readRequestBody(req);
    const bodyText = raw.toString("utf8");
    let body = null;
    try {
      body = bodyText ? JSON.parse(bodyText) : null;
    } catch {
      body = null;
    }
    if (expectedApiKey) {
      const auth = req.headers["authorization"] ?? "";
      const xApiKey = req.headers["x-api-key"] ?? "";
      if (auth !== `Bearer ${expectedApiKey}` && xApiKey !== expectedApiKey) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Invalid API key" } }));
        return;
      }
    }

    const reqPath = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && (reqPath === "/models" || reqPath === "/v1/models")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "gpt-4o-mini",
          object: "list",
          data: [
            { id: "gpt-4o-mini", object: "model" },
            { id: "claude-sonnet-4-6", object: "model" },
          ],
        }),
      );
      return;
    }

    requests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      body,
    });

    const turn = Array.isArray(scriptedTurns)
      ? scriptedTurns[Math.min(turnIndex, scriptedTurns.length - 1)]
      : null;
    turnIndex += 1;

    const isAnthropic = req.url?.includes("/messages");
    const inputTokens = turn?.inputTokens ?? defaultInputTokens;
    const outputTokens = turn?.outputTokens ?? defaultOutputTokens;

    if (isAnthropic) {
      const content = [];
      if (turn?.toolCalls?.length) {
        for (const tc of turn.toolCalls) {
          content.push({
            type: "tool_use",
            id: tc.id ?? `toolu_${turnIndex}`,
            name: tc.name,
            input: tc.input ?? {},
          });
        }
      } else {
        content.push({
          type: "text",
          text: turn?.text ?? "Completed workspace turn.",
        });
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `msg_mock_${turnIndex}`,
          type: "message",
          role: "assistant",
          model: body?.model ?? "claude-sonnet-4-6",
          content,
          stop_reason: turn?.toolCalls?.length ? "tool_use" : "end_turn",
          usage: { input_tokens: inputTokens, output_tokens: outputTokens },
        }),
      );
      return;
    }

    // OpenAI /chat/completions compatible
    const message = turn?.toolCalls?.length
      ? {
          role: "assistant",
          content: null,
          tool_calls: turn.toolCalls.map((tc, idx) => ({
            id: tc.id ?? `call_${turnIndex}_${idx}`,
            type: "function",
            function: {
              name: tc.name,
              arguments: JSON.stringify(tc.input ?? {}),
            },
          })),
        }
      : {
          role: "assistant",
          content: turn?.text ?? "Completed workspace turn.",
        };

    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: `chatcmpl_mock_${turnIndex}`,
        object: "chat.completion",
        model: body?.model ?? "gpt-4o-mini",
        choices: [
          {
            index: 0,
            message,
            finish_reason: turn?.toolCalls?.length ? "tool_calls" : "stop",
          },
        ],
        usage: {
          prompt_tokens: inputTokens,
          completion_tokens: outputTokens,
          total_tokens: inputTokens + outputTokens,
        },
      }),
    );
  });

  return {
    ...instance,
    requests,
    reset() {
      requests.length = 0;
      turnIndex = 0;
    },
  };
}

export function verifyHmacSignature(secret, rawBody, signatureHeader, timestamp = null) {
  if (!signatureHeader || typeof signatureHeader !== "string") return false;
  const clean = signatureHeader.startsWith("sha256=")
    ? signatureHeader.slice(7)
    : signatureHeader;
  const mac = createHmac("sha256", secret);
  if (timestamp !== null && timestamp !== undefined && String(timestamp).length > 0) {
    mac.update(`${timestamp}.`);
  }
  mac.update(rawBody);
  const expected = mac.digest("hex");
  if (clean.length !== expected.length) return false;
  try {
    return timingSafeEqual(Buffer.from(clean), Buffer.from(expected));
  } catch {
    return false;
  }
}

/**
 * Local Webhook/MCP external runner server: receives signed wakeup POSTs,
 * verifies HMAC signatures, calls back into OwnEverything POST /api/mcp,
 * and reports completion via agents.run.complete.
 */
export async function startMockWebhookRunner({
  webhookSecret = null,
  statusCode = 200,
  onWakeup = null,
  mcpActions = [],
  usageReport = { inputTokens: 120, outputTokens: 45, costMicroUsd: 350 },
  autoComplete = true,
} = {}) {
  const deliveries = [];
  let currentStatusCode = statusCode;

  const instance = await listenHttpServer(async (req, res) => {
    const raw = await readRequestBody(req);
    const sig =
      req.headers["x-owneverything-signature"] ??
      req.headers["x-webhook-signature"] ??
      req.headers["x-hub-signature-256"] ??
      null;
    const tsHeader = req.headers["x-owneverything-timestamp"] ?? null;

    if (webhookSecret && (!tsHeader || !verifyHmacSignature(webhookSecret, raw, sig, tsHeader))) {
      deliveries.push({
        url: req.url,
        headers: req.headers,
        raw: raw.toString("utf8"),
        signatureValid: false,
      });
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Invalid webhook signature" }));
      return;
    }

    let payload = null;
    try {
      payload = JSON.parse(raw.toString("utf8"));
    } catch {
      payload = null;
    }

    const record = {
      url: req.url,
      headers: req.headers,
      payload,
      signatureValid: true,
      mcpResults: [],
    };

    if (currentStatusCode >= 400) {
      deliveries.push(record);
      res.writeHead(currentStatusCode, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: `Simulated ${currentStatusCode}` }));
      return;
    }

    let mcp = null;
    try {
      if (payload?.mcpUrl && payload?.runToken && mcpActions.length > 0) {
        mcp = new McpClient(payload.mcpUrl, payload.runToken);
        await mcp.initialize();
        for (const step of mcpActions) {
          if (step.type === "read") {
            record.mcpResults.push(await mcp.callReadTool(step.name, step.args ?? {}));
          } else if (step.type === "mutation") {
            record.mcpResults.push(
              await mcp.callMutationTool(step.name, step.input ?? {}, step.retryKey),
            );
          } else if (step.type === "list") {
            record.mcpResults.push(await mcp.listTools());
          }
        }
      }
      if (onWakeup) {
        await onWakeup(payload, record);
      }
    } catch (err) {
      record.callbackError = err.message;
    }

    if (autoComplete && payload?.mcpUrl && payload?.runToken && payload?.runId) {
      try {
        if (!mcp) {
          mcp = new McpClient(payload.mcpUrl, payload.runToken);
          await mcp.initialize();
        }
        await mcp.callMutationTool("agents.run.complete", {
          runId: payload.runId,
          status: record.callbackError ? "failed" : "completed",
          ...(record.callbackError
            ? { errorMessage: record.callbackError }
            : { summary: "Mock webhook runner completed" }),
          ...(usageReport ? { usage: usageReport } : {}),
        });
        record.completedReported = true;
      } catch (err) {
        record.completeError = err.message;
      }
    }

    deliveries.push(record);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        status: "completed",
        usage: usageReport,
        results: record.mcpResults,
      }),
    );
  });

  return {
    ...instance,
    deliveries,
    setStatusCode(code) {
      currentStatusCode = code;
    },
  };
}

/**
 * Creates a real executable Node CLI runner shim script for testing the `cli` AgentRunner adapter.
 * It reads scoped MCP config + short-lived `oe_run_` token from env/config file and calls POST /api/mcp.
 */
export function createCliRunnerShim(
  dirPath,
  {
    name = "mock-agent-cli.mjs",
    exitCode = 0,
    sleepMs = 0,
    mcpTool = null,
    mcpInput = {},
    mcpIsMutation = false,
  } = {},
) {
  fs.mkdirSync(dirPath, { recursive: true });
  const scriptPath = path.join(dirPath, name);
  const logPath = path.join(dirPath, `${name}.invocations.jsonl`);

  const script = `#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import fs from "node:fs";

const invocation = {
  time: new Date().toISOString(),
  argv: process.argv.slice(2),
  envKeys: Object.keys(process.env).filter((k) => /MCP|OWN|RUN|AGENT|CLAUDE|CODEX|OPENCLAW/i.test(k)),
  mcpUrl: process.env.OWNEVERYTHING_MCP_URL || process.env.MCP_URL || null,
  hasRunToken: Boolean(process.env.OWNEVERYTHING_RUN_TOKEN || process.env.OWNEVERYTHING_MCP_TOKEN),
  mcpConfigPath: process.env.OWNEVERYTHING_MCP_CONFIG || process.env.MCP_CONFIG_PATH || null,
  retryKey: null,
};

let mcpUrl = invocation.mcpUrl;
let token = process.env.OWNEVERYTHING_RUN_TOKEN || process.env.OWNEVERYTHING_MCP_TOKEN || null;

if (invocation.mcpConfigPath && fs.existsSync(invocation.mcpConfigPath)) {
  try {
    const cfg = JSON.parse(fs.readFileSync(invocation.mcpConfigPath, "utf8"));
    invocation.mcpConfigLoaded = true;
    const srv = cfg.mcpServers?.owneverything || Object.values(cfg.mcpServers || {})[0];
    if (srv?.url) mcpUrl = mcpUrl || srv.url;
    if (srv?.headers?.Authorization) {
      token = token || srv.headers.Authorization.replace(/^Bearer\\s+/i, "");
    }
  } catch (e) {
    invocation.mcpConfigError = e.message;
  }
}

if (${sleepMs} > 0) {
  await new Promise((r) => setTimeout(r, ${sleepMs}));
}

const toolName = ${JSON.stringify(mcpTool)};
if (toolName && mcpUrl && token) {
  const retryKey = ${mcpIsMutation} ? "cli-shim-" + randomUUID() : null;
  invocation.retryKey = retryKey;
  const args = ${mcpIsMutation} ? { retryKey, input: ${JSON.stringify(mcpInput)} } : ${JSON.stringify(mcpInput)};
  const res = await fetch(mcpUrl, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "accept": "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      "authorization": "Bearer " + token,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
  });
  invocation.mcpCallStatus = res.status;
  invocation.mcpCallBody = await res.text();
}

fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(invocation) + "\\n");
console.log(JSON.stringify({ ok: ${exitCode === 0}, usage: { inputTokens: 200, outputTokens: 80, costMicroUsd: 400 } }));
process.exit(${exitCode});
`;

  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  return {
    scriptPath,
    logPath,
    readInvocations() {
      if (!fs.existsSync(logPath)) return [];
      return fs
        .readFileSync(logPath, "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((line) => JSON.parse(line));
    },
  };
}

/**
 * Local standalone reference external app implementing the v0.5 External App Protocol:
 * - GET /app.json
 * - GET /health
 * - POST /webhooks/events (HMAC-SHA256 verified) -> calls back into OwnEverything /api/mcp
 */
export async function startReferenceExternalApp({
  id = "ref-ext-app",
  name = "Reference External App",
  version = "0.5.0",
  description = "Standalone reference external app proving app.json + HMAC webhooks + /api/mcp callbacks.",
  webhookSecret = "whsec_reference_external_app_secret_123456",
  subscribes = ["projects.project.created"],
  requestedActions = ["memory.brief.list", "projects.task.create"],
  setupSchema = [
    { key: "apiEndpoint", label: "API Endpoint", type: "url" },
    { key: "apiKey", label: "External API Key", type: "secret" },
  ],
  mcpUrl = null,
  mcpToken = null,
  onWebhookCallback = null,
} = {}) {
  const receivedEvents = [];
  const rejectedEvents = [];
  const callbackResults = [];
  let currentMcpUrl = mcpUrl;
  let currentMcpToken = mcpToken;

  let baseUrl = "";
  const instance = await listenHttpServer(async (req, res) => {
    const raw = await readRequestBody(req);
    if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ status: "ok", app: id, version }));
      return;
    }

    if (req.method === "GET" && req.url === "/app.json") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id,
          name,
          version,
          description,
          baseUrl,
          healthPath: "/health",
          webhookPath: "/webhooks/events",
          webhookSecretRef: "webhookSecret",
          subscribes,
          requestedActions,
          setupSchema,
        }),
      );
      return;
    }

    if (req.method === "POST" && req.url === "/webhooks/events") {
      const sig =
        req.headers["x-owneverything-signature"] ??
        req.headers["x-webhook-signature"] ??
        "";
      const tsHeader = req.headers["x-owneverything-timestamp"] ?? null;
      if (webhookSecret && !tsHeader) {
        rejectedEvents.push({ reason: "missing_timestamp", headers: req.headers, raw: raw.toString("utf8") });
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Missing webhook timestamp" }));
        return;
      }
      if (tsHeader) {
        const ageSec = Math.abs(Date.now() / 1000 - Number(tsHeader));
        if (!Number.isFinite(ageSec) || ageSec > 300) {
          rejectedEvents.push({ reason: "stale_timestamp", headers: req.headers, raw: raw.toString("utf8") });
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Stale webhook timestamp" }));
          return;
        }
      }
      if (webhookSecret && !verifyHmacSignature(webhookSecret, raw, sig, tsHeader)) {
        rejectedEvents.push({ reason: "invalid_signature", headers: req.headers, raw: raw.toString("utf8") });
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid HMAC signature" }));
        return;
      }

      const event = JSON.parse(raw.toString("utf8"));
      receivedEvents.push({ headers: req.headers, event });

      const cbUrl = event.mcpUrl || currentMcpUrl;
      const cbToken = event.runToken || currentMcpToken;
      if (onWebhookCallback && cbUrl && cbToken) {
        const mcp = new McpClient(cbUrl, cbToken);
        await mcp.initialize();
        const cbResult = await onWebhookCallback(event, mcp);
        callbackResults.push(cbResult);
      }

      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, received: event.event?.type ?? event.type ?? "event" }));
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  baseUrl = instance.baseUrl;

  return {
    ...instance,
    id,
    webhookSecret,
    receivedEvents,
    rejectedEvents,
    callbackResults,
    setMcpCredentials(url, token) {
      currentMcpUrl = url;
      currentMcpToken = token;
    },
    getManifest() {
      return {
        id,
        name,
        version,
        description,
        baseUrl,
        healthPath: "/health",
        webhookPath: "/webhooks/events",
        webhookSecretRef: "webhookSecret",
        subscribes,
        requestedActions,
        setupSchema,
      };
    },
  };
}
