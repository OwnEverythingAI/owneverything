import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  ActionError,
  describeEmailConnection,
  isManagedAgent,
  requireManagedAgent,
  requireWorkspaceMember,
  workspaceRole,
  type ActionContext,
  type EventBus,
} from "@owneverything/core";
import { MailboxRecord } from "@owneverything/contracts";
import { mailboxes, threads, replies } from "./schema.ts";
export const now = () => new Date().toISOString();
export const unavailable = () =>
  new ActionError("NOT_FOUND", "Mailbox or conversation is unavailable");
export const conflict = () =>
  new ActionError(
    "CONFLICT",
    "This record changed; reload and review before continuing",
  );
export async function human(c: ActionContext, write = false) {
  const role = await requireWorkspaceMember(c);
  if (write && role === "viewer")
    throw new ActionError("FORBIDDEN", "An owner or editor is required");
  return role;
}
export async function mailbox(id: string, c: ActionContext, lock = false) {
  const q = c.tx
    .select()
    .from(mailboxes)
    .where(
      and(eq(mailboxes.organizationId, c.organizationId), eq(mailboxes.id, id)),
    );
  const [m] = await (lock ? q.for("update") : q);
  if (!m) throw unavailable();
  return m;
}
export async function access(
  id: string,
  c: ActionContext,
  write = false,
  lock = false,
  owner = false,
) {
  await human(c, write);
  const m = await mailbox(id, c, lock);
  if (m.ownerId !== c.actor.id && (owner || !m.memberIds.includes(c.actor.id)))
    throw unavailable();
  return m;
}
export async function thread(
  id: string,
  c: ActionContext,
  write = false,
  lock = false,
) {
  const get = async () => {
    const [t] = await c.tx
      .select()
      .from(threads)
      .where(
        and(eq(threads.organizationId, c.organizationId), eq(threads.id, id)),
      );
    if (!t) throw unavailable();
    return t;
  };
  let t = await get();
  const m = await access(t.mailboxId, c, write, lock);
  if (lock) t = await get();
  return { t, m };
}
export async function reply(id: string, c: ActionContext, lock = false) {
  const get = async () => {
    const [r] = await c.tx
      .select()
      .from(replies)
      .where(
        and(eq(replies.organizationId, c.organizationId), eq(replies.id, id)),
      );
    if (!r) throw unavailable();
    return r;
  };
  let r = await get();
  const pair = await thread(r.threadId, c, true, lock);
  if (lock) r = await get();
  return { ...pair, r };
}
export async function actorMailboxUserId(c: ActionContext, write = false) {
  if (c.actor.kind === "agent") {
    if (!(await isManagedAgent(c))) {
      throw new ActionError("FORBIDDEN", "Workspace membership is required");
    }
    const identity = await requireManagedAgent(c);
    if (write && identity.role === "viewer") {
      throw new ActionError("FORBIDDEN", "An owner or editor is required");
    }
    if (c.approvedBy) {
      const approverRole = await workspaceRole(
        c.tx,
        c.organizationId,
        c.approvedBy,
      );
      if (!approverRole || (write && approverRole === "viewer")) {
        throw new ActionError("FORBIDDEN", "An owner or editor is required");
      }
      return c.approvedBy;
    }
    return identity.ownerUserId;
  }
  await human(c, write);
  if (c.approvedBy && c.approvedBy !== c.actor.id) {
    const approverRole = await workspaceRole(
      c.tx,
      c.organizationId,
      c.approvedBy,
    );
    if (!approverRole || (write && approverRole === "viewer")) {
      throw new ActionError("FORBIDDEN", "An owner or editor is required");
    }
    return c.approvedBy;
  }
  return c.actor.id;
}
export async function accessForActor(
  id: string,
  c: ActionContext,
  write = false,
  lock = false,
) {
  const userId = await actorMailboxUserId(c, write);
  const m = await mailbox(id, c, lock);
  if (m.ownerId !== userId && !m.memberIds.includes(userId)) {
    throw unavailable();
  }
  if (c.actor.kind === "user" && c.approvedBy && c.approvedBy !== c.actor.id) {
    if (m.ownerId !== c.actor.id && !m.memberIds.includes(c.actor.id)) {
      throw unavailable();
    }
  }
  if (c.actor.kind === "agent" && c.approvedBy) {
    const identity = await requireManagedAgent(c);
    if (
      m.ownerId !== identity.ownerUserId &&
      !m.memberIds.includes(identity.ownerUserId)
    ) {
      throw unavailable();
    }
  }
  return m;
}
export async function threadForActor(
  id: string,
  c: ActionContext,
  write = false,
  lock = false,
) {
  const get = async () => {
    const [t] = await c.tx
      .select()
      .from(threads)
      .where(
        and(eq(threads.organizationId, c.organizationId), eq(threads.id, id)),
      );
    if (!t) throw unavailable();
    return t;
  };
  let t = await get();
  const m = await accessForActor(t.mailboxId, c, write, lock);
  if (lock) t = await get();
  return { t, m };
}
export async function replyForActor(
  id: string,
  c: ActionContext,
  lock = false,
) {
  const get = async () => {
    const [r] = await c.tx
      .select()
      .from(replies)
      .where(
        and(eq(replies.organizationId, c.organizationId), eq(replies.id, id)),
      );
    if (!r) throw unavailable();
    return r;
  };
  let r = await get();
  const pair = await threadForActor(r.threadId, c, true, lock);
  if (lock) r = await get();
  return { ...pair, r };
}
/**
 * A webhook mailbox has its own sealed secrets, or is linked to a workspace
 * email connection (ADR 0089) that holds them. Whether a linked connection
 * still has its key is checked where the key is read, immediately before a
 * send: a disconnected connection blocks the send there.
 */
export const hasMailboxCredentials = (m: typeof mailboxes.$inferSelect) =>
  m.provider === "gmail"
    ? !!m.credential
    : !!m.emailConnectionId ||
      !!m.webhookSecretEncrypted ||
      !!m.apiKeyEncrypted;

export const canSendFromMailbox = (m: typeof mailboxes.$inferSelect) =>
  m.provider === "gmail"
    ? !!m.credential
    : !!m.emailConnectionId || !!m.apiKeyEncrypted;

/**
 * False for a mailbox whose workspace email connection was disconnected or no
 * longer has a key. What a person is shown and what they may approve follow
 * it; the worker still claims such a mailbox's queued replies, to cancel them
 * with the reason instead of leaving them queued.
 */
export async function mailboxConnectionUsable(
  m: typeof mailboxes.$inferSelect,
  c: ActionContext,
): Promise<boolean> {
  if (!m.emailConnectionId) return true;
  return (
    (await describeEmailConnection(c.tx, c.organizationId, m.emailConnectionId))
      ?.usable === true
  );
}
export async function active(
  m: typeof mailboxes.$inferSelect,
  c: ActionContext,
) {
  const role = await workspaceRole(c.tx, c.organizationId, m.ownerId);
  return (
    m.enabled &&
    hasMailboxCredentials(m) &&
    !!m.email &&
    (role === "owner" || role === "editor")
  );
}
export const mailboxRecord = (
  m: typeof mailboxes.$inferSelect,
  userId: string,
  /** From `mailboxConnectionUsable`: false once its connection is gone. */
  connectionUsable = true,
) =>
  MailboxRecord.parse({
    ...m,
    aliases: m.aliasesJson ?? [],
    hasWebhookSecret: !!m.webhookSecretEncrypted,
    hasApiKey: !!m.apiKeyEncrypted,
    connected: hasMailboxCredentials(m) && connectionUsable,
    canManage: m.ownerId === userId,
  });
export async function changed(
  bus: EventBus,
  c: ActionContext,
  id: string,
  kind: string,
  version: number,
) {
  await bus.publish(
    {
      id: randomUUID(),
      type: "inbox.changed",
      aggregateId: id,
      organizationId: c.organizationId,
      occurredAt: now(),
      actor: c.actor,
      payload: { id, kind, version },
    },
    { tx: c.tx },
  );
  return { id, version };
}
export async function worker(_: unknown, c: ActionContext) {
  if (c.actor.kind !== "service" || c.actor.id !== "inbox.worker")
    throw new ActionError("FORBIDDEN", "Inbox worker required");
}

export type InboxRolePermissions = Readonly<Record<"owner" | "editor" | "viewer", readonly string[]>>;
