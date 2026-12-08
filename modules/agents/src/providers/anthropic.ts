import { z } from "zod";
import {
  AnthropicManagedAgentProviderPort,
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
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
  };
}

/** Non-inference credential/model visibility adapter for Anthropic. */
export function createAnthropicManagedAgentProvider(
  fetcher: typeof fetch = safeStrictProviderFetch,
): ManagedAgentProvider {
  return {
    validate(input) {
      return sanitized(async () => {
        const config = settings(input);
        // A model alias may resolve to a dated id; do not require string equality.
        const response = await requestJson(
          fetcher,
          `https://api.anthropic.com/v1/models/${encodeURIComponent(config.model)}`,
          { method: "GET", headers: headers(config.apiKey) },
          15000,
        );
        z.object({ type: z.literal("model"), id: z.string().min(1) }).parse(
          response,
        );
      });
    },
  };
}

export const anthropicManagedAgentProviderManifest: PluginManifest = {
  name: "agents-managed-anthropic",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Managed provider validation using the Anthropic API.",
  entities: [],
  publishes: [],
  subscribes: [],
  actions: [],
  permissions: [],
  provides: [AnthropicManagedAgentProviderPort.key],
};

/** Credentials are supplied per invocation by the consuming worker. */
export function anthropicManagedAgentProviderPlugin(
  fetcher: typeof fetch = safeStrictProviderFetch,
): ServerPlugin {
  return {
    manifest: anthropicManagedAgentProviderManifest,
    install({ ports }) {
      ports.provide(
        anthropicManagedAgentProviderManifest.name,
        AnthropicManagedAgentProviderPort,
        createAnthropicManagedAgentProvider(fetcher),
      );
    },
  };
}
