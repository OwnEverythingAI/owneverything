import { z } from "zod";
import {
  APP_CATALOG,
  ActionRiskTier,
  AppCategory,
  BUNDLED_INTEGRATION_CATALOG,
  ExternalAppCapability,
  ExternalAppManifest,
  ExternalHttpMethod,
  ExternalToolDefaultApproval,
  IntegrationCatalogEntry,
  effectiveHttpToolRiskTier,
  getBundledIntegrationPack,
  isIntegrationPackV2,
  resolveExternalAppBaseUrl,
  resolveExternalAppFields,
  type AppConfigField,
  type ConfigureExternalAppInput,
  type ConfigureWorkspaceApp,
  type ExternalAppView,
  type ExternalToolApprovalMode,
  type InstallExternalAppInput,
  type IntegrationPackSsoSupport,
  type IntegrationPackTrustTier,
  type WorkspaceAppConfigValue,
  type WorkspaceAppView,
} from "@owneverything/contracts";

export const APP_CATEGORY_LABELS: Readonly<Record<AppCategory, string>> = {
  work: "Work",
  knowledge: "Knowledge",
  agents: "Agents",
  revenue: "Revenue",
  support: "Support",
  communication: "Communication",
  engineering: "Engineering",
  operations: "Operations",
  automation: "Automation",
  extensions: "Extensions",
};

const PRESENT_CATEGORIES = new Set(APP_CATALOG.map((entry) => entry.category));

export const CATALOG_CATEGORIES: readonly { id: AppCategory; label: string }[] =
  AppCategory.options
    .filter((category) => PRESENT_CATEGORIES.has(category))
    .map((category) => ({
      id: category,
      label: APP_CATEGORY_LABELS[category],
    }));

export type CatalogFilter = "all" | "starter" | AppCategory;

export interface CatalogConfigDraft {
  configValues: Record<string, string | boolean>;
  dirtyBooleans: Set<string>;
  secretDrafts: Record<string, string>;
  clearSecrets: Set<string>;
}

export const CatalogListResponse = z.object({
  source: z.enum(["remote", "bundled"]),
  entries: z.array(IntegrationCatalogEntry),
});
export type CatalogListResponse = z.infer<typeof CatalogListResponse>;

export const CatalogInspectEntryResponse = z.object({
  manifest: ExternalAppManifest,
  capabilities: z.array(ExternalAppCapability),
  entry: IntegrationCatalogEntry,
});
export type CatalogInspectEntryResponse = z.infer<
  typeof CatalogInspectEntryResponse
>;

export const ExternalAppManifestDiffSchema = z.object({
  versionChanged: z
    .object({ from: z.string(), to: z.string() })
    .nullable(),
  baseUrlChanged: z
    .object({ from: z.string().nullable(), to: z.string().nullable() })
    .nullable(),
  addedTools: z.array(
    z.object({
      name: z.string(),
      method: ExternalHttpMethod,
      riskTier: ActionRiskTier,
      defaultApproval: ExternalToolDefaultApproval,
    }),
  ),
  removedTools: z.array(z.string()),
  changedTools: z.array(
    z.object({
      name: z.string(),
      fromRisk: ActionRiskTier,
      toRisk: ActionRiskTier,
    }),
  ),
  addedWebhooks: z.array(z.string()),
  removedWebhooks: z.array(z.string()),
  addedActions: z.array(z.string()),
  removedActions: z.array(z.string()),
  hasChanges: z.boolean(),
});
export type ExternalAppManifestDiffView = z.infer<
  typeof ExternalAppManifestDiffSchema
>;

export const CatalogDiffUpdateResponse = z.object({
  entry: IntegrationCatalogEntry,
  manifest: ExternalAppManifest,
  diff: ExternalAppManifestDiffSchema,
});
export type CatalogDiffUpdateResponse = z.infer<
  typeof CatalogDiffUpdateResponse
>;

export interface SsoBadgeInfo {
  label: string;
  hue: "green" | "amber" | "gray";
}

export function formatSsoSupportBadge(
  ssoSupport?: IntegrationPackSsoSupport,
): SsoBadgeInfo {
  switch (ssoSupport) {
    case "oidc_free":
      return { label: "OIDC Included", hue: "green" };
    case "enterprise_paywalled":
      return { label: "Upstream SSO Paywall", hue: "amber" };
    case "api_key_only":
    default:
      return { label: "API Key", hue: "gray" };
  }
}

export interface CuratedPackToolSummary {
  httpToolCount: number;
  hasMcpServer: boolean;
  label: string;
}

export function curatedPackToolSummary(packId: string): CuratedPackToolSummary {
  const pack = getBundledIntegrationPack(packId);
  const httpToolCount = pack?.outbound?.httpTools?.length ?? 0;
  const hasMcpServer = Boolean(pack?.outbound?.mcpServer);
  const toolNoun = httpToolCount === 1 ? "tool" : "tools";
  const label =
    httpToolCount > 0 && hasMcpServer
      ? `${httpToolCount} ${toolNoun} + MCP`
      : httpToolCount > 0
        ? `${httpToolCount} ${toolNoun}`
        : hasMcpServer
          ? "MCP tools"
          : "0 tools";
  return { httpToolCount, hasMcpServer, label };
}

export function defaultCuratedCatalogEntries(): readonly IntegrationCatalogEntry[] {
  return BUNDLED_INTEGRATION_CATALOG.entries;
}

export function filterCuratedCatalogEntries(
  entries: readonly IntegrationCatalogEntry[],
  query: string,
  filter: CatalogFilter,
): IntegrationCatalogEntry[] {
  const needle = query.trim().toLowerCase();
  return entries.filter((entry) => {
    if (filter === "starter") return false;
    if (filter !== "all" && entry.category !== filter) return false;
    if (!needle) return true;
    const categoryLabel = APP_CATEGORY_LABELS[entry.category].toLowerCase();
    const ssoLabel = formatSsoSupportBadge(entry.ssoSupport).label.toLowerCase();
    return (
      entry.name.toLowerCase().includes(needle) ||
      entry.description.toLowerCase().includes(needle) ||
      entry.id.toLowerCase().includes(needle) ||
      entry.category.toLowerCase().includes(needle) ||
      categoryLabel.includes(needle) ||
      ssoLabel.includes(needle)
    );
  });
}

export function resolveCatalogVersionAvailable(
  app: Pick<ExternalAppView, "slug" | "version" | "catalogVersionAvailable">,
  catalogEntries: readonly IntegrationCatalogEntry[],
): string | null {
  if (app.catalogVersionAvailable && app.catalogVersionAvailable !== app.version) {
    return app.catalogVersionAvailable;
  }
  const matching = catalogEntries.find((entry) => entry.id === app.slug);
  if (matching && matching.version !== app.version) {
    return matching.version;
  }
  return null;
}

export interface InboundWebhookEventOption {
  webhookId: string;
  verifierKind: string;
  eventSlug: string;
  externalEvent: string;
  description: string;
}

export function extractInboundWebhookEventOptions(
  manifest: ExternalAppManifest,
): InboundWebhookEventOption[] {
  if (!isIntegrationPackV2(manifest)) return [];
  const options: InboundWebhookEventOption[] = [];
  for (const [index, webhook] of (manifest.inbound?.webhooks ?? []).entries()) {
    const webhookId = webhook.id ?? `webhook-${index + 1}`;
    for (const event of webhook.events) {
      options.push({
        webhookId,
        verifierKind: webhook.verifier.kind,
        eventSlug: event.eventSlug,
        externalEvent: event.externalEvent,
        description: event.description ?? "",
      });
    }
  }
  return options;
}

export function extractHttpToolApprovalOverrides(
  manifest: ExternalAppManifest,
  existingOverrides?: Readonly<Record<string, ExternalToolApprovalMode>>,
): Record<string, ExternalToolApprovalMode> {
  if (!isIntegrationPackV2(manifest)) return {};
  const result: Record<string, ExternalToolApprovalMode> = {};
  for (const tool of manifest.outbound?.httpTools ?? []) {
    const canonical = `ext.${manifest.id}.${tool.name}`;
    const existing =
      existingOverrides?.[canonical] ?? existingOverrides?.[tool.name];
    result[canonical] = existing ?? tool.defaultApproval ?? "auto";
  }
  return result;
}

export interface CustomTrustReviewTool {
  name: string;
  description: string;
  method: ExternalHttpMethod;
  declaredRiskTier: ActionRiskTier;
  effectiveRiskTier: ActionRiskTier;
  verifiedReadRequested: boolean;
  verifiedReadConfirmed: boolean;
  defaultApproval: ExternalToolDefaultApproval;
}

export interface CustomTrustReviewWebhook {
  id: string;
  verifierKind: string;
  eventSlugs: string[];
}

export interface CustomTrustReviewSummary {
  isUnverified: true;
  warningTitle: string;
  targetBaseUrl: string | null;
  targetHost: string | null;
  httpTools: CustomTrustReviewTool[];
  hasMcpServer: boolean;
  mcpServerPath: string | null;
  inboundWebhooks: CustomTrustReviewWebhook[];
  requestedActions: readonly ExternalAppCapability[];
  subscribes: readonly string[];
}

export function buildCustomTrustReview(
  manifest: ExternalAppManifest,
  capabilities: readonly ExternalAppCapability[],
  confirmedVerifiedReads: readonly string[] = [],
  configuredBaseUrl?: string | null,
): CustomTrustReviewSummary {
  const confirmedSet = new Set(confirmedVerifiedReads);
  const targetBaseUrl = resolveExternalAppBaseUrl(manifest, configuredBaseUrl);
  let targetHost: string | null = null;
  if (targetBaseUrl) {
    try {
      targetHost = new URL(targetBaseUrl).host;
    } catch {
      targetHost = null;
    }
  }

  const httpTools: CustomTrustReviewTool[] = isIntegrationPackV2(manifest)
    ? (manifest.outbound?.httpTools ?? []).map((tool) => {
        const isNonGetHead =
          tool.request.method !== "GET" && tool.request.method !== "HEAD";
        const verifiedReadRequested = tool.verifiedRead === true && isNonGetHead;
        const verifiedReadConfirmed =
          verifiedReadRequested && confirmedSet.has(tool.name);
        return {
          name: tool.name,
          description: tool.description,
          method: tool.request.method,
          declaredRiskTier: tool.riskTier,
          effectiveRiskTier: effectiveHttpToolRiskTier(
            tool,
            "custom",
            verifiedReadConfirmed,
          ),
          verifiedReadRequested,
          verifiedReadConfirmed,
          defaultApproval: tool.defaultApproval ?? "auto",
        };
      })
    : [];

  const inboundWebhooks: CustomTrustReviewWebhook[] = isIntegrationPackV2(
    manifest,
  )
    ? (manifest.inbound?.webhooks ?? []).map((webhook, index) => ({
        id: webhook.id ?? `webhook-${index + 1}`,
        verifierKind: webhook.verifier.kind,
        eventSlugs: webhook.events.map((event) => event.eventSlug),
      }))
    : [];

  return {
    isUnverified: true,
    warningTitle: "Unverified custom pack",
    targetBaseUrl,
    targetHost,
    httpTools,
    hasMcpServer: isIntegrationPackV2(manifest)
      ? Boolean(manifest.outbound?.mcpServer)
      : false,
    mcpServerPath: isIntegrationPackV2(manifest)
      ? (manifest.outbound?.mcpServer?.path ?? null)
      : null,
    inboundWebhooks,
    requestedActions: capabilities,
    subscribes: manifest.subscribes,
  };
}

export function summarizeManifestDiff(
  diff: ExternalAppManifestDiffView,
): string[] {
  const lines: string[] = [];
  if (diff.versionChanged) {
    lines.push(
      `Version: v${diff.versionChanged.from} -> v${diff.versionChanged.to}`,
    );
  }
  if (diff.baseUrlChanged) {
    lines.push(
      `Default base URL: ${diff.baseUrlChanged.from ?? "none"} -> ${diff.baseUrlChanged.to ?? "none"}`,
    );
  }
  if (diff.addedTools.length > 0) {
    lines.push(
      `Added tools (${diff.addedTools.length}): ${diff.addedTools.map((t) => `${t.name} [${t.method} · ${t.riskTier}]`).join(", ")}`,
    );
  }
  if (diff.removedTools.length > 0) {
    lines.push(
      `Removed tools (${diff.removedTools.length}): ${diff.removedTools.join(", ")}`,
    );
  }
  if (diff.changedTools.length > 0) {
    lines.push(
      `Tool risk changes (${diff.changedTools.length}): ${diff.changedTools.map((t) => `${t.name} (${t.fromRisk} -> ${t.toRisk})`).join(", ")}`,
    );
  }
  if (diff.addedWebhooks.length > 0) {
    lines.push(
      `Added webhook events (${diff.addedWebhooks.length}): ${diff.addedWebhooks.join(", ")}`,
    );
  }
  if (diff.removedWebhooks.length > 0) {
    lines.push(
      `Removed webhook events (${diff.removedWebhooks.length}): ${diff.removedWebhooks.join(", ")}`,
    );
  }
  if (diff.addedActions.length > 0) {
    lines.push(
      `Added workspace actions (${diff.addedActions.length}): ${diff.addedActions.join(", ")}`,
    );
  }
  if (diff.removedActions.length > 0) {
    lines.push(
      `Removed workspace actions (${diff.removedActions.length}): ${diff.removedActions.join(", ")}`,
    );
  }
  return lines;
}

export function buildReadOnlyCatalogApps(
  enabledApps: readonly string[],
): WorkspaceAppView[] {
  const enabledSet = new Set(enabledApps);
  return APP_CATALOG.map((entry) => ({
    id: entry.id,
    name: entry.name,
    category: entry.category,
    description: entry.description,
    starter: entry.starter,
    enabled: enabledSet.has(entry.id),
    configured: false,
    config: {},
    secretKeys: [],
    fields: [...entry.fields],
    configuredAt: null,
    updatedAt: null,
  }));
}

export function filterCatalogApps(
  apps: readonly WorkspaceAppView[],
  query: string,
  filter: CatalogFilter,
): WorkspaceAppView[] {
  const needle = query.trim().toLowerCase();
  return apps.filter((app) => {
    if (filter === "starter" && !app.starter) return false;
    if (filter !== "all" && filter !== "starter" && app.category !== filter)
      return false;
    if (!needle) return true;
    const categoryLabel = APP_CATEGORY_LABELS[app.category].toLowerCase();
    return (
      app.name.toLowerCase().includes(needle) ||
      app.description.toLowerCase().includes(needle) ||
      app.id.toLowerCase().includes(needle) ||
      app.category.toLowerCase().includes(needle) ||
      categoryLabel.includes(needle)
    );
  });
}

export function createConfigDraftFromFields(
  fields: readonly AppConfigField[],
  existingConfig: Readonly<Record<string, WorkspaceAppConfigValue>> = {},
): CatalogConfigDraft {
  const configValues: Record<string, string | boolean> = {};
  for (const field of fields) {
    if (field.type === "secret") continue;
    const existing = Object.hasOwn(existingConfig, field.key)
      ? existingConfig[field.key]
      : undefined;
    if (field.type === "boolean") {
      configValues[field.key] = typeof existing === "boolean" ? existing : false;
    } else {
      configValues[field.key] = typeof existing === "string" ? existing : "";
    }
  }
  return {
    configValues,
    dirtyBooleans: new Set<string>(),
    secretDrafts: {},
    clearSecrets: new Set<string>(),
  };
}

export function createConfigDraft(app: WorkspaceAppView): CatalogConfigDraft {
  return createConfigDraftFromFields(app.fields, app.config);
}

function validateHttpUrlField(raw: string, label: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} must be a valid http(s) URL.`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http or https.`);
  }
  return raw;
}

function collectSetupPayload(
  fields: readonly AppConfigField[],
  existingConfig: Readonly<Record<string, WorkspaceAppConfigValue>>,
  draft: CatalogConfigDraft,
): {
  config: Record<string, WorkspaceAppConfigValue>;
  secrets: Record<string, string>;
  clearKeys: string[];
} {
  const config: Record<string, WorkspaceAppConfigValue> = {};
  const secrets: Record<string, string> = {};
  const clearKeys: string[] = [];

  for (const field of fields) {
    if (field.type === "secret") {
      if (draft.clearSecrets.has(field.key)) {
        clearKeys.push(field.key);
      } else {
        const nextSecret = draft.secretDrafts[field.key] ?? "";
        if (nextSecret.length > 0) {
          secrets[field.key] = nextSecret;
        }
      }
      continue;
    }

    if (field.type === "boolean") {
      const value = Boolean(draft.configValues[field.key]);
      if (
        Object.hasOwn(existingConfig, field.key) ||
        draft.dirtyBooleans.has(field.key) ||
        value
      ) {
        config[field.key] = value;
      }
      continue;
    }

    const currentValue = draft.configValues[field.key];
    const raw = typeof currentValue === "string" ? currentValue.trim() : "";
    if (raw.length > 0) {
      if (field.type === "url") {
        validateHttpUrlField(raw, field.label);
      }
      config[field.key] = raw;
    } else if (Object.hasOwn(existingConfig, field.key)) {
      clearKeys.push(field.key);
    }
  }

  return { config, secrets, clearKeys };
}

export function buildConfigurePayload(
  app: WorkspaceAppView,
  draft: CatalogConfigDraft,
): ConfigureWorkspaceApp {
  const { config, secrets, clearKeys } = collectSetupPayload(
    app.fields,
    app.config,
    draft,
  );
  return {
    appId: app.id,
    ...(Object.keys(config).length > 0 ? { config } : {}),
    ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
    ...(clearKeys.length > 0 ? { clearKeys } : {}),
  };
}

export function filterExternalApps(
  apps: readonly ExternalAppView[],
  query: string,
  filter: CatalogFilter,
): ExternalAppView[] {
  const needle = query.trim().toLowerCase();
  return apps.filter((app) => {
    if (filter === "starter") return false;
    if (filter !== "all" && app.category !== filter) return false;
    if (!needle) return true;
    const categoryLabel = APP_CATEGORY_LABELS[app.category].toLowerCase();
    return (
      app.name.toLowerCase().includes(needle) ||
      app.description.toLowerCase().includes(needle) ||
      app.slug.toLowerCase().includes(needle) ||
      app.category.toLowerCase().includes(needle) ||
      categoryLabel.includes(needle)
    );
  });
}

export interface ExternalPackInstallOptions {
  baseUrl?: string | null;
  trustTier?: IntegrationPackTrustTier;
  enabledWebhookEvents?: readonly string[];
  confirmedVerifiedReads?: readonly string[];
  toolApprovalOverrides?: Readonly<Record<string, ExternalToolApprovalMode>>;
}

export interface ExternalPackConfigureOptions {
  baseUrl?: string | null;
  enabledWebhookEvents?: readonly string[];
  confirmedVerifiedReads?: readonly string[];
  toolApprovalOverrides?: Readonly<Record<string, ExternalToolApprovalMode>>;
}

export function buildExternalInstallPayload(
  manifest: ExternalAppManifest,
  manifestUrl: string | null,
  draft: CatalogConfigDraft,
  options?: ExternalPackInstallOptions,
): InstallExternalAppInput {
  const fields = resolveExternalAppFields(manifest);
  const { config, secrets } = collectSetupPayload(fields, {}, draft);
  const normalizedBaseUrl =
    isIntegrationPackV2(manifest) && options?.baseUrl !== undefined
      ? options.baseUrl?.trim()
        ? validateHttpUrlField(options.baseUrl.trim(), "Instance Base URL")
        : null
      : undefined;
  const enabledWebhookEvents =
    options?.enabledWebhookEvents !== undefined
      ? [...new Set(options.enabledWebhookEvents)]
      : undefined;
  const confirmedVerifiedReads =
    options?.confirmedVerifiedReads && options.confirmedVerifiedReads.length > 0
      ? [...new Set(options.confirmedVerifiedReads)]
      : undefined;
  const toolApprovalOverrides =
    options?.toolApprovalOverrides &&
    Object.keys(options.toolApprovalOverrides).length > 0
      ? { ...options.toolApprovalOverrides }
      : undefined;

  return {
    manifest,
    ...(manifestUrl ? { manifestUrl } : {}),
    enabled: true,
    ...(Object.keys(config).length > 0 ? { config } : {}),
    ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
    ...(normalizedBaseUrl !== undefined ? { baseUrl: normalizedBaseUrl } : {}),
    ...(options?.trustTier ? { trustTier: options.trustTier } : {}),
    ...(enabledWebhookEvents !== undefined ? { enabledWebhookEvents } : {}),
    ...(confirmedVerifiedReads ? { confirmedVerifiedReads } : {}),
    ...(toolApprovalOverrides ? { toolApprovalOverrides } : {}),
  };
}

export function buildExternalConfigurePayload(
  app: ExternalAppView,
  draft: CatalogConfigDraft,
  options?: ExternalPackConfigureOptions,
): ConfigureExternalAppInput {
  const { config, secrets, clearKeys } = collectSetupPayload(
    app.setupSchema,
    app.config,
    draft,
  );
  const normalizedBaseUrl =
    isIntegrationPackV2(app.manifest) && options?.baseUrl !== undefined
      ? options.baseUrl?.trim()
        ? validateHttpUrlField(options.baseUrl.trim(), "Instance Base URL")
        : null
      : undefined;
  const enabledWebhookEvents =
    options?.enabledWebhookEvents !== undefined
      ? [...new Set(options.enabledWebhookEvents)]
      : undefined;
  const confirmedVerifiedReads =
    options?.confirmedVerifiedReads !== undefined
      ? [...new Set(options.confirmedVerifiedReads)]
      : undefined;
  const toolApprovalOverrides =
    options?.toolApprovalOverrides &&
    Object.keys(options.toolApprovalOverrides).length > 0
      ? { ...options.toolApprovalOverrides }
      : undefined;

  return {
    id: app.id,
    expectedVersion: app.rowVersion,
    ...(Object.keys(config).length > 0 ? { config } : {}),
    ...(Object.keys(secrets).length > 0 ? { secrets } : {}),
    ...(clearKeys.length > 0 ? { clearKeys } : {}),
    ...(normalizedBaseUrl !== undefined ? { baseUrl: normalizedBaseUrl } : {}),
    ...(enabledWebhookEvents !== undefined ? { enabledWebhookEvents } : {}),
    ...(confirmedVerifiedReads !== undefined ? { confirmedVerifiedReads } : {}),
    ...(toolApprovalOverrides ? { toolApprovalOverrides } : {}),
  };
}
