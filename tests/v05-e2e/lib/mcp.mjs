import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";

export const MCP_PROTOCOL_VERSION = "2025-06-18";

export function parseMcpResponseBody(contentType, rawText) {
  if ((contentType ?? "").includes("text/event-stream")) {
    const messages = [];
    for (const line of rawText.split(/\r?\n/)) {
      if (line.startsWith("data:")) {
        const data = line.slice(5).trim();
        if (data && data !== "[DONE]") {
          messages.push(JSON.parse(data));
        }
      }
    }
    if (messages.length === 0) {
      throw new Error(`Empty SSE response from /api/mcp: ${rawText}`);
    }
    return messages[messages.length - 1];
  }
  return rawText ? JSON.parse(rawText) : null;
}

export class McpClient {
  constructor(baseUrl, token, { secretRegistry = null } = {}) {
    this.baseUrl = new URL(baseUrl).origin;
    this.token = token;
    this.secretRegistry = secretRegistry;
    this._seq = 1;
    this.capturedBodies = [];
    if (secretRegistry && token) {
      secretRegistry.add("mcp_bearer_token", token);
    }
  }

  async rawPost(
    body,
    {
      token = this.token,
      origin = null,
      headers = {},
      protocolVersion = MCP_PROTOCOL_VERSION,
    } = {},
  ) {
    const reqHeaders = new Headers(headers);
    if (!reqHeaders.has("content-type")) {
      reqHeaders.set("content-type", "application/json");
    }
    if (!reqHeaders.has("accept")) {
      reqHeaders.set("accept", "application/json, text/event-stream");
    }
    if (protocolVersion && !reqHeaders.has("mcp-protocol-version")) {
      reqHeaders.set("mcp-protocol-version", protocolVersion);
    }
    if (token !== null && token !== undefined && !reqHeaders.has("authorization")) {
      reqHeaders.set("authorization", `Bearer ${token}`);
    }
    if (origin !== null) {
      reqHeaders.set("origin", origin);
    }

    const payload = typeof body === "string" ? body : JSON.stringify(body);
    const res = await fetch(`${this.baseUrl}/api/mcp`, {
      method: "POST",
      headers: reqHeaders,
      body: payload,
    });
    const text = await res.text();
    this.capturedBodies.push(text);
    const contentType = res.headers.get("content-type") ?? "";
    let parsed = null;
    try {
      parsed = parseMcpResponseBody(contentType, text);
    } catch {
      parsed = null;
    }
    return {
      status: res.status,
      headers: res.headers,
      text,
      json: parsed,
    };
  }

  async rpc(method, params = {}) {
    const id = this._seq++;
    const res = await this.rawPost({
      jsonrpc: "2.0",
      id,
      method,
      params,
    });
    assert.equal(
      res.status,
      200,
      `Expected HTTP 200 from /api/mcp ${method}, got ${res.status}: ${res.text}`,
    );
    assert.ok(res.json, `Expected JSON-RPC payload from /api/mcp ${method}`);
    return res.json;
  }

  async initialize() {
    const msg = await this.rpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "v05-e2e-suite", version: "0.5.0" },
    });
    assert.ok(msg.result, `initialize failed: ${JSON.stringify(msg)}`);
    return msg.result;
  }

  async listTools() {
    const msg = await this.rpc("tools/list", {});
    assert.ok(msg.result?.tools, `tools/list failed: ${JSON.stringify(msg)}`);
    return msg.result.tools;
  }

  async callToolRaw(name, args = {}) {
    return this.rpc("tools/call", { name, arguments: args });
  }

  async callReadTool(name, args = {}) {
    const msg = await this.callToolRaw(name, args);
    assert.ok(!msg.error, `JSON-RPC error calling ${name}: ${JSON.stringify(msg.error)}`);
    const result = msg.result;
    assert.ok(!result?.isError, `Tool ${name} returned error: ${JSON.stringify(result)}`);
    const text = result?.content?.[0]?.text ?? "";
    return text ? JSON.parse(text) : null;
  }

  async callMutationTool(name, input = {}, retryKey = randomUUID()) {
    const msg = await this.callToolRaw(name, { retryKey, input });
    assert.ok(!msg.error, `JSON-RPC error calling ${name}: ${JSON.stringify(msg.error)}`);
    const result = msg.result;
    assert.ok(!result?.isError, `Mutation ${name} returned error: ${JSON.stringify(result)}`);
    const text = result?.content?.[0]?.text ?? "";
    return { retryKey, result: text ? JSON.parse(text) : null };
  }

  async readResource(uri = "owneverything://actions") {
    const msg = await this.rpc("resources/read", { uri });
    assert.ok(msg.result?.contents, `resources/read failed: ${JSON.stringify(msg)}`);
    return msg.result.contents;
  }
}
