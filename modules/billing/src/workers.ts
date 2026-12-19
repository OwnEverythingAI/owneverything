import { randomUUID } from "node:crypto";
import { and, asc, eq, isNotNull, isNull, lt, ne, sql } from "drizzle-orm";
import { z } from "zod";
import {
  EmailAddress,
  EmailSendReceipt,
  ExecutionAuthorizationPort,
  OutboundEmail,
  PaymentsProviderPort,
} from "@owneverything/contracts";
import {
  ActionError,
  PreClaimDispatchError,
  coreSchema,
  dispatchOutboundEmail,
  hasEmailOutboundPort,
  isAppEnabled,
  isSendBarrierActive,
  managedAgents,
  touchRecord,
  workspaceRole,
  type ActionContext,
  type ActionRuntime,
  type Db,
  type DbExecutor,
  type PortRegistry,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import {
  BILLING_EMAIL_WORKER,
  BILLING_PAYMENT_LINK_WORKER,
} from "./index.ts";
import { billingInvoices } from "./schema.ts";
import {
  billingConfiguration,
  buildPaymentLinkRequestKey,
  formatMinorUnits,
  laterIso,
  LEASE_MARGIN_MS,
  LEASE_MS,
  loadInvoice,
  nowIso,
  readBillingSettings,
  type BillingEventPublisher,
  type BillingRolePermissions,
  type BillingServerPluginConfig,
  type InvoiceRow,
} from "./store.ts";

const STRIPE_API_VERSION = "2024-06-20";
const PROVIDER_CALL_TIMEOUT_MS = LEASE_MARGIN_MS - 2_000;

export const InvoiceClaim = z.strictObject({
  id: z.uuid(),
  leaseToken: z.uuid(),
  version: z.number().int().positive(),
  kind: z.enum(["create", "deactivate"]).default("create"),
});
export type InvoiceClaim = z.infer<typeof InvoiceClaim>;

const ProviderCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const coded = z.object({ code: z.string().max(200) });

const FinishEmailDelivery = InvoiceClaim.extend({
  outcome: z.enum(["sent", "deferred", "blocked", "rejected", "failed"]),
  receipt: EmailSendReceipt.optional(),
  provider: z.string().min(1).max(60).optional(),
  code: z.string().max(200).optional(),
});

const MAX_BILLING_DEFER_ATTEMPTS = 5;
const MAX_BILLING_DEFER_CACHE = 5000;
const billingDeferCounts = new Map<string, number>();

function bumpBillingDeferCount(key: string): number {
  const next = (billingDeferCounts.get(key) ?? 0) + 1;
  if (!billingDeferCounts.has(key) && billingDeferCounts.size >= MAX_BILLING_DEFER_CACHE) {
    const oldest = billingDeferCounts.keys().next().value;
    if (oldest !== undefined) billingDeferCounts.delete(oldest);
  }
  billingDeferCounts.set(key, next);
  return next;
}

const AuthorizeEmailResult = z.discriminatedUnion("ok", [
  z.strictObject({
    ok: z.literal(true),
    message: OutboundEmail,
    executionAuthorizationId: z.uuid().nullable().optional(),
  }),
  z.strictObject({ ok: z.literal(false), code: z.string().max(64) }),
]);

const AuthorizedPaymentLinkCreate = z.strictObject({
  ok: z.literal(true),
  kind: z.literal("create"),
  invoiceId: z.uuid(),
  invoiceNumber: z.string().min(1).max(64),
  amountMinor: z.number().int().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  description: z.string().min(1).max(300),
  generation: z.number().int().nonnegative(),
  requestKey: z.string().min(1).max(200),
  executionAuthorizationId: z.uuid().nullable().optional(),
});

const AuthorizedPaymentLinkDeactivate = z.strictObject({
  ok: z.literal(true),
  kind: z.literal("deactivate"),
  invoiceId: z.uuid(),
  deactivateId: z.string().min(1).max(200),
});

const AuthorizePaymentLinkResult = z.union([
  AuthorizedPaymentLinkCreate,
  AuthorizedPaymentLinkDeactivate,
  z.strictObject({ ok: z.literal(false), code: z.string().max(64) }),
]);

const FinishPaymentLink = InvoiceClaim.extend({
  outcome: z.enum(["created", "failed", "deactivated", "deactivate_failed"]),
  url: z.url({ protocol: /^https?$/ }).max(2000).optional(),
  providerId: z.string().min(1).max(200).optional(),
  code: z.string().max(200).optional(),
});

const StripePriceResponse = z.object({
  id: z.string().min(1).max(200),
});

const StripePaymentLinkResponse = z.object({
  id: z.string().min(1).max(200),
  url: z.url({ protocol: /^https?$/ }).max(2000),
});

function sanitizeProviderCode(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const parsed = ProviderCode.safeParse(normalized);
  return parsed.success ? parsed.data : fallback;
}

function buildBoundedSignal(externalSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(PROVIDER_CALL_TIMEOUT_MS);
  return externalSignal
    ? AbortSignal.any([externalSignal, timeoutSignal])
    : timeoutSignal;
}

function raceWithSignal<T>(
  fn: () => Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      new StripePaymentLinkError("provider_timeout", "Provider call timed out"),
    );
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(
        new StripePaymentLinkError("provider_timeout", "Provider call timed out"),
      );
    signal.addEventListener("abort", onAbort, { once: true });
    Promise.resolve()
      .then(fn)
      .then(
        (value) => {
          signal.removeEventListener("abort", onAbort);
          resolve(value);
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
  });
}

export async function actorHasBillingAuthority(
  tx: DbExecutor,
  organizationId: string,
  rolePermissions: BillingRolePermissions | undefined,
  actorKind: string | null,
  actorId: string | null,
  requiredPermission: string,
): Promise<boolean> {
  if (!rolePermissions || !actorKind || !actorId) return false;
  if (actorKind === "user") {
    const role = await workspaceRole(tx, organizationId, actorId);
    if (!role) return false;
    return (
      rolePermissions[role].includes(requiredPermission) &&
      rolePermissions[role].includes("billing:read")
    );
  }
  if (actorKind === "agent") {
    const [agent] = await tx
      .select({
        enabled: managedAgents.enabled,
        ownerUserId: managedAgents.ownerUserId,
      })
      .from(managedAgents)
      .where(
        and(
          eq(managedAgents.organizationId, organizationId),
          eq(managedAgents.agentId, actorId),
        ),
      )
      .limit(1);
    if (!agent || !agent.enabled) return false;
    const ownerRole = await workspaceRole(tx, organizationId, agent.ownerUserId);
    if (!ownerRole) return false;
    return (
      rolePermissions[ownerRole].includes(requiredPermission) &&
      rolePermissions[ownerRole].includes("billing:read")
    );
  }
  return false;
}

export function buildInvoiceEmailBody(
  invoice: InvoiceRow,
  options?: { pendingPaymentLinkNote?: boolean },
): string {
  const lines = [
    `Invoice ${invoice.invoiceNumber}`,
    `Status: ${invoice.status}`,
    `Issue date: ${invoice.issueDate}`,
    `Due date: ${invoice.dueDate}`,
    `Total: ${formatMinorUnits(invoice.totalMinor, invoice.currency)}`,
    `Balance due: ${formatMinorUnits(invoice.balanceDueMinor, invoice.currency)}`,
  ];
  if (invoice.paymentLinkUrl) {
    lines.push(`Pay online: ${invoice.paymentLinkUrl}`);
  } else if (options?.pendingPaymentLinkNote) {
    lines.push("Pay online: (generated payment link will be included on send)");
  }
  if (invoice.note) {
    lines.push("", invoice.note);
  }
  return lines.join("\n").slice(0, 20000);
}

export function installBillingWorkerActions(
  {
    actions,
    ports,
  }: Pick<Parameters<ServerPlugin["install"]>[0], "actions" | "ports">,
  config: BillingServerPluginConfig,
  publish: BillingEventPublisher,
) {
  const rolePermissions = config.rolePermissions;

  async function requireEmailWorker(_: unknown, ctx: ActionContext) {
    if (ctx.actor.kind !== "service" || ctx.actor.id !== BILLING_EMAIL_WORKER) {
      throw new ActionError("FORBIDDEN", "Billing email worker required");
    }
  }

  async function requirePaymentLinkWorker(_: unknown, ctx: ActionContext) {
    if (
      ctx.actor.kind !== "service" ||
      ctx.actor.id !== BILLING_PAYMENT_LINK_WORKER
    ) {
      throw new ActionError("FORBIDDEN", "Billing payment link worker required");
    }
  }

  async function verifyInvoiceAuthorizationInExecutor(
    tx: DbExecutor,
    organizationId: string,
    invoice: InvoiceRow,
    settings: Awaited<ReturnType<typeof billingConfiguration>>,
    options: {
      checkRecipient: boolean;
      lane: "email" | "payment_link";
      expectedActions?: readonly string[];
    },
  ): Promise<{ ok: true } | { ok: false; code: string }> {
    const execAuthId =
      options.lane === "payment_link"
        ? invoice.paymentLinkExecutionAuthorizationId
        : invoice.executionAuthorizationId;
    if (!execAuthId) {
      return { ok: true };
    }
    const authPort = ports.get(ExecutionAuthorizationPort);
    if (!authPort) {
      return { ok: false, code: "authorization_port_unavailable" };
    }
    const expectedActions = options.expectedActions ?? ["billing.invoice.send"];
    const authRes = await authPort.verifyInTx(tx, {
      organizationId,
      executionAuthorizationId: execAuthId,
      expectedActions,
      expectedTargetRecordRef: {
        module: "billing",
        type: "invoice",
        id: invoice.id,
      },
      requireUnpausedGrant: true,
    });
    if (!authRes.ok) {
      return {
        ok: false,
        code: authRes.policyRevoked ? "policy_revoked" : "authorization_revoked",
      };
    }
    if (authRes.factsJson != null) {
      const isCreatePaymentLink =
        expectedActions.includes("billing.invoice.createPaymentLink") &&
        authRes.factsJson["externalSend"] !== true;
      const expectedAmount = isCreatePaymentLink
        ? invoice.balanceDueMinor
        : invoice.totalMinor;
      const authAmount = authRes.factsJson["amountMinor"];
      if (authAmount !== undefined && Number(authAmount) !== expectedAmount) {
        return { ok: false, code: "authorization_mismatch" };
      }
      const authCurrency = authRes.factsJson["currency"];
      if (authCurrency !== undefined && String(authCurrency) !== invoice.currency) {
        return { ok: false, code: "authorization_mismatch" };
      }
      if (options.checkRecipient) {
        const authRecipient = authRes.factsJson["recipientEmail"];
        if (
          authRecipient != null &&
          (invoice.recipientEmail ?? "").trim().toLowerCase() !==
            String(authRecipient).trim().toLowerCase()
        ) {
          return { ok: false, code: "authorization_mismatch" };
        }
        const authSender = authRes.factsJson["senderId"];
        if (
          authSender != null &&
          (settings.emailFromAddress ?? null) !== String(authSender)
        ) {
          return { ok: false, code: "authorization_mismatch" };
        }
      }
    }
    return { ok: true };
  }

  async function emailSendable(
    invoice: InvoiceRow,
    ctx: ActionContext,
    options?: { readOnly?: boolean },
  ) {
    if (!(await isAppEnabled(ctx.tx, ctx.organizationId, "billing"))) {
      return { ok: false as const, code: "app_disabled" };
    }
    if (invoice.status !== "sent" && invoice.status !== "partially_paid") {
      return { ok: false as const, code: "invalid_status" };
    }
    if (invoice.paymentLinkStatus === "failed") {
      return { ok: false as const, code: "payment_link_failed" };
    }
    if (!invoice.recipientEmail) {
      return { ok: false as const, code: "missing_recipient" };
    }
    const authorized = await actorHasBillingAuthority(
      ctx.tx,
      ctx.organizationId,
      rolePermissions,
      invoice.emailAttemptedByActorKind,
      invoice.emailAttemptedByActorId,
      "billing:send",
    );
    if (!authorized) {
      return { ok: false as const, code: "unauthorized" };
    }
    const settings = await billingConfiguration(ctx.tx, ctx.organizationId);
    const validSender =
      settings.emailFromAddress !== null &&
      EmailAddress.safeParse(settings.emailFromAddress).success;
    if (!validSender || !settings.hasEmailApiKey) {
      return { ok: false as const, code: "sender_not_configured" };
    }
    if (!options?.readOnly) {
      const authCheck = await verifyInvoiceAuthorizationInExecutor(
        ctx.tx,
        ctx.organizationId,
        invoice,
        settings,
        { checkRecipient: true, lane: "email" },
      );
      if (!authCheck.ok) {
        return authCheck;
      }
    }
    return { ok: true as const, from: settings.emailFromAddress! };
  }

  async function paymentLinkEligible(
    invoice: InvoiceRow,
    ctx: ActionContext,
    options?: { readOnly?: boolean },
  ) {
    if (!(await isAppEnabled(ctx.tx, ctx.organizationId, "billing"))) {
      return { ok: false as const, code: "app_disabled" };
    }
    if (
      (invoice.status !== "sent" && invoice.status !== "partially_paid") ||
      invoice.balanceDueMinor <= 0 ||
      invoice.paymentLinkStatus === "created"
    ) {
      return { ok: false as const, code: "invalid_status" };
    }
    const authorized = await actorHasBillingAuthority(
      ctx.tx,
      ctx.organizationId,
      rolePermissions,
      invoice.paymentLinkAttemptedByActorKind,
      invoice.paymentLinkAttemptedByActorId,
      "billing:send",
    );
    if (!authorized) {
      return { ok: false as const, code: "unauthorized" };
    }
    if (!options?.readOnly) {
      const settings = await billingConfiguration(ctx.tx, ctx.organizationId);
      const authCheck = await verifyInvoiceAuthorizationInExecutor(
        ctx.tx,
        ctx.organizationId,
        invoice,
        settings,
        {
          checkRecipient: false,
          lane: "payment_link",
          expectedActions: [
            "billing.invoice.send",
            "billing.invoice.createPaymentLink",
          ],
        },
      );
      if (!authCheck.ok) {
        return authCheck;
      }
    }
    return { ok: true as const };
  }

  actions.register("billing", {
    name: "billing.email.pending",
    description: "Check for queued invoice emails or expired send leases.",
    permission: "billing:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: z.strictObject({}),
    output: z.boolean(),
    authorize: requireEmailWorker,
    handler: async (_, ctx) => {
      if (!(await isSendBarrierActive(ctx.tx, ctx.organizationId))) {
        const [queued] = await ctx.tx
          .select({ id: billingInvoices.id })
          .from(billingInvoices)
          .where(
            and(
              eq(billingInvoices.organizationId, ctx.organizationId),
              eq(billingInvoices.emailStatus, "queued"),
              ne(billingInvoices.paymentLinkStatus, "queued"),
            ),
          )
          .limit(1);
        if (queued) return true;
      }
      const [expired] = await ctx.tx
        .select({ id: billingInvoices.id })
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            eq(billingInvoices.emailStatus, "sending"),
            lt(billingInvoices.emailLeaseExpiresAt, nowIso()),
          ),
        )
        .limit(1);
      return Boolean(expired);
    },
  });

  actions.register("billing", {
    name: "billing.email.claim",
    description:
      "Claim one queued invoice email with a durable lease after rechecking authority.",
    permission: "billing:mail",
    mutation: true,
    riskTier: "admin",
    input: z.strictObject({}),
    output: z.strictObject({ claim: InvoiceClaim.nullable() }),
    authorize: requireEmailWorker,
    handler: async (_, ctx) => {
      const now = nowIso();
      const expired = await ctx.tx
        .select()
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            eq(billingInvoices.emailStatus, "sending"),
            lt(billingInvoices.emailLeaseExpiresAt, now),
          ),
        )
        .limit(20);
      for (const candidate of expired) {
        const row = await loadInvoice(ctx, candidate.id, true);
        if (
          row.emailStatus !== "sending" ||
          !row.emailLeaseExpiresAt ||
          row.emailLeaseExpiresAt >= now
        ) {
          continue;
        }
        touchRecord(ctx, { module: "billing", type: "invoice", id: row.id });
        await ctx.tx
          .update(billingInvoices)
          .set({
            emailStatus: "failed",
            emailLeaseToken: null,
            emailLeaseExpiresAt: null,
            emailErrorCode: "lease_expired_ambiguous",
            version: row.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(billingInvoices.organizationId, ctx.organizationId),
              eq(billingInvoices.id, row.id),
              eq(billingInvoices.version, row.version),
            ),
          );
      }

      if (await isSendBarrierActive(ctx.tx, ctx.organizationId)) {
        return { claim: null };
      }

      const queued = await ctx.tx
        .select()
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            eq(billingInvoices.emailStatus, "queued"),
            ne(billingInvoices.paymentLinkStatus, "queued"),
          ),
        )
        .orderBy(asc(billingInvoices.updatedAt), asc(billingInvoices.id))
        .limit(20);

      for (const candidate of queued) {
        const row = await loadInvoice(ctx, candidate.id, true);
        if (row.emailStatus !== "queued" || row.paymentLinkStatus === "queued") {
          continue;
        }
        touchRecord(ctx, { module: "billing", type: "invoice", id: row.id });
        const check = await emailSendable(row, ctx);
        if (!check.ok) {
          await ctx.tx
            .update(billingInvoices)
            .set({
              emailStatus: "blocked",
              emailLeaseToken: null,
              emailLeaseExpiresAt: null,
              emailErrorCode: check.code,
              version: row.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                eq(billingInvoices.id, row.id),
                eq(billingInvoices.version, row.version),
              ),
            );
          continue;
        }
        const leaseToken = randomUUID();
        const [claimed] = await ctx.tx
          .update(billingInvoices)
          .set({
            emailStatus: "sending",
            emailLeaseToken: leaseToken,
            emailLeaseExpiresAt: laterIso(LEASE_MS),
            emailErrorCode: null,
            version: row.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(billingInvoices.organizationId, ctx.organizationId),
              eq(billingInvoices.id, row.id),
              eq(billingInvoices.version, row.version),
            ),
          )
          .returning();
        if (!claimed) continue;
        return {
          claim: {
            id: claimed.id,
            leaseToken,
            version: claimed.version,
            kind: "create" as const,
          },
        };
      }
      return { claim: null };
    },
  });

  actions.register("billing", {
    name: "billing.email.authorize",
    description:
      "Recheck live lease, app config, and sender authority before calling the email port.",
    permission: "billing:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: InvoiceClaim,
    output: AuthorizeEmailResult,
    authorize: requireEmailWorker,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            eq(billingInvoices.id, input.id),
          ),
        )
        .limit(1);
      if (
        !row ||
        row.emailStatus !== "sending" ||
        row.emailLeaseToken !== input.leaseToken ||
        !row.emailLeaseExpiresAt ||
        row.emailLeaseExpiresAt < laterIso(LEASE_MARGIN_MS)
      ) {
        return { ok: false as const, code: "lease_invalid" };
      }
      const check = await emailSendable(row, ctx, { readOnly: true });
      if (!check.ok) {
        return { ok: false as const, code: check.code };
      }
      if (!row.recipientEmail) {
        return { ok: false as const, code: "missing_recipient" };
      }
      const parsed = OutboundEmail.safeParse({
        from: check.from,
        to: row.recipientEmail,
        subject: `Invoice ${row.invoiceNumber}`,
        text: buildInvoiceEmailBody(row),
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `billing-invoice-${row.id}-v${row.version}`,
      });
      if (!parsed.success) {
        return { ok: false as const, code: "invalid_message" };
      }
      return {
        ok: true as const,
        message: parsed.data,
        executionAuthorizationId: row.executionAuthorizationId ?? null,
      };
    },
  });

  actions.register("billing", {
    name: "billing.email.finish",
    description: "Record the outcome of a claimed invoice email delivery.",
    permission: "billing:mail",
    mutation: true,
    riskTier: "admin",
    input: FinishEmailDelivery,
    output: z.strictObject({ recorded: z.boolean() }),
    authorize: requireEmailWorker,
    handler: async (input, ctx) => {
      const row = await loadInvoice(ctx, input.id, true);
      if (
        row.emailStatus !== "sending" ||
        row.emailLeaseToken !== input.leaseToken
      ) {
        throw new ActionError(
          "CONFLICT",
          "Invoice email lease changed before completion",
        );
      }
      touchRecord(ctx, { module: "billing", type: "invoice", id: row.id });
      const now = nowIso();
      if (input.outcome === "sent") {
        if (!input.receipt) {
          throw new ActionError("INVALID_INPUT", "Provider receipt required");
        }
        await ctx.tx
          .update(billingInvoices)
          .set({
            emailStatus: "sent",
            emailMessageId: input.receipt.providerMessageId,
            emailProvider: input.provider ?? null,
            emailLeaseToken: null,
            emailLeaseExpiresAt: null,
            emailErrorCode: null,
            version: row.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(billingInvoices.organizationId, ctx.organizationId),
              eq(billingInvoices.id, row.id),
              eq(billingInvoices.version, row.version),
            ),
          );
      } else if (input.outcome === "deferred") {
        const code = sanitizeProviderCode(input.code, "deferred");
        await ctx.tx
          .update(billingInvoices)
          .set({
            emailStatus: "queued",
            emailLeaseToken: null,
            emailLeaseExpiresAt: null,
            emailErrorCode: code,
            version: row.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(billingInvoices.organizationId, ctx.organizationId),
              eq(billingInvoices.id, row.id),
              eq(billingInvoices.version, row.version),
            ),
          );
      } else {
        const nextStatus =
          input.outcome === "blocked"
            ? "blocked"
            : input.outcome === "rejected"
              ? "rejected"
              : "failed";
        const code = sanitizeProviderCode(input.code, nextStatus);
        await ctx.tx
          .update(billingInvoices)
          .set({
            emailStatus: nextStatus,
            emailLeaseToken: null,
            emailLeaseExpiresAt: null,
            emailErrorCode: code,
            version: row.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(billingInvoices.organizationId, ctx.organizationId),
              eq(billingInvoices.id, row.id),
              eq(billingInvoices.version, row.version),
            ),
          );
      }
      return { recorded: true };
    },
  });

  actions.register("billing", {
    name: "billing.paymentLink.pending",
    description:
      "Check for queued invoice payment links, pending deactivations, or expired link leases.",
    permission: "billing:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: z.strictObject({}),
    output: z.boolean(),
    authorize: requirePaymentLinkWorker,
    handler: async (_, ctx) => {
      const [deactivatePending] = await ctx.tx
        .select({ id: billingInvoices.id })
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            isNotNull(billingInvoices.paymentLinkDeactivateId),
            isNull(billingInvoices.paymentLinkLeaseToken),
          ),
        )
        .limit(1);
      if (deactivatePending) return true;
      const [queued] = await ctx.tx
        .select({ id: billingInvoices.id })
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            eq(billingInvoices.paymentLinkStatus, "queued"),
            isNull(billingInvoices.paymentLinkLeaseToken),
          ),
        )
        .limit(1);
      if (queued) return true;
      const [expired] = await ctx.tx
        .select({ id: billingInvoices.id })
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            isNotNull(billingInvoices.paymentLinkLeaseToken),
            lt(billingInvoices.paymentLinkLeaseExpiresAt, nowIso()),
          ),
        )
        .limit(1);
      return Boolean(expired);
    },
  });

  actions.register("billing", {
    name: "billing.paymentLink.claim",
    description:
      "Claim one queued payment link creation or deactivation with a durable lease.",
    permission: "billing:mail",
    mutation: true,
    riskTier: "admin",
    input: z.strictObject({}),
    output: z.strictObject({ claim: InvoiceClaim.nullable() }),
    authorize: requirePaymentLinkWorker,
    handler: async (_, ctx) => {
      const now = nowIso();
      const expired = await ctx.tx
        .select()
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            isNotNull(billingInvoices.paymentLinkLeaseToken),
            lt(billingInvoices.paymentLinkLeaseExpiresAt, now),
          ),
        )
        .limit(20);
      for (const candidate of expired) {
        const row = await loadInvoice(ctx, candidate.id, true);
        if (
          !row.paymentLinkLeaseToken ||
          !row.paymentLinkLeaseExpiresAt ||
          row.paymentLinkLeaseExpiresAt >= now
        ) {
          continue;
        }
        touchRecord(ctx, { module: "billing", type: "invoice", id: row.id });
        if (row.paymentLinkDeactivateId !== null) {
          await ctx.tx
            .update(billingInvoices)
            .set({
              paymentLinkLeaseToken: null,
              paymentLinkLeaseExpiresAt: null,
              version: row.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                eq(billingInvoices.id, row.id),
                eq(billingInvoices.version, row.version),
              ),
            );
        } else if (row.paymentLinkStatus === "queued") {
          await ctx.tx
            .update(billingInvoices)
            .set({
              paymentLinkStatus: "failed",
              paymentLinkLeaseToken: null,
              paymentLinkLeaseExpiresAt: null,
              paymentLinkErrorCode: "lease_expired",
              ...(row.emailStatus === "queued"
                ? {
                    emailStatus: "blocked" as const,
                    emailErrorCode: "payment_link_failed",
                  }
                : {}),
              version: row.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                eq(billingInvoices.id, row.id),
                eq(billingInvoices.version, row.version),
              ),
            );
        }
      }

      const toDeactivate = await ctx.tx
        .select()
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            isNotNull(billingInvoices.paymentLinkDeactivateId),
            isNull(billingInvoices.paymentLinkLeaseToken),
          ),
        )
        .orderBy(asc(billingInvoices.updatedAt), asc(billingInvoices.id))
        .limit(20);

      for (const candidate of toDeactivate) {
        const row = await loadInvoice(ctx, candidate.id, true);
        if (!row.paymentLinkDeactivateId || row.paymentLinkLeaseToken) {
          continue;
        }
        touchRecord(ctx, { module: "billing", type: "invoice", id: row.id });
        const leaseToken = randomUUID();
        const [claimed] = await ctx.tx
          .update(billingInvoices)
          .set({
            paymentLinkLeaseToken: leaseToken,
            paymentLinkLeaseExpiresAt: laterIso(LEASE_MS),
            version: row.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(billingInvoices.organizationId, ctx.organizationId),
              eq(billingInvoices.id, row.id),
              eq(billingInvoices.version, row.version),
            ),
          )
          .returning();
        if (!claimed) continue;
        return {
          claim: {
            id: claimed.id,
            leaseToken,
            version: claimed.version,
            kind: "deactivate" as const,
          },
        };
      }

      const queued = await ctx.tx
        .select()
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            eq(billingInvoices.paymentLinkStatus, "queued"),
            isNull(billingInvoices.paymentLinkLeaseToken),
          ),
        )
        .orderBy(asc(billingInvoices.updatedAt), asc(billingInvoices.id))
        .limit(20);

      for (const candidate of queued) {
        const row = await loadInvoice(ctx, candidate.id, true);
        if (row.paymentLinkStatus !== "queued" || row.paymentLinkLeaseToken) {
          continue;
        }
        touchRecord(ctx, { module: "billing", type: "invoice", id: row.id });
        const check = await paymentLinkEligible(row, ctx);
        if (!check.ok) {
          await ctx.tx
            .update(billingInvoices)
            .set({
              paymentLinkStatus: "failed",
              paymentLinkLeaseToken: null,
              paymentLinkLeaseExpiresAt: null,
              paymentLinkErrorCode: check.code,
              ...(row.emailStatus === "queued"
                ? {
                    emailStatus: "blocked" as const,
                    emailErrorCode: "payment_link_failed",
                  }
                : {}),
              version: row.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                eq(billingInvoices.id, row.id),
                eq(billingInvoices.version, row.version),
              ),
            );
          continue;
        }
        const leaseToken = randomUUID();
        const [claimed] = await ctx.tx
          .update(billingInvoices)
          .set({
            paymentLinkLeaseToken: leaseToken,
            paymentLinkLeaseExpiresAt: laterIso(LEASE_MS),
            paymentLinkErrorCode: null,
            version: row.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(billingInvoices.organizationId, ctx.organizationId),
              eq(billingInvoices.id, row.id),
              eq(billingInvoices.version, row.version),
            ),
          )
          .returning();
        if (!claimed) continue;
        return {
          claim: {
            id: claimed.id,
            leaseToken,
            version: claimed.version,
            kind: "create" as const,
          },
        };
      }
      return { claim: null };
    },
  });

  actions.register("billing", {
    name: "billing.paymentLink.authorize",
    description:
      "Recheck lease and authority immediately before creating or deactivating a payment link.",
    permission: "billing:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: InvoiceClaim,
    output: AuthorizePaymentLinkResult,
    authorize: requirePaymentLinkWorker,
    handler: async (input, ctx) => {
      const [row] = await ctx.tx
        .select()
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            eq(billingInvoices.id, input.id),
          ),
        )
        .limit(1);
      if (
        !row ||
        row.paymentLinkLeaseToken !== input.leaseToken ||
        !row.paymentLinkLeaseExpiresAt ||
        row.paymentLinkLeaseExpiresAt < laterIso(LEASE_MARGIN_MS)
      ) {
        return { ok: false as const, code: "lease_invalid" };
      }

      if (input.kind === "deactivate") {
        if (!row.paymentLinkDeactivateId) {
          return { ok: false as const, code: "nothing_to_deactivate" };
        }
        return {
          ok: true as const,
          kind: "deactivate" as const,
          invoiceId: row.id,
          deactivateId: row.paymentLinkDeactivateId,
        };
      }

      if (row.paymentLinkStatus !== "queued") {
        return { ok: false as const, code: "invalid_status" };
      }
      const check = await paymentLinkEligible(row, ctx, { readOnly: true });
      if (!check.ok) {
        return { ok: false as const, code: check.code };
      }
      const parsed = AuthorizedPaymentLinkCreate.safeParse({
        ok: true,
        kind: "create",
        invoiceId: row.id,
        invoiceNumber: row.invoiceNumber,
        amountMinor: row.balanceDueMinor,
        currency: row.currency,
        description: `Invoice ${row.invoiceNumber}`,
        generation: row.paymentLinkGeneration,
        requestKey:
          row.paymentLinkRequestKey ??
          buildPaymentLinkRequestKey(
            ctx.organizationId,
            row.id,
            row.balanceDueMinor,
            row.currency,
            row.paymentLinkGeneration,
          ),
        executionAuthorizationId:
          row.paymentLinkExecutionAuthorizationId ?? null,
      });
      if (!parsed.success) {
        return { ok: false as const, code: "invalid_request" };
      }
      return parsed.data;
    },
  });

  actions.register("billing", {
    name: "billing.paymentLink.finish",
    description:
      "Record the outcome of a claimed payment link creation or deactivation.",
    permission: "billing:mail",
    mutation: true,
    riskTier: "admin",
    input: FinishPaymentLink,
    output: z.strictObject({ recorded: z.boolean(), emailQueued: z.boolean() }),
    authorize: requirePaymentLinkWorker,
    handler: async (input, ctx) => {
      const row = await loadInvoice(ctx, input.id, true);
      if (row.paymentLinkLeaseToken !== input.leaseToken) {
        throw new ActionError(
          "CONFLICT",
          "Invoice payment link lease changed before completion",
        );
      }
      if (
        (input.outcome === "created" || input.outcome === "failed") &&
        row.paymentLinkStatus !== "queued"
      ) {
        throw new ActionError(
          "CONFLICT",
          "Invoice payment link status changed before completion",
        );
      }
      if (
        (input.outcome === "deactivated" ||
          input.outcome === "deactivate_failed") &&
        !row.paymentLinkDeactivateId
      ) {
        throw new ActionError(
          "CONFLICT",
          "Invoice payment link deactivation target missing",
        );
      }

      touchRecord(ctx, { module: "billing", type: "invoice", id: row.id });
      const now = nowIso();
      if (input.outcome === "deactivated" || input.outcome === "deactivate_failed") {
        const code =
          input.outcome === "deactivate_failed"
            ? sanitizeProviderCode(input.code, "deactivate_failed")
            : row.paymentLinkErrorCode;
        await ctx.tx
          .update(billingInvoices)
          .set({
            paymentLinkDeactivateId: null,
            paymentLinkLeaseToken: null,
            paymentLinkLeaseExpiresAt: null,
            paymentLinkErrorCode: code,
            version: row.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(billingInvoices.organizationId, ctx.organizationId),
              eq(billingInvoices.id, row.id),
              eq(billingInvoices.version, row.version),
            ),
          );
        return { recorded: true, emailQueued: false };
      }

      if (input.outcome === "created") {
        if (!input.url || !input.providerId) {
          throw new ActionError(
            "INVALID_INPUT",
            "Payment link URL and provider ID required",
          );
        }
        const [updated] = await ctx.tx
          .update(billingInvoices)
          .set({
            paymentLinkStatus: "created",
            paymentLinkUrl: input.url,
            paymentLinkProviderId: input.providerId,
            paymentLinkLeaseToken: null,
            paymentLinkLeaseExpiresAt: null,
            paymentLinkErrorCode: null,
            version: row.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(billingInvoices.organizationId, ctx.organizationId),
              eq(billingInvoices.id, row.id),
              eq(billingInvoices.version, row.version),
            ),
          )
          .returning();
        await publish(
          "billing.paymentLink.ready",
          row.id,
          {
            invoiceId: row.id,
            invoiceNumber: row.invoiceNumber,
            paymentLinkStatus: "created",
            version: updated!.version,
          },
          ctx,
        );
      } else {
        const code = sanitizeProviderCode(input.code, "failed");
        await ctx.tx
          .update(billingInvoices)
          .set({
            paymentLinkStatus: "failed",
            paymentLinkLeaseToken: null,
            paymentLinkLeaseExpiresAt: null,
            paymentLinkErrorCode: code,
            ...(row.emailStatus === "queued"
              ? {
                  emailStatus: "blocked" as const,
                  emailErrorCode: "payment_link_failed",
                }
              : {}),
            version: row.version + 1,
            updatedAt: now,
          })
          .where(
            and(
              eq(billingInvoices.organizationId, ctx.organizationId),
              eq(billingInvoices.id, row.id),
              eq(billingInvoices.version, row.version),
            ),
          );
      }
      return {
        recorded: true,
        emailQueued: input.outcome === "created" && row.emailStatus === "queued",
      };
    },
  });
}

export async function runBillingEmailOnce(
  platform: {
    runtime: Pick<ActionRuntime, "execute">;
    db: Db;
    ports: PortRegistry;
  },
  organizationId: string,
  options: { signal?: AbortSignal } = {},
): Promise<boolean> {
  if (!hasEmailOutboundPort(platform.ports)) return false;
  const principal: Principal = {
    organizationId,
    actor: { kind: "service", id: BILLING_EMAIL_WORKER },
    permissions: ["billing:mail"],
  };
  const call = (name: string, input: unknown) =>
    platform.runtime.execute(name, input, principal, randomUUID());
  if (!(await call("billing.email.pending", {}))) return false;
  const { claim } = z
    .object({ claim: InvoiceClaim.nullable() })
    .parse(await call("billing.email.claim", {}));
  if (!claim) return true;

  // Let transient DB errors propagate instead of marking email terminally blocked.
  const settings = await readBillingSettings(platform.db, organizationId);
  const auth = AuthorizeEmailResult.parse(
    await call("billing.email.authorize", claim),
  );

  if (!auth.ok) {
    await call("billing.email.finish", {
      ...claim,
      outcome: "blocked",
      code: auth.code,
    });
    return true;
  }
  if (!settings.emailApiKey) {
    await call("billing.email.finish", {
      ...claim,
      outcome: "blocked",
      code: "sender_not_configured",
    });
    return true;
  }

  const sendSignal = buildBoundedSignal(options.signal);
  const deferKey = `${organizationId}:${claim.id}`;
  let outcome: Awaited<ReturnType<typeof dispatchOutboundEmail>>;
  try {
    let billingSenderId: string | undefined;
    try {
      const normalizedFrom = auth.message.from.trim().toLowerCase();
      const [matchedSender] = await platform.db
        .select({ id: coreSchema.emailSenders.id })
        .from(coreSchema.emailSenders)
        .where(
          and(
            eq(coreSchema.emailSenders.organizationId, organizationId),
            eq(coreSchema.emailSenders.mailLane, "transactional"),
            sql`lower(${coreSchema.emailSenders.fromAddress}) = ${normalizedFrom}`,
          ),
        )
        .orderBy(
          sql`case when ${coreSchema.emailSenders.senderKey} = 'billing:default' and ${coreSchema.emailSenders.status} = 'active' then 0 when ${coreSchema.emailSenders.module} = 'billing' and ${coreSchema.emailSenders.status} = 'active' then 1 when ${coreSchema.emailSenders.status} = 'active' then 2 when ${coreSchema.emailSenders.senderKey} = 'billing:default' then 3 else 4 end`,
        )
        .limit(1);
      billingSenderId = matchedSender?.id;
    } catch (lookupError) {
      throw new PreClaimDispatchError(
        lookupError instanceof Error
          ? lookupError.message
          : "Pre-claim billing sender lookup failed",
      );
    }

    outcome = await dispatchOutboundEmail({
      db: platform.db,
      ports: platform.ports,
      organizationId,
      sourceModule: "billing",
      sourceRecordId: claim.id,
      mailLaneHint: "transactional",
      ...(auth.executionAuthorizationId
        ? {
            executionAuthorizationId: auth.executionAuthorizationId,
            expectedAction: "billing.invoice.send",
            expectedTargetRecordRef: {
              module: "billing",
              type: "invoice",
              id: claim.id,
            },
          }
        : {}),
      beforeClaimCheck: async (tx) => {
        const [lockedInv] = await tx
          .select()
          .from(billingInvoices)
          .where(
            and(
              eq(billingInvoices.organizationId, organizationId),
              eq(billingInvoices.id, claim.id),
            ),
          )
          .limit(1)
          .for("share");
        if (
          !lockedInv ||
          lockedInv.emailStatus !== "sending" ||
          lockedInv.emailLeaseToken !== claim.leaseToken
        ) {
          return { ok: false, reason: "lease_invalid" };
        }
        if (
          (lockedInv.executionAuthorizationId ?? null) !==
          (auth.executionAuthorizationId ?? null)
        ) {
          return { ok: false, reason: "authorization_mismatch" };
        }
        if (lockedInv.executionAuthorizationId) {
          const authPort = platform.ports.get(ExecutionAuthorizationPort);
          if (!authPort) {
            return { ok: false, reason: "authorization_port_unavailable" };
          }
          const authRes = await authPort.verifyInTx(tx, {
            organizationId,
            executionAuthorizationId: lockedInv.executionAuthorizationId,
            action: "billing.invoice.send",
            expectedTargetRecordRef: {
              module: "billing",
              type: "invoice",
              id: lockedInv.id,
            },
            requireUnpausedGrant: true,
          });
          if (!authRes.ok) {
            return {
              ok: false,
              reason: authRes.policyRevoked
                ? "policy_revoked"
                : "authorization_revoked",
            };
          }
          if (authRes.factsJson != null) {
            const authAmount = authRes.factsJson["amountMinor"];
            if (
              authAmount !== undefined &&
              Number(authAmount) !== lockedInv.totalMinor
            ) {
              return { ok: false, reason: "authorization_mismatch" };
            }
            const authCurrency = authRes.factsJson["currency"];
            if (
              authCurrency !== undefined &&
              String(authCurrency) !== lockedInv.currency
            ) {
              return { ok: false, reason: "authorization_mismatch" };
            }
            const authRecipient = authRes.factsJson["recipientEmail"];
            if (
              authRecipient != null &&
              (lockedInv.recipientEmail ?? "").trim().toLowerCase() !==
                String(authRecipient).trim().toLowerCase()
            ) {
              return { ok: false, reason: "authorization_mismatch" };
            }
            const authSender = authRes.factsJson["senderId"];
            if (authSender != null) {
              const liveSettings = await billingConfiguration(tx, organizationId);
              if (
                (liveSettings.emailFromAddress ?? null) !== String(authSender)
              ) {
                return { ok: false, reason: "authorization_mismatch" };
              }
            }
          }
        }
        return { ok: true };
      },
      ...(billingSenderId
        ? { senderId: billingSenderId }
        : { senderKey: "billing:default" }),
      credentials: { apiKey: settings.emailApiKey },
      message: auth.message,
      signal: sendSignal,
    });
  } catch (error) {
    if (error instanceof PreClaimDispatchError) {
      const attempts = bumpBillingDeferCount(deferKey);
      if (attempts > MAX_BILLING_DEFER_ATTEMPTS) {
        billingDeferCounts.delete(deferKey);
        await call("billing.email.finish", {
          ...claim,
          outcome: "blocked",
          code: "pre_claim_retry_limit",
        });
        return true;
      }
      await call("billing.email.finish", {
        ...claim,
        outcome: "deferred",
        code: "pre_claim_error",
      });
      return false;
    }
    billingDeferCounts.delete(deferKey);
    const code = coded.safeParse(error);
    await call("billing.email.finish", {
      ...claim,
      outcome: "failed",
      ...(code.success ? { code: code.data.code } : {}),
    });
    return true;
  }
  billingDeferCounts.delete(deferKey);

  if (outcome.status === "accepted") {
    await call("billing.email.finish", {
      ...claim,
      outcome: "sent",
      provider: outcome.provider,
      receipt: {
        providerMessageId: outcome.providerMessageId,
        internetMessageId: outcome.internetMessageId,
        providerThreadId: outcome.providerThreadId,
      },
    });
    return true;
  }
  if (outcome.status === "rejected") {
    await call("billing.email.finish", {
      ...claim,
      outcome: "rejected",
      code: outcome.code,
    });
    return true;
  }
  if (outcome.status === "blocked") {
    if (outcome.blockReason === "send_barrier") {
      await call("billing.email.finish", {
        ...claim,
        outcome: "deferred",
        code: "send_barrier",
      });
      return false;
    }
    await call("billing.email.finish", {
      ...claim,
      outcome: "blocked",
      code: outcome.blockReason,
    });
    return true;
  }
  await call("billing.email.finish", {
    ...claim,
    outcome: "failed",
    code: outcome.errorCode,
  });
  return true;
}

class StripePaymentLinkError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

async function postStripeForm(
  baseUrl: string,
  path: string,
  apiKey: string,
  body: URLSearchParams,
  signal: AbortSignal,
  idempotencyKey?: string,
): Promise<{ status: number; json: unknown }> {
  let response: Response;
  try {
    response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Stripe-Version": STRIPE_API_VERSION,
        ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
      },
      body: body.toString(),
      redirect: "manual",
      signal,
    });
  } catch {
    throw new StripePaymentLinkError(
      "stripe_request_failed",
      "Stripe payment link request failed",
    );
  }
  let json: unknown = null;
  try {
    json = await response.json();
  } catch {
    if (response.ok) {
      throw new StripePaymentLinkError(
        "stripe_invalid_response",
        "Stripe returned invalid JSON",
      );
    }
  }
  return { status: response.status, json };
}

async function createStripePaymentLink(
  apiKey: string,
  request: z.infer<typeof AuthorizedPaymentLinkCreate>,
  signal: AbortSignal,
  baseUrlOption?: string,
): Promise<{ id: string; url: string }> {
  const baseUrl = (baseUrlOption ?? "https://api.stripe.com").replace(
    /\/+$/,
    "",
  );

  const priceBody = new URLSearchParams({
    currency: request.currency.toLowerCase(),
    unit_amount: String(request.amountMinor),
    "product_data[name]": request.description,
  });
  const priceRes = await postStripeForm(
    baseUrl,
    "/v1/prices",
    apiKey,
    priceBody,
    signal,
    `${request.requestKey}:price`,
  );
  if (priceRes.status < 200 || priceRes.status >= 300) {
    throw new StripePaymentLinkError(
      `stripe_http_${priceRes.status}`,
      `Stripe price creation HTTP ${priceRes.status}`,
    );
  }
  const price = StripePriceResponse.safeParse(priceRes.json);
  if (!price.success) {
    throw new StripePaymentLinkError(
      "stripe_invalid_response",
      "Stripe price response missing id",
    );
  }

  const linkBody = new URLSearchParams({
    "line_items[0][price]": price.data.id,
    "line_items[0][quantity]": "1",
    "restrictions[completed_sessions][limit]": "1",
    "metadata[invoiceId]": request.invoiceId,
    "metadata[invoiceNumber]": request.invoiceNumber,
    "payment_intent_data[metadata][invoiceId]": request.invoiceId,
  });
  const linkRes = await postStripeForm(
    baseUrl,
    "/v1/payment_links",
    apiKey,
    linkBody,
    signal,
    `${request.requestKey}:link`,
  );
  if (linkRes.status < 200 || linkRes.status >= 300) {
    throw new StripePaymentLinkError(
      `stripe_http_${linkRes.status}`,
      `Stripe payment link HTTP ${linkRes.status}`,
    );
  }
  const link = StripePaymentLinkResponse.safeParse(linkRes.json);
  if (!link.success) {
    throw new StripePaymentLinkError(
      "stripe_invalid_response",
      "Stripe payment link response missing id or url",
    );
  }
  return link.data;
}

async function deactivateStripePaymentLink(
  apiKey: string,
  deactivateId: string,
  signal: AbortSignal,
  baseUrlOption?: string,
): Promise<void> {
  const baseUrl = (baseUrlOption ?? "https://api.stripe.com").replace(
    /\/+$/,
    "",
  );
  const body = new URLSearchParams({ active: "false" });
  const res = await postStripeForm(
    baseUrl,
    `/v1/payment_links/${encodeURIComponent(deactivateId)}`,
    apiKey,
    body,
    signal,
  );
  if ((res.status >= 200 && res.status < 300) || res.status === 404) {
    return;
  }
  throw new StripePaymentLinkError(
    `stripe_http_${res.status}`,
    `Stripe payment link deactivation HTTP ${res.status}`,
  );
}

export async function runBillingPaymentLinkOnce(
  platform: {
    runtime: Pick<ActionRuntime, "execute">;
    db: Db;
    ports: PortRegistry;
  },
  organizationId: string,
  options: { signal?: AbortSignal; stripeApiBaseUrl?: string } = {},
): Promise<boolean> {
  const principal: Principal = {
    organizationId,
    actor: { kind: "service", id: BILLING_PAYMENT_LINK_WORKER },
    permissions: ["billing:mail"],
  };
  const call = (name: string, input: unknown) =>
    platform.runtime.execute(name, input, principal, randomUUID());
  if (!(await call("billing.paymentLink.pending", {}))) return false;
  const { claim } = z
    .object({ claim: InvoiceClaim.nullable() })
    .parse(await call("billing.paymentLink.claim", {}));
  if (!claim) return true;

  // Let transient DB errors propagate instead of marking payment link failed.
  const auth = AuthorizePaymentLinkResult.parse(
    await call("billing.paymentLink.authorize", claim),
  );
  if (!auth.ok) {
    if (claim.kind === "deactivate") {
      await call("billing.paymentLink.finish", {
        ...claim,
        outcome: "deactivate_failed",
        code: auth.code,
      });
    } else {
      await call("billing.paymentLink.finish", {
        ...claim,
        outcome: "failed",
        code: auth.code,
      });
    }
    return true;
  }

  const callSignal = buildBoundedSignal(options.signal);

  if (auth.kind === "deactivate") {
    const providerApiKey = (
      await readBillingSettings(platform.db, organizationId)
    ).providerApiKey;
    if (!providerApiKey) {
      await call("billing.paymentLink.finish", {
        ...claim,
        outcome: "deactivated",
      });
      return true;
    }
    try {
      if (callSignal.aborted) {
        throw new StripePaymentLinkError(
          "provider_timeout",
          "Provider call timed out",
        );
      }
      await deactivateStripePaymentLink(
        providerApiKey,
        auth.deactivateId,
        callSignal,
        options.stripeApiBaseUrl,
      );
      await call("billing.paymentLink.finish", {
        ...claim,
        outcome: "deactivated",
      });
    } catch (error) {
      const code = coded.safeParse(error);
      await call("billing.paymentLink.finish", {
        ...claim,
        outcome: "deactivate_failed",
        code: code.success ? code.data.code : "deactivate_failed",
      });
    }
    return true;
  }

  const adapter = platform.ports.get(PaymentsProviderPort);
  const providerApiKey = adapter
    ? null
    : (await readBillingSettings(platform.db, organizationId)).providerApiKey;

  if (!adapter && !providerApiKey) {
    await call("billing.paymentLink.finish", {
      ...claim,
      outcome: "failed",
      code: "missing_provider_config",
    });
    return true;
  }

  const liveCheck = await platform.db.transaction(async (tx) => {
    const [clockRow] = await tx.execute(sql`select clock_timestamp() as now`);
    const rawClockNow = clockRow?.["now"];
    const dbNow =
      rawClockNow instanceof Date ? rawClockNow : new Date(String(rawClockNow));
    const [lockedInv] = await tx
      .select()
      .from(billingInvoices)
      .where(
        and(
          eq(billingInvoices.organizationId, organizationId),
          eq(billingInvoices.id, auth.invoiceId),
        ),
      )
      .limit(1)
      .for("share");
    if (!lockedInv) {
      return { ok: false as const, finish: false as const, code: "not_found" };
    }
    const leaseStillHeld =
      lockedInv.paymentLinkLeaseToken === claim.leaseToken &&
      lockedInv.paymentLinkStatus === "queued";
    const leaseExpiresMs = lockedInv.paymentLinkLeaseExpiresAt
      ? Date.parse(lockedInv.paymentLinkLeaseExpiresAt)
      : Number.NaN;
    const leaseNotExpired =
      Number.isFinite(leaseExpiresMs) && leaseExpiresMs > dbNow.getTime();
    const expectedRequestKey =
      lockedInv.paymentLinkRequestKey ??
      buildPaymentLinkRequestKey(
        organizationId,
        lockedInv.id,
        lockedInv.balanceDueMinor,
        lockedInv.currency,
        lockedInv.paymentLinkGeneration,
      );
    if (
      !leaseStillHeld ||
      !leaseNotExpired ||
      lockedInv.voidedAt !== null ||
      (lockedInv.status !== "sent" && lockedInv.status !== "partially_paid") ||
      lockedInv.balanceDueMinor <= 0 ||
      lockedInv.paymentLinkGeneration !== auth.generation ||
      expectedRequestKey !== auth.requestKey ||
      lockedInv.balanceDueMinor !== auth.amountMinor ||
      lockedInv.currency !== auth.currency
    ) {
      return {
        ok: false as const,
        finish: leaseStillHeld,
        code: !leaseNotExpired ? "lease_expired" : "stale_claim",
      };
    }
    if (
      (lockedInv.paymentLinkExecutionAuthorizationId ?? null) !==
      (auth.executionAuthorizationId ?? null)
    ) {
      return {
        ok: false as const,
        finish: leaseStillHeld,
        code: "authorization_mismatch",
      };
    }
    if (auth.executionAuthorizationId) {
      const authPort = platform.ports.get(ExecutionAuthorizationPort);
      if (!authPort) {
        return {
          ok: false as const,
          finish: leaseStillHeld,
          code: "authorization_port_unavailable",
        };
      }
      const authRes = await authPort.verifyInTx(tx, {
        organizationId,
        executionAuthorizationId: auth.executionAuthorizationId,
        expectedActions: [
          "billing.invoice.send",
          "billing.invoice.createPaymentLink",
        ],
        expectedTargetRecordRef: {
          module: "billing",
          type: "invoice",
          id: auth.invoiceId,
        },
        requireUnpausedGrant: true,
      });
      if (!authRes.ok) {
        return {
          ok: false as const,
          finish: leaseStillHeld,
          code: authRes.policyRevoked ? "policy_revoked" : "authorization_revoked",
        };
      }
      if (authRes.factsJson != null) {
        const isCreatePaymentLink =
          authRes.factsJson["externalSend"] !== true;
        const expectedAmount = isCreatePaymentLink
          ? lockedInv.balanceDueMinor
          : lockedInv.totalMinor;
        const authAmount = authRes.factsJson["amountMinor"];
        if (
          authAmount !== undefined &&
          Number(authAmount) !== expectedAmount
        ) {
          return {
            ok: false as const,
            finish: leaseStillHeld,
            code: "authorization_mismatch",
          };
        }
        const authCurrency = authRes.factsJson["currency"];
        if (
          authCurrency !== undefined &&
          String(authCurrency) !== lockedInv.currency
        ) {
          return {
            ok: false as const,
            finish: leaseStillHeld,
            code: "authorization_mismatch",
          };
        }
      }
    }
    return { ok: true as const };
  });
  if (!liveCheck.ok) {
    if (liveCheck.finish) {
      try {
        await call("billing.paymentLink.finish", {
          ...claim,
          outcome: "failed",
          code: liveCheck.code,
        });
      } catch (err) {
        if (!(err instanceof ActionError && err.code === "CONFLICT")) {
          throw err;
        }
      }
    }
    return true;
  }

  try {
    if (callSignal.aborted) {
      throw new StripePaymentLinkError(
        "provider_timeout",
        "Provider call timed out",
      );
    }
    const link = adapter
      ? await raceWithSignal(
          () =>
            adapter.createPaymentLink({
              organizationId,
              amountMinor: auth.amountMinor,
              currency: auth.currency,
              description: auth.description,
              idempotencyKey: auth.requestKey,
              metadata: {
                invoiceId: auth.invoiceId,
                invoiceNumber: auth.invoiceNumber,
              },
            }),
          callSignal,
        )
      : await createStripePaymentLink(
          providerApiKey!,
          auth,
          callSignal,
          options.stripeApiBaseUrl,
        );
    const validated = StripePaymentLinkResponse.parse(link);
    try {
      await call("billing.paymentLink.finish", {
        ...claim,
        outcome: "created",
        providerId: validated.id,
        url: validated.url,
      });
    } catch (finishError) {
      if (finishError instanceof ActionError && finishError.code === "CONFLICT") {
        // Invoice state or lease changed while creation was in flight.
        // Only deactivate the Stripe link if the invoice is no longer eligible
        // or moved to a newer paymentLinkGeneration; if our lease merely
        // expired on the same generation, keep the link active so the retry
        // reusing the same deterministic Idempotency-Key gets a live link.
        if (!adapter && providerApiKey) {
          const [latest] = await platform.db
            .select({
              status: billingInvoices.status,
              paymentLinkGeneration: billingInvoices.paymentLinkGeneration,
              paymentLinkProviderId: billingInvoices.paymentLinkProviderId,
            })
            .from(billingInvoices)
            .where(
              and(
                eq(billingInvoices.organizationId, organizationId),
                eq(billingInvoices.id, auth.invoiceId),
              ),
            )
            .limit(1);
          const shouldDeactivateOrphan =
            !latest ||
            latest.status === "void" ||
            latest.status === "paid" ||
            latest.paymentLinkGeneration !== auth.generation ||
            (latest.paymentLinkProviderId !== null &&
              latest.paymentLinkProviderId !== validated.id);
          if (shouldDeactivateOrphan) {
            await deactivateStripePaymentLink(
              providerApiKey,
              validated.id,
              buildBoundedSignal(options.signal),
              options.stripeApiBaseUrl,
            ).catch(() => {});
          }
        }
        return true;
      }
      throw finishError;
    }
  } catch (error) {
    const code = coded.safeParse(error);
    try {
      await call("billing.paymentLink.finish", {
        ...claim,
        outcome: "failed",
        ...(code.success
          ? { code: code.data.code }
          : { code: "provider_error" }),
      });
    } catch (finishErr) {
      if (!(finishErr instanceof ActionError && finishErr.code === "CONFLICT")) {
        throw finishErr;
      }
    }
  }
  return true;
}
