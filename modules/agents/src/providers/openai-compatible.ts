import { z } from "zod";
import {
  OllamaManagedAgentProviderPort,
  OpenAICompatibleManagedAgentProviderPort,
  PLUGIN_API_VERSION,
  type ManagedAgentProvider,
  type PluginManifest,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";
import {
  customEndpointSettings,
  requestJson,
  safeCustomProviderFetch,
  sanitized,
} from "./shared.ts";

function buildHeaders(apiKey: string | null): Record<string, string> {
  return {
    "content-type": "application/json",
    ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
  };
}

function createCustomOpenAIProvider(
  fetcher: typeof fetch,
  normalizeOllamaV1: boolean,
): ManagedAgentProvider {
  return {
    validate(input) {
      return sanitized(async () => {
        const config = await customEndpointSettings(input, {
          normalizeOllamaV1,
        });
        const headers = buildHeaders(config.apiKey);
        try {
          const single = await requestJson(
            fetcher,
            `${config.baseUrl}/models/${encodeURIComponent(config.model)}`,
            { method: "GET", headers },
            15000,
          );
          const parsed = z.object({ id: z.string().min(1) }).parse(single);
          if (parsed.id !== config.model) {
            throw new Error("Selected model not returned");
          }
          return;
        } catch {
          // Fallback to /models listing (common on Ollama and OpenAI-compatible proxies).
        }
        const list = await requestJson(
          fetcher,
          `${config.baseUrl}/models`,
          { method: "GET", headers },
          15000,
          500_000,
        );
        const parsedList = z
          .object({
            data: z.array(
              z.object({
                id: z.string().min(1),
              }),
            ),
          })
          .parse(list);
        if (!parsedList.data.some((m) => m.id === config.model)) {
          throw new Error("Selected model not listed by endpoint");
        }
      });
    },
  };
}

export function createOpenAICompatibleManagedAgentProvider(
  fetcher: typeof fetch = safeCustomProviderFetch,
): ManagedAgentProvider {
  return createCustomOpenAIProvider(fetcher, false);
}

export function createOllamaManagedAgentProvider(
  fetcher: typeof fetch = safeCustomProviderFetch,
): ManagedAgentProvider {
  return createCustomOpenAIProvider(fetcher, true);
}

export const openAICompatibleManagedAgentProviderManifest: PluginManifest = {
  name: "agents-managed-openai-compatible",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Managed provider validation using an OpenAI-compatible API.",
  entities: [],
  publishes: [],
  subscribes: [],
  actions: [],
  permissions: [],
  provides: [OpenAICompatibleManagedAgentProviderPort.key],
};

export const ollamaManagedAgentProviderManifest: PluginManifest = {
  name: "agents-managed-ollama",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Managed provider validation using a local or remote Ollama endpoint.",
  entities: [],
  publishes: [],
  subscribes: [],
  actions: [],
  permissions: [],
  provides: [OllamaManagedAgentProviderPort.key],
};

export function openAICompatibleManagedAgentProviderPlugin(
  fetcher: typeof fetch = safeCustomProviderFetch,
): ServerPlugin {
  return {
    manifest: openAICompatibleManagedAgentProviderManifest,
    install({ ports }) {
      ports.provide(
        openAICompatibleManagedAgentProviderManifest.name,
        OpenAICompatibleManagedAgentProviderPort,
        createOpenAICompatibleManagedAgentProvider(fetcher),
      );
    },
  };
}

export function ollamaManagedAgentProviderPlugin(
  fetcher: typeof fetch = safeCustomProviderFetch,
): ServerPlugin {
  return {
    manifest: ollamaManagedAgentProviderManifest,
    install({ ports }) {
      ports.provide(
        ollamaManagedAgentProviderManifest.name,
        OllamaManagedAgentProviderPort,
        createOllamaManagedAgentProvider(fetcher),
      );
    },
  };
}
