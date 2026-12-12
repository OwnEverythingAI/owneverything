import "./catalog.css";
import {
  Fragment,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from "react";
import { useRouter } from "@tanstack/react-router";
import { ArrowCircleUp } from "@phosphor-icons/react/ArrowCircleUp";
import { ArrowSquareOut } from "@phosphor-icons/react/ArrowSquareOut";
import { CheckCircle } from "@phosphor-icons/react/CheckCircle";
import { Cube } from "@phosphor-icons/react/Cube";
import { GearSix } from "@phosphor-icons/react/GearSix";
import { Info } from "@phosphor-icons/react/Info";
import { MagnifyingGlass } from "@phosphor-icons/react/MagnifyingGlass";
import { Plugs } from "@phosphor-icons/react/Plugs";
import { PlugsConnected } from "@phosphor-icons/react/PlugsConnected";
import { Plus } from "@phosphor-icons/react/Plus";
import { Sparkle } from "@phosphor-icons/react/Sparkle";
import { SquaresFour } from "@phosphor-icons/react/SquaresFour";
import { Star } from "@phosphor-icons/react/Star";
import { Tag } from "@phosphor-icons/react/Tag";
import { Trash } from "@phosphor-icons/react/Trash";
import { Warning } from "@phosphor-icons/react/Warning";
import { WarningCircle } from "@phosphor-icons/react/WarningCircle";
import { X } from "@phosphor-icons/react/X";
import { Switch } from "@owneverything/ui";
import { z } from "zod";
import {
  CustomModuleView,
  ExternalAppCatalogState,
  ExternalAppDeliveryView,
  ExternalAppInspectResult,
  ExternalAppInstallResult,
  ExternalAppRotateSecretResult,
  ExternalAppView,
  PLUGIN_API_VERSION,
  WorkspaceAppView,
  buildDemoCustomModules,
  effectiveHttpToolRiskTier,
  isIntegrationPackV2,
  resolveExternalAppBaseUrl,
  resolveExternalAppFields,
  resolveExternalAppHealthPath,
  resolveExternalAppWebhookPath,
  type ActionRiskTier,
  type AppCategory,
  type AppConfigField,
  type ExternalAppCapability,
  type ExternalAppManifest,
  type ExternalToolApprovalMode,
  type IntegrationCatalogEntry,
  type IntegrationPackSsoSupport,
  type IntegrationPackTrustTier,
  type PluginManifest,
} from "@owneverything/contracts";
import {
  BADGE_REFRESH_EVENT,
  errorText,
  formatDateTime,
  type ActionClient,
  type ModulePageProps,
  type WebModule,
} from "@owneverything/core/web";
import {
  APP_CATEGORY_LABELS,
  CATALOG_CATEGORIES,
  CATALOG_OPERATING_MODES,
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
  filterCatalogAppsByStatus,
  filterCuratedCatalogEntries,
  filterExternalApps,
  formatSsoSupportBadge,
  resolveCatalogVersionAvailable,
  sortCatalogApps,
  type CatalogConfigDraft,
  type CatalogFilter,
  type CatalogOperatingMode,
  type CatalogSortMode,
  type CatalogStatusFilter,
  type ExternalAppManifestDiffView,
} from "./catalog-model.ts";
import { useHostContext, type WorkspaceStatus } from "./context.ts";
import { CustomModuleBuilderDialog } from "./custom-module-builder.tsx";
import { iconForCustomModule } from "./custom-module-icons.ts";
import { WorkspaceDialog } from "./shell/workspace-dialog.tsx";

export {
  APP_CATEGORY_LABELS,
  CATALOG_CATEGORIES,
  CATALOG_OPERATING_MODES,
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
  filterCatalogAppsByStatus,
  filterCuratedCatalogEntries,
  filterExternalApps,
  formatSsoSupportBadge,
  resolveCatalogVersionAvailable,
  sortCatalogApps,
  type CatalogConfigDraft,
  type CatalogFilter,
  type CatalogOperatingMode,
  type CatalogSortMode,
  type CatalogStatusFilter,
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
  description: "Enable, disable and configure workspace apps",
  entities: [],
  permissions: ["app:manage"],
  publishes: [],
  subscribes: [],
  actions: [],
};

const isForbiddenError = (cause: unknown): boolean =>
  cause instanceof Error &&
  (cause.message === "Forbidden" || /\b403\b|forbidden/i.test(cause.message));

/** The sidebar views: the built-in apps by category, custom modules, then the integrations. */
type CatalogView = CatalogFilter | "custom" | "library" | "installed";

function readCatalogView(value: unknown): CatalogView {
  return value === "starter" ||
    value === "custom" ||
    value === "library" ||
    value === "installed" ||
    CATALOG_CATEGORIES.some((category) => category.id === value)
    ? (value as CatalogView)
    : "all";
}

const TRUST_TIER_LABELS: Readonly<Record<IntegrationPackTrustTier, string>> = {
  curated: "Curated",
  community: "Community",
  custom: "Custom",
};

/** Label chip classes for the hues `formatSsoSupportBadge` returns. */
const SSO_CHIP: Readonly<Record<"green" | "amber" | "gray", string>> = {
  green: "label-green",
  amber: "label-yellow",
  gray: "label-gray",
};

function SsoChip({ support }: { support: IntegrationPackSsoSupport | undefined }) {
  const { label, hue } = formatSsoSupportBadge(support);
  return <span className={`label-chip ${SSO_CHIP[hue]}`}>{label}</span>;
}

/** How an inbound webhook proves where it came from. */
const VERIFIER_LABELS: Readonly<Record<string, string>> = {
  hmac_sha256_hex: "HMAC-SHA256 signature",
  hmac_timestamp_v1: "Timestamped HMAC signature",
  standard_webhooks_svix: "Standard Webhooks signature",
  header_secret: "Secret header",
  bearer_token: "Bearer token",
};

const RISK_TIERS: Readonly<
  Record<ActionRiskTier, { label: string; tone: string }>
> = {
  read: { label: "Read", tone: "" },
  internal_write: { label: "Internal write", tone: " accent" },
  external_effect: { label: "External effect", tone: " warn" },
  admin: { label: "Admin", tone: " danger" },
};

function ErrorNotice({ message }: { message: string }) {
  if (!message) return null;
  return (
    <p role="alert" className="notice danger">
      <WarningCircle aria-hidden="true" />
      <span>{message}</span>
    </p>
  );
}

/** A tool's name, cut short when long, with its HTTP method beside it. */
function ToolName({ name, method }: { name: string; method: string }) {
  return (
    <>
      <code className="catalog-tool-name" title={name}>
        {name}
      </code>{" "}
      <small>{method}</small>
    </>
  );
}

/** A real value in monospace; words that stand in for a missing one as plain text. */
function CodeOr({
  value,
  otherwise,
}: {
  value: string | null | undefined;
  otherwise: string;
}) {
  return value ? <code>{value}</code> : <>{otherwise}</>;
}

/** What a newer manifest changes besides the tools its tables list. */
function OtherManifestChanges({ diff }: { diff: ExternalAppManifestDiffView }) {
  const names = (
    [
      ["Removed tools", diff.removedTools],
      ["Added webhook events", diff.addedWebhooks],
      ["Removed webhook events", diff.removedWebhooks],
      ["Added workspace actions", diff.addedActions],
      ["Removed workspace actions", diff.removedActions],
    ] as const
  ).filter(([, list]) => list.length > 0);
  if (!diff.baseUrlChanged && names.length === 0) {
    return diff.addedTools.length + diff.changedTools.length > 0 ? null : (
      <p className="module-empty">Only the version number differs.</p>
    );
  }
  return (
    <section className="catalog-section">
      <h3>Other changes</h3>
      <dl className="record-properties catalog-changes">
        {diff.baseUrlChanged && (
          <>
            <dt>Default base URL</dt>
            <dd>
              <CodeOr value={diff.baseUrlChanged.from} otherwise="None" /> to{" "}
              <CodeOr value={diff.baseUrlChanged.to} otherwise="none" />
            </dd>
          </>
        )}
        {names.map(([label, list]) => (
          <Fragment key={label}>
            <dt>{label}</dt>
            <dd>
              {list.map((name, index) => (
                <Fragment key={name}>
                  {index > 0 && ", "}
                  <code>{name}</code>
                </Fragment>
              ))}
            </dd>
          </Fragment>
        ))}
      </dl>
    </section>
  );
}

function RiskBadge({ tier }: { tier: ActionRiskTier }) {
  const { label, tone } = RISK_TIERS[tier];
  return <span className={`badge${tone}`}>{label}</span>;
}

const HEALTH: Readonly<
  Record<ExternalAppView["healthStatus"], { label: string; tone: string }>
> = {
  unknown: { label: "Not checked", tone: "" },
  healthy: { label: "Healthy", tone: " success" },
  unhealthy: { label: "Unhealthy", tone: " danger" },
};

const DELIVERY_STATUS: Readonly<
  Record<ExternalAppDeliveryView["status"], { label: string; tone: string }>
> = {
  queued: { label: "Queued", tone: "" },
  delivering: { label: "Delivering", tone: "" },
  delivered: { label: "Delivered", tone: " success" },
  failed: { label: "Failed", tone: " danger" },
  dead_lettered: { label: "Retries exhausted", tone: " danger" },
  cancelled: { label: "Cancelled", tone: "" },
};

/** A delivery's HTTP status and its error, whichever it has. */
const deliveryResponse = (delivery: ExternalAppDeliveryView): string =>
  [
    delivery.httpStatus !== null && `HTTP ${delivery.httpStatus}`,
    delivery.lastError,
  ]
    .filter(Boolean)
    .join(" · ");

/**
 * Closes the native dialog first, so the browser returns focus to the control
 * that opened it; the panel's `onClose` then clears its state.
 */
function closeDialog(
  ref: RefObject<HTMLDialogElement | null>,
  reset: () => void,
) {
  const node = ref.current;
  if (node?.open) node.close();
  else reset();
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
  /** Keys with a stored secret. Leave out for a new connection, where none can exist yet. */
  secretKeys?: readonly string[] | undefined;
  draft: CatalogConfigDraft;
  setDraft: Dispatch<SetStateAction<CatalogConfigDraft | null>>;
  disabled: boolean;
}) {
  const id = useId();
  return (
    <>
      {fields.map((field) => {
        const helpId = field.description ? `${id}-${field.key}` : undefined;
        const help = field.description && (
          <small id={helpId}>{field.description}</small>
        );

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
                  aria-describedby={helpId}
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
              {help}
            </div>
          );
        }

        if (field.type === "secret") {
          const hasStoredSecret = Boolean(secretKeys?.includes(field.key));
          const storedId = hasStoredSecret
            ? `${id}-${field.key}-stored`
            : undefined;
          const clearing = draft.clearSecrets.has(field.key);
          return (
            <div
              key={field.key}
              className="catalog-field"
              data-field-key={field.key}
            >
              <label>
                {field.label}
                <input
                  type="password"
                  autoComplete="new-password"
                  aria-describedby={
                    [helpId, storedId].filter(Boolean).join(" ") || undefined
                  }
                  value={draft.secretDrafts[field.key] ?? ""}
                  placeholder={
                    hasStoredSecret
                      ? "Hidden. Enter a new value to replace it"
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
              {help}
              {secretKeys && (
                <div className="catalog-secret-state">
                  <span className={`badge${hasStoredSecret ? " success" : ""}`}>
                    {hasStoredSecret ? "Saved" : "Not set"}
                  </span>
                  {hasStoredSecret && (
                    <small id={storedId}>
                      Stored encrypted and never shown again.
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
                aria-describedby={helpId}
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
            {help}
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
  const id = useId();
  const options = extractInboundWebhookEventOptions(manifest);
  if (options.length === 0) return null;
  return (
    <section className="catalog-section">
      <h3 id={id}>Inbound webhook events</h3>
      <p>
        Inbound webhooks start turned off. Turn on only the event types this
        workspace should accept and pass to Automations.
      </p>
      <fieldset className="record-fields" aria-labelledby={id}>
        {options.map((opt) => {
          const helpId = opt.description
            ? `${id}-${opt.webhookId}-${opt.eventSlug}`
            : undefined;
          return (
            <div
              key={`${opt.webhookId}:${opt.eventSlug}`}
              className="catalog-field"
            >
              <label className="checkbox-label">
                <input
                  type="checkbox"
                  aria-describedby={helpId}
                  checked={enabledEvents.has(opt.eventSlug)}
                  disabled={disabled}
                  onChange={(event) =>
                    onToggle(opt.eventSlug, event.target.checked)
                  }
                />
                <span>
                  <code>{opt.eventSlug}</code>{" "}
                  <small>
                    {opt.externalEvent} ·{" "}
                    {VERIFIER_LABELS[opt.verifierKind] ?? opt.verifierKind}
                  </small>
                </span>
              </label>
              {opt.description && <small id={helpId}>{opt.description}</small>}
            </div>
          );
        })}
      </fieldset>
    </section>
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
    <section className="catalog-section">
      <h3>Outbound tools</h3>
      {httpTools.length > 0 && (
        <>
          <p>
            Each tool follows the autonomy policy for its risk tier. Tick a tool
            to ask for approval every time it runs.
          </p>
          <div className="table-scroll">
            <table className="list-table catalog-tools">
              <thead>
                <tr>
                  <th>Tool</th>
                  <th>Risk</th>
                  <th>Approval</th>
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
                  return (
                    <tr key={tool.name}>
                      <td>
                        <ToolName name={tool.name} method={tool.request.method} />
                        {tool.verifiedRead && trustTier === "curated" && (
                          <>
                            {" "}
                            <span className="badge">Verified read</span>
                          </>
                        )}
                      </td>
                      <td>
                        <RiskBadge tier={riskTier} />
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
                            Always ask
                            {tool.defaultApproval === "always_approve" && (
                              <small> · pack default</small>
                            )}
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
                                Treat this {tool.request.method} request as a
                                read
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
        </>
      )}
      {mcpServer && (
        <p>
          Includes a remote MCP endpoint at{" "}
          <code>{mcpServer.path ?? mcpServer.urlField ?? "/mcp"}</code>. The
          tools it lists are pinned by checksum and need confirming again when
          their schemas change.
        </p>
      )}
    </section>
  );
}

function InboundHookUrlBox({ inboundHookPath }: { inboundHookPath: string }) {
  const [copied, setCopied] = useState(false);
  const fullUrl =
    typeof window !== "undefined"
      ? `${window.location.origin}${inboundHookPath}`
      : inboundHookPath;
  return (
    <section className="catalog-section">
      <h3>Inbound webhook URL</h3>
      <p>
        Point the external service’s webhooks at this address. Only the event
        types you turn on are accepted.
      </p>
      <code
        className="catalog-code"
        data-testid="external-app-inbound-hook-url"
      >
        {fullUrl}
      </code>
      <div className="catalog-actions">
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
    </section>
  );
}

function CapabilitiesTable({
  capabilities,
}: {
  capabilities: readonly ExternalAppCapability[];
}) {
  if (capabilities.length === 0) {
    return (
      <p className="module-empty">
        This app asks for no workspace actions.
      </p>
    );
  }
  return (
    <div className="table-scroll">
      <table className="list-table">
        <thead>
          <tr>
            <th>Action</th>
            <th>Kind</th>
            <th>Risk</th>
            <th>Permission</th>
            <th>Availability</th>
          </tr>
        </thead>
        <tbody>
          {capabilities.map((cap) => (
            <tr key={cap.action}>
              <td>
                <code>{cap.action}</code>
              </td>
              <td>
                {cap.mutation === null ? "—" : cap.mutation ? "Change" : "Read"}
              </td>
              <td>{cap.riskTier ? <RiskBadge tier={cap.riskTier} /> : "—"}</td>
              <td>{cap.permission ? <code>{cap.permission}</code> : "—"}</td>
              <td>
                {cap.available ? (
                  cap.ownerHasPermission ? (
                    <span className="badge success">Available</span>
                  ) : (
                    <span className="badge warn">Owner lacks permission</span>
                  )
                ) : (
                  <span className="badge">Unavailable</span>
                )}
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
  /** Hides the secret again. Leave out where the panel's own action does that. */
  onDismiss?: (() => void) | undefined;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <section
      className="catalog-section"
      aria-labelledby="external-app-secret-title"
    >
      <h3 id="external-app-secret-title">Copy this webhook secret now</h3>
      <p className="notice warn">
        <Warning aria-hidden="true" />
        <span>
          It is shown once and cannot be retrieved later. Use it to verify the{" "}
          <code>X-OwnEverything-Signature</code> header on webhook deliveries.
        </span>
      </p>
      <code className="catalog-code" data-testid="external-app-webhook-secret">
        {secret}
      </code>
      <p>
        MCP callback endpoint:{" "}
        <code data-testid="external-app-mcp-url">{mcpUrl}</code>
      </p>
      <div className="catalog-actions">
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(secret);
            setCopied(true);
          }}
        >
          {copied ? "Copied" : "Copy webhook secret"}
        </button>
        {onDismiss && (
          <button type="button" onClick={onDismiss}>
            I have stored it
          </button>
        )}
      </div>
    </section>
  );
}

export interface CatalogContentProps {
  workspace: WorkspaceStatus;
  modules?: readonly WebModule[] | undefined;
  actions?: ActionClient | undefined;
  Dialog?: ModulePageProps["Dialog"] | undefined;
  /** Host confirmation; without it an app is not disabled and an integration cannot be removed. */
  confirm?: ModulePageProps["confirm"] | undefined;
  /** Host sidebar slot; when absent the views sit in a row under the page heading. */
  navigation?: ModulePageProps["navigation"] | undefined;
  /** Keeps the current view in the link; when absent the view is local state. */
  viewState?: ModulePageProps["viewState"] | undefined;
  onInvalidate?: (() => Promise<void> | void) | undefined;
}

export function CatalogContent({
  workspace,
  modules = [],
  actions,
  Dialog = WorkspaceDialog,
  confirm,
  navigation,
  viewState,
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
  const [customModules, setCustomModules] = useState<CustomModuleView[]>(() =>
    actions ? [] : buildDemoCustomModules().modules,
  );
  const [builderOpen, setBuilderOpen] = useState(false);
  // Null until the first list answers; a refresh keeps the last answer.
  const [externalAppsSupported, setExternalAppsSupported] = useState<
    boolean | null
  >(null);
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
  const [localView, setLocalView] = useState<CatalogView>("all");
  const [packCategory, setPackCategory] = useState<AppCategory | "all">("all");
  const [statusFilter, setStatusFilter] = useState<CatalogStatusFilter>("all");
  const [sortMode, setSortMode] = useState<CatalogSortMode>("featured");
  const [previewModeId, setPreviewModeId] = useState<string>(
    CATALOG_OPERATING_MODES[0]!.id,
  );
  const [activeModeId, setActiveModeId] = useState<string | null>(null);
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
  const [savingExternal, setSavingExternal] = useState(false);
  const [extDrawerError, setExtDrawerError] = useState("");
  const [rotatedSecret, setRotatedSecret] = useState<string | null>(null);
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
  const titleRef = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    setListForbidden(false);
    setListFailed(false);
    hydratedRef.current = false;
  }, [actions]);

  // The route context hands over a new array on every navigation, including a
  // change of view, so the list reloads only when the enabled set changes.
  const enabledAppsKey = workspace.enabledApps.join(" ");
  useEffect(() => {
    if (!canManage || !actions) {
      hydratedRef.current = false;
      setListFailed(false);
      setApps(buildReadOnlyCatalogApps(workspace.enabledApps));
      setExternalAppsSupported(false);
      setExternalApps([]);
      setCatalogEntries([...defaultCuratedCatalogEntries()]);
      setCatalogSource("bundled");
      if (actions && actions.permissions.includes("custom-module:read")) {
        void actions
          .execute("workspace.customModule.list", { includeDisabled: false })
          .then((raw) => setCustomModules(z.array(CustomModuleView).parse(raw)))
          .catch(() => setCustomModules([]));
      } else if (!actions) {
        setCustomModules(buildDemoCustomModules().modules);
      } else {
        setCustomModules([]);
      }
      setLoading(false);
      return;
    }
    const token = ++epoch.current;
    setLoading(true);
    setError("");
    void Promise.all([
      actions.execute("workspace.app.list", {}),
      actions.execute("workspace.externalApp.list", {}).catch(() => null),
      actions.permissions.includes("custom-module:read")
        ? actions
            .execute("workspace.customModule.list", { includeDisabled: true })
            .catch(() => null)
        : Promise.resolve(null),
    ])
      .then(([value, extValue, customValue]) => {
        if (token !== epoch.current) return;
        setApps(z.array(WorkspaceAppView).parse(value));
        const parsedCustom = z.array(CustomModuleView).safeParse(customValue);
        setCustomModules(parsedCustom.success ? parsedCustom.data : []);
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
  }, [actions, canManage, refreshTick, enabledAppsKey]);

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

  // A panel that closes after its opener went away (a removed card, a button
  // that is disabled while its request settles) hands focus to the view title.
  const panelOpen =
    configuringAppId !== null ||
    connectOpen ||
    installOpen ||
    activeExternalId !== null ||
    diffOpen;
  const hadPanel = useRef(false);
  useEffect(() => {
    if (panelOpen) {
      hadPanel.current = true;
    } else if (hadPanel.current) {
      hadPanel.current = false;
      if (document.activeElement === document.body) titleRef.current?.focus();
    }
  }, [panelOpen]);

  // Signed out there is no sidebar slot, and the shell's own Catalog link is
  // current only on the bare address, so the view stays in local state there.
  const linkedView = navigation ? viewState : undefined;
  // Installed integrations are an owner view, offered until the list says they are not supported.
  const showInstalled = canManage && externalAppsSupported !== false;
  const requestedView = linkedView
    ? readCatalogView(linkedView.value["view"])
    : localView;
  const view: CatalogView =
    requestedView === "installed" && !showInstalled ? "all" : requestedView;
  const filter: CatalogFilter =
    view === "custom" || view === "library" || view === "installed"
      ? "all"
      : view;

  function showView(next: CatalogView) {
    if (linkedView) linkedView.replace(next === "all" ? {} : { view: next });
    else setLocalView(next);
    setPackCategory("all");
    setActiveModeId(null);
    // A message about the last action does not follow into another view.
    setNotice("");
    if (!listFailed) setError("");
    navigation?.close();
  }

  const activeMode = useMemo(
    () =>
      CATALOG_OPERATING_MODES.find((mode) => mode.id === activeModeId) ?? null,
    [activeModeId],
  );
  const heroMode = useMemo(
    () =>
      activeMode ??
      CATALOG_OPERATING_MODES.find((mode) => mode.id === previewModeId) ??
      CATALOG_OPERATING_MODES[0]!,
    [activeMode, previewModeId],
  );
  const baseFilteredApps = useMemo(
    () => filterCatalogApps(apps, query, filter),
    [apps, query, filter],
  );
  const filteredApps = useMemo(() => {
    const modeFiltered =
      view === "all" && activeMode
        ? baseFilteredApps.filter((app) => activeMode.appIds.includes(app.id))
        : baseFilteredApps;
    const statusFiltered = filterCatalogAppsByStatus(modeFiltered, statusFilter);
    return sortCatalogApps(statusFiltered, sortMode);
  }, [baseFilteredApps, view, activeMode, statusFilter, sortMode]);
  const enabledAppCount = useMemo(
    () => baseFilteredApps.filter((app) => app.enabled).length,
    [baseFilteredApps],
  );
  const availableAppCount = baseFilteredApps.length - enabledAppCount;

  // The search runs over every list, so a view with no match can point to one that has some.
  const matchingEntries = useMemo(
    () => filterCuratedCatalogEntries(catalogEntries, query, "all"),
    [catalogEntries, query],
  );
  const matchingExternalApps = useMemo(
    () => filterExternalApps(externalApps, query, "all"),
    [externalApps, query],
  );
  const matchingCustomModules = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return customModules.filter((mod) => {
      if (!needle) return true;
      return (
        mod.name.toLowerCase().includes(needle) ||
        mod.slug.toLowerCase().includes(needle) ||
        mod.description.toLowerCase().includes(needle)
      );
    });
  }, [customModules, query]);
  const existingCustomSlugs = useMemo(
    () => new Set(customModules.map((m) => m.slug)),
    [customModules],
  );
  const matchCount = (key: CatalogView): number =>
    key === "custom"
      ? matchingCustomModules.length
      : key === "library"
        ? matchingEntries.length
        : key === "installed"
          ? matchingExternalApps.length
          : filterCatalogApps(apps, query, key).length;

  // The integration views narrow by the categories their own list holds.
  const viewCategories = new Set<AppCategory>(
    (view === "library"
      ? catalogEntries
      : view === "installed"
        ? externalApps
        : []
    ).map((item) => item.category),
  );
  const category =
    packCategory !== "all" && viewCategories.has(packCategory)
      ? packCategory
      : "all";
  const filteredCuratedEntries =
    category === "all"
      ? matchingEntries
      : matchingEntries.filter((entry) => entry.category === category);
  const filteredExternalApps =
    category === "all"
      ? matchingExternalApps
      : matchingExternalApps.filter((app) => app.category === category);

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

  async function toggleApp(app: WorkspaceAppView): Promise<boolean> {
    if (
      !actions ||
      !canManage ||
      loading ||
      listFailed ||
      busyAppId ||
      savingConfig
    )
      return false;
    if (
      app.enabled &&
      !(await confirm?.({
        title: `Disable ${app.name}?`,
        message: `${app.name} pages, scheduled jobs and agent tools stop for everyone in this workspace. Its data is kept and returns when you enable it again.`,
        confirmLabel: `Disable ${app.name}`,
        cancelLabel: "Keep enabled",
        tone: "danger",
      }))
    )
      return false;
    setBusyAppId(app.id);
    setError("");
    setDrawerError("");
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
      return true;
    } catch (cause) {
      const message = errorText(cause);
      setError(message);
      if (configuringAppId === app.id) setDrawerError(message);
      return false;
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

  function resetConfigure() {
    setConfiguringAppId(null);
    setDraft(null);
    setDrawerError("");
  }

  function closeConfigure() {
    if (savingConfig || busyAppId !== null) return;
    closeDialog(dialogRef, resetConfigure);
  }

  async function disableConfiguringApp() {
    if (!configuringApp || !(await toggleApp(configuringApp))) return;
    dialogRef.current?.close();
    resetConfigure();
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
      dialogRef.current?.close();
      resetConfigure();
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

  function resetCuratedConnect() {
    setConnectOpen(false);
    setCuratedInspect(null);
    setCuratedDraft(null);
    setCuratedBaseUrl("");
    setCuratedWebhooks(new Set());
    setCuratedToolApprovals({});
    setConnectError("");
    setConnectedPackResult(null);
  }

  function closeCuratedConnect() {
    if (loadingCuratedEntry || connectingCurated) return;
    closeDialog(connectDialogRef, resetCuratedConnect);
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
        connectDialogRef.current?.close();
        resetCuratedConnect();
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

  function resetInstall() {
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

  function closeInstallModal() {
    if (inspectingManifest || installingExternal) return;
    closeDialog(installDialogRef, resetInstall);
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
        installDialogRef.current?.close();
        resetInstall();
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

  function resetExternalDetails() {
    setActiveExternalId(null);
    setExtDraft(null);
    setExtBaseUrl("");
    setExtEnabledWebhooks(new Set());
    setExtToolApprovals({});
    setExtDrawerError("");
    setRotatedSecret(null);
    setDeliveries([]);
  }

  function closeExternalDetails() {
    if (extDrawerBusy || busyAppId !== null) return;
    closeDialog(extDialogRef, resetExternalDetails);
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
    setSavingExternal(true);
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
      setSavingExternal(false);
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
      // The panel's Health row shows the result; a failed check also reports in its action bar.
      if (updated.healthStatus === "healthy") {
        setNotice(`${updated.name} passed its health check.`);
      } else {
        setNotice("");
        setExtDrawerError(`${updated.name} did not pass its health check.`);
      }
    } catch (cause) {
      setExtDrawerError(errorText(cause));
    } finally {
      setExtDrawerBusy(false);
    }
  }

  async function removeExternalApp() {
    if (!actions || !activeExternalApp || extDrawerBusy) return;
    if (
      !(await confirm?.({
        title: `Remove ${activeExternalApp.name}?`,
        message: `${activeExternalApp.name} stops receiving webhooks and its queued deliveries are cancelled. Install it again to bring it back.`,
        confirmLabel: `Remove ${activeExternalApp.name}`,
        cancelLabel: "Keep installed",
        tone: "danger",
      }))
    )
      return;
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
      extDialogRef.current?.close();
      resetExternalDetails();
      setNotice(`${removed.name} removed.`);
    } catch (cause) {
      setExtDrawerError(errorText(cause));
    } finally {
      setExtDrawerBusy(false);
    }
  }

  async function openDiffReview(app: ExternalAppView) {
    setDiffTargetApp(app);
    setDiffResult(null);
    setDiffError("");
    setDiffOpen(true);
    setDiffLoading(true);
    try {
      const res = await postExternalAppEndpoint(
        { op: "diffCatalogUpdate", appId: app.id },
        CatalogDiffUpdateResponse,
      );
      setDiffResult({ entry: res.entry, diff: res.diff });
    } catch (cause) {
      setDiffError(errorText(cause));
    } finally {
      setDiffLoading(false);
    }
  }

  function resetDiffReview() {
    setDiffOpen(false);
    setDiffTargetApp(null);
    setDiffResult(null);
    setDiffError("");
  }

  function closeDiffReview() {
    if (diffLoading) return;
    closeDialog(diffDialogRef, resetDiffReview);
  }

  async function toggleCustomModule(mod: CustomModuleView) {
    if (!actions || !canManage || busyAppId) return;
    setBusyAppId(`custom:${mod.slug}`);
    setError("");
    setNotice("");
    try {
      const updated = CustomModuleView.parse(
        await actions.execute(
          "workspace.customModule.setEnabled",
          { slug: mod.slug, enabled: !mod.enabled },
          crypto.randomUUID(),
        ),
      );
      setCustomModules((prev) =>
        prev.map((item) => (item.slug === updated.slug ? updated : item)),
      );
      await onInvalidate?.();
      setNotice(
        `${updated.name} ${updated.enabled ? "enabled" : "disabled"}.`,
      );
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusyAppId(null);
    }
  }

  async function deleteCustomModule(mod: CustomModuleView) {
    if (!actions || !canManage || busyAppId) return;
    if (
      confirm &&
      !(await confirm({
        title: `Delete ${mod.name}?`,
        message: `This permanently deletes the /${mod.slug} custom module and all ${mod.recordCount ?? 0} stored records.`,
        confirmLabel: `Delete ${mod.name}`,
        cancelLabel: "Keep module",
        tone: "danger",
      }))
    ) {
      return;
    }
    setBusyAppId(`custom:${mod.slug}`);
    setError("");
    setNotice("");
    try {
      await actions.execute(
        "workspace.customModule.delete",
        { slug: mod.slug, expectedVersion: mod.version },
        crypto.randomUUID(),
      );
      setCustomModules((prev) =>
        prev.filter((item) => item.slug !== mod.slug),
      );
      await onInvalidate?.();
      setNotice(`${mod.name} deleted.`);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusyAppId(null);
    }
  }

  const readOnlyReason = actions
    ? canManage
      ? ""
      : "Only workspace owners can enable, disable or configure apps."
    : "Starter apps are enabled by default; catalog apps can be enabled in a configured workspace.";

  const activeUpdateVersion = activeExternalApp
    ? resolveCatalogVersionAvailable(activeExternalApp, catalogEntries)
    : null;
  const activeHealth = activeExternalApp
    ? HEALTH[activeExternalApp.healthStatus]
    : null;
  const extPanelBusy = extDrawerBusy || busyAppId !== null;

  const viewTitle =
    view === "all"
      ? "All apps"
      : view === "starter"
        ? "Starter apps"
        : view === "custom"
          ? "Custom modules"
          : view === "library"
            ? "Integration library"
            : view === "installed"
              ? "Installed integrations"
              : APP_CATEGORY_LABELS[view];
  const viewCount =
    view === "custom"
      ? matchingCustomModules.length
      : view === "library"
        ? filteredCuratedEntries.length
        : view === "installed"
          ? filteredExternalApps.length
          : filteredApps.length;
  const viewDescription =
    view === "starter"
      ? "Apps that are enabled in every new workspace."
      : view === "custom"
        ? "Zero-build, Postgres-backed workspace modules with typed fields, MCP tools, and AI playbooks."
        : view === "library"
          ? "Reviewed packs: checksums are verified on connect and inbound webhooks start off."
          : "";
  // Saving happens behind an open panel, which already keeps the page out of reach.
  const controlsDisabled = loading || listFailed || busyAppId !== null;
  // Refresh keeps focus while the list loads, so it is not `disabled`.
  const refreshBlocked = loading || busyAppId !== null || savingConfig;
  const searched = query.trim();

  const navItem = (key: CatalogView, label: string, Icon: typeof Tag) => {
    // While a search is active each view shows how many of its items match.
    const matches = searched ? matchCount(key) : 0;
    return (
      <button
        key={key}
        type="button"
        className="side-nav-item"
        aria-current={view === key ? "page" : undefined}
        onClick={() => showView(key)}
      >
        <Icon size={16} aria-hidden="true" />
        <span>{label}</span>
        {matches > 0 && <span className="side-nav-count">{matches}</span>}
      </button>
    );
  };
  const nav = (
    <nav className="catalog-nav" aria-label="Catalog views">
      <div className="side-nav-group">
        <p className="side-nav-label">Apps</p>
        {navItem("all", "All apps", SquaresFour)}
        {navItem("starter", "Starter", Star)}
        {CATALOG_CATEGORIES.map((category) =>
          navItem(category.id, category.label, Tag),
        )}
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Custom</p>
        {navItem("custom", "Custom modules", Cube)}
      </div>
      <div className="side-nav-group">
        <p className="side-nav-label">Integrations</p>
        {navItem("library", "Library", Plugs)}
        {showInstalled && navItem("installed", "Installed", PlugsConnected)}
      </div>
    </nav>
  );

  const searchLabel =
    view === "custom"
      ? "Search custom modules"
      : view === "library" || view === "installed"
        ? "Search integrations"
        : "Search apps";
  const search = (
    <label className="search catalog-search">
      <MagnifyingGlass aria-hidden="true" />
      <input
        type="search"
        aria-label={searchLabel}
        placeholder={`${searchLabel}…`}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
    </label>
  );
  const manageActions = canManage && (
    <>
      <button
        className="quiet"
        type="button"
        aria-disabled={refreshBlocked}
        aria-busy={loading}
        onClick={() => {
          if (refreshBlocked) return;
          setNotice("");
          setRefreshTick((tick) => tick + 1);
        }}
      >
        Refresh
      </button>
      {externalAppsSupported && (
        <button
          type="button"
          className="quiet"
          disabled={controlsDisabled}
          onClick={openInstallModal}
        >
          <Plugs size={14} aria-hidden="true" />
          Install external app
        </button>
      )}
      <button
        type="button"
        className="primary"
        disabled={controlsDisabled}
        onClick={() => setBuilderOpen(true)}
      >
        <Plus size={14} weight="bold" aria-hidden="true" />
        New module
      </button>
    </>
  );
  const categoryFilter = viewCategories.size > 1 && (
    <select
      className={`quiet${category === "all" ? "" : " is-active"}`}
      aria-label="Category"
      value={category}
      onChange={(event) =>
        setPackCategory(event.target.value as AppCategory | "all")
      }
    >
      <option value="all">All categories</option>
      {[...viewCategories].map((id) => (
        <option key={id} value={id}>
          {APP_CATEGORY_LABELS[id]}
        </option>
      ))}
    </select>
  );
  const noMatches = (things: string) => {
    // The same search may match somewhere else; offer the first place that has it.
    const plural = (count: number, one: string, many: string) =>
      `${count} ${count === 1 ? one : many}`;
    const hidden = category === "all" ? 0 : matchCount(view);
    const elsewhere =
      hidden > 0
        ? {
            text: `${plural(hidden, "match", "matches")} in other categories.`,
            label: "Show all categories",
            open: () => setPackCategory("all"),
          }
        : (
            [
              ["all", "app matches", "apps match", "Show all apps"],
              [
                "library",
                "integration in the library matches",
                "integrations in the library match",
                "Open the library",
              ],
              [
                "installed",
                "installed integration matches",
                "installed integrations match",
                "Show installed integrations",
              ],
            ] as const
          )
            .filter(
              ([key]) =>
                key !== view &&
                matchCount(key) > 0 &&
                (key !== "installed" || showInstalled),
            )
            .map(([key, one, many, label]) => ({
              text: `${plural(matchCount(key), one, many)}.`,
              label,
              open: () => showView(key),
            }))[0];
    return (
      <div className="empty-state">
        <MagnifyingGlass aria-hidden="true" />
        <h2>
          No {things} match “{searched}”
        </h2>
        {elsewhere ? (
          <>
            <p>{elsewhere.text}</p>
            <button type="button" onClick={elsewhere.open}>
              {elsewhere.label}
            </button>
          </>
        ) : (
          <>
            <p>Try another word, or clear the search to see everything here.</p>
            <button type="button" onClick={() => setQuery("")}>
              Clear search
            </button>
          </>
        )}
      </div>
    );
  };

  const appToolbarControls =
    view !== "custom" && view !== "library" && view !== "installed" ? (
      <>
        <div
          className="segmented"
          role="group"
          aria-label="Filter apps by status"
        >
          <button
            type="button"
            aria-pressed={statusFilter === "all"}
            onClick={() => setStatusFilter("all")}
          >
            All ({baseFilteredApps.length})
          </button>
          <button
            type="button"
            aria-pressed={statusFilter === "enabled"}
            onClick={() => setStatusFilter("enabled")}
          >
            Enabled ({enabledAppCount})
          </button>
          <button
            type="button"
            aria-pressed={statusFilter === "available"}
            onClick={() => setStatusFilter("available")}
          >
            Available ({availableAppCount})
          </button>
        </div>
        <select
          className={`quiet${sortMode === "featured" ? "" : " is-active"}`}
          aria-label="Sort apps"
          value={sortMode}
          onChange={(event) =>
            setSortMode(event.target.value as CatalogSortMode)
          }
        >
          <option value="featured">Sort: Featured</option>
          <option value="enabled">Sort: Enabled first</option>
          <option value="name">Sort: A–Z</option>
        </select>
      </>
    ) : null;

  const renderCustomModuleCard = (mod: CustomModuleView) => {
    const ModIcon = iconForCustomModule(mod.icon);
    const isBusy = busyAppId === `custom:${mod.slug}`;
    const titleId = `catalog-custom-mod-${mod.slug}`;
    return (
      <li key={mod.id}>
        <article
          className="catalog-card"
          aria-labelledby={titleId}
          data-custom-module-slug={mod.slug}
        >
          <header className="catalog-card-head">
            <span className="catalog-card-icon" aria-hidden="true">
              <ModIcon size={18} />
            </span>
            <div className="catalog-card-title">
              <h2 id={titleId}>{mod.name}</h2>
              <p className="catalog-meta">
                <span>/{mod.slug}</span>
                <span>
                  {mod.fields.length}{" "}
                  {mod.fields.length === 1 ? "field" : "fields"}
                </span>
                {mod.recordCount !== undefined && (
                  <span>
                    {mod.recordCount}{" "}
                    {mod.recordCount === 1 ? "item" : "items"}
                  </span>
                )}
              </p>
            </div>
            <span className={`badge${mod.enabled ? " success" : ""}`}>
              {mod.enabled ? "Enabled" : "Disabled"}
            </span>
          </header>
          <p className="catalog-card-description">
            {mod.description || "Custom workspace module."}
          </p>
          <footer className="catalog-card-footer">
            <span className="catalog-card-publisher">Workspace custom</span>
            <div className="catalog-card-controls">
              {mod.enabled && (
                <a href={`/${mod.slug}`} className="button-link quiet">
                  <ArrowSquareOut size={14} aria-hidden="true" />
                  Open
                </a>
              )}
              {canManage && (
                <>
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Delete ${mod.name}`}
                    title="Delete module"
                    disabled={controlsDisabled}
                    onClick={() => void deleteCustomModule(mod)}
                  >
                    <Trash size={14} aria-hidden="true" />
                  </button>
                  <Switch
                    checked={mod.enabled}
                    busy={isBusy}
                    disabled={controlsDisabled && !isBusy}
                    label={`${mod.enabled ? "Disable" : "Enable"} ${mod.name}`}
                    describedBy={titleId}
                    onCheckedChange={() => void toggleCustomModule(mod)}
                  />
                </>
              )}
            </div>
          </footer>
        </article>
      </li>
    );
  };

  return (
    <section className="module-page catalog-page" aria-labelledby="catalog-title">
      {navigation ? (
        <>
          {navigation.render(nav)}
          <header className="view-header">
            <div className="view-header-title">
              <h1 id="catalog-title" ref={titleRef} tabIndex={-1}>
                {viewTitle}
              </h1>
              {!(loading && view === "installed") && (
                <span className="count">{viewCount}</span>
              )}
              {loading && (
                <span role="status" className="view-header-meta">
                  Loading…
                </span>
              )}
            </div>
            <div className="toolbar-actions">{manageActions}</div>
          </header>
          {viewDescription && (
            <p className="view-description">{viewDescription}</p>
          )}
          <div className="view-toolbar">
            <div className="view-toolbar-group">{search}</div>
            {(categoryFilter || appToolbarControls) && (
              <div className="view-toolbar-group">
                {categoryFilter}
                {appToolbarControls}
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="page-heading">
            <div>
              <h1 id="catalog-title" ref={titleRef} tabIndex={-1}>
                App Catalog
              </h1>
              {loading && <p role="status">Loading…</p>}
            </div>
            <div className="toolbar-actions">
              {search}
              {categoryFilter}
              {manageActions}
            </div>
          </div>
          {nav}
        </>
      )}

      <div className={navigation ? "view-body reading" : undefined}>
        <ErrorNotice message={error} />
        {notice && (
          <p role="status" className="notice success">
            <CheckCircle aria-hidden="true" />
            <span>{notice}</span>
            <button
              type="button"
              className="icon-button"
              aria-label="Dismiss"
              title="Dismiss"
              onClick={() => setNotice("")}
            >
              <X aria-hidden="true" />
            </button>
          </p>
        )}
        {readOnlyReason && (
          <p className="notice">
            <Info aria-hidden="true" />
            <span>{readOnlyReason}</span>
          </p>
        )}

        {view === "all" && !searched && (
          <section className="catalog-hero" aria-label="Workspace modes">
            <div className="catalog-hero-copy">
              <p className="catalog-hero-eyebrow">
                <Sparkle size={13} weight="fill" aria-hidden="true" />
                <span>Modular workspace runtime</span>
              </p>
              <h2 className="catalog-hero-title">
                Turn OwnEverything into{" "}
                <span className="catalog-hero-accent">{heroMode.headline}</span>
              </h2>
              <p className="catalog-hero-subtitle">{heroMode.description}</p>
            </div>
            <div className="catalog-mode-chips" role="group" aria-label="Operating modes">
              <button
                type="button"
                className={`catalog-mode-chip${activeModeId === null ? " is-active" : ""}`}
                aria-pressed={activeModeId === null}
                onClick={() => setActiveModeId(null)}
              >
                All apps
              </button>
              {CATALOG_OPERATING_MODES.map((mode) => {
                const enabledInMode = apps.filter(
                  (app) => app.enabled && mode.appIds.includes(app.id),
                ).length;
                const isSelected = activeModeId === mode.id;
                return (
                  <button
                    key={mode.id}
                    type="button"
                    className={`catalog-mode-chip${isSelected ? " is-active" : ""}`}
                    aria-pressed={isSelected}
                    onMouseEnter={() => setPreviewModeId(mode.id)}
                    onFocus={() => setPreviewModeId(mode.id)}
                    onClick={() => {
                      setPreviewModeId(mode.id);
                      setActiveModeId(isSelected ? null : mode.id);
                    }}
                  >
                    <span>{mode.label}</span>
                    <span className="catalog-mode-count">
                      {enabledInMode}/{mode.appIds.length}
                    </span>
                  </button>
                );
              })}
            </div>
          </section>
        )}

        {view === "all" && !searched && customModules.length > 0 && (
          <section
            className="catalog-custom-shelf"
            aria-label="Workspace custom modules"
          >
            <div className="catalog-shelf-head">
              <h2>Custom modules</h2>
              <button
                type="button"
                className="quiet"
                onClick={() => showView("custom")}
              >
                View all ({customModules.length})
              </button>
            </div>
            <ul className="catalog-grid">
              {customModules.slice(0, 3).map(renderCustomModuleCard)}
            </ul>
          </section>
        )}

        {view === "custom" ? (
          matchingCustomModules.length === 0 ? (
            loading ? null : searched ? (
              noMatches("custom modules")
            ) : (
              <div className="empty-state">
                <Cube aria-hidden="true" />
                <h2>No custom modules yet</h2>
                <p>
                  Spin up a Postgres-backed module like Ideas Triage, Recruiting,
                  or Vendors in seconds—or ask your connected AI client to build
                  one over MCP.
                </p>
                {canManage && (
                  <button
                    type="button"
                    className="primary"
                    onClick={() => setBuilderOpen(true)}
                  >
                    <Plus size={14} weight="bold" aria-hidden="true" />
                    New module
                  </button>
                )}
              </div>
            )
          ) : (
            <ul className="catalog-grid" aria-label="Custom workspace modules">
              {matchingCustomModules.map(renderCustomModuleCard)}
            </ul>
          )
        ) : view === "library" ? (
          filteredCuratedEntries.length === 0 ? (
            searched ? (
              noMatches("integrations")
            ) : (
              <div className="empty-state">
                <Plugs aria-hidden="true" />
                <h2>No integrations listed</h2>
                <p>
                  Integration packs from the catalog index appear here when it
                  lists any.
                </p>
              </div>
            )
          ) : (
            <ul className="catalog-grid" aria-label="Curated integrations">
              {filteredCuratedEntries.map((entry) => {
                const installed = externalAppBySlug.get(entry.id) ?? null;
                const updateVersion = installed
                  ? resolveCatalogVersionAvailable(installed, catalogEntries)
                  : null;
                const titleId = `curated-pack-${entry.id}`;
                return (
                  <li key={entry.id}>
                    <article
                      className="catalog-card"
                      aria-labelledby={titleId}
                      data-catalog-pack-id={entry.id}
                    >
                      <header className="catalog-card-head">
                        <span className="catalog-card-icon" aria-hidden="true">
                          {entry.name.charAt(0).toUpperCase()}
                        </span>
                        <div className="catalog-card-title">
                          <h2 id={titleId}>
                            {entry.name} <small>v{entry.version}</small>
                          </h2>
                          <p className="catalog-meta">
                            {entry.trustTier !== "curated" && (
                              <span>{TRUST_TIER_LABELS[entry.trustTier]}</span>
                            )}
                            {category === "all" && (
                              <span>{APP_CATEGORY_LABELS[entry.category]}</span>
                            )}
                            <span>{curatedPackToolSummary(entry.id).label}</span>
                            <span>
                              {formatSsoSupportBadge(entry.ssoSupport).label}
                            </span>
                          </p>
                        </div>
                        {installed && (
                          <div className="catalog-card-badges">
                            <span
                              className={`badge${installed.enabled ? " success" : ""}`}
                            >
                              {installed.enabled ? "Connected" : "Disabled"}
                            </span>
                            {updateVersion && (
                              <span className="badge accent">
                                v{updateVersion} available
                              </span>
                            )}
                          </div>
                        )}
                      </header>
                      <p className="catalog-card-description">
                        {entry.description}
                      </p>
                      {canManage && externalAppsSupported && (
                        <footer className="catalog-card-footer">
                          <span className="catalog-card-publisher">
                            {TRUST_TIER_LABELS[entry.trustTier]}
                          </span>
                          <div className="catalog-card-controls">
                            {installed ? (
                              <>
                                <button
                                  type="button"
                                  className="quiet"
                                  aria-describedby={titleId}
                                  disabled={controlsDisabled}
                                  onClick={() => openExternalDetails(installed)}
                                >
                                  <GearSix size={14} aria-hidden="true" />
                                  Configure
                                </button>
                                <Switch
                                  checked={installed.enabled}
                                  busy={busyAppId === installed.id}
                                  disabled={
                                    controlsDisabled &&
                                    busyAppId !== installed.id
                                  }
                                  label={`${installed.enabled ? "Disable" : "Enable"} ${installed.name}`}
                                  describedBy={titleId}
                                  onCheckedChange={() =>
                                    void toggleExternalApp(installed)
                                  }
                                />
                              </>
                            ) : (
                              <button
                                type="button"
                                aria-describedby={titleId}
                                disabled={controlsDisabled}
                                onClick={() => void openCuratedConnect(entry)}
                              >
                                Connect
                              </button>
                            )}
                          </div>
                        </footer>
                      )}
                    </article>
                  </li>
                );
              })}
            </ul>
          )
        ) : view === "installed" ? (
          filteredExternalApps.length === 0 ? (
            loading ? null : searched ? (
              noMatches("installed integrations")
            ) : (
              <div className="empty-state">
                <PlugsConnected aria-hidden="true" />
                <h2>No integrations installed</h2>
                <p>
                  Packs you connect from the library and external apps you
                  install from a manifest appear here.
                </p>
                <button type="button" onClick={() => showView("library")}>
                  Open the library
                </button>
              </div>
            )
          ) : (
            <ul className="catalog-grid" aria-label="Installed integrations">
              {filteredExternalApps.map((extApp) => {
                const isBusy = busyAppId === extApp.id;
                const titleId = `catalog-external-app-${extApp.id}`;
                const baseUrl = resolveExternalAppBaseUrl(
                  extApp.manifest,
                  extApp.baseUrl,
                );
                const updateVersion = resolveCatalogVersionAvailable(
                  extApp,
                  catalogEntries,
                );
                return (
                  <li key={extApp.id}>
                    <article
                      className="catalog-card"
                      aria-labelledby={titleId}
                      data-external-app-id={extApp.id}
                    >
                      <header className="catalog-card-head">
                        <span className="catalog-card-icon" aria-hidden="true">
                          {extApp.name.charAt(0).toUpperCase()}
                        </span>
                        <div className="catalog-card-title">
                          <h2 id={titleId}>
                            {extApp.name} <small>v{extApp.version}</small>
                          </h2>
                          <p className="catalog-meta">
                            <span>
                              {TRUST_TIER_LABELS[extApp.trustTier ?? "custom"]}
                            </span>
                            {category === "all" && (
                              <span>{APP_CATEGORY_LABELS[extApp.category]}</span>
                            )}
                            {extApp.configured && <span>Configured</span>}
                            {extApp.ssoSupport && (
                              <span>
                                {formatSsoSupportBadge(extApp.ssoSupport).label}
                              </span>
                            )}
                          </p>
                        </div>
                        <div className="catalog-card-badges">
                          <span
                            className={`badge${extApp.enabled ? " success" : ""}`}
                          >
                            {extApp.enabled ? "Enabled" : "Disabled"}
                          </span>
                          {/* One more fact at most: a failing check first, then a newer version. */}
                          {extApp.healthStatus === "unhealthy" ||
                          !updateVersion ? (
                            extApp.healthStatus !== "unknown" && (
                              <span
                                className={`badge${HEALTH[extApp.healthStatus].tone}`}
                              >
                                {HEALTH[extApp.healthStatus].label}
                              </span>
                            )
                          ) : (
                            <span className="badge accent">
                              v{updateVersion} available
                            </span>
                          )}
                        </div>
                      </header>
                      <p className="catalog-card-description">
                        {extApp.description || baseUrl || extApp.slug}
                      </p>
                      {baseUrl && (
                        <p className="catalog-card-url">
                          <code>{baseUrl}</code>
                        </p>
                      )}
                      <footer className="catalog-card-footer">
                        <span className="catalog-card-publisher">
                          {TRUST_TIER_LABELS[extApp.trustTier ?? "custom"]} · v
                          {extApp.version}
                        </span>
                        <div className="catalog-card-controls">
                          <button
                            type="button"
                            className="quiet"
                            aria-describedby={titleId}
                            disabled={controlsDisabled}
                            onClick={() => openExternalDetails(extApp)}
                          >
                            <GearSix size={14} aria-hidden="true" />
                            Configure
                          </button>
                          <Switch
                            checked={extApp.enabled}
                            busy={isBusy}
                            disabled={controlsDisabled && !isBusy}
                            label={`${extApp.enabled ? "Disable" : "Enable"} ${extApp.name}`}
                            describedBy={titleId}
                            onCheckedChange={() => void toggleExternalApp(extApp)}
                          />
                        </div>
                      </footer>
                    </article>
                  </li>
                );
              })}
            </ul>
          )
        ) : filteredApps.length === 0 ? (
          loading ? null : searched ? (
            noMatches("apps")
          ) : (
            <div className="empty-state">
              <SquaresFour aria-hidden="true" />
              <h2>No apps match these filters</h2>
              <p>
                Clear the status or operating-mode filter to see all apps in
                this view.
              </p>
              <button
                type="button"
                className="quiet"
                onClick={() => {
                  setStatusFilter("all");
                  setActiveModeId(null);
                }}
              >
                Reset filters
              </button>
            </div>
          )
        ) : (
          <ul className="catalog-grid" aria-label="Workspace apps">
            {filteredApps.map((app) => {
              const isBusy = busyAppId === app.id;
              const titleId = `catalog-app-${app.id}`;
              const AppIcon = iconByAppId.get(app.id) ?? SquaresFour;
              return (
                <li key={app.id}>
                  <article
                    className="catalog-card"
                    aria-labelledby={titleId}
                    data-app-id={app.id}
                  >
                    <header className="catalog-card-head">
                      <span className="catalog-card-icon" aria-hidden="true">
                        <AppIcon size={18} />
                      </span>
                      <div className="catalog-card-title">
                        <h2 id={titleId}>{app.name}</h2>
                        {/* A view that is one category, or the starter set, does not repeat it on every card. */}
                        <p className="catalog-meta">
                          {filter !== app.category && (
                            <span>{APP_CATEGORY_LABELS[app.category]}</span>
                          )}
                          {filter !== "starter" && app.starter && (
                            <span>Starter</span>
                          )}
                          {canManage && app.configured && (
                            <span>Configured</span>
                          )}
                        </p>
                      </div>
                      <span className={`badge${app.enabled ? " success" : ""}`}>
                        {app.enabled ? "Enabled" : "Disabled"}
                      </span>
                    </header>
                    <p className="catalog-card-description">{app.description}</p>
                    <footer className="catalog-card-footer">
                      <span className="catalog-card-publisher">
                        OwnEverything · Built-in
                      </span>
                      {canManage && (
                        <div className="catalog-card-controls">
                          {app.fields.length > 0 && (
                            <button
                              type="button"
                              className="quiet"
                              aria-describedby={titleId}
                              disabled={controlsDisabled}
                              onClick={() => openConfigure(app)}
                            >
                              <GearSix size={14} aria-hidden="true" />
                              Configure
                            </button>
                          )}
                          <Switch
                            checked={app.enabled}
                            busy={isBusy}
                            disabled={controlsDisabled && !isBusy}
                            label={`${app.enabled ? "Disable" : "Enable"} ${app.name}`}
                            describedBy={titleId}
                            onCheckedChange={() => void toggleApp(app)}
                          />
                        </div>
                      )}
                    </footer>
                  </article>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      {navigation && view === "library" && (
        <div className="view-footer">
          <span>
            {catalogSource === "remote"
              ? "Listed from the remote catalog index."
              : "Listed from the index bundled with this release."}
          </span>
        </div>
      )}

      {configuringApp && draft && (
        <Dialog
          ref={dialogRef}
          aria-labelledby="catalog-drawer-title"
          aria-busy={savingConfig || busyAppId !== null}
          onCancel={(event) => {
            event.preventDefault();
            closeConfigure();
          }}
          onClose={() => {
            if (!savingConfig && busyAppId === null) resetConfigure();
          }}
        >
          <h2 id="catalog-drawer-title">Configure {configuringApp.name}</h2>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              void saveConfiguration();
            }}
          >
            <p>{configuringApp.description}</p>
            <fieldset className="record-fields">
              <SetupFieldsEditor
                fields={configuringApp.fields}
                secretKeys={configuringApp.secretKeys}
                draft={draft}
                setDraft={setDraft}
                disabled={savingConfig}
              />
            </fieldset>
            <div className="dialog-actions">
              {configuringApp.enabled && (
                <button
                  type="button"
                  className="danger"
                  disabled={savingConfig || busyAppId !== null}
                  onClick={() => void disableConfiguringApp()}
                >
                  {busyAppId === configuringApp.id ? "Disabling…" : "Disable app"}
                </button>
              )}
              <button
                className="quiet"
                type="button"
                disabled={savingConfig || busyAppId !== null}
                onClick={closeConfigure}
              >
                Cancel
              </button>
              <button
                type="submit"
                className="primary"
                disabled={savingConfig || busyAppId !== null}
              >
                {savingConfig ? "Saving…" : "Save configuration"}
              </button>
              <ErrorNotice message={drawerError} />
            </div>
          </form>
        </Dialog>
      )}

      {connectOpen && (
        <Dialog
          ref={connectDialogRef}
          aria-labelledby="curated-connect-title"
          aria-busy={loadingCuratedEntry || connectingCurated}
          onCancel={(event) => {
            event.preventDefault();
            closeCuratedConnect();
          }}
          onClose={() => {
            if (!loadingCuratedEntry && !connectingCurated)
              resetCuratedConnect();
          }}
        >
          <h2 id="curated-connect-title">
            {curatedInspect
              ? `Connect ${curatedInspect.entry.name}`
              : "Connect integration"}
          </h2>

          {!curatedInspect && <ErrorNotice message={connectError} />}

          {loadingCuratedEntry && (
            <p role="status" className="module-status">
              Checking the manifest against its published checksum…
            </p>
          )}

          {connectedPackResult ? (
            <>
              <p role="status" className="notice success">
                <CheckCircle aria-hidden="true" />
                <span>
                  <strong>{connectedPackResult.appName}</strong> is connected
                  and enabled.
                </span>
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
            </>
          ) : (
            curatedInspect &&
            curatedDraft && (
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  void handleConnectCuratedPack();
                }}
              >
                <p>{curatedInspect.manifest.description}</p>
                <dl className="record-properties">
                  <dt>Source</dt>
                  <dd>{TRUST_TIER_LABELS[curatedInspect.entry.trustTier]}</dd>
                  <dt>Version</dt>
                  <dd>v{curatedInspect.entry.version}</dd>
                  <dt>Single sign-on</dt>
                  <dd>
                    <SsoChip support={curatedInspect.entry.ssoSupport} />
                  </dd>
                  <dt>Checksum</dt>
                  <dd>
                    <span className="badge success">Verified</span>{" "}
                    <code>
                      SHA-256 {curatedInspect.entry.sha256.slice(0, 12)}…
                    </code>
                  </dd>
                </dl>

                {(isIntegrationPackV2(curatedInspect.manifest) ||
                  resolveExternalAppFields(curatedInspect.manifest).length >
                    0) && (
                  <section className="catalog-section">
                    <h3>Connection</h3>
                    <fieldset className="record-fields">
                      {isIntegrationPackV2(curatedInspect.manifest) && (
                        <div className="catalog-field">
                          <label>
                            Instance base URL
                            <input
                              type="url"
                              aria-describedby="curated-base-url-help"
                              value={curatedBaseUrl}
                              disabled={
                                connectingCurated ||
                                !curatedInspect.manifest.instance
                                  .baseUrlEditable
                              }
                              placeholder={
                                curatedInspect.manifest.instance
                                  .defaultBaseUrl ?? "https://example.com"
                              }
                              onChange={(event) =>
                                setCuratedBaseUrl(event.target.value)
                              }
                            />
                          </label>
                          <small id="curated-base-url-help">
                            {curatedInspect.manifest.instance.baseUrlEditable
                              ? "The address of your cloud or self-hosted instance."
                              : "Fixed by the integration pack."}
                          </small>
                        </div>
                      )}
                      <SetupFieldsEditor
                        fields={resolveExternalAppFields(
                          curatedInspect.manifest,
                        )}
                        draft={curatedDraft}
                        setDraft={setCuratedDraft}
                        disabled={connectingCurated}
                      />
                    </fieldset>
                  </section>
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
                  <ErrorNotice message={connectError} />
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
          aria-labelledby="catalog-install-title"
          aria-busy={inspectingManifest || installingExternal}
          onCancel={(event) => {
            event.preventDefault();
            closeInstallModal();
          }}
          onClose={() => {
            if (!inspectingManifest && !installingExternal) resetInstall();
          }}
        >
          <h2 id="catalog-install-title">Install external app</h2>
          {installedSecret ? (
            <>
              <p role="status" className="notice success">
                <CheckCircle aria-hidden="true" />
                <span>
                  <strong>{installedSecret.appName}</strong> is installed and
                  enabled.
                </span>
              </p>
              <OneTimeWebhookSecretBanner
                secret={installedSecret.secret}
                mcpUrl={installedSecret.mcpUrl}
              />
              {installedSecret.inboundHookPath && (
                <InboundHookUrlBox
                  inboundHookPath={installedSecret.inboundHookPath}
                />
              )}
              <div className="dialog-actions">
                <button
                  type="button"
                  className="primary"
                  onClick={closeInstallModal}
                >
                  I have stored it
                </button>
              </div>
            </>
          ) : (
            <>
              <p>
                Load an <code>app.json</code> manifest from a URL, or paste or
                upload it. You review what the app can reach before anything is
                installed.
              </p>
              <div
                className="segmented"
                role="group"
                aria-label="Manifest import mode"
              >
                <button
                  type="button"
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
                  aria-pressed={installMode === "json"}
                  onClick={() => {
                    setInstallMode("json");
                    setInstallError("");
                  }}
                >
                  Paste or upload app.json
                </button>
              </div>

              {!inspectedManifest && <ErrorNotice message={installError} />}

              {installMode === "url" ? (
                <form
                  className="catalog-section"
                  noValidate
                  onSubmit={(event) => {
                    event.preventDefault();
                    void fetchManifestFromUrl();
                  }}
                >
                  <fieldset className="record-fields">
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
                    </div>
                  </fieldset>
                  <div className="catalog-actions">
                    <button
                      type="submit"
                      className={inspectedManifest ? undefined : "primary"}
                      disabled={inspectingManifest || installingExternal}
                    >
                      {inspectingManifest ? "Fetching…" : "Fetch manifest"}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="catalog-section">
                  <fieldset className="record-fields">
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
                    </div>
                    <div className="catalog-field">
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
                    </div>
                  </fieldset>
                  <div className="catalog-actions">
                    <button
                      type="button"
                      className={inspectedManifest ? undefined : "primary"}
                      disabled={inspectingManifest || installingExternal}
                      onClick={() => void inspectManifestJson()}
                    >
                      {inspectingManifest ? "Inspecting…" : "Inspect manifest"}
                    </button>
                  </div>
                </div>
              )}

              {inspectedManifest && installDraft && customTrustReview && (
                <>
                  <section
                    className="catalog-section"
                    aria-labelledby="catalog-review-title"
                  >
                    <h3 id="catalog-review-title">
                      {inspectedManifest.manifest.name}{" "}
                      <small>v{inspectedManifest.manifest.version}</small>
                    </h3>
                    {inspectedManifest.manifest.description && (
                      <p>{inspectedManifest.manifest.description}</p>
                    )}
                    <div
                      className="notice warn"
                      role="status"
                      data-testid="unverified-trust-review"
                    >
                      <Warning aria-hidden="true" />
                      <span>
                        <strong>{customTrustReview.warningTitle}.</strong> This
                        manifest is not from the curated library. Check the
                        target host, the tools and their risk tiers, the inbound
                        webhooks and the workspace actions it asks for before
                        you install it.
                      </span>
                    </div>
                    <dl className="record-properties">
                      <dt>ID</dt>
                      <dd>
                        <code>{inspectedManifest.manifest.id}</code>
                      </dd>
                      <dt>Target host</dt>
                      <dd>
                        <CodeOr
                          value={customTrustReview.targetHost}
                          otherwise="Set when you install"
                        />
                      </dd>
                      <dt>Base URL</dt>
                      <dd>
                        <CodeOr
                          value={customTrustReview.targetBaseUrl}
                          otherwise="Set when you install"
                        />
                      </dd>
                      <dt>Webhook</dt>
                      <dd>
                        <CodeOr
                          value={resolveExternalAppWebhookPath(
                            inspectedManifest.manifest,
                          )}
                          otherwise={
                            customTrustReview.inboundWebhooks.length > 0
                              ? `${customTrustReview.inboundWebhooks.length} inbound ${customTrustReview.inboundWebhooks.length === 1 ? "hook" : "hooks"}`
                              : "None"
                          }
                        />
                      </dd>
                      <dt>Health check</dt>
                      <dd>
                        <CodeOr
                          value={resolveExternalAppHealthPath(
                            inspectedManifest.manifest,
                          )}
                          otherwise="None"
                        />
                      </dd>
                      <dt>Subscribes to</dt>
                      <dd>
                        {inspectedManifest.manifest.subscribes.length
                          ? inspectedManifest.manifest.subscribes.join(", ")
                          : "None"}
                      </dd>
                    </dl>
                  </section>

                  {isIntegrationPackV2(inspectedManifest.manifest) && (
                    <>
                      <section className="catalog-section">
                        <h3>Connection</h3>
                        <fieldset className="record-fields">
                          <div className="catalog-field">
                            <label>
                              Instance base URL
                              <input
                                type="url"
                                value={customBaseUrl}
                                disabled={
                                  installingExternal ||
                                  !inspectedManifest.manifest.instance
                                    .baseUrlEditable
                                }
                                placeholder={
                                  inspectedManifest.manifest.instance
                                    .defaultBaseUrl ?? "https://example.com"
                                }
                                onChange={(event) =>
                                  setCustomBaseUrl(event.target.value)
                                }
                              />
                            </label>
                          </div>
                        </fieldset>
                      </section>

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

                  <section className="catalog-section">
                    <h3>Requested workspace actions</h3>
                    <CapabilitiesTable
                      capabilities={inspectedManifest.capabilities}
                    />
                  </section>

                  {resolveExternalAppFields(inspectedManifest.manifest).length >
                    0 && (
                    <section className="catalog-section">
                      <h3>Setup</h3>
                      <fieldset className="record-fields">
                        <SetupFieldsEditor
                          fields={resolveExternalAppFields(
                            inspectedManifest.manifest,
                          )}
                          draft={installDraft}
                          setDraft={setInstallDraft}
                          disabled={installingExternal}
                        />
                      </fieldset>
                    </section>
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
                    <ErrorNotice message={installError} />
                  </div>
                </>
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
            </>
          )}
        </Dialog>
      )}

      {activeExternalApp && extDraft && activeHealth && (
        <Dialog
          ref={extDialogRef}
          aria-labelledby="catalog-ext-drawer-title"
          aria-busy={extPanelBusy}
          onCancel={(event) => {
            event.preventDefault();
            closeExternalDetails();
          }}
          onClose={() => {
            if (!extDrawerBusy && busyAppId === null) resetExternalDetails();
          }}
        >
          <h2 id="catalog-ext-drawer-title">
            {activeExternalApp.name} <small>v{activeExternalApp.version}</small>
          </h2>
          <p>
            {activeExternalApp.description ||
              resolveExternalAppBaseUrl(
                activeExternalApp.manifest,
                activeExternalApp.baseUrl,
              ) ||
              activeExternalApp.slug}
          </p>
          {rotatedSecret && (
            <OneTimeWebhookSecretBanner
              secret={rotatedSecret}
              mcpUrl={mcpUrl}
              onDismiss={() => setRotatedSecret(null)}
            />
          )}
          {activeUpdateVersion && (
            <p role="status" className="notice">
              <ArrowCircleUp aria-hidden="true" />
              <span>
                <strong>Version {activeUpdateVersion} is in the catalog.</strong>{" "}
                This installation stays on v{activeExternalApp.version}.
              </span>
              <button
                type="button"
                className="quiet"
                onClick={() => void openDiffReview(activeExternalApp)}
              >
                Compare versions
              </button>
            </p>
          )}

          <dl className="record-properties">
            <dt>Status</dt>
            <dd>
              <span
                className={`badge${activeExternalApp.enabled ? " success" : ""}`}
              >
                {activeExternalApp.enabled ? "Enabled" : "Disabled"}
              </span>
            </dd>
            <dt>Health</dt>
            <dd>
              <span className={`badge${activeHealth.tone}`}>
                {activeHealth.label}
              </span>
              {activeExternalApp.lastHealthCheckAt && (
                <>
                  {" "}
                  checked{" "}
                  <time dateTime={activeExternalApp.lastHealthCheckAt}>
                    {formatDateTime(activeExternalApp.lastHealthCheckAt)}
                  </time>
                </>
              )}
              {activeExternalApp.lastHealthError
                ? ` · ${activeExternalApp.lastHealthError}`
                : ""}
            </dd>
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
              <CodeOr
                value={resolveExternalAppBaseUrl(
                  activeExternalApp.manifest,
                  activeExternalApp.baseUrl,
                )}
                otherwise="Not set"
              />
            </dd>
            <dt>MCP URL</dt>
            <dd>
              <code>{mcpUrl}</code>
            </dd>
            <dt>Webhook secret</dt>
            <dd>
              {activeExternalApp.hasWebhookSecret
                ? `Set, version ${activeExternalApp.webhookSecretVersion}. The value is hidden.`
                : "Not set"}
            </dd>
            <dt>Subscribes to</dt>
            <dd>
              {activeExternalApp.subscribes.length
                ? activeExternalApp.subscribes.join(", ")
                : "None"}
            </dd>
          </dl>

          <div className="catalog-section catalog-actions">
            <button
              type="button"
              disabled={extPanelBusy}
              onClick={() => void toggleExternalApp(activeExternalApp)}
            >
              {busyAppId === activeExternalApp.id
                ? activeExternalApp.enabled
                  ? "Disabling…"
                  : "Enabling…"
                : activeExternalApp.enabled
                  ? "Disable"
                  : "Enable"}
            </button>
            <button
              type="button"
              disabled={extPanelBusy}
              onClick={() => void testExternalHealth()}
            >
              Test health
            </button>
            <button
              type="button"
              disabled={extPanelBusy}
              onClick={() => void rotateExternalSecret()}
            >
              Rotate webhook secret
            </button>
            {confirm && (
              <button
                className="danger"
                type="button"
                disabled={extPanelBusy}
                onClick={() => void removeExternalApp()}
              >
                Remove
              </button>
            )}
          </div>

          {activeExternalApp.inboundHookPath && (
            <InboundHookUrlBox
              inboundHookPath={activeExternalApp.inboundHookPath}
            />
          )}

          {(activeExternalApp.setupSchema.length > 0 ||
            isIntegrationPackV2(activeExternalApp.manifest)) && (
            <form
              id="catalog-ext-setup"
              className="catalog-section"
              onSubmit={(event) => {
                event.preventDefault();
                void saveExternalConfiguration();
              }}
            >
              <h3>Setup and secrets</h3>
              <fieldset className="record-fields">
                {isIntegrationPackV2(activeExternalApp.manifest) &&
                  activeExternalApp.manifest.instance.baseUrlEditable && (
                    <div className="catalog-field">
                      <label>
                        Instance base URL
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
                <SetupFieldsEditor
                  fields={activeExternalApp.setupSchema}
                  secretKeys={activeExternalApp.secretKeys}
                  draft={extDraft}
                  setDraft={setExtDraft}
                  disabled={extDrawerBusy}
                />
              </fieldset>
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
            </form>
          )}

          <section className="catalog-section">
            <h3>Workspace actions</h3>
            <CapabilitiesTable capabilities={activeExternalApp.capabilities} />
          </section>

          <section className="catalog-section">
            <h3>Recent webhook deliveries</h3>
            {loadingDeliveries ? (
              <p role="status" className="module-status">
                Loading deliveries…
              </p>
            ) : deliveries.length === 0 ? (
              <p className="module-empty">
                No deliveries yet. The latest ten appear here once this app
                receives an event.
              </p>
            ) : (
              <div className="table-scroll">
                <table className="list-table">
                  <thead>
                    <tr>
                      <th>Event</th>
                      <th>Status</th>
                      <th className="numeric">Attempts</th>
                      <th>Updated</th>
                      <th>Response</th>
                    </tr>
                  </thead>
                  <tbody>
                    {deliveries.map((delivery) => (
                      <tr key={delivery.id}>
                        <td>
                          <code>{delivery.eventType}</code>
                        </td>
                        <td>
                          <span
                            className={`badge${DELIVERY_STATUS[delivery.status].tone}`}
                          >
                            {DELIVERY_STATUS[delivery.status].label}
                          </span>
                        </td>
                        <td className="numeric">{delivery.attempts}</td>
                        <td>
                          <time dateTime={delivery.updatedAt}>
                            {formatDateTime(delivery.updatedAt)}
                          </time>
                        </td>
                        <td
                          className="catalog-response"
                          title={deliveryResponse(delivery) || undefined}
                        >
                          {deliveryResponse(delivery) || "—"}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="dialog-actions">
            <button
              className="quiet"
              type="button"
              disabled={extPanelBusy}
              onClick={closeExternalDetails}
            >
              Close
            </button>
            {/* The setup form is long, so its save button stays in view down here. */}
            {(activeExternalApp.setupSchema.length > 0 ||
              isIntegrationPackV2(activeExternalApp.manifest)) && (
              <button
                type="submit"
                form="catalog-ext-setup"
                className="primary"
                disabled={extPanelBusy}
              >
                {savingExternal ? "Saving…" : "Save configuration"}
              </button>
            )}
            <ErrorNotice message={extDrawerError} />
          </div>
        </Dialog>
      )}

      {diffOpen && diffTargetApp && (
        <Dialog
          ref={diffDialogRef}
          aria-labelledby="catalog-diff-title"
          aria-busy={diffLoading}
          onCancel={(event) => {
            event.preventDefault();
            closeDiffReview();
          }}
          onClose={() => {
            if (!diffLoading) resetDiffReview();
          }}
        >
          <h2 id="catalog-diff-title">
            Catalog changes for {diffTargetApp.name}
          </h2>
          <p>
            Your installed copy is a snapshot and never changes on its own.
            This is what the current catalog version would change.
          </p>

          <ErrorNotice message={diffError} />
          {diffLoading && (
            <p role="status" className="module-status">
              Checking the checksum and comparing manifests…
            </p>
          )}

          {diffResult && (
            <>
              <dl className="record-properties">
                <dt>Installed</dt>
                <dd>v{diffTargetApp.version}</dd>
                <dt>Catalog</dt>
                <dd>v{diffResult.entry.version}</dd>
                <dt>Checksum</dt>
                <dd>
                  <code>SHA-256 {diffResult.entry.sha256.slice(0, 12)}…</code>
                </dd>
              </dl>

              {!diffResult.diff.hasChanges ? (
                <p className="module-empty">
                  The installed copy matches the catalog version. There is
                  nothing to review.
                </p>
              ) : (
                <>
                  {diffResult.diff.addedTools.length > 0 && (
                    <section className="catalog-section">
                      <h3>Added tools</h3>
                      <div className="table-scroll">
                        <table className="list-table catalog-tools">
                          <thead>
                            <tr>
                              <th>Tool</th>
                              <th>Risk</th>
                              <th>Approval</th>
                            </tr>
                          </thead>
                          <tbody>
                            {diffResult.diff.addedTools.map((tool) => (
                              <tr key={tool.name}>
                                <td>
                                  <ToolName
                                    name={tool.name}
                                    method={tool.method}
                                  />
                                </td>
                                <td>
                                  <RiskBadge tier={tool.riskTier} />
                                </td>
                                <td>
                                  {tool.defaultApproval === "always_approve"
                                    ? "Always ask"
                                    : "By policy"}
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}

                  {diffResult.diff.changedTools.length > 0 && (
                    <section className="catalog-section">
                      <h3>Changed risk tiers</h3>
                      <div className="table-scroll">
                        <table className="list-table catalog-tools">
                          <thead>
                            <tr>
                              <th>Tool</th>
                              <th>Installed</th>
                              <th>Catalog</th>
                            </tr>
                          </thead>
                          <tbody>
                            {diffResult.diff.changedTools.map((tool) => (
                              <tr key={tool.name}>
                                <td>
                                  <code
                                    className="catalog-tool-name"
                                    title={tool.name}
                                  >
                                    {tool.name}
                                  </code>
                                </td>
                                <td>
                                  <RiskBadge tier={tool.fromRisk} />
                                </td>
                                <td>
                                  <RiskBadge tier={tool.toRisk} />
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </section>
                  )}

                  <OtherManifestChanges diff={diffResult.diff} />
                </>
              )}

              {diffResult.entry.version !== diffTargetApp.version && (
                <p className="notice catalog-section">
                  <Info aria-hidden="true" />
                  <span>
                    Updating in place is not available. To move to v
                    {diffResult.entry.version}, remove {diffTargetApp.name} and
                    connect it again from the library. It gets a new webhook
                    secret and inbound webhook URL, and you enter its settings
                    again.
                  </span>
                </p>
              )}
            </>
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

      <CustomModuleBuilderDialog
        open={builderOpen}
        Dialog={Dialog}
        actions={actions}
        existingSlugs={existingCustomSlugs}
        onClose={() => setBuilderOpen(false)}
        onCreated={async (created) => {
          setCustomModules((prev) =>
            [...prev.filter((m) => m.slug !== created.slug), created].sort(
              (a, b) => a.name.localeCompare(b.name),
            ),
          );
          await onInvalidate?.();
          setNotice(
            `Created custom module "${created.name}" at /${created.slug}.`,
          );
        }}
      />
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
      navigation={props.navigation}
      viewState={props.viewState}
      onInvalidate={() => router.invalidate()}
    />
  );
}

export const webModule: WebModule = {
  manifest: catalogManifest,
  title: "App Catalog",
  description: "Enable, disable and configure workspace apps.",
  viewLabel: "Catalog",
  icon: SquaresFour,
  layout: "workspace",
  component: CatalogPage,
};
