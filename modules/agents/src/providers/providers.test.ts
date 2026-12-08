import { test } from "node:test";
import assert from "node:assert/strict";
import {
  AnthropicManagedAgentProviderPort,
  GoogleManagedAgentProviderPort,
  OpenAIManagedAgentProviderPort,
} from "@owneverything/contracts";
import { PluginRegistry, PortRegistry } from "@owneverything/core";
import {
  anthropicManagedAgentProviderPlugin,
  completeModelTurn,
  createAnthropicManagedAgentProvider,
  createGoogleManagedAgentProvider,
  createOpenAIManagedAgentProvider,
  googleManagedAgentProviderPlugin,
  openAIManagedAgentProviderPlugin,
} from "./index.ts";
import { requestJson } from "./shared.ts";

const config = { apiKey: "secret-test-key", model: "chosen-model" };
const providers = [
  {
    name: "anthropic",
    url: `https://api.anthropic.com/v1/models/${config.model}`,
    headerName: "x-api-key",
    headerValue: config.apiKey,
    factory: createAnthropicManagedAgentProvider,
    modelBody: { type: "model", id: "resolved-model" },
  },
  {
    name: "openai",
    url: `https://api.openai.com/v1/models/${config.model}`,
    headerName: "authorization",
    headerValue: `Bearer ${config.apiKey}`,
    factory: createOpenAIManagedAgentProvider,
    modelBody: { object: "model", id: config.model },
  },
  {
    name: "google",
    url: `https://generativelanguage.googleapis.com/v1beta/models/${config.model}`,
    headerName: "x-goog-api-key",
    headerValue: config.apiKey,
    factory: createGoogleManagedAgentProvider,
    modelBody: { name: `models/${config.model}` },
  },
] as const;

test("managed vendor ports compose simultaneously and reject duplicate adapters", () => {
  const plugins = new PluginRegistry();
  const adapters = [
    anthropicManagedAgentProviderPlugin(),
    openAIManagedAgentProviderPlugin(),
    googleManagedAgentProviderPlugin(),
  ];
  for (const adapter of adapters) plugins.register(adapter.manifest);
  const ports = new PortRegistry(plugins);
  const installContext = {
    ports,
  } as Parameters<(typeof adapters)[0]["install"]>[0];
  for (const adapter of adapters) adapter.install(installContext);
  assert.ok(ports.get(AnthropicManagedAgentProviderPort));
  assert.ok(ports.get(OpenAIManagedAgentProviderPort));
  assert.ok(ports.get(GoogleManagedAgentProviderPort));
  assert.throws(() => adapters[0]!.install(installContext));
});

for (const vendor of providers) {
  test(`${vendor.name} validates credential and selected model with GET only`, async () => {
    let calls = 0;
    await vendor
      .factory(async (url, options) => {
        calls++;
        assert.equal(url, vendor.url);
        assert.equal(options?.method, "GET");
        assert.equal(options?.body, undefined);
        assert.equal(options?.redirect, "error");
        assert.ok(options.signal instanceof AbortSignal);
        const headers = options.headers as Record<string, string>;
        assert.equal(headers[vendor.headerName], vendor.headerValue);
        return Response.json(vendor.modelBody);
      })
      .validate(config);
    assert.equal(calls, 1);
  });

  test(`${vendor.name} sanitizes validation failures without leaking credentials`, async () => {
    await assert.rejects(
      vendor
        .factory(async () => {
          throw new Error(config.apiKey);
        })
        .validate(config),
      (error) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, "Managed provider request failed");
        assert.equal(error.cause, undefined);
        assert.equal(error.stack?.includes(config.apiKey), false);
        return true;
      },
    );
  });

  test(`${vendor.name} rejects invalid settings before network`, async () => {
    let calls = 0;
    const provider = vendor.factory(async () => {
      calls++;
      return Response.json(vendor.modelBody);
    });
    for (const settings of [
      { ...config, apiKey: " " },
      { ...config, apiKey: "key\nheader" },
      { ...config, model: "../escape" },
      { ...config, model: "https://elsewhere.invalid" },
    ]) {
      await assert.rejects(provider.validate(settings), {
        message: "Managed provider request failed",
      });
    }
    assert.equal(calls, 0);
  });
}

test("model validation rejects wrong response types and unmatched selected model", async () => {
  await assert.rejects(
    createAnthropicManagedAgentProvider(async () =>
      Response.json({ type: "error", id: "x" }),
    ).validate(config),
  );
  await assert.rejects(
    createOpenAIManagedAgentProvider(async () =>
      Response.json({ object: "model", id: "other" }),
    ).validate(config),
  );
  await assert.rejects(
    createGoogleManagedAgentProvider(async () =>
      Response.json({ name: "models/other-model" }),
    ).validate(config),
  );
});

test("google completeModelTurn handles tools, thoughtSignature roundtrip, and thinking tokens", async () => {
  const requests: { url: string; headers: Record<string, string>; body: Record<string, unknown> }[] = [];
  const turn1 = await completeModelTurn({
    provider: "google",
    apiKey: "google-test-key",
    baseUrl: null,
    model: "gemini-3.8-flash",
    system: "You are a CRM assistant.",
    messages: [{ role: "user", content: "Look up Acme Corp" }],
    tools: [
      {
        name: "crm__company__list",
        description: "List companies",
        inputSchema: {
          $schema: "https://json-schema.org/draft/2020-12/schema",
          type: "object",
          properties: { query: { type: "string" } },
          additionalProperties: false,
        },
      },
    ],
    fetcher: async (url, init) => {
      requests.push({
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({
        candidates: [
          {
            content: {
              role: "model",
              parts: [
                { text: "internal reasoning", thought: true },
                {
                  functionCall: {
                    name: "crm__company__list",
                    args: { query: "Acme" },
                  },
                  thoughtSignature: "sig-opaque-123",
                },
              ],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 120,
          candidatesTokenCount: 30,
          thoughtsTokenCount: 45,
        },
      });
    },
  });

  assert.equal(
    requests[0]!.url,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent",
  );
  assert.equal(requests[0]!.headers["x-goog-api-key"], "google-test-key");
  const decls = (
    requests[0]!.body["tools"] as [{ functionDeclarations: Record<string, unknown>[] }]
  )[0].functionDeclarations;
  assert.equal("$schema" in (decls[0]!["parametersJsonSchema"] as Record<string, unknown>), false);
  assert.equal(turn1.text, "");
  assert.equal(turn1.inputTokens, 120);
  assert.equal(turn1.outputTokens, 75);
  assert.deepEqual(turn1.toolCalls, [
    {
      id: "gemini_call_1",
      name: "crm__company__list",
      input: { query: "Acme" },
      thoughtSignature: "sig-opaque-123",
    },
  ]);

  const turn2 = await completeModelTurn({
    provider: "google",
    apiKey: "google-test-key",
    baseUrl: null,
    model: "gemini-3.8-flash",
    system: "You are a CRM assistant.",
    messages: [
      { role: "user", content: "Look up Acme Corp" },
      { role: "assistant", content: "", toolCalls: turn1.toolCalls },
      {
        role: "tool",
        toolCallId: turn1.toolCalls[0]!.id,
        name: "crm__company__list",
        content: JSON.stringify({ rows: [{ name: "Acme Corp" }] }),
      },
    ],
    tools: [],
    fetcher: async (url, init) => {
      requests.push({
        url: String(url),
        headers: init?.headers as Record<string, string>,
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return Response.json({
        candidates: [
          {
            content: {
              role: "model",
              parts: [{ text: "Found Acme Corp." }],
            },
          },
        ],
        usageMetadata: {
          promptTokenCount: 200,
          candidatesTokenCount: 12,
        },
      });
    },
  });

  const sentContents = requests[1]!.body["contents"] as {
    role: string;
    parts: Record<string, unknown>[];
  }[];
  assert.equal(sentContents.length, 3);
  assert.equal(sentContents[1]!.role, "model");
  assert.equal(sentContents[1]!.parts[0]!["thoughtSignature"], "sig-opaque-123");
  assert.equal(sentContents[2]!.role, "user");
  assert.deepEqual(sentContents[2]!.parts[0]!["functionResponse"], {
    name: "crm__company__list",
    response: { rows: [{ name: "Acme Corp" }] },
  });
  assert.equal(turn2.text, "Found Acme Corp.");
  assert.equal(turn2.toolCalls.length, 0);
  assert.equal(turn2.inputTokens, 200);
  assert.equal(turn2.outputTokens, 12);
});

test("bounded body reader cancels oversized streamed bodies before accumulating them", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(100001));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    requestJson(
      async () => new Response(stream),
      "https://api.openai.com/v1/models/example",
      {},
      100,
    ),
  );
  assert.equal(cancelled, true);
});

test("deadline covers uncooperative fetch and stalled bodies", async () => {
  let signal: AbortSignal | undefined;
  await assert.rejects(
    requestJson(
      async (_url, options) => {
        signal = options?.signal ?? undefined;
        return await new Promise<Response>(() => {});
      },
      "https://api.openai.com/v1/models/example",
      {},
      5,
    ),
    /deadline/,
  );
  assert.equal(signal?.aborted, true);
  let cancelled = false;
  await assert.rejects(
    requestJson(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              cancelled = true;
            },
          }),
        ),
      "https://api.openai.com/v1/models/example",
      {},
      5,
    ),
    /deadline/,
  );
  assert.equal(cancelled, true);
});

test("a response that arrives after the deadline is cancelled", async () => {
  let deliver: ((response: Response) => void) | undefined;
  let cancelled = false;
  const pending = requestJson(
    async () =>
      await new Promise<Response>((resolve) => {
        deliver = resolve;
      }),
    "https://api.openai.com/v1/models/example",
    {},
    5,
  );
  await assert.rejects(pending, /deadline/);
  deliver!(
    new Response(
      new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
      }),
    ),
  );
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cancelled, true);
});

test("UTF-8 decoding refuses malformed provider bytes", async () => {
  await assert.rejects(
    requestJson(
      async () => new Response(new Uint8Array([0xff])),
      "https://api.openai.com/v1/models/example",
      {},
      100,
    ),
  );
});
