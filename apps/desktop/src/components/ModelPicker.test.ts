import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  DriverCapabilities,
  ProviderModelDiscoveryEntry,
} from "../types.ts";
import {
  ModelPicker,
  buildProviderModelRows,
  cleanPickerModelLabel,
  getProviderReadinessInfo,
  splitModelLabelTag,
} from "./ModelPicker.tsx";

function makeProvider(
  overrides: Partial<DriverCapabilities> & { readonly id: string; readonly displayName: string },
): DriverCapabilities {
  return {
    supportedProfiles: ["business", "folder-read", "folder-write", "code-execution"],
    streaming: true,
    durableResume: true,
    cooperativeInterrupt: true,
    steerWhileRunning: false,
    compaction: false,
    supportsMcpHttp: true,
    ...overrides,
  };
}

describe("ModelPicker helpers", () => {
  it("splits trailing parenthetical tags cleanly", () => {
    assert.deepEqual(splitModelLabelTag("Default (recommended)"), {
      base: "Default",
      tag: "recommended",
    });
    assert.deepEqual(splitModelLabelTag("GPT-5.4"), {
      base: "GPT-5.4",
      tag: null,
    });
  });

  it("strips redundant API suffixes for BYOK labels", () => {
    assert.deepEqual(
      cleanPickerModelLabel("Claude Sonnet 4.5 (Anthropic API)", "byok"),
      { base: "Claude Sonnet 4.5", tag: null },
    );
    assert.deepEqual(
      cleanPickerModelLabel("GPT-4.1 (OpenAI API)", "byok"),
      { base: "GPT-4.1", tag: null },
    );
    assert.deepEqual(
      cleanPickerModelLabel("Gemini 2.5 Pro (Google API)", "byok"),
      { base: "Gemini 2.5 Pro", tag: null },
    );
  });

  it("deduplicates explicit Default entries like Claude Code's Default (recommended)", () => {
    const claude = makeProvider({
      id: "claude",
      displayName: "Claude Code",
      defaultModel: "default",
      models: [
        {
          id: "default",
          provider: "claude",
          label: "Default (recommended)",
          ready: true,
          source: "live",
        },
        {
          id: "claude-opus-4-6",
          provider: "claude",
          label: "Opus",
          ready: true,
          source: "live",
        },
        {
          id: "claude-sonnet-4-6",
          provider: "claude",
          label: "Sonnet",
          ready: true,
          source: "live",
        },
      ],
    });

    const built = buildProviderModelRows({
      provider: claude,
      catalog: undefined,
      profileSupported: true,
      effectiveProfile: "business",
    });

    const defaultRows = built.rows.filter(
      (r) => r.base.toLowerCase() === "default",
    );
    assert.equal(defaultRows.length, 1);
    assert.equal(defaultRows[0]!.modelId, null);
    assert.equal(defaultRows[0]!.tag, "recommended");
    assert.deepEqual(
      built.rows.map((r) => r.base),
      ["Default", "Opus", "Sonnet"],
    );

    const claude1m = makeProvider({
      id: "claude",
      displayName: "Claude Code",
      defaultModel: "default",
      models: [
        {
          id: "default",
          provider: "claude",
          label: "Default (Sonnet 4.6 1M)",
          ready: true,
          source: "live",
        },
        {
          id: "opus[1m]",
          provider: "claude",
          label: "Claude Opus 4.6 (1M)",
          ready: true,
          source: "live",
        },
      ],
    });
    const built1m = buildProviderModelRows({
      provider: claude1m,
      catalog: undefined,
      profileSupported: true,
      effectiveProfile: "business",
    });
    assert.equal(built1m.rows[0]!.base, "Default");
    assert.equal(built1m.rows[0]!.tag, "Sonnet 4.6 1M");
    assert.equal(built1m.rows[1]!.base, "Claude Opus 4.6");
    assert.equal(built1m.rows[1]!.tag, "1M");
  });

  it("resolves friendly default tag from concrete model list for BYOK", () => {
    const byok = makeProvider({
      id: "byok",
      displayName: "Bring Your Own Key (API)",
      defaultModel: "anthropic:claude-sonnet-4-5",
      models: [
        {
          id: "anthropic:claude-sonnet-4-5",
          provider: "anthropic",
          label: "Claude Sonnet 4.5 (Anthropic API)",
          ready: true,
          source: "live",
        },
        {
          id: "openai:gpt-4.1",
          provider: "openai",
          label: "GPT-4.1 (OpenAI API)",
          ready: false,
          source: "live",
        },
      ],
    });

    const built = buildProviderModelRows({
      provider: byok,
      catalog: undefined,
      profileSupported: true,
      effectiveProfile: "business",
    });

    assert.equal(built.rows[0]!.base, "Default");
    assert.equal(built.rows[0]!.tag, "Claude Sonnet 4.5");
    assert.equal(built.showSubProviderHeaders, true);
    assert.equal(built.rows[1]!.base, "Claude Sonnet 4.5");
    assert.equal(built.rows[1]!.group, "Anthropic");
    assert.equal(built.rows[2]!.qualifier, "no key");
    assert.equal(built.rows[2]!.disabled, true);
  });

  it("reports clear readiness states for unsupported profiles and missing BYOK keys", () => {
    const gemini = makeProvider({
      id: "gemini",
      displayName: "Gemini CLI",
      supportedProfiles: ["folder-read", "folder-write", "code-execution"],
    });
    const unsupported = getProviderReadinessInfo(
      gemini,
      undefined,
      undefined,
      false,
    );
    assert.equal(unsupported?.label, "Folder required");

    const byok = makeProvider({
      id: "byok",
      displayName: "Bring Your Own Key (API)",
    });
    const unauth = getProviderReadinessInfo(
      byok,
      {
        available: true,
        installed: true,
        protocolCompatible: true,
        authenticated: false,
        authStatus: "unauthenticated",
        usable: false,
        version: null,
        binaryPath: null,
      },
      undefined,
      true,
    );
    assert.equal(unauth?.label, "API key required");
    assert.equal(unauth?.showSettingsLink, true);
  });
});

describe("ModelPicker rendering", () => {
  it("renders provider tabs, scoped model list, and integrated Reasoning footer when open", () => {
    const codex = makeProvider({
      id: "codex",
      displayName: "Codex",
      defaultModel: "gpt-5.4",
      supportedReasoningEfforts: [
        { value: "low", label: "Low" },
        { value: "high", label: "High" },
      ],
      models: [
        {
          id: "gpt-5.4",
          provider: "codex",
          label: "GPT-5.4",
          ready: true,
          supportsEffort: true,
          supportedReasoningEfforts: [
            { value: "low", label: "Low" },
            { value: "high", label: "High" },
          ],
          source: "live",
        },
      ],
    });
    const claude = makeProvider({
      id: "claude",
      displayName: "Claude Code",
      models: [
        {
          id: "claude-opus-4-6",
          provider: "claude",
          label: "Opus",
          ready: true,
          source: "live",
        },
      ],
    });

    const html = renderToStaticMarkup(
      createElement(ModelPicker, {
        open: true,
        onOpenChange: () => {},
        providers: [codex, claude],
        activeProvider: codex,
        providerHealthById: {},
        providerCatalogs: {},
        effectiveProfile: "business",
        selectedModel: "gpt-5.4",
        selectedEffort: "high",
        onSelect: () => {},
      }),
    );

    // Tab bar renders both provider tabs
    assert.match(html, /role="tablist"/);
    assert.match(html, /aria-label="Codex"/);
    assert.match(html, /aria-label="Claude Code"/);
    // Scoped list only renders Codex's models, not Claude's Opus
    assert.match(html, /GPT-5\.4/);
    assert.doesNotMatch(html, />Opus</);
    // Integrated reasoning footer displays active effort
    assert.match(html, /aria-label="Reasoning High"/);
    // Short list does not render search bar
    assert.doesNotMatch(html, /Search models/);
  });

  it("renders search bar when a provider has more than 5 models and Settings CTA for BYOK", () => {
    const byok = makeProvider({
      id: "byok",
      displayName: "Bring Your Own Key (API)",
      defaultModel: "anthropic:claude-sonnet-4-5",
    });
    const byokCatalog: ProviderModelDiscoveryEntry = {
      providerId: "byok",
      defaultModel: "anthropic:claude-sonnet-4-5",
      reasoningLevels: [],
      defaultReasoningEffort: null,
      source: "live",
      discoveredAt: "2026-12-19T00:00:00.000Z",
      stale: false,
      error: null,
      health: {
        available: true,
        installed: true,
        protocolCompatible: true,
        authenticated: false,
        authStatus: "unauthenticated",
        usable: false,
        version: null,
        binaryPath: null,
      },
      models: [
        { id: "anthropic:claude-sonnet-4-5", provider: "anthropic", label: "Claude Sonnet 4.5 (Anthropic API)", ready: false, source: "live" },
        { id: "anthropic:claude-opus-4-1", provider: "anthropic", label: "Claude Opus 4.1 (Anthropic API)", ready: false, source: "live" },
        { id: "openai:gpt-4.1", provider: "openai", label: "GPT-4.1 (OpenAI API)", ready: false, source: "live" },
        { id: "openai:o4-mini", provider: "openai", label: "o4-mini (OpenAI API)", ready: false, source: "live" },
        { id: "google:gemini-2.5-pro", provider: "google", label: "Gemini 2.5 Pro (Google API)", ready: false, source: "live" },
        { id: "google:gemini-2.5-flash", provider: "google", label: "Gemini 2.5 Flash (Google API)", ready: false, source: "live" },
      ],
    };

    const html = renderToStaticMarkup(
      createElement(ModelPicker, {
        open: true,
        onOpenChange: () => {},
        providers: [byok],
        activeProvider: byok,
        providerHealthById: { byok: byokCatalog.health },
        providerCatalogs: { byok: byokCatalog },
        effectiveProfile: "business",
        selectedModel: null,
        selectedEffort: null,
        onSelect: () => {},
        onOpenSettings: () => {},
      }),
    );

    assert.match(html, /Search models/);
    assert.match(html, /API key required/);
    assert.match(html, />Settings</);
    assert.match(html, />Anthropic</);
    assert.match(html, />OpenAI</);
    assert.match(html, />Google</);
    // Redundant "(Anthropic API)" suffix is stripped from row labels
    assert.doesNotMatch(html, /\(Anthropic API\)/);
  });
});
