import { z } from "zod";
import { definePort } from "./ports.ts";

export const AgentProviderId = z.enum([
  "anthropic",
  "openai",
  "google",
  "openai_compatible",
  "ollama",
]);
export interface ManagedAgentProviderSettings {
  apiKey?: string | null;
  baseUrl?: string | null;
  model: string;
}
/**
 * Called outside transactions. Credentials are supplied for this invocation and
 * must never enter logs, errors, proposals, or browser data. validate performs a
 * non-inference credential/model visibility check; it cannot prove billing,
 * inference permission, model compatibility, or future availability.
 */
export interface ManagedAgentProvider {
  validate(settings: ManagedAgentProviderSettings): Promise<void>;
}
/** One adapter per vendor port; all adapters can be installed simultaneously. */
export const AnthropicManagedAgentProviderPort = definePort<ManagedAgentProvider>(
  "agents.managed-draft.anthropic",
  "experimental",
);
export const OpenAIManagedAgentProviderPort = definePort<ManagedAgentProvider>(
  "agents.managed-draft.openai",
  "experimental",
);
export const GoogleManagedAgentProviderPort = definePort<ManagedAgentProvider>(
  "agents.managed-draft.google",
  "experimental",
);
export const OpenAICompatibleManagedAgentProviderPort =
  definePort<ManagedAgentProvider>(
    "agents.managed-draft.openai-compatible",
    "experimental",
  );
export const OllamaManagedAgentProviderPort = definePort<ManagedAgentProvider>(
  "agents.managed-draft.ollama",
  "experimental",
);
