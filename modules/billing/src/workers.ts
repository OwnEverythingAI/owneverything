import { randomUUID } from "node:crypto";
import { and, asc, eq, isNotNull, isNull, lt } from "drizzle-orm";
import { z } from "zod";
import {
  EmailOutboundPort,
  EmailSendReceipt,
  OutboundEmail,
  PaymentsProviderPort,
} from "@owneverything/contracts";
import {
  ActionError,
  isAppEnabled,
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

export const InvoiceClaim = z.strictObject({
  id: z.uuid(),
  leaseToken: z.uuid(),
  version: z.number().int().positive(),
});
export type InvoiceClaim = z.infer<typeof InvoiceClaim>;

const ProviderCode = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
const coded = z.object({ code: z.string().max(200) });

const FinishEmailDelivery = InvoiceClaim.extend({
  outcome: z.enum(["sent", "blocked", "rejected", "failed"]),
  receipt: EmailSendReceipt.optional(),
  provider: z.string().min(1).max(60).optional(),
  code: z.string().max(200).optional(),
});

const AuthorizedPaymentLinkRequest = z.strictObject({
  invoiceId: z.uuid(),
  invoiceNumber: z.string().min(1).max(64),
  amountMinor: z.number().int().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  description: z.string().min(1).max(300),
  idempotencyKey: z.string().min(1).max(200),
});

const FinishPaymentLink = InvoiceClaim.extend({
  outcome: z.enum(["created", "failed"]),
  url: z.url({ protocol: /^https?$/ }).max(2000).optional(),
  providerId: z.string().min(1).max(200).optional(),
  code: z.string().max(200).optional(),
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

function buildInvoiceEmailBody(invoice: InvoiceRow): string {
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
  }
  if (invoice.note) {
    lines.push("", invoice.note);
  }
  return lines.join("\n").slice(0, 20000);
}

export function installBillingWorkerActions(
  { actions }: Pick<Parameters<ServerPlugin["install"]>[0], "actions">,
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

  async function emailSendable(invoice: InvoiceRow, ctx: ActionContext) {
    if (!(await isAppEnabled(ctx.tx, ctx.organizationId, "billing"))) {
      return { ok: false as const, code: "app_disabled" };
    }
    if (invoice.status !== "sent" && invoice.status !== "partially_paid") {
      return { ok: false as const, code: "invalid_status" };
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
    if (!settings.emailFromAddress || !settings.hasEmailApiKey) {
      return { ok: false as const, code: "missing_email_config" };
    }
    return { ok: true as const, from: settings.emailFromAddress };
  }

  async function paymentLinkEligible(invoice: InvoiceRow, ctx: ActionContext) {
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
      const [queued] = await ctx.tx
        .select({ id: billingInvoices.id })
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            eq(billingInvoices.emailStatus, "queued"),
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
            emailErrorCode: "lease_expired",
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

      const queued = await ctx.tx
        .select()
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, ctx.organizationId),
            eq(billingInvoices.emailStatus, "queued"),
          ),
        )
        .orderBy(asc(billingInvoices.updatedAt), asc(billingInvoices.id))
        .limit(20);

      for (const candidate of queued) {
        const row = await loadInvoice(ctx, candidate.id, true);
        if (row.emailStatus !== "queued") continue;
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
    output: OutboundEmail.nullable(),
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
        return null;
      }
      const check = await emailSendable(row, ctx);
      if (!check.ok || !row.recipientEmail) return null;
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
      return parsed.success ? parsed.data : null;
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
      "Check for queued invoice payment links or expired link leases.",
    permission: "billing:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: z.strictObject({}),
    output: z.boolean(),
    authorize: requirePaymentLinkWorker,
    handler: async (_, ctx) => {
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
            eq(billingInvoices.paymentLinkStatus, "queued"),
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
      "Claim one queued payment link request with a durable lease.",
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
            eq(billingInvoices.paymentLinkStatus, "queued"),
            isNotNull(billingInvoices.paymentLinkLeaseToken),
            lt(billingInvoices.paymentLinkLeaseExpiresAt, now),
          ),
        )
        .limit(20);
      for (const candidate of expired) {
        const row = await loadInvoice(ctx, candidate.id, true);
        if (
          row.paymentLinkStatus !== "queued" ||
          !row.paymentLinkLeaseToken ||
          !row.paymentLinkLeaseExpiresAt ||
          row.paymentLinkLeaseExpiresAt >= now
        ) {
          continue;
        }
        touchRecord(ctx, { module: "billing", type: "invoice", id: row.id });
        await ctx.tx
          .update(billingInvoices)
          .set({
            paymentLinkStatus: "failed",
            paymentLinkLeaseToken: null,
            paymentLinkLeaseExpiresAt: null,
            paymentLinkErrorCode: "lease_expired",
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
          },
        };
      }
      return { claim: null };
    },
  });

  actions.register("billing", {
    name: "billing.paymentLink.authorize",
    description:
      "Recheck lease and authority immediately before creating a payment link.",
    permission: "billing:mail",
    mutation: false,
    riskTier: "read",
    agentInvocable: false,
    personalAiCallable: false,
    input: InvoiceClaim,
    output: AuthorizedPaymentLinkRequest.nullable(),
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
        row.paymentLinkStatus !== "queued" ||
        row.paymentLinkLeaseToken !== input.leaseToken ||
        !row.paymentLinkLeaseExpiresAt ||
        row.paymentLinkLeaseExpiresAt < laterIso(LEASE_MARGIN_MS)
      ) {
        return null;
      }
      const check = await paymentLinkEligible(row, ctx);
      if (!check.ok) return null;
      const parsed = AuthorizedPaymentLinkRequest.safeParse({
        invoiceId: row.id,
        invoiceNumber: row.invoiceNumber,
        amountMinor: row.balanceDueMinor,
        currency: row.currency,
        description: `Invoice ${row.invoiceNumber}`,
        idempotencyKey: `billing-pl-${row.id}-${input.leaseToken}`,
      });
      return parsed.success ? parsed.data : null;
    },
  });

  actions.register("billing", {
    name: "billing.paymentLink.finish",
    description: "Record the outcome of a claimed payment link creation.",
    permission: "billing:mail",
    mutation: true,
    riskTier: "admin",
    input: FinishPaymentLink,
    output: z.strictObject({ recorded: z.boolean() }),
    authorize: requirePaymentLinkWorker,
    handler: async (input, ctx) => {
      const row = await loadInvoice(ctx, input.id, true);
      if (
        row.paymentLinkStatus !== "queued" ||
        row.paymentLinkLeaseToken !== input.leaseToken
      ) {
        throw new ActionError(
          "CONFLICT",
          "Invoice payment link lease changed before completion",
        );
      }
      touchRecord(ctx, { module: "billing", type: "invoice", id: row.id });
      const now = nowIso();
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
  const adapter = platform.ports.get(EmailOutboundPort);
  if (!adapter) return false;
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

  let apiKey: string | null = null;
  let message: OutboundEmail | null = null;
  try {
    apiKey = (await readBillingSettings(platform.db, organizationId)).emailApiKey;
    message = OutboundEmail.nullable().parse(
      await call("billing.email.authorize", claim),
    );
  } catch {
    // Stopped before calling the provider.
  }

  if (!apiKey || !message) {
    await call("billing.email.finish", {
      ...claim,
      outcome: "blocked",
      code: "unauthorized",
    });
    return true;
  }

  let sent: Awaited<ReturnType<typeof adapter.send>>;
  let receipt: EmailSendReceipt | null = null;
  try {
    sent = await adapter.send({
      credentials: { apiKey },
      message,
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (sent.status === "sent") {
      receipt = EmailSendReceipt.parse(sent);
    } else if (sent.status !== "rejected") {
      throw new Error("Invalid email adapter result");
    }
  } catch (error) {
    const code = coded.safeParse(error);
    await call("billing.email.finish", {
      ...claim,
      outcome: "failed",
      ...(code.success ? { code: code.data.code } : {}),
    });
    return true;
  }

  await call(
    "billing.email.finish",
    receipt
      ? { ...claim, outcome: "sent", provider: adapter.provider, receipt }
      : {
          ...claim,
          outcome: "rejected",
          ...(sent.status === "rejected" ? { code: sent.code } : {}),
        },
  );
  return true;
}

class StripePaymentLinkError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

async function createStripePaymentLink(
  apiKey: string,
  request: z.infer<typeof AuthorizedPaymentLinkRequest>,
  options: { signal?: AbortSignal; baseUrl?: string } = {},
): Promise<{ id: string; url: string }> {
  const baseUrl = (options.baseUrl ?? "https://api.stripe.com").replace(
    /\/+$/,
    "",
  );
  const body = new URLSearchParams({
    "line_items[0][price_data][currency]": request.currency.toLowerCase(),
    "line_items[0][price_data][product_data][name]": request.description,
    "line_items[0][price_data][unit_amount]": String(request.amountMinor),
    "line_items[0][quantity]": "1",
    "metadata[invoiceId]": request.invoiceId,
    "metadata[invoiceNumber]": request.invoiceNumber,
  });
  const timeoutSignal = AbortSignal.timeout(15_000);
  const signal = options.signal
    ? AbortSignal.any([options.signal, timeoutSignal])
    : timeoutSignal;

  let response: Response;
  try {
    response = await fetch(`${baseUrl}/v1/payment_links`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/x-www-form-urlencoded",
        "Idempotency-Key": request.idempotencyKey,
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
  if (!response.ok) {
    throw new StripePaymentLinkError(
      `stripe_http_${response.status}`,
      `Stripe payment link HTTP ${response.status}`,
    );
  }
  let parsedJson: unknown;
  try {
    parsedJson = await response.json();
  } catch {
    throw new StripePaymentLinkError(
      "stripe_invalid_response",
      "Stripe returned invalid JSON",
    );
  }
  const parsed = StripePaymentLinkResponse.safeParse(parsedJson);
  if (!parsed.success) {
    throw new StripePaymentLinkError(
      "stripe_invalid_response",
      "Stripe payment link response missing id or url",
    );
  }
  return parsed.data;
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

  let authorized: z.infer<typeof AuthorizedPaymentLinkRequest> | null = null;
  let providerApiKey: string | null = null;
  const adapter = platform.ports.get(PaymentsProviderPort);

  try {
    authorized = AuthorizedPaymentLinkRequest.nullable().parse(
      await call("billing.paymentLink.authorize", claim),
    );
    if (!adapter && authorized) {
      providerApiKey = (
        await readBillingSettings(platform.db, organizationId)
      ).providerApiKey;
    }
  } catch {
    // Stopped before calling provider.
  }

  if (!authorized) {
    await call("billing.paymentLink.finish", {
      ...claim,
      outcome: "failed",
      code: "blocked",
    });
    return true;
  }

  if (!adapter && !providerApiKey) {
    await call("billing.paymentLink.finish", {
      ...claim,
      outcome: "failed",
      code: "missing_provider_config",
    });
    return true;
  }

  try {
    const link = adapter
      ? await adapter.createPaymentLink({
          organizationId,
          amountMinor: authorized.amountMinor,
          currency: authorized.currency,
          description: authorized.description,
          idempotencyKey: authorized.idempotencyKey,
          metadata: {
            invoiceId: authorized.invoiceId,
            invoiceNumber: authorized.invoiceNumber,
          },
        })
      : await createStripePaymentLink(providerApiKey!, authorized, {
          ...(options.signal ? { signal: options.signal } : {}),
          ...(options.stripeApiBaseUrl
            ? { baseUrl: options.stripeApiBaseUrl }
            : {}),
        });
    const validated = StripePaymentLinkResponse.parse(link);
    await call("billing.paymentLink.finish", {
      ...claim,
      outcome: "created",
      providerId: validated.id,
      url: validated.url,
    });
  } catch (error) {
    const code = coded.safeParse(error);
    await call("billing.paymentLink.finish", {
      ...claim,
      outcome: "failed",
      ...(code.success ? { code: code.data.code } : { code: "provider_error" }),
    });
  }
  return true;
}
