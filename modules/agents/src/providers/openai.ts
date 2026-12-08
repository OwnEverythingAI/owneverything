import { z } from "zod";
import {
  OpenAIManagedAgentProviderPort,
  PLUGIN_API_VERSION,
  type ManagedAgentProvider,
  type PluginManifest,
} from "@owneverything/contracts";
import type { ServerPlugin } from "@owneverything/core";
import {
  requestJson,
  safeStrictProviderFetch,
  sanitized,
  settings,
} from "./shared.ts";

function headers(apiKey: string): Record<string, string> {
  return {
    "content-type": "application/json",
    authorization: `Bearer ${apiKey}`,
  };
}

/** Non-inference credential/model visibility adapter for OpenAI. */
export function createOpenAIManagedAgentProvider(
  fetcher: typeof fetch = safeStrictProviderFetch,
): ManagedAgentProvider {
  return {
    validate(input) {
      return sanitized(async () => {
        const config = settings(input);
        const response = await requestJson(
          fetcher,
          `https://api.openai.com/v1/models/${encodeURIComponent(config.model)}`,
          { method: "GET", headers: headers(config.apiKey) },
          15000,
        );
        const data = z
          .object({
            object: z.literal("model"),
            id: z.string().min(1),
          })
          .parse(response);
        if (data.id !== config.model)
          throw new Error("Selected model not returned");
      });
    },
  };
}

export const openAIManagedAgentProviderManifest: PluginManifest = {
  name: "agents-managed-openai",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Managed provider validation using the OpenAI API.",
  entities: [],
  publishes: [],
  subscribes: [],
  actions: [],
  permissions: [],
  provides: [OpenAIManagedAgentProviderPort.key],
};

export function openAIManagedAgentProviderPlugin(
  fetcher: typeof fetch = safeStrictProviderFetch,
): ServerPlugin {
  return {
    manifest: openAIManagedAgentProviderManifest,
    install({ ports }) {
      ports.provide(
        openAIManagedAgentProviderManifest.name,
        OpenAIManagedAgentProviderPort,
        createOpenAIManagedAgentProvider(fetcher),
      );
    },
  };
}
