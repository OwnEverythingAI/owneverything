import { createHmac, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";

const DEFAULT_MANIFEST_PATH = fileURLToPath(
  new URL("./app.json", import.meta.url),
);
const MCP_PROTOCOL_VERSION = "2025-06-18";
const MAX_BODY_BYTES = 256 * 1024;
const DEFAULT_MAX_SKEW_SECONDS = 300;

export function loadDefaultManifest(manifestPath = DEFAULT_MANIFEST_PATH) {
  return JSON.parse(readFileSync(manifestPath, "utf8"));
}

export function signWebhookPayload(secret, timestamp, rawBody) {
  const hex = createHmac("sha256", secret)
    .update(`${timestamp}.${rawBody}`)
    .digest("hex");
  return `sha256=${hex}`;
}

export function verifyWebhookSignature({
  secret,
  timestamp,
  rawBody,
  signature,
  nowSeconds = Math.floor(Date.now() / 1000),
  maxSkewSeconds = DEFAULT_MAX_SKEW_SECONDS,
}) {
  if (!secret || typeof secret !== "string") {
    return { ok: false, reason: "Webhook secret is not configured" };
  }
  if (!timestamp || !/^\d+$/.test(String(timestamp))) {
    return { ok: false, reason: "Missing or invalid X-OwnEverything-Timestamp" };
  }
  const tsNum = Number(timestamp);
  if (Math.abs(nowSeconds - tsNum) > maxSkewSeconds) {
    return { ok: false, reason: "Webhook timestamp outside replay window" };
  }
  if (
    !signature ||
    typeof signature !== "string" ||
    !signature.startsWith("sha256=")
  ) {
    return { ok: false, reason: "Missing or invalid X-OwnEverything-Signature" };
  }
  const expected = signWebhookPayload(secret, String(timestamp), rawBody);
  const actualBuf = Buffer.from(signature, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (
    actualBuf.length !== expectedBuf.length ||
    !timingSafeEqual(actualBuf, expectedBuf)
  ) {
    return { ok: false, reason: "Webhook signature mismatch" };
  }
  return { ok: true };
}

async function parseMcpResponse(response) {
  const text = await response.text();
  if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
    const lines = text
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim());
    return JSON.parse(lines.at(-1) ?? "null");
  }
  return JSON.parse(text);
}

async function callMcpRpc({ mcpUrl, runToken, method, params, id, fetcher }) {
  const response = await fetcher(mcpUrl, {
    method: "POST",
    headers: {
      authorization: `Bearer ${runToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": MCP_PROTOCOL_VERSION,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params,
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(`MCP gateway responded HTTP ${response.status}`);
  }
  const body = await parseMcpResponse(response);
  if (body?.error) {
    throw new Error(body.error.message ?? "MCP RPC error");
  }
  return body?.result;
}

export async function invokeMcpCallback({
  mcpUrl,
  runToken,
  allowedActions = [],
  event,
  deliveryId,
  notePrefix = "[Reference App]",
  fetcher = fetch,
}) {
  if (!mcpUrl || !runToken) {
    return { skipped: true, reason: "Missing mcpUrl or runToken" };
  }

  const listResult = await callMcpRpc({
    mcpUrl,
    runToken,
    method: "tools/list",
    params: {},
    id: 1,
    fetcher,
  });
  const toolNames = Array.isArray(listResult?.tools)
    ? listResult.tools.map((t) => t.name)
    : [];
  const findTool = (action) =>
    toolNames.find((n) => n === action.replace(/\./g, "_") || n === action);

  const createTool = findTool("memory.entry.create");
  if (allowedActions.includes("memory.entry.create") && createTool) {
    const callResult = await callMcpRpc({
      mcpUrl,
      runToken,
      method: "tools/call",
      params: {
        name: createTool,
        arguments: {
          retryKey: `ref-app:${deliveryId}`,
          input: {
            kind: "fact",
            title: `${notePrefix} Observed ${event.type}`.slice(0, 200),
            body: `External app received event ${event.type} (id=${event.id}) for aggregate ${event.aggregateId}.`,
            scopeKind: "workspace",
            tags: ["external-app", "reference"],
            sourceKind: "external",
            sourceRef: deliveryId,
          },
        },
      },
      id: 2,
      fetcher,
    });
    return { tool: createTool, toolNames, callResult };
  }

  const searchTool = findTool("memory.entry.search");
  if (allowedActions.includes("memory.entry.search") && searchTool) {
    const callResult = await callMcpRpc({
      mcpUrl,
      runToken,
      method: "tools/call",
      params: {
        name: searchTool,
        arguments: { limit: 5 },
      },
      id: 2,
      fetcher,
    });
    return { tool: searchTool, toolNames, callResult };
  }

  return { tool: null, toolNames };
}

function readRawBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

export function createReferenceExternalAppServer(options = {}) {
  let webhookSecret =
    options.webhookSecret ?? process.env["WEBHOOK_SECRET"] ?? "";
  const notePrefix =
    options.notePrefix ?? process.env["NOTE_PREFIX"] ?? "[Reference App]";
  const maxSkewSeconds = options.maxSkewSeconds ?? DEFAULT_MAX_SKEW_SECONDS;
  const fetcher = options.fetcher ?? fetch;
  const baseManifest = options.manifest ?? loadDefaultManifest();
  const deliveries = [];
  const callbacks = [];

  const server = createServer(async (req, res) => {
    const urlPath = (req.url ?? "/").split("?")[0];

    if (req.method === "GET" && urlPath === "/app.json") {
      const publicBaseUrl =
        options.publicBaseUrl ??
        process.env["PUBLIC_BASE_URL"] ??
        (req.headers.host ? `http://${req.headers.host}` : baseManifest.baseUrl);
      const manifest = { ...baseManifest, baseUrl: publicBaseUrl };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(manifest, null, 2));
      return;
    }

    if (req.method === "GET" && urlPath === "/health") {
      if (options.healthy === false) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          app: baseManifest.id,
          version: baseManifest.version,
        }),
      );
      return;
    }

    if (req.method === "POST" && urlPath === "/webhook") {
      let rawBody;
      try {
        rawBody = await readRawBody(req);
      } catch {
        res.writeHead(413, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Payload too large" }));
        return;
      }

      const verification = verifyWebhookSignature({
        secret: webhookSecret,
        timestamp: req.headers["x-owneverything-timestamp"],
        rawBody,
        signature: req.headers["x-owneverything-signature"],
        maxSkewSeconds,
      });
      if (!verification.ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: verification.reason }));
        return;
      }

      let payload;
      try {
        payload = JSON.parse(rawBody);
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Invalid JSON payload" }));
        return;
      }

      deliveries.push({
        receivedAt: new Date().toISOString(),
        eventHeader: req.headers["x-owneverything-event"],
        deliveryHeader: req.headers["x-owneverything-delivery"],
        payload,
      });
      options.onWebhook?.(payload);

      res.writeHead(202, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          accepted: true,
          deliveryId: payload.deliveryId ?? null,
        }),
      );

      if (payload.mcpUrl && payload.runToken && options.disableCallback !== true) {
        void invokeMcpCallback({
          mcpUrl: payload.mcpUrl,
          runToken: payload.runToken,
          allowedActions: payload.allowedActions ?? [],
          event: payload.event,
          deliveryId: payload.deliveryId,
          notePrefix,
          fetcher,
        })
          .then((result) => {
            callbacks.push({ ok: true, deliveryId: payload.deliveryId, result });
            options.onCallback?.({ ok: true, result });
          })
          .catch((error) => {
            const message =
              error instanceof Error ? error.message : String(error);
            callbacks.push({
              ok: false,
              deliveryId: payload.deliveryId,
              error: message,
            });
            options.onCallback?.({ ok: false, error: message });
          });
      }
      return;
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  return {
    server,
    deliveries,
    callbacks,
    setWebhookSecret(nextSecret) {
      webhookSecret = nextSecret;
    },
    async start(port = Number(process.env["PORT"] ?? 4100), host = "127.0.0.1") {
      await new Promise((resolve) => server.listen(port, host, resolve));
      const address = server.address();
      return `http://${host}:${address.port}`;
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const app = createReferenceExternalAppServer();
  const url = await app.start();
  console.log(`Reference external app listening at ${url}`);
}
