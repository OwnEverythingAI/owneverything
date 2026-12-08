import { z } from "zod";
import { definePort } from "./ports.ts";

export const PaymentsCustomerSummary = z.strictObject({
  id: z.string().min(1).max(200),
  name: z.string().max(200).nullable(),
  email: z.string().max(320).nullable(),
  currency: z.string().min(3).max(3).nullable(),
});
export type PaymentsCustomerSummary = z.infer<typeof PaymentsCustomerSummary>;

export const PaymentsInvoiceSummary = z.strictObject({
  id: z.string().min(1).max(200),
  customerId: z.string().min(1).max(200),
  status: z.enum(["draft", "open", "paid", "void", "uncollectible"]),
  amountDueMinor: z.number().int().nonnegative(),
  amountPaidMinor: z.number().int().nonnegative(),
  currency: z.string().min(3).max(3),
  hostedUrl: z.url().nullable(),
  createdAt: z.iso.datetime(),
});
export type PaymentsInvoiceSummary = z.infer<typeof PaymentsInvoiceSummary>;

/**
 * Domain-shaped payments and billing boundary (Stripe, Braintree, etc.)
 * introduced behind ADR 0023. Adapters run outside database transactions.
 */
export interface PaymentsProvider {
  getCustomer(input: {
    organizationId: string;
    customerId: string;
  }): Promise<PaymentsCustomerSummary | null>;
  listInvoices(input: {
    organizationId: string;
    customerId: string;
    limit?: number;
  }): Promise<PaymentsInvoiceSummary[]>;
  createPaymentLink(input: {
    organizationId: string;
    amountMinor: number;
    currency: string;
    description: string;
    idempotencyKey: string;
    metadata?: Record<string, string>;
  }): Promise<{ id: string; url: string }>;
}

export const PaymentsProviderPort = definePort<PaymentsProvider>(
  "payments.provider",
  "experimental",
);
