import { z } from "zod";
import type { AgentProvider } from "@owneverything/contracts";
import {
  customEndpointSettings,
  requestJson,
  safeCustomProviderFetch,
  safeStrictProviderFetch,
  settings,
} from "./shared.ts";

export interface LlmToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export interface LlmToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
  thoughtSignature?: string;
}

export type LlmMessage =
  | { role: "user"; content: string }
  | { role: "assistant"; content: string; toolCalls?: LlmToolCall[] }
  | { role: "tool"; toolCallId: string; name: string; content: string };

export interface CompleteModelTurnInput {
  provider: AgentProvider;
  apiKey: string | null;
  baseUrl: string | null;
  model: string;
  system: string;
  messages: readonly LlmMessage[];
  tools: readonly LlmToolDefinition[];
  timeoutMs?: number;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
}

export interface CompleteModelTurnResult {
  text: string;
  toolCalls: LlmToolCall[];
  inputTokens: number;
  outputTokens: number;
}

const AnthropicResponse = z.object({
  content: z.array(
    z.discriminatedUnion("type", [
      z.object({ type: z.literal("text"), text: z.string() }),
      z.object({
        type: z.literal("tool_use"),
        id: z.string().min(1),
        name: z.string().min(1),
        input: z.record(z.string(), z.unknown()).default({}),
      }),
    ]),
  ),
  usage: z
    .object({
      input_tokens: z.number().int().nonnegative().optional(),
      output_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

const OpenAIResponse = z.object({
  choices: z
    .array(
      z.object({
        message: z.object({
          content: z.string().nullable().optional(),
          tool_calls: z
            .array(
              z.object({
                id: z.string().min(1),
                type: z.literal("function").optional(),
                function: z.object({
                  name: z.string().min(1),
                  arguments: z.string().default("{}"),
                }),
              }),
            )
            .optional(),
        }),
      }),
    )
    .min(1),
  usage: z
    .object({
      prompt_tokens: z.number().int().nonnegative().optional(),
      completion_tokens: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

const GeminiResponse = z.object({
  candidates: z
    .array(
      z.object({
        content: z
          .object({
            parts: z
              .array(
                z.object({
                  text: z.string().optional(),
                  thought: z.boolean().optional(),
                  thoughtSignature: z.string().optional(),
                  functionCall: z
                    .object({
                      id: z.string().optional(),
                      name: z.string().min(1),
                      args: z.record(z.string(), z.unknown()).optional(),
                    })
                    .optional(),
                }),
              )
              .default([]),
          })
          .optional(),
      }),
    )
    .min(1),
  usageMetadata: z
    .object({
      promptTokenCount: z.number().int().nonnegative().optional(),
      candidatesTokenCount: z.number().int().nonnegative().optional(),
      thoughtsTokenCount: z.number().int().nonnegative().optional(),
    })
    .optional(),
});

function parseToolArgs(raw: string): Record<string, unknown> {
  if (!raw.trim()) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    return parsed as Record<string, unknown>;
  }
  return {};
}

function parseGeminiToolResponse(raw: string): Record<string, unknown> {
  if (!raw.trim()) return { result: "" };
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return { result: parsed };
  } catch {
    return { result: raw };
  }
}

function sanitizeGeminiJsonSchema(
  schema: Record<string, unknown>,
): Record<string, unknown> {
  const { $schema: _ignored, ...rest } = schema;
  return rest;
}

export async function completeModelTurn(
  input: CompleteModelTurnInput,
): Promise<CompleteModelTurnResult> {
  if (input.signal?.aborted) {
    throw new Error("Provider request aborted");
  }
  const timeoutMs = input.timeoutMs ?? 60_000;

  if (input.provider === "anthropic") {
    const fetcher = input.fetcher ?? safeStrictProviderFetch;
    const cfg = settings({ apiKey: input.apiKey ?? "", model: input.model });
    const anthropicMessages: Record<string, unknown>[] = [];
    for (const msg of input.messages) {
      if (msg.role === "user") {
        anthropicMessages.push({ role: "user", content: msg.content });
      } else if (msg.role === "assistant") {
        const blocks: Record<string, unknown>[] = [];
        if (msg.content) blocks.push({ type: "text", text: msg.content });
        for (const call of msg.toolCalls ?? []) {
          blocks.push({
            type: "tool_use",
            id: call.id,
            name: call.name,
            input: call.input,
          });
        }
        anthropicMessages.push({ role: "assistant", content: blocks });
      } else {
        const last = anthropicMessages.at(-1);
        const toolResultBlock = {
          type: "tool_result",
          tool_use_id: msg.toolCallId,
          content: msg.content,
        };
        if (
          last &&
          last["role"] === "user" &&
          Array.isArray(last["content"])
        ) {
          (last["content"] as unknown[]).push(toolResultBlock);
        } else {
          anthropicMessages.push({
            role: "user",
            content: [toolResultBlock],
          });
        }
      }
    }
    const raw = await requestJson(
      fetcher,
      "https://api.anthropic.com/v1/messages",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": cfg.apiKey,
          "anthropic-version": "2023-06-01",
        },
        body: JSON.stringify({
          model: cfg.model,
          max_tokens: 4096,
          system: input.system,
          messages: anthropicMessages,
          ...(input.tools.length
            ? {
                tools: input.tools.map((t) => ({
                  name: t.name,
                  description: t.description,
                  input_schema: t.inputSchema,
                })),
              }
            : {}),
        }),
      },
      timeoutMs,
      1_000_000,
      input.signal,
    );
    const parsed = AnthropicResponse.parse(raw);
    const texts: string[] = [];
    const toolCalls: LlmToolCall[] = [];
    for (const block of parsed.content) {
      if (block.type === "text") texts.push(block.text);
      else toolCalls.push({ id: block.id, name: block.name, input: block.input });
    }
    return {
      text: texts.join("\n").trim(),
      toolCalls,
      inputTokens: parsed.usage?.input_tokens ?? 0,
      outputTokens: parsed.usage?.output_tokens ?? 0,
    };
  }

  if (input.provider === "google") {
    const fetcher = input.fetcher ?? safeStrictProviderFetch;
    const cfg = settings({ apiKey: input.apiKey ?? "", model: input.model });
    const contents: { role: "user" | "model"; parts: Record<string, unknown>[] }[] = [];
    for (const msg of input.messages) {
      if (msg.role === "user") {
        contents.push({ role: "user", parts: [{ text: msg.content }] });
      } else if (msg.role === "assistant") {
        const parts: Record<string, unknown>[] = [];
        if (msg.content) parts.push({ text: msg.content });
        for (const call of msg.toolCalls ?? []) {
          parts.push({
            functionCall: {
              name: call.name,
              args: call.input,
            },
            ...(call.thoughtSignature
              ? { thoughtSignature: call.thoughtSignature }
              : {}),
          });
        }
        contents.push({
          role: "model",
          parts: parts.length ? parts : [{ text: "" }],
        });
      } else {
        const responsePart: Record<string, unknown> = {
          functionResponse: {
            name: msg.name,
            response: parseGeminiToolResponse(msg.content),
          },
        };
        const last = contents.at(-1);
        if (
          last &&
          last.role === "user" &&
          last.parts.every((p) => "functionResponse" in p)
        ) {
          last.parts.push(responsePart);
        } else {
          contents.push({ role: "user", parts: [responsePart] });
        }
      }
    }
    const raw = await requestJson(
      fetcher,
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(cfg.model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-goog-api-key": cfg.apiKey,
        },
        body: JSON.stringify({
          ...(input.system.trim()
            ? { systemInstruction: { parts: [{ text: input.system }] } }
            : {}),
          contents,
          ...(input.tools.length
            ? {
                tools: [
                  {
                    functionDeclarations: input.tools.map((t) => ({
                      name: t.name,
                      description: t.description,
                      parametersJsonSchema: sanitizeGeminiJsonSchema(
                        t.inputSchema,
                      ),
                    })),
                  },
                ],
              }
            : {}),
        }),
      },
      timeoutMs,
      1_000_000,
      input.signal,
    );
    const parsed = GeminiResponse.parse(raw);
    const parts = parsed.candidates[0]?.content?.parts ?? [];
    const texts: string[] = [];
    const toolCalls: LlmToolCall[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part.text && !part.thought) {
        texts.push(part.text);
      }
      if (part.functionCall) {
        toolCalls.push({
          id: part.functionCall.id || `gemini_call_${i}`,
          name: part.functionCall.name,
          input: part.functionCall.args ?? {},
          ...(part.thoughtSignature
            ? { thoughtSignature: part.thoughtSignature }
            : {}),
        });
      }
    }
    return {
      text: texts.join("\n").trim(),
      toolCalls,
      inputTokens: parsed.usageMetadata?.promptTokenCount ?? 0,
      outputTokens:
        (parsed.usageMetadata?.candidatesTokenCount ?? 0) +
        (parsed.usageMetadata?.thoughtsTokenCount ?? 0),
    };
  }

  let endpointUrl: string;
  let bearerKey: string | null;
  let model: string;
  const fetcher =
    input.fetcher ??
    (input.provider === "openai" ? safeStrictProviderFetch : safeCustomProviderFetch);
  if (input.provider === "openai") {
    const cfg = settings({ apiKey: input.apiKey ?? "", model: input.model });
    endpointUrl = "https://api.openai.com/v1/chat/completions";
    bearerKey = cfg.apiKey;
    model = cfg.model;
  } else {
    const cfg = await customEndpointSettings(
      {
        apiKey: input.apiKey,
        baseUrl: input.baseUrl,
        model: input.model,
      },
      { normalizeOllamaV1: input.provider === "ollama" },
    );
    endpointUrl = `${cfg.baseUrl}/chat/completions`;
    bearerKey = cfg.apiKey;
    model = cfg.model;
  }

  const openAIMessages: Record<string, unknown>[] = [
    ...(input.system ? [{ role: "system", content: input.system }] : []),
    ...input.messages.map((msg) => {
      if (msg.role === "user") return { role: "user", content: msg.content };
      if (msg.role === "assistant") {
        return {
          role: "assistant",
          content: msg.content || null,
          ...(msg.toolCalls?.length
            ? {
                tool_calls: msg.toolCalls.map((call) => ({
                  id: call.id,
                  type: "function",
                  function: {
                    name: call.name,
                    arguments: JSON.stringify(call.input),
                  },
                })),
              }
            : {}),
        };
      }
      return {
        role: "tool",
        tool_call_id: msg.toolCallId,
        content: msg.content,
      };
    }),
  ];

  const raw = await requestJson(
    fetcher,
    endpointUrl,
    {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(bearerKey ? { authorization: `Bearer ${bearerKey}` } : {}),
      },
      body: JSON.stringify({
        model,
        messages: openAIMessages,
        ...(input.tools.length
          ? {
              tools: input.tools.map((t) => ({
                type: "function",
                function: {
                  name: t.name,
                  description: t.description,
                  parameters: t.inputSchema,
                },
              })),
            }
          : {}),
      }),
    },
    timeoutMs,
    1_000_000,
    input.signal,
  );
  const parsed = OpenAIResponse.parse(raw);
  const message = parsed.choices[0]!.message;
  const toolCalls: LlmToolCall[] = (message.tool_calls ?? []).map((call) => ({
    id: call.id,
    name: call.function.name,
    input: parseToolArgs(call.function.arguments),
  }));
  return {
    text: (message.content ?? "").trim(),
    toolCalls,
    inputTokens: parsed.usage?.prompt_tokens ?? 0,
    outputTokens: parsed.usage?.completion_tokens ?? 0,
  };
}
