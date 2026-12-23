import { z } from "zod";
import { defineEvent } from "./events.ts";

export const STARTER_APP_IDS = [
  "projects",
  "documents",
  "memory",
  "agents",
] as const;

export const CATALOG_APP_IDS = [
  "crm",
  "support",
  "messaging",
  "calendar",
  "inbox",
  "github",
  "ops",
  "reports",
  "automations",
  "remote-plugins",
  "capture",
  "billing",
  "broadcasts",
  "outbound",
  "studio",
] as const;

export const ALL_APP_IDS = [...STARTER_APP_IDS, ...CATALOG_APP_IDS] as const;

export const AppId = z.enum(ALL_APP_IDS);
export type AppId = z.infer<typeof AppId>;

export const AppCategory = z.enum([
  "work",
  "knowledge",
  "agents",
  "revenue",
  "support",
  "communication",
  "engineering",
  "operations",
  "automation",
  "extensions",
]);
export type AppCategory = z.infer<typeof AppCategory>;

export const AppConfigField = z.strictObject({
  key: z.string().min(1).max(100),
  label: z.string().min(1).max(100),
  type: z.enum(["string", "url", "boolean", "secret"]),
  required: z.boolean().optional(),
  /**
   * Explicit allowlist flag for fields writable via `workspace.app.configureDefaults`
   * over MCP. Any new consumer or `safeDefault: true` addition must be reviewed for
   * privacy, cost, or SSRF impact; never set on secrets, URLs, routing IDs, or
   * security toggles.
   */
  safeDefault: z.boolean().optional(),
  description: z.string().max(400).optional(),
  placeholder: z.string().max(200).optional(),
});
export type AppConfigField = z.infer<typeof AppConfigField>;

export const AppCatalogEntry = z.strictObject({
  id: AppId,
  name: z.string().min(1),
  category: AppCategory,
  description: z.string().min(1),
  starter: z.boolean(),
  defaultEnabled: z.boolean(),
  pluginNames: z.array(z.string().min(1)),
  permissions: z.array(z.string().min(1)),
  fields: z.array(AppConfigField),
});
export type AppCatalogEntry = z.infer<typeof AppCatalogEntry>;

export const APP_CATALOG: readonly AppCatalogEntry[] = [
  {
    id: "projects",
    name: "Projects",
    category: "work",
    description:
      "Projects, tasks, cycles, milestones, and request triage.",
    starter: true,
    defaultEnabled: true,
    pluginNames: ["projects"],
    permissions: ["project:read", "project:write", "onboarding:run"],
    fields: [
      {
        key: "defaultKeyPrefix",
        label: "Default project key prefix",
        type: "string",
        safeDefault: true,
        description: "Suggested key prefix for newly created projects.",
        placeholder: "PROJ",
      },
    ],
  },
  {
    id: "documents",
    name: "Documents",
    category: "knowledge",
    description:
      "Collaborative spaces, rich documents, comments, and file attachments.",
    starter: true,
    defaultEnabled: true,
    pluginNames: ["documents"],
    permissions: ["documents:read", "documents:write"],
    fields: [
      {
        key: "defaultVisibility",
        label: "Default space visibility",
        type: "string",
        safeDefault: true,
        description: "Default visibility applied to new document spaces.",
        placeholder: "workspace",
      },
    ],
  },
  {
    id: "memory",
    name: "Memory",
    category: "knowledge",
    description:
      "Shared business memory (facts, decisions, playbooks, learnings), Slack capture, reviewed briefs, and replies.",
    starter: true,
    defaultEnabled: true,
    pluginNames: ["memory", "memory-slack-outbound"],
    permissions: [
      "memory:read",
      "memory:write",
      "memory:configure",
      "memory:capture",
      "memory:reply",
      "memory:send",
    ],
    fields: [
      {
        key: "slackTeamId",
        label: "Slack team ID",
        type: "string",
        description: "Workspace Slack team identifier for channel capture.",
        placeholder: "T01234567",
      },
      {
        key: "slackBotToken",
        label: "Slack bot token",
        type: "secret",
        description: "Bot token used for outbound Slack replies.",
        placeholder: "xoxb-...",
      },
      {
        key: "slackSigningSecret",
        label: "Slack signing secret",
        type: "secret",
        description: "Signing secret to verify inbound Slack event payloads.",
      },
    ],
  },
  {
    id: "agents",
    name: "Agents",
    category: "agents",
    description:
      "Provider connections, budgets, registered agents, and agent runs.",
    starter: true,
    defaultEnabled: true,
    pluginNames: [
      "agents",
      "agents-managed-anthropic",
      "agents-managed-openai",
      "agents-managed-openai-compatible",
      "agents-managed-ollama",
    ],
    permissions: ["agents:run", "agents:report", "agents:manage"],
    fields: [
      {
        key: "defaultModel",
        label: "Default model",
        type: "string",
        safeDefault: true,
        description: "Default model identifier for agent runs.",
        placeholder: "claude-sonnet-4-6",
      },
      {
        key: "anthropicApiKey",
        label: "Anthropic API key",
        type: "secret",
        description: "Optional workspace Anthropic credential.",
        placeholder: "sk-ant-...",
      },
      {
        key: "openaiApiKey",
        label: "OpenAI API key",
        type: "secret",
        description: "Optional workspace OpenAI credential.",
        placeholder: "sk-...",
      },
    ],
  },
  {
    id: "crm",
    name: "CRM",
    category: "revenue",
    description:
      "Companies, contacts, deals, pipeline stages, and record timelines.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["crm"],
    permissions: ["deal:read", "deal:write", "activity:read", "activity:write"],
    fields: [
      {
        key: "defaultCurrency",
        label: "Default currency",
        type: "string",
        safeDefault: true,
        description: "Three-letter ISO currency code for new deals.",
        placeholder: "USD",
      },
      {
        key: "enforceDealApproval",
        label: "Require deal approval",
        type: "boolean",
        description: "Require explicit approval attributes on won deals.",
      },
      {
        key: "googlePlacesApiKey",
        label: "Google Places API key",
        type: "secret",
        description:
          "Optional Google Places API (New) key used by CRM company enrichment.",
      },
    ],
  },
  {
    id: "support",
    name: "Support",
    category: "support",
    description:
      "Customer support tickets, queues, SLA timers, canned replies, and merging.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["support"],
    permissions: [
      "support:read",
      "support:write",
      "support:send",
      "support:manage",
      "support:sla",
      "support:mail",
    ],
    fields: [
      {
        key: "defaultSlaHours",
        label: "Default SLA (hours)",
        type: "string",
        safeDefault: true,
        description: "Fallback response SLA target for new tickets.",
        placeholder: "24",
      },
      {
        key: "inboundWebhookUrl",
        label: "Escalation webhook URL",
        type: "url",
        description: "Optional webhook endpoint notified on SLA breaches.",
        placeholder: "https://hooks.example.com/support",
      },
      {
        key: "webhookSecret",
        label: "Webhook signing secret",
        type: "secret",
        description: "Secret used to sign outbound support webhook payloads.",
      },
      {
        key: "emailInbox",
        label: "Email inbox",
        type: "string",
        description:
          "The mail provider inbox or sending address Support sends from and receives on.",
        placeholder: "support@example.com",
      },
      {
        key: "emailApiKey",
        label: "Email provider API key",
        type: "secret",
        description:
          "The mail provider API key Support sends replies with. Stored encrypted.",
      },
      {
        key: "emailWebhookSecret",
        label: "Email webhook signing secret",
        type: "secret",
        description:
          "The signing secret of the mail provider webhook that delivers inbound mail.",
      },
    ],
  },
  {
    id: "messaging",
    name: "Messaging",
    category: "communication",
    description:
      "Team channels, direct messages, threads, and reactions.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["messaging"],
    permissions: ["messaging:read", "messaging:write", "messaging:automate"],
    fields: [
      {
        key: "allowExternalWebhooks",
        label: "Allow external webhooks",
        type: "boolean",
        description: "Allow automations to trigger external message relays.",
      },
    ],
  },
  {
    id: "calendar",
    name: "Calendar",
    category: "work",
    description:
      "Shared and personal calendars, recurring events, reminders, and ICS feeds.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["calendar"],
    permissions: [
      "calendar:read",
      "calendar:write",
      "calendar:feed",
      "calendar:serve",
      "calendar:remind",
    ],
    fields: [
      {
        key: "defaultTimeZone",
        label: "Default time zone",
        type: "string",
        safeDefault: true,
        description: "IANA time zone for workspace-wide calendar events.",
        placeholder: "UTC",
      },
      {
        key: "publicFeedsEnabled",
        label: "Enable ICS feeds",
        type: "boolean",
        description: "Allow members to issue read-only calendar feed tokens.",
      },
    ],
  },
  {
    id: "inbox",
    name: "Inbox",
    category: "communication",
    description:
      "Connected customer email mailboxes, thread triage, and reviewed replies.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["inbox", "inbox-gmail"],
    permissions: [
      "inbox:read",
      "inbox:write",
      "inbox:send",
      "inbox:manage",
      "inbox:run",
    ],
    fields: [
      {
        key: "googleClientId",
        label: "Google OAuth client ID",
        type: "string",
        description: "OAuth client ID for Gmail mailbox sync.",
      },
      {
        key: "googleClientSecret",
        label: "Google OAuth client secret",
        type: "secret",
        description: "OAuth client secret for Gmail mailbox sync.",
      },
      {
        key: "syncEnabled",
        label: "Background sync enabled",
        type: "boolean",
        description: "Sync connected mailboxes on the worker schedule.",
      },
    ],
  },
  {
    id: "github",
    name: "GitHub",
    category: "engineering",
    description:
      "Signed GitHub webhook intake linking pull requests, issues, and releases.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["github"],
    permissions: [
      "github:read",
      "github:write",
      "github:configure",
      "github:ingest",
    ],
    fields: [
      {
        key: "defaultOwner",
        label: "Default GitHub organization",
        type: "string",
        safeDefault: true,
        description: "Default owner/organization slug for repository setup.",
        placeholder: "acme",
      },
      {
        key: "webhookSecret",
        label: "Webhook secret",
        type: "secret",
        description: "HMAC-SHA256 secret configured on GitHub webhooks.",
      },
      {
        key: "apiToken",
        label: "GitHub API token",
        type: "secret",
        description: "Optional personal or app token for metadata lookups.",
      },
    ],
  },
  {
    id: "ops",
    name: "Ops",
    category: "operations",
    description:
      "Signed alert intake and alert records linked to Projects tasks and Support tickets.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["ops"],
    permissions: ["ops:read", "ops:write", "ops:configure", "ops:ingest"],
    fields: [
      {
        key: "defaultSourceKey",
        label: "Default alert source key",
        type: "string",
        safeDefault: true,
        description: "Primary alert source identifier.",
        placeholder: "production",
      },
      {
        key: "webhookSecret",
        label: "Alert signing secret",
        type: "secret",
        description: "HMAC secret for verifying inbound alert deliveries.",
      },
    ],
  },
  {
    id: "reports",
    name: "Reports",
    category: "operations",
    description:
      "Operating reports on tasks, support, sales, operations, messages, and documents.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["reports"],
    permissions: ["reports:read"],
    fields: [
      {
        key: "includeForecasts",
        label: "Include pipeline forecasts",
        type: "boolean",
        description: "Display weighted pipeline summaries in reports.",
      },
    ],
  },
  {
    id: "automations",
    name: "Automations",
    category: "automation",
    description:
      "Rules that run one action when a workspace event happens.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["automations"],
    permissions: ["automations:read", "automations:run", "automations:paired"],
    fields: [
      {
        key: "maxConcurrentRuns",
        label: "Max concurrent runs",
        type: "string",
        safeDefault: true,
        description: "Maximum automation rules evaluated concurrently.",
        placeholder: "10",
      },
      {
        key: "webhookSigningSecret",
        label: "Outbound signing secret",
        type: "secret",
        description: "Optional secret used when automations sign deliveries.",
      },
    ],
  },
  {
    id: "remote-plugins",
    name: "Remote Plugins",
    category: "extensions",
    description:
      "External apps and remote plugin runners connected over MCP and webhooks.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["remote-plugins", "remote-plugins-local"],
    permissions: [
      "remote-plugins:read",
      "remote-plugins:manage",
      "remote-plugins:run",
      "remote-plugins:report",
    ],
    fields: [
      {
        key: "runnerEndpoint",
        label: "Runner endpoint URL",
        type: "url",
        description: "Base HTTP endpoint for external app runners.",
        placeholder: "https://apps.example.com",
      },
      {
        key: "runnerToken",
        label: "Runner bearer token",
        type: "secret",
        description: "Shared token authenticating external runner callbacks.",
      },
    ],
  },
  {
    id: "capture",
    name: "Capture",
    category: "revenue",
    description:
      "Public lead capture forms, double opt-in verification, UTM attribution, and idempotent CRM ingestion.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["capture"],
    permissions: [
      "capture:read",
      "capture:write",
      "capture:ingest",
      "capture:confirm",
    ],
    fields: [
      {
        key: "defaultConfirmationFrom",
        label: "Default confirmation sender",
        type: "string",
        description:
          "Optional transactional email address used for double opt-in confirmations when a form omits one.",
        placeholder: "noreply@example.com",
      },
      {
        key: "defaultConfirmationFromName",
        label: "Default confirmation sender name",
        type: "string",
        safeDefault: true,
        description:
          "Optional display name for double opt-in confirmation emails. When blank, falls back to Broadcasts' default sender name.",
        placeholder: "Acme Team",
      },
      {
        key: "emailApiKey",
        label: "Transactional email API key (Resend)",
        type: "secret",
        description:
          "Optional Resend API key for double opt-in confirmation emails. When blank, Capture uses Broadcasts' Resend API key if enabled, or the workspace default email transport. Stored encrypted.",
      },
      {
        key: "allowedRedirectHosts",
        label: "Allowed redirect hosts",
        type: "string",
        description:
          "Comma-separated allowlisted HTTPS hostnames for post-submission booking redirects.",
        placeholder: "cal.example.com, app.example.com",
      },
      {
        key: "turnstileSiteKey",
        label: "Turnstile site key",
        type: "string",
        description: "Optional Cloudflare Turnstile public site key.",
      },
      {
        key: "turnstileSecretKey",
        label: "Turnstile secret key",
        type: "secret",
        description: "Optional Cloudflare Turnstile secret key. Stored encrypted.",
      },
    ],
  },
  {
    id: "billing",
    name: "Billing",
    category: "revenue",
    description:
      "Invoices, minor-unit line items, payment links, outbound invoice email, and payment tracking.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["billing"],
    permissions: [
      "billing:read",
      "billing:write",
      "billing:send",
      "billing:manage",
      "billing:mail",
    ],
    fields: [
      {
        key: "defaultCurrency",
        label: "Default currency",
        type: "string",
        safeDefault: true,
        description: "Three-letter ISO currency code for new invoices.",
        placeholder: "USD",
      },
      {
        key: "defaultDueDays",
        label: "Default due days",
        type: "string",
        safeDefault: true,
        description: "Default number of days until new invoices are due.",
        placeholder: "30",
      },
      {
        key: "paymentTermsNote",
        label: "Default payment terms note",
        type: "string",
        safeDefault: true,
        description: "Default payment terms note applied to new invoices.",
        placeholder: "Net 30",
      },
      {
        key: "emailFromAddress",
        label: "Invoice sender email",
        type: "string",
        description:
          "Sender email address used when emailing invoices to customers.",
        placeholder: "billing@example.com",
      },
      {
        key: "emailApiKey",
        label: "Email provider API key",
        type: "secret",
        description:
          "API key used to send outbound invoice emails. Stored encrypted.",
      },
      {
        key: "providerApiKey",
        label: "Payment provider API key",
        type: "secret",
        description:
          "API key used to create hosted payment links. Stored encrypted.",
      },
      {
        key: "providerWebhookSecret",
        label: "Payment webhook signing secret",
        type: "secret",
        description:
          "Signing secret used to verify inbound payment webhook payloads. Stored encrypted.",
      },
    ],
  },
  {
    id: "broadcasts",
    name: "Broadcasts",
    category: "communication",
    description:
      "Audience email campaigns, scheduled delivery, suppression lists, and one-click unsubscribe.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["broadcasts"],
    permissions: [
      "broadcasts:read",
      "broadcasts:write",
      "broadcasts:send",
      "broadcasts:manage",
      "broadcasts:mail",
      "broadcasts:ingest",
    ],
    fields: [
      {
        key: "defaultFromName",
        label: "Default sender name",
        type: "string",
        safeDefault: true,
        description: "Default display name for campaign emails.",
        placeholder: "Updates Team",
      },
      {
        key: "defaultFromEmail",
        label: "Default sender email",
        type: "string",
        description:
          "Default sender email address used for campaign emails when a campaign omits one.",
        placeholder: "updates@example.com",
      },
      {
        key: "replyToEmail",
        label: "Default reply-to email",
        type: "string",
        description:
          "Optional default reply-to email address for campaign emails.",
        placeholder: "replies@example.com",
      },
      {
        key: "emailApiKey",
        label: "Email provider API key",
        type: "secret",
        description:
          "API key used to send outbound campaign emails. Stored encrypted.",
      },
      {
        key: "emailWebhookSecret",
        label: "Email webhook signing secret",
        type: "secret",
        description:
          "Standard Webhooks / Svix signing secret for inbound bounce and complaint events. Stored encrypted.",
      },
      {
        key: "unsubscribeSigningSecret",
        label: "Unsubscribe link signing secret",
        type: "secret",
        description:
          "HMAC secret used to sign one-click unsubscribe links. Stored encrypted.",
      },
    ],
  },
  {
    id: "outbound",
    name: "Outbound",
    category: "revenue",
    description:
      "Approval-gated 1:1 outbound email sequences, multi-mailbox pacing, deliverability circuit breakers, and reply stop controls.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["outbound"],
    permissions: [
      "outbound:read",
      "outbound:write",
      "outbound:send",
      "outbound:manage",
      "outbound:run",
    ],
    fields: [
      {
        key: "defaultSendWindowTz",
        label: "Default send window time zone",
        type: "string",
        safeDefault: true,
        description: "Default IANA time zone for sequence send windows.",
        placeholder: "UTC",
      },
      {
        key: "allowTemplateApprovedSequences",
        label: "Allow template-approved sequences",
        type: "boolean",
        description:
          "Allow workspace owners to pre-approve sequence templates for automatic sending without per-email batch approval.",
      },
      {
        key: "defaultDomainDailyCap",
        label: "Default domain daily cap",
        type: "string",
        description: "Initial daily send cap per domain before ramp-up.",
        placeholder: "10",
      },
      {
        key: "dailyBounceLimitRate",
        label: "Bounce rate circuit-breaker threshold",
        type: "string",
        description:
          "Maximum rolling 7-day hard-bounce rate before pausing a domain or mailbox.",
        placeholder: "0.03",
      },
      {
        key: "dailyComplaintLimitRate",
        label: "Complaint rate circuit-breaker threshold",
        type: "string",
        description:
          "Maximum rolling 7-day spam complaint rate before pausing a domain or mailbox.",
        placeholder: "0.001",
      },
      {
        key: "emailWebhookSigningSecret",
        label: "Outbound email webhook signing secret",
        type: "secret",
        description:
          "Standard Webhooks signing secret (whsec_...) for POST /webhooks/email/outbound bounce and complaint feedback. Stored encrypted.",
      },
    ],
  },
  {
    id: "studio",
    name: "Studio",
    category: "revenue",
    description:
      "Memory-grounded multi-channel drafting, media assets, editorial calendar, UTM link builder, approval-gated publishing, and reviewed memory learnings.",
    starter: false,
    defaultEnabled: false,
    pluginNames: ["studio"],
    permissions: [
      "studio:read",
      "studio:write",
      "studio:promote",
      "studio:publish",
      "studio:manage",
    ],
    fields: [
      {
        key: "defaultTimeZone",
        label: "Default time zone",
        type: "string",
        safeDefault: true,
        description: "Default IANA time zone for new Studio drafts.",
        placeholder: "UTC",
      },
      {
        key: "defaultUtmSource",
        label: "Default UTM source",
        type: "string",
        safeDefault: true,
        description: "Default utm_source value suggested for Studio UTM links.",
        placeholder: "newsletter",
      },
      {
        key: "allowedLandingHosts",
        label: "Allowed landing hosts",
        type: "string",
        description:
          "Comma-separated allowlisted HTTPS hostnames for Studio landing URL UTM links.",
        placeholder: "example.com, app.example.com",
      },
    ],
  },
];

const ENTRY_BY_ID = new Map<AppId, AppCatalogEntry>(
  APP_CATALOG.map((entry) => [entry.id, entry]),
);

const PLUGIN_TO_APP_ID = new Map<string, AppId>(
  APP_CATALOG.flatMap((entry) =>
    entry.pluginNames.map((pluginName) => [pluginName, entry.id] as const),
  ),
);

/**
 * Permissions exclusively owned by catalog/starter apps.
 * Core-owned shared permissions (`customer:*`, `person:*`, `configuration:publish`,
 * `member:read`, `agent:manage`, `notification:*`, `audit:*`, `record-activity:read`,
 * `team:*`, `app:manage`) and custom plugin permissions MUST NOT appear here.
 */
export const APP_OWNED_PERMISSIONS: Readonly<Record<string, AppId>> =
  Object.fromEntries(
    APP_CATALOG.flatMap((entry) =>
      entry.permissions.map((permission) => [permission, entry.id] as const),
    ),
  );

export function getAppCatalogEntry(
  appId: string,
): AppCatalogEntry | undefined {
  return ENTRY_BY_ID.get(appId as AppId);
}

export function appIdForPlugin(pluginName: string): AppId | null {
  return PLUGIN_TO_APP_ID.get(pluginName) ?? null;
}

export function filterPermissionsByEnabledApps(
  permissions: readonly string[],
  enabledAppIds: ReadonlySet<string> | readonly string[],
): string[] {
  const enabled =
    enabledAppIds instanceof Set ? enabledAppIds : new Set(enabledAppIds);
  return permissions.filter((permission) => {
    const owner = Object.hasOwn(APP_OWNED_PERMISSIONS, permission)
      ? APP_OWNED_PERMISSIONS[permission]
      : undefined;
    return owner === undefined || enabled.has(owner);
  });
}

export const WorkspaceAppConfigValue = z.union([
  z.string().max(4000),
  z.boolean(),
]);
export type WorkspaceAppConfigValue = z.infer<typeof WorkspaceAppConfigValue>;

export const ListWorkspaceApps = z.strictObject({});
export type ListWorkspaceApps = z.infer<typeof ListWorkspaceApps>;

export const EnableWorkspaceApp = z.strictObject({
  appId: AppId,
});
export type EnableWorkspaceApp = z.infer<typeof EnableWorkspaceApp>;

export const DisableWorkspaceApp = z.strictObject({
  appId: AppId,
});
export type DisableWorkspaceApp = z.infer<typeof DisableWorkspaceApp>;

export const ConfigureWorkspaceApp = z.strictObject({
  appId: AppId,
  config: z
    .record(z.string().min(1).max(100), WorkspaceAppConfigValue)
    .optional(),
  secrets: z
    .record(z.string().min(1).max(100), z.string().min(1).max(4000))
    .optional(),
  clearKeys: z.array(z.string().min(1).max(100)).max(50).optional(),
});
export type ConfigureWorkspaceApp = z.infer<typeof ConfigureWorkspaceApp>;

export const ConfigureWorkspaceAppDefaults = z
  .strictObject({
    appId: AppId,
    defaults: z
      .record(z.string().min(1).max(100), WorkspaceAppConfigValue)
      .optional(),
    clearKeys: z.array(z.string().min(1).max(100)).max(50).optional(),
  })
  .refine(
    (v) =>
      (v.defaults !== undefined && Object.keys(v.defaults).length > 0) ||
      (v.clearKeys !== undefined && v.clearKeys.length > 0),
    "Provide at least one safe default to set or clear",
  );
export type ConfigureWorkspaceAppDefaults = z.infer<
  typeof ConfigureWorkspaceAppDefaults
>;

export const WorkspaceAppView = z.strictObject({
  id: AppId,
  name: z.string(),
  category: AppCategory,
  description: z.string(),
  starter: z.boolean(),
  enabled: z.boolean(),
  configured: z.boolean(),
  config: z.record(z.string(), WorkspaceAppConfigValue),
  secretKeys: z.array(z.string()),
  fields: z.array(AppConfigField),
  configuredAt: z.iso.datetime().nullable(),
  updatedAt: z.iso.datetime().nullable(),
});
export type WorkspaceAppView = z.infer<typeof WorkspaceAppView>;

export const workspaceAppEvents = [
  defineEvent(
    "workspace.app.enabled",
    z.strictObject({
      appId: AppId,
      enabled: z.literal(true),
    }),
  ),
  defineEvent(
    "workspace.app.disabled",
    z.strictObject({
      appId: AppId,
      enabled: z.literal(false),
    }),
  ),
  defineEvent(
    "workspace.app.configured",
    z.strictObject({
      appId: AppId,
      configuredKeys: z.array(z.string()),
      secretKeys: z.array(z.string()),
      configuredAt: z.iso.datetime().nullable(),
    }),
  ),
] as const;
