import { randomUUID } from "node:crypto";
import { and, asc, eq, lt } from "drizzle-orm";
import { z } from "zod";
import {
  ActionError,
  workspaceRole,
  type ActionContext,
  type ServerPlugin,
} from "@owneverything/core";
import { SlackTimestamp } from "@owneverything/contracts";
import { channels, replies, threads } from "./schema.ts";
import {
  hasSource,
  now,
  replyConflict,
  setReply,
  type Reply,
} from "./replies.ts";

export type MemoryRolePermissions = Readonly<
  Record<"owner" | "editor" | "viewer", readonly string[]>
>;
/** The worker's service identity. Only it receives `memory:send`. */
export const MEMORY_OUTBOUND_SERVICE = "memory.outbound";
/** A claim lasts long enough for one bounded provider call. */
export const LEASE_MS = 60_000;
/** The worker must start the call with at least this much lease left, more than the adapter timeout. */
export const LEASE_MARGIN_MS = 30_000;

export const ReplyClaim = z.strictObject({
  id: z.uuid(),
  leaseToken: z.uuid(),
  version: z.number().int().positive(),
});
export const ReplyPayload = z.strictObject({
  teamId: z.string(),
  channelId: z.string(),
  threadTs: SlackTimestamp,
  text: z.string(),
});
/** Short, safe provider codes only; anything else is recorded generically. */
const ProviderCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

const later = (ms: number) => new Date(Date.now() + ms).toISOString();

export function installWorkerActions(
  {
    actions,
    bus,
  }: Pick<Parameters<ServerPlugin["install"]>[0], "actions" | "bus">,
  rolePermissions: MemoryRolePermissions | undefined,
) {
  async function worker(_: unknown, ctx: ActionContext) {
    if (
      ctx.actor.kind !== "service" ||
      ctx.actor.id !== MEMORY_OUTBOUND_SERVICE
    )
      throw new ActionError("FORBIDDEN", "Memory outbound worker required");
  }
  async function granted(userId: string | null, ctx: ActionContext) {
    if (!userId || !rolePermissions) return false;
    const role = await workspaceRole(ctx.tx, ctx.organizationId, userId);
    return (
      (role === "owner" || role === "editor") &&
      ["memory:read", "memory:reply"].every((p) =>
        rolePermissions[role].includes(p),
      )
    );
  }
  async function load(r: Reply, ctx: ActionContext, lock: boolean) {
    const q = ctx.tx
      .select()
      .from(channels)
      .where(
        and(
          eq(channels.organizationId, ctx.organizationId),
          eq(channels.id, r.channelId),
        ),
      );
    const [c] = await (lock ? q.for("update") : q);
    const [t] = await ctx.tx
      .select()
      .from(threads)
      .where(
        and(
          eq(threads.organizationId, ctx.organizationId),
          eq(threads.id, r.threadId),
        ),
      );
    const [fresh] = await ctx.tx
      .select()
      .from(replies)
      .where(
        and(
          eq(replies.organizationId, ctx.organizationId),
          eq(replies.id, r.id),
        ),
      );
    if (!c || !t || !fresh) throw replyConflict();
    return { c, t, r: fresh };
  }
  /** Live authority for one approved reply: the source, the channel, the capture owner and the approver. */
  async function sendable(
    { c, t, r }: Awaited<ReturnType<typeof load>>,
    ctx: ActionContext,
  ) {
    return (
      c.enabled &&
      r.approvedBy === c.ownerId &&
      r.approvedSourceVersion === t.sourceVersion &&
      (await granted(c.ownerId, ctx)) &&
      (await granted(r.approvedBy, ctx)) &&
      (await hasSource(t, ctx))
    );
  }

  actions.register("memory", {
    name: "memory.worker.pending",
    description:
      "Check for approved replies or expired send leases without creating idle receipts.",
    permission: "memory:send",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: z.strictObject({}),
    output: z.boolean(),
    authorize: worker,
    handler: async (_, ctx) => {
      if (!rolePermissions) return false;
      const [queued] = await ctx.tx
        .select({ id: replies.id })
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, ctx.organizationId),
            eq(replies.status, "queued"),
          ),
        )
        .limit(1);
      if (queued) return true;
      const [expired] = await ctx.tx
        .select({ id: replies.id })
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, ctx.organizationId),
            eq(replies.status, "sending"),
            lt(replies.leaseExpiresAt, now()),
          ),
        )
        .limit(1);
      return Boolean(expired);
    },
  });
  actions.register("memory", {
    name: "memory.worker.claim",
    description:
      "Claim one approved reply with a durable lease after rechecking live authority. Expired leases become uncertain and are never retried automatically.",
    permission: "memory:send",
    mutation: true,
    riskTier: "admin",
    input: z.strictObject({}),
    output: z.strictObject({ claim: ReplyClaim.nullable() }),
    authorize: worker,
    handler: async (_, ctx) => {
      if (!rolePermissions) return { claim: null };
      const expired = await ctx.tx
        .select()
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, ctx.organizationId),
            eq(replies.status, "sending"),
            lt(replies.leaseExpiresAt, now()),
          ),
        )
        .limit(20);
      for (const candidate of expired) {
        const { r } = await load(candidate, ctx, true);
        if (
          r.status !== "sending" ||
          !r.leaseExpiresAt ||
          r.leaseExpiresAt >= now()
        )
          continue;
        await setReply(bus, ctx, r, {
          status: "uncertain",
          leaseToken: null,
          leaseExpiresAt: null,
          error:
            "The worker stopped before recording a result. Check the Slack thread, then reconcile.",
        });
      }
      const queued = await ctx.tx
        .select()
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, ctx.organizationId),
            eq(replies.status, "queued"),
          ),
        )
        .orderBy(asc(replies.approvedAt), asc(replies.id))
        .limit(20);
      for (const candidate of queued) {
        // Lock order matches human actions: channel first, then the reply row.
        const state = await load(candidate, ctx, true);
        const { r } = state;
        if (r.status !== "queued") continue;
        if (!(await sendable(state, ctx))) {
          await setReply(bus, ctx, r, {
            status: "cancelled",
            error:
              "Stopped before posting: the channel, conversation or approval authority changed. Review and approve again.",
          });
          continue;
        }
        const leaseToken = randomUUID();
        const result = await setReply(bus, ctx, r, {
          status: "sending",
          leaseToken,
          leaseExpiresAt: later(LEASE_MS),
        });
        return { claim: { id: r.id, leaseToken, version: result.version } };
      }
      return { claim: null };
    },
  });
  actions.register("memory", {
    name: "memory.worker.authorize",
    description:
      "Recheck the live lease, channel, source, capture owner and approver immediately before the provider call, and return the exact approved text and thread.",
    permission: "memory:send",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    input: ReplyClaim,
    output: ReplyPayload.nullable(),
    authorize: worker,
    handler: async (input, ctx) => {
      if (!rolePermissions) return null;
      const [candidate] = await ctx.tx
        .select()
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, ctx.organizationId),
            eq(replies.id, input.id),
          ),
        );
      if (!candidate) return null;
      const state = await load(candidate, ctx, false);
      const { r, c, t } = state;
      if (
        r.status !== "sending" ||
        r.leaseToken !== input.leaseToken ||
        r.version !== input.version ||
        !r.leaseExpiresAt ||
        r.leaseExpiresAt < later(LEASE_MARGIN_MS) ||
        !(await sendable(state, ctx))
      )
        return null;
      return {
        teamId: c.teamId,
        channelId: c.channelId,
        threadTs: t.rootTs,
        text: r.text,
      };
    },
  });
  actions.register("memory", {
    name: "memory.worker.finish",
    description:
      "Record one claimed reply's outcome: sent with its provider message ID, blocked before the call, or uncertain after any provider failure.",
    permission: "memory:send",
    mutation: true,
    riskTier: "admin",
    input: ReplyClaim.extend({
      outcome: z.enum(["sent", "blocked", "failed"]),
      messageId: SlackTimestamp.optional(),
      code: z.string().max(200).optional(),
    }),
    output: z.strictObject({ recorded: z.boolean() }),
    authorize: worker,
    handler: async (input, ctx) => {
      const [candidate] = await ctx.tx
        .select()
        .from(replies)
        .where(
          and(
            eq(replies.organizationId, ctx.organizationId),
            eq(replies.id, input.id),
          ),
        );
      if (!candidate) throw replyConflict();
      const { r } = await load(candidate, ctx, true);
      if (
        r.status !== "sending" ||
        r.leaseToken !== input.leaseToken ||
        r.version !== input.version
      )
        throw replyConflict();
      const lease = { leaseToken: null, leaseExpiresAt: null };
      if (input.outcome === "sent") {
        if (!input.messageId)
          throw new ActionError(
            "INVALID_INPUT",
            "Provider message ID required",
          );
        await setReply(bus, ctx, r, {
          ...lease,
          status: "sent",
          messageId: input.messageId,
          sentAt: now(),
          error: null,
        });
      } else if (input.outcome === "blocked") {
        await setReply(bus, ctx, r, {
          ...lease,
          status: "cancelled",
          error:
            "Stopped before posting because authority changed. Review and approve again.",
        });
      } else {
        const code = ProviderCode.safeParse(input.code);
        await setReply(bus, ctx, r, {
          ...lease,
          status: "uncertain",
          error: `Post outcome uncertain${code.success ? ` (${code.data})` : ""}. Check the Slack thread before reconciling; there is no automatic retry.`,
        });
      }
      return { recorded: true };
    },
  });
}
