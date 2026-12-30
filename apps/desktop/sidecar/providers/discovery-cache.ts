import { catalogProviders, loadCatalog, saveCatalog } from "./catalog-snapshot.ts";
import type {
  DriverCapabilities,
  DriverHealth,
  ProviderDriver,
  ProviderModelDiscoveryEntry,
} from "./types.ts";

export const DEFAULT_LIVE_DISCOVERY_TTL_MS = 5 * 60 * 1000;
export const DEFAULT_FALLBACK_DISCOVERY_TTL_MS = 30 * 1000;
export const DEFAULT_DISCOVERY_TIMEOUT_MS = 8 * 1000;

export interface ProviderDiscoveryCacheOptions {
  readonly snapshotDir?: string;
  readonly overrides?: Readonly<Record<string, string>>;
  readonly liveTtlMs?: number;
  readonly fallbackTtlMs?: number;
  readonly defaultTimeoutMs?: number;
  readonly now?: () => number;
}

interface CacheSlot {
  readonly entry: ProviderModelDiscoveryEntry;
  readonly expiresAtMs: number;
}

export function mergeDiscoveryIntoCapabilities(
  caps: DriverCapabilities,
  entry: ProviderModelDiscoveryEntry | null | undefined,
): DriverCapabilities {
  if (!entry) return caps;
  const models = entry.models.length > 0 ? entry.models : (caps.models ?? []);
  const reasoningLevels =
    entry.reasoningLevels.length > 0
      ? entry.reasoningLevels
      : (caps.supportedReasoningEfforts ?? []);
  const supportsEffort =
    reasoningLevels.length > 0 ||
    models.some((m) => m.supportsEffort === true) ||
    Boolean(caps.supportsEffort);
  return {
    ...caps,
    models,
    defaultModel: entry.defaultModel ?? caps.defaultModel ?? null,
    supportedReasoningEfforts: reasoningLevels,
    defaultReasoningEffort:
      entry.defaultReasoningEffort ?? caps.defaultReasoningEffort ?? null,
    supportsEffort,
    discoverySource: entry.source,
  };
}

export class ProviderDiscoveryCache {
  readonly #snapshotDir: string | undefined;
  readonly #liveTtlMs: number;
  readonly #fallbackTtlMs: number;
  readonly #defaultTimeoutMs: number;
  readonly #now: () => number;
  readonly #cache = new Map<string, CacheSlot>();
  readonly #inFlight = new Map<string, Promise<ProviderModelDiscoveryEntry>>();
  readonly #epochs = new Map<string, number>();

  constructor(options: ProviderDiscoveryCacheOptions = {}) {
    this.#snapshotDir = options.snapshotDir;
    if (this.#snapshotDir) {
      for (const id of catalogProviders) {
        const entry = loadCatalog(this.#snapshotDir, id, options.overrides?.[id]);
        if (entry) this.#cache.set(id, { entry, expiresAtMs: 0 });
      }
    }
    this.#liveTtlMs = options.liveTtlMs ?? DEFAULT_LIVE_DISCOVERY_TTL_MS;
    this.#fallbackTtlMs =
      options.fallbackTtlMs ?? DEFAULT_FALLBACK_DISCOVERY_TTL_MS;
    this.#defaultTimeoutMs =
      options.defaultTimeoutMs ?? DEFAULT_DISCOVERY_TIMEOUT_MS;
    this.#now = options.now ?? (() => Date.now());
  }

  getCachedSync(providerId: string): ProviderModelDiscoveryEntry | null {
    const slot = this.#cache.get(providerId);
    if (!slot) return null;
    const now = this.#now();
    if (now < slot.expiresAtMs) {
      return slot.entry;
    }
    return {
      ...slot.entry,
      stale: true,
    };
  }

  getAllCachedSync(): Record<string, ProviderModelDiscoveryEntry> {
    const result: Record<string, ProviderModelDiscoveryEntry> = {};
    for (const providerId of this.#cache.keys()) {
      const entry = this.getCachedSync(providerId);
      if (entry) {
        result[providerId] = entry;
      }
    }
    return result;
  }

  invalidate(providerId?: string): void {
    if (providerId) {
      this.#cache.delete(providerId);
      this.#inFlight.delete(providerId);
      this.#epochs.set(providerId, (this.#epochs.get(providerId) ?? 0) + 1);
      return;
    }
    for (const id of new Set([
      ...this.#cache.keys(),
      ...this.#inFlight.keys(),
      ...this.#epochs.keys(),
    ])) {
      this.#epochs.set(id, (this.#epochs.get(id) ?? 0) + 1);
    }
    this.#cache.clear();
    this.#inFlight.clear();
  }

  async discoverDriver(
    driver: ProviderDriver,
    resolvedPath: string,
    overridePath?: string,
    options?: {
      readonly forceRefresh?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<ProviderModelDiscoveryEntry> {
    const providerId = driver.capabilities.id;
    const forceRefresh = options?.forceRefresh === true;

    const existingSlot = this.#cache.get(providerId);
    const previous = existingSlot?.entry;
    if (forceRefresh) {
      // Drop any in-flight request and bump the epoch so stale completions
      // cannot overwrite this refresh, while keeping the cached entry (marked
      // expired) until discovery finishes so overlapping forceRefresh calls
      // and sync reads never lose the last good catalog.
      if (existingSlot) {
        this.#cache.set(providerId, {
          entry: existingSlot.entry,
          expiresAtMs: 0,
        });
      }
      this.#inFlight.delete(providerId);
      this.#epochs.set(providerId, (this.#epochs.get(providerId) ?? 0) + 1);
    } else {
      if (existingSlot && this.#now() < existingSlot.expiresAtMs) {
        if (existingSlot.entry.source === "live") {
          return {
            ...existingSlot.entry,
            source: "cached",
            health: {
              ...existingSlot.entry.health,
              discoveryStatus: "cached",
            },
          };
        }
        return existingSlot.entry;
      }
      const existingPromise = this.#inFlight.get(providerId);
      if (existingPromise) {
        return existingPromise;
      }
    }

    const startEpoch = this.#epochs.get(providerId) ?? 0;
    const runPromise = this.#executeDiscovery(
      driver,
      resolvedPath,
      overridePath,
      options?.timeoutMs ?? this.#defaultTimeoutMs,
      options?.signal,
    ).then((entry) => {
      if ((this.#epochs.get(providerId) ?? 0) === startEpoch) {
        const ttl =
          entry.source === "fallback" ? this.#fallbackTtlMs : this.#liveTtlMs;
        if (this.#snapshotDir) {
          saveCatalog(this.#snapshotDir, entry);
          if (
            entry.source === "fallback" &&
            catalogProviders.some((id) => id === providerId) &&
            (previous?.source === "live" || previous?.source === "cached") &&
            previous.health.overridePath === entry.health.overridePath
          ) {
            const ready = entry.health.usable !== false;
            entry = {
              ...previous,
              models: previous.models.map((m) =>
                m.ready === ready && m.source === "cached"
                  ? m
                  : { ...m, ready, source: "cached" },
              ),
              source: "cached",
              stale: true,
              health: entry.health,
              error: entry.error,
            };
          }
        }
        this.#cache.set(providerId, {
          entry,
          expiresAtMs: this.#now() + ttl,
        });
        if (this.#inFlight.get(providerId) === runPromise) {
          this.#inFlight.delete(providerId);
        }
      }
      return entry;
    }).catch((err) => {
      if (this.#inFlight.get(providerId) === runPromise) {
        this.#inFlight.delete(providerId);
      }
      throw err;
    });

    this.#inFlight.set(providerId, runPromise);
    return runPromise;
  }

  async discoverAll(
    drivers: readonly ProviderDriver[],
    resolvedPath: string,
    overrides: Readonly<Record<string, string>> = {},
    options?: {
      readonly forceRefresh?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<Record<string, ProviderModelDiscoveryEntry>> {
    const entries = await Promise.all(
      drivers.map(async (driver) => {
        const id = driver.capabilities.id;
        const entry = await this.discoverDriver(
          driver,
          resolvedPath,
          overrides[id],
          options,
        );
        return [id, entry] as const;
      }),
    );
    return Object.fromEntries(entries);
  }

  async #executeDiscovery(
    driver: ProviderDriver,
    resolvedPath: string,
    overridePath: string | undefined,
    timeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<ProviderModelDiscoveryEntry> {
    const providerId = driver.capabilities.id;
    const discoveredAt = new Date(this.#now()).toISOString();

    if (typeof driver.discoverModels === "function") {
      try {
        const res = await driver.discoverModels(resolvedPath, overridePath, {
          timeoutMs,
          ...(signal ? { signal } : {}),
        });
        const health = {
          ...res.health,
          overridePath: overridePath ?? res.health.overridePath ?? null,
          discoveredAt: res.health.discoveredAt ?? discoveredAt,
          discoveryStatus:
            res.health.discoveryStatus ??
            (res.source === "live"
              ? "live"
              : res.source === "cached"
                ? "cached"
                : res.source === "fallback"
                  ? "fallback"
                  : "unavailable"),
          discoveryError: res.error ?? res.health.discoveryError ?? null,
        };
        return {
          providerId,
          models: res.models,
          defaultModel: res.defaultModel,
          reasoningLevels: res.reasoningLevels,
          defaultReasoningEffort: res.defaultReasoningEffort,
          source: res.source,
          discoveredAt,
          stale: false,
          error: res.error ?? null,
          health,
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        const fallbackModels = (driver.capabilities.models ?? []).map((m) => ({
          ...m,
          source: "fallback" as const,
        }));
        const fallbackHealth: DriverHealth = await driver
          .probe(resolvedPath, overridePath)
          .catch((): DriverHealth => ({
            available: false,
            version: null,
            binaryPath: null,
            errorCode: "PROTOCOL_ERROR",
            error: errMsg,
          }));
        return {
          providerId,
          models: fallbackModels,
          defaultModel:
            driver.capabilities.defaultModel ?? fallbackModels[0]?.id ?? null,
          reasoningLevels:
            driver.capabilities.supportedReasoningEfforts ?? [],
          defaultReasoningEffort:
            driver.capabilities.defaultReasoningEffort ?? null,
          source: "fallback",
          discoveredAt,
          stale: false,
          error: errMsg,
          health: {
            ...fallbackHealth,
            overridePath: overridePath ?? fallbackHealth.overridePath ?? null,
            discoveryStatus: "fallback",
            discoveredAt,
            discoveryError: errMsg,
          },
        };
      }
    }

    const rawHealth = await driver.probe(resolvedPath, overridePath);
    const models = (driver.capabilities.models ?? []).map((m) => ({
      ...m,
      source: m.source ?? ("static" as const),
    }));
    return {
      providerId,
      models,
      defaultModel: driver.capabilities.defaultModel ?? models[0]?.id ?? null,
      reasoningLevels: driver.capabilities.supportedReasoningEfforts ?? [],
      defaultReasoningEffort:
        driver.capabilities.defaultReasoningEffort ?? null,
      source: "static",
      discoveredAt,
      stale: false,
      error: null,
      health: {
        ...rawHealth,
        overridePath: overridePath ?? rawHealth.overridePath ?? null,
        discoveryStatus: rawHealth.discoveryStatus ?? "live",
        discoveredAt,
      },
    };
  }
}
