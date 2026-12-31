import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ProviderDiscoveryCache } from "./discovery-cache.ts";
import { FakeDriver } from "./fake-driver.ts";
import { ProviderRegistry } from "./registry.ts";

describe("ProviderDiscoveryCache & ProviderRegistry discovery integration", () => {
  it("restores CLI catalogs as stale and keeps the last good list through a failed refresh", async (t) => {
    const snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), "oe-models-"));
    t.after(() => fs.rmSync(snapshotDir, { recursive: true, force: true }));
    let calls = 0;
    const driver = new FakeDriver({
      id: "agy",
      discoverModelsHook: async () => {
        calls++;
        if (calls === 2) throw new Error("offline");
        return {
          health: { available: true, version: null, binaryPath: null, authMessage: "private" },
          models: [{ id: "neon", provider: "agy", label: "Neon", ready: true }],
          defaultModel: "neon",
          defaultReasoningEffort: null,
          reasoningLevels: [],
          source: "live",
        };
      },
    });
    await new ProviderDiscoveryCache({ snapshotDir }).discoverDriver(driver, "");
    const file = path.join(snapshotDir, fs.readdirSync(snapshotDir)[0]!);
    assert.ok(!fs.readFileSync(file, "utf8").includes("private"));
    const cache = new ProviderDiscoveryCache({ snapshotDir });
    assert.equal(cache.getCachedSync("agy")?.stale, true);
    assert.equal(cache.getCachedSync("agy")?.source, "cached");
    assert.equal(new ProviderDiscoveryCache({
      snapshotDir, overrides: { agy: "/other" },
    }).getCachedSync("agy"), null);
    const failed = await cache.discoverDriver(driver, "");
    assert.equal(calls, 2);
    assert.equal(failed.models[0]?.id, "neon");
    assert.equal(failed.error, "offline");
    assert.equal(failed.stale, true);
    assert.equal((await cache.discoverDriver(driver, "", undefined, { forceRefresh: true })).source, "live");
    fs.writeFileSync(file, "{");
    assert.equal(new ProviderDiscoveryCache({ snapshotDir }).getCachedSync("agy"), null);
  });

  it("keeps the last good catalog across overlapping forceRefresh failures and aligns model readiness with health.usable", async (t) => {
    const snapshotDir = fs.mkdtempSync(path.join(os.tmpdir(), "oe-models-overlap-"));
    t.after(() => fs.rmSync(snapshotDir, { recursive: true, force: true }));
    let calls = 0;
    let releaseSecond!: () => void;
    const secondGate = new Promise<void>((resolve) => {
      releaseSecond = resolve;
    });
    const driver = new FakeDriver({
      id: "agy",
      discoverModelsHook: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            health: { available: true, version: "1.6.2", binaryPath: "/usr/bin/agy", usable: true },
            models: [{ id: "neon", provider: "agy", label: "Neon", ready: true, source: "live" }],
            defaultModel: "neon",
            defaultReasoningEffort: null,
            reasoningLevels: [],
            source: "live",
          };
        }
        if (calls === 2) {
          await secondGate;
        }
        return {
          health: {
            available: true,
            version: "1.6.2",
            binaryPath: "/usr/bin/agy",
            authenticated: false,
            usable: false,
            authStatus: "unauthenticated",
            discoveryStatus: "fallback",
          },
          models: [{ id: "fallback-only", provider: "agy", label: "Fallback", ready: false, source: "fallback" }],
          defaultModel: "fallback-only",
          defaultReasoningEffort: null,
          reasoningLevels: [],
          source: "fallback",
          error: "sign in required",
        };
      },
    });

    const cache = new ProviderDiscoveryCache({ snapshotDir });
    const initial = await cache.discoverDriver(driver, "");
    assert.equal(initial.models[0]?.id, "neon");

    // Start one forceRefresh, verify sync cache stays available (as stale), then start an overlapping forceRefresh
    const refresh1 = cache.discoverDriver(driver, "", undefined, { forceRefresh: true });
    assert.equal(cache.getCachedSync("agy")?.models[0]?.id, "neon");
    assert.equal(cache.getCachedSync("agy")?.stale, true);

    const refresh2 = cache.discoverDriver(driver, "", undefined, { forceRefresh: true });
    releaseSecond();
    const [, secondResult] = await Promise.all([refresh1, refresh2]);

    assert.equal(secondResult.source, "cached");
    assert.equal(secondResult.stale, true);
    assert.equal(secondResult.models[0]?.id, "neon");
    assert.equal(secondResult.models[0]?.ready, false);
    assert.equal(secondResult.models[0]?.source, "cached");
    assert.equal(secondResult.health.usable, false);
    assert.equal(secondResult.error, "sign in required");
    assert.equal(cache.getCachedSync("agy")?.models[0]?.id, "neon");
  });

  it("deduplicates concurrent in-flight discoveries, enforces live/fallback TTLs, and protects against mid-flight invalidation races", async () => {
    let nowMs = 1_000_000;
    let discoverCalls = 0;
    let returnSource: "live" | "fallback" = "live";
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const driver = new FakeDriver({
      id: "fake-cache",
      discoverModelsHook: async () => {
        discoverCalls += 1;
        if (discoverCalls === 1) {
          await firstGate;
        }
        const ok = returnSource === "live";
        return {
          health: {
            available: true,
            version: "1.0.0",
            binaryPath: "/usr/bin/fake",
            installed: true,
            protocolCompatible: true,
            authenticated: ok,
            usable: ok,
            authStatus: ok ? "authenticated" : "unauthenticated",
            discoveryStatus: returnSource,
          },
          models: [
            {
              id: `model-call-${discoverCalls}`,
              provider: "fake-cache",
              label: `Model Call ${discoverCalls}`,
              ready: ok,
              isDefault: true,
              source: returnSource,
            },
          ],
          defaultModel: `model-call-${discoverCalls}`,
          reasoningLevels: [
            { value: "low", label: "Low" },
            { value: "high", label: "High", isDefault: true },
          ],
          defaultReasoningEffort: "high",
          source: returnSource,
          error: ok ? null : "temporary auth error",
        };
      },
    });

    const cache = new ProviderDiscoveryCache({
      liveTtlMs: 300_000,
      fallbackTtlMs: 30_000,
      now: () => nowMs,
    });

    // Concurrent calls share a single in-flight probe
    const p1 = cache.discoverDriver(driver, "/usr/bin");
    const p2 = cache.discoverDriver(driver, "/usr/bin");
    assert.equal(discoverCalls, 1);
    releaseFirst();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.models[0]!.id, "model-call-1");
    assert.equal(r2.models[0]!.id, "model-call-1");
    assert.equal(r1.source, "live");

    // Second call within 5m live TTL uses cached slot and marks discoveryStatus="cached"
    nowMs += 60_000;
    const cachedHit = await cache.discoverDriver(driver, "/usr/bin");
    assert.equal(discoverCalls, 1);
    assert.equal(cachedHit.source, "cached");
    assert.equal(cachedHit.health.discoveryStatus, "cached");
    assert.equal(cache.getCachedSync("fake-cache")?.stale, false);

    // Expiring past 5m live TTL marks sync cache stale and triggers fresh discovery
    nowMs += 250_000;
    assert.equal(cache.getCachedSync("fake-cache")?.stale, true);
    returnSource = "fallback";
    const r3 = await cache.discoverDriver(driver, "/usr/bin");
    assert.equal(discoverCalls, 2);
    assert.equal(r3.source, "fallback");

    // Fallback entry expires after 30s (much shorter than 5m)
    nowMs += 31_000;
    returnSource = "live";
    const r4 = await cache.discoverDriver(driver, "/usr/bin");
    assert.equal(discoverCalls, 3);
    assert.equal(r4.source, "live");

    // forceRefresh invalidates cache and re-discovers immediately
    const r5 = await cache.discoverDriver(driver, "/usr/bin", undefined, {
      forceRefresh: true,
    });
    assert.equal(discoverCalls, 4);
    assert.equal(r5.models[0]!.id, "model-call-4");
  });

  it("wires ProviderRegistry.listCapabilities non-blockingly and invalidates BYOK cache on setByokCredentials", async () => {
    let customCalls = 0;
    const extraDriver = new FakeDriver({
      id: "extra-custom",
      discoverModelsHook: async () => {
        customCalls += 1;
        return {
          health: {
            available: true,
            version: "2.0.0",
            binaryPath: "/usr/bin/extra",
            installed: true,
            protocolCompatible: true,
            authenticated: true,
            usable: true,
            authStatus: "authenticated",
            discoveryStatus: "live",
          },
          models: [
            {
              id: "extra-live-model",
              provider: "extra-custom",
              label: "Extra Live",
              ready: true,
              isDefault: true,
              supportsEffort: true,
              supportedReasoningEfforts: [{ value: "high", label: "High" }],
              defaultReasoningEffort: "high",
              source: "live",
            },
          ],
          defaultModel: "extra-live-model",
          reasoningLevels: [{ value: "high", label: "High" }],
          defaultReasoningEffort: "high",
          source: "live",
        };
      },
    });

    const registry = new ProviderRegistry({
      extraDrivers: [extraDriver],
    });

    // listCapabilities() must NOT trigger discovery
    const beforeCaps = registry.listCapabilities();
    assert.equal(customCalls, 0);
    const beforeExtra = beforeCaps.find((c) => c.id === "extra-custom")!;
    assert.equal(beforeExtra.discoverySource, "static");

    const discovered = await registry.discoverModels("/usr/bin", {}, {
      providerId: "extra-custom",
    });
    assert.equal(customCalls, 1);
    assert.equal(
      discovered.catalogs["extra-custom"]?.models[0]?.id,
      "extra-live-model",
    );

    const afterCaps = registry.listCapabilities();
    const afterExtra = afterCaps.find((c) => c.id === "extra-custom")!;
    assert.equal(afterExtra.defaultModel, "extra-live-model");
    assert.equal(afterExtra.discoverySource, "live");
    assert.equal(afterExtra.models?.[0]?.id, "extra-live-model");

    // Cache BYOK then update credentials -> invalidated and refreshed
    const byok1 = await registry.discoverModels("/usr/bin", {}, {
      providerId: "byok",
    });
    assert.equal(byok1.catalogs["byok"]?.health.authenticated, false);
    registry.setByokCredentials({ anthropic: "sk-ant-test-key" });
    assert.equal(registry.getCachedCatalogsSync()["byok"], undefined);
    const byok2 = await registry.discoverModels("/usr/bin", {}, {
      providerId: "byok",
    });
    assert.equal(byok2.catalogs["byok"]?.health.authenticated, true);
    assert.equal(byok2.catalogs["byok"]?.models[0]?.ready, true);
  });
});
