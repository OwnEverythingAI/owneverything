import { z } from "zod";
import { EventPattern } from "./agent-runner.ts";
import {
  AppCategory,
  AppConfigField,
  WorkspaceAppConfigValue,
} from "./apps.ts";
import {
  ActionRiskTier,
  AgentAutonomyPolicy,
  ExternalToolApprovalMode,
} from "./approvals.ts";
import type { Actor } from "./entities.ts";
import { defineEvent } from "./events.ts";
import { ExternalLinkBadgeTone } from "./external-links.ts";
import { definePort } from "./ports.ts";

/**
 * Remote plugin protocol (ADR 0044). A remote plugin is code that runs outside
 * the application process, with no database connection and no process
 * credentials. It receives one `RemoteRunInvocation`, calls the workspace only
 * through the HTTP MCP gateway with the per-run credential it was given, and
 * reports a `RemoteRunResult` by calling `remote-plugins.run.complete`.
 */
export const REMOTE_PLUGIN_PROTOCOL_VERSION = 1 as const;

/** Per-run gateway credential: valid while the run is leased, stored only as a hash. */
export const RunCredentialSecret = z
  .string()
  .regex(/^oe_run_[A-Za-z0-9_-]{43}$/);

const PluginName = z.string().regex(/^[a-z][a-z0-9-]{0,62}$/);
const ActionName = z
  .string()
  .max(200)
  .regex(/^[a-z][a-z0-9-]*\.[A-Za-z0-9_.-]+$/);
const EventType = z
  .string()
  .max(200)
  .regex(/^[a-z0-9_-]+\.[a-z0-9_.-]+$/);
const CommandName = z.string().regex(/^[a-z][a-zA-Z0-9-]{0,62}$/);
/** A JSON Schema (2020-12) describing a JSON object. */
const ObjectSchema = z
  .record(z.string(), z.unknown())
  .refine((schema) => schema["type"] === "object", {
    message: "Command input and result schemas must describe a JSON object",
  });

export const RemotePluginCommand = z.strictObject({
  name: CommandName,
  description: z.string().max(500).default(""),
  input: ObjectSchema,
  result: ObjectSchema,
});

/**
 * What the runtime executes. Images are pinned by digest and artifacts by
 * SHA-256, so the reviewed manifest names exactly one build.
 */
export const RemotePluginRuntimeReference = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("image"),
    image: z
      .string()
      .max(500)
      .regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/, "Pin the image by digest"),
  }),
  z.strictObject({
    kind: z.literal("artifact"),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);
export type RemotePluginRuntimeReference = z.infer<
  typeof RemotePluginRuntimeReference
>;

/** The longest lease a run may hold. */
export const REMOTE_PLUGIN_MAX_TIMEOUT_SECONDS = 3600;
/** Results travel in one MCP request, which is bounded to 64 KiB. */
export const REMOTE_PLUGIN_MAX_RESULT_BYTES = 32 * 1024;
/** Inputs travel in the invocation payload. */
export const REMOTE_PLUGIN_MAX_INPUT_BYTES = 16 * 1024;

export const RemotePluginLimits = z.strictObject({
  timeoutSeconds: z
    .number()
    .int()
    .min(1)
    .max(REMOTE_PLUGIN_MAX_TIMEOUT_SECONDS)
    .default(60),
  maxResultBytes: z
    .number()
    .int()
    .min(2)
    .max(REMOTE_PLUGIN_MAX_RESULT_BYTES)
    .default(16 * 1024),
});
export type RemotePluginLimits = z.infer<typeof RemotePluginLimits>;

/** The versioned manifest an owner reviews before enabling a remote plugin. */
export const RemotePluginManifest = z
  .strictObject({
    name: PluginName,
    version: z
      .string()
      .max(64)
      .regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/),
    protocolVersion: z.literal(REMOTE_PLUGIN_PROTOCOL_VERSION),
    description: z.string().max(1000).default(""),
    capabilities: z.strictObject({
      /** Public actions the plugin may call through the gateway. */
      actions: z.array(ActionName).max(50).default([]),
      /** Event types the plugin may be dispatched for. Dispatch is not yet implemented. */
      events: z.array(EventType).max(50).default([]),
    }),
    commands: z.array(RemotePluginCommand).min(1).max(20),
    limits: RemotePluginLimits.default({
      timeoutSeconds: 60,
      maxResultBytes: 16 * 1024,
    }),
    runtime: RemotePluginRuntimeReference,
  })
  .superRefine((manifest, ctx) => {
    const unique = (values: string[], path: (string | number)[]) => {
      if (new Set(values).size !== values.length)
        ctx.addIssue({ code: "custom", path, message: "Remove duplicates" });
    };
    unique(
      manifest.commands.map((c) => c.name),
      ["commands"],
    );
    unique(manifest.capabilities.actions, ["capabilities", "actions"]);
    unique(manifest.capabilities.events, ["capabilities", "events"]);
  });
export type RemotePluginManifest = z.infer<typeof RemotePluginManifest>;

/** What the worker asks the runtime to execute. The credential travels beside it. */
export const RemoteRunRequest = z.strictObject({
  protocolVersion: z.literal(REMOTE_PLUGIN_PROTOCOL_VERSION),
  runId: z.uuid(),
  plugin: z.strictObject({ name: PluginName, version: z.string() }),
  command: CommandName,
  /** Already validated against the command's input schema. */
  input: z.unknown(),
  /** The workspace's `/api/mcp` URL. */
  gatewayUrl: z.url(),
  /** When the lease, and with it the credential, ends. */
  deadline: z.iso.datetime({ offset: true }),
});
export type RemoteRunRequest = z.infer<typeof RemoteRunRequest>;

/** What the sandboxed process receives: the request plus its one-time credential. */
export const RemoteRunInvocation = RemoteRunRequest.extend({
  credential: RunCredentialSecret,
});
export type RemoteRunInvocation = z.infer<typeof RemoteRunInvocation>;

/** Reported by the plugin; informational and untrusted. */
export const RemoteRunUsage = z.strictObject({
  durationMs: z.number().int().nonnegative().optional(),
  gatewayCalls: z.number().int().nonnegative().optional(),
});

export const RemoteRunError = z.strictObject({
  code: z.string().regex(/^[A-Z][A-Z0-9_]{0,39}$/),
  message: z.string().max(500),
});

/**
 * Sent once through `remote-plugins.run.complete`: `result` when completed,
 * `error` when failed. One object (not a union) so that it is an MCP tool input.
 */
export const RemoteRunResult = z
  .strictObject({
    protocolVersion: z.literal(REMOTE_PLUGIN_PROTOCOL_VERSION),
    runId: z.uuid(),
    status: z.enum(["completed", "failed"]),
    /** Validated against the command's result schema and size limit. */
    result: z.unknown().optional(),
    error: RemoteRunError.optional(),
    usage: RemoteRunUsage.optional(),
  })
  .superRefine((value, ctx) => {
    if (value.status === "completed" && value.error !== undefined)
      ctx.addIssue({
        code: "custom",
        path: ["error"],
        message: "A completed run has no error",
      });
    if (value.status === "failed" && value.error === undefined)
      ctx.addIssue({
        code: "custom",
        path: ["error"],
        message: "A failed run reports an error",
      });
  });
export type RemoteRunResult = z.infer<typeof RemoteRunResult>;

// Workspace records and action inputs for the remote-plugins module.

export const RemotePluginState = z.enum(["disabled", "enabled"]);
export const RemoteRunStatus = z.enum([
  "queued",
  "leased",
  "running",
  "completed",
  "failed",
  "cancelled",
  "uncertain",
]);
export type RemoteRunStatus = z.infer<typeof RemoteRunStatus>;

/** A declared action as this composition currently defines it. */
export const RemotePluginCapability = z.object({
  action: z.string(),
  available: z.boolean(),
  permission: z.string().nullable(),
  mutation: z.boolean().nullable(),
});

export const RemotePluginRecord = z.object({
  id: z.uuid(),
  name: z.string(),
  /** The managed agent identity runs act as. */
  agentId: z.string(),
  manifest: RemotePluginManifest,
  capabilities: z.array(RemotePluginCapability),
  state: RemotePluginState,
  registeredBy: z.string(),
  /** The owner whose permissions bound every run while enabled. */
  responsibleUserId: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  version: z.number().int().positive(),
});

export const RemoteRunRecord = z.object({
  id: z.uuid(),
  pluginId: z.uuid(),
  pluginName: z.string(),
  manifestVersion: z.string(),
  command: z.string(),
  input: z.unknown(),
  status: RemoteRunStatus,
  attempts: z.number().int().nonnegative(),
  leaseExpiresAt: z.string().nullable(),
  adapter: z.string().nullable(),
  result: z.unknown(),
  error: RemoteRunError.nullable(),
  usage: RemoteRunUsage.nullable(),
  createdBy: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  version: z.number().int().positive(),
});

/** A receipt recorded for an action the run called through the gateway. */
export const RemoteRunReceipt = z.object({
  key: z.string(),
  action: z.string(),
  createdAt: z.string(),
});

export const RemoteRunDetail = z.object({
  run: RemoteRunRecord,
  receipts: z.array(RemoteRunReceipt),
});

export const RemotePluginOverview = z.object({
  plugins: z.array(RemotePluginRecord),
  runtime: z.object({ adapter: z.string().nullable(), isolated: z.boolean() }),
});

export const RegisterRemotePlugin = z.strictObject({
  /** Validated as a `RemotePluginManifest`; accepted as JSON so errors can name fields. */
  manifest: z.unknown(),
  /** Null to register a new name; the current version to replace its manifest. */
  expectedVersion: z.number().int().positive().nullable(),
});
export const RemotePluginChange = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});
export const CreateRemoteRun = z.strictObject({
  pluginId: z.uuid(),
  command: CommandName,
  input: z.unknown(),
});
export const ListRemoteRuns = z.strictObject({
  pluginId: z.uuid().optional(),
  status: RemoteRunStatus.optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const RemoteRunId = z.strictObject({ id: z.uuid() });
export const RemoteRunChange = RemotePluginChange;
export const ReconcileRemoteRun = RemotePluginChange.extend({
  /** `failed` closes the run; `retry` queues another attempt with the same run ID. */
  resolution: z.enum(["failed", "retry"]),
});

// The runtime port (ADR 0023), shaped by the worker that starts runs.

/** Opaque, JSON-serializable reference to one execution. */
export interface RemoteRunHandle {
  readonly adapter: string;
  readonly id: string;
}
export interface RemoteRuntimeStatus {
  /** `exited` and `failed` are terminal; `unknown` means the adapter cannot tell. */
  readonly state: "running" | "exited" | "failed" | "cancelled" | "unknown";
  readonly exitCode?: number | null;
}
export interface RemoteRuntimeStartOptions {
  readonly runtime: RemotePluginRuntimeReference;
  /** Delivered to the process once; adapters never log or persist it. */
  readonly credential: string;
  readonly limits: RemotePluginLimits;
}
/**
 * Executes one remote run in an environment with no database connection and
 * no application credentials. Called by the worker outside any transaction.
 */
export interface RemotePluginRuntime {
  readonly name: string;
  /** False for development adapters such as a local subprocess. */
  readonly isolated: boolean;
  start(
    request: RemoteRunRequest,
    options: RemoteRuntimeStartOptions,
  ): Promise<RemoteRunHandle>;
  status(handle: RemoteRunHandle): Promise<RemoteRuntimeStatus>;
  /** Best effort; the worker revokes the credential first. */
  cancel(handle: RemoteRunHandle): Promise<void>;
}
/**
 * Thrown by `start` when the adapter is certain nothing ran (for example a
 * checksum mismatch or a rejected request). Any other error leaves the run
 * uncertain.
 */
export class RemoteRuntimeNotStarted extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RemoteRuntimeNotStarted";
  }
}
export const RemotePluginRuntimePort = definePort<RemotePluginRuntime>(
  "remote-plugins.runtime",
  "experimental",
);

// Standard External App Manifest (app.json) protocol (v0.5 F22).

export const ExternalAppSlug = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{1,62}$/,
    "Use 2–63 lowercase letters, digits, or dashes starting with a letter",
  );
export type ExternalAppSlug = z.infer<typeof ExternalAppSlug>;

export const ExternalAppRelativePath = z
  .string()
  .trim()
  .min(1)
  .max(300)
  .regex(
    /^\/(?!\/)[^\s?#\\]*$/,
    "Path must start with a single / and contain no backslashes, whitespace, query, or fragment",
  )
  .refine((value) => {
    try {
      return (
        new URL(value, "https://example.invalid").origin ===
        "https://example.invalid"
      );
    } catch {
      return false;
    }
  }, "Path must resolve to the same origin as baseUrl");
export type ExternalAppRelativePath = z.infer<typeof ExternalAppRelativePath>;

export const ExternalAppHttpUrl = z
  .string()
  .trim()
  .url()
  .max(500)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === "http:" || url.protocol === "https:";
    } catch {
      return false;
    }
  }, "URL must use http or https");
export type ExternalAppHttpUrl = z.infer<typeof ExternalAppHttpUrl>;

export const ExternalAppManifestV1 = z
  .strictObject({
    schemaVersion: z.literal(1).default(1),
    id: ExternalAppSlug,
    name: z.string().trim().min(1).max(100),
    version: z
      .string()
      .max(64)
      .regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/),
    description: z.string().trim().max(1000).default(""),
    category: AppCategory.optional(),
    baseUrl: ExternalAppHttpUrl,
    healthPath: ExternalAppRelativePath.default("/health"),
    webhookPath: ExternalAppRelativePath.default("/webhook"),
    webhookSecretRef: z.string().trim().min(1).max(100).optional(),
    subscribes: z.array(EventPattern).max(50).default([]),
    requestedActions: z.array(ActionName).max(50).default([]),
    permissions: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
    setupSchema: z.array(AppConfigField).max(25).default([]),
    autonomyPolicy: AgentAutonomyPolicy.optional(),
    webhookTimeoutMs: z.number().int().min(1000).max(60_000).default(10_000),
    credentialTtlSeconds: z.number().int().min(30).max(3600).default(300),
  })
  .superRefine((manifest, ctx) => {
    const checkUnique = (values: readonly string[], path: (string | number)[]) => {
      if (new Set(values).size !== values.length) {
        ctx.addIssue({
          code: "custom",
          path,
          message: "Remove duplicate entries",
        });
      }
    };
    checkUnique(manifest.subscribes, ["subscribes"]);
    checkUnique(manifest.requestedActions, ["requestedActions"]);
    if (manifest.permissions) {
      checkUnique(manifest.permissions, ["permissions"]);
    }
    checkUnique(
      manifest.setupSchema.map((field) => field.key),
      ["setupSchema"],
    );
  });
export type ExternalAppManifestV1 = z.infer<typeof ExternalAppManifestV1>;

// Open Integration Packs (app.json v2, ADR 0070 + ADR 0072).

const SemverString = z
  .string()
  .max(64)
  .regex(/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/);

const HeaderName = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(
    /^[A-Za-z0-9-]+$/,
    "Header name must contain only ASCII letters, digits, and hyphens",
  );

const ExternalToolName = z
  .string()
  .regex(
    /^[a-z][a-zA-Z0-9_-]{0,62}$/,
    "Tool name must start with a lowercase letter and use letters, digits, underscores, or dashes",
  );

const ExternalHttpRequestPath = z
  .string()
  .trim()
  .min(1)
  .max(500)
  .regex(
    /^\/(?!\/)[^\s?#\\]*$/,
    "Request path must start with a single / and contain no backslashes, whitespace, query, or fragment",
  );

export const IntegrationPackTrustTier = z.enum([
  "curated",
  "community",
  "custom",
]);
export type IntegrationPackTrustTier = z.infer<typeof IntegrationPackTrustTier>;

export const IntegrationPackSsoSupport = z.enum([
  "oidc_free",
  "enterprise_paywalled",
  "api_key_only",
]);
export type IntegrationPackSsoSupport = z.infer<
  typeof IntegrationPackSsoSupport
>;

export const ExternalAppHealthCheck = z.strictObject({
  method: z.enum(["GET", "HEAD"]).default("GET"),
  path: ExternalAppRelativePath,
});
export type ExternalAppHealthCheck = z.infer<typeof ExternalAppHealthCheck>;

export const ExternalAppInstanceConfig = z.strictObject({
  defaultBaseUrl: ExternalAppHttpUrl.optional(),
  baseUrlEditable: z.boolean().default(true),
  healthCheck: ExternalAppHealthCheck.optional(),
});
export type ExternalAppInstanceConfig = z.infer<
  typeof ExternalAppInstanceConfig
>;

export const ExternalAppAuthInjection = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("header"),
    headerName: HeaderName,
    prefix: z.string().max(50).optional(),
    secretKey: z.string().trim().min(1).max(100),
  }),
  z.strictObject({
    kind: z.literal("basic"),
    usernameKey: z.string().trim().min(1).max(100),
    passwordKey: z.string().trim().min(1).max(100),
  }),
  z.strictObject({
    kind: z.literal("query"),
    paramName: z.string().trim().min(1).max(100),
    secretKey: z.string().trim().min(1).max(100),
  }),
]);
export type ExternalAppAuthInjection = z.infer<typeof ExternalAppAuthInjection>;

export const ExternalAppConnectionKind = z.enum([
  "api_key",
  "basic",
  "oauth2",
  "mcp",
  "none",
]);
export type ExternalAppConnectionKind = z.infer<
  typeof ExternalAppConnectionKind
>;

export const ExternalAppConnectionConfig = z.strictObject({
  kind: ExternalAppConnectionKind,
  authInjection: ExternalAppAuthInjection.optional(),
  fields: z.array(AppConfigField).max(25).default([]),
});
export type ExternalAppConnectionConfig = z.infer<
  typeof ExternalAppConnectionConfig
>;

export const ExternalHttpMethod = z.enum([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);
export type ExternalHttpMethod = z.infer<typeof ExternalHttpMethod>;

export const ExternalToolDefaultApproval = z.enum(["always_approve", "auto"]);
export type ExternalToolDefaultApproval = z.infer<
  typeof ExternalToolDefaultApproval
>;

export const ExternalToolLinkSpec = z.strictObject({
  module: z.string().trim().min(1).max(200).optional(),
  recordType: z.string().trim().min(1).max(200).optional(),
  recordId: z.string().trim().min(1).max(200).optional(),
  externalType: z.string().trim().min(1).max(100),
  externalId: z.string().trim().min(1).max(200),
  title: z.string().trim().max(300).optional(),
  status: z.string().trim().max(100).optional(),
  badgeTone: ExternalLinkBadgeTone.optional(),
  deepLinkUrl: z.string().trim().max(500).optional(),
});
export type ExternalToolLinkSpec = z.infer<typeof ExternalToolLinkSpec>;

export const ExternalWebhookLinkUpdateSpec = z.strictObject({
  externalType: z.string().trim().min(1).max(100),
  externalId: z.string().trim().min(1).max(200),
  title: z.string().trim().max(300).optional(),
  status: z.string().trim().max(100).optional(),
  badgeTone: ExternalLinkBadgeTone.optional(),
  deepLinkUrl: z.string().trim().max(500).optional(),
  /**
   * Apply the update only while the link's current status is one of these, so
   * a weaker event cannot overwrite a stronger status. Without it the update
   * always applies. The event is published either way.
   */
  whenStatusIn: z
    .array(z.string().trim().min(1).max(100))
    .min(1)
    .max(20)
    .optional(),
});
export type ExternalWebhookLinkUpdateSpec = z.infer<
  typeof ExternalWebhookLinkUpdateSpec
>;

export const ExternalHttpToolDefinition = z.strictObject({
  name: ExternalToolName,
  description: z.string().trim().min(1).max(1000),
  riskTier: ActionRiskTier,
  verifiedRead: z.boolean().optional(),
  defaultApproval: ExternalToolDefaultApproval.optional(),
  inputSchema: ObjectSchema,
  request: z.strictObject({
    method: ExternalHttpMethod,
    path: ExternalHttpRequestPath,
    query: z
      .record(z.string().trim().min(1).max(100), z.string().max(500))
      .optional(),
    headers: z.record(HeaderName, z.string().max(500)).optional(),
    body: z.unknown().optional(),
  }),
  response: z
    .strictObject({
      pick: z
        .record(z.string().trim().min(1).max(100), z.string().trim().min(1).max(200))
        .optional(),
      maxBytes: z.number().int().min(64).max(65_536).optional(),
    })
    .optional(),
  link: ExternalToolLinkSpec.optional(),
});
export type ExternalHttpToolDefinition = z.infer<
  typeof ExternalHttpToolDefinition
>;

export const ExternalMcpServerConfig = z.strictObject({
  path: ExternalAppRelativePath.optional(),
  urlField: z.string().trim().min(1).max(100).optional(),
  headers: z.record(HeaderName, z.string().max(500)).optional(),
  toolOverrides: z
    .record(
      z.string().trim().min(1).max(120),
      z.strictObject({
        defaultApproval: ExternalToolDefaultApproval.optional(),
        description: z.string().trim().max(500).optional(),
      }),
    )
    .optional(),
});
export type ExternalMcpServerConfig = z.infer<typeof ExternalMcpServerConfig>;

export const ExternalAppOutboundConfig = z.strictObject({
  mcpServer: ExternalMcpServerConfig.optional(),
  httpTools: z.array(ExternalHttpToolDefinition).max(50).optional(),
});
export type ExternalAppOutboundConfig = z.infer<
  typeof ExternalAppOutboundConfig
>;

export const ExternalWebhookVerifier = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("hmac_sha256_hex"),
    headerName: HeaderName,
    prefix: z.string().max(50).optional(),
    secretKey: z.string().trim().min(1).max(100).optional(),
  }),
  z.strictObject({
    kind: z.literal("standard_webhooks_svix"),
    secretKey: z.string().trim().min(1).max(100).optional(),
    toleranceSeconds: z.number().int().min(30).max(3600).default(300),
  }),
  z.strictObject({
    kind: z.literal("hmac_timestamp_v1"),
    headerName: HeaderName,
    secretKey: z.string().trim().min(1).max(100).optional(),
    toleranceSeconds: z.number().int().min(30).max(3600).default(300),
  }),
  z.strictObject({
    kind: z.literal("header_secret"),
    headerName: HeaderName,
    secretKey: z.string().trim().min(1).max(100).optional(),
  }),
  z.strictObject({
    kind: z.literal("bearer_token"),
    secretKey: z.string().trim().min(1).max(100).optional(),
  }),
]);
export type ExternalWebhookVerifier = z.infer<typeof ExternalWebhookVerifier>;

export const ExternalInboundWebhookExtractField = z.strictObject({
  path: z.string().trim().min(1).max(200),
  type: z.enum(["string", "number", "boolean"]),
});
export type ExternalInboundWebhookExtractField = z.infer<
  typeof ExternalInboundWebhookExtractField
>;

export const ExternalInboundWebhookEventDefinition = z.strictObject({
  externalEvent: z.string().trim().min(1).max(200),
  eventSlug: z.string().regex(/^[a-z][a-z0-9_.-]{0,99}$/),
  description: z.string().trim().max(500).optional(),
  extract: z
    .record(
      z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/),
      ExternalInboundWebhookExtractField,
    )
    .default({}),
  updateLink: ExternalWebhookLinkUpdateSpec.optional(),
});
export type ExternalInboundWebhookEventDefinition = z.infer<
  typeof ExternalInboundWebhookEventDefinition
>;

export const ExternalInboundWebhookDefinition = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/).optional(),
  verifier: ExternalWebhookVerifier,
  deliveryIdPath: z.string().trim().min(1).max(200),
  deliveryIdHeader: HeaderName.optional(),
  eventTypePath: z.string().trim().min(1).max(200),
  events: z.array(ExternalInboundWebhookEventDefinition).min(1).max(50),
});
export type ExternalInboundWebhookDefinition = z.infer<
  typeof ExternalInboundWebhookDefinition
>;

export const ExternalAppInboundConfig = z.strictObject({
  webhooks: z.array(ExternalInboundWebhookDefinition).max(10).optional(),
});
export type ExternalAppInboundConfig = z.infer<typeof ExternalAppInboundConfig>;

export const ExternalAppUiNavLink = z.strictObject({
  label: z.string().trim().min(1).max(80),
  path: ExternalAppRelativePath.optional(),
  urlTemplate: z.string().trim().min(1).max(500).optional(),
});
export type ExternalAppUiNavLink = z.infer<typeof ExternalAppUiNavLink>;

export const ExternalAppUiRecordCard = z.strictObject({
  targetModule: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  targetType: z.string().regex(/^[a-z][a-z0-9-]{0,79}$/),
  externalType: z.string().trim().min(1).max(100),
  title: z.string().trim().min(1).max(120),
});
export type ExternalAppUiRecordCard = z.infer<typeof ExternalAppUiRecordCard>;

export const ExternalAppUiConfig = z.strictObject({
  navLink: ExternalAppUiNavLink.optional(),
  recordCards: z.array(ExternalAppUiRecordCard).max(20).optional(),
});
export type ExternalAppUiConfig = z.infer<typeof ExternalAppUiConfig>;

export const IntegrationStarterRecipe = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9_-]{0,62}$/),
  kind: z.enum(["automation", "agent_role"]),
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(500).default(""),
  enabledByDefault: z.literal(false).default(false),
  config: z.record(z.string(), z.unknown()).default({}),
});
export type IntegrationStarterRecipe = z.infer<typeof IntegrationStarterRecipe>;

export const ExternalAppDeployBootstrap = z
  .strictObject({
    kind: z.enum(["none", "command", "http"]),
    command: z.array(z.string().min(1).max(500)).min(1).max(30).optional(),
    path: ExternalAppRelativePath.optional(),
    method: z.literal("POST").optional(),
  })
  .superRefine((value, ctx) => {
    if (value.kind === "command" && !value.command) {
      ctx.addIssue({
        code: "custom",
        path: ["command"],
        message: "Bootstrap kind 'command' requires command arguments",
      });
    }
    if (value.kind === "http" && !value.path) {
      ctx.addIssue({
        code: "custom",
        path: ["path"],
        message: "Bootstrap kind 'http' requires a relative path",
      });
    }
  });
export type ExternalAppDeployBootstrap = z.infer<
  typeof ExternalAppDeployBootstrap
>;

export const ExternalAppDeployBlueprint = z.strictObject({
  runtimeClass: z.enum(["light", "standard"]),
  image: z
    .string()
    .max(500)
    .regex(/^[^\s@]+@sha256:[a-f0-9]{64}$/, "Pin the image by sha256 digest"),
  licenseSpdx: z.enum(["MIT", "Apache-2.0", "AGPL-3.0-only"]),
  port: z.number().int().min(1).max(65535),
  healthPath: ExternalAppRelativePath,
  postgres: z
    .strictObject({
      database: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
      role: z.string().regex(/^[a-z][a-z0-9_]{0,62}$/),
      envVar: z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/),
    })
    .optional(),
  storage: z
    .strictObject({
      r2Prefix: z.boolean().optional(),
    })
    .optional(),
  env: z
    .record(z.string().regex(/^[A-Z][A-Z0-9_]{0,99}$/), z.string().max(1000))
    .default({}),
  bootstrap: ExternalAppDeployBootstrap.optional(),
});
export type ExternalAppDeployBlueprint = z.infer<
  typeof ExternalAppDeployBlueprint
>;

export const OpenIntegrationPackV2 = z
  .strictObject({
    schemaVersion: z.literal(2),
    id: ExternalAppSlug,
    name: z.string().trim().min(1).max(100),
    version: SemverString,
    description: z.string().trim().max(1000).default(""),
    category: AppCategory.optional(),
    trustTier: IntegrationPackTrustTier.optional(),
    ssoSupport: IntegrationPackSsoSupport.optional(),
    instance: ExternalAppInstanceConfig,
    connection: ExternalAppConnectionConfig,
    outbound: ExternalAppOutboundConfig.optional(),
    inbound: ExternalAppInboundConfig.optional(),
    ui: ExternalAppUiConfig.optional(),
    starterRecipes: z.array(IntegrationStarterRecipe).max(20).optional(),
    deploy: ExternalAppDeployBlueprint.optional(),
    // Optional v1-compat fields for bidirectional callback support.
    subscribes: z.array(EventPattern).max(50).default([]),
    requestedActions: z.array(ActionName).max(50).default([]),
    permissions: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
    setupSchema: z.array(AppConfigField).max(25).default([]),
    autonomyPolicy: AgentAutonomyPolicy.optional(),
    webhookPath: ExternalAppRelativePath.optional(),
    webhookSecretRef: z.string().trim().min(1).max(100).optional(),
    webhookTimeoutMs: z.number().int().min(1000).max(60_000).default(10_000),
    credentialTtlSeconds: z.number().int().min(30).max(3600).default(300),
  })
  .superRefine((manifest, ctx) => {
    const checkUnique = (values: readonly string[], path: (string | number)[]) => {
      if (new Set(values).size !== values.length) {
        ctx.addIssue({
          code: "custom",
          path,
          message: "Remove duplicate entries",
        });
      }
    };
    checkUnique(manifest.subscribes, ["subscribes"]);
    checkUnique(manifest.requestedActions, ["requestedActions"]);
    if (manifest.permissions) {
      checkUnique(manifest.permissions, ["permissions"]);
    }
    checkUnique(
      manifest.setupSchema.map((field) => field.key),
      ["setupSchema"],
    );
    checkUnique(
      manifest.connection.fields.map((field) => field.key),
      ["connection", "fields"],
    );
    if (manifest.outbound?.httpTools) {
      checkUnique(
        manifest.outbound.httpTools.map((tool) => tool.name),
        ["outbound", "httpTools"],
      );
    }
    if (manifest.inbound?.webhooks) {
      const allSlugs: string[] = [];
      for (const webhook of manifest.inbound.webhooks) {
        for (const event of webhook.events) {
          allSlugs.push(event.eventSlug);
        }
      }
      checkUnique(allSlugs, ["inbound", "webhooks"]);
    }
    if (manifest.starterRecipes) {
      checkUnique(
        manifest.starterRecipes.map((recipe) => recipe.id),
        ["starterRecipes"],
      );
    }
  });
export type OpenIntegrationPackV2 = z.infer<typeof OpenIntegrationPackV2>;

const ExternalAppManifestUnion = z.discriminatedUnion("schemaVersion", [
  ExternalAppManifestV1,
  OpenIntegrationPackV2,
]);

export const ExternalAppManifest = z.preprocess(
  (value) =>
    value && typeof value === "object" && !("schemaVersion" in value)
      ? { ...(value as Record<string, unknown>), schemaVersion: 1 }
      : value,
  ExternalAppManifestUnion,
);
export type ExternalAppManifest = z.infer<typeof ExternalAppManifest>;

/** Type guard for Open Integration Packs (`schemaVersion: 2`). */
export function isIntegrationPackV2(
  manifest: ExternalAppManifest,
): manifest is OpenIntegrationPackV2 {
  return manifest.schemaVersion === 2;
}

/**
 * Resolves the effective base URL for a v1 or v2 external app manifest given
 * an optional workspace-configured override.
 */
export function resolveExternalAppBaseUrl(
  manifest: ExternalAppManifest,
  configuredBaseUrl?: string | null,
): string | null {
  if (!isIntegrationPackV2(manifest)) {
    return manifest.baseUrl;
  }
  const trimmed = configuredBaseUrl?.trim() || null;
  if (!manifest.instance.baseUrlEditable) {
    return manifest.instance.defaultBaseUrl ?? trimmed;
  }
  return trimmed ?? manifest.instance.defaultBaseUrl ?? null;
}

/** Resolves the relative health check path for a v1 or v2 manifest. */
export function resolveExternalAppHealthPath(
  manifest: ExternalAppManifest,
): string | null {
  if (!isIntegrationPackV2(manifest)) {
    return manifest.healthPath;
  }
  return manifest.instance.healthCheck?.path ?? null;
}

/** Resolves the HTTP method for health checks on a v1 or v2 manifest. */
export function resolveExternalAppHealthMethod(
  manifest: ExternalAppManifest,
): "GET" | "HEAD" {
  if (!isIntegrationPackV2(manifest)) {
    return "GET";
  }
  return manifest.instance.healthCheck?.method ?? "GET";
}

/** Resolves the outbound callback webhook path for a v1 or v2 manifest. */
export function resolveExternalAppWebhookPath(
  manifest: ExternalAppManifest,
): string | null {
  if (!isIntegrationPackV2(manifest)) {
    return manifest.webhookPath;
  }
  return manifest.webhookPath ?? null;
}

/** Resolves configuration fields for a v1 (`setupSchema`) or v2 (`connection.fields`) manifest. */
export function resolveExternalAppFields(
  manifest: ExternalAppManifest,
): readonly AppConfigField[] {
  if (!isIntegrationPackV2(manifest)) {
    return manifest.setupSchema;
  }
  return manifest.connection.fields.length > 0
    ? manifest.connection.fields
    : manifest.setupSchema;
}

/**
 * Enforces the ADR 0070 + ADR 0072 structural risk floor for declarative HTTP tools:
 * - `GET` and `HEAD` tools may be `read` (or a higher declared tier).
 * - Non-`GET`/`HEAD` tools are floored at `external_effect` UNLESS
 *   `tool.verifiedRead === true` AND either `trustTier === "curated"` or
 *   `ownerConfirmedVerifiedRead === true`.
 */
export function effectiveHttpToolRiskTier(
  tool: Pick<ExternalHttpToolDefinition, "riskTier" | "verifiedRead" | "request">,
  trustTier?: IntegrationPackTrustTier,
  ownerConfirmedVerifiedRead?: boolean,
): ActionRiskTier {
  const method = tool.request.method;
  if (method === "GET" || method === "HEAD") {
    return tool.riskTier;
  }
  if (
    tool.verifiedRead === true &&
    (trustTier === "curated" || ownerConfirmedVerifiedRead === true)
  ) {
    return tool.riskTier;
  }
  return tool.riskTier === "admin" ? "admin" : "external_effect";
}

// Remote integration catalog index (ADR 0070).

export const IntegrationCatalogEntry = z.strictObject({
  id: ExternalAppSlug,
  name: z.string().trim().min(1).max(100),
  version: SemverString,
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  description: z.string().trim().max(1000).default(""),
  category: AppCategory.default("extensions"),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  manifestUrl: ExternalAppHttpUrl,
  trustTier: IntegrationPackTrustTier.default("curated"),
  ssoSupport: IntegrationPackSsoSupport.optional(),
  hasDeployBlueprint: z.boolean().optional(),
});
export type IntegrationCatalogEntry = z.infer<typeof IntegrationCatalogEntry>;

export const IntegrationCatalogIndex = z.strictObject({
  schemaVersion: z.literal(1).default(1),
  generatedAt: z.iso.datetime({ offset: true }).optional(),
  entries: z.array(IntegrationCatalogEntry).max(500),
});
export type IntegrationCatalogIndex = z.infer<typeof IntegrationCatalogIndex>;

// External tool execution & dynamic webhook event contracts (ADR 0070 + ADR 0072).

export const ExternalToolExecutionStatus = z.enum([
  "queued",
  "running",
  "succeeded",
  "failed",
  "uncertain",
]);
export type ExternalToolExecutionStatus = z.infer<
  typeof ExternalToolExecutionStatus
>;

export const ExternalToolSource = z.enum(["http", "mcp"]);
export type ExternalToolSource = z.infer<typeof ExternalToolSource>;

export const ExternalToolDescriptor = z.object({
  appId: z.uuid(),
  appSlug: ExternalAppSlug,
  appName: z.string(),
  toolName: z.string().min(1).max(120),
  canonicalName: z
    .string()
    .regex(/^ext\.[a-z][a-z0-9-]{1,62}\.[a-zA-Z0-9_-]{1,120}$/),
  mcpName: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  description: z.string(),
  source: ExternalToolSource,
  riskTier: ActionRiskTier,
  defaultApproval: ExternalToolDefaultApproval,
  inputSchema: ObjectSchema,
  pinnedHash: z.string().optional(),
  requiresReconfirmation: z.boolean().optional(),
  verifiedRead: z.boolean().optional(),
});
export type ExternalToolDescriptor = z.infer<typeof ExternalToolDescriptor>;

export const InvokeExternalToolInput = z.strictObject({
  appSlug: ExternalAppSlug,
  toolName: z.string().min(1).max(120),
  input: z.record(z.string(), z.unknown()).default({}),
  reason: z.string().trim().max(500).optional(),
});
export type InvokeExternalToolInput = z.infer<typeof InvokeExternalToolInput>;

export const InvokeExternalToolResult = z.object({
  status: z.enum(["queued", "succeeded", "failed", "uncertain"]),
  executionId: z.uuid().optional(),
  result: z.unknown().optional(),
  error: z.string().optional(),
  externalLinkId: z.uuid().optional(),
});
export type InvokeExternalToolResult = z.infer<typeof InvokeExternalToolResult>;

export const ExternalToolStatusInput = z.strictObject({
  executionId: z.uuid(),
});
export type ExternalToolStatusInput = z.infer<typeof ExternalToolStatusInput>;

export const ExternalToolExecutionView = z.object({
  id: z.uuid(),
  organizationId: z.string(),
  appId: z.uuid(),
  appSlug: z.string(),
  toolName: z.string(),
  canonicalName: z.string(),
  source: ExternalToolSource,
  status: ExternalToolExecutionStatus,
  approvalId: z.uuid().nullable(),
  idempotencyKey: z.string(),
  attempts: z.number().int().nonnegative(),
  result: z.unknown().nullable(),
  error: z.string().nullable(),
  externalLinkId: z.uuid().nullable(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ExternalToolExecutionView = z.infer<
  typeof ExternalToolExecutionView
>;

export const ExternalDynamicEventField = z.strictObject({
  name: z.string().regex(/^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/),
  type: z.enum(["string", "number", "boolean"]),
});
export type ExternalDynamicEventField = z.infer<
  typeof ExternalDynamicEventField
>;

export const ExternalDynamicEventSchema = z.object({
  eventType: z.string().min(1).max(200),
  appSlug: ExternalAppSlug,
  eventSlug: z.string().min(1).max(100),
  description: z.string().optional(),
  fields: z.array(ExternalDynamicEventField),
});
export type ExternalDynamicEventSchema = z.infer<
  typeof ExternalDynamicEventSchema
>;

export const workspaceExternalToolEvents = [
  defineEvent(
    "workspace.external_tool.completed",
    z.strictObject({
      executionId: z.uuid(),
      appId: z.uuid(),
      appSlug: z.string(),
      toolName: z.string(),
      canonicalName: z.string(),
      status: z.enum(["succeeded", "failed", "uncertain"]),
      externalLinkId: z.uuid().nullable().optional(),
    }),
  ),
] as const;

export const ExternalAppState = z.enum(["disabled", "enabled"]);
export type ExternalAppState = z.infer<typeof ExternalAppState>;

export const ExternalAppHealthStatus = z.enum([
  "unknown",
  "healthy",
  "unhealthy",
]);
export type ExternalAppHealthStatus = z.infer<typeof ExternalAppHealthStatus>;

export const ExternalAppDeliveryStatus = z.enum([
  "queued",
  "delivering",
  "delivered",
  "failed",
  "dead_lettered",
  "cancelled",
]);
export type ExternalAppDeliveryStatus = z.infer<
  typeof ExternalAppDeliveryStatus
>;

export const ExternalAppCapability = z.object({
  action: z.string(),
  available: z.boolean(),
  permission: z.string().nullable(),
  mutation: z.boolean().nullable(),
  riskTier: ActionRiskTier.nullable(),
  ownerHasPermission: z.boolean(),
});
export type ExternalAppCapability = z.infer<typeof ExternalAppCapability>;

export const ExternalAppView = z.object({
  id: z.uuid(),
  slug: z.string(),
  name: z.string(),
  version: z.string(),
  description: z.string(),
  category: AppCategory,
  agentId: z.string(),
  manifestUrl: z.string().nullable(),
  manifest: ExternalAppManifest,
  state: ExternalAppState,
  enabled: z.boolean(),
  configured: z.boolean(),
  config: z.record(z.string(), WorkspaceAppConfigValue),
  secretKeys: z.array(z.string()),
  hasWebhookSecret: z.boolean(),
  webhookSecretVersion: z.number().int().nonnegative(),
  autonomyPolicy: AgentAutonomyPolicy,
  capabilities: z.array(ExternalAppCapability),
  subscribes: z.array(z.string()),
  setupSchema: z.array(AppConfigField),
  registeredBy: z.string(),
  responsibleUserId: z.string().nullable(),
  healthStatus: ExternalAppHealthStatus,
  lastHealthCheckAt: z.string().nullable(),
  lastHealthError: z.string().nullable(),
  rowVersion: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
  // Additive v2 / Open Integration Pack metadata (ADR 0070 + ADR 0072).
  schemaVersion: z.union([z.literal(1), z.literal(2)]).optional(),
  baseUrl: z.string().nullable().optional(),
  inboundHookPath: z.string().nullable().optional(),
  enabledWebhookEvents: z.array(z.string()).optional(),
  trustTier: IntegrationPackTrustTier.optional(),
  ssoSupport: IntegrationPackSsoSupport.optional(),
  pinnedMcpTools: z
    .record(
      z.string(),
      z.object({
        hash: z.string(),
        approved: z.boolean(),
      }),
    )
    .optional(),
  catalogVersionAvailable: z.string().nullable().optional(),
});
export type ExternalAppView = z.infer<typeof ExternalAppView>;

export const ExternalAppDeliveryView = z.object({
  id: z.uuid(),
  appId: z.uuid(),
  eventId: z.string(),
  eventType: z.string(),
  aggregateId: z.string(),
  status: ExternalAppDeliveryStatus,
  attempts: z.number().int().nonnegative(),
  httpStatus: z.number().int().nullable(),
  lastError: z.string().nullable(),
  nextAttemptAt: z.string(),
  deliveredAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type ExternalAppDeliveryView = z.infer<typeof ExternalAppDeliveryView>;

export const ExternalAppCatalogState = z.object({
  supported: z.boolean(),
  apps: z.array(ExternalAppView),
});
export type ExternalAppCatalogState = z.infer<typeof ExternalAppCatalogState>;

export const ListExternalAppsInput = z.strictObject({});
export type ListExternalAppsInput = z.infer<typeof ListExternalAppsInput>;

export const InstallExternalAppInput = z.strictObject({
  manifest: z.unknown(),
  manifestUrl: ExternalAppHttpUrl.nullable().optional(),
  enabled: z.boolean().default(true),
  config: z
    .record(z.string().min(1).max(100), WorkspaceAppConfigValue)
    .optional(),
  secrets: z
    .record(z.string().min(1).max(100), z.string().min(1).max(4000))
    .optional(),
  webhookSecret: z.string().min(16).max(4096).optional(),
  autonomyPolicy: AgentAutonomyPolicy.optional(),
  baseUrl: ExternalAppHttpUrl.nullable().optional(),
  trustTier: IntegrationPackTrustTier.optional(),
  enabledWebhookEvents: z.array(z.string().min(1).max(200)).max(100).optional(),
  confirmedVerifiedReads: z
    .array(z.string().min(1).max(120))
    .max(100)
    .optional(),
  confirmedMcpToolHashes: z
    .record(z.string().min(1).max(120), z.string().regex(/^[a-f0-9]{64}$/))
    .optional(),
  toolApprovalOverrides: z
    .record(z.string().min(1).max(200), ExternalToolApprovalMode)
    .optional(),
});
export type InstallExternalAppInput = z.infer<typeof InstallExternalAppInput>;

export const ExternalAppChangeInput = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
});
export type ExternalAppChangeInput = z.infer<typeof ExternalAppChangeInput>;

export const ConfigureExternalAppInput = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  config: z
    .record(z.string().min(1).max(100), WorkspaceAppConfigValue)
    .optional(),
  secrets: z
    .record(z.string().min(1).max(100), z.string().min(1).max(4000))
    .optional(),
  clearKeys: z.array(z.string().min(1).max(100)).max(50).optional(),
  autonomyPolicy: AgentAutonomyPolicy.optional(),
  baseUrl: ExternalAppHttpUrl.nullable().optional(),
  trustTier: IntegrationPackTrustTier.optional(),
  enabledWebhookEvents: z.array(z.string().min(1).max(200)).max(100).optional(),
  confirmedVerifiedReads: z
    .array(z.string().min(1).max(120))
    .max(100)
    .optional(),
  confirmedMcpToolHashes: z
    .record(z.string().min(1).max(120), z.string().regex(/^[a-f0-9]{64}$/))
    .optional(),
  toolApprovalOverrides: z
    .record(z.string().min(1).max(200), ExternalToolApprovalMode)
    .optional(),
});
export type ConfigureExternalAppInput = z.infer<
  typeof ConfigureExternalAppInput
>;

export const ExternalAppHealthInput = z.strictObject({
  id: z.uuid(),
  status: z.enum(["healthy", "unhealthy"]),
  checkedAt: z.iso.datetime().optional(),
  error: z.string().max(1000).nullable().optional(),
});
export type ExternalAppHealthInput = z.infer<typeof ExternalAppHealthInput>;

export const ListExternalAppDeliveriesInput = z.strictObject({
  appId: z.uuid(),
  limit: z.number().int().min(1).max(100).default(25),
});
export type ListExternalAppDeliveriesInput = z.infer<
  typeof ListExternalAppDeliveriesInput
>;

export const ExternalAppInstallResult = z.object({
  app: ExternalAppView,
  webhookSecret: z.string().optional(),
  mcpPath: z.string(),
});
export type ExternalAppInstallResult = z.infer<
  typeof ExternalAppInstallResult
>;

export const ExternalAppRotateSecretResult = z.object({
  app: ExternalAppView,
  webhookSecret: z.string().optional(),
});
export type ExternalAppRotateSecretResult = z.infer<
  typeof ExternalAppRotateSecretResult
>;

export const ExternalAppInspectResult = z.object({
  manifest: ExternalAppManifest,
  capabilities: z.array(ExternalAppCapability),
});
export type ExternalAppInspectResult = z.infer<
  typeof ExternalAppInspectResult
>;

export interface ExternalAppActionContext {
  readonly organizationId: string;
  readonly actor: Actor;
  readonly permissions: readonly string[];
  readonly tx: unknown;
  readonly receiptKey?: string;
}

export interface ExternalAppService {
  list(ctx: ExternalAppActionContext): Promise<ExternalAppView[]>;
  inspectManifest(
    manifest: unknown,
    ownerPermissions: readonly string[],
  ): ExternalAppInspectResult;
  getForHealthCheck(
    db: unknown,
    organizationId: string,
    id: string,
  ): Promise<{
    id: string;
    slug: string;
    baseUrl: string;
    healthPath: string;
  } | null>;
  install(
    ctx: ExternalAppActionContext,
    input: InstallExternalAppInput,
  ): Promise<ExternalAppInstallResult>;
  enable(
    ctx: ExternalAppActionContext,
    input: ExternalAppChangeInput,
  ): Promise<ExternalAppView>;
  disable(
    ctx: ExternalAppActionContext,
    input: ExternalAppChangeInput,
  ): Promise<ExternalAppView>;
  configure(
    ctx: ExternalAppActionContext,
    input: ConfigureExternalAppInput,
  ): Promise<ExternalAppView>;
  rotateWebhookSecret(
    ctx: ExternalAppActionContext,
    input: ExternalAppChangeInput,
  ): Promise<ExternalAppRotateSecretResult>;
  remove(
    ctx: ExternalAppActionContext,
    input: ExternalAppChangeInput,
  ): Promise<ExternalAppView>;
  recordHealth(
    ctx: ExternalAppActionContext,
    input: ExternalAppHealthInput,
  ): Promise<ExternalAppView>;
  deliveries(
    ctx: ExternalAppActionContext,
    input: ListExternalAppDeliveriesInput,
  ): Promise<ExternalAppDeliveryView[]>;
}

export const ExternalAppPort = definePort<ExternalAppService>(
  "workspace.external-app",
  "experimental",
);

/**
 * Capability port for discovering and executing external tools (declarative HTTP
 * and remote Streamable HTTP MCP) and dynamic webhook automation event schemas
 * across ADR 0002 module boundaries (ADR 0070 + ADR 0072).
 */
export interface ExternalToolService {
  listEnabledTools(
    db: unknown,
    organizationId: string,
  ): Promise<ExternalToolDescriptor[]>;
  findTool(
    db: unknown,
    organizationId: string,
    appSlug: string,
    toolName: string,
  ): Promise<ExternalToolDescriptor | null>;
  executeReadTool(
    db: unknown,
    organizationId: string,
    input: {
      appSlug: string;
      toolName: string;
      input: Record<string, unknown>;
      actor: Actor;
    },
  ): Promise<{ ok: true; result: unknown } | { ok: false; error: string }>;
  enqueueWriteExecutionInTx(
    ctx: ExternalAppActionContext,
    input: {
      appSlug: string;
      toolName: string;
      input: Record<string, unknown>;
      idempotencyKey: string;
      approvalId?: string | null;
    },
  ): Promise<ExternalToolExecutionView>;
  getExecutionStatus(
    db: unknown,
    organizationId: string,
    executionId: string,
  ): Promise<ExternalToolExecutionView | null>;
  listDynamicAutomationEvents(
    db: unknown,
    organizationId: string,
  ): Promise<ExternalDynamicEventSchema[]>;
}

export const ExternalToolPort = definePort<ExternalToolService>(
  "workspace.external-tool",
  "experimental",
);

/**
 * Capability port for receiving generic inbound webhooks at
 * `POST /api/hooks/<hookToken>` (ADR 0070 + ADR 0072).
 */
export interface ExternalInboundWebhookService {
  receiveWebhook(
    db: unknown,
    input: {
      hookToken: string;
      headers: Record<string, string>;
      rawBody: Buffer;
      sourceIp?: string;
    },
  ): Promise<{ status: number; body: Record<string, unknown> }>;
}

export const ExternalInboundWebhookPort =
  definePort<ExternalInboundWebhookService>(
    "workspace.external-webhook",
    "experimental",
  );
