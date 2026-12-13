import { z } from "zod";
import { defineEvent } from "./events.ts";

export const BillingInvoiceStatus = z.enum([
  "draft",
  "sent",
  "partially_paid",
  "paid",
  "void",
]);
export type BillingInvoiceStatus = z.infer<typeof BillingInvoiceStatus>;

export const BillingPaymentMethod = z.enum([
  "manual",
  "card",
  "ach",
  "wire",
  "other",
]);
export type BillingPaymentMethod = z.infer<typeof BillingPaymentMethod>;

export const BillingUnappliedPaymentReason = z.enum([
  "invoice_paid",
  "invoice_void",
  "invoice_draft",
  "invoice_not_found",
  "amount_exceeds_balance",
  "currency_mismatch",
  "external_ref_mismatch",
]);
export type BillingUnappliedPaymentReason = z.infer<
  typeof BillingUnappliedPaymentReason
>;

export const BillingUnappliedPaymentStatus = z.enum(["open", "resolved"]);
export type BillingUnappliedPaymentStatus = z.infer<
  typeof BillingUnappliedPaymentStatus
>;

export const BillingPaymentLinkStatus = z.enum([
  "none",
  "queued",
  "created",
  "failed",
]);
export type BillingPaymentLinkStatus = z.infer<typeof BillingPaymentLinkStatus>;

export const BillingEmailStatus = z.enum([
  "none",
  "queued",
  "sending",
  "sent",
  "rejected",
  "failed",
  "blocked",
]);
export type BillingEmailStatus = z.infer<typeof BillingEmailStatus>;

export const BillingCurrency = z
  .string()
  .regex(/^[A-Z]{3}$/, "Use a three-letter uppercase ISO currency code");
export type BillingCurrency = z.infer<typeof BillingCurrency>;

export const BillingDate = z.iso.date();
export type BillingDate = z.infer<typeof BillingDate>;

const BillingEmailAddress = z
  .email()
  .max(320)
  .refine((value) => !/[\r\n]/.test(value), "Use one address on one line");

export const BillingLineItemInput = z
  .strictObject({
    id: z.string().trim().min(1).max(100).optional(),
    description: z.string().trim().min(1).max(300),
    quantity: z.number().int().min(1).max(1_000_000),
    unitAmountMinor: z.number().int().min(0).max(1_000_000_000),
  })
  .refine(
    (item) => Number.isSafeInteger(item.quantity * item.unitAmountMinor),
    "Line item total exceeds safe integer range",
  );
export type BillingLineItemInput = z.infer<typeof BillingLineItemInput>;

export const BillingLineItem = z
  .strictObject({
    id: z.string().trim().min(1).max(100),
    description: z.string().trim().min(1).max(300),
    quantity: z.number().int().min(1).max(1_000_000),
    unitAmountMinor: z.number().int().min(0).max(1_000_000_000),
    lineTotalMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .refine(
    (item) => item.lineTotalMinor === item.quantity * item.unitAmountMinor,
    "lineTotalMinor must equal quantity * unitAmountMinor",
  );
export type BillingLineItem = z.infer<typeof BillingLineItem>;

const BillingLineItemsInput = z
  .array(BillingLineItemInput)
  .min(1)
  .max(50)
  .refine(
    (items) =>
      Number.isSafeInteger(
        items.reduce(
          (sum, item) => sum + item.quantity * item.unitAmountMinor,
          0,
        ),
      ),
    "Invoice subtotal exceeds safe integer range",
  );

export const BillingInvoiceView = z.strictObject({
  id: z.uuid(),
  invoiceNumber: z.string().min(1).max(64),
  companyId: z.uuid(),
  contactId: z.uuid().nullable(),
  status: BillingInvoiceStatus,
  currency: BillingCurrency,
  issueDate: BillingDate,
  dueDate: BillingDate,
  subtotalMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  totalMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  paidMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  balanceDueMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  paymentLinkUrl: z.url({ protocol: /^https?$/ }).max(2000).nullable(),
  paymentLinkStatus: BillingPaymentLinkStatus,
  emailStatus: BillingEmailStatus,
  recipientEmail: z.string().max(320).nullable(),
  recipientName: z.string().max(200).nullable(),
  note: z.string().max(1000).nullable(),
  lineItems: z.array(BillingLineItem).max(50),
  version: z.number().int().positive(),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  sentAt: z.iso.datetime({ offset: true }).nullable(),
  paidAt: z.iso.datetime({ offset: true }).nullable(),
  voidedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type BillingInvoiceView = z.infer<typeof BillingInvoiceView>;

export const BillingPaymentView = z.strictObject({
  id: z.uuid(),
  invoiceId: z.uuid(),
  amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  currency: BillingCurrency,
  method: BillingPaymentMethod,
  externalRef: z.string().max(200).nullable(),
  note: z.string().max(500).nullable(),
  receivedAt: z.iso.datetime({ offset: true }),
  createdBy: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
});
export type BillingPaymentView = z.infer<typeof BillingPaymentView>;

export const BillingInvoiceDetailView = BillingInvoiceView.extend({
  payments: z.array(BillingPaymentView),
});
export type BillingInvoiceDetailView = z.infer<typeof BillingInvoiceDetailView>;

/** Concise row for ADR 0076 list output. */
export const BillingInvoiceSummaryView = z.strictObject({
  id: z.uuid(),
  invoiceNumber: z.string().min(1).max(64),
  companyId: z.uuid(),
  contactId: z.uuid().nullable(),
  status: BillingInvoiceStatus,
  currency: BillingCurrency,
  issueDate: BillingDate,
  dueDate: BillingDate,
  totalMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  paidMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  balanceDueMinor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  paymentLinkStatus: BillingPaymentLinkStatus,
  emailStatus: BillingEmailStatus,
  version: z.number().int().positive(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type BillingInvoiceSummaryView = z.infer<typeof BillingInvoiceSummaryView>;

export const BillingInvoiceSummaryPage = z.strictObject({
  rows: z.array(BillingInvoiceSummaryView),
  nextCursor: z.string().nullable(),
});
export type BillingInvoiceSummaryPage = z.infer<typeof BillingInvoiceSummaryPage>;

export const BillingInvoicePage = z.strictObject({
  rows: z.array(z.union([BillingInvoiceSummaryView, BillingInvoiceView])),
  nextCursor: z.string().nullable(),
});
export type BillingInvoicePage = z.infer<typeof BillingInvoicePage>;

export const ListBillingInvoices = z.strictObject({
  status: BillingInvoiceStatus.optional(),
  companyId: z.uuid().optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
export type ListBillingInvoices = z.infer<typeof ListBillingInvoices>;

export const GetBillingInvoice = z.strictObject({
  id: z.uuid(),
});
export type GetBillingInvoice = z.infer<typeof GetBillingInvoice>;

export const CreateBillingInvoice = z
  .strictObject({
    companyId: z.uuid(),
    contactId: z.uuid().nullable().optional(),
    currency: BillingCurrency.optional(),
    issueDate: BillingDate.optional(),
    dueDate: BillingDate.optional(),
    recipientEmail: BillingEmailAddress.nullable().optional(),
    recipientName: z.string().trim().min(1).max(200).nullable().optional(),
    note: z.string().trim().max(1000).nullable().optional(),
    lineItems: BillingLineItemsInput,
  })
  .superRefine((value, ctx) => {
    if (
      value.issueDate !== undefined &&
      value.dueDate !== undefined &&
      value.dueDate < value.issueDate
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["dueDate"],
        message: "dueDate must be on or after issueDate",
      });
    }
  });
export type CreateBillingInvoice = z.infer<typeof CreateBillingInvoice>;

export const UpdateBillingInvoice = z
  .strictObject({
    id: z.uuid(),
    expectedVersion: z.number().int().positive().optional(),
    contactId: z.uuid().nullable().optional(),
    currency: BillingCurrency.optional(),
    issueDate: BillingDate.optional(),
    dueDate: BillingDate.optional(),
    recipientEmail: BillingEmailAddress.nullable().optional(),
    recipientName: z.string().trim().min(1).max(200).nullable().optional(),
    note: z.string().trim().max(1000).nullable().optional(),
    lineItems: BillingLineItemsInput.optional(),
  })
  .superRefine((value, ctx) => {
    if (
      value.issueDate !== undefined &&
      value.dueDate !== undefined &&
      value.dueDate < value.issueDate
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["dueDate"],
        message: "dueDate must be on or after issueDate",
      });
    }
  });
export type UpdateBillingInvoice = z.infer<typeof UpdateBillingInvoice>;

export const SendBillingInvoice = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  recipientEmail: BillingEmailAddress.optional(),
  recipientName: z.string().trim().min(1).max(200).optional(),
  createPaymentLink: z.boolean().optional(),
});
export type SendBillingInvoice = z.infer<typeof SendBillingInvoice>;

export const CreateBillingPaymentLink = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
});
export type CreateBillingPaymentLink = z.infer<typeof CreateBillingPaymentLink>;

export const RecordBillingPayment = z.strictObject({
  invoiceId: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  currency: BillingCurrency.optional(),
  method: BillingPaymentMethod.default("manual"),
  externalRef: z.string().trim().min(1).max(200).optional(),
  note: z.string().trim().max(500).optional(),
  receivedAt: z.iso.datetime({ offset: true }).optional(),
});
export type RecordBillingPayment = z.infer<typeof RecordBillingPayment>;

export const VoidBillingInvoice = z.strictObject({
  id: z.uuid(),
  expectedVersion: z.number().int().positive().optional(),
  reason: z.string().trim().max(500).optional(),
});
export type VoidBillingInvoice = z.infer<typeof VoidBillingInvoice>;

export const BillingUnappliedPaymentView = z.strictObject({
  id: z.uuid(),
  invoiceId: z.uuid().nullable(),
  externalRef: z.string().min(1).max(200),
  amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  currency: BillingCurrency,
  method: BillingPaymentMethod,
  reason: BillingUnappliedPaymentReason,
  status: BillingUnappliedPaymentStatus,
  resolutionNote: z.string().max(500).nullable(),
  receivedAt: z.iso.datetime({ offset: true }),
  createdAt: z.iso.datetime({ offset: true }),
  updatedAt: z.iso.datetime({ offset: true }),
  resolvedAt: z.iso.datetime({ offset: true }).nullable(),
  resolvedBy: z.string().nullable(),
});
export type BillingUnappliedPaymentView = z.infer<
  typeof BillingUnappliedPaymentView
>;

export const BillingUnappliedPaymentPage = z.strictObject({
  rows: z.array(BillingUnappliedPaymentView),
  nextCursor: z.string().nullable(),
});
export type BillingUnappliedPaymentPage = z.infer<
  typeof BillingUnappliedPaymentPage
>;

export const ListBillingUnappliedPayments = z.strictObject({
  status: BillingUnappliedPaymentStatus.optional(),
  invoiceId: z.uuid().optional(),
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().max(200).optional(),
});
export type ListBillingUnappliedPayments = z.infer<
  typeof ListBillingUnappliedPayments
>;

export const ResolveBillingUnappliedPayment = z.strictObject({
  id: z.uuid(),
  resolutionNote: z.string().trim().min(1).max(500),
});
export type ResolveBillingUnappliedPayment = z.infer<
  typeof ResolveBillingUnappliedPayment
>;

export const BILLING_SETTINGS = {
  defaultCurrency: "defaultCurrency",
  defaultDueDays: "defaultDueDays",
  paymentTermsNote: "paymentTermsNote",
  emailFromAddress: "emailFromAddress",
  emailApiKey: "emailApiKey",
  providerApiKey: "providerApiKey",
  providerWebhookSecret: "providerWebhookSecret",
} as const;

export const billingEvents = [
  defineEvent(
    "billing.invoice.created",
    z.strictObject({
      invoiceId: z.uuid(),
      invoiceNumber: z.string().min(1).max(64),
      companyId: z.uuid(),
      status: BillingInvoiceStatus,
      currency: BillingCurrency,
      totalMinor: z.number().int().nonnegative(),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "billing.invoice.updated",
    z.strictObject({
      invoiceId: z.uuid(),
      invoiceNumber: z.string().min(1).max(64),
      status: BillingInvoiceStatus,
      currency: BillingCurrency,
      totalMinor: z.number().int().nonnegative(),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "billing.invoice.sent",
    z.strictObject({
      invoiceId: z.uuid(),
      invoiceNumber: z.string().min(1).max(64),
      companyId: z.uuid(),
      status: BillingInvoiceStatus,
      currency: BillingCurrency,
      totalMinor: z.number().int().nonnegative(),
      balanceDueMinor: z.number().int().nonnegative(),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "billing.paymentLink.ready",
    z.strictObject({
      invoiceId: z.uuid(),
      invoiceNumber: z.string().min(1).max(64),
      paymentLinkStatus: BillingPaymentLinkStatus,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "billing.payment.recorded",
    z.strictObject({
      paymentId: z.uuid(),
      invoiceId: z.uuid(),
      invoiceNumber: z.string().min(1).max(64),
      status: BillingInvoiceStatus,
      amountMinor: z.number().int().positive(),
      paidMinor: z.number().int().nonnegative(),
      balanceDueMinor: z.number().int().nonnegative(),
      currency: BillingCurrency,
      method: BillingPaymentMethod,
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "billing.invoice.paid",
    z.strictObject({
      invoiceId: z.uuid(),
      invoiceNumber: z.string().min(1).max(64),
      companyId: z.uuid(),
      currency: BillingCurrency,
      totalMinor: z.number().int().nonnegative(),
      paidMinor: z.number().int().nonnegative(),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "billing.invoice.voided",
    z.strictObject({
      invoiceId: z.uuid(),
      invoiceNumber: z.string().min(1).max(64),
      status: z.literal("void"),
      version: z.number().int().positive(),
    }),
  ),
  defineEvent(
    "billing.payment.unapplied",
    z.strictObject({
      unappliedPaymentId: z.uuid(),
      invoiceId: z.uuid().nullable(),
      amountMinor: z.number().int().positive(),
      currency: BillingCurrency,
      method: BillingPaymentMethod,
      reason: BillingUnappliedPaymentReason,
    }),
  ),
  defineEvent(
    "billing.payment.unappliedResolved",
    z.strictObject({
      unappliedPaymentId: z.uuid(),
      invoiceId: z.uuid().nullable(),
      amountMinor: z.number().int().positive(),
      currency: BillingCurrency,
      reason: BillingUnappliedPaymentReason,
    }),
  ),
] as const;
