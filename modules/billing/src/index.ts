import {
  billingEvents,
  PLUGIN_API_VERSION,
  type PluginManifest,
} from "@owneverything/contracts";

/** Service identity for the outbound invoice email worker (`billing:mail`). */
export const BILLING_EMAIL_WORKER = "billing.email.worker";

/** Service identity for the payment link creation worker (`billing:mail`). */
export const BILLING_PAYMENT_LINK_WORKER = "billing.paymentLink.worker";

/** Service identity for the signed inbound payment webhook (`billing:manage`). */
export const BILLING_WEBHOOK_SERVICE = "billing.webhook";

export const events = billingEvents;

export const manifest: PluginManifest = {
  name: "billing",
  version: "0.5.0",
  apiVersion: `^${PLUGIN_API_VERSION}`,
  description:
    "Invoices, minor-unit line items, hosted payment links, outbound invoice email, and payment tracking.",
  entities: ["customer", "person"],
  permissions: [
    "billing:read",
    "billing:write",
    "billing:send",
    "billing:manage",
    "billing:mail",
  ],
  actions: [
    "billing.invoice.list",
    "billing.invoice.get",
    "billing.invoice.create",
    "billing.invoice.update",
    "billing.invoice.send",
    "billing.invoice.createPaymentLink",
    "billing.invoice.recordPayment",
    "billing.invoice.void",
    "billing.payment.recordUnapplied",
    "billing.unappliedPayment.list",
    "billing.unappliedPayment.resolve",
    "billing.email.pending",
    "billing.email.claim",
    "billing.email.authorize",
    "billing.email.finish",
    "billing.paymentLink.pending",
    "billing.paymentLink.claim",
    "billing.paymentLink.authorize",
    "billing.paymentLink.finish",
  ],
  publishes: billingEvents.map((event) => event.type),
  subscribes: [],
};
