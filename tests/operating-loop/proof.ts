// The v0.5 Hero Loop acceptance proof. Started by run.mjs, which owns the
// disposable databases, per-run secrets, isolated TMPDIR, and production build.
//
// Drives the unmodified production server (apps/web/.output/server/index.mjs)
// with OWNEVERYTHING_EMBEDDED_WORKER=1 over real HTTP (/api/setup,
// /api/auth/sign-in/email, /api/actions, /api/mcp, and page routes). Only
// external interfaces (a deterministic OpenAI-compatible LLM endpoint and a
// signed webhook receiver) run as local 127.0.0.1 HTTP servers.
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createPlatform } from "../../apps/web/src/server/platform.ts";
import { workspaceSetupCode } from "../../packages/core/src/auth/setup.ts";
import { mcpClient } from "./mcp-call.mjs";

const webRequire = createRequire(
  new URL("../../apps/web/package.json", import.meta.url),
);
const { sql } = webRequire("drizzle-orm") as typeof import("drizzle-orm");

const env = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`run.mjs sets ${name}`);
  return value;
};

const repository = env("LOOP_REPOSITORY");
const work = env("LOOP_WORK");
const sourceUrl = env("LOOP_SOURCE_DATABASE_URL");
const restoreUrl = env("LOOP_RESTORE_DATABASE_URL");
const authSecret = env("LOOP_AUTH_SECRET");
const agentEncryptionKey = env("LOOP_AGENT_ENCRYPTION_KEY");
const inboxEncryptionKey = env("LOOP_INBOX_ENCRYPTION_KEY");
const webhookSecret = env("LOOP_WEBHOOK_SECRET");
const llmApiKey = env("LOOP_LLM_API_KEY");
const here = fileURLToPath(new URL(".", import.meta.url));

const organizationId = `loop-${randomUUID()}`;
const ownerEmail = "owner@hero-loop.example.test";
const ownerPassword = "Hero-Loop-Owner-Password-9012";

const secrets = new Set<string>([
  authSecret,
  agentEncryptionKey,
  inboxEncryptionKey,
  webhookSecret,
  llmApiKey,
  ownerPassword,
]);

const logs: string[] = [];
const log = (line: string) => {
  logs.push(line);
  console.log(line);
};

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function capture(child: ChildProcess, prefix: string) {
  let buffered = "";
  const take = (chunk: Buffer) => {
    buffered += chunk.toString("utf8");
    let at: number;
    while ((at = buffered.indexOf("\n")) >= 0) {
      log(`${prefix} ${buffered.slice(0, at)}`);
      buffered = buffered.slice(at + 1);
    }
  };
  child.stdout?.on("data", take);
  child.stderr?.on("data", take);
  return () => buffered && log(`${prefix} ${buffered}`);
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

type BuiltServer = {
  url: string;
  stop(): Promise<void>;
  lines: () => string[];
};

const allServerLines: string[] = [];

async function startBuiltServer(databaseUrl: string): Promise<BuiltServer> {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const { NODE_TEST_CONTEXT: _, ...inherited } = process.env;
  const child = spawn(
    process.execPath,
    [join(repository, "apps/web/.output/server/index.mjs")],
    {
      cwd: join(repository, "apps/web"),
      env: {
        ...inherited,
        NODE_ENV: "production",
        HOST: "127.0.0.1",
        PORT: String(port),
        DATABASE_URL: databaseUrl,
        OWNEVERYTHING_EMBEDDED_WORKER: "1",
        OWNEVERYTHING_AUTH_MODE: "local",
        OWNEVERYTHING_PUBLIC_URL: url,
        OWNEVERYTHING_AUTH_SECRET: authSecret,
        OWNEVERYTHING_AGENT_ENCRYPTION_KEY: agentEncryptionKey,
        OWNEVERYTHING_INBOX_ENCRYPTION_KEY: inboxEncryptionKey,
        OWNEVERYTHING_INBOX_GOOGLE_CLIENT_ID: "loop-google-client",
        OWNEVERYTHING_ORGANIZATION_ID: organizationId,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const lines: string[] = [];
  child.stdout!.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) {
      lines.push(line);
      allServerLines.push(line);
    }
  });
  const flush = capture(child, "[web]");
  const deadline = Date.now() + 60_000;
  for (;;) {
    if (child.exitCode !== null)
      throw new Error("The built web server exited unexpectedly");
    try {
      const health = await fetch(`${url}/api/health`);
      if (health.ok) break;
    } catch {
      // keep polling until deadline
    }
    if (Date.now() > deadline)
      throw new Error("The built web server did not start");
    await new Promise((r) => setTimeout(r, 250));
  }
  return {
    url,
    lines: () => lines,
    async stop() {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const closed = new Promise((r) => child.once("close", r));
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 5000);
      await closed;
      clearTimeout(force);
      flush();
    },
  };
}

async function runChild(
  command: string,
  args: string[],
  prefix: string,
  options: { env?: NodeJS.ProcessEnv; cwd?: string } = {},
) {
  const { NODE_TEST_CONTEXT: _, ...inherited } = process.env;
  const child = spawn(command, args, {
    cwd: options.cwd ?? repository,
    env: { ...inherited, ...options.env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk));
  const flush = capture(child, prefix);
  const code = await new Promise<number | null>((r) => child.once("close", r));
  flush();
  if (code !== 0) throw new Error(`${prefix} exited with ${code}`);
  return stdout;
}

class OwnerHttpClient {
  private cookies = new Map<string, string>();
  constructor(private readonly baseUrl: string) {}

  private absorbCookies(response: Response) {
    const setCookies = response.headers.getSetCookie?.() ?? [];
    for (const raw of setCookies) {
      const pair = raw.split(";", 1)[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq), pair.slice(eq + 1));
    }
  }

  private cookieHeader() {
    return [...this.cookies.entries()]
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }

  async postJson(path: string, body: unknown) {
    const cookie = this.cookieHeader();
    const response = await fetch(`${this.baseUrl}${path}`, {
      method: "POST",
      headers: {
        origin: this.baseUrl,
        "content-type": "application/json",
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    });
    this.absorbCookies(response);
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = text;
    }
    return { status: response.status, ok: response.ok, body: parsed, raw: text };
  }

  async getPage(path: string) {
    const cookie = this.cookieHeader();
    const response = await fetch(`${this.baseUrl}${path}`, {
      headers: cookie ? { cookie } : {},
      redirect: "manual",
    });
    await response.body?.cancel().catch(() => {});
    return response.status;
  }

  async setupOwner(name: string, email: string, password: string) {
    const code = workspaceSetupCode({
      mode: "local",
      baseURL: this.baseUrl,
      secret: authSecret,
      organizationId,
    });
    const res = await this.postJson("/api/setup", {
      code,
      name,
      email,
      password,
    });
    assert.equal(res.status, 200, `POST /api/setup failed: ${res.raw}`);
  }

  async signIn(email: string, password: string) {
    const res = await this.postJson("/api/auth/sign-in/email", {
      email,
      password,
    });
    assert.equal(res.status, 200, `Sign-in failed: ${res.raw}`);
    assert.ok(this.cookies.size > 0, "Sign-in must issue session cookies");
  }

  async action<T = any>(
    name: string,
    input: unknown,
    idempotencyKey = randomUUID(),
  ): Promise<T> {
    const res = await this.postJson("/api/actions", {
      action: name,
      input,
      idempotencyKey,
    });
    assert.equal(res.status, 200, `${name} failed (${res.status}): ${res.raw}`);
    return (res.body as { result: T }).result;
  }

  async actionRaw(name: string, input: unknown, idempotencyKey = randomUUID()) {
    return this.postJson("/api/actions", {
      action: name,
      input,
      idempotencyKey,
    });
  }
}

/* ---------- External HTTP Interfaces (Mock LLM + Signed Webhook Receiver) ---------- */

interface LlmContext {
  companyId?: string;
  dealId?: string;
  projectId?: string;
  ticketId?: string;
  mailboxId?: string;
  threadId?: string;
  memoryEntryId?: string;
  createdTaskId?: string;
  createdTaskIdentifier?: string;
  savedReplyId?: string;
  approvalId?: string;
  turnCount: number;
  seenTools: string[];
}

function startMockOpenAIServer(ctx: LlmContext) {
  const server = createHttpServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      const url = req.url ?? "/";
      if (
        req.method === "GET" &&
        (url === "/v1/models" || url === "/v1/models/hero-model")
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        if (url === "/v1/models/hero-model") {
          res.end(JSON.stringify({ id: "hero-model", object: "model" }));
        } else {
          res.end(
            JSON.stringify({
              object: "list",
              data: [{ id: "hero-model", object: "model" }],
            }),
          );
        }
        return;
      }

      if (req.method === "POST" && url === "/v1/chat/completions") {
        const auth = req.headers["authorization"] ?? "";
        if (auth !== `Bearer ${llmApiKey}`) {
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid API key" }));
          return;
        }
        const raw = await readBody(req);
        const body = JSON.parse(raw) as {
          model: string;
          messages: Array<{ role: string; content?: string | null }>;
          tools?: Array<{ function?: { name?: string } }>;
        };
        ctx.turnCount += 1;
        const toolNames = (body.tools ?? [])
          .map((t) => t.function?.name)
          .filter((n): n is string => Boolean(n));
        if (ctx.turnCount === 1) {
          ctx.seenTools = toolNames;
        }

        const toolMessages = body.messages.filter((m) => m.role === "tool");
        for (const msg of toolMessages) {
          if (!msg.content) continue;
          try {
            const parsed = JSON.parse(msg.content) as Record<string, unknown>;
            if (
              typeof parsed["subject"] === "string" &&
              typeof parsed["id"] === "string"
            ) {
              ctx.ticketId = parsed["id"];
              const desc = String(parsed["description"] ?? "");
              const mbMatch = desc.match(/mailbox=([0-9a-f-]{36})/i);
              if (mbMatch?.[1]) ctx.mailboxId = mbMatch[1];
            }
            if (
              Array.isArray(parsed) &&
              parsed[0] &&
              typeof (parsed[0] as Record<string, unknown>)["mailboxId"] ===
                "string"
            ) {
              ctx.threadId = String(
                (parsed[0] as Record<string, unknown>)["id"],
              );
            }
            if (
              Array.isArray(parsed) &&
              parsed[0] &&
              typeof (parsed[0] as Record<string, unknown>)["stageKey"] ===
                "string"
            ) {
              ctx.dealId = String((parsed[0] as Record<string, unknown>)["id"]);
            }
            if (
              typeof parsed["kind"] === "string" &&
              typeof parsed["title"] === "string" &&
              typeof parsed["id"] === "string"
            ) {
              ctx.memoryEntryId = parsed["id"];
            }
            if (
              typeof parsed["identifier"] === "string" &&
              typeof parsed["projectId"] === "string" &&
              typeof parsed["id"] === "string"
            ) {
              ctx.createdTaskId = parsed["id"];
              ctx.createdTaskIdentifier = parsed["identifier"];
            }
            if (
              parsed["status"] === "pending_approval" &&
              typeof parsed["approvalId"] === "string"
            ) {
              ctx.approvalId = parsed["approvalId"];
            }
            if (
              typeof parsed["id"] === "string" &&
              parsed["version"] === 1 &&
              Object.keys(parsed).length === 2 &&
              ctx.turnCount === 4
            ) {
              ctx.savedReplyId = parsed["id"];
            }
          } catch {
            // ignore non-JSON
          }
        }

        const userPrompt =
          body.messages.find((m) => m.role === "user")?.content ?? "";
        const payloadMatch = userPrompt.match(/(\{"id":"[^"]+".*\})/m);
        if (payloadMatch?.[1]) {
          try {
            const p = JSON.parse(payloadMatch[1]) as Record<string, unknown>;
            if (typeof p["id"] === "string") ctx.ticketId = p["id"];
            if (typeof p["companyId"] === "string") ctx.companyId = p["companyId"];
            if (typeof p["projectId"] === "string") ctx.projectId = p["projectId"];
          } catch {
            // ignore
          }
        }

        let toolCalls: Array<{
          id: string;
          type: "function";
          function: { name: string; arguments: string };
        }> = [];
        let content: string | null = null;

        if (ctx.turnCount === 1) {
          toolCalls = [
            {
              id: "call_t1_1",
              type: "function",
              function: {
                name: "memory__entry__search",
                arguments: JSON.stringify({ query: "enterprise SLA triage" }),
              },
            },
            {
              id: "call_t1_2",
              type: "function",
              function: {
                name: "support__ticket__get",
                arguments: JSON.stringify({ id: ctx.ticketId }),
              },
            },
            {
              id: "call_t1_3",
              type: "function",
              function: {
                name: "crm__deal__list",
                arguments: JSON.stringify({}),
              },
            },
          ];
        } else if (ctx.turnCount === 2) {
          assert.ok(
          ctx.mailboxId,
          `Agent should read mailboxId from ticket. userPrompt=${userPrompt.slice(0, 300)} tools=${JSON.stringify(toolMessages.map((m) => m.content))}`,
        );
          assert.ok(ctx.dealId, "Agent should read dealId from crm.deal.list");
          toolCalls = [
            {
              id: "call_t2_1",
              type: "function",
              function: {
                name: "inbox__thread__list",
                arguments: JSON.stringify({ mailboxId: ctx.mailboxId }),
              },
            },
            {
              id: "call_t2_2",
              type: "function",
              function: {
                name: "memory__entry__create",
                arguments: JSON.stringify({
                  kind: "learning",
                  title: "Northstar EU cluster SLA escalation",
                  body: "Enterprise EU cluster timeouts require urgent priority and engineering task tracking.",
                  scopeKind: "customer",
                  scopeId: ctx.companyId,
                  scopeLabel: "Northstar Loop Corp",
                  tags: ["sla", "eu-cluster"],
                  changeNote: "Captured during support triage",
                }),
              },
            },
            {
              id: "call_t2_3",
              type: "function",
              function: {
                name: "crm__company__update",
                arguments: JSON.stringify({
                  id: ctx.companyId,
                  expectedVersion: 1,
                  name: "Northstar Loop Corp (Priority)",
                }),
              },
            },
            {
              id: "call_t2_4",
              type: "function",
              function: {
                name: "crm__deal__update",
                arguments: JSON.stringify({
                  id: ctx.dealId,
                  expectedVersion: 1,
                  stage: "negotiation",
                }),
              },
            },
            {
              id: "call_t2_5",
              type: "function",
              function: {
                name: "support__ticket__update",
                arguments: JSON.stringify({
                  id: ctx.ticketId,
                  expectedVersion: 1,
                  priority: "urgent",
                }),
              },
            },
            {
              id: "call_t2_6",
              type: "function",
              function: {
                name: "support__note__create",
                arguments: JSON.stringify({
                  ticketId: ctx.ticketId,
                  body: "Matched enterprise SLA playbook; escalated priority to urgent.",
                }),
              },
            },
            {
              id: "call_t2_7",
              type: "function",
              function: {
                name: "projects__task__create",
                arguments: JSON.stringify({
                  projectId: ctx.projectId,
                  title: "Resolve EU cluster SLA timeout",
                  description:
                    "Investigate EU gateway latency — preserve this description on partial update.",
                  priority: "high",
                  dueDate: "2026-12-28",
                  references: [
                    { module: "support", type: "ticket", id: ctx.ticketId },
                  ],
                }),
              },
            },
          ];
        } else if (ctx.turnCount === 3) {
          assert.ok(ctx.memoryEntryId, "Agent should capture memoryEntryId");
          assert.ok(ctx.createdTaskId, "Agent should capture createdTaskId");
          assert.ok(ctx.threadId, "Agent should capture threadId");
          toolCalls = [
            {
              id: "call_t3_1",
              type: "function",
              function: {
                name: "memory__entry__update",
                arguments: JSON.stringify({
                  id: ctx.memoryEntryId,
                  expectedVersion: 1,
                  body: "Enterprise EU cluster timeouts require urgent priority, engineering task tracking, and proactive customer reply.",
                  changeNote: "Added customer reply workflow note",
                }),
              },
            },
            {
              id: "call_t3_2",
              type: "function",
              function: {
                name: "projects__task__update",
                arguments: JSON.stringify({
                  id: ctx.createdTaskId,
                  expectedVersion: 1,
                  status: "in_progress",
                }),
              },
            },
            {
              id: "call_t3_3",
              type: "function",
              function: {
                name: "inbox__reply__save",
                arguments: JSON.stringify({
                  threadId: ctx.threadId,
                  to: "customer@northstar-loop.example",
                  body: "We have escalated your EU cluster SLA ticket to urgent and started engineering investigation.",
                }),
              },
            },
          ];
        } else if (ctx.turnCount === 4) {
          assert.ok(ctx.savedReplyId, "Agent should capture savedReplyId");
          toolCalls = [
            {
              id: "call_t4_1",
              type: "function",
              function: {
                name: "inbox__reply__approve",
                arguments: JSON.stringify({
                  id: ctx.savedReplyId,
                  expectedVersion: 1,
                }),
              },
            },
          ];
        } else {
          assert.ok(
            ctx.approvalId,
            "Agent should receive pending_approval approvalId",
          );
          content = `Triage complete. Internal updates applied and external customer reply queued for human approval (${ctx.approvalId}).`;
        }

        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: `chatcmpl-${ctx.turnCount}`,
            object: "chat.completion",
            model: body.model,
            choices: [
              {
                index: 0,
                message: {
                  role: "assistant",
                  content,
                  ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
                },
                finish_reason: toolCalls.length ? "tool_calls" : "stop",
              },
            ],
            usage: {
              prompt_tokens: 180,
              completion_tokens: 65,
            },
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end("Not found");
    },
  );

  return new Promise<{ url: string; stop: () => Promise<void> }>(
    (resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const { port } = server.address() as { port: number };
        resolve({
          url: `http://127.0.0.1:${port}/v1`,
          stop: () => new Promise<void>((r) => server.close(() => r())),
        });
      });
    },
  );
}

interface WebhookObservation {
  runId: string;
  mcpTools: string[];
  memoryHits: number;
  companiesCount: number;
  adminToolDenied: boolean;
}

function startWebhookReceiver() {
  let observation: WebhookObservation | null = null;
  let wakeupError: Error | null = null;
  const server = createHttpServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      if (req.method !== "POST" || req.url !== "/wakeup") {
        res.writeHead(404);
        res.end();
        return;
      }
      try {
        const rawBody = await readBody(req);
        const sig = String(req.headers["x-owneverything-signature"] ?? "");
        const ts = String(req.headers["x-owneverything-timestamp"] ?? "");
        const expected = `sha256=${createHmac("sha256", webhookSecret).update(`${ts}.${rawBody}`).digest("hex")}`;
        assert.equal(
          sig,
          expected,
          "Webhook signature must match HMAC-SHA256(ts.body)",
        );

        const payload = JSON.parse(rawBody) as {
          runId: string;
          runToken: string;
          mcpUrl: string;
          allowedActions: string[];
        };
        assert.match(payload.runToken, /^oe_run_/);
        secrets.add(payload.runToken);

        const client = mcpClient(payload.mcpUrl, payload.runToken);
        const mcpTools = await client.tools();
        const search = await client.call("memory.entry.search", {
          query: "SLA",
        });
        const companies = await client.call("crm.company.list", {});
        let adminToolDenied = false;
        try {
          const adminCall = await client.rawCall("workspace.app.configure", {
            retryKey: "denied-admin-call",
            input: { appId: "support", secrets: { webhookSecret: "whsec-test" } },
          });
          adminToolDenied = adminCall.isError;
        } catch (err) {
          adminToolDenied =
            err instanceof Error &&
            /Unknown or unavailable tool/.test(err.message);
        }
        await client.call("agents.run.complete", {
          retryKey: `wh-complete-${payload.runId}`,
          input: {
            runId: payload.runId,
            status: "completed",
            summary:
              "Webhook agent verified scoped /api/mcp tools and read workspace context.",
            usage: { inputTokens: 45, outputTokens: 20, costMicroUsd: 65 },
          },
        });
        observation = {
          runId: payload.runId,
          mcpTools,
          memoryHits: Array.isArray(search.rows) ? search.rows.length : 0,
          companiesCount: Array.isArray(companies) ? companies.length : 0,
          adminToolDenied,
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
      } catch (err) {
        wakeupError = err instanceof Error ? err : new Error(String(err));
        res.writeHead(500);
        res.end(wakeupError.message);
      }
    },
  );

  return new Promise<{
    url: string;
    getObservation: () => WebhookObservation | null;
    getError: () => Error | null;
    stop: () => Promise<void>;
  }>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      resolve({
        url: `http://127.0.0.1:${port}/wakeup`,
        getObservation: () => observation,
        getError: () => wakeupError,
        stop: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

async function pollUntil<T>(
  label: string,
  fn: () => Promise<T | null | false | undefined>,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for ${label}`);
    }
    await new Promise((r) => setTimeout(r, 250));
  }
}

/* ---------- Step harness ---------- */

const outcomes: Array<{
  step: number;
  title: string;
  status: "PASS" | "FAIL" | "SKIPPED";
  ms: number;
  detail: string;
}> = [];
let failed = false;

async function step(number: number, title: string, fn: () => Promise<string>) {
  const started = Date.now();
  if (failed) {
    outcomes.push({
      step: number,
      title,
      status: "SKIPPED",
      ms: 0,
      detail: "earlier step failed",
    });
    return;
  }
  try {
    const detail = await fn();
    outcomes.push({
      step: number,
      title,
      status: "PASS",
      ms: Date.now() - started,
      detail,
    });
    log(`PASS step ${number}: ${title} — ${detail}`);
  } catch (error) {
    failed = true;
    outcomes.push({
      step: number,
      title,
      status: "FAIL",
      ms: Date.now() - started,
      detail: "",
    });
    log(`FAIL step ${number}: ${title}`);
    console.error(error);
  }
}

/* ---------- Execute Hero Loop ---------- */

const llmCtx: LlmContext = { turnCount: 0, seenTools: [] };
const llm = await startMockOpenAIServer(llmCtx);
const webhook = await startWebhookReceiver();
const platform = createPlatform(sourceUrl);
let server: BuiltServer | undefined;

const state: {
  ownerId: string;
  owner: OwnerHttpClient | null;
  connectionId: string;
  projectId: string;
  companyId: string;
  dealId: string;
  mailboxId: string;
  ticketId: string;
  playbookId: string;
  builtinRunId: string;
  webhookRunId: string;
  agentCredential: string;
  approvalId: string;
} = {
  ownerId: "",
  owner: null,
  connectionId: "",
  projectId: "",
  companyId: "",
  dealId: "",
  mailboxId: "",
  ticketId: "",
  playbookId: "",
  builtinRunId: "",
  webhookRunId: "",
  agentCredential: "",
  approvalId: "",
};

try {
  // Run production boot migration script on source DB before starting server.
  await runChild(
    "pnpm",
    [
      "--filter",
      "@owneverything/web",
      "exec",
      "node",
      "--import",
      "tsx",
      "scripts/boot-migrate.ts",
    ],
    "[migrate]",
    {
      env: {
        DATABASE_URL: sourceUrl,
        OWNEVERYTHING_AUTH_MODE: "local",
        OWNEVERYTHING_PUBLIC_URL: "http://127.0.0.1:3000",
        OWNEVERYTHING_AUTH_SECRET: authSecret,
        OWNEVERYTHING_ORGANIZATION_ID: organizationId,
      },
    },
  );

  server = await startBuiltServer(sourceUrl);
  const owner = new OwnerHttpClient(server.url);
  await owner.setupOwner("Hero Loop Owner", ownerEmail, ownerPassword);
  await owner.signIn(ownerEmail, ownerPassword);
  const members = (await owner.action("workspace.member.list", {
    limit: 50,
  })) as Array<{ id: string; name: string }>;
  state.ownerId = members.find((m) => m.name === "Hero Loop Owner")!.id;
  state.owner = owner;

  await step(
    1,
    "Fresh workspace starter defaults gate catalog routes and actions",
    async () => {
      const apps = (await owner.action("workspace.app.list", {})) as Array<{
        id: string;
        enabled: boolean;
      }>;
      const enabledIds = apps.filter((a) => a.enabled).map((a) => a.id).sort();
      assert.deepEqual(enabledIds, ["agents", "documents", "memory", "projects"]);
      for (const path of [
        "/",
        "/projects",
        "/documents",
        "/memory",
        "/agents",
        "/catalog",
        "/approvals",
        "/audit",
      ]) {
        assert.equal(await owner.getPage(path), 200, `${path} should return 200`);
      }
      for (const path of ["/crm", "/support", "/inbox"]) {
        assert.equal(await owner.getPage(path), 404, `${path} should return 404 while disabled`);
      }
      const crmRes = await owner.actionRaw("crm.company.list", {});
      assert.equal(crmRes.status, 403);
      assert.match(String((crmRes.body as { error?: string }).error), /disabled/i);
      const supportRes = await owner.actionRaw("support.ticket.list", {});
      assert.equal(supportRes.status, 403);
      assert.match(String((supportRes.body as { error?: string }).error), /disabled/i);
      return `4 starter apps enabled (${enabledIds.join(", ")}); disabled catalog routes 404 & actions 403`;
    },
  );

  await step(
    2,
    "1-click runtime Catalog enable unlocks CRM, Support, and Inbox without rebuild",
    async () => {
      for (const appId of ["crm", "support", "inbox"] as const) {
        const updated = (await owner.action("workspace.app.enable", { appId })) as {
          appId: string;
          enabled: boolean;
        };
        assert.equal(updated.enabled, true);
      }
      assert.equal(await owner.getPage("/crm"), 200);
      assert.equal(await owner.getPage("/support"), 200);
      assert.equal(await owner.getPage("/inbox"), 200);
      const companies = await owner.action("crm.company.list", {});
      const tickets = await owner.action("support.ticket.list", {});
      assert.ok(Array.isArray(companies) && Array.isArray(tickets));
      return "enabled crm, support, inbox live on running server (routes 200, actions 200)";
    },
  );

  await step(
    3,
    "Create agent from Role Template with validated LLM connection, budget, rate limits & tiered autonomy policy",
    async () => {
      const savedConn = (await owner.action("agents.connection.save", {
        id: null,
        expectedVersion: null,
        name: "Local OpenAI-compatible LLM",
        provider: "openai_compatible",
        baseUrl: llm.url,
        apiKey: llmApiKey,
        models: [
          {
            id: "hero-model",
            inputMicroUsdPerMillion: 2_000_000,
            outputMicroUsdPerMillion: 4_000_000,
          },
        ],
      })) as { id: string; version: number };
      state.connectionId = savedConn.id;
      await owner.action("agents.connection.validate", {
        id: savedConn.id,
        expectedVersion: savedConn.version,
      });

      const ops = await pollUntil("connection validated by embedded worker", async () => {
        const current = (await owner.action("agents.operations.get", {})) as {
          connections: Array<{ id: string; status: string }>;
          worker: { healthy: boolean } | null;
        };
        const conn = current.connections.find((c) => c.id === savedConn.id);
        return conn?.status === "validated" ? current : null;
      });
      assert.equal(ops.worker?.healthy, true, "embedded worker should record heartbeat");

      const templates = (await owner.action("agents.template.list", {})) as Array<{
        id: string;
      }>;
      assert.ok(templates.some((t) => t.id === "support-triager"));

      const project = (await owner.action("projects.project.create", {
        name: "EU Reliability Escalations",
        ownerId: state.ownerId,
      })) as { id: string };
      state.projectId = project.id;

      const instantiated = (await owner.action("agents.template.instantiate", {
        templateId: "support-triager",
        agentId: "agent:support-triager",
        name: "Support Triager",
        responsibleUserId: state.ownerId,
        runnerKind: "builtin",
        connectionId: savedConn.id,
        model: "hero-model",
        grants: {
          projects: [{ id: project.id, access: "write" }],
          channels: [],
          documentSpaces: [],
          briefs: false,
        },
      })) as {
        identity: {
          agentId: string;
          autonomyPolicy: {
            read: string;
            internal_write: string;
            external_effect: string;
            admin: string;
          };
        };
        profile: {
          version: number;
          triggers: unknown[];
          systemInstructions: string;
          permissions: string[];
          allowedActions: string[] | null;
          memoryScopes: string[];
        };
      };

      assert.deepEqual(instantiated.identity.autonomyPolicy, {
        read: "auto",
        internal_write: "auto",
        external_effect: "approve",
        admin: "deny",
        actionOverrides: {},
      });

      await owner.action("agents.profile.save", {
        agentId: "agent:support-triager",
        expectedVersion: instantiated.profile.version,
        runnerKind: "builtin",
        roleTemplateId: "support-triager",
        connectionId: savedConn.id,
        model: "hero-model",
        systemInstructions: instantiated.profile.systemInstructions,
        triggers: [
          { kind: "event", pattern: "support.ticket.created", enabled: true },
          { kind: "mention", enabled: true },
        ],
        memoryScopes: instantiated.profile.memoryScopes,
        permissions: [
          ...new Set([
            ...instantiated.profile.permissions,
            "customer:write",
            "deal:read",
            "deal:write",
          ]),
        ],
        allowedActions: [
          ...new Set([
            ...(instantiated.profile.allowedActions ?? []),
            "crm.company.update",
            "crm.deal.list",
            "crm.deal.update",
            "projects.task.get",
            "projects.task.update",
          ]),
        ],
        allowWebFetch: false,
        monthlyMicroUsdCap: 10_000_000,
        maxConcurrentRuns: 2,
        maxRunsPerHour: 30,
        maxActionsPerRun: 25,
        maxActionsPerHour: 150,
      });

      // Also instantiate a webhook agent to exercise signed wakeups + HTTP POST /api/mcp tool scoping
      const observer = (await owner.action("agents.template.instantiate", {
        templateId: "sales-crm-assistant",
        agentId: "agent:mcp-observer",
        name: "MCP Observer",
        responsibleUserId: state.ownerId,
        runnerKind: "webhook",
        webhookConfig: {
          url: webhook.url,
          secret: webhookSecret,
          timeoutMs: 15_000,
        },
      })) as { profile: { version: number } };

      await owner.action("agents.profile.save", {
        agentId: "agent:mcp-observer",
        expectedVersion: observer.profile.version,
        runnerKind: "webhook",
        roleTemplateId: "sales-crm-assistant",
        systemInstructions: "Verify scoped MCP access on support ticket creation.",
        triggers: [
          { kind: "event", pattern: "support.ticket.created", enabled: true },
        ],
        memoryScopes: ["workspace", "customer"],
        permissions: [
          "customer:read",
          "memory:read",
          "agents:report",
        ],
        allowedActions: [
          "crm.company.list",
          "memory.entry.search",
        ],
        allowWebFetch: false,
        monthlyMicroUsdCap: null,
        maxConcurrentRuns: 2,
        maxRunsPerHour: 20,
        maxActionsPerRun: 10,
        maxActionsPerHour: 100,
      });

      // Issue standalone oe_agent_ credential for Step 10 post-restore MCP read verification
      const issued = (await owner.action("workspace.agentCredential.issue", {
        agentId: "agent:support-triager",
        permissions: ["memory:read", "project:read", "customer:read"],
      })) as { secret: string };
      assert.match(issued.secret, /^oe_agent_/);
      secrets.add(issued.secret);
      state.agentCredential = issued.secret;

      return "validated openai_compatible connection + instantiated support-triager (builtin) & mcp-observer (webhook)";
    },
  );

  await step(
    4,
    "Event wakeup (support.ticket.created) & role-/app-scoped POST /api/mcp dispatch",
    async () => {
      // Seed Memory playbook, CRM company + deal, Inbox mailbox + inbound thread
      const playbook = (await owner.action("memory.entry.create", {
        kind: "playbook",
        title: "Enterprise SLA triage playbook",
        body: "For EU cluster timeouts, raise ticket priority to urgent, move deal to negotiation, create an engineering task, and queue a customer reply for approval.",
        scopeKind: "workspace",
        tags: ["sla", "triage", "enterprise"],
      })) as { id: string };
      state.playbookId = playbook.id;

      const company = (await owner.action("crm.company.create", {
        name: "Northstar Loop Corp",
        domain: "northstar-loop.example",
        industry: "Software",
        sizeBand: "51-200",
        onDuplicate: "allow",
      })) as { id: string };
      state.companyId = company.id;

      const deal = (await owner.action("crm.deal.create", {
        name: "Northstar Loop Annual Expansion",
        companyId: company.id,
        valueMinor: 4800000,
        currency: "USD",
        stage: "proposal",
        probability: 65,
        source: "Outbound",
        expectedCloseDate: "2026-12-31",
      })) as { id: string };
      state.dealId = deal.id;

      const mailbox = (await owner.action("inbox.mailbox.create", {
        name: "Support Mailbox",
      })) as { id: string };
      state.mailboxId = mailbox.id;

      // Seed active mailbox credential & retained inbound email via inbox.worker.sync
      // (OWNEVERYTHING_INBOX_GOOGLE_CLIENT_SECRET is omitted so no Google HTTP calls ever run).
      const leaseToken = randomUUID();
      await platform.db.execute(
        sql`update inbox_mailboxes
            set credential = 'disposable-never-used',
                email = 'support@northstar-loop.example',
                enabled = true,
                lease_token = ${leaseToken},
                lease_expires_at = ${new Date(Date.now() + 180_000).toISOString()}
            where organization_id = ${organizationId} and id = ${mailbox.id}`,
      );
      await platform.runtime.execute(
        "inbox.worker.sync",
        {
          id: mailbox.id,
          leaseToken,
          credentialVersion: 1,
          replyId: null,
          page: {
            messages: [
              {
                id: "hero-loop-msg-1",
                threadId: "hero-loop-thread-1",
                from: "Customer <customer@northstar-loop.example>",
                to: "support@northstar-loop.example",
                subject: "EU cluster SLA timeout on API",
                text: "Our EU cluster requests started timing out at 08:15 UTC.",
                sentAt: new Date().toISOString(),
                internetMessageId: "<hero-loop-1@northstar-loop.example>",
                outbound: false,
                hasAttachments: false,
              },
            ],
            deletedIds: [],
            complete: true,
            reset: false,
            cursor: {
              phase: "history",
              historyId: "1",
              pageToken: null,
              baseline: null,
            },
          },
        },
        {
          organizationId,
          actor: { kind: "service", id: "inbox.worker" },
          permissions: ["inbox:run"],
        },
        randomUUID(),
      );

      // Create Support ticket -> emits support.ticket.created -> embedded outbox wakes both agents!
      const ticket = (await owner.action("support.ticket.create", {
        subject: "EU cluster SLA timeout",
        description: `Original customer problem description — preserve me. mailbox=${mailbox.id}`,
        companyId: company.id,
        projectId: state.projectId,
      })) as { id: string };
      state.ticketId = ticket.id;

      // Wait for both webhook and builtin runs to complete via the embedded worker
      const completed = await pollUntil(
        "embedded worker to finish webhook + builtin agent runs",
        async () => {
          if (webhook.getError()) throw webhook.getError();
          const obs = webhook.getObservation();
          const builtinRuns = (await owner.action("agents.run.list", {
            agentId: "agent:support-triager",
          })) as Array<{ id: string; status: string; errorMessage: string | null }>;
          const bRun = builtinRuns[0];
          if (bRun?.status === "failed" || bRun?.status === "uncertain") {
            throw new Error(`Builtin run ${bRun.status}: ${bRun.errorMessage}`);
          }
          if (obs && bRun?.status === "completed") {
            const whRun = (await owner.action("agents.run.get", {
              runId: obs.runId,
            })) as { status: string };
            if (whRun.status === "completed") {
              return { obs, bRun };
            }
          }
          return null;
        },
        45_000,
      );

      state.webhookRunId = completed.obs.runId;
      state.builtinRunId = completed.bRun.id;

      // Verify POST /api/mcp tools/list scoping
      assert.ok(completed.obs.mcpTools.includes("crm_company_list"));
      assert.ok(completed.obs.mcpTools.includes("memory_entry_search"));
      assert.ok(completed.obs.mcpTools.includes("agents_run_complete"));
      assert.ok(!completed.obs.mcpTools.some((t) => t.startsWith("github_")));
      assert.ok(!completed.obs.mcpTools.some((t) => t.startsWith("ops_")));
      assert.ok(!completed.obs.mcpTools.includes("workspace_app_configure"));
      assert.ok(!completed.obs.mcpTools.includes("workspace_app_enable"));
      assert.equal(completed.obs.adminToolDenied, true);
      assert.ok(completed.obs.memoryHits >= 1);
      assert.equal(completed.obs.companiesCount, 1);

      // Verify builtin tool scoping excluded disabled apps & admin actions
      assert.ok(!llmCtx.seenTools.some((t) => t.startsWith("github__")));
      assert.ok(!llmCtx.seenTools.some((t) => t.startsWith("ops__")));
      assert.ok(!llmCtx.seenTools.includes("workspace__app__enable"));

      return `webhook MCP tools=${completed.obs.mcpTools.length} (role/app-scoped), builtin run=${state.builtinRunId} (${llmCtx.turnCount} turns)`;
    },
  );

  await step(
    5,
    "Hermes Shared Business Memory search, create, update & agent provenance",
    async () => {
      assert.ok(llmCtx.memoryEntryId, "builtin agent created a memory entry");
      const entry = (await owner.action("memory.entry.get", {
        id: llmCtx.memoryEntryId,
      })) as {
        id: string;
        version: number;
        kind: string;
        createdByKind: string;
        createdById: string;
        createdRunId: string | null;
        updatedByKind: string;
        updatedById: string;
        updatedRunId: string | null;
      };
      assert.equal(entry.kind, "learning");
      assert.equal(entry.version, 2);
      assert.equal(entry.createdByKind, "agent");
      assert.equal(entry.createdById, "agent:support-triager");
      assert.equal(entry.createdRunId, state.builtinRunId);
      assert.equal(entry.updatedByKind, "agent");
      assert.equal(entry.updatedById, "agent:support-triager");
      assert.equal(entry.updatedRunId, state.builtinRunId);

      const revisions = (await owner.action("memory.entry.revisions", {
        id: entry.id,
      })) as { rows: Array<{ version: number; runId: string | null }> };
      assert.equal(revisions.rows.length, 2);
      assert.ok(revisions.rows.every((r) => r.runId === state.builtinRunId));

      const search = (await owner.action("memory.entry.search", {
        query: "EU cluster timeouts",
      })) as { rows: Array<{ id: string }> };
      assert.ok(search.rows.some((r) => r.id === entry.id));

      return `entry ${entry.id} v${entry.version} with provenance runId=${state.builtinRunId}`;
    },
  );

  await step(
    6,
    "Autonomous internal records + partial-patch .update preservation",
    async () => {
      const companies = (await owner.action("crm.company.list", {})) as Array<{
        id: string;
        name: string;
        domain: string | null;
        industry: string | null;
        sizeBand: string | null;
        version: number;
      }>;
      const company = companies.find((c) => c.id === state.companyId)!;
      assert.equal(company.name, "Northstar Loop Corp (Priority)");
      assert.equal(company.version, 2);
      // Partial-patch preserved omitted fields:
      assert.equal(company.domain, "northstar-loop.example");
      assert.equal(company.industry, "Software");
      assert.equal(company.sizeBand, "51-200");

      const deals = (await owner.action("crm.deal.list", {})) as Array<{
        id: string;
        stage: string;
        probability: number | null;
        source: string | null;
        expectedCloseDate: string | null;
        version: number;
      }>;
      const deal = deals.find((d) => d.id === state.dealId)!;
      assert.equal(deal.stage, "negotiation");
      assert.equal(deal.version, 2);
      assert.equal(deal.probability, 65);
      assert.equal(deal.source, "Outbound");
      assert.equal(deal.expectedCloseDate, "2026-12-31");

      const ticket = (await owner.action("support.ticket.get", {
        id: state.ticketId,
      })) as {
        priority: string;
        description: string;
        subject: string;
        version: number;
      };
      assert.equal(ticket.priority, "urgent");
      assert.equal(ticket.version, 2);
      assert.equal(ticket.subject, "EU cluster SLA timeout");
      assert.match(ticket.description, /Original customer problem description — preserve me/);

      const notes = (await owner.action("support.note.list", {
        ticketId: state.ticketId,
      })) as Array<{ body: string }>;
      assert.ok(notes.some((n) => n.body.includes("Matched enterprise SLA playbook")));

      assert.ok(llmCtx.createdTaskId, "builtin agent created a project task");
      const task = (await owner.action("projects.task.get", {
        id: llmCtx.createdTaskId,
      })) as {
        status: string;
        title: string;
        description: string;
        priority: string;
        dueDate: string | null;
        version: number;
      };
      assert.equal(task.status, "in_progress");
      assert.equal(task.version, 2);
      assert.equal(task.title, "Resolve EU cluster SLA timeout");
      assert.match(task.description, /preserve this description on partial update/);
      assert.equal(task.priority, "high");
      assert.equal(task.dueDate, "2026-12-28");

      return "crm.company, crm.deal, support.ticket, projects.task partial updates all preserved omitted fields";
    },
  );

  await step(
    7,
    "Non-blocking pause in Approvals Inbox ONLY for external_effect",
    async () => {
      const run = (await owner.action("agents.run.get", {
        runId: state.builtinRunId,
      })) as {
        status: string;
        pendingApprovalIds: string[];
        costMicroUsd: number | null;
        actionCount: number;
      };
      assert.equal(run.status, "completed");
      assert.equal(run.pendingApprovalIds.length, 1);
      assert.ok((run.costMicroUsd ?? 0) > 0, "builtin run tracked USD usage");
      assert.ok(run.actionCount > 0, "builtin run tracked action count");
      state.approvalId = run.pendingApprovalIds[0]!;

      const thread = (await owner.action("inbox.thread.get", {
        id: llmCtx.threadId,
      })) as {
        replies: Array<{ id: string; status: string }>;
      };
      const draft = thread.replies.find((r) => r.id === llmCtx.savedReplyId)!;
      assert.equal(
        draft.status,
        "draft",
        "inbox.reply.approve must not execute while pending approval",
      );

      const pendingCount = (await owner.action("workspace.approval.count", {})) as {
        pending: number;
      };
      assert.equal(pendingCount.pending, 1);

      const list = (await owner.action("workspace.approval.list", {
        status: "pending",
      })) as {
        rows: Array<{
          id: string;
          action: string;
          riskTier: string;
          agentId: string;
          runId: string | null;
          input: { id: string; expectedVersion: number };
        }>;
      };
      const item = list.rows.find((r) => r.id === state.approvalId)!;
      assert.equal(item.action, "inbox.reply.approve");
      assert.equal(item.riskTier, "external_effect");
      assert.equal(item.agentId, "agent:support-triager");
      assert.equal(item.runId, state.builtinRunId);
      assert.equal(item.input.id, llmCtx.savedReplyId);

      return `approval ${state.approvalId} pending while builtin run completed non-blockingly`;
    },
  );

  await step(
    8,
    "Human approves in Approvals Inbox -> atomic execution & event",
    async () => {
      const resolved = (await owner.action("workspace.approval.approve", {
        id: state.approvalId,
        expectedVersion: 1,
        note: "Approved in v0.5 Hero Loop",
      })) as {
        status: string;
        executionReceiptKey: string | null;
        resolvedBy: string | null;
      };
      assert.equal(resolved.status, "approved");
      assert.equal(resolved.executionReceiptKey, `approval:${state.approvalId}`);
      assert.equal(resolved.resolvedBy, state.ownerId);

      const thread = (await owner.action("inbox.thread.get", {
        id: llmCtx.threadId,
      })) as {
        replies: Array<{ id: string; status: string; approvedBy: string | null }>;
      };
      const reply = thread.replies.find((r) => r.id === llmCtx.savedReplyId)!;
      assert.equal(reply.status, "queued");
      assert.equal(reply.approvedBy, state.ownerId);

      const resolvedEvents = await pollUntil("workspace.approval.resolved event", async () => {
        const page = (await owner.action("workspace.audit.events", {
          typePrefix: "workspace.approval.resolved",
          limit: 10,
        })) as { rows: Array<{ aggregateId: string | null; delivery: string }> };
        return page.rows.find((e) => e.aggregateId === state.approvalId);
      });
      assert.equal(resolvedEvents.aggregateId, state.approvalId);

      return `approval:${state.approvalId} executed inbox.reply.approve atomically (reply queued)`;
    },
  );

  await step(
    9,
    "Full actor attribution trail in Audit & zero plaintext secrets",
    async () => {
      const agentAudit = (await owner.action("workspace.audit.list", {
        runId: state.builtinRunId,
        limit: 100,
      })) as {
        rows: Array<{
          action: string;
          actor: { kind: string; id: string; runId: string | null };
          outcome: string;
        }>;
      };
      const agentActions = new Set(agentAudit.rows.map((r) => r.action));
      for (const expected of [
        "memory.entry.create",
        "memory.entry.update",
        "crm.company.update",
        "crm.deal.update",
        "support.ticket.update",
        "support.note.create",
        "projects.task.create",
        "projects.task.update",
        "inbox.reply.save",
        "inbox.reply.approve",
      ]) {
        assert.ok(
          agentActions.has(expected),
          `Audit trail should contain agent receipt for ${expected}`,
        );
      }
      for (const row of agentAudit.rows) {
        assert.equal(row.actor.kind, "agent");
        assert.equal(row.actor.id, "agent:support-triager");
        assert.equal(row.actor.runId, state.builtinRunId);
      }

      const ownerAudit = (await owner.action("workspace.audit.list", {
        actorKind: "user",
        actorId: state.ownerId,
        limit: 100,
      })) as {
        rows: Array<{ action: string; actor: { kind: string; id: string } }>;
      };
      const ownerActions = new Set(ownerAudit.rows.map((r) => r.action));
      assert.ok(ownerActions.has("workspace.app.enable"));
      assert.ok(ownerActions.has("workspace.approval.approve"));

      const dbMaterial = JSON.stringify([
        await platform.db.execute(
          sql`select key, action, actor, result from action_receipts where organization_id = ${organizationId}`,
        ),
        await platform.db.execute(
          sql`select type, actor, payload, last_error from outbox where organization_id = ${organizationId}`,
        ),
        await platform.db.execute(
          sql`select id, action, input, resolution_note, execution_receipt_key from workspace_approvals where organization_id = ${organizationId}`,
        ),
        await platform.db.execute(
          sql`select id, status, summary, error_message from agents_runs where organization_id = ${organizationId}`,
        ),
      ]);
      const combinedLogs = [...logs, ...allServerLines].join("\n");
      for (const secret of secrets) {
        assert.ok(!dbMaterial.includes(secret), "Plaintext secret must not appear in DB audit/run tables");
        assert.ok(!combinedLogs.includes(secret), "Plaintext secret must not appear in captured logs");
      }

      return `${agentAudit.rows.length} agent receipts + human audit entries verified; ${secrets.size} secrets absent`;
    },
  );

  await step(
    10,
    "Backup/restore continuity & live app disable revokes MCP tools",
    async () => {
      await server!.stop();
      server = undefined;

      const archive = join(work, "backup");
      await runChild(
        "pnpm",
        [
          "--filter",
          "@owneverything/web",
          "exec",
          "node",
          "--import",
          "tsx",
          "scripts/backup.ts",
          "export",
          archive,
          repository,
        ],
        "[backup]",
        {
          env: { DATABASE_URL: sourceUrl, OWNEVERYTHING_PROOF_DIRECTORY: work },
        },
      );
      const manifest = JSON.parse(
        await readFile(join(archive, "installation.json"), "utf8"),
      ) as { enabledModules: string[] };
      for (const mod of ["projects", "documents", "memory", "agents", "crm", "support", "inbox"]) {
        assert.ok(
          manifest.enabledModules.includes(mod),
          `backup manifest includes ${mod}`,
        );
      }

      await runChild(
        "pnpm",
        [
          "--filter",
          "@owneverything/web",
          "exec",
          "node",
          "--import",
          "tsx",
          "scripts/backup.ts",
          "restore",
          archive,
        ],
        "[restore]",
        {
          env: { DATABASE_URL: restoreUrl, OWNEVERYTHING_PROOF_DIRECTORY: work },
        },
      );

      const restored = await startBuiltServer(restoreUrl);
      try {
        const restoredOwner = new OwnerHttpClient(restored.url);
        await restoredOwner.signIn(ownerEmail, ownerPassword);

        const apps = (await restoredOwner.action("workspace.app.list", {})) as Array<{
          id: string;
          enabled: boolean;
        }>;
        for (const appId of ["projects", "documents", "memory", "agents", "crm", "support", "inbox"]) {
          assert.equal(
            apps.find((a) => a.id === appId)?.enabled,
            true,
            `${appId} must stay enabled after restore`,
          );
        }

        const memorySearch = (await restoredOwner.action("memory.entry.search", {
          query: "EU cluster timeouts",
        })) as { rows: Array<{ id: string }> };
        assert.ok(memorySearch.rows.some((r) => r.id === llmCtx.memoryEntryId));

        const auditList = (await restoredOwner.action("workspace.audit.list", {
          runId: state.builtinRunId,
          limit: 20,
        })) as { rows: unknown[] };
        assert.ok(auditList.rows.length > 0);

        // Verify oe_agent_ credential works over POST /api/mcp after restore
        const agentOut = JSON.parse(
          await runChild(
            process.execPath,
            [
              join(here, "agent.mjs"),
              "read",
              llmCtx.createdTaskIdentifier!,
              llmCtx.memoryEntryId!,
            ],
            "[agent]",
            {
              env: {
                LOOP_AGENT_MCP_URL: `${restored.url}/api/mcp`,
                LOOP_AGENT_CREDENTIAL: state.agentCredential,
              },
            },
          ),
        ) as {
          tools: string[];
          entryId: string;
          entryVersion: number;
          taskId: string;
          taskStatus: string;
        };
        assert.equal(agentOut.entryId, llmCtx.memoryEntryId);
        assert.equal(agentOut.entryVersion, 2);
        assert.equal(agentOut.taskId, llmCtx.createdTaskId);
        assert.equal(agentOut.taskStatus, "in_progress");
        assert.ok(agentOut.tools.includes("crm_company_list"));

        // Disable CRM at runtime and verify MCP tools & route revoke immediately
        await restoredOwner.action("workspace.app.disable", { appId: "crm" });
        assert.equal(await restoredOwner.getPage("/crm"), 404);
        const mcpAfterDisable = mcpClient(
          `${restored.url}/api/mcp`,
          state.agentCredential,
        );
        const toolsAfter = await mcpAfterDisable.tools();
        assert.ok(!toolsAfter.some((t) => t.startsWith("crm_")));
      } finally {
        await restored.stop();
      }

      return "restored DB preserved apps, memory, approvals, audit & MCP reads; disabling CRM immediately revoked crm.*";
    },
  );
} finally {
  await server?.stop();
  await llm.stop();
  await webhook.stop();
  await platform.close();
}

const total = outcomes.reduce((sum, o) => sum + o.ms, 0);
log("");
log("v0.5 Hero Loop summary");
for (const o of outcomes) {
  log(
    `  ${o.status.padEnd(7)} ${o.step}. ${o.title} (${(o.ms / 1000).toFixed(1)} s)${o.detail ? ` — ${o.detail}` : ""}`,
  );
}
log(
  `  ${outcomes.filter((o) => o.status === "PASS").length}/${outcomes.length} steps passed in ${(total / 1000).toFixed(1)} s`,
);
if (failed || outcomes.some((o) => o.status !== "PASS")) {
  process.exitCode = 1;
}
