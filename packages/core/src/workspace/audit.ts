import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";
import {
  ApplyAuditRetention,
  ApplyAuditRetentionResult,
  AuditConfiguration,
  AuditConfigurationState,
  AuditEntry,
  AuditEntryPage,
  AuditEvent,
  AuditEventPage,
  ConfigurationRevision,
  ListAuditEntries,
  ListAuditEvents,
  PersonalAiChannel,
  PublishAuditConfiguration,
  RecordActivityInput,
  RecordActivityPage,
  UiPluginChannel,
  type RecordReference,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { ConfigurationRegistry } from "../configuration/registry.ts";
import {
  currentConfiguration,
  publishConfiguration,
} from "../configuration/store.ts";
import type { EventBus } from "../events/bus.ts";
import type { ScheduledJobRegistry } from "../plugins/schedules.ts";
import { requireWorkspaceMember, workspaceMemberNames } from "./members.ts";

/** Browse every receipt, failed attempt and event in the workspace. Owners by default. */
export const AUDIT_READ = "audit:read";
/** See the activity of records you can already read. Every role by default. */
export const ACTIVITY_READ = "record-activity:read";
/** Service-only: the retention job's permission. */
export const AUDIT_RETAIN = "audit:retain";
export const AUDIT_CONFIGURATION_KEY = "workspace.audit";
const SCHEMA_VERSION = 1;
const RETENTION_INTERVAL_MS = 60 * 60_000;

/** The audit surface is for people with live membership; agents and services see nothing. */
async function person(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind !== "user")
    throw new ActionError("FORBIDDEN", "The audit surface is for people only");
  await requireWorkspaceMember(ctx);
}

interface Filters {
  from?: string | undefined;
  to?: string | undefined;
  actorKind?: string | undefined;
  actorId?: string | undefined;
  runId?: string | undefined;
}
const and = (parts: (SQL | undefined)[]) => {
  const present = parts.filter((p): p is SQL => !!p);
  return present.length ? sql.join(present, sql` and `) : sql`true`;
};
/** Conditions shared by every source: time window, actor and keyset cursor. */
function common(at: SQL, actor: SQL, f: Filters, cursorAt?: string) {
  return [
    f.from ? sql`${at} >= ${f.from}::timestamptz` : undefined,
    f.to ? sql`${at} < ${f.to}::timestamptz` : undefined,
    f.actorKind ? sql`${actor}->>'kind' = ${f.actorKind}` : undefined,
    f.actorId ? sql`${actor}->>'id' = ${f.actorId}` : undefined,
    f.runId ? sql`${actor}->>'runId' = ${f.runId}` : undefined,
    // Lets each branch use its time index; the outer query applies the full cursor.
    cursorAt ? sql`${at} <= ${cursorAt}::timestamptz` : undefined,
  ];
}

const keyHash = sql`encode(sha256(convert_to(r.key, 'UTF8')), 'hex')`;
function receipts(org: string, where: (SQL | undefined)[]) {
  return sql`select 'action' as kind, 'r:' || ${keyHash} as id, r.action as name,
    r.actor::text as actor, r.created_at as at, 'ok' as outcome,
    left(${keyHash}, 12) as key_hash, r.touched::text as touched,
    null::text as aggregate_id, null::text as delivery, null::int as attempts
    from action_receipts r where r.organization_id = ${org} and ${and(where)}`;
}
function failures(org: string, where: (SQL | undefined)[]) {
  return sql`select 'action' as kind, 'f:' || f.id::text as id, f.action as name,
    f.actor::text as actor, f.created_at as at, f.outcome as outcome,
    left(f.key_hash, 12) as key_hash, '[]' as touched,
    null::text as aggregate_id, null::text as delivery, null::int as attempts
    from action_failures f where f.organization_id = ${org} and ${and(where)}`;
}
function events(org: string, where: (SQL | undefined)[]) {
  return sql`select 'event' as kind, 'e:' || o.id as id, o.type as name,
    o.actor::text as actor, o.occurred_at as at, null::text as outcome,
    null::text as key_hash, '[]' as touched, o.aggregate_id as aggregate_id,
    case when o.delivered_at is not null then 'delivered'
      when o.dead_lettered_at is not null then 'deadLettered'
      else 'pending' end as delivery,
    o.attempts as attempts
    from outbox o where o.organization_id = ${org} and ${and(where)}`;
}
const delivery = (state: string) =>
  state === "delivered"
    ? sql`o.delivered_at is not null`
    : state === "deadLettered"
      ? sql`o.dead_lettered_at is not null`
      : sql`o.delivered_at is null and o.dead_lettered_at is null`;

function parseCursor(cursor?: string) {
  if (!cursor) return undefined;
  const split = cursor.indexOf("|");
  const at = cursor.slice(0, split);
  if (Number.isNaN(Date.parse(at)))
    throw new ActionError("INVALID_INPUT", "Invalid audit cursor");
  return { at, id: cursor.slice(split + 1) };
}

type Row = Record<string, unknown>;
const json = (value: unknown) =>
  typeof value === "string" ? (JSON.parse(value) as unknown) : value;

/** Runs the union newest first, one extra row deciding `next`. */
async function page(
  ctx: ActionContext,
  branches: SQL[],
  limit: number,
  cursor?: { at: string; id: string },
) {
  if (!branches.length) return { next: null, rows: [] };
  const rows = (await ctx.tx.execute(sql`select u.*,
      to_char(u.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') as at_text,
      to_char(u.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as cursor_at
    from (${sql.join(branches, sql` union all `)}) u
    where ${cursor ? sql`(u.at, u.id) < (${cursor.at}::timestamptz, ${cursor.id})` : sql`true`}
    order by u.at desc, u.id desc
    limit ${limit + 1}`)) as unknown as Row[];
  const more = rows.length > limit;
  const kept = rows.slice(0, limit);
  const actors = kept.map((row) => json(row["actor"]) as Record<string, unknown>);
  const userIds = [
    ...new Set(
      actors.filter((a) => a["kind"] === "user").map((a) => String(a["id"])),
    ),
  ];
  const names = new Map(
    (await workspaceMemberNames(ctx.tx, ctx.organizationId, userIds)).map(
      (m) => [m.id, m.name],
    ),
  );
  const last = kept.at(-1);
  return {
    next: more && last ? `${last["cursor_at"]}|${last["id"]}` : null,
    rows: kept.map((row, i) => {
      const actor = actors[i]!;
      const automation = actor["automation"] as { id?: string } | undefined;
      const rawPersonalAi = actor["personalAi"];
      const parsedPersonalAi =
        rawPersonalAi !== undefined && rawPersonalAi !== null
          ? PersonalAiChannel.safeParse(rawPersonalAi)
          : null;
      const personalAi = parsedPersonalAi?.success ? parsedPersonalAi.data : null;
      const rawUiPlugin = actor["uiPlugin"];
      const parsedUiPlugin =
        rawUiPlugin !== undefined && rawUiPlugin !== null
          ? UiPluginChannel.safeParse(rawUiPlugin)
          : null;
      const uiPlugin = parsedUiPlugin?.success ? parsedUiPlugin.data : null;
      const auditActor = {
        kind: actor["kind"] as "user" | "agent" | "service",
        id: String(actor["id"]),
        name: actor["kind"] === "user" ? (names.get(String(actor["id"])) ?? null) : null,
        runId: typeof actor["runId"] === "string" ? actor["runId"] : null,
        automationId: automation?.id ?? null,
        ...(personalAi ? { personalAi } : {}),
        ...(uiPlugin ? { uiPlugin } : {}),
      };
      if (row["kind"] === "event")
        return AuditEvent.parse({
          kind: "event",
          id: row["id"],
          type: row["name"],
          aggregateId: row["aggregate_id"],
          actor: auditActor,
          at: row["at_text"],
          delivery: row["delivery"],
          attempts: Number(row["attempts"]),
        });
      return AuditEntry.parse({
        kind: "action",
        id: row["id"],
        action: row["name"],
        actor: auditActor,
        at: row["at_text"],
        outcome: row["outcome"],
        retryKeyHash: row["key_hash"] ?? null,
        records: json(row["touched"]),
      });
    }),
  };
}

const touchedBy = (reference: RecordReference) =>
  sql`r.touched @> ${JSON.stringify([
    { module: reference.module, type: reference.type, id: reference.id },
  ])}::jsonb`;

/**
 * Passes the owning module's own read check for a record: its
 * `<module>.<type>.get` action must exist, the caller must hold that action's
 * permission, and it must return the record for `{ id }`. Reached only through
 * the action registry, never by importing a module (ADR 0002).
 */
async function requireRecordRead(
  actions: ActionRegistry,
  reference: RecordReference,
  ctx: ActionContext,
) {
  const name = `${reference.module}.${reference.type}.get`;
  let action;
  try {
    action = actions.get(name);
  } catch {
    throw new ActionError("NOT_FOUND", "Activity is not available for this record");
  }
  if (action.mutation)
    throw new ActionError("NOT_FOUND", "Activity is not available for this record");
  let record: unknown;
  try {
    // invoke rechecks the permission and runs the module's own authorization.
    record = await actions.invoke(name, { id: reference.id }, ctx);
  } catch (error) {
    if (error instanceof z.ZodError)
      throw new ActionError("NOT_FOUND", "Record not found");
    throw error;
  }
  if (record === null || record === undefined)
    throw new ActionError("NOT_FOUND", "Record not found");
}

/**
 * `workspace.audit.*` (ADR 0060): read actions over action receipts, recorded
 * failed attempts and outbox events, the `workspace.audit` retention
 * configuration, and a scheduled retention job. Outputs are identifiers and
 * outcomes only, never receipt bodies or event payloads.
 */
export function registerAuditActions({
  actions,
  bus,
  configurations,
  schedules,
}: {
  actions: ActionRegistry;
  bus: EventBus;
  configurations: ConfigurationRegistry;
  schedules?: ScheduledJobRegistry | undefined;
}) {
  configurations.register("workspace", {
    key: AUDIT_CONFIGURATION_KEY,
    schemaVersion: SCHEMA_VERSION,
    schema: AuditConfiguration,
  });
  async function load(ctx: ActionContext) {
    const current = await currentConfiguration(
      ctx.tx,
      ctx.organizationId,
      AUDIT_CONFIGURATION_KEY,
    );
    return {
      revision: current?.revision ?? null,
      content: AuditConfiguration.parse(current?.content ?? {}),
    };
  }

  actions.register("workspace", {
    name: "workspace.audit.list",
    description:
      "People only: list action receipts and failed mutation attempts newest first, filtered by time, actor, action prefix, outcome or touched record. Never returns inputs, results or error messages.",
    permission: AUDIT_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListAuditEntries,
    output: AuditEntryPage,
    authorize: person,
    handler: async (input, ctx) => {
      const cursor = parseCursor(input.cursor);
      const branches: SQL[] = [];
      if (input.outcome !== "failed")
        branches.push(
          receipts(ctx.organizationId, [
            ...common(sql`r.created_at`, sql`r.actor`, input, cursor?.at),
            input.actionPrefix
              ? sql`r.action like ${`${input.actionPrefix}%`}`
              : undefined,
            input.record ? touchedBy(input.record) : undefined,
          ]),
        );
      // Failed attempts never touched a record: their transaction rolled back.
      if (input.outcome !== "ok" && !input.record)
        branches.push(
          failures(ctx.organizationId, [
            ...common(sql`f.created_at`, sql`f.actor`, input, cursor?.at),
            input.actionPrefix
              ? sql`f.action like ${`${input.actionPrefix}%`}`
              : undefined,
          ]),
        );
      const result = await page(ctx, branches, input.limit, cursor);
      return AuditEntryPage.parse(result);
    },
  });

  actions.register("workspace", {
    name: "workspace.audit.events",
    description:
      "People only: list outbox events newest first with type, aggregate, actor and delivery state, filtered by time, actor, type prefix, delivery or aggregate. Never returns payloads or delivery errors.",
    permission: AUDIT_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ListAuditEvents,
    output: AuditEventPage,
    authorize: person,
    handler: async (input, ctx) => {
      const cursor = parseCursor(input.cursor);
      const result = await page(
        ctx,
        [
          events(ctx.organizationId, [
            ...common(sql`o.occurred_at`, sql`o.actor`, input, cursor?.at),
            input.typePrefix ? sql`o.type like ${`${input.typePrefix}%`}` : undefined,
            input.delivery ? delivery(input.delivery) : undefined,
            input.aggregateId ? sql`o.aggregate_id = ${input.aggregateId}` : undefined,
          ]),
        ],
        input.limit,
        cursor,
      );
      return AuditEventPage.parse(result);
    },
  });

  actions.register("workspace", {
    name: "workspace.audit.forRecord",
    description:
      "People only: the receipts and events for one record you can read, newest first. The owning module's get action must return the record for you first.",
    permission: ACTIVITY_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: RecordActivityInput,
    output: RecordActivityPage,
    authorize: person,
    handler: async (input, ctx) => {
      // In the handler, not authorize, so the module check runs once per call.
      await requireRecordRead(actions, input.record, ctx);
      const cursor = parseCursor(input.cursor);
      const { record } = input;
      const result = await page(
        ctx,
        [
          receipts(ctx.organizationId, [
            touchedBy(record),
            cursor ? sql`r.created_at <= ${cursor.at}::timestamptz` : undefined,
          ]),
          // Events whose aggregate is this record, published by its own module.
          events(ctx.organizationId, [
            sql`o.aggregate_id = ${record.id}`,
            sql`o.type like ${`${record.module}.%`}`,
            cursor ? sql`o.occurred_at <= ${cursor.at}::timestamptz` : undefined,
          ]),
        ],
        input.limit,
        cursor,
      );
      return RecordActivityPage.parse({
        next: result.next,
        // Only this record's reference: other touched records may not be readable.
        rows: result.rows.map((row) =>
          row.kind === "action"
            ? {
                ...row,
                records: [
                  { module: record.module, type: record.type, id: record.id },
                ],
              }
            : row,
        ),
      });
    },
  });

  actions.register("workspace", {
    name: "workspace.audit.configuration.get",
    description:
      "People only: read the audit retention configuration. Null windows keep rows forever, the default.",
    permission: AUDIT_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({}),
    output: AuditConfigurationState,
    authorize: person,
    handler: async (_input, ctx) => load(ctx),
  });

  actions.register("workspace", {
    name: "workspace.audit.configuration.publish",
    description:
      "People only: publish audit retention windows. Deleting receipts ends retry-replay protection for their keys; null keeps everything.",
    permission: "configuration:publish",
    mutation: true,
    riskTier: "admin",
    input: PublishAuditConfiguration,
    output: ConfigurationRevision,
    authorize: person,
    handler: async ({ content, expectedRevision }, ctx) =>
      publishConfiguration(
        ctx,
        bus,
        AUDIT_CONFIGURATION_KEY,
        SCHEMA_VERSION,
        AuditConfiguration.parse(content),
        expectedRevision,
      ),
  });

  actions.register("workspace", {
    name: "workspace.audit.retention.apply",
    description:
      "Scheduled job only: delete receipts, failed attempts and delivered events older than the configured windows, in bounded batches. Service principals only.",
    permission: AUDIT_RETAIN,
    mutation: true,
    riskTier: "admin",
    input: ApplyAuditRetention,
    output: ApplyAuditRetentionResult,
    authorize: async (_input, ctx) => {
      if (ctx.actor.kind !== "service")
        throw new ActionError("FORBIDDEN", "Audit retention runs as a service");
    },
    handler: async (input, ctx) => {
      const { content } = await load(ctx);
      const at = input.at ? new Date(input.at) : new Date();
      const cutoff = (days: number) =>
        new Date(at.getTime() - days * 86_400_000).toISOString();
      const org = ctx.organizationId;
      const n = input.batchSize;
      const count = (rows: unknown) => (rows as unknown[]).length;
      let receiptsDeleted = 0;
      let failuresDeleted = 0;
      let eventsDeleted = 0;
      let more = false;
      if (content.receiptRetentionDays !== null) {
        const before = cutoff(content.receiptRetentionDays);
        receiptsDeleted = count(
          await ctx.tx.execute(sql`delete from action_receipts
            where organization_id = ${org} and key in (
              select key from action_receipts
              where organization_id = ${org} and created_at < ${before}::timestamptz
              order by created_at limit ${n})
            returning 1`),
        );
        failuresDeleted = count(
          await ctx.tx.execute(sql`delete from action_failures
            where organization_id = ${org} and id in (
              select id from action_failures
              where organization_id = ${org} and created_at < ${before}::timestamptz
              order by created_at limit ${n})
            returning 1`),
        );
        more ||= !!count(
          await ctx.tx.execute(sql`select 1 from action_receipts
            where organization_id = ${org} and created_at < ${before}::timestamptz
            union all select 1 from action_failures
            where organization_id = ${org} and created_at < ${before}::timestamptz
            limit 1`),
        );
      }
      if (content.eventRetentionDays !== null) {
        const before = cutoff(content.eventRetentionDays);
        // Pending and dead-lettered events are never deleted.
        const old = sql`organization_id = ${org} and delivered_at is not null
          and occurred_at < ${before}::timestamptz`;
        eventsDeleted = count(
          await ctx.tx.execute(sql`delete from outbox where id in (
              select id from outbox where ${old} order by occurred_at limit ${n})
            returning 1`),
        );
        more ||= !!count(
          await ctx.tx.execute(sql`select 1 from outbox where ${old} limit 1`),
        );
      }
      return {
        receipts: receiptsDeleted,
        failures: failuresDeleted,
        events: eventsDeleted,
        more,
      };
    },
  });
  schedules?.register("workspace", {
    action: "workspace.audit.retention.apply",
    intervalMs: RETENTION_INTERVAL_MS,
    permissions: [AUDIT_RETAIN],
  });
}
