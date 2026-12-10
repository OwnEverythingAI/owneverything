import {
  IntegrationCatalogIndex,
  OpenIntegrationPackV2,
  type IntegrationCatalogEntry,
} from "../remote-plugins.ts";
import calcomRaw from "./packs/calcom.json" with { type: "json" };
import documensoRaw from "./packs/documenso.json" with { type: "json" };
import formbricksRaw from "./packs/formbricks.json" with { type: "json" };
import instantlyRaw from "./packs/instantly.json" with { type: "json" };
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
  documenso: "6f01e15e5802814776b0796f24ecfb7b0cbb45c56372051b3314746d676dbd29",
  calcom: "aa971dfad59069ff9d396b8be71baf11b5585fab068f8d0aca5bc97fe4993d0f",
  listmonk: "5a694b80c890c83b06808fdfbe9844b6516acec33a0a9b22bbc334a42014211f",
  posthog: "3ad58f0bf76c3c77e568de5ac9c48cf8bbc2075438e138a96b2528f6887e3566",
  formbricks: "546dcfd50d2a6f7e787db1a63675cd3d73e1275d19d29c0b2b2abe97a5639ced",
  n8n: "0824f9ca037fab041864ee7b9c0b3127ad87efc592c4160c0dddce361fb432b9",
  umami: "3a429dbdd77cdbaa54a3b68eac4f1462b1afa31262c02dfe21fd6f97b0b19d14",
  instantly: "1c92ebb060e1343f61214d9ca79dc0793677049518c52d72e25926beed52768b",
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
  ["instantly", instantlyRaw],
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
