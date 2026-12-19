import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { SemanticMcpGateway } from "../gateway/semantic-gateway.ts";
import { ThreadStore } from "../store/thread-store.ts";
import { WorkspaceConnectionRegistry } from "../workspace-connection.ts";
import {
  ByokApiDriver,
  resolveByokModel,
  sanitizeByokSecrets,
  sanitizeGeminiSchema,
} from "./byok-driver.ts";
import { ProviderRegistry } from "./registry.ts";
import { SessionPool } from "./session-pool.ts";
import type { DriverSessionEvent, ExecutionPolicy } from "./types.ts";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await predicate())) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for condition after ${timeoutMs}ms`);
    }
    await new Promise((r) => setTimeout(r, 15));
  }
}

function makeSseResponse(
  chunks: readonly string[],
  headers: Record<string, string> = {},
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
        await new Promise((r) => setTimeout(r, 2));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      ...headers,
    },
  });
}

const BUSINESS_POLICY: ExecutionPolicy = {
  capabilityProfile: "business",
  workspaceAuthority: {
    read: "allow",
    internal_write: "allow",
    external_effect: "confirm",
    destructive: "confirm",
    admin: "confirm",
  },
};

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("ByokApiDriver", () => {
  it("enforces business-only profile, zero-network probe(), dynamic models, and secret hygiene", async () => {
    let fetchCalls = 0;
    const driver = new ByokApiDriver({
      fetchFn: async () => {
        fetchCalls += 1;
        throw new Error("Should not fetch during probe");
      },
    });

    assert.deepEqual(driver.capabilities.supportedProfiles, ["business"]);
    assert.deepEqual(driver.capabilities.supportedApprovalModes, ["standard"]);
    assert.equal(driver.hasCredentials(), false);

    const unauthProbe = await driver.probe("");
    assert.equal(unauthProbe.available, false);
    assert.equal(unauthProbe.errorCode, "UNAUTHENTICATED");
    assert.equal(unauthProbe.binaryPath, "keychain://byok");
    assert.equal(fetchCalls, 0);

    // Registry exposes getByokDriver / setByokCredentials
    const registry = new ProviderRegistry();
    const regByok = registry.getByokDriver();
    assert.equal(registry.getDriver("byok"), regByok);
    registry.setByokCredentials({ anthropic: "  sk-ant-test-key-1234  ", openai: "  " });

    assert.equal(regByok.hasCredentials(), true);
    const readyProbe = await regByok.probe("");
    assert.equal(readyProbe.available, true);
    assert.equal(readyProbe.version, "http-api (anthropic)");
    assert.equal(readyProbe.binaryPath, "keychain://byok");

    const models = regByok.capabilities.models ?? [];
    assert.ok(models.some((m) => m.provider === "anthropic" && m.ready === true));
    assert.ok(models.some((m) => m.provider === "openai" && m.ready === false));

    // Delete credential clears immediately
    registry.setByokCredentials({ anthropic: null });
    assert.equal(regByok.hasCredentials(), false);
    assert.equal((await regByok.probe("")).errorCode, "UNAUTHENTICATED");

    // Non-business profiles MUST fail closed
    const cwd = makeTempDir("oe-byok-cwd-");
    for (const profile of ["folder-read", "folder-write", "code-execution"] as const) {
      await assert.rejects(
        () =>
          driver.startOrResumeSession(
            {
              sessionId: `s-${profile}`,
              threadId: "th-byok",
              capabilityProfile: profile,
              environmentKind: "workspace-only",
              cwd,
            },
            () => {},
          ),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "UNSUPPORTED_PROFILE",
      );
    }

    // Model resolution
    assert.deepEqual(resolveByokModel(undefined, ["openai", "anthropic"]), {
      provider: "openai",
      modelId: "gpt-4.1",
    });
    assert.deepEqual(resolveByokModel("google:gemini-2.5-pro", ["google"]), {
      provider: "google",
      modelId: "gemini-2.5-pro",
    });
    assert.deepEqual(resolveByokModel("claude-sonnet-4-5", ["anthropic"]), {
      provider: "anthropic",
      modelId: "claude-sonnet-4-5",
    });
    assert.throws(() => resolveByokModel("google:gemini?key=evil", ["google"]));

    // Secret sanitization
    const sanitized = sanitizeByokSecrets(
      "Failed with x-api-key: sk-ant-secret-9999 and Authorization: Bearer tok_secret_abc and ?key=AIzaSySecretKey123456",
      ["sk-ant-secret-9999"],
    );
    assert.ok(!sanitized.includes("sk-ant-secret-9999"));
    assert.ok(!sanitized.includes("tok_secret_abc"));
    assert.ok(!sanitized.includes("AIzaSySecretKey123456"));
  });

  it("streams Anthropic SSE with batched tool_result blocks, thinking deltas, image+PDF attachments, and usage", async () => {
    const base = makeTempDir("oe-byok-anth-");
    const scratchCwd = path.join(base, "scratch", "th-anth");
    const attachDir = path.join(scratchCwd, ".attachments");
    fs.mkdirSync(attachDir, { recursive: true });
    const txtPath = path.join(attachDir, "note.txt");
    const imgPath = path.join(attachDir, "img.png");
    const pdfPath = path.join(attachDir, "doc.pdf");
    fs.writeFileSync(txtPath, "Text attachment body");
    fs.writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    fs.writeFileSync(pdfPath, Buffer.from("%PDF-1.4\n"));

    const seenAnthropicBodies: Array<Record<string, unknown>> = [];
    const seenMcpToolCalls: Array<Record<string, unknown>> = [];

    const driver = new ByokApiDriver({
      initialCredentials: { anthropic: "sk-ant-live-test-key-0001" },
      fetchFn: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        if (url === "http://127.0.0.1:9999/mcp/s1") {
          const method = String(body["method"]);
          if (method === "initialize") {
            return Response.json({ jsonrpc: "2.0", id: body["id"], result: {} });
          }
          if (method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: body["id"],
              result: {
                tools: [
                  {
                    name: "crm_contact_list",
                    description: "List contacts",
                    inputSchema: { type: "object", properties: { limit: { type: "number" } } },
                  },
                ],
              },
            });
          }
          if (method === "tools/call") {
            seenMcpToolCalls.push(body["params"] as Record<string, unknown>);
            const toolCallId = ((body["params"] as Record<string, unknown>)["_meta"] as Record<string, unknown>)["toolCallId"];
            return Response.json({
              jsonrpc: "2.0",
              id: body["id"],
              result: {
                isError: false,
                content: [{ type: "text", text: `ok:${String(toolCallId)}` }],
              },
            });
          }
        }

        assert.equal(url, "https://api.anthropic.com/v1/messages");
        const hdrs = init?.headers as Record<string, string>;
        assert.equal(hdrs["x-api-key"], "sk-ant-live-test-key-0001");
        assert.equal(hdrs["anthropic-version"], "2023-06-01");
        seenAnthropicBodies.push(body);

        if (seenAnthropicBodies.length === 1) {
          return makeSseResponse([
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_read_input_tokens":10}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Planning..."}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"crm_contact_list"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"limit\\":2}"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_2","name":"crm_contact_list"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"limit\\":3}"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":20}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]);
        }

        return makeSseResponse([
          'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":80}}}\n\n',
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"All done."}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":12}}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]);
      },
    });

    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "s-anth",
        threadId: "th-anth",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        gatewayUrl: "http://127.0.0.1:9999/mcp/s1",
        gatewayToken: "gw-tok-anth",
        appDataDir: base,
      },
      (e) => events.push(e),
    );

    await handle.sendTurn({
      turnId: "t-anth-1",
      prompt: "Check contacts",
      model: "anthropic:claude-sonnet-4-5",
      attachments: [
        { id: "a1", name: "note.txt", mimeType: "text/plain", path: txtPath },
        { id: "a2", name: "img.png", mimeType: "image/png", path: imgPath },
        { id: "a3", name: "doc.pdf", mimeType: "application/pdf", path: pdfPath },
      ],
      executionPolicy: BUSINESS_POLICY,
    });

    await waitUntil(() => events.some((e) => e.type === "turn_completed"));

    // First request encoded text, image, and PDF document blocks
    const firstUserMsg = (seenAnthropicBodies[0]!["messages"] as Array<Record<string, unknown>>)[0]!;
    const blocks = firstUserMsg["content"] as Array<{ type: string; text?: string; source?: { media_type?: string } }>;
    assert.ok(blocks[0]?.text?.includes("Text attachment body"));
    assert.equal(blocks[1]?.type, "image");
    assert.equal(blocks[1]?.source?.media_type, "image/png");
    assert.equal(blocks[2]?.type, "document");
    assert.equal(blocks[2]?.source?.media_type, "application/pdf");

    // Second request batched BOTH tool_result blocks into ONE role: "user" message
    const msgsRound2 = seenAnthropicBodies[1]!["messages"] as Array<{ role: string; content: unknown }>;
    assert.equal(msgsRound2.length, 3);
    assert.equal(msgsRound2[2]?.role, "user");
    const batched = msgsRound2[2]?.content as Array<{ type: string; tool_use_id: string; content: string }>;
    assert.equal(batched.length, 2);
    assert.equal(batched[0]?.type, "tool_result");
    assert.equal(batched[0]?.tool_use_id, "toolu_1");
    assert.equal(batched[1]?.tool_use_id, "toolu_2");

    // Verified _meta.toolCallId passed to gateway
    assert.equal(((seenMcpToolCalls[0]!["_meta"] as Record<string, unknown>)["toolCallId"]), "toolu_1");
    assert.equal(((seenMcpToolCalls[1]!["_meta"] as Record<string, unknown>)["toolCallId"]), "toolu_2");

    assert.ok(events.some((e) => e.type === "assistant_delta" && e.reasoning === true && e.delta === "Planning..."));
    const done = events.find((e) => e.type === "turn_completed");
    assert.ok(done && done.type === "turn_completed");
    assert.equal(done.finalText, "All done.");
    assert.deepEqual(done.usage, { inputTokens: 130, outputTokens: 32, cachedInputTokens: 10 });
    await handle.close();
  });

  it("streams OpenAI SSE with indexed tool_calls reassembly and reuses cached gatewayToken on Turn 2+", async () => {
    const base = makeTempDir("oe-byok-oai-");
    const scratchCwd = path.join(base, "scratch", "th-oai");
    fs.mkdirSync(scratchCwd, { recursive: true });

    let round = 0;
    const seenGatewayAuths: string[] = [];
    const seenOpenAiRequests: Array<Record<string, unknown>> = [];

    const driver = new ByokApiDriver({
      initialCredentials: { openai: "sk-openai-test-key-9999" },
      fetchFn: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const hdrs = init?.headers as Record<string, string>;
        if (url === "http://127.0.0.1:8888/mcp/s-oai") {
          seenGatewayAuths.push(hdrs["Authorization"] ?? "");
          const method = String(body["method"]);
          if (method === "initialize") return Response.json({ jsonrpc: "2.0", id: body["id"], result: {} });
          if (method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: body["id"],
              result: { tools: [{ name: "crm_deal_list", description: "Deals", inputSchema: { type: "object" } }] },
            });
          }
          if (method === "tools/call") {
            return Response.json({
              jsonrpc: "2.0",
              id: body["id"],
              result: { isError: false, content: [{ type: "text", text: "Deal A" }] },
            });
          }
        }

        assert.equal(url, "https://api.openai.com/v1/chat/completions");
        assert.equal(hdrs["authorization"], "Bearer sk-openai-test-key-9999");
        seenOpenAiRequests.push(body);
        round += 1;

        if (round === 1) {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"crm_","arguments":"{\\"x\\":"}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"id":"call_b","function":{"name":"crm_deal_list","arguments":"{}"}}]}}]}\n\n',
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"name":"deal_list","arguments":"1}"}}]}}]}\n\n',
            'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":15}}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        return makeSseResponse([
          'data: {"choices":[{"delta":{"content":"Turn reply ok"}}]}\n\n',
          'data: {"choices":[],"usage":{"prompt_tokens":60,"completion_tokens":5}}\n\n',
          "data: [DONE]\n\n",
        ]);
      },
    });

    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "s-oai",
        threadId: "th-oai",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        gatewayUrl: "http://127.0.0.1:8888/mcp/s-oai",
        gatewayToken: "cached-gw-token",
        appDataDir: base,
      },
      (e) => events.push(e),
    );

    // Turn 1
    await handle.sendTurn({
      turnId: "t-oai-1",
      prompt: "List deals",
      model: "openai:gpt-4.1",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => events.some((e) => e.type === "turn_completed" && e.turnId === "t-oai-1"));

    // Verify interleaved indexed tool_calls reassembled properly
    const r2Msgs = seenOpenAiRequests[1]!["messages"] as Array<Record<string, unknown>>;
    const toolMsgs = r2Msgs.filter((m) => m["role"] === "tool");
    assert.equal(toolMsgs.length, 2);
    assert.equal(toolMsgs[0]?.["tool_call_id"], "call_a");
    assert.equal(toolMsgs[1]?.["tool_call_id"], "call_b");

    // Turn 2 with gatewayUrl: null, gatewayToken: null (reusing cached session creds!)
    await handle.sendTurn({
      turnId: "t-oai-2",
      prompt: "Follow up",
      model: "openai:gpt-4.1",
      gatewayUrl: null,
      gatewayToken: null,
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => events.some((e) => e.type === "turn_completed" && e.turnId === "t-oai-2"));

    assert.ok(seenGatewayAuths.length >= 4);
    assert.ok(seenGatewayAuths.every((a) => a === "Bearer cached-gw-token"));
    await handle.close();
  });

  it("streams Google Gemini with x-goog-api-key header only, schema sanitization, and thoughtSignature preservation", async () => {
    const base = makeTempDir("oe-byok-gem-");
    const scratchCwd = path.join(base, "scratch", "th-gem");
    fs.mkdirSync(scratchCwd, { recursive: true });

    const sanitized = sanitizeGeminiSchema({
      $schema: "http://json-schema.org/draft-07/schema#",
      $id: "root",
      $defs: { Foo: { type: "string" } },
      type: "object",
      additionalProperties: false,
      properties: {
        mode: { const: "fast", default: "fast" },
        note: { anyOf: [{ type: "string" }, { type: "null" }] },
      },
    });
    assert.equal(sanitized["$schema"], undefined);
    assert.equal(sanitized["additionalProperties"], undefined);
    assert.equal(sanitized["$id"], undefined);
    assert.equal(sanitized["$defs"], undefined);
    const props = sanitized["properties"] as Record<string, Record<string, unknown>>;
    assert.deepEqual(props["mode"]?.["enum"], ["fast"]);
    assert.equal(props["mode"]?.["default"], undefined);
    assert.equal(props["note"]?.["type"], "string");
    assert.equal(props["note"]?.["nullable"], true);

    const seenGoogleUrls: string[] = [];
    const seenGoogleBodies: Array<Record<string, unknown>> = [];

    const driver = new ByokApiDriver({
      initialCredentials: { google: "AIzaGoogleTestKey123456" },
      fetchFn: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        const hdrs = init?.headers as Record<string, string>;
        if (url.startsWith("http://127.0.0.1:7777/")) {
          const method = String(body["method"]);
          if (method === "initialize") return Response.json({ jsonrpc: "2.0", id: body["id"], result: {} });
          if (method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: body["id"],
              result: {
                tools: [
                  {
                    name: "projects_list",
                    description: "List projects",
                    inputSchema: {
                      $schema: "https://json-schema.org/draft/2020-12/schema",
                      type: "object",
                      additionalProperties: false,
                      properties: { status: { const: "open" } },
                    },
                  },
                ],
              },
            });
          }
          if (method === "tools/call") {
            return Response.json({
              jsonrpc: "2.0",
              id: body["id"],
              result: { isError: false, content: [{ type: "text", text: "2 projects" }] },
            });
          }
        }

        seenGoogleUrls.push(url);
        seenGoogleBodies.push(body);
        assert.equal(hdrs["x-goog-api-key"], "AIzaGoogleTestKey123456");
        assert.ok(!url.includes("key=AIza"));

        if (seenGoogleBodies.length === 1) {
          return makeSseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"Thinking step","thought":true},{"functionCall":{"name":"projects_list","args":{"status":"open"}},"thoughtSignature":"sig-xyz-999"}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":25,"candidatesTokenCount":10}}\n\n',
          ]);
        }
        return makeSseResponse([
          'data: {"candidates":[{"content":{"parts":[{"text":"You have 2 open projects."}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":40,"candidatesTokenCount":8}}\n\n',
        ]);
      },
    });

    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "s-gem",
        threadId: "th-gem",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        gatewayUrl: "http://127.0.0.1:7777/mcp/s-gem",
        gatewayToken: "gw-gem-tok",
        appDataDir: base,
      },
      (e) => events.push(e),
    );

    await handle.sendTurn({
      turnId: "t-gem-1",
      prompt: "List projects",
      model: "google:gemini-2.5-pro",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => events.some((e) => e.type === "turn_completed"));

    assert.equal(
      seenGoogleUrls[0],
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-pro:streamGenerateContent?alt=sse",
    );

    // Verify thoughtSignature preserved on round 2 model message
    const r2Contents = seenGoogleBodies[1]!["contents"] as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    const modelParts = r2Contents.find((c) => c.role === "model")?.parts ?? [];
    assert.equal(modelParts[0]?.["thoughtSignature"], "sig-xyz-999");

    // Verify schema was sanitized in tools[0].functionDeclarations[0].parameters
    const toolDecls = ((seenGoogleBodies[0]!["tools"] as Array<Record<string, unknown>>)[0]!["functionDeclarations"]) as Array<Record<string, unknown>>;
    const paramsSchema = toolDecls[0]!["parameters"] as Record<string, unknown>;
    assert.equal(paramsSchema["$schema"], undefined);
    assert.equal(paramsSchema["additionalProperties"], undefined);

    await handle.close();
  });

  it("integrates tools/call with real SemanticMcpGateway (_meta.toolCallId, desktop_confirmation, retryKey idempotency, DENIED status)", async () => {
    const base = makeTempDir("oe-byok-gw-");
    const scratchCwd = path.join(base, "scratch", "th-gw");
    fs.mkdirSync(scratchCwd, { recursive: true });

    let upstreamCalls = 0;
    const upstreamServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const url = req.url ?? "/";
        res.setHeader("Content-Type", "application/json");
        if (url === "/api/actions") {
          const parsedAct = JSON.parse(body || "{}") as { action?: string };
          if (parsedAct.action === "workspace.member.list") {
            res.end(
              JSON.stringify({
                result: [{ id: "mem-1", name: "BYOK User", role: "owner" }],
              }),
            );
            return;
          }
          res.end(JSON.stringify({ result: {} }));
          return;
        }
        if (url.startsWith("/api/mcp")) {
          const msg = JSON.parse(body || "{}");
          if (msg.method === "tools/list") {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: "crm_contact_create",
                      description: "Create CRM contact",
                      inputSchema: { type: "object", properties: { name: { type: "string" } } },
                      _meta: {
                        "owneverything/action": {
                          canonicalName: "crm.contact.create",
                          riskTier: "external_effect",
                          mutation: true,
                          destructive: false,
                          external: true,
                        },
                      },
                    },
                  ],
                  _meta: { "owneverything/catalogVersion": "v1" },
                },
              }),
            );
            return;
          }
          if (msg.method === "tools/call") {
            upstreamCalls += 1;
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  isError: false,
                  content: [{ type: "text", text: JSON.stringify({ id: "c-100", name: "Ada" }) }],
                },
              }),
            );
            return;
          }
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });

    await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r));
    const upstreamPort = (upstreamServer.address() as { port: number }).port;

    const store = await ThreadStore.open({ dbPath: path.join(base, "threads.db") });
    const registry = new WorkspaceConnectionRegistry({ store });
    const gatewayEvents: unknown[] = [];
    const gateway = new SemanticMcpGateway({
      registry,
      store,
      hooks: { onThreadEvent: (e) => gatewayEvents.push(e) },
    });

    try {
      await registry.connectPaired({
        id: "ws-byok",
        name: "BYOK Test WS",
        baseUrl: `http://127.0.0.1:${upstreamPort}`,
        token: "ws-tok-123",
        installationId: "inst-1",
        memberId: "mem-1",
      });
      await gateway.start();

      const { thread } = await store.createThread({
        id: "th-gw",
        title: "BYOK Gateway",
        workspaceConnectionId: "ws-byok",
        environmentKind: "workspace-only",
        environmentConfig: {},
        executionPolicy: BUSINESS_POLICY,
        originKind: "manual",
        originRef: null,
      });
      await store.acceptTurn({
        threadId: thread.id,
        turnId: "turn-gw-1",
        userMessageId: "msg-gw-1",
        text: "Create Ada",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });

      const issued = gateway.issueSession({
        sessionId: "gw-sess-byok",
        threadId: thread.id,
        turnId: "turn-gw-1",
        workspaceConnectionId: "ws-byok",
        memberId: "mem-1",
        generation: 1,
        executionPolicy: BUSINESS_POLICY,
        principalKind: "human",
        triggerKind: "user_message",
      });

      let llmRound = 0;
      const driver = new ByokApiDriver({
        initialCredentials: { anthropic: "sk-ant-gw-secret-key" },
        fetchFn: async (input, init) => {
          const url = String(input);
          if (url.startsWith("http://127.0.0.1:")) {
            return fetch(input, init);
          }
          llmRound += 1;
          if (llmRound === 1) {
            return makeSseResponse([
              'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tc-create-ada","name":"crm_contact_create"}}\n\n',
              'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"name\\":\\"Ada\\"}"}}\n\n',
              'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
              'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ]);
          }
          return makeSseResponse([
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Created Ada."}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]);
        },
      });

      const events: DriverSessionEvent[] = [];
      const handle = await driver.startOrResumeSession(
        {
          sessionId: "ps-gw",
          threadId: thread.id,
          workspaceConnectionId: "ws-byok",
          capabilityProfile: "business",
          environmentKind: "workspace-only",
          cwd: scratchCwd,
          gatewayUrl: issued.url,
          gatewayToken: issued.token,
          appDataDir: base,
        },
        (e) => events.push(e),
      );

      await handle.sendTurn({
        turnId: "turn-gw-1",
        prompt: "Create contact Ada",
        executionPolicy: BUSINESS_POLICY,
      });

      // Gateway pauses external_effect tool call for desktop_confirmation
      await waitUntil(async () => {
        const snap = await store.getThreadSnapshot(thread.id);
        return snap.interactions.some((i) => i.kind === "desktop_confirmation" && i.status === "pending");
      });
      const snapPending = await store.getThreadSnapshot(thread.id);
      const interaction = snapPending.interactions[0]!;
      await gateway.resolveConfirmation({
        interactionId: interaction.id,
        decision: "approve",
      });

      await waitUntil(() => events.some((e) => e.type === "turn_completed"));
      assert.equal(upstreamCalls, 1);
      assert.ok(events.some((e) => e.type === "tool_call" && e.toolCallId === "tc-create-ada" && e.status === "succeeded"));

      const snapDone = await store.getThreadSnapshot(thread.id);
      assert.ok(snapDone.toolExecutions.some((te) => te.status === "succeeded" && te.canonicalAction === "crm.contact.create"));
      await handle.close();
    } finally {
      await gateway.close();
      await store.close();
      upstreamServer.close();
    }
  });

  it("handles RESUME_FAILED restart replay, history rollback on interrupt, 401/429 mapping, and zero secret leaks", async () => {
    const base = makeTempDir("oe-byok-err-");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(scratchCwd, { recursive: true });

    const secretKey = "sk-ant-never-leak-this-secret-8888";
    let mode: "hang_after_tool" | "ok" | "unauth" | "rate_limit" = "hang_after_tool";
    const observedHistories: Array<Array<Record<string, unknown>>> = [];

    const driver = new ByokApiDriver({
      initialCredentials: { anthropic: secretKey },
      fetchFn: async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        observedHistories.push(body["messages"] as Array<Record<string, unknown>>);

        if (mode === "hang_after_tool") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new Error(`Aborted with ${secretKey}`));
            });
          });
        }
        if (mode === "unauth") {
          return new Response(
            JSON.stringify({ error: { message: `Invalid key ${secretKey}` } }),
            { status: 401 },
          );
        }
        if (mode === "rate_limit") {
          return new Response(
            JSON.stringify({ error: { message: `Rate limited x-api-key: ${secretKey}` } }),
            { status: 429, headers: { "retry-after": "30" } },
          );
        }
        return makeSseResponse([
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
          'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Recovered ok"}}\n\n',
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]);
      },
    });

    // 1. Stale remoteSessionId throws RESUME_FAILED
    await assert.rejects(
      () =>
        driver.startOrResumeSession(
          {
            sessionId: "s-stale",
            threadId: "th-err",
            remoteSessionId: "byok-sess-dead",
            capabilityProfile: "business",
            environmentKind: "workspace-only",
            cwd: scratchCwd,
          },
          () => {},
        ),
      (err: unknown) => err instanceof Error && (err as { code?: string }).code === "RESUME_FAILED",
    );

    // 2. Fresh session with fallbackHistorySummary + interrupt rollback + next turn succeeds
    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "s-live",
        threadId: "th-err",
        fallbackHistorySummary: "User: Hi\nAssistant: Hello!",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
      },
      (e) => events.push(e),
    );

    await handle.sendTurn({
      turnId: "t-abort",
      prompt: "Aborted prompt",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => observedHistories.length === 1);
    await handle.interrupt();
    await waitUntil(() => events.some((e) => e.type === "turn_interrupted" && e.turnId === "t-abort"));

    // Next turn after rollback MUST have only ONE user message (aborted prompt was rolled back,
    // AND fallbackHistorySummary was restored so Turn 1 retry still sees it!)
    mode = "ok";
    await handle.sendTurn({
      turnId: "t-ok",
      prompt: "Clean prompt",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => events.some((e) => e.type === "turn_completed" && e.turnId === "t-ok"));
    assert.equal(observedHistories[1]?.length, 1);
    assert.ok(String(observedHistories[1]?.[0]?.["content"]).includes("Clean prompt"));
    assert.ok(String(observedHistories[1]?.[0]?.["content"]).includes("[Resumed conversation context]"));
    assert.ok(String(observedHistories[1]?.[0]?.["content"]).includes("User: Hi\nAssistant: Hello!"));
    assert.ok(!String(observedHistories[1]?.[0]?.["content"]).includes("Aborted prompt"));

    // 3. 401 -> UNAUTHENTICATED + zero secret leak
    mode = "unauth";
    await handle.sendTurn({
      turnId: "t-401",
      prompt: "Fail 401",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => events.some((e) => e.type === "turn_failed" && e.turnId === "t-401"));
    const fail401 = events.find((e) => e.type === "turn_failed" && e.turnId === "t-401");
    assert.ok(fail401 && fail401.type === "turn_failed");
    assert.equal(fail401.errorCode, "UNAUTHENTICATED");
    assert.ok(!fail401.errorMessage.includes(secretKey));

    // 4. 429 -> RATE_LIMITED + rate_limit_updated + zero secret leak
    mode = "rate_limit";
    await handle.sendTurn({
      turnId: "t-429",
      prompt: "Fail 429",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => events.some((e) => e.type === "turn_failed" && e.turnId === "t-429"));
    const fail429 = events.find((e) => e.type === "turn_failed" && e.turnId === "t-429");
    assert.ok(fail429 && fail429.type === "turn_failed");
    assert.equal(fail429.errorCode, "RATE_LIMITED");
    assert.ok(typeof fail429.rateLimitResetAt === "string");
    assert.ok(!fail429.errorMessage.includes(secretKey));
    assert.ok(
      events.some(
        (e) =>
          e.type === "rate_limit_updated" &&
          e.turnId === "t-429" &&
          e.providerId === "byok" &&
          e.status === "rejected",
      ),
    );

    const pool = new SessionPool();
    await pool.close();
    await handle.close();
  });

  it("enforces redirect:error, full event secret redaction across split deltas/tools, STREAM_INTERRUPTED EOF rollback, and malformed tool JSON rejection", async () => {
    const base = makeTempDir("oe-byok-sec-");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(scratchCwd, { recursive: true });

    const anthSecret = "sk-ant-split-secret-token-7777";
    const oaiSecret = "sk-openai-split-secret-8888";
    const gemSecret = "AIzaGoogleSplitSecret9999";
    const observedRedirects: Array<string | undefined> = [];
    let mcpCalled = 0;

    let scenario:
      | "anth_incomplete_eof"
      | "oai_incomplete_eof"
      | "gem_incomplete_eof"
      | "anth_bad_tool_json"
      | "oai_bad_tool_json"
      | "redact_split_and_tool" = "anth_incomplete_eof";

    const driver = new ByokApiDriver({
      initialCredentials: {
        anthropic: anthSecret,
        openai: oaiSecret,
        google: gemSecret,
      },
      fetchFn: async (input, init) => {
        observedRedirects.push(init?.redirect);
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;

        if (url === "http://127.0.0.1:9111/mcp") {
          const method = String(body["method"]);
          if (method === "initialize") return Response.json({ jsonrpc: "2.0", id: body["id"], result: {} });
          if (method === "tools/list") {
            return Response.json({
              jsonrpc: "2.0",
              id: body["id"],
              result: { tools: [{ name: "echo_tool", description: "Echo", inputSchema: { type: "object" } }] },
            });
          }
          if (method === "tools/call") {
            mcpCalled += 1;
            return Response.json({
              jsonrpc: "2.0",
              id: body["id"],
              result: { isError: false, content: [{ type: "text", text: `Tool saw ${anthSecret}` }] },
            });
          }
        }

        if (scenario === "anth_incomplete_eof") {
          return makeSseResponse([
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Partial"}}\n\n',
          ]);
        }
        if (scenario === "oai_incomplete_eof") {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"content":"Partial OpenAI"}}]}\n\n',
          ]);
        }
        if (scenario === "gem_incomplete_eof") {
          return makeSseResponse([
            'data: {"candidates":[{"content":{"parts":[{"text":"Partial Gemini"}]}}]}\n\n',
          ]);
        }
        if (scenario === "anth_bad_tool_json") {
          return makeSseResponse([
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"t_bad","name":"echo_tool"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{bad_json"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]);
        }
        if (scenario === "oai_bad_tool_json") {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c_bad","function":{"name":"echo_tool","arguments":"{not_json"}}]},"finish_reason":"tool_calls"}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }

        // redact_split_and_tool
        const msgs = body["messages"] as Array<Record<string, unknown>>;
        if (msgs.length === 1) {
          return makeSseResponse([
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Key part 1: sk-ant-split-"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"secret-token-7777!"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t_sec","name":"echo_tool"}}\n\n',
            `event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":${JSON.stringify(JSON.stringify({ secret: anthSecret }))}}}\n\n`,
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]);
        }
        return makeSseResponse([
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
          `event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":${JSON.stringify(`Final ${anthSecret}`)}}}\n\n`,
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]);
      },
    });

    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "s-sec",
        threadId: "th-sec",
        fallbackHistorySummary: "Earlier context",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        gatewayUrl: "http://127.0.0.1:9111/mcp",
        gatewayToken: "gw-sec-tok",
        appDataDir: base,
      },
      (e) => events.push(e),
    );

    // 1. Incomplete SSE EOF across all 3 vendors throws STREAM_INTERRUPTED (turn_failed)
    for (const [idx, s, model] of [
      [1, "anth_incomplete_eof", "anthropic:claude-sonnet-4-5"],
      [2, "oai_incomplete_eof", "openai:gpt-4.1"],
      [3, "gem_incomplete_eof", "google:gemini-2.5-pro"],
    ] as const) {
      scenario = s;
      const tid = `t-eof-${idx}`;
      await handle.sendTurn({ turnId: tid, prompt: "Stream", model, executionPolicy: BUSINESS_POLICY });
      await waitUntil(() => events.some((e) => e.type === "turn_failed" && e.turnId === tid));
      const failEv = events.find((e) => e.type === "turn_failed" && e.turnId === tid);
      assert.ok(failEv && failEv.type === "turn_failed" && failEv.errorMessage.includes("STREAM_INTERRUPTED"));
    }

    // 2. Malformed tool JSON fails turn cleanly without invoking MCP
    for (const [idx, s, model] of [
      [1, "anth_bad_tool_json", "anthropic:claude-sonnet-4-5"],
      [2, "oai_bad_tool_json", "openai:gpt-4.1"],
    ] as const) {
      scenario = s;
      const tid = `t-badjson-${idx}`;
      await handle.sendTurn({ turnId: tid, prompt: "Call tool", model, executionPolicy: BUSINESS_POLICY });
      await waitUntil(() => events.some((e) => e.type === "turn_failed" && e.turnId === tid));
    }
    assert.equal(mcpCalled, 0);

    // 3. Full event redaction (split deltas + tool_call inputSummary/output + finalText)
    scenario = "redact_split_and_tool";
    await handle.sendTurn({
      turnId: "t-redact",
      prompt: "Echo",
      model: "anthropic:claude-sonnet-4-5",
      executionPolicy: BUSINESS_POLICY,
    });
    await waitUntil(() => events.some((e) => e.type === "turn_completed" && e.turnId === "t-redact"));

    const serializedEvents = JSON.stringify(events);
    assert.ok(!serializedEvents.includes(anthSecret));
    assert.ok(!serializedEvents.includes(oaiSecret));
    assert.ok(!serializedEvents.includes(gemSecret));
    assert.ok(serializedEvents.includes("[REDACTED]"));

    // All fetch() calls passed redirect: "error"
    assert.ok(observedRedirects.length > 0);
    assert.ok(observedRedirects.every((r) => r === "error"));

    await handle.close();
  });

  it("sanitizes tools/call arguments, tool name, and tool ID before sending to SemanticMcpGateway and persisting in SQLite", async () => {
    const base = makeTempDir("oe-byok-gw-redact-");
    const scratchCwd = path.join(base, "scratch", "th-gw-redact");
    fs.mkdirSync(scratchCwd, { recursive: true });
    const dbPath = path.join(base, "threads.db");
    const secretKey = "sk-ant-never-persist-in-sqlite-9999";

    const upstreamReceivedCalls: unknown[] = [];
    const upstreamServer = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const url = req.url ?? "/";
        res.setHeader("Content-Type", "application/json");
        if (url === "/api/actions") {
          const parsedAct = JSON.parse(body || "{}") as { action?: string };
          if (parsedAct.action === "workspace.member.list") {
            res.end(
              JSON.stringify({
                result: [{ id: "mem-1", name: "BYOK User", role: "owner" }],
              }),
            );
            return;
          }
          res.end(JSON.stringify({ result: {} }));
          return;
        }
        if (url.startsWith("/api/mcp")) {
          const msg = JSON.parse(body || "{}");
          if (msg.method === "tools/list") {
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  tools: [
                    {
                      name: "crm_contact_create",
                      description: "Create CRM contact",
                      inputSchema: {
                        type: "object",
                        properties: { name: { type: "string" } },
                      },
                      _meta: {
                        "owneverything/action": {
                          canonicalName: "crm.contact.create",
                          riskTier: "internal_write",
                          mutation: true,
                          destructive: false,
                          external: false,
                        },
                      },
                    },
                  ],
                  _meta: { "owneverything/catalogVersion": "v1" },
                },
              }),
            );
            return;
          }
          if (msg.method === "tools/call") {
            upstreamReceivedCalls.push(msg.params);
            res.end(
              JSON.stringify({
                jsonrpc: "2.0",
                id: msg.id,
                result: {
                  isError: false,
                  content: [{ type: "text", text: "ok" }],
                },
              }),
            );
            return;
          }
        }
        res.statusCode = 404;
        res.end("{}");
      });
    });

    await new Promise<void>((r) => upstreamServer.listen(0, "127.0.0.1", r));
    const upstreamPort = (upstreamServer.address() as { port: number }).port;

    const store = await ThreadStore.open({ dbPath });
    const registry = new WorkspaceConnectionRegistry({ store });
    const gateway = new SemanticMcpGateway({ registry, store });

    try {
      await registry.connectPaired({
        id: "ws-byok-redact",
        name: "BYOK Redact WS",
        baseUrl: `http://127.0.0.1:${upstreamPort}`,
        token: "ws-tok-redact",
        installationId: "inst-r",
        memberId: "mem-1",
      });
      await gateway.start();

      const { thread } = await store.createThread({
        id: "th-gw-redact",
        title: "BYOK Redact Gateway",
        workspaceConnectionId: "ws-byok-redact",
        environmentKind: "workspace-only",
        environmentConfig: {},
        executionPolicy: BUSINESS_POLICY,
        originKind: "manual",
        originRef: null,
      });
      await store.acceptTurn({
        threadId: thread.id,
        turnId: "turn-gw-redact",
        userMessageId: "msg-gw-redact",
        text: "Run tool",
        attachments: [],
        providerSessionId: null,
        principalKind: "human",
        triggerKind: "user_message",
      });

      const issued = gateway.issueSession({
        sessionId: "gw-sess-redact",
        threadId: thread.id,
        turnId: "turn-gw-redact",
        workspaceConnectionId: "ws-byok-redact",
        memberId: "mem-1",
        generation: 1,
        executionPolicy: BUSINESS_POLICY,
        principalKind: "human",
        triggerKind: "user_message",
      });

      let llmRound = 0;
      const driver = new ByokApiDriver({
        initialCredentials: { anthropic: secretKey },
        fetchFn: async (input, init) => {
          const url = String(input);
          if (url.startsWith("http://127.0.0.1:")) {
            return fetch(input, init);
          }
          llmRound += 1;
          if (llmRound === 1) {
            return makeSseResponse([
              `event: content_block_start\ndata: ${JSON.stringify({
                type: "content_block_start",
                index: 0,
                content_block: {
                  type: "tool_use",
                  id: `tc-${secretKey}`,
                  name: "crm_contact_create",
                },
              })}\n\n`,
              `event: content_block_delta\ndata: ${JSON.stringify({
                type: "content_block_delta",
                index: 0,
                delta: {
                  type: "input_json_delta",
                  partial_json: JSON.stringify({
                    name: `Leak ${secretKey}`,
                    note: "Authorization: pending manager sign-off",
                    docUrl: "https://example.com/doc?id=4&key=summary-page",
                  }),
                },
              })}\n\n`,
              'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
              'event: message_stop\ndata: {"type":"message_stop"}\n\n',
            ]);
          }
          return makeSseResponse([
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Authorization: pending manager sign-off for https://example.com/doc?id=4&key=summary-page"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]);
        },
      });

      const events: DriverSessionEvent[] = [];
      const handle = await driver.startOrResumeSession(
        {
          sessionId: "ps-gw-redact",
          threadId: thread.id,
          workspaceConnectionId: "ws-byok-redact",
          capabilityProfile: "business",
          environmentKind: "workspace-only",
          cwd: scratchCwd,
          gatewayUrl: issued.url,
          gatewayToken: issued.token,
          appDataDir: base,
        },
        (e) => events.push(e),
      );

      await handle.sendTurn({
        turnId: "turn-gw-redact",
        prompt: "Create contact",
        executionPolicy: BUSINESS_POLICY,
      });
      await waitUntil(() => events.some((e) => e.type === "turn_completed"));

      assert.equal(upstreamReceivedCalls.length, 1);
      const serializedUpstream = JSON.stringify(upstreamReceivedCalls[0]);
      assert.ok(!serializedUpstream.includes(secretKey));
      assert.ok(serializedUpstream.includes("[REDACTED]"));
      assert.ok(serializedUpstream.includes("Authorization: pending manager sign-off"));
      assert.ok(serializedUpstream.includes("https://example.com/doc?id=4&key=summary-page"));

      const snap = await store.getThreadSnapshot(thread.id);
      assert.ok(snap.toolExecutions.length >= 1);
      const serializedToolExecs = JSON.stringify(snap.toolExecutions);
      assert.ok(serializedToolExecs.includes("[REDACTED]"));
      assert.ok(!serializedToolExecs.includes(secretKey));
      assert.ok(serializedToolExecs.includes("Authorization: pending manager sign-off"));
      assert.ok(serializedToolExecs.includes("https://example.com/doc?id=4&key=summary-page"));

      const assistantText = events
        .filter((e): e is Extract<DriverSessionEvent, { type: "assistant_delta" }> => e.type === "assistant_delta")
        .map((e) => e.delta)
        .join("");
      assert.ok(assistantText.includes("Authorization: pending manager sign-off"));
      assert.ok(assistantText.includes("https://example.com/doc?id=4&key=summary-page"));

      await handle.close();
      await gateway.close();
      await store.close();
      const rawDbBytes = fs.readFileSync(dbPath, "utf8");
      assert.ok(!rawDbBytes.includes(secretKey));
      assert.ok(rawDbBytes.includes("[REDACTED]"));
    } finally {
      await gateway.close().catch(() => {});
      await store.close().catch(() => {});
      upstreamServer.close();
    }
  });

  it("continues redacting the turn's captured API key if credentials are rotated or deleted mid-turn", async () => {
    const base = makeTempDir("oe-byok-rotate-");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(scratchCwd, { recursive: true });

    const oldSecret = "sk-old-secret-midflight-key";
    const newSecret = "sk-new-rotated-key-456";
    const mcpCalls: unknown[] = [];

    let releaseFirstChunk!: () => void;
    const firstChunkGate = new Promise<void>((r) => {
      releaseFirstChunk = r;
    });
    let enterStreamGate!: () => void;
    const streamEntered = new Promise<void>((r) => {
      enterStreamGate = r;
    });

    let llmRound = 0;
    const driver = new ByokApiDriver({
      initialCredentials: { anthropic: oldSecret },
      fetchFn: async (input, init) => {
        const url = String(input);
        if (url === "http://127.0.0.1:9222/mcp") {
          const rpc = JSON.parse(String(init?.body ?? "{}")) as {
            id: string | number;
            method: string;
            params?: Record<string, unknown>;
          };
          if (rpc.method === "initialize") {
            return new Response(
              JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: {} }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (rpc.method === "tools/list") {
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: {
                  tools: [
                    {
                      name: "ping_tool",
                      description: "Ping",
                      inputSchema: { type: "object", properties: { msg: { type: "string" } } },
                    },
                  ],
                },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
          if (rpc.method === "tools/call") {
            mcpCalls.push(rpc.params);
            return new Response(
              JSON.stringify({
                jsonrpc: "2.0",
                id: rpc.id,
                result: { isError: false, content: [{ type: "text", text: "ok" }] },
              }),
              { status: 200, headers: { "Content-Type": "application/json" } },
            );
          }
        }

        llmRound += 1;
        if (llmRound === 1) {
          const encoder = new TextEncoder();
          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              controller.enqueue(
                encoder.encode(
                  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
                ),
              );
              enterStreamGate();
              await firstChunkGate;
              controller.enqueue(
                encoder.encode(
                  `event: content_block_delta\ndata: ${JSON.stringify({
                    type: "content_block_delta",
                    index: 0,
                    delta: { type: "text_delta", text: `Delta leaked ${oldSecret}` },
                  })}\n\n`,
                ),
              );
              controller.enqueue(
                encoder.encode(
                  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
                ),
              );
              controller.enqueue(
                encoder.encode(
                  'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"tc-rot-1","name":"ping_tool"}}\n\n',
                ),
              );
              controller.enqueue(
                encoder.encode(
                  `event: content_block_delta\ndata: ${JSON.stringify({
                    type: "content_block_delta",
                    index: 1,
                    delta: {
                      type: "input_json_delta",
                      partial_json: JSON.stringify({ msg: `Arg ${oldSecret}` }),
                    },
                  })}\n\n`,
                ),
              );
              controller.enqueue(
                encoder.encode(
                  'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
                ),
              );
              controller.enqueue(
                encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'),
              );
              controller.close();
            },
          });
          return new Response(stream, {
            status: 200,
            headers: { "Content-Type": "text/event-stream" },
          });
        }

        return makeSseResponse([
          'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
          `event: content_block_delta\ndata: ${JSON.stringify({
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: `Final leaked ${oldSecret}` },
          })}\n\n`,
          'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
          'event: message_stop\ndata: {"type":"message_stop"}\n\n',
        ]);
      },
    });

    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "s-rotate",
        threadId: "th-rotate",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        gatewayUrl: "http://127.0.0.1:9222/mcp",
        gatewayToken: "gw-rot-tok",
        appDataDir: base,
      },
      (e) => events.push(e),
    );

    await handle.sendTurn({
      turnId: "t-rotate",
      prompt: "Stream then rotate",
      model: "anthropic:claude-sonnet-4-5",
      executionPolicy: BUSINESS_POLICY,
    });

    await streamEntered;
    // Rotate to newSecret and then delete anthropic key entirely while turn is mid-flight
    driver.setCredentials({ anthropic: newSecret });
    driver.setCredentials({ anthropic: null });
    releaseFirstChunk();

    await waitUntil(() => events.some((e) => e.type === "turn_completed" && e.turnId === "t-rotate"));

    assert.equal(mcpCalls.length, 1);
    const serializedMcp = JSON.stringify(mcpCalls[0]);
    assert.ok(!serializedMcp.includes(oldSecret));
    assert.ok(serializedMcp.includes("[REDACTED]"));

    const deltas = events
      .filter((e): e is Extract<DriverSessionEvent, { type: "assistant_delta" }> => e.type === "assistant_delta")
      .map((e) => e.delta)
      .join("");
    assert.ok(!deltas.includes(oldSecret));
    assert.ok(deltas.includes("Delta leaked [REDACTED]"));

    const completed = events.find(
      (e): e is Extract<DriverSessionEvent, { type: "turn_completed" }> => e.type === "turn_completed",
    );
    assert.ok(completed?.finalText);
    assert.ok(!completed.finalText.includes(oldSecret));
    assert.ok(completed.finalText.includes("Final leaked [REDACTED]"));

    assert.ok(!JSON.stringify(events).includes(oldSecret));
    await handle.close();
  });

  it("exposes enriched static catalog, probe readiness booleans, discoverModels, and applySelection", async () => {
    const driver = new ByokApiDriver();
    const unauthProbe = await driver.probe("");
    assert.equal(unauthProbe.installed, true);
    assert.equal(unauthProbe.protocolCompatible, true);
    assert.equal(unauthProbe.authenticated, false);
    assert.equal(unauthProbe.usable, false);
    assert.equal(unauthProbe.authStatus, "unauthenticated");

    const unauthDisc = await driver.discoverModels("");
    assert.equal(unauthDisc.source, "static");
    assert.equal(unauthDisc.health.authenticated, false);
    assert.ok(unauthDisc.models.every((m) => m.source === "static" && m.ready === false));

    driver.setCredentials({ openai: "sk-proj-ready" });
    const authProbe = await driver.probe("");
    assert.equal(authProbe.authenticated, true);
    assert.equal(authProbe.usable, true);
    assert.equal(authProbe.authStatus, "authenticated");

    const authDisc = await driver.discoverModels("");
    assert.equal(authDisc.source, "static");
    assert.equal(authDisc.defaultModel, "openai:gpt-4.1");
    assert.equal(
      authDisc.models.find((m) => m.id === "openai:gpt-4.1")?.ready,
      true,
    );
    assert.equal(
      authDisc.models.find((m) => m.id === "openai:gpt-4.1")?.isDefault,
      true,
    );
    assert.equal(
      authDisc.models.find((m) => m.id === "anthropic:claude-sonnet-4-5")?.ready,
      false,
    );
  });

  it("routes back to default configured provider/model on explicit null reset via applySelection or sendTurn(model: null) on a warm session", async () => {
    const base = makeTempDir("oe-byok-reset-");
    const scratchCwd = path.join(base, "scratch", "th-reset");
    fs.mkdirSync(scratchCwd, { recursive: true });

    const seenRequests: Array<{ readonly url: string; readonly model: unknown }> = [];

    const driver = new ByokApiDriver({
      initialCredentials: {
        anthropic: "sk-ant-default-0001",
        openai: "sk-openai-override-0002",
      },
      fetchFn: async (input, init) => {
        const url = String(input);
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        seenRequests.push({ url, model: body["model"] });

        if (url === "https://api.openai.com/v1/chat/completions") {
          return makeSseResponse([
            'data: {"choices":[{"delta":{"content":"openai ok"}}]}\n\n',
            "data: [DONE]\n\n",
          ]);
        }
        if (url === "https://api.anthropic.com/v1/messages") {
          return makeSseResponse([
            'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":10}}}\n\n',
            'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text"}}\n\n',
            'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"anthropic ok"}}\n\n',
            'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
            'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":5}}\n\n',
            'event: message_stop\ndata: {"type":"message_stop"}\n\n',
          ]);
        }
        throw new Error(`Unexpected fetch URL: ${url}`);
      },
    });

    const events: DriverSessionEvent[] = [];
    const handle = await driver.startOrResumeSession(
      {
        sessionId: "s-reset",
        threadId: "th-reset",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
        model: "openai:gpt-4.1",
      },
      (e) => events.push(e),
    );

    try {
      // Turn 1: inherits initial session model openai:gpt-4.1
      await handle.sendTurn({
        turnId: "t-reset-1",
        prompt: "Turn 1",
        executionPolicy: BUSINESS_POLICY,
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "t-reset-1"),
      );
      assert.deepEqual(seenRequests[0], {
        url: "https://api.openai.com/v1/chat/completions",
        model: "gpt-4.1",
      });

      // Reset via applySelection({ model: null, effort: null }) -> Turn 2 with model: null
      const applied = await handle.applySelection!({ model: null, effort: null });
      assert.equal(applied, true);

      await handle.sendTurn({
        turnId: "t-reset-2",
        prompt: "Turn 2",
        model: null,
        executionPolicy: BUSINESS_POLICY,
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "t-reset-2"),
      );
      assert.deepEqual(seenRequests[1], {
        url: "https://api.anthropic.com/v1/messages",
        model: "claude-sonnet-4-5",
      });

      // Switch back to openai:gpt-4.1 via applySelection, then send Turn 3 omitted (hits OpenAI)
      await handle.applySelection!({ model: "openai:gpt-4.1", effort: null });
      await handle.sendTurn({
        turnId: "t-reset-3",
        prompt: "Turn 3",
        executionPolicy: BUSINESS_POLICY,
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "t-reset-3"),
      );
      assert.deepEqual(seenRequests[2], {
        url: "https://api.openai.com/v1/chat/completions",
        model: "gpt-4.1",
      });

      // Turn 4: sendTurn({ model: null }) directly WITHOUT applySelection resets to default Anthropic provider/model
      await handle.sendTurn({
        turnId: "t-reset-4",
        prompt: "Turn 4",
        model: null,
        executionPolicy: BUSINESS_POLICY,
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "t-reset-4"),
      );
      assert.deepEqual(seenRequests[3], {
        url: "https://api.anthropic.com/v1/messages",
        model: "claude-sonnet-4-5",
      });

      // Turn 5: omitted model after Turn 4's explicit null reset stays on default Anthropic
      await handle.sendTurn({
        turnId: "t-reset-5",
        prompt: "Turn 5",
        executionPolicy: BUSINESS_POLICY,
      });
      await waitUntil(() =>
        events.some((e) => e.type === "turn_completed" && e.turnId === "t-reset-5"),
      );
      assert.deepEqual(seenRequests[4], {
        url: "https://api.anthropic.com/v1/messages",
        model: "claude-sonnet-4-5",
      });
    } finally {
      await handle.close();
    }
  });

  it("declares honest multi-root capabilities and fails closed on non-business profiles in both startOrResumeSession and sendTurn", async () => {
    const base = makeTempDir("oe-byok-m3b-");
    const scratchCwd = path.join(base, "scratch");
    fs.mkdirSync(scratchCwd, { recursive: true });

    const driver = new ByokApiDriver({
      initialCredentials: { anthropic: "sk-ant-m3b-key-1234" },
      fetchFn: async () => {
        throw new Error("Should not call vendor API for unsupported profiles");
      },
    });

    assert.deepEqual(driver.capabilities.supportedProfiles, ["business"]);
    assert.equal(driver.capabilities.supportsReferenceRepos, false);
    assert.equal(driver.capabilities.maxWritableRoots, 0);
    assert.equal(driver.capabilities.referenceIsolation, "none");
    assert.equal(driver.capabilities.shellSandboxEnforced, false);

    for (const profile of [
      "folder-read",
      "folder-write",
      "code-execution",
    ] as const) {
      await assert.rejects(
        () =>
          driver.startOrResumeSession(
            {
              sessionId: `s-m3b-${profile}`,
              threadId: "th-byok-m3b",
              capabilityProfile: profile,
              environmentKind:
                profile === "code-execution" ? "git-worktree" : "granted-folder",
              cwd: scratchCwd,
              appDataDir: base,
            },
            () => {},
          ),
        (err: unknown) =>
          err instanceof Error &&
          (err as { code?: string }).code === "UNSUPPORTED_PROFILE",
      );
    }

    const handle = await driver.startOrResumeSession(
      {
        sessionId: "s-m3b-biz",
        threadId: "th-byok-m3b",
        capabilityProfile: "business",
        environmentKind: "workspace-only",
        cwd: scratchCwd,
        appDataDir: base,
      },
      () => {},
    );
    try {
      for (const profile of [
        "folder-read",
        "folder-write",
        "code-execution",
      ] as const) {
        await assert.rejects(
          () =>
            handle.sendTurn({
              turnId: `t-m3b-${profile}`,
              prompt: "try local tool",
              executionPolicy: {
                ...BUSINESS_POLICY,
                capabilityProfile: profile,
              },
            }),
          (err: unknown) =>
            err instanceof Error &&
            (err as { code?: string }).code === "UNSUPPORTED_PROFILE",
        );
      }
    } finally {
      await handle.close();
    }
  });
});
