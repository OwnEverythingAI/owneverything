import { and, eq } from "drizzle-orm";
import type { z } from "zod";
import {
  SUPPORT_EMAIL_SETTINGS,
  TicketMessage,
  TicketReplyResult,
} from "@owneverything/contracts";
import {
  ActionError,
  readAppSecrets,
  workspaceApps,
  type ActionContext,
  type DbExecutor,
} from "@owneverything/core";
import { messages } from "./schema.ts";
import type { eventPublisher } from "./store.ts";

/** Shared pieces of the Support email channel (ADR 0080). */

/** The reply worker's service identity. Only it and the inbound webhook receive `support:mail`. */
export const SUPPORT_EMAIL_WORKER = "support.email.worker";
/** The verified inbound webhook's service identity. */
export const SUPPORT_EMAIL_INBOUND = "support.email.inbound";
/** A claim lasts long enough for one bounded provider call. */
export const LEASE_MS = 60_000;
/** The worker starts the call only with this much lease left, more than an adapter's timeout. */
export const LEASE_MARGIN_MS = 30_000;

export type SupportRolePermissions = Readonly<
  Record<"owner" | "editor" | "viewer", readonly string[]>
>;
export interface SupportEmailConfig {
  /**
   * The installation's current role map. The reply worker checks the sending
   * member's live grants against it immediately before each provider call
   * (ADR 0036). Omitting it disables sending; everything else still works.
   */
  rolePermissions?: SupportRolePermissions;
}

export type MessageRow = typeof messages.$inferSelect;
export type Publish = ReturnType<typeof eventPublisher>;

export const now = () => new Date().toISOString();
export const later = (ms: number) => new Date(Date.now() + ms).toISOString();
export const replyConflict = () =>
  new ActionError(
    "CONFLICT",
    "This reply changed; reload and review it before continuing",
  );
export const presentMessage = (row: MessageRow) => TicketMessage.parse(row);
export const replyResult = (row: MessageRow) => TicketReplyResult.parse(row);
/** The audit reference of a reply mutation: its ticket (ADR 0060). */
export const replyTouches = (
  _: unknown,
  reply: z.infer<typeof TicketReplyResult>,
) => [{ module: "support", type: "ticket", id: reply.ticketId }];

/** Which email settings the workspace has filled in. Reads no secret. */
export async function emailConfiguration(
  db: DbExecutor,
  organizationId: string,
) {
  const [row] = await db
    .select({
      config: workspaceApps.configJson,
      secretKeys: workspaceApps.secretKeys,
    })
    .from(workspaceApps)
    .where(
      and(
        eq(workspaceApps.organizationId, organizationId),
        eq(workspaceApps.appId, "support"),
      ),
    );
  const inbox = row?.config[SUPPORT_EMAIL_SETTINGS.inbox];
  const secretKeys = row?.secretKeys ?? [];
  return {
    inbox: typeof inbox === "string" && inbox.trim() ? inbox.trim() : null,
    hasApiKey: secretKeys.includes(SUPPORT_EMAIL_SETTINGS.apiKey),
    hasWebhookSecret: secretKeys.includes(SUPPORT_EMAIL_SETTINGS.webhookSecret),
  };
}

/**
 * The workspace's email settings with their secrets decrypted. Trusted server
 * code only: the worker and the inbound webhook, never an action result.
 */
export async function readSupportEmailSettings(
  db: DbExecutor,
  organizationId: string,
) {
  const configuration = await emailConfiguration(db, organizationId);
  const secrets =
    configuration.hasApiKey || configuration.hasWebhookSecret
      ? await readAppSecrets(db, organizationId, "support")
      : {};
  return {
    inbox: configuration.inbox,
    apiKey: secrets[SUPPORT_EMAIL_SETTINGS.apiKey] ?? null,
    webhookSecret: secrets[SUPPORT_EMAIL_SETTINGS.webhookSecret] ?? null,
  };
}

export async function loadMessage(
  ctx: ActionContext,
  id: string,
  lock = false,
): Promise<MessageRow> {
  const query = ctx.tx
    .select()
    .from(messages)
    .where(
      and(
        eq(messages.organizationId, ctx.organizationId),
        eq(messages.id, id),
      ),
    );
  const [row] = lock ? await query.for("update") : await query;
  if (!row)
    throw new ActionError(
      "NOT_FOUND",
      "Message is not available in this workspace",
    );
  return row;
}

/** One versioned change to a message and its metadata-only event. */
export async function setMessage(
  publish: Publish,
  ctx: ActionContext,
  row: MessageRow,
  patch: Partial<typeof messages.$inferInsert>,
): Promise<MessageRow> {
  const [updated] = await ctx.tx
    .update(messages)
    .set({ ...patch, version: row.version + 1, updatedAt: now() })
    .where(
      and(
        eq(messages.organizationId, ctx.organizationId),
        eq(messages.id, row.id),
        eq(messages.version, row.version),
      ),
    )
    .returning();
  if (!updated) throw replyConflict();
  await publish(
    "support.message.changed",
    updated.ticketId,
    {
      id: updated.id,
      ticketId: updated.ticketId,
      status: updated.status,
      version: updated.version,
    },
    ctx,
  );
  return updated;
}

/** `Re:` once, on one line, within the header limit. */
export function replySubject(subject: string) {
  const line = subject.replace(/[\r\n]+/g, " ").trim() || "Your request";
  return (/^re:/i.test(line) ? line : `Re: ${line}`).slice(0, 200);
}

/** An RFC 5322 Message-ID in angle brackets, as mail headers carry it. */
export const isInternetMessageId = (value: string) =>
  /^<[^<>\s]+@[^<>\s]+>$/.test(value);
