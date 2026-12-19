import { randomUUID } from "node:crypto";
import { and, desc, eq, inArray, isNull, lt, or } from "drizzle-orm";
import { z } from "zod";
import {
  AddContactSuppression,
  CheckContactSuppression,
  CheckContactSuppressionResult,
  ContactSuppression,
  ContactSuppressionPage,
  EmailAddress,
  ListContactSuppressions,
  RevokeContactSuppression,
  type Actor,
  type SuppressionMatchKind,
  type SuppressionReason,
  type SuppressionScope,
} from "@owneverything/contracts";
import {
  ActionError,
  touchRecord,
  type ActionContext,
  type ActionRegistry,
} from "../actions/registry.ts";
import type { DbExecutor } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";
import { requireWorkspaceMember, workspaceRole } from "../workspace/members.ts";
import {
  contactSuppressions,
  workspaceReplayedSuppressions,
} from "../workspace/suppression-schema.ts";
import { acquireEmailRecipientLock, normalizeEmailOrDomain } from "./locks.ts";

export const EMAIL_READ = "email:read";
export const EMAIL_MANAGE = "email:manage";

type SuppressionRow = typeof contactSuppressions.$inferSelect;

const DOMAIN_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function viewSuppression(row: SuppressionRow): ContactSuppression {
  return {
    id: row.id,
    channel: row.channel,
    matchKind: row.matchKind,
    targetNormalized: row.targetNormalized,
    scope: row.scope,
    reason: row.reason,
    consentSource: row.consentSource,
    sourceEventId: row.sourceEventId,
    createdAt: row.createdAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    revokedBy: row.revokedBy,
    revokeReason: row.revokeReason,
  };
}

function viewReplayedSuppression(
  row: typeof workspaceReplayedSuppressions.$inferSelect,
): ContactSuppression {
  return {
    id: row.id,
    channel: row.channel,
    matchKind: row.matchKind,
    targetNormalized: row.targetNormalized,
    scope: row.scope,
    reason: row.reason,
    consentSource: null,
    sourceEventId: row.sourceEventId,
    createdAt: row.createdAt.toISOString(),
    revokedAt: row.revokedAt?.toISOString() ?? null,
    revokedBy: null,
    revokeReason: null,
  };
}

function normalizeSuppressionTarget(
  matchKind: SuppressionMatchKind,
  rawTarget: string,
): string {
  const trimmed = rawTarget.trim().toLowerCase();
  if (matchKind === "address") {
    const parsed = EmailAddress.safeParse(trimmed);
    if (!parsed.success) {
      throw new ActionError("INVALID_INPUT", "Invalid suppression email address");
    }
    return parsed.data.toLowerCase();
  }
  const stripped = trimmed.replace(/^@+/, "");
  if (!DOMAIN_PATTERN.test(stripped)) {
    throw new ActionError("INVALID_INPUT", "Invalid suppression domain");
  }
  return stripped;
}

export interface SuppressContactTxInput {
  organizationId: string;
  matchKind: SuppressionMatchKind;
  target: string;
  scope: SuppressionScope;
  reason: SuppressionReason;
  consentSource?: string | null;
  sourceEventId?: string | null;
  createdAt?: Date;
  actor: Actor;
}

const REASON_SEVERITY: Record<SuppressionReason, number> = {
  manual_dnc: 0,
  unsubscribe: 1,
  hard_bounce: 2,
  complaint: 3,
};

export async function suppressContactInTx(
  tx: DbExecutor,
  bus: EventBus,
  input: SuppressContactTxInput,
): Promise<{ suppression: ContactSuppression; created: boolean; promoted?: boolean }> {
  const targetNormalized = normalizeSuppressionTarget(
    input.matchKind,
    input.target,
  );
  await acquireEmailRecipientLock(tx, input.organizationId, targetNormalized);

  const effectiveScope: SuppressionScope =
    input.reason === "hard_bounce" || input.reason === "complaint"
      ? "marketing_all"
      : input.scope;
  const sourceEventId = input.sourceEventId?.trim() || null;

  if (sourceEventId) {
    const [existingByEvent] = await tx
      .select()
      .from(contactSuppressions)
      .where(
        and(
          eq(contactSuppressions.organizationId, input.organizationId),
          eq(contactSuppressions.channel, "email"),
          eq(contactSuppressions.sourceEventId, sourceEventId),
        ),
      )
      .limit(1);
    if (existingByEvent) {
      return { suppression: viewSuppression(existingByEvent), created: false };
    }
  }

  const [existingActive] = await tx
    .select()
    .from(contactSuppressions)
    .where(
      and(
        eq(contactSuppressions.organizationId, input.organizationId),
        eq(contactSuppressions.channel, "email"),
        eq(contactSuppressions.matchKind, input.matchKind),
        eq(contactSuppressions.targetNormalized, targetNormalized),
        eq(contactSuppressions.scope, effectiveScope),
        isNull(contactSuppressions.revokedAt),
      ),
    )
    .limit(1)
    .for("update");
  let promoted = false;
  if (existingActive) {
    if (REASON_SEVERITY[input.reason] > REASON_SEVERITY[existingActive.reason]) {
      const supersedeNow = input.createdAt ?? new Date();
      await tx
        .update(contactSuppressions)
        .set({
          revokedAt: supersedeNow,
          revokedBy: input.actor.id,
          revokeReason: "superseded_by_higher_severity",
        })
        .where(
          and(
            eq(contactSuppressions.organizationId, input.organizationId),
            eq(contactSuppressions.id, existingActive.id),
          ),
        );
      promoted = true;
    } else {
      return { suppression: viewSuppression(existingActive), created: false };
    }
  }

  const id = randomUUID();
  const now = input.createdAt ?? new Date();
  const [inserted] = await tx
    .insert(contactSuppressions)
    .values({
      organizationId: input.organizationId,
      id,
      channel: "email",
      matchKind: input.matchKind,
      targetNormalized,
      scope: effectiveScope,
      reason: input.reason,
      consentSource: input.consentSource?.trim() || null,
      sourceEventId,
      createdBy: input.actor,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning();

  if (!inserted) {
    const [raced] = await tx
      .select()
      .from(contactSuppressions)
      .where(
        and(
          eq(contactSuppressions.organizationId, input.organizationId),
          eq(contactSuppressions.channel, "email"),
          eq(contactSuppressions.matchKind, input.matchKind),
          eq(contactSuppressions.targetNormalized, targetNormalized),
          eq(contactSuppressions.scope, effectiveScope),
          isNull(contactSuppressions.revokedAt),
        ),
      )
      .limit(1);
    if (raced) {
      return { suppression: viewSuppression(raced), created: false };
    }
    throw new ActionError("CONFLICT", "Suppression conflicted; retry");
  }

  await bus.publish(
    {
      id: randomUUID(),
      type: "workspace.suppression.added",
      aggregateId: inserted.id,
      organizationId: input.organizationId,
      actor: input.actor,
      occurredAt: now.toISOString(),
      payload: {
        id: inserted.id,
        matchKind: inserted.matchKind,
        scope: inserted.scope,
        reason: inserted.reason,
      },
    },
    { tx },
  );

  return {
    suppression: viewSuppression(inserted),
    created: true,
    ...(promoted ? { promoted: true } : {}),
  };
}

export type SuppressionMatchPolicy =
  | readonly SuppressionScope[]
  | {
      readonly scopes?: readonly SuppressionScope[];
      readonly reasons?: readonly SuppressionReason[];
      readonly matchMode?: "all" | "any";
    };

export async function findActiveSuppression(
  tx: DbExecutor,
  organizationId: string,
  emailAddress: string,
  policy: SuppressionMatchPolicy,
): Promise<ContactSuppression | null> {
  const scopes = Array.isArray(policy)
    ? policy
    : (policy as { readonly scopes?: readonly SuppressionScope[] }).scopes;
  const reasons = Array.isArray(policy)
    ? undefined
    : (policy as { readonly reasons?: readonly SuppressionReason[] }).reasons;
  const matchMode = Array.isArray(policy)
    ? "all"
    : ((policy as { readonly matchMode?: "all" | "any" }).matchMode ?? "all");

  const hasScopes = Boolean(scopes && scopes.length > 0);
  const hasReasons = Boolean(reasons && reasons.length > 0);
  if (matchMode === "all") {
    if (scopes !== undefined && !hasScopes) return null;
    if (reasons !== undefined && !hasReasons) return null;
    if (!hasScopes && !hasReasons) return null;
  } else if (!hasScopes && !hasReasons) {
    return null;
  }

  const { address, domain } = normalizeEmailOrDomain(emailAddress);
  if (!address || !domain) return null;

  const contactScopeFilter = hasScopes
    ? inArray(contactSuppressions.scope, [...scopes!])
    : undefined;
  const contactReasonFilter = hasReasons
    ? inArray(contactSuppressions.reason, [...reasons!])
    : undefined;
  const contactPolicyFilter =
    contactScopeFilter && contactReasonFilter
      ? matchMode === "any"
        ? or(contactScopeFilter, contactReasonFilter)
        : and(contactScopeFilter, contactReasonFilter)
      : (contactScopeFilter ?? contactReasonFilter);

  const [row] = await tx
    .select()
    .from(contactSuppressions)
    .where(
      and(
        eq(contactSuppressions.organizationId, organizationId),
        eq(contactSuppressions.channel, "email"),
        isNull(contactSuppressions.revokedAt),
        contactPolicyFilter,
        or(
          and(
            eq(contactSuppressions.matchKind, "address"),
            eq(contactSuppressions.targetNormalized, address),
          ),
          and(
            eq(contactSuppressions.matchKind, "domain"),
            eq(contactSuppressions.targetNormalized, domain),
          ),
        ),
      ),
    )
    .limit(1);

  if (row) return viewSuppression(row);

  const replayedScopeFilter = hasScopes
    ? inArray(workspaceReplayedSuppressions.scope, [...scopes!])
    : undefined;
  const replayedReasonFilter = hasReasons
    ? inArray(workspaceReplayedSuppressions.reason, [...reasons!])
    : undefined;
  const replayedPolicyFilter =
    replayedScopeFilter && replayedReasonFilter
      ? matchMode === "any"
        ? or(replayedScopeFilter, replayedReasonFilter)
        : and(replayedScopeFilter, replayedReasonFilter)
      : (replayedScopeFilter ?? replayedReasonFilter);

  const [replayed] = await tx
    .select()
    .from(workspaceReplayedSuppressions)
    .where(
      and(
        eq(workspaceReplayedSuppressions.organizationId, organizationId),
        eq(workspaceReplayedSuppressions.channel, "email"),
        isNull(workspaceReplayedSuppressions.revokedAt),
        replayedPolicyFilter,
        or(
          and(
            eq(workspaceReplayedSuppressions.matchKind, "address"),
            eq(workspaceReplayedSuppressions.targetNormalized, address),
          ),
          and(
            eq(workspaceReplayedSuppressions.matchKind, "domain"),
            eq(workspaceReplayedSuppressions.targetNormalized, domain),
          ),
        ),
      ),
    )
    .limit(1);

  return replayed ? viewReplayedSuppression(replayed) : null;
}

function cursorOf(row: SuppressionRow): string {
  return `${row.createdAt.toISOString()}|${row.id}`;
}

function parseCursor(cursor: string): { at: Date; id: string } {
  const split = cursor.indexOf("|");
  if (split <= 0) {
    throw new ActionError("INVALID_INPUT", "Invalid suppression cursor");
  }
  const at = new Date(cursor.slice(0, split));
  const id = cursor.slice(split + 1);
  if (Number.isNaN(at.getTime()) || !z.uuid().safeParse(id).success) {
    throw new ActionError("INVALID_INPUT", "Invalid suppression cursor");
  }
  return { at, id };
}

export function registerSuppressionActions(
  actions: ActionRegistry,
  bus: EventBus,
): void {
  async function liveMember(_input: unknown, ctx: ActionContext) {
    if (ctx.actor.kind === "user") await requireWorkspaceMember(ctx);
  }

  async function liveOwnerOrService(_input: unknown, ctx: ActionContext) {
    if (ctx.actor.kind === "service") return;
    if (ctx.actor.kind === "user") {
      const role = await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id);
      if (role === "owner") return;
    }
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners or trusted services can add contact suppressions",
    );
  }

  async function liveOwnerOnly(_input: unknown, ctx: ActionContext) {
    if (ctx.actor.kind === "user") {
      const role = await workspaceRole(ctx.tx, ctx.organizationId, ctx.actor.id);
      if (role === "owner") return;
    }
    throw new ActionError(
      "FORBIDDEN",
      "Only workspace owners can revoke contact suppressions",
    );
  }

  actions.register("workspace", {
    name: "workspace.suppression.get",
    description: "Fetch an email contact suppression record by ID.",
    permission: EMAIL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: z.strictObject({ id: z.uuid() }),
    output: ContactSuppression,
    authorize: liveMember,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(contactSuppressions)
        .where(
          and(
            eq(contactSuppressions.organizationId, ctx.organizationId),
            eq(contactSuppressions.id, input.id),
          ),
        )
        .limit(1);
      if (row) return viewSuppression(row);

      const [replayed] = await ctx.tx
        .select()
        .from(workspaceReplayedSuppressions)
        .where(
          and(
            eq(workspaceReplayedSuppressions.organizationId, ctx.organizationId),
            eq(workspaceReplayedSuppressions.id, input.id),
          ),
        )
        .limit(1);
      if (replayed) return viewReplayedSuppression(replayed);

      throw new ActionError("NOT_FOUND", "Suppression not found");
    },
  });

  actions.register("workspace", {
    name: "workspace.suppression.list",
    description: "List email contact and domain suppressions, newest first.",
    permission: EMAIL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: true,
    input: ListContactSuppressions,
    output: ContactSuppressionPage,
    authorize: liveMember,
    handler: async (input, ctx) => {
      const cursor = input.after ? parseCursor(input.after) : null;
      const targetFilter = input.target?.trim().toLowerCase();
      const rows = await ctx.tx
        .select()
        .from(contactSuppressions)
        .where(
          and(
            eq(contactSuppressions.organizationId, ctx.organizationId),
            eq(contactSuppressions.channel, "email"),
            input.matchKind
              ? eq(contactSuppressions.matchKind, input.matchKind)
              : undefined,
            input.scope ? eq(contactSuppressions.scope, input.scope) : undefined,
            input.includeRevoked ? undefined : isNull(contactSuppressions.revokedAt),
            targetFilter
              ? eq(contactSuppressions.targetNormalized, targetFilter)
              : undefined,
            cursor
              ? or(
                  lt(contactSuppressions.createdAt, cursor.at),
                  and(
                    eq(contactSuppressions.createdAt, cursor.at),
                    lt(contactSuppressions.id, cursor.id),
                  ),
                )
              : undefined,
          ),
        )
        .orderBy(
          desc(contactSuppressions.createdAt),
          desc(contactSuppressions.id),
        )
        .limit(input.limit + 1);
      const page = rows.slice(0, input.limit);
      return {
        rows: page.map(viewSuppression),
        nextAfter: rows.length > input.limit ? cursorOf(page.at(-1)!) : null,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.suppression.check",
    description: "Check whether an email address or its domain is currently suppressed.",
    permission: EMAIL_READ,
    mutation: false,
    riskTier: "read",
    personalAiCallable: true,
    input: CheckContactSuppression,
    output: CheckContactSuppressionResult,
    authorize: liveMember,
    handler: async (input, ctx) => {
      const scopes = input.scopes ?? ["marketing_all", "outbound", "broadcast"];
      const suppression = await findActiveSuppression(
        ctx.tx,
        ctx.organizationId,
        input.email,
        scopes,
      );
      return {
        suppressed: Boolean(suppression),
        suppression,
      };
    },
  });

  actions.register("workspace", {
    name: "workspace.suppression.add",
    description:
      "Add an address or domain suppression rule to the core contact suppressions ledger.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "internal_write",
    governanceCategories: ["compliance"],
    agentInvocable: false,
    personalAiCallable: false,
    input: AddContactSuppression,
    output: ContactSuppression,
    touches: (_input, out) => [
      { module: "workspace", type: "suppression", id: out.id },
    ],
    authorize: liveOwnerOrService,
    handler: async (input, ctx) => {
      const { suppression } = await suppressContactInTx(ctx.tx, bus, {
        organizationId: ctx.organizationId,
        matchKind: input.matchKind,
        target: input.target,
        scope: input.scope,
        reason: input.reason,
        ...(input.consentSource !== undefined
          ? { consentSource: input.consentSource }
          : {}),
        ...(input.sourceEventId !== undefined
          ? { sourceEventId: input.sourceEventId }
          : {}),
        actor: ctx.actor,
      });
      touchRecord(ctx, {
        module: "workspace",
        type: "suppression",
        id: suppression.id,
      });
      return suppression;
    },
  });

  actions.register("workspace", {
    name: "workspace.suppression.revoke",
    description:
      "Owners only: revoke an active contact suppression with an audited reason.",
    permission: EMAIL_MANAGE,
    mutation: true,
    riskTier: "admin",
    governanceCategories: ["compliance"],
    agentInvocable: false,
    personalAiCallable: false,
    input: RevokeContactSuppression,
    output: ContactSuppression,
    touches: (_input, out) => [
      { module: "workspace", type: "suppression", id: out.id },
    ],
    authorize: liveOwnerOnly,
    handler: async (input, ctx) => {
      // Plain read first to learn canonical target before acquiring advisory lock (prevents AB-BA deadlocks).
      const [preContact] = await ctx.tx
        .select({ targetNormalized: contactSuppressions.targetNormalized })
        .from(contactSuppressions)
        .where(
          and(
            eq(contactSuppressions.organizationId, ctx.organizationId),
            eq(contactSuppressions.id, input.id),
          ),
        )
        .limit(1);
      let lockTarget = preContact?.targetNormalized ?? null;
      if (!lockTarget) {
        const [preReplayed] = await ctx.tx
          .select({ targetNormalized: workspaceReplayedSuppressions.targetNormalized })
          .from(workspaceReplayedSuppressions)
          .where(
            and(
              eq(workspaceReplayedSuppressions.organizationId, ctx.organizationId),
              eq(workspaceReplayedSuppressions.id, input.id),
            ),
          )
          .limit(1);
        lockTarget = preReplayed?.targetNormalized ?? null;
      }
      if (!lockTarget) {
        throw new ActionError("NOT_FOUND", "Suppression not found");
      }

      await acquireEmailRecipientLock(ctx.tx, ctx.organizationId, lockTarget);

      const [row] = await ctx.tx
        .select()
        .from(contactSuppressions)
        .where(
          and(
            eq(contactSuppressions.organizationId, ctx.organizationId),
            eq(contactSuppressions.id, input.id),
          ),
        )
        .for("update");
      const now = new Date();
      if (!row) {
        const [replayedRow] = await ctx.tx
          .select()
          .from(workspaceReplayedSuppressions)
          .where(
            and(
              eq(workspaceReplayedSuppressions.organizationId, ctx.organizationId),
              eq(workspaceReplayedSuppressions.id, input.id),
            ),
          )
          .for("update");
        if (!replayedRow) {
          throw new ActionError("NOT_FOUND", "Suppression not found");
        }
        if (replayedRow.revokedAt) {
          throw new ActionError("CONFLICT", "Suppression is already revoked");
        }
        const [updatedReplayed] = await ctx.tx
          .update(workspaceReplayedSuppressions)
          .set({ revokedAt: now })
          .where(
            and(
              eq(workspaceReplayedSuppressions.organizationId, ctx.organizationId),
              eq(workspaceReplayedSuppressions.id, replayedRow.id),
            ),
          )
          .returning();
        await ctx.tx
          .update(contactSuppressions)
          .set({
            revokedAt: now,
            revokedBy: ctx.actor.id,
            revokeReason: input.reason,
          })
          .where(
            and(
              eq(contactSuppressions.organizationId, ctx.organizationId),
              eq(contactSuppressions.channel, replayedRow.channel),
              isNull(contactSuppressions.revokedAt),
              or(
                eq(contactSuppressions.sourceEventId, replayedRow.sourceEventId),
                and(
                  eq(contactSuppressions.matchKind, replayedRow.matchKind),
                  eq(
                    contactSuppressions.targetNormalized,
                    replayedRow.targetNormalized,
                  ),
                  eq(contactSuppressions.scope, replayedRow.scope),
                ),
              ),
            ),
          );
        touchRecord(ctx, {
          module: "workspace",
          type: "suppression",
          id: replayedRow.id,
        });
        await bus.publish(
          {
            id: randomUUID(),
            type: "workspace.suppression.revoked",
            aggregateId: replayedRow.id,
            organizationId: ctx.organizationId,
            actor: ctx.actor,
            occurredAt: now.toISOString(),
            payload: {
              id: replayedRow.id,
              matchKind: replayedRow.matchKind,
              scope: replayedRow.scope,
              reason: replayedRow.reason,
            },
          },
          { tx: ctx.tx },
        );
        return viewReplayedSuppression(updatedReplayed!);
      }
      if (row.revokedAt) {
        throw new ActionError("CONFLICT", "Suppression is already revoked");
      }
      const [updated] = await ctx.tx
        .update(contactSuppressions)
        .set({
          revokedAt: now,
          revokedBy: ctx.actor.id,
          revokeReason: input.reason,
        })
        .where(
          and(
            eq(contactSuppressions.organizationId, ctx.organizationId),
            eq(contactSuppressions.id, row.id),
          ),
        )
        .returning();

      await ctx.tx
        .update(workspaceReplayedSuppressions)
        .set({ revokedAt: now })
        .where(
          and(
            eq(workspaceReplayedSuppressions.organizationId, ctx.organizationId),
            eq(workspaceReplayedSuppressions.channel, row.channel),
            isNull(workspaceReplayedSuppressions.revokedAt),
            row.sourceEventId
              ? or(
                  eq(
                    workspaceReplayedSuppressions.sourceEventId,
                    row.sourceEventId,
                  ),
                  and(
                    eq(workspaceReplayedSuppressions.matchKind, row.matchKind),
                    eq(
                      workspaceReplayedSuppressions.targetNormalized,
                      row.targetNormalized,
                    ),
                    eq(workspaceReplayedSuppressions.scope, row.scope),
                  ),
                )
              : and(
                  eq(workspaceReplayedSuppressions.matchKind, row.matchKind),
                  eq(
                    workspaceReplayedSuppressions.targetNormalized,
                    row.targetNormalized,
                  ),
                  eq(workspaceReplayedSuppressions.scope, row.scope),
                ),
          ),
        );

      touchRecord(ctx, {
        module: "workspace",
        type: "suppression",
        id: row.id,
      });

      await bus.publish(
        {
          id: randomUUID(),
          type: "workspace.suppression.revoked",
          aggregateId: row.id,
          organizationId: ctx.organizationId,
          actor: ctx.actor,
          occurredAt: now.toISOString(),
          payload: {
            id: row.id,
            matchKind: row.matchKind,
            scope: row.scope,
            reason: row.reason,
          },
        },
        { tx: ctx.tx },
      );

      return viewSuppression(updated!);
    },
  });
}
