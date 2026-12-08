import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import {
  ExternalAppManifest,
  type ExternalAppAuthInjection,
  type ExternalHttpToolDefinition,
  type ExternalToolDescriptor,
  type OpenIntegrationPackV2,
  type WorkspaceAppConfigValue,
} from "@owneverything/contracts";
import {
  createDefaultExternalToolExecutor,
  type ExternalToolExecutionContext,
} from "./external-tools.ts";
import {
  MAX_EXTERNAL_RESPONSE_BYTES,
  executeHttpTool,
  extractSafePath,
  parseSafePath,
  resolveSafeOriginUrl,
} from "./http-tools.ts";

interface CapturedRequest {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

type RouteHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
  body: string,
) => void;

let server: http.Server;
let baseUrl: string;
let hostPort: string;
let lastRequest: CapturedRequest | null = null;
let redirectTargetHit = false;
let routeHandler: RouteHandler = (_req, res) => {
  res.writeHead(404, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "not found" }));
};

before(async () => {
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      lastRequest = {
        method: req.method ?? "GET",
        url: req.url ?? "/",
        headers: req.headers,
        body,
      };
      if (req.url === "/redirect-target") {
        redirectTargetHit = true;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ leaked: true }));
        return;
      }
      routeHandler(req, res, body);
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as AddressInfo;
  hostPort = `127.0.0.1:${addr.port}`;
  baseUrl = `http://${hostPort}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

function makeContext(params: {
  tool: ExternalHttpToolDefinition;
  authInjection?: ExternalAppAuthInjection;
  config?: Record<string, WorkspaceAppConfigValue>;
  secrets?: Record<string, string>;
  input?: Record<string, unknown>;
  riskTier?: ExternalToolDescriptor["riskTier"];
  overrideBaseUrl?: string | null;
}): ExternalToolExecutionContext {
  const appId = randomUUID();
  const manifest = ExternalAppManifest.parse({
    schemaVersion: 2,
    id: "testpack",
    name: "Test Pack",
    version: "1.0.0",
    description: "Test integration pack",
    instance: {
      defaultBaseUrl: baseUrl,
      baseUrlEditable: true,
    },
    connection: {
      kind: params.authInjection?.kind === "basic" ? "basic" : "api_key",
      ...(params.authInjection ? { authInjection: params.authInjection } : {}),
      fields: [],
    },
    outbound: {
      httpTools: [params.tool],
    },
  }) as OpenIntegrationPackV2;

  const descriptor: ExternalToolDescriptor = {
    appId,
    appSlug: "testpack",
    appName: "Test Pack",
    toolName: params.tool.name,
    canonicalName: `ext.testpack.${params.tool.name}`,
    mcpName: `ext_testpack_${params.tool.name}`,
    description: params.tool.description,
    source: "http",
    riskTier: params.riskTier ?? params.tool.riskTier,
    defaultApproval: params.tool.defaultApproval ?? "auto",
    inputSchema: params.tool.inputSchema,
  };

  return {
    organizationId: "org-http-test",
    appId,
    appSlug: "testpack",
    manifest,
    baseUrl: params.overrideBaseUrl === undefined ? baseUrl : params.overrideBaseUrl,
    config: params.config ?? {},
    secrets: params.secrets ?? {},
    tool: descriptor,
    httpTool: params.tool,
    input: params.input ?? {},
    actor: { kind: "user", id: "user-1" },
    correlationId: "corr-http-1",
  };
}

test("interpolates path/query with strict URL-encoding, config templates, typed JSON body, and loop-suppression headers", async () => {
  routeHandler = (_req, res, body) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        ok: true,
        receivedBody: body ? JSON.parse(body) : null,
      }),
    );
  };

  const tool: ExternalHttpToolDefinition = {
    name: "update_item",
    description: "Update an item",
    riskTier: "external_effect",
    inputSchema: { type: "object" },
    request: {
      method: "POST",
      path: "/api/v1/{{config.tenant}}/items/{{itemId}}/action",
      query: {
        filter: "{{filter}}",
        optional: "{{missingOpt}}",
        env: "{{config.env}}",
      },
      headers: {
        "X-Workspace-Region": "{{config.region}}",
        "X-Request-Note": "item-{{itemId}}",
      },
      body: {
        count: "{{count}}",
        enabled: "{{enabled}}",
        label: "Item {{label}} ({{config.env}})",
        tags: ["{{tagA}}", "{{missingTag}}"],
        omitted: "{{missingField}}",
      },
    },
  };

  const ctx = makeContext({
    tool,
    config: { tenant: "acme-co", env: "prod", region: "us-west" },
    input: {
      itemId: "doc 1/sub?inject=1#frag",
      filter: "a&b=c+d",
      count: 42,
      enabled: true,
      label: "Contract",
      tagA: "vip",
    },
  });

  const outcome = await executeHttpTool({
    context: ctx,
    outboundOptions: { allowedPrivateHosts: [hostPort] },
  });

  assert.equal(outcome.outcome, "succeeded");
  assert.ok(lastRequest);
  assert.equal(lastRequest.method, "POST");
  // Strict encodeURIComponent on path segment (no injected query/fragment)
  assert.equal(
    lastRequest.url,
    "/api/v1/acme-co/items/doc%201%2Fsub%3Finject%3D1%23frag/action?filter=a%26b%3Dc%2Bd&env=prod",
  );
  assert.equal(lastRequest.headers["x-workspace-region"], "us-west");
  assert.equal(lastRequest.headers["x-request-note"], "item-doc 1/sub?inject=1#frag");
  assert.equal(lastRequest.headers["x-owneverything-origin-workspace"], "org-http-test");
  assert.equal(lastRequest.headers["x-owneverything-correlation-id"], "corr-http-1");

  if (outcome.outcome === "succeeded") {
    assert.deepEqual(outcome.result, {
      ok: true,
      receivedBody: {
        count: 42,
        enabled: true,
        label: "Item Contract (prod)",
        tags: ["vip"],
      },
    });
  }
});

test("rejects path traversal and origin lock escapes before sending any request", async () => {
  lastRequest = null;
  routeHandler = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  };

  const tool: ExternalHttpToolDefinition = {
    name: "get_doc",
    description: "Get document",
    riskTier: "read",
    inputSchema: { type: "object" },
    request: {
      method: "GET",
      path: "/api/v1/docs/{{docId}}",
    },
  };

  for (const badId of ["..", ".", "../admin", "foo/../../bar", "%2e%2e"]) {
    const res = await executeHttpTool({
      context: makeContext({ tool, input: { docId: badId } }),
      outboundOptions: { allowLoopbackHttp: true },
    });
    assert.equal(res.outcome, "failed");
    assert.equal(lastRequest, null);
  }

  // Direct origin lock check on resolveSafeOriginUrl
  assert.throws(
    () => resolveSafeOriginUrl(baseUrl, "//evil.example.test/steal"),
    /origin lock/i,
  );
  assert.throws(
    () => resolveSafeOriginUrl(baseUrl, "https://evil.example.test/steal"),
    /origin lock/i,
  );
  assert.throws(
    () => resolveSafeOriginUrl(baseUrl, "/api/v1/../admin"),
    /traversal/i,
  );
});

test("blocks 302 redirects via redirect: 'error' without following location", async () => {
  redirectTargetHit = false;
  routeHandler = (_req, res) => {
    res.writeHead(302, { location: `${baseUrl}/redirect-target` });
    res.end();
  };

  const tool: ExternalHttpToolDefinition = {
    name: "list_items",
    description: "List items",
    riskTier: "read",
    inputSchema: { type: "object" },
    request: { method: "GET", path: "/api/redirect" },
  };

  const outcome = await executeHttpTool({
    context: makeContext({ tool }),
    outboundOptions: { allowLoopbackHttp: true },
  });

  assert.equal(outcome.outcome, "failed");
  if (outcome.outcome === "failed") {
    assert.match(outcome.error, /redirect/i);
  }
  assert.equal(redirectTargetHit, false);
});

test("enforces 64 KiB and tool.response.maxBytes response caps for both Content-Length and chunked streams", async () => {
  // 1. Default 64 KiB cap exceeded via chunked stream (no Content-Length)
  routeHandler = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    const chunk = Buffer.alloc(16 * 1024, "a");
    for (let i = 0; i < 5; i += 1) {
      res.write(chunk);
    }
    res.end();
  };

  const defaultCapTool: ExternalHttpToolDefinition = {
    name: "big_read",
    description: "Big read",
    riskTier: "read",
    inputSchema: { type: "object" },
    request: { method: "GET", path: "/api/big" },
  };

  const overDefault = await executeHttpTool({
    context: makeContext({ tool: defaultCapTool }),
    outboundOptions: { allowLoopbackHttp: true },
  });
  assert.equal(overDefault.outcome, "failed");
  if (overDefault.outcome === "failed") {
    assert.match(
      overDefault.error,
      new RegExp(`${MAX_EXTERNAL_RESPONSE_BYTES}`),
    );
  }

  // 2. Smaller tool.response.maxBytes exceeded with explicit Content-Length
  routeHandler = (_req, res) => {
    const payload = JSON.stringify({ data: "x".repeat(500) });
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
    });
    res.end(payload);
  };

  const smallCapTool: ExternalHttpToolDefinition = {
    name: "small_read",
    description: "Small read",
    riskTier: "read",
    inputSchema: { type: "object" },
    request: { method: "GET", path: "/api/small" },
    response: { maxBytes: 128 },
  };

  const overSmall = await executeHttpTool({
    context: makeContext({ tool: smallCapTool }),
    outboundOptions: { allowLoopbackHttp: true },
  });
  assert.equal(overSmall.outcome, "failed");
  if (overSmall.outcome === "failed") {
    assert.match(overSmall.error, /128/);
  }
});

test("supports safe dot/index response.pick projection and rejects prototype pollution paths", async () => {
  routeHandler = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        data: {
          items: [
            { id: "env_1", meta: { status: "SENT" } },
            { id: "env_2", meta: { status: "DRAFT" } },
          ],
        },
        extra: "ignored",
      }),
    );
  };

  const pickTool: ExternalHttpToolDefinition = {
    name: "list_envelopes",
    description: "List envelopes",
    riskTier: "read",
    inputSchema: { type: "object" },
    request: { method: "GET", path: "/api/envelopes" },
    response: {
      pick: {
        firstId: "data.items[0].id",
        secondStatus: "data.items[1].meta.status",
        missingField: "data.items[5].id",
      },
    },
  };

  const outcome = await executeHttpTool({
    context: makeContext({ tool: pickTool }),
    outboundOptions: { allowLoopbackHttp: true },
  });
  assert.equal(outcome.outcome, "succeeded");
  if (outcome.outcome === "succeeded") {
    assert.deepEqual(outcome.result, {
      firstId: "env_1",
      secondStatus: "DRAFT",
    });
  }

  // Reject __proto__, constructor, prototype in parseSafePath / extractSafePath / response.pick
  for (const badPath of [
    "__proto__.polluted",
    "data.constructor.name",
    "items[0].prototype",
  ]) {
    assert.throws(() => parseSafePath(badPath), /forbidden/i);
    assert.throws(() => extractSafePath({ data: {} }, badPath), /forbidden/i);

    lastRequest = null;
    const badPickTool: ExternalHttpToolDefinition = {
      name: "bad_pick",
      description: "Bad pick",
      riskTier: "read",
      inputSchema: { type: "object" },
      request: { method: "GET", path: "/api/envelopes" },
      response: { pick: { x: badPath } },
    };
    const badRes = await executeHttpTool({
      context: makeContext({ tool: badPickTool }),
      outboundOptions: { allowLoopbackHttp: true },
    });
    assert.equal(badRes.outcome, "failed");
    // Validated pre-send: never hits the remote server
    assert.equal(lastRequest, null);
  }
});

test("injects header, basic, and query auth and scrubs secrets from results and errors", async () => {
  // 1. Header auth + secret echoed in 200 response
  const apiKey = "super_secret_api_key_987654";
  routeHandler = (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        echoAuth: req.headers["authorization"],
        rawLeak: `key=${apiKey}`,
      }),
    );
  };

  const headerTool: ExternalHttpToolDefinition = {
    name: "whoami",
    description: "Who am I",
    riskTier: "read",
    inputSchema: { type: "object" },
    request: { method: "GET", path: "/api/whoami" },
  };

  const headerRes = await executeHttpTool({
    context: makeContext({
      tool: headerTool,
      authInjection: {
        kind: "header",
        headerName: "Authorization",
        prefix: "Bearer ",
        secretKey: "apiKey",
      },
      secrets: { apiKey },
    }),
    outboundOptions: { allowLoopbackHttp: true },
  });
  assert.equal(lastRequest?.headers["authorization"], `Bearer ${apiKey}`);
  assert.equal(headerRes.outcome, "succeeded");
  if (headerRes.outcome === "succeeded") {
    const serialized = JSON.stringify(headerRes.result);
    assert.ok(!serialized.includes(apiKey));
  }

  // 2. Basic auth (username from config, password from secrets) + echoed in 401 error
  const basicPass = "s3cr3t_basic_pass!";
  const expectedBasic = Buffer.from(`alice:${basicPass}`, "utf8").toString("base64");
  routeHandler = (req, res) => {
    res.writeHead(401, { "content-type": "text/plain" });
    res.end(`Rejected auth header ${req.headers["authorization"]} password=${basicPass}`);
  };

  const basicRes = await executeHttpTool({
    context: makeContext({
      tool: headerTool,
      authInjection: {
        kind: "basic",
        usernameKey: "username",
        passwordKey: "password",
      },
      config: { username: "alice" },
      secrets: { password: basicPass },
    }),
    outboundOptions: { allowLoopbackHttp: true },
  });
  assert.equal(lastRequest?.headers["authorization"], `Basic ${expectedBasic}`);
  assert.equal(basicRes.outcome, "failed");
  if (basicRes.outcome === "failed") {
    assert.ok(!basicRes.error.includes(basicPass));
    assert.ok(!basicRes.error.includes(expectedBasic));
  }

  // 3. Query auth + secret scrubbed from response
  const queryToken = "qtok_secret_value_555";
  routeHandler = (req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ seenUrl: req.url }));
  };

  const queryRes = await executeHttpTool({
    context: makeContext({
      tool: headerTool,
      authInjection: {
        kind: "query",
        paramName: "api_key",
        secretKey: "token",
      },
      secrets: { token: queryToken },
    }),
    outboundOptions: { allowLoopbackHttp: true },
  });
  assert.equal(lastRequest?.url, `/api/whoami?api_key=${queryToken}`);
  assert.equal(queryRes.outcome, "succeeded");
  if (queryRes.outcome === "succeeded") {
    assert.ok(!JSON.stringify(queryRes.result).includes(queryToken));
  }
});

test("extracts ExternalToolExternalLinkPayload when tool.link is declared", async () => {
  routeHandler = (_req, res) => {
    res.writeHead(201, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        envelope: {
          id: "env_42",
          title: "MSA for Acme Corp",
          status: "SENT",
          viewUrl: "/documents/env_42",
        },
      }),
    );
  };

  const linkTool: ExternalHttpToolDefinition = {
    name: "create_envelope",
    description: "Create e-signature envelope",
    riskTier: "external_effect",
    inputSchema: { type: "object" },
    request: {
      method: "POST",
      path: "/api/envelopes",
      body: { dealId: "{{targetId}}" },
    },
    response: {
      pick: {
        id: "envelope.id",
        status: "envelope.status",
      },
    },
    link: {
      module: "crm",
      recordType: "deal",
      recordId: "{{input.targetId}}",
      externalType: "envelope",
      externalId: "{{response.envelope.id}}",
      title: "{{response.envelope.title}}",
      status: "{{response.envelope.status}}",
      badgeTone: "info",
      deepLinkUrl: "{{response.envelope.viewUrl}}",
    },
  };

  const outcome = await executeHttpTool({
    context: makeContext({
      tool: linkTool,
      input: { targetId: "deal-99" },
    }),
    outboundOptions: { allowLoopbackHttp: true },
  });

  assert.equal(outcome.outcome, "succeeded");
  if (outcome.outcome === "succeeded") {
    assert.deepEqual(outcome.result, { id: "env_42", status: "SENT" });
    assert.deepEqual(outcome.externalLink, {
      module: "crm",
      recordType: "deal",
      recordId: "deal-99",
      externalType: "envelope",
      externalId: "env_42",
      title: "MSA for Acme Corp",
      status: "SENT",
      badgeTone: "info",
      deepLinkUrl: `${baseUrl}/documents/env_42`,
      metadata: {
        appSlug: "testpack",
        toolName: "create_envelope",
      },
    });
  }
});

test("classifies 4xx as failed, and 5xx / timeout as uncertain for writes and failed for reads", async () => {
  const writeTool: ExternalHttpToolDefinition = {
    name: "send_envelope",
    description: "Send envelope",
    riskTier: "external_effect",
    inputSchema: { type: "object" },
    request: { method: "POST", path: "/api/send" },
  };
  const readTool: ExternalHttpToolDefinition = {
    name: "fetch_envelope",
    description: "Fetch envelope",
    riskTier: "read",
    inputSchema: { type: "object" },
    request: { method: "GET", path: "/api/fetch" },
  };

  // Clean 422 on write -> failed (safe to surface cleanly)
  routeHandler = (_req, res) => {
    res.writeHead(422, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Recipient email invalid" }));
  };
  const write422 = await executeHttpTool({
    context: makeContext({ tool: writeTool }),
    outboundOptions: { allowLoopbackHttp: true },
  });
  assert.equal(write422.outcome, "failed");

  // 502 on write -> uncertain; 502 on read -> failed
  routeHandler = (_req, res) => {
    res.writeHead(502, { "content-type": "text/plain" });
    res.end("Bad Gateway");
  };
  const write502 = await executeHttpTool({
    context: makeContext({ tool: writeTool }),
    outboundOptions: { allowLoopbackHttp: true },
  });
  assert.equal(write502.outcome, "uncertain");

  const read502 = await executeHttpTool({
    context: makeContext({ tool: readTool }),
    outboundOptions: { allowLoopbackHttp: true },
  });
  assert.equal(read502.outcome, "failed");

  // Timeout on write -> uncertain; timeout on read -> failed
  const openResponses: http.ServerResponse[] = [];
  routeHandler = (_req, res) => {
    openResponses.push(res);
    // Intentionally hang until client times out
  };

  try {
    const writeTimeout = await executeHttpTool({
      context: makeContext({ tool: writeTool }),
      timeoutMs: 80,
      outboundOptions: { allowLoopbackHttp: true },
    });
    assert.equal(writeTimeout.outcome, "uncertain");

    const readTimeout = await executeHttpTool({
      context: makeContext({ tool: readTool }),
      timeoutMs: 80,
      outboundOptions: { allowLoopbackHttp: true },
    });
    assert.equal(readTimeout.outcome, "failed");
  } finally {
    for (const r of openResponses) {
      r.destroy();
    }
  }
});

test("createDefaultExternalToolExecutor dispatches source === 'http' end-to-end", async () => {
  routeHandler = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ status: "ok", count: 3 }));
  };

  const tool: ExternalHttpToolDefinition = {
    name: "ping",
    description: "Ping",
    riskTier: "read",
    inputSchema: { type: "object" },
    request: { method: "GET", path: "/api/ping" },
  };

  const executor = createDefaultExternalToolExecutor({
    outboundOptions: { allowedPrivateHosts: [hostPort] },
  });
  const outcome = await executor.execute(makeContext({ tool }));
  assert.equal(outcome.outcome, "succeeded");
  if (outcome.outcome === "succeeded") {
    assert.deepEqual(outcome.result, { status: "ok", count: 3 });
  }
});
