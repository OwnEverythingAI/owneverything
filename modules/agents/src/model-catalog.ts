import type { AgentProvider } from "@owneverything/contracts";

export interface CuratedAgentModel {
  id: string;
  label: string;
  note: string;
  inputMicroUsdPerMillion: number;
  outputMicroUsdPerMillion: number;
  recommended?: boolean;
}

/**
 * Curated provider model presets with default per-million-token estimates in
 * integer microUSD (1 USD = 1,000,000 microUSD). Operators can still edit any
 * rate or add custom model IDs in the connection allowlist.
 */
export const CURATED_MODELS_BY_PROVIDER: Record<
  AgentProvider,
  readonly CuratedAgentModel[]
> = {
  anthropic: [
    {
      id: "claude-sonnet-4-6",
      label: "Claude Sonnet 4.6",
      note: "Balanced speed and reasoning",
      inputMicroUsdPerMillion: 3_000_000,
      outputMicroUsdPerMillion: 15_000_000,
      recommended: true,
    },
    {
      id: "claude-opus-4-6",
      label: "Claude Opus 4.6",
      note: "Deepest reasoning for complex tasks",
      inputMicroUsdPerMillion: 5_000_000,
      outputMicroUsdPerMillion: 25_000_000,
    },
    {
      id: "claude-haiku-4-5",
      label: "Claude Haiku 4.5",
      note: "Fast, low-cost routine tasks",
      inputMicroUsdPerMillion: 1_000_000,
      outputMicroUsdPerMillion: 5_000_000,
    },
  ],
  openai: [
    {
      id: "gpt-4.1",
      label: "GPT-4.1",
      note: "General-purpose tool calling",
      inputMicroUsdPerMillion: 2_000_000,
      outputMicroUsdPerMillion: 8_000_000,
      recommended: true,
    },
    {
      id: "gpt-4.1-mini",
      label: "GPT-4.1 mini",
      note: "Fast, low-cost everyday work",
      inputMicroUsdPerMillion: 400_000,
      outputMicroUsdPerMillion: 1_600_000,
    },
    {
      id: "gpt-5",
      label: "GPT-5",
      note: "Flagship reasoning and synthesis",
      inputMicroUsdPerMillion: 1_250_000,
      outputMicroUsdPerMillion: 10_000_000,
    },
    {
      id: "o4-mini",
      label: "o4-mini",
      note: "Compact reasoning model",
      inputMicroUsdPerMillion: 1_100_000,
      outputMicroUsdPerMillion: 4_400_000,
    },
  ],
  google: [
    {
      id: "gemini-3.8-flash",
      label: "Gemini 3.8 Flash",
      note: "Fast default with strong tool use",
      inputMicroUsdPerMillion: 750_000,
      outputMicroUsdPerMillion: 3_750_000,
      recommended: true,
    },
    {
      id: "gemini-3.1-flash-lite",
      label: "Gemini 3.1 Flash-Lite",
      note: "Lowest-cost high-volume runs",
      inputMicroUsdPerMillion: 250_000,
      outputMicroUsdPerMillion: 1_500_000,
    },
    {
      id: "gemini-3.1-pro-preview",
      label: "Gemini 3.1 Pro Preview",
      note: "Deep reasoning and long context",
      inputMicroUsdPerMillion: 2_000_000,
      outputMicroUsdPerMillion: 12_000_000,
    },
    {
      id: "gemini-2.5-flash",
      label: "Gemini 2.5 Flash",
      note: "Low-cost Flash generation",
      inputMicroUsdPerMillion: 300_000,
      outputMicroUsdPerMillion: 2_500_000,
    },
  ],
  ollama: [
    {
      id: "llama3.2",
      label: "Llama 3.2 (local)",
      note: "Local model, $0 API cost",
      inputMicroUsdPerMillion: 0,
      outputMicroUsdPerMillion: 0,
      recommended: true,
    },
    {
      id: "qwen2.5:14b",
      label: "Qwen 2.5 14B (local)",
      note: "Strong local tool calling, $0 API cost",
      inputMicroUsdPerMillion: 0,
      outputMicroUsdPerMillion: 0,
    },
    {
      id: "gemma3:12b",
      label: "Gemma 3 12B (local)",
      note: "Compact local model, $0 API cost",
      inputMicroUsdPerMillion: 0,
      outputMicroUsdPerMillion: 0,
    },
  ],
  openai_compatible: [],
};

export function curatedModelsForProvider(
  provider: AgentProvider | "",
): readonly CuratedAgentModel[] {
  return provider ? CURATED_MODELS_BY_PROVIDER[provider] : [];
}

export function defaultModelForProvider(
  provider: AgentProvider | "",
): CuratedAgentModel | null {
  const list = curatedModelsForProvider(provider);
  return list.find((item) => item.recommended) ?? list[0] ?? null;
}
