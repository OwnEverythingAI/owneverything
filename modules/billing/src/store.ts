import { createHash, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  BILLING_SETTINGS,
  BillingInvoiceDetailView,
  BillingInvoiceSummaryView,
  BillingInvoiceView,
  BillingPaymentView,
  BillingUnappliedPaymentView,
  type BillingLineItem,
  type BillingLineItemInput,
} from "@owneverything/contracts";
import {
  ActionError,
  readAppSecrets,
  workspaceApps,
  type ActionContext,
  type DbExecutor,
  type EventBus,
} from "@owneverything/core";
import {
  billingInvoices,
  billingPayments,
  billingUnappliedPayments,
} from "./schema.ts";

export const LEASE_MS = 60_000;
export const LEASE_MARGIN_MS = 30_000;

export type BillingRolePermissions = Readonly<
  Record<"owner" | "editor" | "viewer", readonly string[]>
>;

export interface BillingServerPluginConfig {
  rolePermissions?: BillingRolePermissions;
  stripeApiBaseUrl?: string;
}

export type InvoiceRow = typeof billingInvoices.$inferSelect;
export type PaymentRow = typeof billingPayments.$inferSelect;
export type UnappliedPaymentRow = typeof billingUnappliedPayments.$inferSelect;

/**
 * Deterministic Stripe idempotency key derived from stable invoice payment
 * state and generation counter (never from per-claim lease tokens).
 */
export function buildPaymentLinkRequestKey(
  organizationId: string,
  invoiceId: string,
  balanceDueMinor: number,
  currency: string,
  generation: number,
): string {
  const digest = createHash("sha256")
    .update(
      JSON.stringify([
        "billing-pl-v1",
        organizationId,
        invoiceId,
        balanceDueMinor,
        currency,
        generation,
      ]),
    )
    .digest("hex")
    .slice(0, 48);
  return `billing-pl-${digest}`;
}

export const nowIso = () => new Date().toISOString();
export const laterIso = (ms: number) => new Date(Date.now() + ms).toISOString();
export const todayIsoDate = () => new Date().toISOString().slice(0, 10);

export function addDaysToIsoDate(isoDate: string, days: number): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate);
  if (!match) {
    throw new ActionError("INVALID_INPUT", "Invalid ISO calendar date");
  }
  const utc = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]) + days,
  );
  return new Date(utc).toISOString().slice(0, 10);
}

export function computeLineItems(
  inputs: readonly BillingLineItemInput[],
): {
  lineItems: BillingLineItem[];
  subtotalMinor: number;
  totalMinor: number;
} {
  let subtotalMinor = 0;
  const lineItems: BillingLineItem[] = inputs.map((item) => {
    const lineTotalMinor = item.quantity * item.unitAmountMinor;
    if (
      !Number.isSafeInteger(lineTotalMinor) ||
      lineTotalMinor < 0 ||
      !Number.isSafeInteger(subtotalMinor + lineTotalMinor)
    ) {
      throw new ActionError(
        "INVALID_INPUT",
        "Invoice line item total exceeds safe integer range",
      );
    }
    subtotalMinor += lineTotalMinor;
    return {
      id: item.id ?? randomUUID(),
      description: item.description,
      quantity: item.quantity,
      unitAmountMinor: item.unitAmountMinor,
      lineTotalMinor,
    };
  });
  return { lineItems, subtotalMinor, totalMinor: subtotalMinor };
}

export function presentInvoice(row: InvoiceRow): BillingInvoiceView {
  return BillingInvoiceView.parse({
    id: row.id,
    invoiceNumber: row.invoiceNumber,
    companyId: row.companyId,
    contactId: row.contactId,
    status: row.status,
    currency: row.currency,
    issueDate: row.issueDate,
    dueDate: row.dueDate,
    subtotalMinor: row.subtotalMinor,
    totalMinor: row.totalMinor,
    paidMinor: row.paidMinor,
    balanceDueMinor: row.balanceDueMinor,
    paymentLinkUrl: row.paymentLinkUrl,
    paymentLinkStatus: row.paymentLinkStatus,
    emailStatus: row.emailStatus,
    recipientEmail: row.recipientEmail,
    recipientName: row.recipientName,
    note: row.note,
    lineItems: row.lineItems,
    version: row.version,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    sentAt: row.sentAt,
    paidAt: row.paidAt,
    voidedAt: row.voidedAt,
  });
}

export function presentInvoiceSummary(row: InvoiceRow): BillingInvoiceSummaryView {
  return BillingInvoiceSummaryView.parse({
    id: row.id,
    invoiceNumber: row.invoiceNumber,
    companyId: row.companyId,
    contactId: row.contactId,
    status: row.status,
    currency: row.currency,
    issueDate: row.issueDate,
    dueDate: row.dueDate,
    totalMinor: row.totalMinor,
    paidMinor: row.paidMinor,
    balanceDueMinor: row.balanceDueMinor,
    paymentLinkStatus: row.paymentLinkStatus,
    emailStatus: row.emailStatus,
    version: row.version,
    updatedAt: row.updatedAt,
  });
}

export function presentPayment(row: PaymentRow): BillingPaymentView {
  return BillingPaymentView.parse({
    id: row.id,
    invoiceId: row.invoiceId,
    amountMinor: row.amountMinor,
    currency: row.currency,
    method: row.method,
    externalRef: row.externalRef,
    note: row.note,
    receivedAt: row.receivedAt,
    createdBy: row.createdBy,
    createdAt: row.createdAt,
  });
}

export function presentUnappliedPayment(
  row: UnappliedPaymentRow,
): BillingUnappliedPaymentView {
  return BillingUnappliedPaymentView.parse({
    id: row.id,
    invoiceId: row.invoiceId,
    externalRef: row.externalRef,
    amountMinor: row.amountMinor,
    currency: row.currency,
    method: row.method,
    reason: row.reason,
    status: row.status,
    resolutionNote: row.resolutionNote,
    receivedAt: row.receivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    resolvedAt: row.resolvedAt,
    resolvedBy: row.resolvedBy,
  });
}

export function presentInvoiceDetail(
  row: InvoiceRow,
  payments: readonly PaymentRow[],
): BillingInvoiceDetailView {
  return BillingInvoiceDetailView.parse({
    ...presentInvoice(row),
    payments: payments.map(presentPayment),
  });
}

export function invoiceTouches(
  _: unknown,
  invoice: { id: string; companyId: string },
) {
  return [
    { module: "billing", type: "invoice", id: invoice.id },
    { module: "crm", type: "company", id: invoice.companyId },
  ];
}

export async function loadInvoice(
  ctx: ActionContext,
  id: string,
  lock = false,
): Promise<InvoiceRow> {
  const query = ctx.tx
    .select()
    .from(billingInvoices)
    .where(
      and(
        eq(billingInvoices.organizationId, ctx.organizationId),
        eq(billingInvoices.id, id),
      ),
    );
  const [row] = lock ? await query.for("update") : await query;
  if (!row) {
    throw new ActionError(
      "NOT_FOUND",
      "Invoice is not available in this workspace",
    );
  }
  return row;
}

export function eventPublisher(bus: EventBus) {
  return async (
    type: string,
    aggregateId: string,
    payload: unknown,
    ctx: ActionContext,
  ) => {
    await bus.publish(
      {
        id: randomUUID(),
        type,
        aggregateId,
        organizationId: ctx.organizationId,
        occurredAt: nowIso(),
        actor: ctx.actor,
        payload,
      },
      { tx: ctx.tx },
    );
  };
}

export type BillingEventPublisher = ReturnType<typeof eventPublisher>;

export interface BillingConfiguration {
  defaultCurrency: string;
  defaultDueDays: number;
  paymentTermsNote: string | null;
  emailFromAddress: string | null;
  hasEmailApiKey: boolean;
  hasProviderApiKey: boolean;
  hasProviderWebhookSecret: boolean;
}

export async function billingConfiguration(
  db: DbExecutor,
  organizationId: string,
): Promise<BillingConfiguration> {
  const [row] = await db
    .select({
      config: workspaceApps.configJson,
      secretKeys: workspaceApps.secretKeys,
    })
    .from(workspaceApps)
    .where(
      and(
        eq(workspaceApps.organizationId, organizationId),
        eq(workspaceApps.appId, "billing"),
      ),
    )
    .limit(1);

  const config = row?.config ?? {};
  const secretKeys = row?.secretKeys ?? [];

  const rawCurrency = config[BILLING_SETTINGS.defaultCurrency];
  const defaultCurrency =
    typeof rawCurrency === "string" && /^[A-Z]{3}$/.test(rawCurrency)
      ? rawCurrency
      : "USD";

  const rawDueDays = config[BILLING_SETTINGS.defaultDueDays];
  let defaultDueDays = 30;
  if (typeof rawDueDays === "string" && /^[1-9]\d*$/.test(rawDueDays)) {
    const parsed = Number.parseInt(rawDueDays, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 365) {
      defaultDueDays = parsed;
    }
  }

  const rawNote = config[BILLING_SETTINGS.paymentTermsNote];
  const paymentTermsNote =
    typeof rawNote === "string" && rawNote.trim().length > 0
      ? rawNote.trim().slice(0, 1000)
      : null;

  const rawFrom = config[BILLING_SETTINGS.emailFromAddress];
  const emailFromAddress =
    typeof rawFrom === "string" && rawFrom.trim().length > 0
      ? rawFrom.trim()
      : null;

  return {
    defaultCurrency,
    defaultDueDays,
    paymentTermsNote,
    emailFromAddress,
    hasEmailApiKey: secretKeys.includes(BILLING_SETTINGS.emailApiKey),
    hasProviderApiKey: secretKeys.includes(BILLING_SETTINGS.providerApiKey),
    hasProviderWebhookSecret: secretKeys.includes(
      BILLING_SETTINGS.providerWebhookSecret,
    ),
  };
}

export async function readBillingSettings(
  db: DbExecutor,
  organizationId: string,
) {
  const configuration = await billingConfiguration(db, organizationId);
  const secrets =
    configuration.hasEmailApiKey ||
    configuration.hasProviderApiKey ||
    configuration.hasProviderWebhookSecret
      ? await readAppSecrets(db, organizationId, "billing")
      : {};
  return {
    ...configuration,
    emailApiKey: secrets[BILLING_SETTINGS.emailApiKey] ?? null,
    providerApiKey: secrets[BILLING_SETTINGS.providerApiKey] ?? null,
    providerWebhookSecret:
      secrets[BILLING_SETTINGS.providerWebhookSecret] ?? null,
  };
}

export { currencyFractionDigits, formatMinorUnits } from "./currency.ts";
