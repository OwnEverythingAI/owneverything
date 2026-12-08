import {
  IntegrationCatalogIndex,
  OpenIntegrationPackV2,
  type IntegrationCatalogEntry,
} from "../remote-plugins.ts";
import calcomRaw from "./packs/calcom.json" with { type: "json" };
import documensoRaw from "./packs/documenso.json" with { type: "json" };
import formbricksRaw from "./packs/formbricks.json" with { type: "json" };
import listmonkRaw from "./packs/listmonk.json" with { type: "json" };
import n8nRaw from "./packs/n8n.json" with { type: "json" };
import posthogRaw from "./packs/posthog.json" with { type: "json" };
import umamiRaw from "./packs/umami.json" with { type: "json" };

const DEFAULT_CATALOG_BASE_URL = "https://integrations.owneverything.org/packs";

/**
 * Precomputed SHA-256 hex digests of each pack's canonical `JSON.stringify`
 * serialization. Verified byte-for-byte in `catalog.test.ts` so this module
 * stays 100% browser-safe with zero `node:*` imports.
 */
const BUNDLED_PACK_SHA256 = {
  documenso: "ed696d9e01685f502d090073bf6fd2aa8a8e6d04d3bd2f80df0a55fba127afd6",
  calcom: "d41624a897b2ade7c20c6b72a7c8b49e38c2ed94518e918c704d58984b4a27ae",
  listmonk: "cae3b83e90b090bb1e2946508f0f176754cc92e589cecdaaa187cd29f6cef184",
  posthog: "3ad58f0bf76c3c77e568de5ac9c48cf8bbc2075438e138a96b2528f6887e3566",
  formbricks: "467476837da658471826552f37af9b25b5b08bbe0e1bd7ba897587fd13a11086",
  n8n: "0824f9ca037fab041864ee7b9c0b3127ad87efc592c4160c0dddce361fb432b9",
  umami: "3a429dbdd77cdbaa54a3b68eac4f1462b1afa31262c02dfe21fd6f97b0b19d14",
} as const;

type BundledPackId = keyof typeof BUNDLED_PACK_SHA256;

const RAW_PACK_ENTRIES: readonly (readonly [BundledPackId, unknown])[] = [
  ["documenso", documensoRaw],
  ["calcom", calcomRaw],
  ["listmonk", listmonkRaw],
  ["posthog", posthogRaw],
  ["formbricks", formbricksRaw],
  ["n8n", n8nRaw],
  ["umami", umamiRaw],
];

const parsedPacks: Record<string, OpenIntegrationPackV2> = {};
const canonicalPackJson: Record<string, string> = {};
const catalogEntries: IntegrationCatalogEntry[] = [];

for (const [id, raw] of RAW_PACK_ENTRIES) {
  const pack = OpenIntegrationPackV2.parse(raw);
  parsedPacks[id] = pack;
  canonicalPackJson[id] = JSON.stringify(raw);
  catalogEntries.push({
    id: pack.id,
    name: pack.name,
    version: pack.version,
    schemaVersion: pack.schemaVersion,
    description: pack.description,
    category: pack.category ?? "extensions",
    sha256: BUNDLED_PACK_SHA256[id],
    manifestUrl: `${DEFAULT_CATALOG_BASE_URL}/${pack.id}.json`,
    trustTier: pack.trustTier ?? "curated",
    ...(pack.ssoSupport !== undefined ? { ssoSupport: pack.ssoSupport } : {}),
    hasDeployBlueprint: pack.deploy !== undefined,
  });
}

/** Curated Stage 1 Open Integration Packs bundled for offline/air-gapped installs. */
export const BUNDLED_INTEGRATION_PACKS: Readonly<
  Record<string, OpenIntegrationPackV2>
> = Object.freeze(parsedPacks);

/** Canonical `JSON.stringify` serialization for each bundled pack matching `sha256`. */
export const BUNDLED_INTEGRATION_PACK_JSON: Readonly<Record<string, string>> =
  Object.freeze(canonicalPackJson);

/** Bundled offline fallback snapshot of `IntegrationCatalogIndex` (ADR 0070). */
export const BUNDLED_INTEGRATION_CATALOG: IntegrationCatalogIndex =
  IntegrationCatalogIndex.parse({
    schemaVersion: 1,
    generatedAt: "2026-12-08T00:00:00.000Z",
    entries: catalogEntries,
  });

/** Returns a bundled curated `OpenIntegrationPackV2` by slug, or `null` if unknown. */
export function getBundledIntegrationPack(
  id: string,
): OpenIntegrationPackV2 | null {
  if (!Object.hasOwn(BUNDLED_INTEGRATION_PACKS, id)) {
    return null;
  }
  return BUNDLED_INTEGRATION_PACKS[id] ?? null;
}
