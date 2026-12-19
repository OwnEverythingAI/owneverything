import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { companies, contacts } from "@owneverything/core";
import type {
  BillingEmailStatus,
  BillingInvoiceStatus,
  BillingLineItem,
  BillingPaymentLinkStatus,
  BillingPaymentMethod,
  BillingUnappliedPaymentReason,
  BillingUnappliedPaymentStatus,
} from "@owneverything/contracts";

export const billingCounters = pgTable(
  "billing_counters",
  {
    organizationId: text("organization_id").notNull(),
    counterKey: text("counter_key").notNull(),
    lastNumber: integer("last_number").notNull().default(0),
  },
  (t) => [
    primaryKey({
      name: "billing_counters_pk",
      columns: [t.organizationId, t.counterKey],
    }),
    check("billing_counters_last_number_chk", sql`${t.lastNumber} >= 0`),
  ],
);

export const billingInvoices = pgTable(
  "billing_invoices",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    invoiceNumber: text("invoice_number").notNull(),
    companyId: uuid("company_id").notNull(),
    contactId: uuid("contact_id"),
    status: text("status").$type<BillingInvoiceStatus>().notNull().default("draft"),
    currency: text("currency").notNull(),
    issueDate: text("issue_date").notNull(),
    dueDate: text("due_date").notNull(),
    subtotalMinor: bigint("subtotal_minor", { mode: "number" }).notNull(),
    totalMinor: bigint("total_minor", { mode: "number" }).notNull(),
    paidMinor: bigint("paid_minor", { mode: "number" }).notNull().default(0),
    balanceDueMinor: bigint("balance_due_minor", { mode: "number" }).notNull(),
    lineItems: jsonb("line_items").$type<BillingLineItem[]>().notNull(),
    note: text("note"),
    recipientEmail: text("recipient_email"),
    recipientName: text("recipient_name"),
    paymentLinkUrl: text("payment_link_url"),
    paymentLinkProviderId: text("payment_link_provider_id"),
    paymentLinkStatus: text("payment_link_status")
      .$type<BillingPaymentLinkStatus>()
      .notNull()
      .default("none"),
    paymentLinkGeneration: integer("payment_link_generation").notNull().default(0),
    paymentLinkRequestKey: text("payment_link_request_key"),
    paymentLinkDeactivateId: text("payment_link_deactivate_id"),
    paymentLinkAttemptedByActorKind: text("payment_link_attempted_by_actor_kind"),
    paymentLinkAttemptedByActorId: text("payment_link_attempted_by_actor_id"),
    paymentLinkLeaseExpiresAt: text("payment_link_lease_expires_at"),
    paymentLinkLeaseToken: uuid("payment_link_lease_token"),
    paymentLinkErrorCode: text("payment_link_error_code"),
    emailStatus: text("email_status")
      .$type<BillingEmailStatus>()
      .notNull()
      .default("none"),
    emailMessageId: text("email_message_id"),
    emailProvider: text("email_provider"),
    emailAttemptedByActorKind: text("email_attempted_by_actor_kind"),
    emailAttemptedByActorId: text("email_attempted_by_actor_id"),
    emailLeaseExpiresAt: text("email_lease_expires_at"),
    emailLeaseToken: uuid("email_lease_token"),
    emailErrorCode: text("email_error_code"),
    executionAuthorizationId: uuid("execution_authorization_id"),
    paymentLinkExecutionAuthorizationId: uuid(
      "payment_link_execution_authorization_id",
    ),
    version: integer("version").notNull().default(1),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    sentAt: text("sent_at"),
    paidAt: text("paid_at"),
    voidedAt: text("voided_at"),
  },
  (t) => [
    primaryKey({
      name: "billing_invoices_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "billing_invoices_company_fk",
      columns: [t.organizationId, t.companyId],
      foreignColumns: [companies.organizationId, companies.id],
    }).onDelete("restrict"),
    foreignKey({
      name: "billing_invoices_contact_fk",
      columns: [t.organizationId, t.contactId],
      foreignColumns: [contacts.organizationId, contacts.id],
    }).onDelete("set null"),
    uniqueIndex("billing_invoices_number_uidx").on(
      t.organizationId,
      t.invoiceNumber,
    ),
    index("billing_invoices_status_due_idx").on(
      t.organizationId,
      t.status,
      t.dueDate,
      t.id,
    ),
    index("billing_invoices_company_idx").on(
      t.organizationId,
      t.companyId,
      t.id,
    ),
    index("billing_invoices_updated_idx").on(
      t.organizationId,
      t.updatedAt,
      t.id,
    ),
    index("billing_invoices_email_status_idx").on(
      t.organizationId,
      t.emailStatus,
      t.emailLeaseExpiresAt,
    ),
    index("billing_invoices_payment_link_status_idx").on(
      t.organizationId,
      t.paymentLinkStatus,
      t.paymentLinkLeaseExpiresAt,
    ),
    index("billing_invoices_deactivate_idx")
      .on(t.organizationId, t.paymentLinkDeactivateId)
      .where(sql`${t.paymentLinkDeactivateId} is not null`),
    check("billing_invoices_subtotal_chk", sql`${t.subtotalMinor} >= 0`),
    check("billing_invoices_total_chk", sql`${t.totalMinor} >= 0`),
    check("billing_invoices_paid_chk", sql`${t.paidMinor} >= 0`),
    check("billing_invoices_balance_due_chk", sql`${t.balanceDueMinor} >= 0`),
    check(
      "billing_invoices_balance_eq_chk",
      sql`${t.balanceDueMinor} = ${t.totalMinor} - ${t.paidMinor}`,
    ),
    check(
      "billing_invoices_status_chk",
      sql`${t.status} in ('draft', 'sent', 'partially_paid', 'paid', 'void')`,
    ),
    check(
      "billing_invoices_payment_link_status_chk",
      sql`${t.paymentLinkStatus} in ('none', 'queued', 'created', 'failed')`,
    ),
    check(
      "billing_invoices_email_status_chk",
      sql`${t.emailStatus} in ('none', 'queued', 'sending', 'sent', 'rejected', 'failed', 'blocked')`,
    ),
    check("billing_invoices_version_chk", sql`${t.version} >= 1`),
  ],
);

export const billingPayments = pgTable(
  "billing_payments",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    invoiceId: uuid("invoice_id").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    method: text("method").$type<BillingPaymentMethod>().notNull(),
    externalRef: text("external_ref"),
    note: text("note"),
    receivedAt: text("received_at").notNull(),
    createdBy: text("created_by"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [
    primaryKey({
      name: "billing_payments_pk",
      columns: [t.organizationId, t.id],
    }),
    foreignKey({
      name: "billing_payments_invoice_fk",
      columns: [t.organizationId, t.invoiceId],
      foreignColumns: [billingInvoices.organizationId, billingInvoices.id],
    }).onDelete("cascade"),
    index("billing_payments_invoice_idx").on(
      t.organizationId,
      t.invoiceId,
      t.receivedAt,
      t.id,
    ),
    uniqueIndex("billing_payments_external_ref_uidx")
      .on(t.organizationId, t.externalRef)
      .where(sql`${t.externalRef} is not null`),
    check("billing_payments_amount_chk", sql`${t.amountMinor} > 0`),
    check(
      "billing_payments_method_chk",
      sql`${t.method} in ('manual', 'card', 'ach', 'wire', 'other')`,
    ),
  ],
);

export const billingUnappliedPayments = pgTable(
  "billing_unapplied_payments",
  {
    organizationId: text("organization_id").notNull(),
    id: uuid("id").notNull(),
    invoiceId: uuid("invoice_id"),
    externalRef: text("external_ref").notNull(),
    amountMinor: bigint("amount_minor", { mode: "number" }).notNull(),
    currency: text("currency").notNull(),
    method: text("method").$type<BillingPaymentMethod>().notNull(),
    reason: text("reason").$type<BillingUnappliedPaymentReason>().notNull(),
    status: text("status")
      .$type<BillingUnappliedPaymentStatus>()
      .notNull()
      .default("open"),
    resolutionNote: text("resolution_note"),
    receivedAt: text("received_at").notNull(),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
    resolvedAt: text("resolved_at"),
    resolvedBy: text("resolved_by"),
  },
  (t) => [
    primaryKey({
      name: "billing_unapplied_payments_pk",
      columns: [t.organizationId, t.id],
    }),
    uniqueIndex("billing_unapplied_payments_external_ref_uidx").on(
      t.organizationId,
      t.externalRef,
    ),
    index("billing_unapplied_payments_status_idx").on(
      t.organizationId,
      t.status,
      t.receivedAt,
      t.id,
    ),
    index("billing_unapplied_payments_invoice_idx").on(
      t.organizationId,
      t.invoiceId,
      t.id,
    ),
    check("billing_unapplied_payments_amount_chk", sql`${t.amountMinor} > 0`),
    check(
      "billing_unapplied_payments_method_chk",
      sql`${t.method} in ('manual', 'card', 'ach', 'wire', 'other')`,
    ),
    check(
      "billing_unapplied_payments_status_chk",
      sql`${t.status} in ('open', 'resolved')`,
    ),
  ],
);
