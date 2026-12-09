import "./catalog.css";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Dispatch,
  type SetStateAction,
} from "react";
import { useRouter } from "@tanstack/react-router";
import { SquaresFour } from "@phosphor-icons/react/SquaresFour";
import { z } from "zod";
import {
  ExternalAppCatalogState,
  ExternalAppDeliveryView,
  ExternalAppInspectResult,
  ExternalAppInstallResult,
  ExternalAppRotateSecretResult,
  ExternalAppView,
  PLUGIN_API_VERSION,
  WorkspaceAppView,
  effectiveHttpToolRiskTier,
  isIntegrationPackV2,
  resolveExternalAppBaseUrl,
  resolveExternalAppFields,
  resolveExternalAppHealthPath,
  resolveExternalAppWebhookPath,
  type AppConfigField,
  type ExternalAppCapability,
  type ExternalAppManifest,
  type ExternalToolApprovalMode,
  type IntegrationCatalogEntry,
  type PluginManifest,
} from "@owneverything/contracts";
import {
  BADGE_REFRESH_EVENT,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import {
  APP_CATEGORY_LABELS,
  CATALOG_CATEGORIES,
  CatalogDiffUpdateResponse,
  CatalogInspectEntryResponse,
  CatalogListResponse,
  buildConfigurePayload,
  buildCustomTrustReview,
  buildExternalConfigurePayload,
  buildExternalInstallPayload,
  buildReadOnlyCatalogApps,
  createConfigDraft,
  createConfigDraftFromFields,
  curatedPackToolSummary,
  defaultCuratedCatalogEntries,
  extractHttpToolApprovalOverrides,
  extractInboundWebhookEventOptions,
  filterCatalogApps,
  filterCuratedCatalogEntries,
  filterExternalApps,
  formatSsoSupportBadge,
  resolveCatalogVersionAvailable,
  summarizeManifestDiff,
  type CatalogConfigDraft,
  type CatalogFilter,
  type ExternalAppManifestDiffView,
} from "./catalog-model.ts";
import { useHostContext, type WorkspaceStatus } from "./context.ts";
import { WorkspaceDialog } from "./shell/workspace-dialog.tsx";

export {
  APP_CATEGORY_LABELS,
  CATALOG_CATEGORIES,
  CatalogDiffUpdateResponse,
  CatalogInspectEntryResponse,
  CatalogListResponse,
  ExternalAppManifestDiffSchema,
  buildConfigurePayload,
  buildCustomTrustReview,
  buildExternalConfigurePayload,
  buildExternalInstallPayload,
  buildReadOnlyCatalogApps,
  createConfigDraft,
  createConfigDraftFromFields,
  curatedPackToolSummary,
  defaultCuratedCatalogEntries,
  extractHttpToolApprovalOverrides,
  extractInboundWebhookEventOptions,
  filterCatalogApps,
  filterCuratedCatalogEntries,
  filterExternalApps,
  formatSsoSupportBadge,
  resolveCatalogVersionAvailable,
  summarizeManifestDiff,
  type CatalogConfigDraft,
  type CatalogFilter,
  type CuratedPackToolSummary,
  type CustomTrustReviewSummary,
  type CustomTrustReviewTool,
  type CustomTrustReviewWebhook,
  type ExternalAppManifestDiffView,
  type ExternalPackConfigureOptions,
  type ExternalPackInstallOptions,
  type InboundWebhookEventOption,
  type SsoBadgeInfo,
} from "./catalog-model.ts";

export const catalogManifest: PluginManifest = {
  name: "catalog",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description: "Enable, disable, and configure workspace applications",
  entities: [],
  permissions: ["app:manage"],
  publishes: [],
  subscribes: [],
  actions: [],
};

const errorText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : "Unable to complete this action.";

const isForbiddenError = (cause: unknown): boolean =>
  cause instanceof Error &&
  (cause.message === "Forbidden" || /\b403\b|forbidden/i.test(cause.message));

function chipStyle(hue: "blue" | "green" | "amber" | "gray" | "red"): CSSProperties {
  return { "--label": `var(--hue-${hue})` } as CSSProperties;
}

async function postExternalAppEndpoint<T>(
  body: unknown,
  parser: z.ZodType<T>,
): Promise<T> {
  const response = await fetch("/api/external-apps", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: window.location.origin,
    },
    body: JSON.stringify(body),
  });
  const payload = (await response.json().catch(() => ({}))) as {
    result?: unknown;
    error?: string;
  };
  if (!response.ok) {
    throw new Error(payload.error || `Request failed (${response.status})`);
  }
  return parser.parse(payload.result);
}

function SetupFieldsEditor({
  fields,
  secretKeys,
  draft,
  setDraft,
  disabled,
}: {
  fields: readonly AppConfigField[];
  secretKeys: readonly string[];
  draft: CatalogConfigDraft;
  setDraft: Dispatch<SetStateAction<CatalogConfigDraft | null>>;
  disabled: boolean;
}) {
  return (
    <>
      {fields.map((field) => {
        if (field.type === "boolean") {
          return (
            <div
              key={field.key}
              className="catalog-field"
              data-field-key={field.key}
            >
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={Boolean(draft.configValues[field.key])}
                  disabled={disabled}
                  onChange={(event) => {
                    const checked = event.target.checked;
                    setDraft((prev) => {
                      if (!prev) return prev;
                      const dirtyBooleans = new Set(prev.dirtyBooleans);
                      dirtyBooleans.add(field.key);
                      return {
                        ...prev,
                        dirtyBooleans,
                        configValues: {
                          ...prev.configValues,
                          [field.key]: checked,
                        },
                      };
                    });
                  }}
                />
                <span>{field.label}</span>
              </label>
              {field.description && (
                <small className="catalog-field-help">
                  {field.description}
                </small>
              )}
            </div>
          );
        }

        if (field.type === "secret") {
          const hasStoredSecret = secretKeys.includes(field.key);
          const clearing = draft.clearSecrets.has(field.key);
          return (
            <div
              key={field.key}
              className="catalog-secret-row"
              data-field-key={field.key}
            >
              <div className="catalog-secret-head">
                <span className="catalog-secret-status">
                  {hasStoredSecret ? "Saved (encrypted — hidden)" : "Not set"}
                </span>
              </div>
              <label>
                {field.label}
                <input
                  type="password"
                  autoComplete="new-password"
                  value={draft.secretDrafts[field.key] ?? ""}
                  placeholder={
                    hasStoredSecret
                      ? "Enter new value to rotate…"
                      : field.placeholder
                  }
                  disabled={disabled || clearing}
                  onChange={(event) => {
                    const value = event.target.value;
                    setDraft((prev) =>
                      prev
                        ? {
                            ...prev,
                            secretDrafts: {
                              ...prev.secretDrafts,
                              [field.key]: value,
                            },
                          }
                        : prev,
                    );
                  }}
                />
              </label>
              {field.description && (
                <small className="catalog-field-help">
                  {field.description}
                </small>
              )}
              {hasStoredSecret && (
                <label className="checkbox-label">
                  <input
                    type="checkbox"
                    aria-label={`Clear stored secret for ${field.label}`}
                    checked={clearing}
                    disabled={disabled}
                    onChange={(event) => {
                      const checked = event.target.checked;
                      setDraft((prev) => {
                        if (!prev) return prev;
                        const clearSecrets = new Set(prev.clearSecrets);
                        const secretDrafts = { ...prev.secretDrafts };
                        if (checked) {
                          clearSecrets.add(field.key);
                          delete secretDrafts[field.key];
                        } else {
                          clearSecrets.delete(field.key);
                        }
                        return {
                          ...prev,
                          clearSecrets,
                          secretDrafts,
                        };
                      });
                    }}
                  />
                  <span>Clear stored secret</span>
                </label>
              )}
            </div>
          );
        }

        const fieldValue = draft.configValues[field.key];
        return (
          <div
            key={field.key}
            className="catalog-field"
            data-field-key={field.key}
          >
            <label>
              {field.label}
              <input
                type={field.type === "url" ? "url" : "text"}
                value={typeof fieldValue === "string" ? fieldValue : ""}
                placeholder={field.placeholder}
                disabled={disabled}
                onChange={(event) => {
                  const value = event.target.value;
                  setDraft((prev) =>
                    prev
                      ? {
                          ...prev,
                          configValues: {
                            ...prev.configValues,
                            [field.key]: value,
                          },
                        }
                      : prev,
                  );
                }}
              />
            </label>
            {field.description && (
              <small className="catalog-field-help">{field.description}</small>
            )}
          </div>
        );
      })}
    </>
  );
}

function InboundWebhookEventsEditor({
  manifest,
  enabledEvents,
  onToggle,
  disabled,
}: {
  manifest: ExternalAppManifest;
  enabledEvents: ReadonlySet<string>;
  onToggle: (eventSlug: string, enabled: boolean) => void;
  disabled: boolean;
}) {
  const options = extractInboundWebhookEventOptions(manifest);
  if (options.length === 0) return null;
  return (
    <div className="catalog-field">
      <h4>Inbound webhook events (opt-in)</h4>
      <p className="catalog-field-help">
        Inbound webhooks start disabled by default. Enable only the event types
        this workspace should accept and emit to Automations.
      </p>
      {options.map((opt) => (
        <div
          key={`${opt.webhookId}:${opt.eventSlug}`}
          className="catalog-field"
        >
          <label className="checkbox-label">
            <input
              type="checkbox"
              checked={enabledEvents.has(opt.eventSlug)}
              disabled={disabled}
              onChange={(event) =>
                onToggle(opt.eventSlug, event.target.checked)
              }
            />
            <span>
              <code>{opt.eventSlug}</code> ({opt.externalEvent} ·{" "}
              {opt.verifierKind})
            </span>
          </label>
          {opt.description && (
            <small className="catalog-field-help">{opt.description}</small>
          )}
        </div>
      ))}
    </div>
  );
}

function ToolApprovalOverridesEditor({
  manifest,
  trustTier,
  confirmedVerifiedReads,
  onToggleVerifiedRead,
  toolApprovals,
  onToggleApproval,
  disabled,
}: {
  manifest: ExternalAppManifest;
  trustTier: "curated" | "community" | "custom";
  confirmedVerifiedReads?: ReadonlySet<string> | undefined;
  onToggleVerifiedRead?: ((toolName: string, confirmed: boolean) => void) | undefined;
  toolApprovals: Readonly<Record<string, ExternalToolApprovalMode>>;
  onToggleApproval: (canonicalName: string, alwaysApprove: boolean) => void;
  disabled: boolean;
}) {
  if (!isIntegrationPackV2(manifest)) return null;
  const httpTools = manifest.outbound?.httpTools ?? [];
  const mcpServer = manifest.outbound?.mcpServer;
  if (httpTools.length === 0 && !mcpServer) return null;

  return (
    <div className="catalog-field">
      <h4>Outbound tools &amp; approval policy</h4>
      {httpTools.length > 0 && (
        <div className="catalog-capabilities-wrap">
          <table className="catalog-capabilities-table">
            <thead>
              <tr>
                <th>Tool</th>
                <th>Method</th>
                <th>Effective risk</th>
                <th>Approval policy</th>
              </tr>
            </thead>
            <tbody>
              {httpTools.map((tool) => {
                const canonical = `ext.${manifest.id}.${tool.name}`;
                const isNonGetHead =
                  tool.request.method !== "GET" &&
                  tool.request.method !== "HEAD";
                const verifiedReadRequested =
                  tool.verifiedRead === true && isNonGetHead;
                const ownerConfirmed =
                  verifiedReadRequested &&
                  Boolean(confirmedVerifiedReads?.has(tool.name));
                const riskTier = effectiveHttpToolRiskTier(
                  tool,
                  trustTier,
                  ownerConfirmed,
                );
                const mode =
                  toolApprovals[canonical] ?? tool.defaultApproval ?? "auto";
                const packDefault = tool.defaultApproval ?? "auto";
                return (
                  <tr key={tool.name}>
                    <td>
                      <code>{tool.name}</code>
                      {tool.verifiedRead && trustTier === "curated" && (
                        <>
                          {" "}
                          <span className="catalog-badge">verified read</span>
                        </>
                      )}
                    </td>
                    <td>
                      <code>{tool.request.method}</code>
                    </td>
                    <td>
                      <span className={`approval-tier tier-${riskTier}`}>
                        {riskTier}
                      </span>
                    </td>
                    <td>
                      <label className="checkbox-label">
                        <input
                          type="checkbox"
                          checked={mode === "always_approve"}
                          disabled={disabled}
                          onChange={(event) =>
                            onToggleApproval(canonical, event.target.checked)
                          }
                        />
                        <span>
                          always_approve{" "}
                          <small className="catalog-field-help">
                            (default: {packDefault})
                          </small>
                        </span>
                      </label>
                      {trustTier !== "curated" &&
                        verifiedReadRequested &&
                        onToggleVerifiedRead && (
                          <label className="checkbox-label">
                            <input
                              type="checkbox"
                              checked={ownerConfirmed}
                              disabled={disabled}
                              onChange={(event) =>
                                onToggleVerifiedRead(
                                  tool.name,
                                  event.target.checked,
                                )
                              }
                            />
                            <span>
                              Allow verified read override ({tool.request.method}{" "}
                              → read)
                            </span>
                          </label>
                        )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {mcpServer && (
        <p className="catalog-field-help">
          Includes remote Streamable HTTP MCP endpoint{" "}
          <code>{mcpServer.path ?? mcpServer.urlField ?? "/mcp"}</code>.
          Discovered MCP tools are pinned by SHA-256 and require re-confirmation
          if upstream schemas change.
        </p>
      )}
    </div>
  );
}

function InboundHookUrlBox({
  inboundHookPath,
  testId = "external-app-inbound-hook-url",
}: {
  inboundHookPath: string;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const fullUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}${inboundHookPath}`
      : inboundHookPath;
  return (
    <div className="catalog-secret-banner">
      <h3>Inbound webhook URL</h3>
      <p>
        Configure your external service to POST webhooks to this workspace
        endpoint. Only explicitly enabled event types are accepted.
      </p>
      <code className="catalog-secret-code" data-testid={testId}>
        {fullUrl}
      </code>
      <div className="catalog-card-actions">
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(fullUrl);
            setCopied(true);
          }}
        >
          {copied ? "Copied" : "Copy webhook URL"}
        </button>
      </div>
    </div>
  );
}

function CapabilitiesTable({
  capabilities,
}: {
  capabilities: readonly ExternalAppCapability[];
}) {
  if (capabilities.length === 0) {
    return (
      <p className="catalog-field-help">
        No MCP actions requested; this app only receives signed webhooks.
      </p>
    );
  }
  return (
    <div className="catalog-capabilities-wrap">
      <table className="catalog-capabilities-table">
        <thead>
          <tr>
            <th>Action</th>
            <th>Kind</th>
            <th>Risk tier</th>
            <th>Permission</th>
            <th>Available</th>
          </tr>
        </thead>
        <tbody>
          {capabilities.map((cap) => (
            <tr key={cap.action}>
              <td>
                <code>{cap.action}</code>
              </td>
              <td>
                {cap.mutation === null ? "—" : cap.mutation ? "change" : "read"}
              </td>
              <td>
                {cap.riskTier ? (
                  <span className={`approval-tier tier-${cap.riskTier}`}>
                    {cap.riskTier}
                  </span>
                ) : (
                  "—"
                )}
              </td>
              <td>{cap.permission ?? "—"}</td>
              <td>
                {cap.available
                  ? cap.ownerHasPermission
                    ? "yes"
                    : "missing owner permission"
                  : "unavailable"}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function OneTimeWebhookSecretBanner({
  secret,
  mcpUrl,
  onDismiss,
}: {
  secret: string;
  mcpUrl: string;
  onDismiss: () => void;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <section
      className="catalog-secret-banner"
      aria-labelledby="external-app-secret-title"
    >
      <h3 id="external-app-secret-title">Copy this webhook secret now</h3>
      <p>
        It is shown once and never stored in browser storage or returned again.
        Use it to verify <code>X-OwnEverything-Signature</code> on webhook
        deliveries.
      </p>
      <code
        className="catalog-secret-code"
        data-testid="external-app-webhook-secret"
      >
        {secret}
      </code>
      <p className="catalog-field-help">
        MCP callback endpoint:{" "}
        <code data-testid="external-app-mcp-url">{mcpUrl}</code>
      </p>
      <div className="catalog-card-actions">
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(secret);
            setCopied(true);
          }}
        >
          {copied ? "Copied" : "Copy webhook secret"}
        </button>
        <button type="button" className="primary" onClick={onDismiss}>
          I have stored it
        </button>
      </div>
    </section>
  );
}

export interface CatalogContentProps {
  workspace: WorkspaceStatus;
  modules?: readonly WebModule[] | undefined;
  actions?: ActionClient | undefined;
  Dialog?: ModulePageProps["Dialog"] | undefined;
  /** Host confirmation; when absent, disabling proceeds without a prompt. */
  confirm?: ModulePageProps["confirm"] | undefined;
  onInvalidate?: (() => Promise<void> | void) | undefined;
}

export function CatalogContent({
  workspace,
  modules = [],
  actions,
  Dialog = WorkspaceDialog,
  confirm,
  onInvalidate,
}: CatalogContentProps) {
  const iconByAppId = useMemo(
    () => new Map(modules.map((mod) => [mod.manifest.name, mod.icon])),
    [modules],
  );
  const initialManage = Boolean(actions?.permissions.includes("app:manage"));
  const [listForbidden, setListForbidden] = useState(false);
  const [listFailed, setListFailed] = useState(false);
  const canManage = initialManage && !listForbidden;

  const [apps, setApps] = useState<WorkspaceAppView[]>(() =>
    buildReadOnlyCatalogApps(workspace.enabledApps),
  );
  const [externalAppsSupported, setExternalAppsSupported] = useState(false);
  const [externalApps, setExternalApps] = useState<ExternalAppView[]>([]);
  const [catalogEntries, setCatalogEntries] = useState<
    IntegrationCatalogEntry[]
  >(() => [...defaultCuratedCatalogEntries()]);
  const [catalogSource, setCatalogSource] = useState<"remote" | "bundled">(
    "bundled",
  );
  const [loading, setLoading] = useState(initialManage);
  const [refreshTick, setRefreshTick] = useState(0);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<CatalogFilter>("all");
  const [busyAppId, setBusyAppId] = useState<string | null>(null);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");

  // Built-in app configure drawer state.
  const [configuringAppId, setConfiguringAppId] = useState<string | null>(null);
  const [draft, setDraft] = useState<CatalogConfigDraft | null>(null);
  const [savingConfig, setSavingConfig] = useState(false);
  const [drawerError, setDrawerError] = useState("");

  // Curated pack 1-click connect drawer state.
  const [connectOpen, setConnectOpen] = useState(false);
  const [loadingCuratedEntry, setLoadingCuratedEntry] = useState(false);
  const [curatedInspect, setCuratedInspect] =
    useState<CatalogInspectEntryResponse | null>(null);
  const [curatedBaseUrl, setCuratedBaseUrl] = useState("");
  const [curatedDraft, setCuratedDraft] = useState<CatalogConfigDraft | null>(
    null,
  );
  const [curatedWebhooks, setCuratedWebhooks] = useState<Set<string>>(
    () => new Set(),
  );
  const [curatedToolApprovals, setCuratedToolApprovals] = useState<
    Record<string, ExternalToolApprovalMode>
  >({});
  const [connectingCurated, setConnectingCurated] = useState(false);
  const [connectError, setConnectError] = useState("");
  const [connectedPackResult, setConnectedPackResult] = useState<{
    appName: string;
    inboundHookPath: string | null;
  } | null>(null);

  // Custom URL / JSON external app install modal state (with Unverified Trust Review).
  const [installOpen, setInstallOpen] = useState(false);
  const [installMode, setInstallMode] = useState<"url" | "json">("url");
  const [manifestUrlInput, setManifestUrlInput] = useState("");
  const [manifestJsonInput, setManifestJsonInput] = useState("");
  const [inspectingManifest, setInspectingManifest] = useState(false);
  const [inspectedManifest, setInspectedManifest] = useState<z.infer<
    typeof ExternalAppInspectResult
  > | null>(null);
  const [inspectedUrl, setInspectedUrl] = useState<string | null>(null);
  const [installDraft, setInstallDraft] = useState<CatalogConfigDraft | null>(
    null,
  );
  const [customBaseUrl, setCustomBaseUrl] = useState("");
  const [customWebhooks, setCustomWebhooks] = useState<Set<string>>(
    () => new Set(),
  );
  const [customVerifiedReads, setCustomVerifiedReads] = useState<Set<string>>(
    () => new Set(),
  );
  const [customToolApprovals, setCustomToolApprovals] = useState<
    Record<string, ExternalToolApprovalMode>
  >({});
  const [installingExternal, setInstallingExternal] = useState(false);
  const [installError, setInstallError] = useState("");
  const [installedSecret, setInstalledSecret] = useState<{
    secret: string;
    mcpUrl: string;
    appName: string;
    inboundHookPath: string | null;
  } | null>(null);

  // External app details / setup drawer state.
  const [activeExternalId, setActiveExternalId] = useState<string | null>(null);
  const [extDraft, setExtDraft] = useState<CatalogConfigDraft | null>(null);
  const [extBaseUrl, setExtBaseUrl] = useState("");
  const [extEnabledWebhooks, setExtEnabledWebhooks] = useState<Set<string>>(
    () => new Set(),
  );
  const [extToolApprovals, setExtToolApprovals] = useState<
    Record<string, ExternalToolApprovalMode>
  >({});
  const [extDrawerBusy, setExtDrawerBusy] = useState(false);
  const [extDrawerError, setExtDrawerError] = useState("");
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [deliveries, setDeliveries] = useState<ExternalAppDeliveryView[]>([]);
  const [loadingDeliveries, setLoadingDeliveries] = useState(false);

  // Opt-in upstream manifest diff review dialog state.
  const [diffOpen, setDiffOpen] = useState(false);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState("");
  const [diffTargetApp, setDiffTargetApp] = useState<ExternalAppView | null>(
    null,
  );
  const [diffResult, setDiffResult] = useState<{
    entry: IntegrationCatalogEntry;
    diff: ExternalAppManifestDiffView;
  } | null>(null);

  const epoch = useRef(0);
  const hydratedRef = useRef(false);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const connectDialogRef = useRef<HTMLDialogElement>(null);
  const installDialogRef = useRef<HTMLDialogElement>(null);
  const extDialogRef = useRef<HTMLDialogElement>(null);
  const diffDialogRef = useRef<HTMLDialogElement>(null);

  useEffect(() => {
    setListForbidden(false);
    setListFailed(false);
    hydratedRef.current = false;
  }, [actions]);

  useEffect(() => {
    if (!canManage || !actions) {
      hydratedRef.current = false;
      setListFailed(false);
      setApps(buildReadOnlyCatalogApps(workspace.enabledApps));
      setExternalAppsSupported(false);
      setExternalApps([]);
      setCatalogEntries([...defaultCuratedCatalogEntries()]);
      setCatalogSource("bundled");
      setLoading(false);
      return;
    }
    const token = ++epoch.current;
    setLoading(true);
    setError("");
    void Promise.all([
      actions.execute("workspace.app.list", {}),
      actions.execute("workspace.externalApp.list", {}).catch(() => null),
    ])
      .then(([value, extValue]) => {
        if (token !== epoch.current) return;
        setApps(z.array(WorkspaceAppView).parse(value));
        const parsedExt = ExternalAppCatalogState.safeParse(extValue);
        if (parsedExt.success) {
          setExternalAppsSupported(parsedExt.data.supported);
          setExternalApps(parsedExt.data.apps);
          if (parsedExt.data.supported) {
            void postExternalAppEndpoint(
              { op: "listCatalog" },
              CatalogListResponse,
            )
              .then((catalogRes) => {
                if (token !== epoch.current) return;
                setCatalogEntries(catalogRes.entries);
                setCatalogSource(catalogRes.source);
              })
              .catch(() => {
                if (token !== epoch.current) return;
                setCatalogEntries([...defaultCuratedCatalogEntries()]);
                setCatalogSource("bundled");
              });
          }
        } else {
          setExternalAppsSupported(false);
          setExternalApps([]);
        }
        hydratedRef.current = true;
        setListFailed(false);
        setLoading(false);
      })
      .catch((cause) => {
        if (token !== epoch.current) return;
        if (isForbiddenError(cause)) {
          hydratedRef.current = false;
          setListFailed(false);
          setApps(buildReadOnlyCatalogApps(workspace.enabledApps));
          setExternalAppsSupported(false);
          setExternalApps([]);
          setListForbidden(true);
        } else {
          if (!hydratedRef.current) {
            setApps(buildReadOnlyCatalogApps(workspace.enabledApps));
            setListFailed(true);
          }
          setError(errorText(cause));
        }
        setLoading(false);
      });
  }, [actions, canManage, refreshTick, workspace.enabledApps]);

  const configuringApp = useMemo(
    () =>
      configuringAppId
        ? (apps.find((item) => item.id === configuringAppId) ?? null)
        : null,
    [apps, configuringAppId],
  );

  const activeExternalApp = useMemo(
    () =>
      activeExternalId
        ? (externalApps.find((item) => item.id === activeExternalId) ?? null)
        : null,
    [externalApps, activeExternalId],
  );

  const externalAppBySlug = useMemo(
    () => new Map(externalApps.map((app) => [app.slug, app])),
    [externalApps],
  );

  useEffect(() => {
    const node = dialogRef.current;
    if (!configuringApp) return;
    if (node && !node.open && typeof node.showModal === "function") {
      node.showModal();
    }
    return () => {
      if (node?.open) node.close();
    };
  }, [configuringApp?.id]);

  useEffect(() => {
    const node = connectDialogRef.current;
    if (!connectOpen) return;
    if (node && !node.open && typeof node.showModal === "function") {
      node.showModal();
    }
    return () => {
      if (node?.open) node.close();
    };
  }, [connectOpen]);

  useEffect(() => {
    const node = installDialogRef.current;
    if (!installOpen) return;
    if (node && !node.open && typeof node.showModal === "function") {
      node.showModal();
    }
    return () => {
      if (node?.open) node.close();
    };
  }, [installOpen]);

  useEffect(() => {
    const node = extDialogRef.current;
    if (!activeExternalApp) return;
    if (node && !node.open && typeof node.showModal === "function") {
      node.showModal();
    }
    return () => {
      if (node?.open) node.close();
    };
  }, [activeExternalApp?.id]);

  useEffect(() => {
    const node = diffDialogRef.current;
    if (!diffOpen) return;
    if (node && !node.open && typeof node.showModal === "function") {
      node.showModal();
    }
    return () => {
      if (node?.open) node.close();
    };
  }, [diffOpen]);

  const filteredApps = useMemo(
    () => filterCatalogApps(apps, query, filter),
    [apps, query, filter],
  );

  const filteredCuratedEntries = useMemo(
    () => filterCuratedCatalogEntries(catalogEntries, query, filter),
    [catalogEntries, query, filter],
  );

  const filteredExternalApps = useMemo(
    () => filterExternalApps(externalApps, query, filter),
    [externalApps, query, filter],
  );

  const customTrustReview = useMemo(
    () =>
      inspectedManifest
        ? buildCustomTrustReview(
            inspectedManifest.manifest,
            inspectedManifest.capabilities,
            [...customVerifiedReads],
            customBaseUrl || null,
          )
        : null,
    [inspectedManifest, customVerifiedReads, customBaseUrl],
  );

  const mcpUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}/api/mcp`
      : "/api/mcp";

  async function syncBuiltInApps() {
    if (!actions) return;
    const latest = z.array(WorkspaceAppView).parse(
      await actions.execute("workspace.app.list", {}),
    );
    setApps(latest);
  }

  async function toggleApp(app: WorkspaceAppView) {
    if (
      !actions ||
      !canManage ||
      loading ||
      listFailed ||
      busyAppId ||
      savingConfig
    )
      return;
    if (
      app.enabled &&
      confirm &&
      !(await confirm({
        title: `Disable ${app.name}?`,
        message: `${app.name} pages, scheduled jobs and agent tools stop for everyone in this workspace. Its data is kept and returns when you enable it again.`,
        confirmLabel: `Disable ${app.name}`,
        cancelLabel: "Keep enabled",
        tone: "danger",
      }))
    )
      return;
    setBusyAppId(app.id);
    setError("");
    setNotice("");
    const actionName = app.enabled
      ? "workspace.app.disable"
      : "workspace.app.enable";
    try {
      const updated = WorkspaceAppView.parse(
        await actions.execute(
          actionName,
          { appId: app.id },
          crypto.randomUUID(),
        ),
      );
      setApps((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
      }
      await onInvalidate?.();
      setNotice(`${updated.name} ${updated.enabled ? "enabled" : "disabled"}.`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusyAppId(null);
    }
  }

  function openConfigure(app: WorkspaceAppView) {
    if (loading || listFailed || busyAppId !== null || savingConfig) return;
    setDrawerError("");
    setDraft(createConfigDraft(app));
    setConfiguringAppId(app.id);
  }

  function closeConfigure() {
    if (savingConfig) return;
    setConfiguringAppId(null);
    setDraft(null);
    setDrawerError("");
  }

  async function saveConfiguration() {
    if (!actions || !canManage || !configuringApp || !draft || savingConfig)
      return;
    setDrawerError("");
    setError("");
    setNotice("");
    let payload;
    try {
      payload = buildConfigurePayload(configuringApp, draft);
    } catch (cause) {
      setDrawerError(errorText(cause));
      return;
    }

    setSavingConfig(true);
    try {
      const updated = WorkspaceAppView.parse(
        await actions.execute(
          "workspace.app.configure",
          payload,
          crypto.randomUUID(),
        ),
      );
      setApps((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      setConfiguringAppId(null);
      setDraft(null);
      setDrawerError("");
      setNotice(`${updated.name} configuration saved.`);
    } catch (cause) {
      setDrawerError(errorText(cause));
    } finally {
      setSavingConfig(false);
    }
  }

  async function openCuratedConnect(entry: IntegrationCatalogEntry) {
    if (loading || listFailed || busyAppId !== null || savingConfig) return;
    setConnectOpen(true);
    setLoadingCuratedEntry(true);
    setCuratedInspect(null);
    setCuratedDraft(null);
    setCuratedBaseUrl("");
    setCuratedWebhooks(new Set());
    setCuratedToolApprovals({});
    setConnectError("");
    setConnectedPackResult(null);
    try {
      const inspected = await postExternalAppEndpoint(
        { op: "inspectCatalogEntry", id: entry.id },
        CatalogInspectEntryResponse,
      );
      setCuratedInspect(inspected);
      setCuratedDraft(
        createConfigDraftFromFields(resolveExternalAppFields(inspected.manifest)),
      );
      setCuratedBaseUrl(resolveExternalAppBaseUrl(inspected.manifest) ?? "");
      // ADR 0072: inbound webhook events start unchecked by default.
      setCuratedWebhooks(new Set());
      setCuratedToolApprovals(
        extractHttpToolApprovalOverrides(inspected.manifest),
      );
    } catch (cause) {
      setConnectError(errorText(cause));
    } finally {
      setLoadingCuratedEntry(false);
    }
  }

  function closeCuratedConnect() {
    if (loadingCuratedEntry || connectingCurated) return;
    setConnectOpen(false);
    setCuratedInspect(null);
    setCuratedDraft(null);
    setCuratedBaseUrl("");
    setCuratedWebhooks(new Set());
    setCuratedToolApprovals({});
    setConnectError("");
    setConnectedPackResult(null);
  }

  async function handleConnectCuratedPack() {
    if (
      !actions ||
      !curatedInspect ||
      !curatedDraft ||
      connectingCurated
    )
      return;
    setConnectError("");
    let payload;
    try {
      payload = buildExternalInstallPayload(
        curatedInspect.manifest,
        curatedInspect.entry.manifestUrl,
        curatedDraft,
        {
          ...(isIntegrationPackV2(curatedInspect.manifest)
            ? { baseUrl: curatedBaseUrl || null }
            : {}),
          trustTier: curatedInspect.entry.trustTier,
          enabledWebhookEvents: [...curatedWebhooks],
          toolApprovalOverrides: curatedToolApprovals,
        },
      );
    } catch (cause) {
      setConnectError(errorText(cause));
      return;
    }

    setConnectingCurated(true);
    try {
      const result = ExternalAppInstallResult.parse(
        await actions.execute(
          "workspace.externalApp.install",
          payload,
          crypto.randomUUID(),
        ),
      );
      setExternalApps((prev) =>
        [...prev, result.app].sort((a, b) => a.slug.localeCompare(b.slug)),
      );
      await syncBuiltInApps();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
      }
      await onInvalidate?.();
      setNotice(`${result.app.name} connected and enabled.`);
      if (result.app.inboundHookPath) {
        setConnectedPackResult({
          appName: result.app.name,
          inboundHookPath: result.app.inboundHookPath,
        });
      } else {
        setConnectOpen(false);
      }
    } catch (cause) {
      setConnectError(errorText(cause));
    } finally {
      setConnectingCurated(false);
    }
  }

  function resetCustomManifestInspection(
    inspected: z.infer<typeof ExternalAppInspectResult>,
    url: string | null,
  ) {
    setInspectedManifest(inspected);
    setInspectedUrl(url);
    setInstallDraft(
      createConfigDraftFromFields(resolveExternalAppFields(inspected.manifest)),
    );
    setCustomBaseUrl(resolveExternalAppBaseUrl(inspected.manifest) ?? "");
    // ADR 0072: inbound webhooks and verifiedRead overrides start unchecked.
    setCustomWebhooks(new Set());
    setCustomVerifiedReads(new Set());
    setCustomToolApprovals(extractHttpToolApprovalOverrides(inspected.manifest));
  }

  function openInstallModal() {
    if (loading || listFailed || busyAppId !== null || savingConfig) return;
    setInstallMode("url");
    setManifestUrlInput("");
    setManifestJsonInput("");
    setInspectedManifest(null);
    setInspectedUrl(null);
    setInstallDraft(null);
    setCustomBaseUrl("");
    setCustomWebhooks(new Set());
    setCustomVerifiedReads(new Set());
    setCustomToolApprovals({});
    setInstallError("");
    setInstalledSecret(null);
    setInstallOpen(true);
  }

  function closeInstallModal() {
    if (inspectingManifest || installingExternal) return;
    setInstallOpen(false);
    setInspectedManifest(null);
    setInspectedUrl(null);
    setInstallDraft(null);
    setCustomBaseUrl("");
    setCustomWebhooks(new Set());
    setCustomVerifiedReads(new Set());
    setCustomToolApprovals({});
    setInstallError("");
    setInstalledSecret(null);
  }

  async function fetchManifestFromUrl() {
    const trimmed = manifestUrlInput.trim();
    if (!trimmed) {
      setInstallError("Enter an app.json manifest URL.");
      return;
    }
    setInstallError("");
    setInspectingManifest(true);
    try {
      const inspected = await postExternalAppEndpoint(
        { op: "fetchManifest", url: trimmed },
        ExternalAppInspectResult,
      );
      resetCustomManifestInspection(inspected, trimmed);
    } catch (cause) {
      setInspectedManifest(null);
      setInspectedUrl(null);
      setInstallDraft(null);
      setInstallError(errorText(cause));
    } finally {
      setInspectingManifest(false);
    }
  }

  async function inspectManifestJson(rawText?: string) {
    const source = rawText ?? manifestJsonInput;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(source);
    } catch {
      setInstallError("Manifest JSON is invalid.");
      return;
    }
    setInstallError("");
    setInspectingManifest(true);
    try {
      const inspected = await postExternalAppEndpoint(
        { op: "inspectManifest", manifest: parsedJson },
        ExternalAppInspectResult,
      );
      resetCustomManifestInspection(inspected, null);
    } catch (cause) {
      setInspectedManifest(null);
      setInspectedUrl(null);
      setInstallDraft(null);
      setInstallError(errorText(cause));
    } finally {
      setInspectingManifest(false);
    }
  }

  async function handleInstallExternalApp() {
    if (!actions || !inspectedManifest || !installDraft || installingExternal)
      return;
    setInstallError("");
    let payload;
    try {
      const manifest = inspectedManifest.manifest;
      payload = isIntegrationPackV2(manifest)
        ? buildExternalInstallPayload(manifest, inspectedUrl, installDraft, {
            baseUrl: customBaseUrl || null,
            trustTier: "custom",
            enabledWebhookEvents: [...customWebhooks],
            confirmedVerifiedReads: [...customVerifiedReads],
            toolApprovalOverrides: customToolApprovals,
          })
        : buildExternalInstallPayload(manifest, inspectedUrl, installDraft);
    } catch (cause) {
      setInstallError(errorText(cause));
      return;
    }

    setInstallingExternal(true);
    try {
      const result = ExternalAppInstallResult.parse(
        await actions.execute(
          "workspace.externalApp.install",
          payload,
          crypto.randomUUID(),
        ),
      );
      setExternalApps((prev) =>
        [...prev, result.app].sort((a, b) => a.slug.localeCompare(b.slug)),
      );
      await syncBuiltInApps();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
      }
      await onInvalidate?.();
      setNotice(`${result.app.name} installed and enabled.`);
      if (result.webhookSecret) {
        setInstalledSecret({
          secret: result.webhookSecret,
          mcpUrl:
            typeof window !== "undefined"
              ? `${window.location.origin}${result.mcpPath}`
              : result.mcpPath,
          appName: result.app.name,
          inboundHookPath: result.app.inboundHookPath ?? null,
        });
      } else {
        setInstallOpen(false);
      }
    } catch (cause) {
      setInstallError(errorText(cause));
    } finally {
      setInstallingExternal(false);
    }
  }

  async function loadExternalDeliveries(appId: string) {
    if (!actions) return;
    setLoadingDeliveries(true);
    try {
      const list = z.array(ExternalAppDeliveryView).parse(
        await actions.execute("workspace.externalApp.deliveries", {
          appId,
          limit: 10,
        }),
      );
      setDeliveries(list);
    } catch {
      setDeliveries([]);
    } finally {
      setLoadingDeliveries(false);
    }
  }

  function openExternalDetails(app: ExternalAppView) {
    if (loading || listFailed || busyAppId !== null || savingConfig) return;
    setExtDrawerError("");
    setRotatedSecret(null);
    setConfirmRemove(false);
    setExtDraft(createConfigDraftFromFields(app.setupSchema, app.config));
    setExtBaseUrl(resolveExternalAppBaseUrl(app.manifest, app.baseUrl) ?? "");
    setExtEnabledWebhooks(new Set(app.enabledWebhookEvents ?? []));
    setExtToolApprovals(
      extractHttpToolApprovalOverrides(
        app.manifest,
        app.autonomyPolicy.toolApprovalOverrides,
      ),
    );
    setActiveExternalId(app.id);
    void loadExternalDeliveries(app.id);
  }

  function closeExternalDetails() {
    if (extDrawerBusy) return;
    setActiveExternalId(null);
    setExtDraft(null);
    setExtBaseUrl("");
    setExtEnabledWebhooks(new Set());
    setExtToolApprovals({});
    setExtDrawerError("");
    setRotatedSecret(null);
    setConfirmRemove(false);
    setDeliveries([]);
  }

  async function toggleExternalApp(app: ExternalAppView) {
    if (!actions || !canManage || busyAppId || extDrawerBusy) return;
    setBusyAppId(app.id);
    setError("");
    setExtDrawerError("");
    setNotice("");
    const actionName = app.enabled
      ? "workspace.externalApp.disable"
      : "workspace.externalApp.enable";
    try {
      const updated = ExternalAppView.parse(
        await actions.execute(
          actionName,
          { id: app.id, expectedVersion: app.rowVersion },
          crypto.randomUUID(),
        ),
      );
      setExternalApps((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      await syncBuiltInApps();
      if (typeof window !== "undefined") {
        window.dispatchEvent(new Event(BADGE_REFRESH_EVENT));
      }
      await onInvalidate?.();
      setNotice(`${updated.name} ${updated.enabled ? "enabled" : "disabled"}.`);
    } catch (cause) {
      const message = errorText(cause);
      setError(message);
      setExtDrawerError(message);
    } finally {
      setBusyAppId(null);
    }
  }

  async function saveExternalConfiguration() {
    if (!actions || !activeExternalApp || !extDraft || extDrawerBusy) return;
    setExtDrawerError("");
    setError("");
    setNotice("");
    let payload;
    try {
      payload = isIntegrationPackV2(activeExternalApp.manifest)
        ? buildExternalConfigurePayload(activeExternalApp, extDraft, {
            ...(activeExternalApp.manifest.instance.baseUrlEditable
              ? { baseUrl: extBaseUrl || null }
              : {}),
            enabledWebhookEvents: [...extEnabledWebhooks],
            toolApprovalOverrides: extToolApprovals,
          })
        : buildExternalConfigurePayload(activeExternalApp, extDraft);
    } catch (cause) {
      setExtDrawerError(errorText(cause));
      return;
    }

    setExtDrawerBusy(true);
    try {
      const updated = ExternalAppView.parse(
        await actions.execute(
          "workspace.externalApp.configure",
          payload,
          crypto.randomUUID(),
        ),
      );
      setExternalApps((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      setExtDraft(
        createConfigDraftFromFields(updated.setupSchema, updated.config),
      );
      setExtBaseUrl(
        resolveExternalAppBaseUrl(updated.manifest, updated.baseUrl) ?? "",
      );
      setExtEnabledWebhooks(new Set(updated.enabledWebhookEvents ?? []));
      setExtToolApprovals(
        extractHttpToolApprovalOverrides(
          updated.manifest,
          updated.autonomyPolicy.toolApprovalOverrides,
        ),
      );
      setNotice(`${updated.name} configuration saved.`);
    } catch (cause) {
      setExtDrawerError(errorText(cause));
    } finally {
      setExtDrawerBusy(false);
    }
  }

  async function rotateExternalSecret() {
    if (!actions || !activeExternalApp || extDrawerBusy) return;
    setExtDrawerError("");
    setExtDrawerBusy(true);
    try {
      const result = ExternalAppRotateSecretResult.parse(
        await actions.execute(
          "workspace.externalApp.rotateWebhookSecret",
          {
            id: activeExternalApp.id,
            expectedVersion: activeExternalApp.rowVersion,
          },
          crypto.randomUUID(),
        ),
      );
      setExternalApps((prev) =>
        prev.map((item) => (item.id === result.app.id ? result.app : item)),
      );
      setRotatedSecret(result.webhookSecret ?? null);
      setNotice(`${result.app.name} webhook secret rotated.`);
    } catch (cause) {
      setExtDrawerError(errorText(cause));
    } finally {
      setExtDrawerBusy(false);
    }
  }

  async function testExternalHealth() {
    if (!activeExternalApp || extDrawerBusy) return;
    setExtDrawerError("");
    setExtDrawerBusy(true);
    try {
      const updated = await postExternalAppEndpoint(
        { op: "testHealth", id: activeExternalApp.id },
        ExternalAppView,
      );
      setExternalApps((prev) =>
        prev.map((item) => (item.id === updated.id ? updated : item)),
      );
      setNotice(`${updated.name} health check: ${updated.healthStatus}.`);
    } catch (cause) {
      setExtDrawerError(errorText(cause));
    } finally {
      setExtDrawerBusy(false);
    }
  }

  async function removeExternalApp() {
    if (!actions || !activeExternalApp || extDrawerBusy) return;
    setExtDrawerError("");
    setExtDrawerBusy(true);
    try {
      const removed = ExternalAppView.parse(
        await actions.execute(
          "workspace.externalApp.remove",
          {
            id: activeExternalApp.id,
            expectedVersion: activeExternalApp.rowVersion,
          },
          crypto.randomUUID(),
        ),
      );
      setExternalApps((prev) => prev.filter((item) => item.id !== removed.id));
      closeExternalDetails();
      setNotice(`${removed.name} removed.`);
    } catch (cause) {
      setExtDrawerError(errorText(cause));
    } finally {
      setExtDrawerBusy(false);
    }
  }

  async function openDiffReview(app: ExternalAppView, catalogId?: string) {
    setDiffTargetApp(app);
    setDiffResult(null);
    setDiffError("");
    setDiffOpen(true);
    setDiffLoading(true);
    try {
      const res = await postExternalAppEndpoint(
        {
          op: "diffCatalogUpdate",
          appId: app.id,
          ...(catalogId ? { catalogId } : {}),
        },
        CatalogDiffUpdateResponse,
      );
      setDiffResult({ entry: res.entry, diff: res.diff });
    } catch (cause) {
      setDiffError(errorText(cause));
    } finally {
      setDiffLoading(false);
    }
  }

  function closeDiffReview() {
    if (diffLoading) return;
    setDiffOpen(false);
    setDiffTargetApp(null);
    setDiffResult(null);
    setDiffError("");
  }

  const subtitle = actions
    ? canManage
      ? "Manage starter and catalog applications enabled in this workspace."
      : "Only workspace owners can enable, disable, or configure applications."
    : "Starter applications are enabled by default; catalog applications can be enabled in a configured workspace.";

  const activeUpdateVersion = activeExternalApp
    ? resolveCatalogVersionAvailable(activeExternalApp, catalogEntries)
    : null;

  return (
    <section
      className="module-page notifications-page catalog-page"
      aria-labelledby="catalog-title"
    >
      <div className="page-heading">
        <div>
          <h1 id="catalog-title">App Catalog</h1>
          <p>{subtitle}</p>
        </div>
        {canManage && (
          <div className="toolbar-actions catalog-toolbar-actions">
            {externalAppsSupported && (
              <button
                type="button"
                className="primary"
                disabled={
                  loading || listFailed || busyAppId !== null || savingConfig
                }
                onClick={openInstallModal}
              >
                Install External App
              </button>
            )}
            <button
              className="quiet"
              type="button"
              disabled={loading || busyAppId !== null || savingConfig}
              onClick={() => {
                setNotice("");
                setRefreshTick((tick) => tick + 1);
              }}
            >
              Refresh
            </button>
          </div>
        )}
      </div>

      <div className="catalog-controls">
        <label className="catalog-search">
          <span className="sr-only">Search applications</span>
          <input
            type="search"
            aria-label="Search applications"
            placeholder="Search apps by name, category, or description…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        <div
          className="catalog-filters"
          role="group"
          aria-label="Filter applications by category"
        >
          <button
            type="button"
            className={`catalog-filter-button${filter === "all" ? " active" : ""}`}
            aria-pressed={filter === "all"}
            onClick={() => setFilter("all")}
          >
            All
          </button>
          <button
            type="button"
            className={`catalog-filter-button${filter === "starter" ? " active" : ""}`}
            aria-pressed={filter === "starter"}
            onClick={() => setFilter("starter")}
          >
            Starter
          </button>
          {CATALOG_CATEGORIES.map((category) => (
            <button
              key={category.id}
              type="button"
              className={`catalog-filter-button${filter === category.id ? " active" : ""}`}
              aria-pressed={filter === category.id}
              onClick={() => setFilter(category.id)}
            >
              {category.label}
            </button>
          ))}
        </div>
      </div>

      {error && (
        <p role="alert" className="catalog-alert">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="record-caption catalog-notice">
          {notice}
        </p>
      )}
      {loading && (
        <p role="status" className="record-caption">
          Loading applications…
        </p>
      )}

      {filter !== "starter" && (
        <section
          className="catalog-external-section"
          aria-labelledby="curated-integrations-heading"
          style={{ marginTop: 0, marginBottom: "24px" }}
        >
          <div className="notification-toolbar">
            <div>
              <h2 id="curated-integrations-heading">
                Curated Integrations Library
              </h2>
              <p>
                Connect audited Open Integration Packs with SHA-256 manifest
                verification, opt-in inbound webhooks, and human-reviewed
                outbound tools.{" "}
                <span className="catalog-field-help">
                  (Index: {catalogSource})
                </span>
              </p>
            </div>
          </div>
          {filteredCuratedEntries.length === 0 ? (
            <p className="empty-message">
              No curated integrations match your filters.
            </p>
          ) : (
            <ul className="catalog-grid" aria-label="Curated integrations">
              {filteredCuratedEntries.map((entry) => {
                const installed = externalAppBySlug.get(entry.id) ?? null;
                const ssoBadge = formatSsoSupportBadge(entry.ssoSupport);
                const toolSummary = curatedPackToolSummary(entry.id);
                const updateVersion = installed
                  ? resolveCatalogVersionAvailable(installed, catalogEntries)
                  : null;
                const titleId = `curated-pack-${entry.id}`;
                return (
                  <li key={entry.id}>
                    <article
                      className={`catalog-card${installed?.enabled ? " enabled" : ""}`}
                      aria-labelledby={titleId}
                      data-catalog-pack-id={entry.id}
                    >
                      <div className="catalog-card-head">
                        <div>
                          <h3 id={titleId}>
                            {entry.name}{" "}
                            <small className="catalog-ext-version">
                              v{entry.version}
                            </small>
                          </h3>
                          <div className="catalog-badges">
                            <span className="catalog-badge">
                              {APP_CATEGORY_LABELS[entry.category]}
                            </span>
                            <span
                              className="label-chip"
                              style={chipStyle(
                                entry.trustTier === "curated" ? "blue" : "gray",
                              )}
                            >
                              {entry.trustTier === "curated"
                                ? "Curated"
                                : entry.trustTier === "community"
                                  ? "Community"
                                  : "Custom"}
                            </span>
                            <span
                              className="label-chip"
                              style={chipStyle(ssoBadge.hue)}
                            >
                              {ssoBadge.label}
                            </span>
                            <span className="catalog-badge">
                              {toolSummary.label}
                            </span>
                            {installed && (
                              <span
                                className={`catalog-badge ${installed.enabled ? "catalog-badge-enabled" : "catalog-badge-disabled"}`}
                              >
                                {installed.enabled ? "Connected" : "Disabled"}
                              </span>
                            )}
                            {updateVersion && (
                              <span
                                className="label-chip"
                                style={chipStyle("amber")}
                              >
                                Update v{updateVersion}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      <p className="catalog-card-description">
                        {entry.description}
                      </p>
                      {canManage && externalAppsSupported && (
                        <div className="catalog-card-actions">
                          {installed ? (
                            <>
                              <button
                                type="button"
                                aria-describedby={titleId}
                                disabled={
                                  loading ||
                                  listFailed ||
                                  busyAppId !== null ||
                                  savingConfig
                                }
                                onClick={() => openExternalDetails(installed)}
                              >
                                Configure
                              </button>
                              {updateVersion && (
                                <button
                                  type="button"
                                  className="quiet"
                                  aria-describedby={titleId}
                                  disabled={
                                    loading || listFailed || busyAppId !== null
                                  }
                                  onClick={() =>
                                    void openDiffReview(installed, entry.id)
                                  }
                                >
                                  Inspect update diff
                                </button>
                              )}
                            </>
                          ) : (
                            <button
                              type="button"
                              className="primary"
                              aria-describedby={titleId}
                              disabled={
                                loading ||
                                listFailed ||
                                busyAppId !== null ||
                                savingConfig
                              }
                              onClick={() => void openCuratedConnect(entry)}
                            >
                              Connect
                            </button>
                          )}
                        </div>
                      )}
                    </article>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      <div className="notification-toolbar">
        <div>
          <h2>Applications</h2>
          <p>Built-in OwnEverything modules enabled in this workspace.</p>
        </div>
      </div>

      <ul className="catalog-grid" aria-label="Workspace applications">
        {filteredApps.map((app) => {
          const isBusy = busyAppId === app.id;
          const titleId = `catalog-app-${app.id}`;
          const AppIcon = iconByAppId.get(app.id) ?? SquaresFour;
          return (
            <li key={app.id}>
              <article
                className={`catalog-card${app.enabled ? " enabled" : ""}`}
                aria-labelledby={titleId}
                data-app-id={app.id}
              >
                <div className="catalog-card-head">
                  <span className="catalog-card-icon" aria-hidden="true">
                    <AppIcon size={18} />
                  </span>
                  <div>
                    <h3 id={titleId}>{app.name}</h3>
                    <div className="catalog-badges">
                      <span className="catalog-badge">
                        {APP_CATEGORY_LABELS[app.category]}
                      </span>
                      <span className="catalog-badge">
                        {app.starter ? "Starter" : "Catalog"}
                      </span>
                      <span
                        className={`catalog-badge ${app.enabled ? "catalog-badge-enabled" : "catalog-badge-disabled"}`}
                      >
                        {app.enabled ? "Enabled" : "Disabled"}
                      </span>
                      {canManage && app.configured && (
                        <span className="catalog-badge catalog-badge-configured">
                          Configured
                        </span>
                      )}
                    </div>
                  </div>
                </div>
                <p className="catalog-card-description">{app.description}</p>
                {canManage && (
                  <div className="catalog-card-actions">
                    <button
                      type="button"
                      className={app.enabled ? "quiet danger" : "primary"}
                      aria-describedby={titleId}
                      disabled={
                        loading ||
                        listFailed ||
                        busyAppId !== null ||
                        savingConfig
                      }
                      onClick={() => void toggleApp(app)}
                    >
                      {isBusy
                        ? app.enabled
                          ? "Disabling…"
                          : "Enabling…"
                        : app.enabled
                          ? "Disable"
                          : "Enable"}
                    </button>
                    {app.fields.length > 0 && (
                      <button
                        type="button"
                        aria-describedby={titleId}
                        disabled={
                          loading ||
                          listFailed ||
                          busyAppId !== null ||
                          savingConfig
                        }
                        onClick={() => openConfigure(app)}
                      >
                        Configure
                      </button>
                    )}
                  </div>
                )}
              </article>
            </li>
          );
        })}
      </ul>

      {filteredApps.length === 0 && !loading && (
        <p className="empty-message">No applications match your filters.</p>
      )}

      {canManage && externalAppsSupported && (
        <section
          className="catalog-external-section"
          aria-labelledby="external-apps-heading"
        >
          <div className="notification-toolbar">
            <div>
              <h2 id="external-apps-heading">External Applications</h2>
              <p>
                Connected integration packs and custom extensions with signed
                webhooks, external tools, and role-scoped workspace actions.
              </p>
            </div>
          </div>
          {filteredExternalApps.length === 0 ? (
            <p className="empty-message">
              {externalApps.length === 0
                ? "No external applications installed yet."
                : "No external applications match your filters."}
            </p>
          ) : (
            <ul className="catalog-grid" aria-label="External applications">
              {filteredExternalApps.map((extApp) => {
                const isBusy = busyAppId === extApp.id;
                const titleId = `catalog-external-app-${extApp.id}`;
                const extBaseUrl = resolveExternalAppBaseUrl(
                  extApp.manifest,
                  extApp.baseUrl,
                );
                const updateVersion = resolveCatalogVersionAvailable(
                  extApp,
                  catalogEntries,
                );
                const ssoBadge = extApp.ssoSupport
                  ? formatSsoSupportBadge(extApp.ssoSupport)
                  : null;
                return (
                  <li key={extApp.id}>
                    <article
                      className={`catalog-card${extApp.enabled ? " enabled" : ""}`}
                      aria-labelledby={titleId}
                      data-external-app-id={extApp.id}
                    >
                      <div className="catalog-card-head">
                        <div>
                          <h3 id={titleId}>
                            {extApp.name}{" "}
                            <small className="catalog-ext-version">
                              v{extApp.version}
                            </small>
                          </h3>
                          <div className="catalog-badges">
                            <span className="catalog-badge">
                              {APP_CATEGORY_LABELS[extApp.category]}
                            </span>
                            {extApp.trustTier === "curated" ? (
                              <span
                                className="label-chip"
                                style={chipStyle("blue")}
                              >
                                Curated
                              </span>
                            ) : (
                              <span className="catalog-badge">External</span>
                            )}
                            {ssoBadge && (
                              <span
                                className="label-chip"
                                style={chipStyle(ssoBadge.hue)}
                              >
                                {ssoBadge.label}
                              </span>
                            )}
                            <span
                              className={`catalog-badge ${extApp.enabled ? "catalog-badge-enabled" : "catalog-badge-disabled"}`}
                            >
                              {extApp.enabled ? "Enabled" : "Disabled"}
                            </span>
                            {extApp.configured && (
                              <span className="catalog-badge catalog-badge-configured">
                                Configured
                              </span>
                            )}
                            <span className="catalog-badge">
                              Health: {extApp.healthStatus}
                            </span>
                            {updateVersion && (
                              <span
                                className="label-chip"
                                style={chipStyle("amber")}
                              >
                                Update v{updateVersion}
                              </span>
                            )}
                          </div>
                        </div>
                      </div>
                      <p className="catalog-card-description">
                        {extApp.description || extBaseUrl || extApp.slug}
                      </p>
                      {extBaseUrl && (
                        <p className="catalog-field-help">
                          <code>{extBaseUrl}</code>
                        </p>
                      )}
                      <div className="catalog-card-actions">
                        <button
                          type="button"
                          className={extApp.enabled ? "quiet danger" : "primary"}
                          aria-describedby={titleId}
                          disabled={loading || listFailed || busyAppId !== null}
                          onClick={() => void toggleExternalApp(extApp)}
                        >
                          {isBusy
                            ? extApp.enabled
                              ? "Disabling…"
                              : "Enabling…"
                            : extApp.enabled
                              ? "Disable"
                              : "Enable"}
                        </button>
                        <button
                          type="button"
                          aria-describedby={titleId}
                          disabled={loading || listFailed || busyAppId !== null}
                          onClick={() => openExternalDetails(extApp)}
                        >
                          Configure
                        </button>
                        {updateVersion && (
                          <button
                            type="button"
                            className="quiet"
                            aria-describedby={titleId}
                            disabled={
                              loading || listFailed || busyAppId !== null
                            }
                            onClick={() => void openDiffReview(extApp)}
                          >
                            Inspect update diff
                          </button>
                        )}
                      </div>
                    </article>
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}

      {configuringApp && draft && (
        <Dialog
          ref={dialogRef}
          className="catalog-drawer"
          aria-labelledby="catalog-drawer-title"
          aria-busy={savingConfig}
          onCancel={(event) => {
            event.preventDefault();
            closeConfigure();
          }}
          onClose={() => {
            if (!savingConfig) {
              setConfiguringAppId(null);
              setDraft(null);
              setDrawerError("");
            }
          }}
        >
          <h2 id="catalog-drawer-title">Configure {configuringApp.name}</h2>
          <p>{configuringApp.description}</p>
          {drawerError && (
            <p role="alert" className="catalog-alert">
              {drawerError}
            </p>
          )}
          <form
            className="catalog-drawer-form"
            onSubmit={(event) => {
              event.preventDefault();
              void saveConfiguration();
            }}
          >
            <SetupFieldsEditor
              fields={configuringApp.fields}
              secretKeys={configuringApp.secretKeys}
              draft={draft}
              setDraft={setDraft}
              disabled={savingConfig}
            />
            <div className="dialog-actions">
              <button
                className="quiet"
                type="button"
                disabled={savingConfig}
                onClick={closeConfigure}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="primary"
                disabled={savingConfig}
              >
                {savingConfig ? "Saving…" : "Save configuration"}
              </button>
            </div>
          </form>
        </Dialog>
      )}

      {connectOpen && (
        <Dialog
          ref={connectDialogRef}
          className="catalog-drawer"
          aria-labelledby="curated-connect-title"
          aria-busy={loadingCuratedEntry || connectingCurated}
          onCancel={(event) => {
            event.preventDefault();
            closeCuratedConnect();
          }}
          onClose={() => {
            if (!loadingCuratedEntry && !connectingCurated) {
              setConnectOpen(false);
              setCuratedInspect(null);
              setCuratedDraft(null);
              setConnectError("");
              setConnectedPackResult(null);
            }
          }}
        >
          <h2 id="curated-connect-title">
            {curatedInspect
              ? `Connect ${curatedInspect.entry.name}`
              : "Connect integration"}
          </h2>

          {connectError && (
            <p role="alert" className="catalog-alert">
              {connectError}
            </p>
          )}

          {loadingCuratedEntry && (
            <p role="status" className="catalog-field-help">
              Verifying SHA-256 digest and loading manifest…
            </p>
          )}

          {connectedPackResult ? (
            <div className="catalog-drawer-form">
              <p>
                <strong>{connectedPackResult.appName}</strong> is connected and
                enabled.
              </p>
              {connectedPackResult.inboundHookPath && (
                <InboundHookUrlBox
                  inboundHookPath={connectedPackResult.inboundHookPath}
                />
              )}
              <div className="dialog-actions">
                <button
                  type="button"
                  className="primary"
                  onClick={closeCuratedConnect}
                >
                  Done
                </button>
              </div>
            </div>
          ) : (
            curatedInspect &&
            curatedDraft && (
              <form
                className="catalog-drawer-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleConnectCuratedPack();
                }}
              >
                <div className="catalog-badges">
                  <span className="label-chip" style={chipStyle("blue")}>
                    Curated
                  </span>
                  <span
                    className="label-chip"
                    style={chipStyle(
                      formatSsoSupportBadge(curatedInspect.entry.ssoSupport).hue,
                    )}
                  >
                    {
                      formatSsoSupportBadge(curatedInspect.entry.ssoSupport)
                        .label
                    }
                  </span>
                  <span className="catalog-badge">
                    v{curatedInspect.entry.version}
                  </span>
                  <span className="catalog-badge">
                    SHA-256 verified ({curatedInspect.entry.sha256.slice(0, 12)}
                    …)
                  </span>
                </div>
                <p className="catalog-card-description">
                  {curatedInspect.manifest.description}
                </p>

                {isIntegrationPackV2(curatedInspect.manifest) && (
                  <div className="catalog-field">
                    <label>
                      Instance Base URL
                      <input
                        type="url"
                        value={curatedBaseUrl}
                        disabled={
                          connectingCurated ||
                          !curatedInspect.manifest.instance.baseUrlEditable
                        }
                        placeholder={
                          curatedInspect.manifest.instance.defaultBaseUrl ??
                          "https://example.com"
                        }
                        onChange={(event) =>
                          setCuratedBaseUrl(event.target.value)
                        }
                      />
                    </label>
                    <small className="catalog-field-help">
                      {curatedInspect.manifest.instance.baseUrlEditable
                        ? "Point this at your cloud or self-hosted instance URL."
                        : "Fixed endpoint defined by the integration pack."}
                    </small>
                  </div>
                )}

                {resolveExternalAppFields(curatedInspect.manifest).length >
                  0 && (
                  <SetupFieldsEditor
                    fields={resolveExternalAppFields(curatedInspect.manifest)}
                    secretKeys={[]}
                    draft={curatedDraft}
                    setDraft={setCuratedDraft}
                    disabled={connectingCurated}
                  />
                )}

                <InboundWebhookEventsEditor
                  manifest={curatedInspect.manifest}
                  enabledEvents={curatedWebhooks}
                  disabled={connectingCurated}
                  onToggle={(slug, enabled) => {
                    setCuratedWebhooks((prev) => {
                      const next = new Set(prev);
                      if (enabled) next.add(slug);
                      else next.delete(slug);
                      return next;
                    });
                  }}
                />

                <ToolApprovalOverridesEditor
                  manifest={curatedInspect.manifest}
                  trustTier={curatedInspect.entry.trustTier}
                  toolApprovals={curatedToolApprovals}
                  disabled={connectingCurated}
                  onToggleApproval={(canonical, alwaysApprove) => {
                    setCuratedToolApprovals((prev) => ({
                      ...prev,
                      [canonical]: alwaysApprove ? "always_approve" : "auto",
                    }));
                  }}
                />

                <div className="dialog-actions">
                  <button
                    className="quiet"
                    type="button"
                    disabled={connectingCurated}
                    onClick={closeCuratedConnect}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className="primary"
                    disabled={connectingCurated}
                  >
                    {connectingCurated
                      ? "Connecting…"
                      : `Connect ${curatedInspect.entry.name}`}
                  </button>
                </div>
              </form>
            )
          )}

          {!loadingCuratedEntry && !curatedInspect && !connectedPackResult && (
            <div className="dialog-actions">
              <button
                className="quiet"
                type="button"
                onClick={closeCuratedConnect}
              >
                Close
              </button>
            </div>
          )}
        </Dialog>
      )}

      {installOpen && (
        <Dialog
          ref={installDialogRef}
          className="catalog-drawer"
          aria-labelledby="catalog-install-title"
          aria-busy={inspectingManifest || installingExternal}
          onCancel={(event) => {
            event.preventDefault();
            closeInstallModal();
          }}
          onClose={() => {
            if (!inspectingManifest && !installingExternal) {
              setInstallOpen(false);
              setInspectedManifest(null);
              setInspectedUrl(null);
              setInstallDraft(null);
              setInstallError("");
              setInstalledSecret(null);
            }
          }}
        >
          <h2 id="catalog-install-title">Install External App</h2>
          {installedSecret ? (
            <div className="catalog-drawer-form">
              <p>
                <strong>{installedSecret.appName}</strong> is installed and
                enabled.
              </p>
              {installedSecret.inboundHookPath && (
                <InboundHookUrlBox
                  inboundHookPath={installedSecret.inboundHookPath}
                />
              )}
              <OneTimeWebhookSecretBanner
                secret={installedSecret.secret}
                mcpUrl={installedSecret.mcpUrl}
                onDismiss={closeInstallModal}
              />
            </div>
          ) : (
            <div className="catalog-drawer-form">
              <p>
                Import a custom <code>app.json</code> manifest from an HTTP URL
                or paste/upload JSON. Every custom pack goes through an
                unverified trust review before installation.
              </p>
              <div
                className="catalog-mode-tabs"
                role="group"
                aria-label="Manifest import mode"
              >
                <button
                  type="button"
                  className={`catalog-filter-button${installMode === "url" ? " active" : ""}`}
                  aria-pressed={installMode === "url"}
                  onClick={() => {
                    setInstallMode("url");
                    setInstallError("");
                  }}
                >
                  Manifest URL
                </button>
                <button
                  type="button"
                  className={`catalog-filter-button${installMode === "json" ? " active" : ""}`}
                  aria-pressed={installMode === "json"}
                  onClick={() => {
                    setInstallMode("json");
                    setInstallError("");
                  }}
                >
                  Paste / Upload app.json
                </button>
              </div>

              {installError && (
                <p role="alert" className="catalog-alert">
                  {installError}
                </p>
              )}

              {installMode === "url" ? (
                <div className="catalog-field">
                  <label>
                    Manifest URL
                    <input
                      type="url"
                      placeholder="http://127.0.0.1:4100/app.json"
                      value={manifestUrlInput}
                      disabled={inspectingManifest || installingExternal}
                      onChange={(event) =>
                        setManifestUrlInput(event.target.value)
                      }
                    />
                  </label>
                  <div className="catalog-card-actions">
                    <button
                      type="button"
                      disabled={inspectingManifest || installingExternal}
                      onClick={() => void fetchManifestFromUrl()}
                    >
                      {inspectingManifest ? "Fetching…" : "Fetch manifest"}
                    </button>
                  </div>
                </div>
              ) : (
                <div className="catalog-field">
                  <label>
                    Manifest JSON (app.json)
                    <textarea
                      rows={8}
                      spellCheck={false}
                      value={manifestJsonInput}
                      disabled={inspectingManifest || installingExternal}
                      onChange={(event) =>
                        setManifestJsonInput(event.target.value)
                      }
                    />
                  </label>
                  <label>
                    Upload app.json
                    <input
                      type="file"
                      accept=".json,application/json"
                      disabled={inspectingManifest || installingExternal}
                      onChange={(event) => {
                        const file = event.target.files?.[0];
                        if (!file) return;
                        void file.text().then((content) => {
                          setManifestJsonInput(content);
                          void inspectManifestJson(content);
                        });
                      }}
                    />
                  </label>
                  <div className="catalog-card-actions">
                    <button
                      type="button"
                      disabled={inspectingManifest || installingExternal}
                      onClick={() => void inspectManifestJson()}
                    >
                      {inspectingManifest ? "Inspecting…" : "Inspect manifest"}
                    </button>
                  </div>
                </div>
              )}

              {inspectedManifest && installDraft && customTrustReview && (
                <div className="catalog-manifest-preview">
                  <div
                    className="catalog-alert"
                    data-testid="unverified-trust-review"
                  >
                    <strong>{customTrustReview.warningTitle}</strong> — This
                    manifest is not from the audited Curated Integrations
                    Library. Verify the target host, HTTP tools and effective
                    risk floors, inbound webhooks, and requested workspace
                    actions before installing.
                  </div>

                  <h3>
                    {inspectedManifest.manifest.name}{" "}
                    <small>v{inspectedManifest.manifest.version}</small>
                  </h3>
                  {inspectedManifest.manifest.description && (
                    <p className="catalog-card-description">
                      {inspectedManifest.manifest.description}
                    </p>
                  )}

                  <dl className="approval-details-grid">
                    <dt>ID</dt>
                    <dd>
                      <code>{inspectedManifest.manifest.id}</code>
                    </dd>
                    <dt>Target host</dt>
                    <dd>
                      <code>
                        {customTrustReview.targetHost ?? "Configured on install"}
                      </code>
                    </dd>
                    <dt>Base URL</dt>
                    <dd>
                      <code>
                        {customTrustReview.targetBaseUrl ??
                          "Configured on install"}
                      </code>
                    </dd>
                    <dt>Webhook</dt>
                    <dd>
                      <code>
                        {resolveExternalAppWebhookPath(
                          inspectedManifest.manifest,
                        ) ??
                          (customTrustReview.inboundWebhooks.length > 0
                            ? `${customTrustReview.inboundWebhooks.length} inbound hook(s)`
                            : "None")}
                      </code>
                    </dd>
                    <dt>Health</dt>
                    <dd>
                      <code>
                        {resolveExternalAppHealthPath(
                          inspectedManifest.manifest,
                        ) ?? "None"}
                      </code>
                    </dd>
                    <dt>Subscribes</dt>
                    <dd>
                      {inspectedManifest.manifest.subscribes.length
                        ? inspectedManifest.manifest.subscribes.join(", ")
                        : "None"}
                    </dd>
                  </dl>

                  {isIntegrationPackV2(inspectedManifest.manifest) && (
                    <div className="catalog-field">
                      <label>
                        Instance Base URL
                        <input
                          type="url"
                          value={customBaseUrl}
                          disabled={
                            installingExternal ||
                            !inspectedManifest.manifest.instance.baseUrlEditable
                          }
                          placeholder={
                            inspectedManifest.manifest.instance.defaultBaseUrl ??
                            "https://example.com"
                          }
                          onChange={(event) =>
                            setCustomBaseUrl(event.target.value)
                          }
                        />
                      </label>
                    </div>
                  )}

                  {isIntegrationPackV2(inspectedManifest.manifest) && (
                    <>
                      <ToolApprovalOverridesEditor
                        manifest={inspectedManifest.manifest}
                        trustTier="custom"
                        confirmedVerifiedReads={customVerifiedReads}
                        onToggleVerifiedRead={(toolName, confirmed) => {
                          setCustomVerifiedReads((prev) => {
                            const next = new Set(prev);
                            if (confirmed) next.add(toolName);
                            else next.delete(toolName);
                            return next;
                          });
                        }}
                        toolApprovals={customToolApprovals}
                        disabled={installingExternal}
                        onToggleApproval={(canonical, alwaysApprove) => {
                          setCustomToolApprovals((prev) => ({
                            ...prev,
                            [canonical]: alwaysApprove
                              ? "always_approve"
                              : "auto",
                          }));
                        }}
                      />

                      <InboundWebhookEventsEditor
                        manifest={inspectedManifest.manifest}
                        enabledEvents={customWebhooks}
                        disabled={installingExternal}
                        onToggle={(slug, enabled) => {
                          setCustomWebhooks((prev) => {
                            const next = new Set(prev);
                            if (enabled) next.add(slug);
                            else next.delete(slug);
                            return next;
                          });
                        }}
                      />
                    </>
                  )}

                  <h4>Requested MCP Capabilities</h4>
                  <CapabilitiesTable
                    capabilities={inspectedManifest.capabilities}
                  />

                  {resolveExternalAppFields(inspectedManifest.manifest).length >
                    0 && (
                    <div className="catalog-drawer-form">
                      <h4>Initial Setup</h4>
                      <SetupFieldsEditor
                        fields={resolveExternalAppFields(
                          inspectedManifest.manifest,
                        )}
                        secretKeys={[]}
                        draft={installDraft}
                        setDraft={setInstallDraft}
                        disabled={installingExternal}
                      />
                    </div>
                  )}

                  <div className="dialog-actions">
                    <button
                      className="quiet"
                      type="button"
                      disabled={installingExternal}
                      onClick={closeInstallModal}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      className="primary"
                      disabled={installingExternal}
                      onClick={() => void handleInstallExternalApp()}
                    >
                      {installingExternal ? "Installing…" : "Install"}
                    </button>
                  </div>
                </div>
              )}

              {!inspectedManifest && (
                <div className="dialog-actions">
                  <button
                    className="quiet"
                    type="button"
                    disabled={inspectingManifest}
                    onClick={closeInstallModal}
                  >
                    Cancel
                  </button>
                </div>
              )}
            </div>
          )}
        </Dialog>
      )}

      {activeExternalApp && extDraft && (
        <Dialog
          ref={extDialogRef}
          className="catalog-drawer"
          aria-labelledby="catalog-ext-drawer-title"
          aria-busy={extDrawerBusy}
          onCancel={(event) => {
            event.preventDefault();
            closeExternalDetails();
          }}
          onClose={() => {
            if (!extDrawerBusy) {
              setActiveExternalId(null);
              setExtDraft(null);
              setExtDrawerError("");
              setRotatedSecret(null);
              setConfirmRemove(false);
              setDeliveries([]);
            }
          }}
        >
          <h2 id="catalog-ext-drawer-title">
            {activeExternalApp.name} v{activeExternalApp.version}
          </h2>
          <p>
            {activeExternalApp.description ||
              resolveExternalAppBaseUrl(
                activeExternalApp.manifest,
                activeExternalApp.baseUrl,
              ) ||
              activeExternalApp.slug}
          </p>
          {extDrawerError && (
            <p role="alert" className="catalog-alert">
              {extDrawerError}
            </p>
          )}
          {rotatedSecret && (
            <OneTimeWebhookSecretBanner
              secret={rotatedSecret}
              mcpUrl={mcpUrl}
              onDismiss={() => setRotatedSecret(null)}
            />
          )}
          {activeUpdateVersion && (
            <div className="catalog-secret-banner">
              <h3>Catalog update available (v{activeUpdateVersion})</h3>
              <p>
                Installed packs stay pinned to your snapshot until you inspect
                and approve changes.
              </p>
              <div className="catalog-card-actions">
                <button
                  type="button"
                  onClick={() => void openDiffReview(activeExternalApp)}
                >
                  Inspect update diff
                </button>
              </div>
            </div>
          )}

          <div className="catalog-drawer-form">
            {activeExternalApp.inboundHookPath && (
              <InboundHookUrlBox
                inboundHookPath={activeExternalApp.inboundHookPath}
              />
            )}

            <dl className="approval-details-grid">
              <dt>Slug</dt>
              <dd>
                <code>{activeExternalApp.slug}</code>
              </dd>
              <dt>Agent ID</dt>
              <dd>
                <code>{activeExternalApp.agentId}</code>
              </dd>
              <dt>Base URL</dt>
              <dd>
                <code>
                  {resolveExternalAppBaseUrl(
                    activeExternalApp.manifest,
                    activeExternalApp.baseUrl,
                  ) ?? "Not set"}
                </code>
              </dd>
              <dt>MCP URL</dt>
              <dd>
                <code>{mcpUrl}</code>
              </dd>
              <dt>Webhook secret</dt>
              <dd>
                {activeExternalApp.hasWebhookSecret
                  ? `Configured (v${activeExternalApp.webhookSecretVersion} — hidden)`
                  : "Not set"}
              </dd>
              <dt>Health</dt>
              <dd>
                {activeExternalApp.healthStatus}
                {activeExternalApp.lastHealthError
                  ? ` — ${activeExternalApp.lastHealthError}`
                  : ""}
              </dd>
              <dt>Subscribes</dt>
              <dd>
                {activeExternalApp.subscribes.length
                  ? activeExternalApp.subscribes.join(", ")
                  : "None"}
              </dd>
            </dl>

            <div className="catalog-card-actions">
              <button
                type="button"
                className={activeExternalApp.enabled ? "danger" : "primary"}
                disabled={extDrawerBusy}
                onClick={() => void toggleExternalApp(activeExternalApp)}
              >
                {activeExternalApp.enabled ? "Disable" : "Enable"}
              </button>
              <button
                type="button"
                disabled={extDrawerBusy}
                onClick={() => void testExternalHealth()}
              >
                Test health
              </button>
              <button
                type="button"
                disabled={extDrawerBusy}
                onClick={() => void rotateExternalSecret()}
              >
                Rotate webhook secret
              </button>
              {!confirmRemove ? (
                <button
                  className="danger"
                  type="button"
                  disabled={extDrawerBusy}
                  onClick={() => setConfirmRemove(true)}
                >
                  Remove
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="danger primary"
                    disabled={extDrawerBusy}
                    onClick={() => void removeExternalApp()}
                  >
                    Confirm remove
                  </button>
                  <button
                    className="quiet"
                    type="button"
                    disabled={extDrawerBusy}
                    onClick={() => setConfirmRemove(false)}
                  >
                    Cancel remove
                  </button>
                </>
              )}
            </div>

            {(activeExternalApp.setupSchema.length > 0 ||
              isIntegrationPackV2(activeExternalApp.manifest)) && (
              <form
                className="catalog-drawer-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void saveExternalConfiguration();
                }}
              >
                <h3>Setup &amp; Secrets</h3>
                {isIntegrationPackV2(activeExternalApp.manifest) &&
                  activeExternalApp.manifest.instance.baseUrlEditable && (
                    <div className="catalog-field">
                      <label>
                        Instance Base URL
                        <input
                          type="url"
                          value={extBaseUrl}
                          disabled={extDrawerBusy}
                          onChange={(event) =>
                            setExtBaseUrl(event.target.value)
                          }
                        />
                      </label>
                    </div>
                  )}
                {activeExternalApp.setupSchema.length > 0 && (
                  <SetupFieldsEditor
                    fields={activeExternalApp.setupSchema}
                    secretKeys={activeExternalApp.secretKeys}
                    draft={extDraft}
                    setDraft={setExtDraft}
                    disabled={extDrawerBusy}
                  />
                )}
                <InboundWebhookEventsEditor
                  manifest={activeExternalApp.manifest}
                  enabledEvents={extEnabledWebhooks}
                  disabled={extDrawerBusy}
                  onToggle={(slug, enabled) => {
                    setExtEnabledWebhooks((prev) => {
                      const next = new Set(prev);
                      if (enabled) next.add(slug);
                      else next.delete(slug);
                      return next;
                    });
                  }}
                />
                <ToolApprovalOverridesEditor
                  manifest={activeExternalApp.manifest}
                  trustTier={activeExternalApp.trustTier ?? "custom"}
                  toolApprovals={extToolApprovals}
                  disabled={extDrawerBusy}
                  onToggleApproval={(canonical, alwaysApprove) => {
                    setExtToolApprovals((prev) => ({
                      ...prev,
                      [canonical]: alwaysApprove ? "always_approve" : "auto",
                    }));
                  }}
                />
                <div className="dialog-actions">
                  <button
                    type="submit"
                    className="primary"
                    disabled={extDrawerBusy}
                  >
                    {extDrawerBusy ? "Saving…" : "Save configuration"}
                  </button>
                </div>
              </form>
            )}

            <div>
              <h3>Capabilities &amp; Risk Tiers</h3>
              <CapabilitiesTable capabilities={activeExternalApp.capabilities} />
            </div>

            <div>
              <h3>Recent Webhook Deliveries</h3>
              {loadingDeliveries ? (
                <p className="catalog-field-help">Loading deliveries…</p>
              ) : deliveries.length === 0 ? (
                <p className="catalog-field-help">No webhook deliveries yet.</p>
              ) : (
                <ul className="catalog-deliveries-list">
                  {deliveries.map((d) => (
                    <li key={d.id}>
                      <code>{d.eventType}</code> · <strong>{d.status}</strong> (
                      {d.attempts} attempt{d.attempts === 1 ? "" : "s"}
                      {d.httpStatus !== null ? `, HTTP ${d.httpStatus}` : ""})
                      {d.lastError ? ` — ${d.lastError}` : ""}
                    </li>
                  ))}
                </ul>
              )}
            </div>

            <div className="dialog-actions">
              <button
                className="quiet"
                type="button"
                disabled={extDrawerBusy}
                onClick={closeExternalDetails}
              >
                Close
              </button>
            </div>
          </div>
        </Dialog>
      )}

      {diffOpen && diffTargetApp && (
        <Dialog
          ref={diffDialogRef}
          className="catalog-drawer"
          aria-labelledby="catalog-diff-title"
          aria-busy={diffLoading}
          onCancel={(event) => {
            event.preventDefault();
            closeDiffReview();
          }}
          onClose={() => {
            if (!diffLoading) {
              setDiffOpen(false);
              setDiffTargetApp(null);
              setDiffResult(null);
              setDiffError("");
            }
          }}
        >
          <h2 id="catalog-diff-title">
            Upstream update diff: {diffTargetApp.name}
          </h2>
          <p className="catalog-field-help">
            Installed manifests are snapshotted and never mutated silently.
            Review every upstream change below before deciding whether to update.
          </p>

          {diffError && (
            <p role="alert" className="catalog-alert">
              {diffError}
            </p>
          )}
          {diffLoading && (
            <p role="status" className="catalog-field-help">
              Verifying SHA-256 and computing manifest diff…
            </p>
          )}

          {diffResult && (
            <div className="catalog-drawer-form">
              <div className="catalog-badges">
                <span className="catalog-badge">
                  Installed: v{diffTargetApp.version}
                </span>
                <span className="catalog-badge">
                  Upstream: v{diffResult.entry.version}
                </span>
                <span className="catalog-badge">
                  SHA-256: {diffResult.entry.sha256.slice(0, 12)}…
                </span>
              </div>

              {!diffResult.diff.hasChanges ? (
                <p className="catalog-field-help">
                  Installed snapshot matches the upstream catalog manifest with
                  no structural differences.
                </p>
              ) : (
                <>
                  <ul className="catalog-deliveries-list">
                    {summarizeManifestDiff(diffResult.diff).map((line) => (
                      <li key={line}>{line}</li>
                    ))}
                  </ul>

                  {diffResult.diff.addedTools.length > 0 && (
                    <div>
                      <h4>Added tools</h4>
                      <div className="catalog-capabilities-wrap">
                        <table className="catalog-capabilities-table">
                          <thead>
                            <tr>
                              <th>Tool</th>
                              <th>Method</th>
                              <th>Risk tier</th>
                              <th>Default approval</th>
                            </tr>
                          </thead>
                          <tbody>
                            {diffResult.diff.addedTools.map((tool) => (
                              <tr key={tool.name}>
                                <td>
                                  <code>{tool.name}</code>
                                </td>
                                <td>
                                  <code>{tool.method}</code>
                                </td>
                                <td>
                                  <span
                                    className={`approval-tier tier-${tool.riskTier}`}
                                  >
                                    {tool.riskTier}
                                  </span>
                                </td>
                                <td>{tool.defaultApproval}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {diffResult.diff.changedTools.length > 0 && (
                    <div>
                      <h4>Changed tool risk tiers</h4>
                      <ul className="catalog-deliveries-list">
                        {diffResult.diff.changedTools.map((tool) => (
                          <li key={tool.name}>
                            <code>{tool.name}</code>:{" "}
                            <span
                              className={`approval-tier tier-${tool.fromRisk}`}
                            >
                              {tool.fromRisk}
                            </span>{" "}
                            →{" "}
                            <span
                              className={`approval-tier tier-${tool.toRisk}`}
                            >
                              {tool.toRisk}
                            </span>
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          <div className="dialog-actions">
            <button
              className="quiet"
              type="button"
              disabled={diffLoading}
              onClick={closeDiffReview}
            >
              Close
            </button>
          </div>
        </Dialog>
      )}
    </section>
  );
}

function CatalogPage(props: ModulePageProps) {
  const { workspace, host } = useHostContext();
  const router = useRouter();
  return (
    <CatalogContent
      workspace={workspace}
      modules={host.modules}
      actions={props.actions}
      Dialog={props.Dialog}
      confirm={props.confirm}
      onInvalidate={() => router.invalidate()}
    />
  );
}

export const webModule: WebModule = {
  manifest: catalogManifest,
  title: "App Catalog",
  description: "Enable, disable, and configure workspace applications.",
  viewLabel: "Catalog",
  icon: SquaresFour,
  component: CatalogPage,
};
