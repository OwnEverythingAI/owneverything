import { z } from "zod";
import { definePort } from "./ports.ts";

/** Ascending order: a policy threshold matches this severity and every later one. */
export const AlertSeverity = z.enum(["info", "warning", "error", "critical"]);
export const AlertStatus = z.enum(["firing", "resolved"]);
/** URL-safe, host-configured name of one inbound endpoint: `/api/ops/alerts/<key>`. */
export const AlertSourceKey = z.string().regex(/^[a-z][a-z0-9-]{1,39}$/);
const labelKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_.-]{0,99}$/);
export const AlertLabels = z
  .record(labelKey, z.string().max(200))
  .refine((labels) => Object.keys(labels).length <= 32, "At most 32 labels");

/**
 * The generic alert webhook body, schema version 1 (docs/ops.md). Unknown
 * fields are rejected so a sender cannot rely on undocumented behavior; a new
 * field is a new schema version. The source and workspace come from the URL and
 * host configuration, never from this body.
 */
export const AlertWebhookV1 = z.strictObject({
  version: z.literal(1),
  /** The alert rule or check name. */
  name: z.string().trim().min(1).max(200),
  /** Stable identity of one alert instance within its source; repeats deduplicate on it. */
  fingerprint: z.string().regex(/^[A-Za-z0-9._:/@=-]{1,200}$/),
  severity: AlertSeverity,
  status: AlertStatus,
  title: z.string().trim().min(1).max(200),
  text: z.string().max(4000).default(""),
  /** `service`, `release` and `environment` are recognized; others are retained as-is. */
  labels: AlertLabels.default({}),
  url: z
    .url({ protocol: /^https?$/ })
    .max(2000)
    .nullable()
    .default(null),
  /** When the sender observed this state. Older deliveries never overwrite newer ones. */
  timestamp: z.iso.datetime({ offset: true }),
});

/** Trusted ingest adapter input. The service principal binds the workspace. */
export const IngestAlert = z.strictObject({
  sourceKey: AlertSourceKey,
  alert: AlertWebhookV1,
});
export const AlertChange = z.enum([
  "opened",
  "repeated",
  "resolved",
  "reopened",
  "linked",
]);
export const IngestAlertResult = z.strictObject({
  alertId: z.uuid().nullable(),
  /** False for stale or unmatched deliveries, which are acknowledged without change. */
  applied: z.boolean(),
  change: AlertChange.nullable(),
  ticketId: z.uuid().nullable(),
  /**
   * The Projects task this delivery created or adopted (ADR 0079). Like every
   * output field ADR 0079 added, it has a default, so a plugin that overrides
   * the action and returns the earlier shape still passes output validation.
   */
  taskId: z.uuid().nullable().default(null),
});
/**
 * Why a firing alert's automatic task or ticket was not created (ADR 0079).
 * The alert is recorded either way; its next new firing delivery tries again.
 * `app_unavailable`: the target app is not installed or is disabled.
 * `not_configured`: the source names no project. `refused`: the target app
 * answered that the request cannot be taken, for example because the project
 * no longer exists. A fault in the target is never a skip: it fails the delivery.
 */
export const AlertRouteSkip = z.enum([
  "app_unavailable",
  "not_configured",
  "refused",
]);

const sourceName = z.string().trim().min(1).max(100);
export const AlertSourceInput = z.strictObject({
  key: AlertSourceKey,
  name: sourceName,
  autoTicket: z.boolean().default(false),
  ticketSeverity: AlertSeverity.default("critical"),
  /** Open a Projects task for firing alerts at or above `taskSeverity` (ADR 0079). */
  autoTask: z.boolean().default(false),
  taskSeverity: AlertSeverity.default("critical"),
  /** The project that receives this source's tasks. Required by `autoTask`. */
  taskProjectId: z.uuid().nullable().default(null),
});
export const UpdateAlertSource = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  name: sourceName.optional(),
  enabled: z.boolean().optional(),
  autoTicket: z.boolean().optional(),
  ticketSeverity: AlertSeverity.optional(),
  autoTask: z.boolean().optional(),
  taskSeverity: AlertSeverity.optional(),
  taskProjectId: z.uuid().nullable().optional(),
});
export const AlertSource = z
  .object({
    id: z.uuid(),
    key: AlertSourceKey,
    name: z.string(),
    enabled: z.boolean(),
    autoTicket: z.boolean(),
    ticketSeverity: AlertSeverity,
    autoTask: z.boolean().default(false),
    taskSeverity: AlertSeverity.default("critical"),
    taskProjectId: z.uuid().nullable().default(null),
    /** True when a signing secret is stored, encrypted, for this source. The secret itself is never returned. */
    hasSecret: z.boolean().default(false),
    /** When this source last delivered an alert that was recorded; null before the first. */
    lastDeliveryAt: z.iso.datetime().nullable().default(null),
    version: z.number().int().positive(),
  })
  .strip();
/**
 * Result of creating a source or rotating its secret. `secret` is the signing
 * secret, returned once to this caller and never stored in a retry receipt;
 * a replayed request returns the result without it.
 */
export const AlertSourceCredential = z.strictObject({
  id: z.uuid(),
  version: z.number().int().positive(),
  secret: z.string().optional(),
});
export const RotateAlertSourceSecret = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
});

export const AlertRecord = z
  .object({
    id: z.uuid(),
    sourceId: z.uuid(),
    fingerprint: z.string(),
    name: z.string(),
    severity: AlertSeverity,
    status: AlertStatus,
    title: z.string(),
    summary: z.string(),
    labels: z.record(z.string(), z.string()),
    service: z.string().nullable(),
    release: z.string().nullable(),
    environment: z.string().nullable(),
    url: z.string().nullable(),
    firstSeenAt: z.iso.datetime(),
    lastSeenAt: z.iso.datetime(),
    observedAt: z.iso.datetime(),
    resolvedAt: z.iso.datetime().nullable(),
    deliveryCount: z.number().int().positive(),
    version: z.number().int().positive(),
    ticketIds: z.array(z.uuid()),
    /** Linked Projects tasks, oldest link first (ADR 0079). */
    taskIds: z.array(z.uuid()).default([]),
    /** Set while the latest firing delivery could not create its automatic task. */
    taskSkipped: AlertRouteSkip.nullable().default(null),
    /** Set while the latest firing delivery could not open its automatic ticket. */
    ticketSkipped: AlertRouteSkip.nullable().default(null),
  })
  .strip();
export const ListAlerts = z.strictObject({
  severity: AlertSeverity.optional(),
  status: AlertStatus.optional(),
  sourceId: z.uuid().optional(),
  /** Opaque `nextCursor` from the previous page. */
  cursor: z.string().max(200).optional(),
  limit: z.number().int().min(1).max(100).default(50),
});
export const AlertPage = z.strictObject({
  rows: z.array(AlertRecord),
  nextCursor: z.string().nullable(),
});
export const AlertSummary = z.strictObject({
  firing: z.number().int().nonnegative(),
  firingWithoutTicket: z.number().int().nonnegative(),
  /** Firing alerts with neither a linked task nor a linked ticket. */
  firingUnlinked: z.number().int().nonnegative().default(0),
});
export const LinkAlertTicket = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  ticket: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("existing"), ticketId: z.uuid() }),
    z.strictObject({
      kind: z.literal("new"),
      companyId: z.uuid().nullable().default(null),
      projectId: z.uuid().nullable().default(null),
    }),
  ]),
});
/**
 * Link an alert to a Projects task (ADR 0079). A new task takes the alert's
 * title; `projectId` defaults to the project named by the alert's source.
 */
export const LinkAlertTask = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  task: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("existing"), taskId: z.uuid() }),
    z.strictObject({
      kind: z.literal("new"),
      projectId: z.uuid().nullable().default(null),
    }),
  ]),
});
export const OpsResult = z.strictObject({
  id: z.uuid(),
  version: z.number().int().positive(),
});
export const LinkedAlertTask = OpsResult.extend({ taskId: z.uuid() });

/** Input to the overridable `ops.policy.ticket` decision. Metadata only, no payload text. */
export const AlertTicketPolicyInput = z.strictObject({
  source: z.strictObject({
    id: z.uuid(),
    key: AlertSourceKey,
    autoTicket: z.boolean(),
    ticketSeverity: AlertSeverity,
  }),
  alert: z.strictObject({
    id: z.uuid(),
    severity: AlertSeverity,
    status: AlertStatus,
    change: AlertChange,
    labels: z.record(z.string(), z.string()),
    linkedTickets: z.number().int().nonnegative(),
  }),
});
export const AlertTicketDecision = z.strictObject({
  createTicket: z.boolean(),
});
/** Input to the overridable `ops.policy.task` decision. Metadata only, no payload text. */
export const AlertTaskPolicyInput = z.strictObject({
  source: z.strictObject({
    id: z.uuid(),
    key: AlertSourceKey,
    autoTask: z.boolean(),
    taskSeverity: AlertSeverity,
    taskProjectId: z.uuid().nullable(),
  }),
  alert: z.strictObject({
    id: z.uuid(),
    severity: AlertSeverity,
    status: AlertStatus,
    change: AlertChange,
    labels: z.record(z.string(), z.string()),
    linkedTasks: z.number().int().nonnegative(),
  }),
});
export const AlertTaskDecision = z.strictObject({
  createTask: z.boolean(),
});

/**
 * Future raw-telemetry store (ADR 0042). Traces, logs and metrics never enter
 * Postgres; the first adapter is expected to be one ClickHouse instance. No
 * adapter ships yet and no action consumes this port. Experimental: it may
 * change additively until a second adapter exists.
 */
export interface OpsTelemetryStore {
  /** Read-only, bounded and scoped to one installation workspace. */
  recentSignals(input: {
    organizationId: string;
    label: { key: string; value: string };
    signal: "log" | "span" | "metric";
    since: string;
    limit: number;
  }): Promise<{
    rows: {
      observedAt: string;
      name: string;
      severity: string | null;
      attributes: Record<string, string>;
    }[];
    truncated: boolean;
  }>;
}
export const OpsTelemetryStorePort = definePort<OpsTelemetryStore>(
  "ops.telemetry-store",
  "experimental",
);
