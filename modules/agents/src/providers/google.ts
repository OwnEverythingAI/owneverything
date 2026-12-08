import { z } from "zod";
import {
  GoogleManagedAgentProviderPort,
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
    "x-goog-api-key": apiKey,
  };
}

/** Non-inference credential/model visibility adapter for Google Gemini. */
export function createGoogleManagedAgentProvider(
  fetcher: typeof fetch = safeStrictProviderFetch,
): ManagedAgentProvider {
  return {
    validate(input) {
      return sanitized(async () => {
        const config = settings(input);
        const response = await requestJson(
          fetcher,
          `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(config.model)}`,
          { method: "GET", headers: headers(config.apiKey) },
          15000,
        );
        const data = z
          .object({
            name: z.string().min(1),
          })
          .parse(response);
        if (data.name !== `models/${config.model}` && data.name !== config.model) {
          throw new Error("Selected model not returned");
        }
      });
    },
  };
}

export const googleManagedAgentProviderManifest: PluginManifest = {
  name: "agents-managed-google",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Managed provider validation using the Google Gemini API.",
  entities: [],
  publishes: [],
  subscribes: [],
  actions: [],
  permissions: [],
  provides: [GoogleManagedAgentProviderPort.key],
};

export function googleManagedAgentProviderPlugin(
  fetcher: typeof fetch = safeStrictProviderFetch,
): ServerPlugin {
  return {
    manifest: googleManagedAgentProviderManifest,
    install({ ports }) {
      ports.provide(
        googleManagedAgentProviderManifest.name,
        GoogleManagedAgentProviderPort,
        createGoogleManagedAgentProvider(fetcher),
      );
    },
  };
}
