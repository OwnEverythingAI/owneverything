import { z } from "zod";
import { CustomModuleIcon, CustomModuleSlug } from "./custom-modules.ts";

/**
 * Zero-Deploy Runtime UI Plugins (ADR 0107): sandboxed, owner-approved UI
 * bundles mounted at `/ui/$slug`, backed by default-deny resource-scoped
 * ActionRuntime capabilities and immutable revisions.
 */

export const UI_PLUGIN_CURRENT_SDK_VERSION = 1;
export const UI_PLUGIN_MAX_CSS_BYTES = 64 * 1024;
export const UI_PLUGIN_MAX_JS_BYTES = 220 * 1024;
export const UI_PLUGIN_MAX_BUNDLE_BYTES = 256 * 1024;
export const UI_PLUGIN_MAX_CAPABILITIES = 25;
export const UI_PLUGIN_MAX_REVISIONS_PER_PLUGIN = 50;
export const UI_PLUGIN_MAX_PENDING_DRAFTS_PER_ORG = 20;
export const UI_PLUGIN_MAX_ORG_STORAGE_BYTES = 20 * 1024 * 1024;
export const UI_PLUGIN_HTTP_ACTION_MAX_BODY_BYTES = 384 * 1024;

export const UiPluginSlug = z
  .string()
  .regex(
    /^[a-z][a-z0-9-]{1,39}$/,
    "Slug must be 2–40 lowercase letters, digits, or hyphens starting with a letter",
  );
export type UiPluginSlug = z.infer<typeof UiPluginSlug>;

export const RESERVED_UI_PLUGIN_SLUGS: ReadonlySet<string> = new Set([
  "new",
  "edit",
  "preview",
  "api",
  "frame",
  "actions",
  "settings",
  "catalog",
  "admin",
]);

export function isReservedUiPluginSlug(slug: string): boolean {
  return RESERVED_UI_PLUGIN_SLUGS.has(slug.trim().toLowerCase());
}

export const UiPluginProjectScopeEntry = z.union([
  z.literal("*"),
  z.uuid(),
]);

export const UiPluginCapabilityGrant = z
  .strictObject({
    action: z
      .string()
      .regex(
        /^[a-z][a-z0-9-]*(\.[a-zA-Z0-9_-]+)+$/,
        "Capability action must be a valid dotted action name",
      )
      .max(100),
    /** Required when granting `workspace.customModule.*` actions. */
    moduleSlugs: z.array(CustomModuleSlug).min(1).max(20).optional(),
    /** Optional/required project scope for `projects.*` actions (`"*"` or UUIDs). */
    projectIds: z.array(UiPluginProjectScopeEntry).min(1).max(30).optional(),
  })
  .superRefine((grant, ctx) => {
    if (grant.action.startsWith("workspace.customModule.")) {
      if (!grant.moduleSlugs || grant.moduleSlugs.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["moduleSlugs"],
          message: `Action "${grant.action}" requires explicit moduleSlugs scope`,
        });
      }
    }
    if (grant.action.startsWith("projects.")) {
      if (!grant.projectIds || grant.projectIds.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["projectIds"],
          message: `Action "${grant.action}" requires explicit projectIds scope (UUIDs or ["*"])`,
        });
      }
    }
  });
export type UiPluginCapabilityGrant = z.infer<typeof UiPluginCapabilityGrant>;

export const UiPluginCapabilities = z
  .strictObject({
    actions: z
      .array(UiPluginCapabilityGrant)
      .max(UI_PLUGIN_MAX_CAPABILITIES)
      .default([]),
  })
  .superRefine((caps, ctx) => {
    const seen = new Set<string>();
    for (let i = 0; i < caps.actions.length; i += 1) {
      const action = caps.actions[i]!.action;
      if (seen.has(action)) {
        ctx.addIssue({
          code: "custom",
          path: ["actions", i, "action"],
          message: `Duplicate capability grant for action "${action}"`,
        });
      }
      seen.add(action);
    }
  });
export type UiPluginCapabilities = z.infer<typeof UiPluginCapabilities>;

export const UiPluginRevisionStatus = z.enum([
  "draft",
  "approved",
  "discarded",
]);
export type UiPluginRevisionStatus = z.infer<typeof UiPluginRevisionStatus>;

export const UiPluginRevisionEventKind = z.enum([
  "draft_created",
  "approved",
  "discarded",
  "activated",
  "rolled_back",
  "disabled",
  "plugin_deleted",
]);
export type UiPluginRevisionEventKind = z.infer<
  typeof UiPluginRevisionEventKind
>;

const FORBIDDEN_JS_TAG_RE = /<\/script\b/i;
const FORBIDDEN_JS_HTML_COMMENT_RE = /<!--/;
const FORBIDDEN_CSS_TAG_RE = /<\/style\b/i;

export interface UiPluginSourceValidationResult {
  readonly ok: boolean;
  readonly byteSize: number;
  readonly cssBytes: number;
  readonly jsBytes: number;
  readonly error?: string;
}

export function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

/**
 * Validates raw JS/CSS source against byte limits and tag-breakout patterns
 * before persistence and again before rendering. Fails closed without mutating source.
 */
export function validateUiPluginSource(
  jsBody: string,
  cssBody: string,
): UiPluginSourceValidationResult {
  const jsBytes = utf8ByteLength(jsBody);
  const cssBytes = utf8ByteLength(cssBody);
  const byteSize = jsBytes + cssBytes;

  if (jsBody.trim().length === 0) {
    return { ok: false, byteSize, cssBytes, jsBytes, error: "jsBody must not be empty" };
  }
  if (cssBytes > UI_PLUGIN_MAX_CSS_BYTES) {
    return {
      ok: false,
      byteSize,
      cssBytes,
      jsBytes,
      error: `cssBody exceeds maximum size of ${UI_PLUGIN_MAX_CSS_BYTES} bytes`,
    };
  }
  if (jsBytes > UI_PLUGIN_MAX_JS_BYTES) {
    return {
      ok: false,
      byteSize,
      cssBytes,
      jsBytes,
      error: `jsBody exceeds maximum size of ${UI_PLUGIN_MAX_JS_BYTES} bytes`,
    };
  }
  if (byteSize > UI_PLUGIN_MAX_BUNDLE_BYTES) {
    return {
      ok: false,
      byteSize,
      cssBytes,
      jsBytes,
      error: `Combined jsBody + cssBody exceeds maximum size of ${UI_PLUGIN_MAX_BUNDLE_BYTES} bytes`,
    };
  }
  if (FORBIDDEN_JS_TAG_RE.test(jsBody)) {
    return {
      ok: false,
      byteSize,
      cssBytes,
      jsBytes,
      error: "jsBody must not contain a literal closing </script sequence",
    };
  }
  if (FORBIDDEN_JS_HTML_COMMENT_RE.test(jsBody)) {
    return {
      ok: false,
      byteSize,
      cssBytes,
      jsBytes,
      error: "jsBody must not contain an HTML comment opener (<!--)",
    };
  }
  if (FORBIDDEN_CSS_TAG_RE.test(cssBody)) {
    return {
      ok: false,
      byteSize,
      cssBytes,
      jsBytes,
      error: "cssBody must not contain a literal closing </style sequence",
    };
  }
  return { ok: true, byteSize, cssBytes, jsBytes };
}

function normalizeCapabilitiesForHash(
  capabilities: UiPluginCapabilities,
): UiPluginCapabilities {
  return {
    actions: [...capabilities.actions]
      .map((grant) => ({
        action: grant.action,
        ...(grant.moduleSlugs
          ? { moduleSlugs: [...new Set(grant.moduleSlugs)].sort() }
          : {}),
        ...(grant.projectIds
          ? { projectIds: [...new Set(grant.projectIds)].sort() }
          : {}),
      }))
      .sort((a, b) => a.action.localeCompare(b.action)),
  };
}

/**
 * Deterministic canonical JSON payload hashed with SHA-256 on the server
 * to produce `contentSha256` for immutable revision integrity and approvals.
 */
export function canonicalUiPluginRevisionPayload(input: {
  sdkVersion: number;
  capabilities: UiPluginCapabilities;
  cssBody: string;
  jsBody: string;
  proposedName?: string | null;
  proposedDescription?: string | null;
  proposedIcon?: CustomModuleIcon | null;
}): string {
  return JSON.stringify({
    sdkVersion: input.sdkVersion,
    capabilities: normalizeCapabilitiesForHash(input.capabilities),
    cssBody: input.cssBody,
    jsBody: input.jsBody,
    ...(input.proposedName !== undefined && input.proposedName !== null
      ? { proposedName: input.proposedName }
      : {}),
    ...(input.proposedDescription !== undefined &&
    input.proposedDescription !== null
      ? { proposedDescription: input.proposedDescription }
      : {}),
    ...(input.proposedIcon !== undefined && input.proposedIcon !== null
      ? { proposedIcon: input.proposedIcon }
      : {}),
  });
}

/** Minimal rail/bootstrap summary returned in `workspaceStatus()`. */
export const UiPluginNavSummary = z.object({
  id: z.string().min(1),
  slug: UiPluginSlug,
  name: z.string().min(1).max(80),
  icon: CustomModuleIcon,
  activeRevisionId: z.string().min(1),
});
export type UiPluginNavSummary = z.infer<typeof UiPluginNavSummary>;

export const UiPluginRevisionSummary = z.object({
  id: z.string().min(1),
  pluginId: z.string().min(1),
  revisionNumber: z.number().int().positive(),
  status: UiPluginRevisionStatus,
  sdkVersion: z.number().int().positive(),
  summary: z.string(),
  proposedName: z.string().nullable().optional(),
  proposedDescription: z.string().nullable().optional(),
  proposedIcon: CustomModuleIcon.nullable().optional(),
  capabilities: UiPluginCapabilities,
  contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  byteSize: z.number().int().nonnegative(),
  authoredByActorKind: z.enum(["user", "agent"]),
  authoredByActorId: z.string().min(1),
  approvedByUserId: z.string().nullable(),
  approvedAt: z.string().nullable(),
  createdAt: z.string(),
});
export type UiPluginRevisionSummary = z.infer<typeof UiPluginRevisionSummary>;

export const UiPluginRevisionView = UiPluginRevisionSummary.extend({
  cssBody: z.string(),
  jsBody: z.string(),
});
export type UiPluginRevisionView = z.infer<typeof UiPluginRevisionView>;

export const UiPluginRevisionEventView = z.object({
  id: z.string().min(1),
  pluginId: z.string().min(1),
  pluginSlug: z.string().min(1),
  revisionId: z.string().nullable(),
  revisionNumber: z.number().int().positive().nullable(),
  eventKind: UiPluginRevisionEventKind,
  contentSha256: z.string().nullable(),
  capabilitiesSnapshot: UiPluginCapabilities.nullable(),
  actorUserId: z.string().nullable(),
  actorKind: z.string().min(1),
  note: z.string().nullable(),
  createdAt: z.string(),
});
export type UiPluginRevisionEventView = z.infer<
  typeof UiPluginRevisionEventView
>;

export const UiPluginSummary = z.object({
  id: z.string().min(1),
  slug: UiPluginSlug,
  name: z.string().min(1).max(80),
  description: z.string().max(280),
  icon: CustomModuleIcon,
  enabled: z.boolean(),
  activeRevisionId: z.string().nullable(),
  activeRevisionNumber: z.number().int().positive().nullable(),
  latestDraftRevisionId: z.string().nullable(),
  latestDraftRevisionNumber: z.number().int().positive().nullable(),
  revisionCount: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type UiPluginSummary = z.infer<typeof UiPluginSummary>;

export const UiPluginView = UiPluginSummary.extend({
  activeRevision: UiPluginRevisionSummary.nullable(),
  latestDraftRevision: UiPluginRevisionSummary.nullable(),
  revisions: z.array(UiPluginRevisionSummary),
  selectedRevision: UiPluginRevisionView.nullable().optional(),
  recentEvents: z.array(UiPluginRevisionEventView).optional(),
});
export type UiPluginView = z.infer<typeof UiPluginView>;

export const ListUiPluginsInput = z.strictObject({
  includeDisabled: z.boolean().default(true),
});

export const GetUiPluginInput = z
  .strictObject({
    id: z.string().min(1).optional(),
    slug: UiPluginSlug.optional(),
    revisionId: z.string().min(1).optional(),
    includeSource: z.boolean().default(true),
  })
  .superRefine((val, ctx) => {
    if (!val.id && !val.slug) {
      ctx.addIssue({
        code: "custom",
        path: ["slug"],
        message: "Provide either id or slug",
      });
    }
  });

export const CreateUiPluginInput = z.strictObject({
  slug: UiPluginSlug,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(280).default(""),
  icon: CustomModuleIcon.default("chart"),
  sdkVersion: z.literal(UI_PLUGIN_CURRENT_SDK_VERSION).default(UI_PLUGIN_CURRENT_SDK_VERSION),
  summary: z.string().trim().max(240).default("Initial draft"),
  capabilities: UiPluginCapabilities.default({ actions: [] }),
  cssBody: z.string().default(""),
  jsBody: z.string().min(1),
});

export const CreateUiPluginRevisionInput = z.strictObject({
  pluginId: z.string().min(1).optional(),
  slug: UiPluginSlug.optional(),
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(280).optional(),
  icon: CustomModuleIcon.optional(),
  sdkVersion: z.literal(UI_PLUGIN_CURRENT_SDK_VERSION).default(UI_PLUGIN_CURRENT_SDK_VERSION),
  summary: z.string().trim().max(240).default(""),
  capabilities: UiPluginCapabilities.default({ actions: [] }),
  cssBody: z.string().default(""),
  jsBody: z.string().min(1),
}).superRefine((val, ctx) => {
  if (!val.pluginId && !val.slug) {
    ctx.addIssue({
      code: "custom",
      path: ["slug"],
      message: "Provide either pluginId or slug",
    });
  }
});

export const DiscardUiPluginRevisionInput = z.strictObject({
  pluginId: z.string().min(1),
  revisionId: z.string().min(1),
  expectedVersion: z.number().int().positive(),
  note: z.string().trim().max(240).optional(),
});

export const ApproveUiPluginRevisionInput = z.strictObject({
  pluginId: z.string().min(1),
  revisionId: z.string().min(1),
  expectedVersion: z.number().int().positive(),
  contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  enable: z.boolean().default(true),
  note: z.string().trim().max(240).optional(),
});

export const RollbackUiPluginRevisionInput = z.strictObject({
  pluginId: z.string().min(1),
  revisionId: z.string().min(1),
  expectedVersion: z.number().int().positive(),
  contentSha256: z.string().regex(/^[a-f0-9]{64}$/),
  note: z.string().trim().max(240).optional(),
});

export const SetUiPluginEnabledInput = z.strictObject({
  pluginId: z.string().min(1),
  enabled: z.boolean(),
  expectedVersion: z.number().int().positive(),
});

export const DeleteUiPluginInput = z.strictObject({
  pluginId: z.string().min(1),
  expectedVersion: z.number().int().positive(),
  note: z.string().trim().max(240).optional(),
});

/** Local-folder `plugin.json` manifest used by `pnpm ui-plugin init|validate|dev|push`. */
export const UiPluginManifestFile = z.strictObject({
  slug: UiPluginSlug,
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(280).default(""),
  icon: CustomModuleIcon.default("chart"),
  sdkVersion: z.literal(UI_PLUGIN_CURRENT_SDK_VERSION).default(UI_PLUGIN_CURRENT_SDK_VERSION),
  summary: z.string().trim().max(240).default(""),
  capabilities: UiPluginCapabilities.default({ actions: [] }),
  entry: z.string().trim().min(1).max(120).default("index.js"),
  styles: z.string().trim().min(1).max(120).default("styles.css"),
});
export type UiPluginManifestFile = z.infer<typeof UiPluginManifestFile>;

export const UiPluginBridgeActionRequest = z.strictObject({
  revisionId: z.string().min(1),
  action: z.string().min(1).max(100),
  input: z.unknown(),
  idempotencyKey: z.string().min(1).max(140).optional(),
});
export type UiPluginBridgeActionRequest = z.infer<
  typeof UiPluginBridgeActionRequest
>;
