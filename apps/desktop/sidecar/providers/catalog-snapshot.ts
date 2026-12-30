import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { ProviderModelDiscoveryEntry } from "./types.ts";

export const catalogProviders = ["codex", "claude", "agy", "gemini"] as const;

const effort = z.object({
  value: z.string(),
  label: z.string(),
  isDefault: z.boolean().default(false),
});

const snapshot = z.object({
  providerId: z.enum(catalogProviders),
  overridePath: z.string().nullable(),
  discoveredAt: z.iso.datetime(),
  defaultModel: z.string().nullable(),
  defaultReasoningEffort: z.string().nullable(),
  reasoningLevels: z.array(effort),
  models: z.array(z.object({
    id: z.string().min(1),
    provider: z.string(),
    label: z.string(),
    isDefault: z.boolean().default(false),
    supportsEffort: z.boolean().default(false),
    supportedReasoningEfforts: z.array(effort).default([]),
    defaultReasoningEffort: z.string().nullable().default(null),
  })).min(1),
});

function snapshotPath(dir: string, id: string): string {
  return path.join(dir, `models-v1-${id}.json`);
}

export function loadCatalog(
  dir: string,
  id: typeof catalogProviders[number],
  overridePath?: string,
): ProviderModelDiscoveryEntry | null {
  try {
    const data = snapshot.parse(JSON.parse(fs.readFileSync(snapshotPath(dir, id), "utf8")));
    if (data.providerId !== id || data.overridePath !== (overridePath ?? null)) return null;
    return {
      ...data,
      models: data.models.map((m) => ({ ...m, ready: true, source: "cached" })),
      source: "cached",
      stale: true,
      error: null,
      health: {
        available: true,
        version: null,
        binaryPath: null,
        overridePath: data.overridePath,
        discoveryStatus: "cached",
        discoveredAt: data.discoveredAt,
      },
    };
  } catch {
    return null;
  }
}

// Persist display data only. Never restore authentication, errors or CLI output.
export function saveCatalog(dir: string, entry: ProviderModelDiscoveryEntry): void {
  if (entry.source !== "live" || entry.health.usable === false) return;
  const data = snapshot.safeParse({ ...entry, overridePath: entry.health.overridePath ?? null });
  if (!data.success) return;
  const target = snapshotPath(dir, data.data.providerId);
  const temp = target + "." + randomUUID();
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(temp, JSON.stringify(data.data), { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, target);
  } catch {
    // Persistence is best effort. A read-only cache must not break live discovery.
    try { fs.unlinkSync(temp); } catch { /* No temporary file. */ }
  }
}
