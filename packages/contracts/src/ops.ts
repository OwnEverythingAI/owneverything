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
});

const sourceName = z.string().trim().min(1).max(100);
export const AlertSourceInput = z.strictObject({
  key: AlertSourceKey,
  name: sourceName,
  autoTicket: z.boolean().default(false),
  ticketSeverity: AlertSeverity.default("critical"),
});
export const UpdateAlertSource = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive(),
  name: sourceName.optional(),
  enabled: z.boolean().optional(),
  autoTicket: z.boolean().optional(),
  ticketSeverity: AlertSeverity.optional(),
});
export const AlertSource = z
  .object({
    id: z.uuid(),
    key: AlertSourceKey,
    name: z.string(),
    enabled: z.boolean(),
    autoTicket: z.boolean(),
    ticketSeverity: AlertSeverity,
    version: z.number().int().positive(),
  })
  .strip();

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
export const OpsResult = z.strictObject({
  id: z.uuid(),
  version: z.number().int().positive(),
});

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
