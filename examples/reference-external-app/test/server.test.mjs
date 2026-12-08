import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createReferenceExternalAppServer,
  invokeMcpCallback,
  signWebhookPayload,
  verifyWebhookSignature,
} from "../server.mjs";

test("verifyWebhookSignature validates HMAC-SHA256 signature and replay window", () => {
  const secret = "whsec_test_reference_secret_1234567890";
  const body = JSON.stringify({ hello: "world" });
  const now = 1_700_000_000;
  const sig = signWebhookPayload(secret, String(now), body);

  assert.equal(
    verifyWebhookSignature({
      secret,
      timestamp: String(now),
      rawBody: body,
      signature: sig,
      nowSeconds: now + 10,
    }).ok,
    true,
  );

  assert.equal(
    verifyWebhookSignature({
      secret,
      timestamp: String(now),
      rawBody: body,
      signature: "sha256=" + "0".repeat(64),
      nowSeconds: now,
    }).ok,
    false,
  );

  assert.equal(
    verifyWebhookSignature({
      secret,
      timestamp: String(now - 600),
      rawBody: body,
      signature: signWebhookPayload(secret, String(now - 600), body),
      nowSeconds: now,
    }).ok,
    false,
  );
});

test("server serves /app.json, /health, rejects bad signatures, and invokes /api/mcp on valid webhook", async () => {
  const secret = "whsec_unit_test_secret_12345678901234";
  const mcpCalls = [];
  let callbackDone;
  const callbackPromise = new Promise((resolve) => {
    callbackDone = resolve;
  });

  const app = createReferenceExternalAppServer({
    webhookSecret: secret,
    fetcher: async (url, init) => {
      const rpc = JSON.parse(String(init.body));
      mcpCalls.push({
        url: String(url),
        auth: init.headers.authorization,
        method: rpc.method,
        params: rpc.params,
      });
      if (rpc.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [
              { name: "memory.entry.search" },
              { name: "memory.entry.create" },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: {
          content: [{ type: "text", text: JSON.stringify({ id: "entry-1" }) }],
        },
      });
    },
    onCallback: (result) => callbackDone(result),
  });

  const baseUrl = await app.start(0);
  try {
    const manifestRes = await fetch(`${baseUrl}/app.json`);
    assert.equal(manifestRes.status, 200);
    const manifest = await manifestRes.json();
    assert.equal(manifest.id, "reference-external-app");
    assert.equal(manifest.baseUrl, baseUrl);
    assert.ok(manifest.requestedActions.includes("memory.entry.create"));

    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    assert.equal((await healthRes.json()).ok, true);

    const payload = JSON.stringify({
      protocolVersion: 1,
      deliveryId: "11111111-1111-4111-8111-111111111111",
      appId: "22222222-2222-4222-8222-222222222222",
      organizationId: "org-1",
      event: {
        id: "evt-1",
        type: "projects.task.changed",
        aggregateId: "task-1",
        occurredAt: new Date().toISOString(),
        actor: { kind: "user", id: "user-1" },
        payload: { title: "Ship F22" },
      },
      mcpUrl: "http://127.0.0.1:3000/api/mcp",
      runToken: `oe_run_${"a".repeat(43)}`,
      allowedActions: ["memory.entry.search", "memory.entry.create"],
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    const ts = String(Math.floor(Date.now() / 1000));

    // Reject invalid signature
    const badRes = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-owneverything-timestamp": ts,
        "x-owneverything-signature": "sha256=" + "f".repeat(64),
      },
      body: payload,
    });
    assert.equal(badRes.status, 401);

    // Accept valid signature and invoke MCP callback
    const sig = signWebhookPayload(secret, ts, payload);
    const goodRes = await fetch(`${baseUrl}/webhook`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-owneverything-event": "projects.task.changed",
        "x-owneverything-delivery": "11111111-1111-4111-8111-111111111111",
        "x-owneverything-timestamp": ts,
        "x-owneverything-signature": sig,
      },
      body: payload,
    });
    assert.equal(goodRes.status, 202);

    const callbackResult = await callbackPromise;
    assert.equal(callbackResult.ok, true);
    assert.equal(mcpCalls.length, 2);
    assert.equal(mcpCalls[0].method, "tools/list");
    assert.equal(mcpCalls[1].method, "tools/call");
    assert.equal(mcpCalls[1].params.name, "memory.entry.create");
    assert.equal(
      mcpCalls[1].params.arguments.retryKey,
      "ref-app:11111111-1111-4111-8111-111111111111",
    );
  } finally {
    await app.close();
  }
});

test("invokeMcpCallback falls back to memory.entry.search when write action is absent", async () => {
  const methods = [];
  const res = await invokeMcpCallback({
    mcpUrl: "http://127.0.0.1:3000/api/mcp",
    runToken: `oe_run_${"b".repeat(43)}`,
    allowedActions: ["memory.entry.search"],
    event: {
      id: "evt-2",
      type: "crm.deal.won",
      aggregateId: "deal-1",
    },
    deliveryId: "33333333-3333-4333-8333-333333333333",
    fetcher: async (_url, init) => {
      const rpc = JSON.parse(String(init.body));
      methods.push(rpc.params?.name ?? rpc.method);
      if (rpc.method === "tools/list") {
        return new Response(
          `event: message\ndata: ${JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: { tools: [{ name: "memory.entry.search" }] },
          })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      }
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: '{"rows":[]}' }] },
      });
    },
  });
  assert.equal(res.tool, "memory.entry.search");
  assert.deepEqual(methods, ["tools/list", "memory.entry.search"]);
});

test("invokeMcpCallback resolves underscore-normalized MCP tool names from tools/list", async () => {
  const methods = [];
  const res = await invokeMcpCallback({
    mcpUrl: "http://127.0.0.1:3000/api/mcp",
    runToken: `oe_run_${"c".repeat(43)}`,
    allowedActions: ["memory.entry.search", "memory.entry.create"],
    event: {
      id: "evt-3",
      type: "crm.deal.won",
      aggregateId: "deal-2",
    },
    deliveryId: "44444444-4444-4444-8444-444444444444",
    fetcher: async (_url, init) => {
      const rpc = JSON.parse(String(init.body));
      methods.push(rpc.params?.name ?? rpc.method);
      if (rpc.method === "tools/list") {
        return Response.json({
          jsonrpc: "2.0",
          id: rpc.id,
          result: {
            tools: [
              { name: "memory_entry_search" },
              { name: "memory_entry_create" },
            ],
          },
        });
      }
      return Response.json({
        jsonrpc: "2.0",
        id: rpc.id,
        result: { content: [{ type: "text", text: '{"id":"entry-2"}' }] },
      });
    },
  });
  assert.equal(res.tool, "memory_entry_create");
  assert.deepEqual(methods, ["tools/list", "memory_entry_create"]);
});
