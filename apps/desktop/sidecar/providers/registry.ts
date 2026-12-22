import type { ProcessLedger } from "../process-ledger.ts";
import { ByokApiDriver, type ByokDriverOptions } from "./byok-driver.ts";
import {
  ClaudeCodeDriver,
  type ClaudeDriverOptions,
} from "./claude-driver.ts";
import { CodexDriver, type CodexDriverOptions } from "./codex-driver.ts";
import {
  ProviderDiscoveryCache,
  type ProviderDiscoveryCacheOptions,
  mergeDiscoveryIntoCapabilities,
} from "./discovery-cache.ts";
import { FakeDriver, type FakeDriverOptions } from "./fake-driver.ts";
import {
  GeminiAcpDriver,
  type GeminiAcpDriverOptions,
} from "./gemini-acp-driver.ts";
import type { SessionPool } from "./session-pool.ts";
import type {
  ByokProviderId,
  DriverCapabilities,
  DriverHealth,
  ProviderDriver,
  ProviderModelDiscoveryEntry,
} from "./types.ts";

export interface ProviderRegistryOptions {
  readonly includeFakeDriver?: boolean;
  readonly includeFake?: boolean;
  readonly appDataDir?: string;
  readonly fakeOptions?: FakeDriverOptions;
  readonly codexOptions?: CodexDriverOptions;
  readonly agyOptions?: Omit<GeminiAcpDriverOptions, "kind">;
  readonly geminiOptions?: Omit<GeminiAcpDriverOptions, "kind">;
  readonly claudeOptions?: ClaudeDriverOptions;
  readonly byokOptions?: ByokDriverOptions;
  readonly processLedger?: ProcessLedger;
  readonly sessionPool?: SessionPool;
  readonly discoveryCacheOptions?: ProviderDiscoveryCacheOptions;
  readonly extraDrivers?: readonly ProviderDriver[];
}

export class ProviderRegistry {
  readonly #drivers = new Map<string, ProviderDriver>();
  readonly #byokDriver: ByokApiDriver;
  readonly #discoveryCache: ProviderDiscoveryCache;

  constructor(options: ProviderRegistryOptions = {}) {
    this.#discoveryCache = new ProviderDiscoveryCache(
      options.discoveryCacheOptions,
    );
    const sharedDeps = {
      ...(options.processLedger ? { processLedger: options.processLedger } : {}),
      ...(options.sessionPool ? { sessionPool: options.sessionPool } : {}),
    };

    const codex = new CodexDriver({
      ...sharedDeps,
      ...options.codexOptions,
    });
    this.#drivers.set(codex.capabilities.id, codex);

    const agy = new GeminiAcpDriver({
      ...sharedDeps,
      ...options.agyOptions,
      kind: "agy",
    });
    this.#drivers.set(agy.capabilities.id, agy);

    const gemini = new GeminiAcpDriver({
      ...sharedDeps,
      ...options.geminiOptions,
      kind: "gemini",
    });
    this.#drivers.set(gemini.capabilities.id, gemini);

    const claude = new ClaudeCodeDriver({
      ...sharedDeps,
      ...(options.appDataDir ? { appDataDir: options.appDataDir } : {}),
      ...options.claudeOptions,
    });
    this.#drivers.set(claude.capabilities.id, claude);

    const byok = new ByokApiDriver({
      ...(options.sessionPool ? { sessionPool: options.sessionPool } : {}),
      ...options.byokOptions,
    });
    this.#byokDriver = byok;
    this.#drivers.set(byok.capabilities.id, byok);

    const fakeEnvEnabled =
      process.env["OWNEVERYTHING_PACKAGED"] !== "1" &&
      process.env["OWNEVERYTHING_ENABLE_FAKE_DRIVER"] === "1";
    const includeFake =
      options.includeFakeDriver ?? options.includeFake ?? fakeEnvEnabled;

    if (includeFake) {
      const fake = new FakeDriver(options.fakeOptions);
      this.#drivers.set(fake.capabilities.id, fake);
    }

    for (const driver of options.extraDrivers ?? []) {
      this.#drivers.set(driver.capabilities.id, driver);
    }
  }

  getDefaultProviderId(): string {
    if (this.#drivers.has("codex")) return "codex";
    if (this.#drivers.has("agy")) return "agy";
    for (const id of this.#drivers.keys()) {
      if (id !== "fake") return id;
    }
    return this.#drivers.keys().next().value ?? "codex";
  }

  registerDriver(driver: ProviderDriver): void {
    this.#drivers.set(driver.capabilities.id, driver);
  }

  getDriver(providerId: string): ProviderDriver | undefined {
    return this.#drivers.get(providerId);
  }

  getByokDriver(): ByokApiDriver {
    return this.#byokDriver;
  }

  setByokCredentials(
    creds: Partial<Record<ByokProviderId, string | null | undefined>>,
  ): void {
    this.#byokDriver.setCredentials(creds);
    this.#discoveryCache.invalidate("byok");
  }

  listDrivers(): ProviderDriver[] {
    return Array.from(this.#drivers.values());
  }

  getDriversMap(): Map<string, ProviderDriver> {
    return new Map(this.#drivers);
  }

  listCapabilities(): DriverCapabilities[] {
    return Array.from(this.#drivers.values()).map((d) =>
      mergeDiscoveryIntoCapabilities(
        d.capabilities,
        this.#discoveryCache.getCachedSync(d.capabilities.id),
      ),
    );
  }

  getCachedCatalogsSync(): Record<string, ProviderModelDiscoveryEntry> {
    return this.#discoveryCache.getAllCachedSync();
  }

  invalidateDiscoveryCache(providerId?: string): void {
    this.#discoveryCache.invalidate(providerId);
  }

  async discoverModels(
    resolvedPath: string,
    overrides: Readonly<Record<string, string>> = {},
    options?: {
      readonly providerId?: string;
      readonly forceRefresh?: boolean;
      readonly timeoutMs?: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<{
    readonly catalogs: Record<string, ProviderModelDiscoveryEntry>;
    readonly providers: DriverCapabilities[];
  }> {
    if (options?.providerId) {
      const driver = this.#drivers.get(options.providerId);
      if (!driver) {
        throw new Error(`Unknown provider driver: ${options.providerId}`);
      }
      const entry = await this.#discoveryCache.discoverDriver(
        driver,
        resolvedPath,
        overrides[options.providerId],
        options,
      );
      const allCached = this.#discoveryCache.getAllCachedSync();
      const catalogs = {
        ...allCached,
        [options.providerId]: entry,
      };
      return {
        catalogs,
        providers: this.listCapabilities(),
      };
    }

    const catalogs = await this.#discoveryCache.discoverAll(
      Array.from(this.#drivers.values()),
      resolvedPath,
      overrides,
      options,
    );
    return {
      catalogs,
      providers: this.listCapabilities(),
    };
  }

  async probeAll(
    resolvedPath: string,
    overrides: Readonly<Record<string, string>> = {},
  ): Promise<Record<string, DriverHealth>> {
    const entries = await Promise.all(
      Array.from(this.#drivers.entries()).map(async ([id, driver]) => {
        const health = await driver.probe(resolvedPath, overrides[id]);
        return [id, health] as const;
      }),
    );
    return Object.fromEntries(entries);
  }
}
