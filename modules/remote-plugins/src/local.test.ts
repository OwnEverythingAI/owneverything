import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  RemoteRuntimeNotStarted,
  type RemoteRunRequest,
  type RemotePluginRuntime,
  type RemoteRunHandle,
} from "@owneverything/contracts";
import { createLocalSubprocessRuntime } from "./local.ts";
import { callGatewayTool, GatewayError } from "./gateway-client.ts";

const echo = fileURLToPath(new URL("./fixtures/echo.mjs", import.meta.url));
const credential = `oe_run_${"a".repeat(43)}`;
const limits = { timeoutSeconds: 10, maxResultBytes: 2048 };

const request = (input: unknown): RemoteRunRequest => ({
  protocolVersion: 1,
  runId: randomUUID(),
  plugin: { name: "echo", version: "1.0.0" },
  command: "go",
  input,
  gatewayUrl: "http://gateway.test/api/mcp",
  deadline: new Date(Date.now() + 60_000).toISOString(),
});

async function until(
  runtime: RemotePluginRuntime,
  handle: RemoteRunHandle,
  states: string[],
) {
  for (let i = 0; i < 400; i++) {
    const { state } = await runtime.status(handle);
    if (states.includes(state)) return state;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error("timed out");
}

test("the local adapter delivers the invocation on stdin and forwards a stdout result through the gateway", async () => {
  const sha256 = createHash("sha256").update(await readFile(echo)).digest("hex");
  const calls: { url: string; init: RequestInit }[] = [];
  const runtime = createLocalSubprocessRuntime({
    artifacts: [{ path: echo }],
    fetcher: async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return Response.json({
        jsonrpc: "2.0",
        id: 1,
        result: { content: [{ type: "text", text: '{"status":"completed"}' }] },
      });
    },
  });
  assert.equal(runtime.isolated, false);
  const req = request({ name: "Acme" });
  const handle = await runtime.start(req, {
    runtime: { kind: "artifact", sha256 },
    credential,
    limits,
  });
  assert.equal(await until(runtime, handle, ["exited", "failed"]), "exited");
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, req.gatewayUrl);
  const headers = calls[0]!.init.headers as Record<string, string>;
  assert.equal(headers["authorization"], `Bearer ${credential}`);
  const body = JSON.parse(String(calls[0]!.init.body));
  assert.equal(body.method, "tools/call");
  assert.equal(body.params.name, "remote-plugins.run.complete");
  assert.equal(body.params.arguments.retryKey, "stdout-result");
  const result = body.params.arguments.input;
  assert.equal(result.runId, req.runId);
  assert.deepEqual(result.result.input, { name: "Acme" });
  assert.equal(result.result.hasCredential, true);
  assert.deepEqual(result.result.env, ["PATH"]);
});

test("the local adapter refuses images and unknown checksums before starting, and cancels", async () => {
  const runtime = createLocalSubprocessRuntime({ artifacts: [{ path: echo }] });
  await assert.rejects(
    runtime.start(request({}), {
      runtime: { kind: "image", image: `x@sha256:${"0".repeat(64)}` },
      credential,
      limits,
    }),
    RemoteRuntimeNotStarted,
  );
  await assert.rejects(
    runtime.start(request({}), {
      runtime: { kind: "artifact", sha256: "0".repeat(64) },
      credential,
      limits,
    }),
    RemoteRuntimeNotStarted,
  );
  const sha256 = createHash("sha256").update(await readFile(echo)).digest("hex");
  const handle = await runtime.start(request({ sleep: true }), {
    runtime: { kind: "artifact", sha256 },
    credential,
    limits,
  });
  assert.equal((await runtime.status(handle)).state, "running");
  await runtime.cancel(handle);
  assert.equal((await runtime.status(handle)).state, "cancelled");
  assert.equal((await runtime.status({ adapter: "local-subprocess", id: "x" })).state, "unknown");
});

test("the gateway client reads JSON and event-stream replies and maps errors", async () => {
  const reply = (text: string, isError = false, sse = false) => {
    const json = JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      result: { isError, content: [{ type: "text", text }] },
    });
    return sse
      ? new Response(`event: message\ndata: ${json}\n\n`, {
          headers: { "content-type": "text/event-stream" },
        })
      : new Response(json, { headers: { "content-type": "application/json" } });
  };
  assert.deepEqual(
    await callGatewayTool("http://g/api/mcp", credential, "crm.company.list", {}, async () =>
      reply('[{"id":"1"}]', false, true),
    ),
    [{ id: "1" }],
  );
  await assert.rejects(
    callGatewayTool("http://g/api/mcp", credential, "x.y", {}, async () =>
      reply("FORBIDDEN: Not among the actions this credential may call: x.y", true),
    ),
    (error: unknown) => error instanceof GatewayError && error.code === "FORBIDDEN",
  );
  await assert.rejects(
    callGatewayTool("http://g/api/mcp", credential, "x.y", {}, async () =>
      new Response("{}", { status: 401 }),
    ),
    (error: unknown) => error instanceof GatewayError && error.code === "UNAUTHORIZED",
  );
});
