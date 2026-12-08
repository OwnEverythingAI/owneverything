import { createHash } from "node:crypto";
import {
  BUNDLED_INTEGRATION_CATALOG,
  BUNDLED_INTEGRATION_PACK_JSON,
  ExternalAppManifest,
  IntegrationCatalogIndex,
  effectiveHttpToolRiskTier,
  getBundledIntegrationPack,
  isIntegrationPackV2,
  resolveExternalAppBaseUrl,
  type ActionRiskTier,
  type ExternalHttpMethod,
  type ExternalToolDefaultApproval,
  type IntegrationCatalogEntry,
} from "@owneverything/contracts";
import {
  safeOutboundFetch,
  scrubSecrets,
  type OutboundUrlOptions,
} from "@owneverything/core";

export const INTEGRATIONS_CATALOG_URL_ENV =
  "OWNEVERYTHING_INTEGRATIONS_CATALOG_URL";
export const MAX_CATALOG_INDEX_BYTES = 256 * 1024;
export const MAX_PACK_MANIFEST_BYTES = 64 * 1024;
export const CATALOG_FETCH_TIMEOUT_MS = 8_000;

export interface LoadIntegrationCatalogOptions {
  /** Overrides `OWNEVERYTHING_INTEGRATIONS_CATALOG_URL` when provided. */
  catalogUrl?: string | null;
  fetcher?: typeof fetch;
  resolveDns?: OutboundUrlOptions["resolveDns"];
  allowHttp?: boolean;
  allowLoopbackHttp?: boolean;
  timeoutMs?: number;
}

export interface LoadedIntegrationCatalog {
  source: "remote" | "bundled";
  catalog: IntegrationCatalogIndex;
  fallbackReason?: string;
}

export interface LoadCatalogPackManifestOptions {
  /** When `"bundled"`, loads directly from bundled packs instead of fetching over HTTP. */
  source?: "remote" | "bundled";
  fetcher?: typeof fetch;
  resolveDns?: OutboundUrlOptions["resolveDns"];
  allowHttp?: boolean;
  allowLoopbackHttp?: boolean;
  timeoutMs?: number;
}

export interface ExternalAppManifestDiffToolAddition {
  name: string;
  method: ExternalHttpMethod;
  riskTier: ActionRiskTier;
  defaultApproval: ExternalToolDefaultApproval;
}

export interface ExternalAppManifestDiffToolChange {
  name: string;
  fromRisk: ActionRiskTier;
  toRisk: ActionRiskTier;
}

export interface ExternalAppManifestDiff {
  versionChanged: { from: string; to: string } | null;
  baseUrlChanged: { from: string | null; to: string | null } | null;
  addedTools: ExternalAppManifestDiffToolAddition[];
  removedTools: string[];
  changedTools: ExternalAppManifestDiffToolChange[];
  addedWebhooks: string[];
  removedWebhooks: string[];
  addedActions: string[];
  removedActions: string[];
  hasChanges: boolean;
}

function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}

async function readBoundedBuffer(
  response: Response,
  maxBytes: number,
  label: string,
): Promise<Buffer> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes`);
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes`);
    }
    return buf;
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    reader.releaseLock();
  }
}

/**
 * Loads the curated Open Integration Pack catalog index.
 *
 * When `OWNEVERYTHING_INTEGRATIONS_CATALOG_URL` (or `options.catalogUrl`) is set,
 * fetches `catalog-index.json` with strict SSRF protection, `redirect: "error"`,
 * a 256 KiB size cap, and an 8-second timeout. On missing URL, network failure,
 * invalid JSON, or schema validation failure, falls back automatically to the
 * pinned `BUNDLED_INTEGRATION_CATALOG` snapshot for offline/air-gapped installs.
 */
export async function loadIntegrationCatalog(
  options: LoadIntegrationCatalogOptions = {},
): Promise<LoadedIntegrationCatalog> {
  const configuredUrl =
    options.catalogUrl !== undefined
      ? options.catalogUrl
      : process.env[INTEGRATIONS_CATALOG_URL_ENV];
  const url = configuredUrl?.trim() || null;

  if (!url) {
    return {
      source: "bundled",
      catalog: BUNDLED_INTEGRATION_CATALOG,
    };
  }

  try {
    const response = await safeOutboundFetch(
      url,
      {
        method: "GET",
        headers: { accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(
          options.timeoutMs ?? CATALOG_FETCH_TIMEOUT_MS,
        ),
      },
      {
        allowLoopbackHttp: options.allowLoopbackHttp ?? false,
        allowPrivateNetwork: false,
        allowHttp: options.allowHttp ?? true,
        useEnvAllowedPrivateHosts: false,
        ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
        ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      },
    );

    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Catalog index responded with HTTP ${response.status}`);
    }

    const buf = await readBoundedBuffer(
      response,
      MAX_CATALOG_INDEX_BYTES,
      "Catalog index response",
    );
    const rawJson: unknown = JSON.parse(buf.toString("utf8"));
    const catalog = IntegrationCatalogIndex.parse(rawJson);

    return {
      source: "remote",
      catalog,
    };
  } catch (error) {
    return {
      source: "bundled",
      catalog: BUNDLED_INTEGRATION_CATALOG,
      fallbackReason: scrubSecrets(
        error instanceof Error
          ? error.message
          : "Failed to load remote integration catalog",
      ),
    };
  }
}

/**
 * Loads and SHA-256-verifies an integration pack manifest referenced by a
 * catalog index entry. Rejects with an error if the manifest digest does not
 * match `entry.sha256` or fails `ExternalAppManifest` validation.
 */
export async function loadCatalogPackManifest(
  entry: Pick<IntegrationCatalogEntry, "id" | "sha256" | "manifestUrl">,
  options: LoadCatalogPackManifestOptions = {},
): Promise<ExternalAppManifest> {
  const expectedSha = entry.sha256.trim().toLowerCase();
  if (!/^[a-f0-9]{64}$/.test(expectedSha)) {
    throw new Error(
      `Catalog entry "${entry.id}" has an invalid SHA-256 digest`,
    );
  }

  const useBundled =
    options.source === "bundled" || entry.manifestUrl.startsWith("bundled://");

  if (useBundled) {
    const bundled = getBundledIntegrationPack(entry.id);
    const canonicalJson = Object.hasOwn(BUNDLED_INTEGRATION_PACK_JSON, entry.id)
      ? BUNDLED_INTEGRATION_PACK_JSON[entry.id]
      : undefined;
    if (!bundled || !canonicalJson) {
      throw new Error(`Bundled integration pack "${entry.id}" was not found`);
    }
    const actualSha = sha256Hex(canonicalJson);
    if (actualSha !== expectedSha) {
      throw new Error(
        `SHA-256 mismatch for bundled integration pack "${entry.id}"`,
      );
    }
    return ExternalAppManifest.parse(JSON.parse(canonicalJson));
  }

  if (
    !entry.manifestUrl.startsWith("https://") &&
    !entry.manifestUrl.startsWith("http://")
  ) {
    throw new Error(
      `Unsupported manifest URL protocol for integration pack "${entry.id}"`,
    );
  }

  const response = await safeOutboundFetch(
    entry.manifestUrl,
    {
      method: "GET",
      headers: { accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(
        options.timeoutMs ?? CATALOG_FETCH_TIMEOUT_MS,
      ),
    },
    {
      allowLoopbackHttp: options.allowLoopbackHttp ?? false,
      allowPrivateNetwork: false,
      allowHttp: options.allowHttp ?? true,
      useEnvAllowedPrivateHosts: false,
      ...(options.resolveDns ? { resolveDns: options.resolveDns } : {}),
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    },
  );

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new Error(
      `Pack manifest for "${entry.id}" responded with HTTP ${response.status}`,
    );
  }

  const buf = await readBoundedBuffer(
    response,
    MAX_PACK_MANIFEST_BYTES,
    `Pack manifest for "${entry.id}"`,
  );
  const rawSha = sha256Hex(buf);

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(buf.toString("utf8"));
  } catch {
    throw new Error(`Pack manifest for "${entry.id}" is not valid JSON`);
  }

  const canonicalSha = sha256Hex(JSON.stringify(rawJson));
  if (rawSha !== expectedSha && canonicalSha !== expectedSha) {
    throw new Error(
      `SHA-256 mismatch for integration pack "${entry.id}": manifest integrity check failed`,
    );
  }

  const manifest = ExternalAppManifest.parse(rawJson);
  if (manifest.id !== entry.id) {
    throw new Error(
      `Manifest id "${manifest.id}" does not match catalog entry "${entry.id}"`,
    );
  }
  return manifest;
}

function extractInboundWebhookSlugs(manifest: ExternalAppManifest): string[] {
  if (!isIntegrationPackV2(manifest)) return [];
  const slugs: string[] = [];
  for (const webhook of manifest.inbound?.webhooks ?? []) {
    for (const event of webhook.events) {
      slugs.push(event.eventSlug);
    }
  }
  return slugs;
}

/**
 * Pure structural diff between an installed `ExternalAppManifest` snapshot and
 * an upstream candidate manifest, powering opt-in update review in `/catalog`.
 */
export function diffExternalAppManifests(
  installed: ExternalAppManifest,
  candidate: ExternalAppManifest,
): ExternalAppManifestDiff {
  const versionChanged =
    installed.version !== candidate.version
      ? { from: installed.version, to: candidate.version }
      : null;

  const installedBaseUrl = resolveExternalAppBaseUrl(installed);
  const candidateBaseUrl = resolveExternalAppBaseUrl(candidate);
  const baseUrlChanged =
    installedBaseUrl !== candidateBaseUrl
      ? { from: installedBaseUrl, to: candidateBaseUrl }
      : null;

  const installedTools = isIntegrationPackV2(installed)
    ? (installed.outbound?.httpTools ?? [])
    : [];
  const candidateTools = isIntegrationPackV2(candidate)
    ? (candidate.outbound?.httpTools ?? [])
    : [];
  const installedTrust = isIntegrationPackV2(installed)
    ? installed.trustTier
    : undefined;
  const candidateTrust = isIntegrationPackV2(candidate)
    ? candidate.trustTier
    : undefined;

  const installedToolMap = new Map(
    installedTools.map((tool) => [
      tool.name,
      effectiveHttpToolRiskTier(tool, installedTrust),
    ]),
  );
  const candidateToolNames = new Set(candidateTools.map((tool) => tool.name));

  const addedTools: ExternalAppManifestDiffToolAddition[] = [];
  const changedTools: ExternalAppManifestDiffToolChange[] = [];
  for (const tool of candidateTools) {
    const toRisk = effectiveHttpToolRiskTier(tool, candidateTrust);
    const fromRisk = installedToolMap.get(tool.name);
    if (fromRisk === undefined) {
      addedTools.push({
        name: tool.name,
        method: tool.request.method,
        riskTier: toRisk,
        defaultApproval: tool.defaultApproval ?? "auto",
      });
    } else if (fromRisk !== toRisk) {
      changedTools.push({
        name: tool.name,
        fromRisk,
        toRisk,
      });
    }
  }

  const removedTools = installedTools
    .filter((tool) => !candidateToolNames.has(tool.name))
    .map((tool) => tool.name);

  const installedWebhooks = extractInboundWebhookSlugs(installed);
  const candidateWebhooks = extractInboundWebhookSlugs(candidate);
  const installedWebhookSet = new Set(installedWebhooks);
  const candidateWebhookSet = new Set(candidateWebhooks);
  const addedWebhooks = candidateWebhooks.filter(
    (slug) => !installedWebhookSet.has(slug),
  );
  const removedWebhooks = installedWebhooks.filter(
    (slug) => !candidateWebhookSet.has(slug),
  );

  const installedActionSet = new Set(installed.requestedActions);
  const candidateActionSet = new Set(candidate.requestedActions);
  const addedActions = candidate.requestedActions.filter(
    (action) => !installedActionSet.has(action),
  );
  const removedActions = installed.requestedActions.filter(
    (action) => !candidateActionSet.has(action),
  );

  const hasChanges = Boolean(
    versionChanged ||
      baseUrlChanged ||
      addedTools.length > 0 ||
      removedTools.length > 0 ||
      changedTools.length > 0 ||
      addedWebhooks.length > 0 ||
      removedWebhooks.length > 0 ||
      addedActions.length > 0 ||
      removedActions.length > 0,
  );

  return {
    versionChanged,
    baseUrlChanged,
    addedTools,
    removedTools,
    changedTools,
    addedWebhooks,
    removedWebhooks,
    addedActions,
    removedActions,
    hasChanges,
  };
}
