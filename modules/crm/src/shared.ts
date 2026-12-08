import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import {
  ActionError,
  requireWorkspaceMember,
  type ActionContext,
  type EventBus,
} from "@owneverything/core";

/** Publish `crm.<entity>.changed` in the action transaction. */
export async function publishChanged(
  bus: EventBus,
  ctx: ActionContext,
  entity: string,
  record: { id: string; version: number },
  extra: Record<string, unknown> = {},
) {
  await bus.publish(
    {
      id: randomUUID(),
      type: `crm.${entity}.changed`,
      organizationId: ctx.organizationId,
      actor: ctx.actor,
      aggregateId: record.id,
      occurredAt: new Date().toISOString(),
      payload: { id: record.id, version: record.version, ...extra },
    },
    { tx: ctx.tx },
  );
}

/** Human callers need live membership; managed agents have no broad CRM access. */
export async function requireCrmReader(_input: unknown, ctx: ActionContext) {
  if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
  if (ctx.actor.kind === "agent")
    throw new ActionError(
      "FORBIDDEN",
      "Managed agents do not have broad CRM query access",
    );
  // Service principals are explicitly trusted by their host's CRM grants.
}

export function stale(): never {
  throw new ActionError(
    "CONFLICT",
    "Record missing or changed; reload before saving",
  );
}
export function notFound(): never {
  throw new ActionError("NOT_FOUND", "CRM record is unavailable");
}
export const literal = (query: string) =>
  `%${query.replace(/[\\%_]/g, "\\$&")}%`;

/**
 * Deal writes hold this lock shared and pipeline publication holds it
 * exclusively, so no deal can enter a stage while that stage is removed.
 */
export async function lockPipeline(ctx: ActionContext, exclusive = false) {
  const key = JSON.stringify(["configuration", ctx.organizationId, "crm.pipeline"]);
  await ctx.tx.execute(
    exclusive
      ? sql`select pg_advisory_xact_lock(hashtextextended(${key}, 0))`
      : sql`select pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`,
  );
}

export const readPermission = {
  company: "customer:read",
  contact: "person:read",
  deal: "deal:read",
} as const;
export const writePermission = {
  company: "customer:write",
  contact: "person:write",
  deal: "deal:write",
} as const;
export type SubjectType = keyof typeof readPermission;

export const targetReadPermission = {
  company: "customer:read",
  contact: "person:read",
  deal: "deal:read",
  custom_record: "customer:read",
} as const;

export const targetWritePermission = {
  company: "customer:write",
  contact: "person:write",
  deal: "deal:write",
  custom_record: "customer:write",
} as const;

export function requireTargetPermission(
  ctx: Pick<ActionContext, "permissions">,
  targetKind: keyof typeof targetReadPermission,
  write: boolean,
) {
  const permission = (write ? targetWritePermission : targetReadPermission)[targetKind];
  if (!ctx.permissions.includes(permission))
    throw new ActionError("FORBIDDEN", `Missing permission: ${permission}`);
}

export function slugify(raw: string, maxLen = 48): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `x_${cleaned}`;
  const padded = prefixed.length >= 2 ? prefixed : `${prefixed}_1`;
  return padded.slice(0, maxLen).replace(/_+$/, "") || "x_item";
}

export const iso = (value: Date | string) =>
  (typeof value === "string" ? new Date(value) : value).toISOString();
