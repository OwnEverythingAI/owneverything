import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, isNotNull, lt, lte, or } from "drizzle-orm";
import { z } from "zod";
import {
  ActionRiskTier,
  ApprovalPolicyDecisionLayer,
  ApprovalPolicyOutcome,
  ApproverEligibility,
  EnqueueNotificationDeliveries,
  EnqueueNotificationDeliveriesResult,
  GovernanceCategory,
  ListNotificationDeliveries,
  NotificationDelivery,
  NotificationDeliveryKind,
  NotificationDeliveryPort,
  OAuthBrokerPort,
  type NotificationDeliveryAdapter,
  type OAuthBroker,
  type TrustGrantRule,
} from "@owneverything/contracts";
import {
  ActionError,
  type ActionContext,
  type ActionRegistry,
  type Principal,
} from "../actions/registry.ts";
import type { ActionRuntime } from "../actions/runtime.ts";
import type { Db } from "../db/index.ts";
import type { EventBus } from "../events/bus.ts";
import type { PortRegistry } from "../plugins/ports.ts";
import { loadApprovalPolicyStrict } from "./approval-policy.ts";
import { workspaceApprovals } from "./approval-schema.ts";
import {
  APPROVAL_READ,
  liveApprover,
  releaseGrantReservationInTx,
  resolveDbNow,
} from "./approvals.ts";
import { workspaceConnections } from "./connection-schema.ts";
import { readConnectionSecrets, refreshConnectionToken } from "./connections.ts";
import { linkedExternalAccounts, resolveLinkedMember } from "./linked-members.ts";
import { workspaceNotificationDeliveries as d } from "./notification-delivery-schema.ts";

/** Queue and deliver out-of-app alerts. Service-only: no browser role holds it. */
export const NOTIFICATION_DELIVER = "notification:deliver";
/** The delivery worker's service identity. Only it uses `notification:deliver`. */
export const NOTIFICATION_DELIVERY_SERVICE = "notifications.delivery";
/** A claim lasts long enough for one bounded provider call. */
const LEASE_MS = 60_000;
/** The worker must start the call with at least this much lease left. */
const LEASE_MARGIN_MS = 30_000;
/** The sending connection's metadata key naming a shared destination for approval alerts. */
export const APPROVAL_CHANNEL_METADATA_KEY = "approvalChannelId";
/** A rate-limited call posted nothing, so it is tried again, this many times in all. */
export const MAX_RATE_LIMITED_ATTEMPTS = 3;
const MAX_RETRY_AFTER_SECONDS = 300;

type Row = typeof d.$inferSelect;
type ConnectionRow = typeof workspaceConnections.$inferSelect;

/** Addresses come from connection fields; keep them short and plain. */
const Address = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:@-]{0,199}$/);
/** Short provider codes only; anything else is recorded generically. */
const ProviderCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);

export const NotificationDeliveryClaim = z.strictObject({
  id: z.uuid(),
  leaseToken: z.uuid(),
  version: z.number().int().positive(),
});
export const NotificationDeliveryPayload = z.strictObject({
  kind: NotificationDeliveryKind,
  provider: z.string(),
  /** The sending connection, whose credential the worker resolves. */
  connectionId: z.string(),
  subjectId: z.uuid(),
  address: z.string(),
  approval: z.strictObject({
    id: z.uuid(),
    version: z.number().int().positive(),
    action: z.string(),
    riskTier: ActionRiskTier,
    agentId: z.string(),
    reason: z.string().nullable(),
    status: z.enum(["pending", "pending_veto"]).optional(),
    vetoExpiresAt: z.iso.datetime().nullable().optional(),
    redraftAttempt: z.number().int().min(0).max(2).optional(),
    governanceCategories: z.array(GovernanceCategory).optional(),
    matchedExtraCheckCount: z.number().int().nonnegative().optional(),
    grantSummary: z
      .strictObject({
        mode: z.enum(["auto", "veto_window"]),
        vetoWindowMinutes: z.number().int().positive().nullable().optional(),
        budgetSummary: z.string().optional(),
      })
      .optional(),
    policyDecision: z
      .strictObject({
        outcome: ApprovalPolicyOutcome,
        decidingLayer: ApprovalPolicyDecisionLayer,
        requiredApproverRole: ApproverEligibility,
        requireFourEyes: z.boolean(),
        vetoWindowMinutes: z.number().int().positive().nullable().optional(),
        governanceCategories: z.array(GovernanceCategory).optional(),
        matchedExtraCheckCount: z.number().int().nonnegative().optional(),
        grantSummary: z
          .strictObject({
            mode: z.enum(["auto", "veto_window"]),
            vetoWindowMinutes: z.number().int().positive().nullable().optional(),
            budgetSummary: z.string().optional(),
          })
          .optional(),
      })
      .nullable()
      .optional(),
  }),
});

const ISO_CURRENCY_CODE = /^[A-Z]{3}$/;

export function formatBudgetSummary(
  budget: TrustGrantRule["budget"],
): string | undefined {
  const parts: string[] = [];
  const windowSuffix =
    budget.windowHours !== undefined ? `/${budget.windowHours}h` : "";
  if (budget.maxExecutionsPerWindow !== undefined) {
    parts.push(`${budget.maxExecutionsPerWindow} runs${windowSuffix}`);
  }
  if (budget.maxRecipientsPerExecution !== undefined) {
    parts.push(`${budget.maxRecipientsPerExecution} rcpt/run`);
  }
  if (budget.maxRecipientsPerWindow !== undefined) {
    parts.push(`${budget.maxRecipientsPerWindow} recipients${windowSuffix}`);
  }
  if (budget.maxAmountMinorPerWindow !== undefined) {
    const currencyPart =
      typeof budget.currency === "string" &&
      ISO_CURRENCY_CODE.test(budget.currency)
        ? ` ${budget.currency}`
        : "";
    parts.push(
      `${budget.maxAmountMinorPerWindow}${currencyPart}${windowSuffix}`,
    );
  }
  return parts.length > 0 ? parts.join(", ") : undefined;
}

function buildNumericGrantSummary(
  grant: TrustGrantRule,
  effectiveMode: "auto" | "veto_window",
  vetoWindowMinutes: number | null | undefined,
) {
  const budgetSummary = formatBudgetSummary(grant.budget);
  return {
    mode: effectiveMode,
    ...(vetoWindowMinutes !== undefined
      ? { vetoWindowMinutes }
      : grant.vetoWindowMinutes !== undefined
        ? { vetoWindowMinutes: grant.vetoWindowMinutes }
        : {}),
    ...(budgetSummary ? { budgetSummary } : {}),
  };
}

function view(row: Row): z.infer<typeof NotificationDelivery> {
  return {
    id: row.id,
    kind: row.kind,
    provider: row.provider,
    subjectId: row.subjectId,
    subjectVersion: row.subjectVersion,
    recipientId: row.recipientId,
    address: row.address,
    status: row.status,
    version: row.version,
    messageId: row.messageId,
    conversationId: row.conversationId,
    error: row.error,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    sentAt: row.sentAt?.toISOString() ?? null,
  };
}

const later = (ms: number) => new Date(Date.now() + ms);
const approverRoles = (adapter: NotificationDeliveryAdapter) =>
  adapter.approverRoles.filter((role) => role === "owner" || role === "editor");

/**
 * The connection that sends for the workspace (ADR 0063):
 *
 * - When `OAuthBrokerPort` is provided and the workspace has an active
 *   workspace-scoped `oauth2` connection (backed by `brokerConnectionId` or
 *   stored OAuth secrets), that connection is preferred.
 * - Otherwise, the oldest active workspace-scoped connection for the provider
 *   that holds a sealed local credential (such as a manual `botToken`).
 */
async function sendingConnection(
  ctx: ActionContext,
  ports: PortRegistry,
  provider: string,
  id?: string,
): Promise<ConnectionRow | null> {
  const broker = ports.get(OAuthBrokerPort);
  const credentialAvailable = broker
    ? or(
        isNotNull(workspaceConnections.encryptedSecrets),
        and(
          eq(workspaceConnections.kind, "oauth2"),
          isNotNull(workspaceConnections.brokerConnectionId),
        ),
      )
    : isNotNull(workspaceConnections.encryptedSecrets);

  const rows = await ctx.tx
    .select()
    .from(workspaceConnections)
    .where(
      and(
        eq(workspaceConnections.organizationId, ctx.organizationId),
        eq(workspaceConnections.provider, provider),
        eq(workspaceConnections.scope, "workspace"),
        eq(workspaceConnections.status, "active"),
        credentialAvailable,
        id ? eq(workspaceConnections.id, id) : undefined,
      ),
    )
    .orderBy(asc(workspaceConnections.createdAt), asc(workspaceConnections.id));

  if (rows.length === 0) return null;
  if (!id && broker) {
    return rows.find((row) => row.kind === "oauth2") ?? rows[0] ?? null;
  }
  return rows[0] ?? null;
}

/**
 * Resolves outbound credentials for one sending connection outside any
 * transaction. OAuth2 connections resolve fresh tokens through
 * `OAuthBrokerPort` when available (using `refreshConnectionToken`'s atomic
 * lease); local-secret connections (such as a manually configured `botToken`)
 * open their sealed secrets directly.
 */
export async function resolveDeliveryCredentials(
  db: Db,
  organizationId: string,
  connectionId: string,
  broker?: OAuthBroker,
): Promise<Record<string, string> | null> {
  const [row] = await db
    .select({
      id: workspaceConnections.id,
      kind: workspaceConnections.kind,
      status: workspaceConnections.status,
    })
    .from(workspaceConnections)
    .where(
      and(
        eq(workspaceConnections.organizationId, organizationId),
        eq(workspaceConnections.id, connectionId),
      ),
    )
    .limit(1);
  if (!row || row.status !== "active") return null;

  if (row.kind === "oauth2" && broker) {
    const token = await refreshConnectionToken({
      db,
      organizationId,
      connectionId: row.id,
      broker,
    });
    return { accessToken: token.accessToken };
  }

  return readConnectionSecrets(db, organizationId, connectionId);
}

const metadataText = (connection: ConnectionRow, key: string) => {
  const value = connection.metadataJson[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
};

/**
 * Who receives an approval alert right now:
 *
 * - the shared destination the sending connection names, if any;
 * - each current member who may resolve approvals under the installation's
 *   role map and has linked an account in the sending connection's team that
 *   no other member also claims.
 */
async function approvalDestinations(
  ctx: ActionContext,
  adapter: NotificationDeliveryAdapter,
  connection: ConnectionRow,
): Promise<Array<{ address: string; recipientId: string | null }>> {
  const destinations = new Map<string, string | null>();
  const shared = Address.safeParse(
    metadataText(connection, APPROVAL_CHANNEL_METADATA_KEY),
  );
  if (shared.success) destinations.set(shared.data, null);
  const teamId = metadataText(connection, "teamId");
  if (teamId) {
    const roles = approverRoles(adapter);
    for (const account of await linkedExternalAccounts(
      ctx.tx,
      ctx.organizationId,
      { provider: adapter.provider, teamId },
    )) {
      const address = Address.safeParse(account.externalUserId);
      if (
        address.success &&
        (roles as readonly string[]).includes(account.role) &&
        !destinations.has(address.data)
      )
        destinations.set(address.data, account.userId);
    }
  }
  return [...destinations].map(([address, recipientId]) => ({
    address,
    recipientId,
  }));
}

/**
 * `workspace.notificationDelivery.*` (ADR 0063): the queue behind the
 * `notifications.delivery` port. Subscribers only enqueue; `runNotificationDeliveryOnce`
 * makes the provider call between ordinary actions, outside any transaction.
 */
export function registerNotificationDeliveryActions(
  actions: ActionRegistry,
  bus: EventBus,
  ports: PortRegistry,
): void {
  async function worker(_input: unknown, ctx: ActionContext) {
    if (
      ctx.actor.kind !== "service" ||
      ctx.actor.id !== NOTIFICATION_DELIVERY_SERVICE
    )
      throw new ActionError("FORBIDDEN", "Notification delivery worker required");
  }
  async function changed(ctx: ActionContext, row: Row) {
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.notificationDelivery.changed",
        aggregateId: row.id,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        occurredAt: new Date().toISOString(),
        payload: {
          id: row.id,
          kind: row.kind,
          subjectId: row.subjectId,
          status: row.status,
          version: row.version,
        },
      },
      { tx: ctx.tx },
    );
  }
  async function set(
    ctx: ActionContext,
    row: Row,
    fields: Partial<Row> & { status: Row["status"] },
  ): Promise<Row> {
    const [updated] = await ctx.tx
      .update(d)
      .set({ ...fields, version: row.version + 1, updatedAt: new Date() })
      .where(and(eq(d.organizationId, ctx.organizationId), eq(d.id, row.id)))
      .returning();
    await changed(ctx, updated!);
    return updated!;
  }
  async function locked(ctx: ActionContext, id: string): Promise<Row | null> {
    const [row] = await ctx.tx
      .select()
      .from(d)
      .where(and(eq(d.organizationId, ctx.organizationId), eq(d.id, id)))
      .for("update");
    return row ?? null;
  }

  async function escalatePendingVetoDeliveryFailureInTx(
    ctx: ActionContext,
    approvalId: string,
    expectedVersion?: number,
  ): Promise<boolean> {
    const [approval] = await ctx.tx
      .select()
      .from(workspaceApprovals)
      .where(
        and(
          eq(workspaceApprovals.organizationId, ctx.organizationId),
          eq(workspaceApprovals.id, approvalId),
        ),
      )
      .for("update");
    if (
      !approval ||
      approval.status !== "pending_veto" ||
      (expectedVersion !== undefined && approval.version !== expectedVersion)
    ) {
      return false;
    }
    const dbNow = await resolveDbNow(ctx.tx);
    if (approval.reservationId) {
      await releaseGrantReservationInTx(
        ctx.tx,
        ctx.organizationId,
        approval.reservationId,
        dbNow,
      );
    }
    const [updated] = await ctx.tx
      .update(workspaceApprovals)
      .set({
        status: "pending",
        vetoExpiresAt: null,
        reservationId: null,
        deliveryEscalationRequired: true,
        version: approval.version + 1,
      })
      .where(
        and(
          eq(workspaceApprovals.organizationId, ctx.organizationId),
          eq(workspaceApprovals.id, approval.id),
          eq(workspaceApprovals.status, "pending_veto"),
        ),
      )
      .returning();
    if (!updated) return false;
    await bus.publish(
      {
        id: randomUUID(),
        type: "workspace.approval.requested",
        aggregateId: updated.id,
        organizationId: ctx.organizationId,
        actor: ctx.actor,
        occurredAt: dbNow.toISOString(),
        payload: {
          approvalId: updated.id,
          agentId: updated.agentId,
          runId: updated.runId,
          action: updated.action,
          riskTier: updated.riskTier,
          requesterKind: updated.requesterKind,
          requesterId: updated.requesterId,
          batchId: updated.batchId ?? null,
          contentVersion: updated.contentVersion ?? 1,
          vetoExpiresAt: null,
        },
      },
      { tx: ctx.tx },
    );
    return true;
  }

  async function maybeEscalateUnconfirmedVetoDeliveriesInTx(
    ctx: ActionContext,
    subjectId: string,
    subjectVersion: number,
  ): Promise<boolean> {
    const activeOrConfirmed = await ctx.tx
      .select({ id: d.id })
      .from(d)
      .where(
        and(
          eq(d.organizationId, ctx.organizationId),
          eq(d.kind, "approval-veto-window"),
          eq(d.subjectId, subjectId),
          eq(d.subjectVersion, subjectVersion),
          inArray(d.status, ["queued", "sending", "sent"]),
        ),
      )
      .limit(1);
    if (activeOrConfirmed.length > 0) return false;
    return escalatePendingVetoDeliveryFailureInTx(
      ctx,
      subjectId,
      subjectVersion,
    );
  }

  /**
   * Whether one delivery should still go out, and with what. Null when the
   * approval was resolved or changed, the adapter or sending connection is
   * gone, or the recipient no longer links that account or may no longer
   * resolve approvals.
   */
  async function deliverable(
    ctx: ActionContext,
    row: Row,
  ): Promise<z.infer<typeof NotificationDeliveryPayload> | null> {
    const adapter = ports.get(NotificationDeliveryPort);
    if (!adapter || adapter.provider !== row.provider) return null;
    const connection = await sendingConnection(
      ctx,
      ports,
      row.provider,
      row.connectionId,
    );
    if (!connection) return null;
    if (row.recipientId === null) {
      if (metadataText(connection, APPROVAL_CHANNEL_METADATA_KEY) !== row.address)
        return null;
    } else {
      const teamId = metadataText(connection, "teamId");
      if (!teamId) return null;
      const member = await resolveLinkedMember(ctx.tx, ctx.organizationId, {
        provider: row.provider,
        teamId,
        userId: row.address,
      });
      if (
        member.status !== "linked" ||
        member.userId !== row.recipientId ||
        !(approverRoles(adapter) as readonly string[]).includes(member.role)
      )
        return null;
    }
    const [approval] = await ctx.tx
      .select()
      .from(workspaceApprovals)
      .where(
        and(
          eq(workspaceApprovals.organizationId, ctx.organizationId),
          eq(workspaceApprovals.id, row.subjectId),
        ),
      );
    if (!approval || approval.version !== row.subjectVersion) return null;
    const statusMatches =
      (row.kind === "approval-requested" && approval.status === "pending") ||
      (row.kind === "approval-veto-window" &&
        approval.status === "pending_veto");
    if (!statusMatches) return null;
    let governanceCategories: z.infer<typeof GovernanceCategory>[] | undefined;
    try {
      const actionDef = actions.get(approval.action);
      const cats = new Set<z.infer<typeof GovernanceCategory>>(
        actionDef.governanceCategories,
      );
      if (actionDef.externalSend) {
        cats.add("external_send");
      }
      if (cats.size > 0) {
        governanceCategories = [...cats];
      }
    } catch {
      governanceCategories = undefined;
    }

    const matchedIds = approval.policyDecision?.matchedExtraCheckIds ?? [];
    const matchedExtraCheckCount =
      approval.policyDecision !== null && approval.policyDecision !== undefined
        ? matchedIds.length
        : undefined;

    let grantSummary:
      | {
          mode: "auto" | "veto_window";
          vetoWindowMinutes?: number | null;
          budgetSummary?: string;
        }
      | undefined;
    const matchedGrantId = approval.policyDecision?.matchedGrantId ?? null;
    if (matchedGrantId !== null) {
      const { content: livePolicy } = await loadApprovalPolicyStrict(
        ctx.tx,
        ctx.organizationId,
      );
      const grant = livePolicy.trustGrants.find(
        (g) => g.id === matchedGrantId,
      );
      if (grant) {
        const effectiveMode: "auto" | "veto_window" =
          approval.policyDecision?.decidingLayer === "trust_grant" &&
          approval.status === "pending_veto"
            ? "veto_window"
            : grant.mode;
        grantSummary = buildNumericGrantSummary(
          grant,
          effectiveMode,
          approval.policyDecision?.vetoWindowMinutes,
        );
      }
    }

    return {
      kind: row.kind,
      provider: row.provider,
      connectionId: connection.id,
      subjectId: row.subjectId,
      address: row.address,
      approval: {
        id: approval.id,
        version: approval.version,
        action: approval.action,
        riskTier: approval.riskTier,
        agentId: approval.agentId,
        reason: approval.reason,
        status: approval.status as "pending" | "pending_veto",
        vetoExpiresAt: approval.vetoExpiresAt?.toISOString() ?? null,
        redraftAttempt: approval.redraftAttempt,
        ...(governanceCategories ? { governanceCategories } : {}),
        ...(matchedExtraCheckCount !== undefined && matchedExtraCheckCount > 0
          ? { matchedExtraCheckCount }
          : {}),
        ...(grantSummary ? { grantSummary } : {}),
        policyDecision: approval.policyDecision
          ? {
              outcome: approval.policyDecision.outcome,
              decidingLayer: approval.policyDecision.decidingLayer,
              requiredApproverRole: approval.policyDecision.requiredApproverRole,
              requireFourEyes: approval.policyDecision.requireFourEyes,
              ...(approval.policyDecision.vetoWindowMinutes !== undefined
                ? { vetoWindowMinutes: approval.policyDecision.vetoWindowMinutes }
                : {}),
              ...(governanceCategories ? { governanceCategories } : {}),
              ...(matchedExtraCheckCount !== undefined
                ? { matchedExtraCheckCount }
                : {}),
              ...(grantSummary ? { grantSummary } : {}),
            }
          : null,
      },
    };
  }

  actions.register("workspace", {
    name: "workspace.notificationDelivery.enqueue",
    description:
      "Delivery worker only: queue one out-of-app alert per current destination for a pending approval. Repeating it queues nothing twice.",
    permission: NOTIFICATION_DELIVER,
    mutation: true,
    riskTier: "admin",
    input: EnqueueNotificationDeliveries,
    output: EnqueueNotificationDeliveriesResult,
    authorize: worker,
    handler: async (input, ctx) => {
      const [approval] = await ctx.tx
        .select({
          status: workspaceApprovals.status,
          version: workspaceApprovals.version,
        })
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, ctx.organizationId),
            eq(workspaceApprovals.id, input.subjectId),
          ),
        );
      const isVetoWindow = input.kind === "approval-veto-window";
      const expectedApprovalStatus = isVetoWindow ? "pending_veto" : "pending";
      if (!approval || approval.status !== expectedApprovalStatus) {
        return { queued: 0 };
      }

      const adapter = ports.get(NotificationDeliveryPort);
      if (!adapter) {
        if (isVetoWindow) {
          await escalatePendingVetoDeliveryFailureInTx(
            ctx,
            input.subjectId,
            approval.version,
          );
        }
        return { queued: 0 };
      }
      const connection = await sendingConnection(ctx, ports, adapter.provider);
      if (!connection) {
        if (isVetoWindow) {
          await escalatePendingVetoDeliveryFailureInTx(
            ctx,
            input.subjectId,
            approval.version,
          );
        }
        return { queued: 0 };
      }
      const destinations = await approvalDestinations(ctx, adapter, connection);
      if (!destinations.length) {
        if (isVetoWindow) {
          await escalatePendingVetoDeliveryFailureInTx(
            ctx,
            input.subjectId,
            approval.version,
          );
        }
        return { queued: 0 };
      }
      const inserted = await ctx.tx
        .insert(d)
        .values(
          destinations.map((destination) => ({
            organizationId: ctx.organizationId,
            id: randomUUID(),
            kind: input.kind,
            provider: adapter.provider,
            connectionId: connection.id,
            subjectId: input.subjectId,
            subjectVersion: approval.version,
            recipientId: destination.recipientId,
            address: destination.address,
          })),
        )
        .onConflictDoNothing()
        .returning();
      for (const row of inserted) await changed(ctx, row);
      return { queued: inserted.length };
    },
  });

  actions.register("workspace", {
    name: "workspace.notificationDelivery.pending",
    description:
      "Delivery worker only: check for queued alerts or expired delivery leases without creating idle receipts.",
    permission: NOTIFICATION_DELIVER,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: z.strictObject({}),
    output: z.boolean(),
    authorize: worker,
    handler: async (_input, ctx) => {
      const [queued] = await ctx.tx
        .select({ id: d.id })
        .from(d)
        .where(
          and(
            eq(d.organizationId, ctx.organizationId),
            eq(d.status, "queued"),
            lte(d.nextAttemptAt, new Date()),
          ),
        )
        .limit(1);
      if (queued) return true;
      const [expired] = await ctx.tx
        .select({ id: d.id })
        .from(d)
        .where(
          and(
            eq(d.organizationId, ctx.organizationId),
            eq(d.status, "sending"),
            lt(d.leaseExpiresAt, new Date()),
          ),
        )
        .limit(1);
      return Boolean(expired);
    },
  });

  actions.register("workspace", {
    name: "workspace.notificationDelivery.claim",
    description:
      "Delivery worker only: claim one queued alert with a durable lease after rechecking that it still applies. Expired leases become uncertain and are never retried.",
    permission: NOTIFICATION_DELIVER,
    mutation: true,
    riskTier: "admin",
    input: z.strictObject({}),
    output: z.strictObject({ claim: NotificationDeliveryClaim.nullable() }),
    authorize: worker,
    handler: async (_input, ctx) => {
      const expired = await ctx.tx
        .select({ id: d.id })
        .from(d)
        .where(
          and(
            eq(d.organizationId, ctx.organizationId),
            eq(d.status, "sending"),
            lt(d.leaseExpiresAt, new Date()),
          ),
        )
        .limit(20);
      for (const candidate of expired) {
        const row = await locked(ctx, candidate.id);
        if (
          !row ||
          row.status !== "sending" ||
          !row.leaseExpiresAt ||
          row.leaseExpiresAt >= new Date()
        )
          continue;
        await set(ctx, row, {
          status: "uncertain",
          leaseToken: null,
          leaseExpiresAt: null,
          error:
            "The worker stopped before recording a result. The alert may have been posted; it is not sent again.",
        });
        if (row.kind === "approval-veto-window") {
          await maybeEscalateUnconfirmedVetoDeliveriesInTx(
            ctx,
            row.subjectId,
            row.subjectVersion,
          );
        }
      }
      const queued = await ctx.tx
        .select({ id: d.id })
        .from(d)
        .where(
          and(
            eq(d.organizationId, ctx.organizationId),
            eq(d.status, "queued"),
            // A rate-limited delivery waits for the provider's retry time.
            lte(d.nextAttemptAt, new Date()),
          ),
        )
        .orderBy(asc(d.createdAt), asc(d.id))
        .limit(20);
      for (const candidate of queued) {
        const row = await locked(ctx, candidate.id);
        if (!row || row.status !== "queued" || row.nextAttemptAt > new Date())
          continue;
        if (!(await deliverable(ctx, row))) {
          await set(ctx, row, {
            status: "cancelled",
            error:
              "Not sent: the request was resolved or changed, or the destination no longer applies.",
          });
          if (row.kind === "approval-veto-window") {
            await maybeEscalateUnconfirmedVetoDeliveriesInTx(
              ctx,
              row.subjectId,
              row.subjectVersion,
            );
          }
          continue;
        }
        const leaseToken = randomUUID();
        const claimed = await set(ctx, row, {
          status: "sending",
          leaseToken,
          leaseExpiresAt: later(LEASE_MS),
        });
        return {
          claim: { id: claimed.id, leaseToken, version: claimed.version },
        };
      }
      return { claim: null };
    },
  });

  actions.register("workspace", {
    name: "workspace.notificationDelivery.authorize",
    description:
      "Delivery worker only: recheck the live lease, the approval, the sending connection and the recipient immediately before the provider call, and return what to send.",
    permission: NOTIFICATION_DELIVER,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: NotificationDeliveryClaim,
    output: NotificationDeliveryPayload.nullable(),
    authorize: worker,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(d)
        .where(
          and(eq(d.organizationId, ctx.organizationId), eq(d.id, input.id)),
        );
      if (
        !row ||
        row.status !== "sending" ||
        row.leaseToken !== input.leaseToken ||
        row.version !== input.version ||
        !row.leaseExpiresAt ||
        row.leaseExpiresAt < later(LEASE_MARGIN_MS)
      )
        return null;
      return deliverable(ctx, row);
    },
  });

  actions.register("workspace", {
    name: "workspace.notificationDelivery.finish",
    description:
      "Delivery worker only: record one claimed alert's outcome: sent with its provider message ID, rejected by the provider, rate limited and queued again a bounded number of times, blocked before the call, or uncertain after a call that could not be confirmed.",
    permission: NOTIFICATION_DELIVER,
    mutation: true,
    riskTier: "admin",
    input: NotificationDeliveryClaim.extend({
      outcome: z.enum([
        "sent",
        "rejected",
        "rate_limited",
        "blocked",
        "uncertain",
      ]),
      messageId: z.string().min(1).max(200).optional(),
      conversationId: z.string().min(1).max(200).optional(),
      code: z.string().max(200).optional(),
      retryAfterSeconds: z.number().finite().nonnegative().optional(),
    }),
    output: z.strictObject({ recorded: z.boolean() }),
    authorize: worker,
    handler: async (input, ctx) => {
      const row = await locked(ctx, input.id);
      if (
        !row ||
        row.status !== "sending" ||
        row.leaseToken !== input.leaseToken ||
        row.version !== input.version
      )
        throw new ActionError(
          "CONFLICT",
          "Notification delivery changed; its outcome was not recorded",
        );
      const lease = { leaseToken: null, leaseExpiresAt: null };
      const code = ProviderCode.safeParse(input.code);
      const suffix = code.success ? ` (${code.data})` : "";
      if (input.outcome === "sent") {
        if (!input.messageId)
          throw new ActionError("INVALID_INPUT", "Provider message ID required");
        await set(ctx, row, {
          ...lease,
          status: "sent",
          messageId: input.messageId,
          conversationId: input.conversationId ?? null,
          sentAt: new Date(),
          error: null,
        });
      } else if (
        input.outcome === "rate_limited" &&
        row.attempts + 1 < MAX_RATE_LIMITED_ATTEMPTS
      ) {
        // The provider did not handle the call, so nothing was posted and
        // trying again cannot post twice. Wait as long as it asked.
        const wait = Math.min(
          MAX_RETRY_AFTER_SECONDS,
          Math.max(1, Math.ceil(input.retryAfterSeconds ?? 1)),
        );
        await set(ctx, row, {
          ...lease,
          status: "queued",
          attempts: row.attempts + 1,
          nextAttemptAt: later(wait * 1000),
          error: "Rate limited by the provider; it will be tried again.",
        });
      } else if (
        input.outcome === "rejected" ||
        input.outcome === "rate_limited"
      ) {
        await set(ctx, row, {
          ...lease,
          status: "failed",
          ...(input.outcome === "rate_limited"
            ? { attempts: row.attempts + 1 }
            : {}),
          error: `Not posted: the provider refused the alert${input.outcome === "rate_limited" ? " (ratelimited)" : suffix}.`,
        });
      } else if (input.outcome === "blocked") {
        await set(ctx, row, {
          ...lease,
          status: "cancelled",
          error:
            "Not sent: the request was resolved or changed, or the destination no longer applies.",
        });
      } else {
        await set(ctx, row, {
          ...lease,
          status: "uncertain",
          error: `Outcome uncertain${suffix}. The alert may have been posted; it is not sent again.`,
        });
      }
      if (
        row.kind === "approval-veto-window" &&
        input.outcome !== "sent" &&
        !(
          input.outcome === "rate_limited" &&
          row.attempts + 1 < MAX_RATE_LIMITED_ATTEMPTS
        )
      ) {
        await maybeEscalateUnconfirmedVetoDeliveriesInTx(
          ctx,
          row.subjectId,
          row.subjectVersion,
        );
      }
      return { recorded: true };
    },
  });

  actions.register("workspace", {
    name: "workspace.notificationDelivery.list",
    description:
      "Owners and editors granted approval access: list out-of-app alert deliveries and their outcomes, newest first, optionally for one approval.",
    permission: APPROVAL_READ,
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    // An operator's delivery log, read in the browser or by API; it is not
    // offered to AI clients as a tool.
    personalAiCallable: false,
    input: ListNotificationDeliveries,
    output: z.array(NotificationDelivery),
    authorize: liveApprover,
    handler: async (input, ctx) => {
      const rows = await ctx.tx
        .select()
        .from(d)
        .where(
          and(
            eq(d.organizationId, ctx.organizationId),
            input.subjectId ? eq(d.subjectId, input.subjectId) : undefined,
            input.status ? eq(d.status, input.status) : undefined,
          ),
        )
        .orderBy(desc(d.createdAt), desc(d.id))
        .limit(input.limit);
      return rows.map(view);
    },
  });
}

/** The principal the delivery subscriber and worker act as. */
export function notificationDeliveryPrincipal(organizationId: string): Principal {
  return {
    organizationId,
    actor: { kind: "service", id: NOTIFICATION_DELIVERY_SERVICE },
    permissions: [NOTIFICATION_DELIVER],
  };
}

/** Errors that carry a short provider code, such as an adapter's failures. */
const coded = z.object({ code: z.string().max(200) });

/**
 * Process at most one queued alert (ADR 0063). Every database step is an
 * ordinary action; the credential is resolved and the provider is called
 * between them, outside any transaction. A call whose outcome cannot be
 * confirmed leaves the delivery `uncertain`; it is never retried here.
 * Returns whether work was done.
 */
export async function runNotificationDeliveryOnce(
  platform: { db: Db; runtime: ActionRuntime; ports: PortRegistry },
  organizationId: string,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  const adapter = platform.ports.get(NotificationDeliveryPort);
  if (!adapter) return false;
  const principal = notificationDeliveryPrincipal(organizationId);
  const call = (name: string, input: unknown) =>
    platform.runtime.execute(name, input, principal, randomUUID());
  if (!(await call("workspace.notificationDelivery.pending", {}))) return false;
  const { claim } = z
    .object({ claim: NotificationDeliveryClaim.nullable() })
    .parse(await call("workspace.notificationDelivery.claim", {}));
  if (!claim) return true;
  const finish = (outcome: Record<string, unknown>) =>
    call("workspace.notificationDelivery.finish", { ...claim, ...outcome });
  const payload = NotificationDeliveryPayload.nullable().parse(
    await call("workspace.notificationDelivery.authorize", claim),
  );
  if (!payload) {
    await finish({ outcome: "blocked" });
    return true;
  }
  let credentials: Record<string, string> | null;
  try {
    credentials = await resolveDeliveryCredentials(
      platform.db,
      organizationId,
      payload.connectionId,
      platform.ports.get(OAuthBrokerPort),
    );
  } catch {
    credentials = null;
  }
  if (!credentials) {
    await finish({ outcome: "blocked" });
    return true;
  }
  let result: Awaited<ReturnType<NotificationDeliveryAdapter["deliver"]>>;
  try {
    result = await adapter.deliver({
      organizationId,
      deliveryId: claim.id,
      credentials,
      address: payload.address,
      kind: payload.kind,
      approval: {
        id: payload.approval.id,
        version: payload.approval.version,
        action: payload.approval.action,
        riskTier: payload.approval.riskTier,
        agentId: payload.approval.agentId,
        reason: payload.approval.reason,
        ...(payload.approval.status !== undefined
          ? { status: payload.approval.status }
          : {}),
        ...(payload.approval.vetoExpiresAt !== undefined
          ? { vetoExpiresAt: payload.approval.vetoExpiresAt }
          : {}),
        ...(payload.approval.redraftAttempt !== undefined
          ? { redraftAttempt: payload.approval.redraftAttempt }
          : {}),
        ...(payload.approval.policyDecision !== undefined
          ? { policyDecision: payload.approval.policyDecision }
          : {}),
        ...(payload.approval.governanceCategories !== undefined
          ? { governanceCategories: payload.approval.governanceCategories }
          : {}),
        ...(payload.approval.matchedExtraCheckCount !== undefined
          ? { matchedExtraCheckCount: payload.approval.matchedExtraCheckCount }
          : {}),
        ...(payload.approval.grantSummary !== undefined
          ? { grantSummary: payload.approval.grantSummary }
          : {}),
      },
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    const code = coded.safeParse(error);
    await finish({
      outcome: "uncertain",
      ...(code.success ? { code: code.data.code } : {}),
    });
    return true;
  }
  const sent = z
    .object({
      status: z.literal("sent"),
      messageId: z.string().min(1).max(200),
      conversationId: z.string().min(1).max(200).optional(),
    })
    .safeParse(result);
  if (sent.success) {
    await finish({
      outcome: "sent",
      messageId: sent.data.messageId,
      ...(sent.data.conversationId
        ? { conversationId: sent.data.conversationId }
        : {}),
    });
  } else if (result?.status === "rejected" && result.code === "ratelimited") {
    // Nothing was posted; the queue decides whether another try is left.
    await finish({
      outcome: "rate_limited",
      ...(typeof result.retryAfterSeconds === "number" &&
      Number.isFinite(result.retryAfterSeconds) &&
      result.retryAfterSeconds >= 0
        ? { retryAfterSeconds: result.retryAfterSeconds }
        : {}),
    });
  } else if (result?.status === "rejected") {
    await finish({ outcome: "rejected", code: String(result.code).slice(0, 200) });
  } else {
    // An answer this worker cannot read proves nothing about what was posted.
    await finish({ outcome: "uncertain", code: "invalid_result" });
  }
  return true;
}
