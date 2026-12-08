import { test } from "node:test";
import assert from "node:assert/strict";
import { AgentModel, AgentProvider } from "@owneverything/contracts";
import {
  CURATED_MODELS_BY_PROVIDER,
  curatedModelsForProvider,
  defaultModelForProvider,
} from "./model-catalog.ts";

test("curated model catalog covers every provider and satisfies AgentModel schema", () => {
  for (const provider of AgentProvider.options) {
    const models = curatedModelsForProvider(provider);
    assert.equal(models, CURATED_MODELS_BY_PROVIDER[provider]);
    const ids = new Set<string>();
    for (const preset of models) {
      const parsed = AgentModel.parse({
        id: preset.id,
        inputMicroUsdPerMillion: preset.inputMicroUsdPerMillion,
        outputMicroUsdPerMillion: preset.outputMicroUsdPerMillion,
      });
      assert.equal(parsed.id, preset.id);
      assert.equal(ids.has(preset.id), false);
      ids.add(preset.id);
    }
  }
  assert.equal(defaultModelForProvider("anthropic")?.id, "claude-sonnet-4-6");
  assert.equal(defaultModelForProvider("openai")?.id, "gpt-4.1");
  assert.equal(defaultModelForProvider("google")?.id, "gemini-3.8-flash");
  assert.equal(defaultModelForProvider("ollama")?.id, "llama3.2");
  assert.equal(defaultModelForProvider("openai_compatible"), null);
  assert.equal(defaultModelForProvider(""), null);
});
