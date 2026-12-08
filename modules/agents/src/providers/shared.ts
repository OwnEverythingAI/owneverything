import { z } from "zod";
import type { ManagedAgentProviderSettings } from "@owneverything/contracts";
import { safeOutboundFetch, validateOutboundUrl } from "@owneverything/core";

export const safeStrictProviderFetch: typeof fetch = (input, init) =>
  safeOutboundFetch(typeof input === "string" ? input : input.toString(), init, {
    allowLoopbackHttp: false,
    allowPrivateNetwork: false,
    allowHttp: false,
  });

export const safeCustomProviderFetch: typeof fetch = (input, init) =>
  safeOutboundFetch(typeof input === "string" ? input : input.toString(), init, {
    allowLoopbackHttp: true,
    allowPrivateNetwork: true,
    allowHttp: true,
  });

const apiKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(4096)
  .regex(/^[\x21-\x7e]+$/);

const modelSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9:._-]*$/);

const customModelSchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9:._/-]*$/)
  .refine((m) => !m.includes("..") && !m.includes("://"), "Invalid model identifier");

const settingsSchema = z.strictObject({
  apiKey: apiKeySchema,
  model: modelSchema,
});

export function settings(input: ManagedAgentProviderSettings): {
  apiKey: string;
  model: string;
} {
  return settingsSchema.parse({
    apiKey: input.apiKey ?? "",
    model: input.model,
  });
}

export async function customEndpointSettings(
  input: ManagedAgentProviderSettings,
  options: { normalizeOllamaV1?: boolean } = {},
): Promise<{
  apiKey: string | null;
  baseUrl: string;
  model: string;
}> {
  const model = customModelSchema.parse(input.model);
  const rawApiKey = input.apiKey?.trim() || null;
  const apiKey = rawApiKey ? apiKeySchema.parse(rawApiKey) : null;
  const rawBaseUrl = input.baseUrl?.trim();
  if (!rawBaseUrl) throw new Error("Base URL is required");
  const parsed = await validateOutboundUrl(rawBaseUrl, {
    allowLoopbackHttp: true,
    allowPrivateNetwork: true,
    allowHttp: true,
  });
  let baseUrl = parsed.toString().replace(/\/+$/, "");
  if (options.normalizeOllamaV1 && parsed.pathname === "/") {
    baseUrl = `${baseUrl}/v1`;
  }
  return { apiKey, baseUrl, model };
}

/** Every failure crosses the boundary as fixed text, without cause or vendor data. */
export async function sanitized<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    throw new Error("Managed provider request failed");
  }
}

/**
 * Deadline covers fetch and body consumption, even for a non-cooperative test
 * fetcher. Response size is bounded in bytes before JSON decoding. Redirects are
 * refused so credentials cannot leave the selected vendor origin.
 */
export async function requestJson(
  fetcher: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  maxBytes = 100_000,
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) {
    throw new Error("Provider request aborted");
  }
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      void reader?.cancel().catch(() => {});
      reject(new Error("Provider deadline exceeded"));
    }, timeoutMs);
    if (signal) {
      onAbort = () => {
        controller.abort();
        void reader?.cancel().catch(() => {});
        reject(new Error("Provider request aborted"));
      };
      signal.addEventListener("abort", onAbort, { once: true });
    }
  });
  try {
    return await Promise.race([
      deadline,
      (async () => {
        const response = await fetcher(url, {
          ...init,
          signal: controller.signal,
          redirect: "error",
        });
        if (!response.ok || !response.body) {
          void response.body?.cancel().catch(() => {});
          throw new Error(`Provider request rejected (${response.status})`);
        }
        if (controller.signal.aborted) {
          void response.body.cancel().catch(() => {});
          throw new Error(signal?.aborted ? "Provider request aborted" : "Provider deadline exceeded");
        }
        reader = response.body.getReader();
        const decoder = new TextDecoder("utf-8", { fatal: true });
        let raw = "";
        let bytes = 0;
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          bytes += chunk.value.byteLength;
          if (bytes > maxBytes)
            throw new Error("Provider response exceeded limit");
          raw += decoder.decode(chunk.value, { stream: true });
        }
        raw += decoder.decode();
        return JSON.parse(raw) as unknown;
      })(),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
    controller.abort();
    // Cancellation must not keep a timed-out request alive.
    void reader?.cancel().catch(() => {});
  }
}
