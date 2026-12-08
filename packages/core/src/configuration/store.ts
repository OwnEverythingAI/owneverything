import { actionReceipts } from "../db/records.ts";
import { createHash, randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { ConfigurationRevision } from "@owneverything/contracts";
import { configurationRevisions as revisions } from "./schema.ts";
import { ActionError, type ActionContext } from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";

export async function configurationHistory(
  db: DbExecutor,
  organizationId: string,
  key: string,
  limit = 100,
  before?: number,
) {
  const rows = await db
    .select()
    .from(revisions)
    .where(
      and(
        eq(revisions.organizationId, organizationId),
        eq(revisions.key, key),
        before === undefined
          ? undefined
          : sql`${revisions.revision} < ${before}`,
      ),
    )
    .orderBy(desc(revisions.revision))
    .limit(limit);
  return rows.map((row) =>
    ConfigurationRevision.parse({
      ...row,
      createdAt: row.createdAt.toISOString(),
    }),
  );
}
export async function currentConfiguration(
  db: DbExecutor,
  organizationId: string,
  key: string,
) {
  return (await configurationHistory(db, organizationId, key, 1))[0] ?? null;
}
export async function configurationRevision(
  db: DbExecutor,
  organizationId: string,
  key: string,
  id: string,
) {
  const [row] = await db
    .select()
    .from(revisions)
    .where(
      and(
        eq(revisions.organizationId, organizationId),
        eq(revisions.key, key),
        eq(revisions.id, id),
      ),
    );
  if (!row)
    throw new ActionError("NOT_FOUND", "Configuration revision not found");
  return row;
}

/** Append and publish inside the action transaction, with the action's retry receipt key. */
export async function publishConfiguration(
  ctx: ActionContext,
  bus: EventBus,
  key: string,
  schemaVersion: number,
  content: unknown,
  expectedRevision: number | null,
) {
  if (!ctx.receiptKey)
    throw new Error("Configuration publication requires an action receipt");
  await ctx.tx.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["configuration", ctx.organizationId, key])}, 0))`,
  );
  const current = await currentConfiguration(ctx.tx, ctx.organizationId, key);
  if ((current?.revision ?? null) !== expectedRevision)
    throw new ActionError(
      "CONFLICT",
      "Configuration changed; reload before publishing",
    );
  const [row] = await ctx.tx
    .insert(revisions)
    .values({
      id: randomUUID(),
      organizationId: ctx.organizationId,
      key,
      revision: (current?.revision ?? 0) + 1,
      schemaVersion,
      content,
      actor: ctx.actor,
      receiptKey: ctx.receiptKey,
    })
    .returning();
  await bus.publish(
    {
      id: randomUUID(),
      organizationId: ctx.organizationId,
      aggregateId: row!.id,
      type: `${key.split(".")[0]}.configuration.published`,
      occurredAt: row!.createdAt.toISOString(),
      actor: ctx.actor,
      payload: { key, revisionId: row!.id, schemaVersion },
    },
    { tx: ctx.tx },
  );
  return ConfigurationRevision.parse({
    ...row,
    createdAt: row!.createdAt.toISOString(),
  });
}

/** Maintenance publications have the same durable audit link as user publications. */
export async function migrateConfiguration(
  ctx: ActionContext,
  bus: EventBus,
  change: {
    key: string;
    schemaVersion: number;
    content: unknown;
    expectedRevision: number;
  },
) {
  const result = await publishConfiguration(
    ctx,
    bus,
    change.key,
    change.schemaVersion,
    change.content,
    change.expectedRevision,
  );
  await ctx.tx.insert(actionReceipts).values({
    organizationId: ctx.organizationId,
    key: ctx.receiptKey!,
    action: "configuration.migrate",
    fingerprint: createHash("sha256")
      .update(JSON.stringify(change))
      .digest("hex"),
    result,
    actor: ctx.actor,
  });
  return result;
}
