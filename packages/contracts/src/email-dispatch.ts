import { z } from "zod";
import { EmailAddress, EmailDisplayName } from "./email.ts";
import { definePort } from "./ports.ts";

/**
 * Narrow transactional dispatch port for workspace modules (ADR 0023, ADR 0036).
 * Modules must never resolve `EmailOutboundPort` (`email.outbound`) or
 * `EmailBulkPort` (`email.bulk`) directly; core owns the two-transaction
 * claim-then-send chokepoint, sender-bound mail lanes, and suppression ledger.
 */

export const SuppressionScope = z.enum(["marketing_all", "outbound", "broadcast"]);
export type SuppressionScope = z.infer<typeof SuppressionScope>;

export const EmailDispatchStatus = z.enum([
  "sent",
  "queued",
  "deferred",
  "suppressed",
  "rejected",
  "uncertain",
]);
export type EmailDispatchStatus = z.infer<typeof EmailDispatchStatus>;

export const TransactionalHeaders = z.strictObject({
  "List-Unsubscribe": z
    .string()
    .max(1000)
    .regex(/^[^\r\n]*$/, "Use a single line")
    .optional(),
  "List-Unsubscribe-Post": z.literal("List-Unsubscribe=One-Click").optional(),
});
export type TransactionalHeaders = z.infer<typeof TransactionalHeaders>;

export const EmailDispatchCheckInput = z.strictObject({
  organizationId: z.string().min(1).max(200),
  email: EmailAddress,
  scopes: z.array(SuppressionScope).min(1).max(10),
});
export type EmailDispatchCheckInput = z.infer<typeof EmailDispatchCheckInput>;

export const EmailDispatchTransactionalInput = z.strictObject({
  organizationId: z.string().min(1).max(200),
  senderAddress: EmailAddress,
  fromName: EmailDisplayName.nullable().optional(),
  to: EmailAddress,
  replyTo: EmailAddress.optional(),
  subject: z.string().min(1).max(998).regex(/^[^\r\n]*$/, "Use a single line"),
  text: z.string().min(1).max(20000),
  html: z.string().max(100000).optional(),
  idempotencyKey: z.string().min(1).max(200),
  headers: TransactionalHeaders.optional(),
  checkSuppressionScopes: z.array(SuppressionScope).max(10).optional(),
});
export type EmailDispatchTransactionalInput = z.infer<
  typeof EmailDispatchTransactionalInput
>;

export interface CoreEmailDispatch {
  checkSuppression(
    db: unknown,
    input: {
      organizationId: string;
      email: string;
      scopes: readonly SuppressionScope[];
    },
  ): Promise<{
    suppressed: boolean;
    scope?: SuppressionScope;
    reason?: string;
  }>;
  dispatchTransactional(
    db: unknown,
    input: {
      organizationId: string;
      senderAddress: string;
      fromName?: string | null;
      to: string;
      replyTo?: string;
      subject: string;
      text: string;
      html?: string;
      idempotencyKey: string;
      headers?: TransactionalHeaders;
      checkSuppressionScopes?: readonly SuppressionScope[];
    },
  ): Promise<{
    status: EmailDispatchStatus;
    providerMessageId?: string | null;
    code?: string;
  }>;
}

export const EmailDispatchPort = definePort<CoreEmailDispatch>(
  "workspace.email-dispatch",
  "experimental",
);
