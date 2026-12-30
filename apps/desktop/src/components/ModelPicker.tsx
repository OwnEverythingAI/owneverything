import {
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import type {
  CapabilityProfile,
  DriverCapabilities,
  DriverHealth,
  DriverModelOption,
  DriverReasoningEffortOption,
  ProviderModelDiscoveryEntry,
} from "../types.ts";
import { CockpitIcon, providerIconName } from "./Rail.tsx";

const MODEL_SEARCH_MIN_OPTIONS = 5;

export interface ProviderReadinessInfo {
  readonly label: string;
  readonly tone: "warn" | "danger";
  readonly detail: string;
  readonly showSettingsLink?: boolean;
}

export interface ModelLabelParts {
  readonly base: string;
  readonly tag: string | null;
}

export interface PickerModelRow {
  readonly key: string;
  /** `null` selects the provider's default model; otherwise a concrete model ID. */
  readonly modelId: string | null;
  readonly base: string;
  readonly tag: string | null;
  readonly qualifier: string | null;
  readonly group: string | null;
  readonly disabled: boolean;
  readonly title: string;
  readonly searchText: string;
  readonly rawModel: DriverModelOption | null;
}

export function splitModelLabelTag(label: string): ModelLabelParts {
  const match = label.match(/^(.*\S)\s*\(([^()]+)\)$/u);
  if (!match) {
    return { base: label.trim(), tag: null };
  }
  return { base: match[1]!.trim(), tag: match[2]!.trim() };
}

/**
 * Strips redundant API sub-provider suffixes like "(Anthropic API)" when models
 * are already grouped under a sub-provider heading or displayed in the BYOK tab.
 */
export function cleanPickerModelLabel(
  label: string,
  providerId: string,
): ModelLabelParts {
  const trimmed = label.trim();
  if (providerId === "byok") {
    const stripped = trimmed.replace(
      /\s*\((?:Anthropic|OpenAI|Google)\s+API\)\s*$/iu,
      "",
    );
    return splitModelLabelTag(stripped);
  }
  return splitModelLabelTag(trimmed);
}

export function getProviderReadinessInfo(
  provider: DriverCapabilities,
  health: DriverHealth | undefined,
  catalog: ProviderModelDiscoveryEntry | undefined,
  profileSupported: boolean,
): ProviderReadinessInfo | null {
  if (!profileSupported) {
    return {
      label: "Folder required",
      tone: "warn",
      detail: `${provider.displayName} requires an attached folder or worktree.`,
    };
  }
  if (health?.installed === false || health?.errorCode === "BINARY_MISSING") {
    return {
      label: "Not installed",
      tone: "danger",
      detail: `${provider.displayName} CLI is not installed on this machine.`,
    };
  }
  if (health?.protocolCompatible === false) {
    return {
      label: "Incompatible",
      tone: "danger",
      detail:
        health.error ??
        `${provider.displayName} CLI version is not compatible with this app.`,
    };
  }
  if (
    health?.authenticated === false ||
    health?.authStatus === "unauthenticated" ||
    health?.authStatus === "expired" ||
    health?.errorCode === "UNAUTHENTICATED"
  ) {
    return provider.id === "byok"
      ? {
          label: "API key required",
          tone: "warn",
          detail: "Add an Anthropic, OpenAI, or Google API key in Settings.",
          showSettingsLink: true,
        }
      : {
          label: "Sign in required",
          tone: "warn",
          detail: `Sign in to ${provider.displayName} to use live models.`,
          showSettingsLink: true,
        };
  }
  if (
    catalog?.source === "fallback" ||
    health?.discoveryStatus === "fallback" ||
    catalog?.stale
  ) {
    return {
      label: "Cached",
      tone: "warn",
      detail: `Showing cached ${provider.displayName} models.`,
    };
  }
  if (health && (!health.available || health.usable === false)) {
    return {
      label: "Unavailable",
      tone: "warn",
      detail: health.error ?? `${provider.displayName} is currently unavailable.`,
    };
  }
  return null;
}

export function getProviderDiscoveredModels(
  provider: DriverCapabilities,
  catalog: ProviderModelDiscoveryEntry | undefined,
): readonly DriverModelOption[] {
  if (catalog?.models && catalog.models.length > 0) {
    return catalog.models;
  }
  return provider.models ?? [];
}

export function getProviderAvailableEfforts(
  provider: DriverCapabilities,
  catalog: ProviderModelDiscoveryEntry | undefined,
  modelOption: DriverModelOption | null,
): readonly DriverReasoningEffortOption[] {
  if (modelOption?.supportsEffort === false) {
    return [];
  }
  if (
    modelOption?.supportedReasoningEfforts &&
    modelOption.supportedReasoningEfforts.length > 0
  ) {
    return modelOption.supportedReasoningEfforts;
  }
  if (catalog?.reasoningLevels && catalog.reasoningLevels.length > 0) {
    return catalog.reasoningLevels;
  }
  return provider.supportedReasoningEfforts ?? [];
}

function isSyntheticDefaultModel(model: DriverModelOption): boolean {
  const idLower = model.id.trim().toLowerCase();
  const labelLower = model.label.trim().toLowerCase();
  return idLower === "default" || labelLower === "default" || labelLower.startsWith("default (");
}

function formatSubProviderHeading(raw: string): string {
  const lower = raw.trim().toLowerCase();
  if (lower === "openai") return "OpenAI";
  if (lower === "anthropic") return "Anthropic";
  if (lower === "google") return "Google";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/**
 * Builds the deduplicated list of selectable model rows for a single provider tab.
 * Deduplicates providers that already include a "Default" entry in their model
 * list (e.g. Claude Code's `Default (recommended)`), strips redundant BYOK API
 * suffixes, and resolves friendly default tags.
 */
export function buildProviderModelRows(params: {
  readonly provider: DriverCapabilities;
  readonly catalog: ProviderModelDiscoveryEntry | undefined;
  readonly profileSupported: boolean;
  readonly effectiveProfile: CapabilityProfile;
}): {
  readonly rows: readonly PickerModelRow[];
  readonly showSubProviderHeaders: boolean;
  readonly hasReadyModel: boolean;
  readonly totalConcreteModels: number;
} {
  const { provider, catalog, profileSupported, effectiveProfile } = params;
  const discoveredModels = getProviderDiscoveredModels(provider, catalog);
  const hasReadyModel =
    provider.id !== "byok" || discoveredModels.some((m) => m.ready);

  const explicitDefaultEntry = discoveredModels.find(isSyntheticDefaultModel) ?? null;
  const concreteModels = discoveredModels.filter(
    (m) => m !== explicitDefaultEntry,
  );

  const defaultModelId = catalog?.defaultModel ?? provider.defaultModel ?? null;
  const defaultMatch =
    defaultModelId && defaultModelId !== "default"
      ? concreteModels.find((m) => m.id === defaultModelId) ?? null
      : null;

  let defaultTag: string | null = null;
  if (explicitDefaultEntry) {
    defaultTag = splitModelLabelTag(explicitDefaultEntry.label).tag;
  } else if (defaultMatch) {
    defaultTag = cleanPickerModelLabel(defaultMatch.label, provider.id).base;
  } else if (defaultModelId && defaultModelId !== "default") {
    defaultTag = defaultModelId;
  }

  const defaultRow: PickerModelRow = {
    key: `${provider.id}:__default__`,
    modelId: null,
    base: "Default",
    tag: defaultTag,
    qualifier: null,
    group: null,
    disabled: !profileSupported || !hasReadyModel,
    title: !profileSupported
      ? `${provider.displayName} does not support ${effectiveProfile}`
      : !hasReadyModel
        ? "Add an API key in Settings"
        : defaultTag
          ? `Provider default (${defaultTag})`
          : `Use ${provider.displayName} default model`,
    searchText: [
      "default",
      defaultTag ?? "",
      defaultModelId ?? "",
      explicitDefaultEntry?.description ?? "",
    ]
      .join(" ")
      .toLowerCase(),
    rawModel: explicitDefaultEntry ?? defaultMatch,
  };

  const groupKeys = new Set<string>();
  for (const m of concreteModels) {
    if (m.provider) groupKeys.add(m.provider);
  }
  const showSubProviderHeaders = groupKeys.size > 1 || provider.id === "byok";

  const rows: PickerModelRow[] = [defaultRow];
  for (const m of concreteModels) {
    const cleaned = cleanPickerModelLabel(m.label, provider.id);
    const disabled = !profileSupported || (provider.id === "byok" && !m.ready);
    const qualifier =
      provider.id === "byok" && !m.ready ? "no key" : null;
    const groupLabel = showSubProviderHeaders
      ? formatSubProviderHeading(m.provider || provider.displayName)
      : null;

    rows.push({
      key: `${provider.id}:${m.id}`,
      modelId: m.id,
      base: cleaned.base,
      tag: cleaned.tag,
      qualifier,
      group: groupLabel,
      disabled,
      title: !profileSupported
        ? `${provider.displayName} does not support ${effectiveProfile}`
        : provider.id === "byok" && !m.ready
          ? "Add an API key in Settings"
          : m.description ?? m.id,
      searchText: [m.label, m.id, m.provider, m.description ?? ""]
        .join(" ")
        .toLowerCase(),
      rawModel: m,
    });
  }

  return {
    rows,
    showSubProviderHeaders,
    hasReadyModel,
    totalConcreteModels: concreteModels.length,
  };
}

export interface ModelPickerProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly disabled?: boolean;
  readonly providers: readonly DriverCapabilities[];
  readonly activeProvider: DriverCapabilities;
  readonly providerHealthById: Readonly<Record<string, DriverHealth>>;
  readonly onPreviewProvider?: (id: string) => void;
  readonly providerCatalogs: Readonly<
    Record<string, ProviderModelDiscoveryEntry>
  >;
  readonly effectiveProfile: CapabilityProfile;
  readonly selectedModel: string | null;
  readonly selectedEffort: string | null;
  readonly onSelect: (patch: {
    readonly providerId?: string;
    readonly model?: string | null;
    readonly effort?: string | null;
  }) => void;
  readonly onOpenSettings?: () => void;
}

export function ModelPicker({
  open,
  onOpenChange,
  disabled = false,
  providers,
  activeProvider,
  providerHealthById,
  onPreviewProvider,
  providerCatalogs,
  effectiveProfile,
  selectedModel,
  selectedEffort,
  onSelect,
  onOpenSettings,
}: ModelPickerProps) {
  const [previewProviderId, setPreviewProviderId] = useState<string | null>(
    null,
  );
  const [reasoningPageOpen, setReasoningPageOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(-1);

  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const reasoningTriggerRef = useRef<HTMLButtonElement | null>(null);
  const reasoningBackRef = useRef<HTMLButtonElement | null>(null);
  const wasReasoningOpenRef = useRef(false);
  const navId = useId();

  // Reset browse state whenever the popover closes.
  useEffect(() => {
    if (!open) {
      setPreviewProviderId(null);
      setReasoningPageOpen(false);
      setSearchQuery("");
      setActiveIndex(-1);
    }
  }, [open]);

  // Handle Escape cleanly at document level while open so nested Reasoning
  // sub-page and search clear step back before closing the popover.
  useEffect(() => {
    if (!open) return;
    const onDocKeyDown = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape") return;
      ev.preventDefault();
      if (reasoningPageOpen) {
        setReasoningPageOpen(false);
      } else if (searchQuery) {
        setSearchQuery("");
      } else {
        onOpenChange(false);
      }
    };
    document.addEventListener("keydown", onDocKeyDown);
    return () => document.removeEventListener("keydown", onDocKeyDown);
  }, [open, reasoningPageOpen, searchQuery, onOpenChange]);

  // Restore focus to Reasoning row when returning from the Reasoning sub-page.
  useLayoutEffect(() => {
    if (wasReasoningOpenRef.current && !reasoningPageOpen && open) {
      reasoningTriggerRef.current?.focus();
    } else if (!wasReasoningOpenRef.current && reasoningPageOpen && open) {
      reasoningBackRef.current?.focus();
    }
    wasReasoningOpenRef.current = reasoningPageOpen;
  }, [open, reasoningPageOpen]);

  const providerList = useMemo(
    () => (providers.length > 0 ? providers : [activeProvider]),
    [providers, activeProvider],
  );

  // Trigger display derived from active (committed) selection.
  const activeCatalog = providerCatalogs[activeProvider.id];
  const activeHealth =
    activeCatalog?.health ?? providerHealthById[activeProvider.id];
  const activeProfileSupported =
    activeProvider.supportedProfiles.includes(effectiveProfile);
  const activeReadiness = getProviderReadinessInfo(
    activeProvider,
    activeHealth,
    activeCatalog,
    activeProfileSupported,
  );
  const activeModels = getProviderDiscoveredModels(
    activeProvider,
    activeCatalog,
  );
  const activeModelOption =
    (selectedModel
      ? activeModels.find((m) => m.id === selectedModel)
      : null) ?? null;
  const activeEfforts = getProviderAvailableEfforts(
    activeProvider,
    activeCatalog,
    activeModelOption,
  );
  const activeEffortOption =
    (selectedEffort
      ? activeEfforts.find((e) => e.value === selectedEffort)
      : null) ?? null;

  const triggerModelParts: ModelLabelParts = activeModelOption
    ? cleanPickerModelLabel(activeModelOption.label, activeProvider.id)
    : selectedModel
      ? { base: selectedModel, tag: null }
      : { base: activeProvider.displayName, tag: null };

  const triggerTitleParts = [
    activeModelOption
      ? `${activeProvider.displayName}: ${activeModelOption.label}`
      : selectedModel
        ? `${activeProvider.displayName}: ${selectedModel}`
        : `${activeProvider.displayName} (Default)`,
  ];
  if (activeEffortOption) {
    triggerTitleParts.push(`${activeEffortOption.label} reasoning`);
  } else if (activeEfforts.length > 0) {
    triggerTitleParts.push("Default reasoning");
  }
  if (activeReadiness) {
    triggerTitleParts.push(activeReadiness.detail);
  }

  // Viewed provider inside the open popover (either active or previewed tab).
  const viewedProviderId =
    previewProviderId &&
    providerList.some((p) => p.id === previewProviderId)
      ? previewProviderId
      : activeProvider.id;
  const viewedProvider =
    providerList.find((p) => p.id === viewedProviderId) ?? activeProvider;
  const isPreviewing = viewedProvider.id !== activeProvider.id;

  useEffect(() => {
    if (open) onPreviewProvider?.(viewedProvider.id);
  }, [open, onPreviewProvider, viewedProvider.id]);

  const viewedCatalog = providerCatalogs[viewedProvider.id];
  const viewedHealth =
    viewedCatalog?.health ?? providerHealthById[viewedProvider.id];
  const viewedProfileSupported =
    viewedProvider.supportedProfiles.includes(effectiveProfile);
  const viewedReadiness = getProviderReadinessInfo(
    viewedProvider,
    viewedHealth,
    viewedCatalog,
    viewedProfileSupported,
  );

  const built = useMemo(
    () =>
      buildProviderModelRows({
        provider: viewedProvider,
        catalog: viewedCatalog,
        profileSupported: viewedProfileSupported,
        effectiveProfile,
      }),
    [viewedProvider, viewedCatalog, viewedProfileSupported, effectiveProfile],
  );

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const isSearching = trimmedQuery.length > 0;
  const showSearchInput = built.totalConcreteModels > MODEL_SEARCH_MIN_OPTIONS;

  const filteredRows = useMemo(() => {
    if (!isSearching) return built.rows;
    const tokens = trimmedQuery.split(/\s+/).filter(Boolean);
    return built.rows.filter((row) =>
      tokens.every((token) => row.searchText.includes(token)),
    );
  }, [built.rows, isSearching, trimmedQuery]);

  // Reasoning options for the currently viewed provider/model.
  const viewedTargetModelOption = isPreviewing
    ? built.rows[0]?.rawModel ?? null
    : activeModelOption ?? built.rows[0]?.rawModel ?? null;
  const viewedEfforts = getProviderAvailableEfforts(
    viewedProvider,
    viewedCatalog,
    viewedTargetModelOption,
  );
  const showReasoningFooter =
    viewedEfforts.length > 0 && viewedProfileSupported && built.hasReadyModel;
  const viewedSelectedEffort = isPreviewing ? null : selectedEffort;
  const viewedEffortLabel =
    (viewedSelectedEffort
      ? viewedEfforts.find((e) => e.value === viewedSelectedEffort)?.label
      : null) ?? "Default";

  useEffect(() => {
    if (open && showSearchInput && !reasoningPageOpen) {
      searchInputRef.current?.focus();
    }
  }, [open, showSearchInput, reasoningPageOpen, viewedProvider.id]);

  useEffect(() => {
    if (listRef.current) {
      listRef.current.scrollTop = 0;
    }
    setActiveIndex(-1);
  }, [viewedProvider.id, trimmedQuery]);

  function selectModelRow(row: PickerModelRow) {
    if (row.disabled) return;
    if (row.modelId === null) {
      onSelect({
        providerId: viewedProvider.id,
        model: null,
        effort: isPreviewing ? null : selectedEffort,
      });
      onOpenChange(false);
      return;
    }

    const modelSupportsCurrentEffort =
      !isPreviewing &&
      selectedEffort !== null &&
      row.rawModel?.supportsEffort !== false &&
      (!row.rawModel?.supportedReasoningEfforts ||
        row.rawModel.supportedReasoningEfforts.length === 0 ||
        row.rawModel.supportedReasoningEfforts.some(
          (e) => e.value === selectedEffort,
        ));

    onSelect({
      providerId: viewedProvider.id,
      model: row.modelId,
      effort: modelSupportsCurrentEffort ? selectedEffort : null,
    });
    onOpenChange(false);
  }

  function selectEffortValue(nextEffort: string | null) {
    if (isPreviewing) {
      onSelect({
        providerId: viewedProvider.id,
        model: null,
        effort: nextEffort,
      });
      setPreviewProviderId(null);
    } else {
      onSelect({ effort: nextEffort });
    }
    setReasoningPageOpen(false);
  }

  function handlePopoverKeyDown(ev: ReactKeyboardEvent<HTMLDivElement>) {
    if (ev.key === "Escape") {
      return;
    }

    if (reasoningPageOpen) {
      if (ev.key === "ArrowLeft") {
        ev.preventDefault();
        setReasoningPageOpen(false);
      }
      return;
    }

    if (ev.key === "ArrowDown" && filteredRows.length > 0) {
      ev.preventDefault();
      setActiveIndex((cur) =>
        cur < 0 || cur >= filteredRows.length - 1 ? 0 : cur + 1,
      );
      return;
    }
    if (ev.key === "ArrowUp" && filteredRows.length > 0) {
      ev.preventDefault();
      setActiveIndex((cur) =>
        cur <= 0 ? filteredRows.length - 1 : cur - 1,
      );
      return;
    }
    if (ev.key === "Enter" && activeIndex >= 0 && activeIndex < filteredRows.length) {
      const target = filteredRows[activeIndex];
      if (target && !target.disabled) {
        ev.preventDefault();
        selectModelRow(target);
      }
    }
  }

  // Group filtered rows while preserving order for BYOK sub-provider headers.
  const groupedSections = useMemo(() => {
    const sections: Array<{
      readonly heading: string | null;
      readonly items: Array<{ readonly row: PickerModelRow; readonly index: number }>;
    }> = [];

    for (let i = 0; i < filteredRows.length; i += 1) {
      const row = filteredRows[i]!;
      const heading = isSearching ? null : row.group;
      const last = sections[sections.length - 1];
      if (!last || last.heading !== heading) {
        sections.push({ heading, items: [{ row, index: i }] });
      } else {
        last.items.push({ row, index: i });
      }
    }
    return sections;
  }, [filteredRows, isSearching]);

  const showProviderTabs = providerList.length > 1;
  const showReadinessNotice =
    viewedReadiness !== null &&
    (viewedReadiness.tone === "danger" ||
      !viewedProfileSupported ||
      !built.hasReadyModel ||
      viewedHealth?.authenticated === false ||
      viewedHealth?.authStatus === "unauthenticated" ||
      viewedHealth?.authStatus === "expired");

  return (
    <>
      <button
        type="button"
        className="mp mp-unified"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label="Provider, model and reasoning"
        disabled={disabled}
        title={triggerTitleParts.join(" · ")}
        onClick={() => onOpenChange(!open)}
      >
        <span className="mp-trig-icon">
          <CockpitIcon name={providerIconName(activeProvider.id)} size={14} />
        </span>
        <span className="mp-trig-label">
          <span className="mp-trig-base">{triggerModelParts.base}</span>
          {triggerModelParts.tag && (
            <span className="mp-trig-muted">{triggerModelParts.tag}</span>
          )}
          {activeEffortOption && (
            <span className="mp-trig-muted">{activeEffortOption.label}</span>
          )}
        </span>
        {activeReadiness && (
          <span
            className={`mp-trig-badge ${activeReadiness.tone}`}
            title={activeReadiness.detail}
          >
            {activeReadiness.label}
          </span>
        )}
        <CockpitIcon name="chev" size={12} />
      </button>

      {open && (
        <div
          className="pop model-picker"
          role="dialog"
          aria-label="Select provider, model, and reasoning"
          onKeyDown={handlePopoverKeyDown}
        >
          {reasoningPageOpen && showReasoningFooter ? (
            <div className="mp-reasoning-page">
              <div className="mp-reasoning-head">
                <button
                  ref={reasoningBackRef}
                  type="button"
                  className="mp-back-btn"
                  aria-label="Back to models"
                  onClick={() => setReasoningPageOpen(false)}
                >
                  <CockpitIcon name="cl" size={13} />
                  <span>Reasoning</span>
                </button>
              </div>
              <div
                className="mp-list mp-reasoning-list"
                role="menu"
                aria-label="Reasoning effort"
              >
                <button
                  type="button"
                  className={`mp-row mp-effort-row${viewedSelectedEffort === null ? " selected" : ""}`}
                  role="menuitemradio"
                  aria-checked={viewedSelectedEffort === null}
                  onClick={() => selectEffortValue(null)}
                >
                  <span className="mp-effort-copy">
                    <span className="mp-row-base">Default</span>
                    <span className="mp-effort-desc">
                      Use model / provider default
                    </span>
                  </span>
                  <span
                    className={`mp-row-check${viewedSelectedEffort === null ? " on" : ""}`}
                  >
                    <CockpitIcon name="check" size={13} />
                  </span>
                </button>
                {viewedEfforts.map((opt) => {
                  const isSelected = viewedSelectedEffort === opt.value;
                  const description =
                    opt.description &&
                    opt.description.toLowerCase() !== opt.label.toLowerCase()
                      ? opt.description
                      : null;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      className={`mp-row mp-effort-row${isSelected ? " selected" : ""}`}
                      role="menuitemradio"
                      aria-checked={isSelected}
                      onClick={() => selectEffortValue(opt.value)}
                    >
                      <span className="mp-effort-copy">
                        <span className="mp-row-base">{opt.label}</span>
                        {description && (
                          <span className="mp-effort-desc">{description}</span>
                        )}
                      </span>
                      <span
                        className={`mp-row-check${isSelected ? " on" : ""}`}
                      >
                        <CockpitIcon name="check" size={13} />
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <>
              {showProviderTabs && (
                <div
                  className="mp-tabs"
                  role="tablist"
                  aria-label="Providers"
                >
                  {providerList.map((prov) => {
                    const isActiveTab = prov.id === viewedProvider.id;
                    const catalog = providerCatalogs[prov.id];
                    const health =
                      catalog?.health ?? providerHealthById[prov.id];
                    const supported =
                      prov.supportedProfiles.includes(effectiveProfile);
                    const info = getProviderReadinessInfo(
                      prov,
                      health,
                      catalog,
                      supported,
                    );
                    const showDot =
                      info !== null && info.label !== "Cached";
                    return (
                      <button
                        key={prov.id}
                        type="button"
                        role="tab"
                        aria-selected={isActiveTab}
                        aria-label={prov.displayName}
                        title={
                          info
                            ? `${prov.displayName} · ${info.label}`
                            : prov.displayName
                        }
                        className={`mp-tab${isActiveTab ? " on" : ""}`}
                        onMouseDown={(ev) => ev.preventDefault()}
                        onClick={() => {
                          setPreviewProviderId(
                            prov.id === activeProvider.id ? null : prov.id,
                          );
                          setSearchQuery("");
                          setReasoningPageOpen(false);
                        }}
                      >
                        <CockpitIcon
                          name={providerIconName(prov.id)}
                          size={15}
                        />
                        {showDot && (
                          <span
                            className={`mp-tab-dot ${info.tone}`}
                            aria-hidden="true"
                          />
                        )}
                      </button>
                    );
                  })}
                </div>
              )}

              {showSearchInput && (
                <div className="mp-search">
                  <span className="mp-search-icon" aria-hidden="true">
                    <CockpitIcon name="search" size={13} />
                  </span>
                  <input
                    ref={searchInputRef}
                    type="text"
                    className="mp-search-input"
                    placeholder="Search models"
                    aria-label="Search models"
                    value={searchQuery}
                    onChange={(ev) => {
                      setSearchQuery(ev.target.value);
                      setActiveIndex(-1);
                    }}
                  />
                </div>
              )}

              <div
                ref={listRef}
                className="mp-list"
                role="listbox"
                id={`${navId}-list`}
                aria-label={`${viewedProvider.displayName} models`}
              >
                <div className="mp-list-head">
                  <span className="mp-list-title">
                    {viewedProvider.displayName}
                  </span>
                  {viewedReadiness && (
                    <span className={`mp-status-tag ${viewedReadiness.tone}`}>
                      {viewedReadiness.label}
                    </span>
                  )}
                </div>

                {showReadinessNotice && viewedReadiness && (
                  <div className={`mp-notice ${viewedReadiness.tone}`}>
                    <span>{viewedReadiness.detail}</span>
                    {viewedReadiness.showSettingsLink && onOpenSettings && (
                      <button
                        type="button"
                        className="mp-notice-link"
                        onClick={() => {
                          onOpenChange(false);
                          onOpenSettings();
                        }}
                      >
                        Settings
                      </button>
                    )}
                  </div>
                )}

                {groupedSections.map((section) => (
                  <div key={section.heading ?? "__root__"}>
                    {section.heading && (
                      <div className="mp-subhead">{section.heading}</div>
                    )}
                    {section.items.map(({ row, index }) => {
                      const isSelected =
                        !isPreviewing &&
                        (row.modelId === null
                          ? selectedModel === null
                          : selectedModel === row.modelId);
                      const isHighlighted = index === activeIndex;
                      return (
                        <button
                          key={row.key}
                          type="button"
                          id={`${navId}-opt-${index}`}
                          role="option"
                          aria-selected={isSelected}
                          disabled={row.disabled}
                          title={row.title}
                          className={`mp-row${isHighlighted ? " active" : ""}${isSelected ? " selected" : ""}`}
                          onClick={() => selectModelRow(row)}
                        >
                          <span className="mp-row-label">
                            <span className="mp-row-base">{row.base}</span>
                            {row.tag && (
                              <span className="mp-row-tag">{row.tag}</span>
                            )}
                          </span>
                          <span className="mp-row-right">
                            {row.qualifier && (
                              <span className="mp-row-qual">
                                {row.qualifier}
                              </span>
                            )}
                            <span
                              className={`mp-row-check${isSelected ? " on" : ""}`}
                            >
                              <CockpitIcon name="check" size={13} />
                            </span>
                          </span>
                        </button>
                      );
                    })}
                  </div>
                ))}

                {isSearching && filteredRows.length === 0 && (
                  <div className="mp-empty">No models match your search</div>
                )}
              </div>

              {showReasoningFooter && (
                <div className="mp-footer">
                  <button
                    ref={reasoningTriggerRef}
                    type="button"
                    className="mp-reasoning-row"
                    aria-label={`Reasoning ${viewedEffortLabel}`}
                    onClick={() => setReasoningPageOpen(true)}
                    onKeyDown={(ev) => {
                      if (ev.key === "ArrowRight") {
                        ev.preventDefault();
                        setReasoningPageOpen(true);
                      }
                    }}
                  >
                    <span>Reasoning</span>
                    <span className="mp-reasoning-val">
                      {viewedEffortLabel}
                    </span>
                    <span className="mp-reasoning-chev">
                      <CockpitIcon name="cr" size={13} />
                    </span>
                  </button>
                </div>
              )}
            </>
          )}
        </div>
      )}
    </>
  );
}
