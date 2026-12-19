import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { and, desc, eq, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { z } from "zod";
import {
  BillingCurrency,
  BillingInvoiceDetailView,
  BillingInvoicePage,
  BillingInvoiceSummaryView,
  BillingInvoiceView,
  BillingPaymentMethod,
  BillingPaymentView,
  BillingUnappliedPaymentPage,
  BillingUnappliedPaymentReason,
  BillingUnappliedPaymentView,
  CreateBillingInvoice,
  CreateBillingPaymentLink,
  ExecutionAuthorizationPort,
  GetBillingInvoice,
  ListBillingInvoices,
  ListBillingUnappliedPayments,
  PaymentsProviderPort,
  RecordBillingPayment,
  ResolveBillingUnappliedPayment,
  SendBillingInvoice,
  UpdateBillingInvoice,
  VoidBillingInvoice,
  type ApprovalSummary,
} from "@owneverything/contracts";
import {
  ActionError,
  companies,
  contacts,
  hasEmailOutboundPort,
  isSendBarrierActive,
  requireWorkspaceMember,
  workspaceRole,
  type ActionContext,
  type AgentPresentation,
  type ServerPlugin,
} from "@owneverything/core";
import {
  BILLING_WEBHOOK_SERVICE,
  events,
  manifest,
} from "./index.ts";
import { migrateBilling } from "./migrate.ts";
import {
  billingCounters,
  billingInvoices,
  billingPayments,
  billingUnappliedPayments,
} from "./schema.ts";
import {
  addDaysToIsoDate,
  billingConfiguration,
  buildPaymentLinkRequestKey,
  computeLineItems,
  eventPublisher,
  formatMinorUnits,
  invoiceTouches,
  loadInvoice,
  nowIso,
  presentInvoice,
  presentInvoiceDetail,
  presentPayment,
  presentUnappliedPayment,
  todayIsoDate,
  type BillingServerPluginConfig,
  type InvoiceRow,
} from "./store.ts";
import {
  buildInvoiceEmailBody,
  installBillingWorkerActions,
  runBillingEmailOnce,
  runBillingPaymentLinkOnce,
} from "./workers.ts";

export {
  BILLING_EMAIL_WORKER,
  BILLING_PAYMENT_LINK_WORKER,
  BILLING_WEBHOOK_SERVICE,
  events,
  manifest,
} from "./index.ts";
export type {
  BillingRolePermissions,
  BillingServerPluginConfig,
} from "./store.ts";
export { migrateBilling } from "./migrate.ts";
export { runBillingEmailOnce, runBillingPaymentLinkOnce } from "./workers.ts";

const CURSOR_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)~([0-9a-f-]{36})$/;

const RecordBillingPaymentResult = z.strictObject({
  invoice: BillingInvoiceView,
  payment: BillingPaymentView,
  duplicate: z.boolean(),
});

const CONCISE_INVOICE_FIELDS = [
  "id",
  "invoiceNumber",
  "companyId",
  "contactId",
  "status",
  "currency",
  "issueDate",
  "dueDate",
  "totalMinor",
  "paidMinor",
  "balanceDueMinor",
  "paymentLinkStatus",
  "emailStatus",
  "version",
  "updatedAt",
] as const satisfies readonly (keyof z.infer<typeof BillingInvoiceSummaryView>)[];

const AgentBillingInvoiceRow = BillingInvoiceView.partial().required({
  id: true,
  invoiceNumber: true,
  companyId: true,
  status: true,
  currency: true,
  issueDate: true,
  dueDate: true,
  totalMinor: true,
  paidMinor: true,
  balanceDueMinor: true,
  paymentLinkStatus: true,
  emailStatus: true,
  version: true,
  updatedAt: true,
});

const AgentBillingInvoicePage = z.strictObject({
  rows: z.array(AgentBillingInvoiceRow),
  nextCursor: z.string().nullable(),
});

type BillingInvoicePageValue = z.infer<typeof BillingInvoicePage>;

/** Invoices as an AI client reads them over MCP (ADR 0076). */
export const invoicesForAgents: AgentPresentation<
  z.infer<typeof ListBillingInvoices>,
  BillingInvoicePageValue
> = {
  defaults: { limit: 25 },
  output: AgentBillingInvoicePage,
  present(page, { detail }) {
    if (detail === "detailed") return page;
    return {
      ...page,
      rows: page.rows.map((row) =>
        Object.fromEntries(
          CONCISE_INVOICE_FIELDS.map((key) => [key, row[key]] as const).filter(
            ([, value]) => value !== null && value !== undefined,
          ),
        ),
      ),
    };
  },
};

async function requireMemberReader(ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    await requireWorkspaceMember(ctx);
  }
}

async function requireMemberWriter(ctx: ActionContext) {
  if (ctx.actor.kind === "user") {
    const role = await requireWorkspaceMember(ctx);
    if (role === "viewer") {
      throw new ActionError("FORBIDDEN", "An owner or editor is required");
    }
  }
}

async function resolveSendActor(
  ctx: ActionContext,
  rolePermissions?: BillingServerPluginConfig["rolePermissions"],
  options?: {
    allowUnapprovedAutomation?: boolean;
    ports?: Parameters<ServerPlugin["install"]>[0]["ports"];
  },
): Promise<{ kind: string; id: string }> {
  if (ctx.approvedBy) {
    const approverRole = await workspaceRole(
      ctx.tx,
      ctx.organizationId,
      ctx.approvedBy,
    );
    if (approverRole !== "owner" && approverRole !== "editor") {
      throw new ActionError("FORBIDDEN", "An owner or editor must approve");
    }
    if (
      rolePermissions &&
      (!rolePermissions[approverRole].includes("billing:send") ||
        !rolePermissions[approverRole].includes("billing:read"))
    ) {
      throw new ActionError("FORBIDDEN", "Approver lacks billing send permission");
    }
    return { kind: "user", id: ctx.approvedBy };
  }
  if (ctx.actor.kind === "user") {
    const role = await requireWorkspaceMember(ctx);
    if (role === "viewer") {
      throw new ActionError("FORBIDDEN", "An owner or editor is required");
    }
    if (ctx.actor.automation && !options?.allowUnapprovedAutomation) {
      if (!ctx.executionAuthorizationId || !options?.ports) {
        throw new ActionError(
          "FORBIDDEN",
          "Automation invoice sends require human confirmation",
        );
      }
      const authPort = options.ports.get(ExecutionAuthorizationPort);
      if (!authPort) {
        throw new ActionError(
          "FORBIDDEN",
          "Automation invoice sends require human confirmation",
        );
      }
      const authRes = await authPort.verifyInTx(ctx.tx, {
        organizationId: ctx.organizationId,
        executionAuthorizationId: ctx.executionAuthorizationId,
        action: "billing.invoice.send",
        expectedResponsibleMemberId: ctx.actor.id,
        requireUnpausedGrant: true,
      });
      if (
        !authRes.ok ||
        (authRes.basis !== "policy_grant" && authRes.basis !== "veto_elapsed")
      ) {
        throw new ActionError(
          "FORBIDDEN",
          "Automation invoice sends require human confirmation",
        );
      }
      const grantRole = await workspaceRole(
        ctx.tx,
        ctx.organizationId,
        authRes.responsibleMemberId,
      );
      if (grantRole !== "owner" && grantRole !== "editor") {
        throw new ActionError("FORBIDDEN", "An owner or editor is required");
      }
      if (
        rolePermissions &&
        (!rolePermissions[grantRole].includes("billing:send") ||
          !rolePermissions[grantRole].includes("billing:read"))
      ) {
        throw new ActionError("FORBIDDEN", "Actor lacks billing send permission");
      }
      return { kind: "user", id: authRes.responsibleMemberId };
    }
    return { kind: "user", id: ctx.actor.id };
  }
  if (ctx.actor.kind === "agent") {
    return { kind: "agent", id: ctx.actor.id };
  }
  throw new ActionError(
    "FORBIDDEN",
    "A member or an approved agent must initiate invoice delivery",
  );
}

async function verifyCompanyInOrg(
  ctx: ActionContext,
  companyId: string,
): Promise<void> {
  const [company] = await ctx.tx
    .select({ id: companies.id })
    .from(companies)
    .where(
      and(
        eq(companies.organizationId, ctx.organizationId),
        eq(companies.id, companyId),
      ),
    )
    .limit(1);
  if (!company) {
    throw new ActionError(
      "INVALID_INPUT",
      "Company is not available in this workspace",
    );
  }
}

async function verifyContactInOrg(
  ctx: ActionContext,
  contactId: string | null | undefined,
  companyId: string,
): Promise<void> {
  if (!contactId) return;
  const [contact] = await ctx.tx
    .select({ id: contacts.id, companyId: contacts.companyId })
    .from(contacts)
    .where(
      and(
        eq(contacts.organizationId, ctx.organizationId),
        eq(contacts.id, contactId),
      ),
    )
    .limit(1);
  if (!contact) {
    throw new ActionError(
      "INVALID_INPUT",
      "Contact is not available in this workspace",
    );
  }
  if (contact.companyId && contact.companyId !== companyId) {
    throw new ActionError(
      "INVALID_INPUT",
      "Contact belongs to a different company",
    );
  }
}

function buildSendApprovalSummary(
  invoice: InvoiceRow,
  recipientEmail: string | null,
  createPaymentLink: boolean,
  warning: string | null,
): ApprovalSummary {
  return {
    record: { module: "billing", type: "invoice", id: invoice.id },
    fields: [
      { label: "Invoice", value: invoice.invoiceNumber },
      {
        label: "Recipient",
        value: (recipientEmail ?? "Missing recipient email").slice(0, 500),
      },
      {
        label: "Total",
        value: formatMinorUnits(invoice.totalMinor, invoice.currency),
      },
      { label: "Due date", value: invoice.dueDate },
      {
        label: "Payment link",
        value: createPaymentLink ? "Create if needed" : "Do not create",
      },
    ],
    excerpt: invoice.note ? invoice.note.slice(0, 1500) : null,
    excerptCut: Boolean(invoice.note && invoice.note.length > 1500),
    warning: warning ? warning.slice(0, 300) : null,
  };
}

async function loadInvoicePolicyFacts(
  ctx: ActionContext,
  invoiceId: string,
  overrideAmountMinor?: number,
): Promise<Record<string, unknown>> {
  const [invoice] = await ctx.tx
    .select({
      totalMinor: billingInvoices.totalMinor,
      currency: billingInvoices.currency,
    })
    .from(billingInvoices)
    .where(
      and(
        eq(billingInvoices.organizationId, ctx.organizationId),
        eq(billingInvoices.id, invoiceId),
      ),
    )
    .limit(1)
    .for("update");
  if (!invoice) return {};
  return {
    amountMinor: overrideAmountMinor ?? invoice.totalMinor,
    currency: invoice.currency,
  };
}

export function createBillingServerPlugin(
  config: BillingServerPluginConfig = {},
): ServerPlugin {
  return {
    manifest,
    migrate: migrateBilling,
    migrationsFolder: fileURLToPath(new URL("../drizzle", import.meta.url)),
    install(context) {
      const { actions, bus } = context;
      const publish = eventPublisher(bus);

      installBillingWorkerActions(context, config, publish);

      context.workers?.register(manifest.name, {
        id: "email-deliveries",
        description: "Send queued invoice emails outside DB transactions.",
        idleIntervalMs: 2000,
        busyIntervalMs: 250,
        wakeActions: [
          "workspace.suppression.reconcile",
          "workspace.email.barrier.clear",
        ],
        readiness({ ports }) {
          if (!config.rolePermissions) {
            return {
              ready: false,
              reason: "Billing was composed without the installation role map",
            };
          }
          if (!hasEmailOutboundPort(ports)) {
            return { ready: false, reason: "No email adapter is composed" };
          }
          return { ready: true };
        },
        async nextWakeAt({ db, organizationId, ports }) {
          if (!config.rolePermissions || !hasEmailOutboundPort(ports)) {
            return null;
          }
          if (!(await isSendBarrierActive(db, organizationId))) {
            const [queued] = await db
              .select({ id: billingInvoices.id })
              .from(billingInvoices)
              .where(
                and(
                  eq(billingInvoices.organizationId, organizationId),
                  eq(billingInvoices.emailStatus, "queued"),
                  ne(billingInvoices.paymentLinkStatus, "queued"),
                ),
              )
              .limit(1);
            if (queued) return new Date(0);
          }

          const [row] = await db
            .select({
              nextLease: sql<string | null>`min(${billingInvoices.emailLeaseExpiresAt})`,
            })
            .from(billingInvoices)
            .where(
              and(
                eq(billingInvoices.organizationId, organizationId),
                eq(billingInvoices.emailStatus, "sending"),
                isNotNull(billingInvoices.emailLeaseExpiresAt),
              ),
            );
          if (!row?.nextLease) return null;
          const ms = Date.parse(row.nextLease);
          return Number.isNaN(ms) ? null : new Date(ms);
        },
        runOnce: ({ runtime, db, ports, organizationId, signal }) =>
          runBillingEmailOnce({ runtime, db, ports }, organizationId, {
            signal,
          }),
      });

      context.workers?.register(manifest.name, {
        id: "payment-links",
        description:
          "Create hosted payment links for queued invoices outside DB transactions.",
        idleIntervalMs: 2000,
        busyIntervalMs: 250,
        readiness() {
          if (!config.rolePermissions) {
            return {
              ready: false,
              reason: "Billing was composed without the installation role map",
            };
          }
          return { ready: true };
        },
        async nextWakeAt({ db, organizationId }) {
          if (!config.rolePermissions) return null;
          const [readyWork] = await db
            .select({ id: billingInvoices.id })
            .from(billingInvoices)
            .where(
              and(
                eq(billingInvoices.organizationId, organizationId),
                isNull(billingInvoices.paymentLinkLeaseToken),
                or(
                  eq(billingInvoices.paymentLinkStatus, "queued"),
                  isNotNull(billingInvoices.paymentLinkDeactivateId),
                ),
              ),
            )
            .limit(1);
          if (readyWork) return new Date(0);

          const [row] = await db
            .select({
              nextLease: sql<string | null>`min(${billingInvoices.paymentLinkLeaseExpiresAt})`,
            })
            .from(billingInvoices)
            .where(
              and(
                eq(billingInvoices.organizationId, organizationId),
                isNotNull(billingInvoices.paymentLinkLeaseToken),
                isNotNull(billingInvoices.paymentLinkLeaseExpiresAt),
              ),
            );
          if (!row?.nextLease) return null;
          const ms = Date.parse(row.nextLease);
          return Number.isNaN(ms) ? null : new Date(ms);
        },
        runOnce: ({ runtime, db, ports, organizationId, signal }) =>
          runBillingPaymentLinkOnce({ runtime, db, ports }, organizationId, {
            signal,
            ...(config.stripeApiBaseUrl
              ? { stripeApiBaseUrl: config.stripeApiBaseUrl }
              : {}),
          }),
      });

      actions.register("billing", {
        name: "billing.invoice.list",
        description:
          "List workspace invoices newest first with optional status/company filters.",
        permission: "billing:read",
        mutation: false,
        riskTier: "read",
        agent: invoicesForAgents,
        input: ListBillingInvoices,
        output: BillingInvoicePage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          let cursorClause: ReturnType<typeof or> | undefined;
          if (input.cursor) {
            const match = CURSOR_PATTERN.exec(input.cursor);
            if (!match) {
              throw new ActionError("INVALID_INPUT", "Invalid pagination cursor");
            }
            const [, updatedAt, id] = match;
            cursorClause = or(
              lt(billingInvoices.updatedAt, updatedAt!),
              and(
                eq(billingInvoices.updatedAt, updatedAt!),
                lt(billingInvoices.id, id!),
              ),
            );
          }

          const rows = await ctx.tx
            .select()
            .from(billingInvoices)
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                input.status ? eq(billingInvoices.status, input.status) : undefined,
                input.companyId
                  ? eq(billingInvoices.companyId, input.companyId)
                  : undefined,
                cursorClause,
              ),
            )
            .orderBy(desc(billingInvoices.updatedAt), desc(billingInvoices.id))
            .limit(input.limit + 1);

          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const last = pageRows[pageRows.length - 1];
          const nextCursor =
            hasMore && last ? `${last.updatedAt}~${last.id}` : null;

          return {
            rows: pageRows.map(presentInvoice),
            nextCursor,
          };
        },
      });

      actions.register("billing", {
        name: "billing.invoice.get",
        description:
          "Get a single workspace invoice with its line items and recorded payments.",
        permission: "billing:read",
        mutation: false,
        riskTier: "read",
        input: GetBillingInvoice,
        output: BillingInvoiceDetailView,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          const invoice = await loadInvoice(ctx, input.id);
          const payments = await ctx.tx
            .select()
            .from(billingPayments)
            .where(
              and(
                eq(billingPayments.organizationId, ctx.organizationId),
                eq(billingPayments.invoiceId, invoice.id),
              ),
            )
            .orderBy(
              desc(billingPayments.receivedAt),
              desc(billingPayments.id),
            );
          return presentInvoiceDetail(invoice, payments);
        },
      });

      actions.register("billing", {
        name: "billing.invoice.create",
        description:
          "Create a draft invoice with atomic sequential INV-N numbering and minor-unit line items.",
        permission: "billing:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: CreateBillingInvoice,
        output: BillingInvoiceView,
        touches: invoiceTouches,
        authorize: async (_, ctx) => requireMemberWriter(ctx),
        handler: async (input, ctx) => {
          await verifyCompanyInOrg(ctx, input.companyId);
          await verifyContactInOrg(ctx, input.contactId, input.companyId);

          const defaults = await billingConfiguration(
            ctx.tx,
            ctx.organizationId,
          );
          const currency = input.currency ?? defaults.defaultCurrency;
          const issueDate = input.issueDate ?? todayIsoDate();
          const dueDate =
            input.dueDate ?? addDaysToIsoDate(issueDate, defaults.defaultDueDays);
          if (dueDate < issueDate) {
            throw new ActionError(
              "INVALID_INPUT",
              "dueDate must be on or after issueDate",
            );
          }

          const note =
            input.note !== undefined
              ? input.note && input.note.trim()
                ? input.note.trim()
                : null
              : defaults.paymentTermsNote;

          const { lineItems, subtotalMinor, totalMinor } = computeLineItems(
            input.lineItems,
          );

          const [counter] = await ctx.tx
            .insert(billingCounters)
            .values({
              organizationId: ctx.organizationId,
              counterKey: "invoice",
              lastNumber: 1,
            })
            .onConflictDoUpdate({
              target: [
                billingCounters.organizationId,
                billingCounters.counterKey,
              ],
              set: { lastNumber: sql`${billingCounters.lastNumber} + 1` },
            })
            .returning({ lastNumber: billingCounters.lastNumber });

          const invoiceNumber = `INV-${counter!.lastNumber}`;
          const now = nowIso();
          const [created] = await ctx.tx
            .insert(billingInvoices)
            .values({
              organizationId: ctx.organizationId,
              id: randomUUID(),
              invoiceNumber,
              companyId: input.companyId,
              contactId: input.contactId ?? null,
              status: "draft",
              currency,
              issueDate,
              dueDate,
              subtotalMinor,
              totalMinor,
              paidMinor: 0,
              balanceDueMinor: totalMinor,
              lineItems,
              note,
              recipientEmail: input.recipientEmail ?? null,
              recipientName: input.recipientName ?? null,
              paymentLinkStatus: "none",
              emailStatus: "none",
              version: 1,
              createdAt: now,
              updatedAt: now,
            })
            .returning();

          const view = presentInvoice(created!);
          await publish(
            "billing.invoice.created",
            view.id,
            {
              invoiceId: view.id,
              invoiceNumber: view.invoiceNumber,
              companyId: view.companyId,
              status: view.status,
              currency: view.currency,
              totalMinor: view.totalMinor,
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("billing", {
        name: "billing.invoice.update",
        description:
          "Update a draft invoice's metadata or line items with optional optimistic version check.",
        permission: "billing:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: UpdateBillingInvoice,
        output: BillingInvoiceView,
        touches: invoiceTouches,
        authorize: async (_, ctx) => requireMemberWriter(ctx),
        handler: async (input, ctx) => {
          const current = await loadInvoice(ctx, input.id, true);
          if (current.status !== "draft") {
            throw new ActionError(
              "CONFLICT",
              "Only draft invoices can be updated",
            );
          }
          if (
            input.expectedVersion !== undefined &&
            current.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }

          if (input.contactId !== undefined) {
            await verifyContactInOrg(ctx, input.contactId, current.companyId);
          }

          const nextIssueDate = input.issueDate ?? current.issueDate;
          const nextDueDate = input.dueDate ?? current.dueDate;
          if (nextDueDate < nextIssueDate) {
            throw new ActionError(
              "INVALID_INPUT",
              "dueDate must be on or after issueDate",
            );
          }

          const computed = input.lineItems
            ? computeLineItems(input.lineItems)
            : {
                lineItems: current.lineItems,
                subtotalMinor: current.subtotalMinor,
                totalMinor: current.totalMinor,
              };

          const now = nowIso();
          const [updated] = await ctx.tx
            .update(billingInvoices)
            .set({
              ...(input.contactId !== undefined
                ? { contactId: input.contactId }
                : {}),
              ...(input.currency !== undefined
                ? { currency: input.currency }
                : {}),
              issueDate: nextIssueDate,
              dueDate: nextDueDate,
              ...(input.recipientEmail !== undefined
                ? { recipientEmail: input.recipientEmail }
                : {}),
              ...(input.recipientName !== undefined
                ? { recipientName: input.recipientName }
                : {}),
              ...(input.note !== undefined
                ? {
                    note:
                      input.note && input.note.trim()
                        ? input.note.trim()
                        : null,
                  }
                : {}),
              lineItems: computed.lineItems,
              subtotalMinor: computed.subtotalMinor,
              totalMinor: computed.totalMinor,
              balanceDueMinor: computed.totalMinor - current.paidMinor,
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                eq(billingInvoices.id, current.id),
                eq(billingInvoices.version, current.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }

          const view = presentInvoice(updated);
          await publish(
            "billing.invoice.updated",
            view.id,
            {
              invoiceId: view.id,
              invoiceNumber: view.invoiceNumber,
              status: view.status,
              currency: view.currency,
              totalMinor: view.totalMinor,
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("billing", {
        name: "billing.invoice.send",
        description:
          "Mark an invoice sent and queue outbound email (and optional payment link) for worker delivery.",
        permission: "billing:send",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        allowPolicyGrant: true,
        governanceCategories: ["money_movement"],
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        editableApprovalFields: [
          "recipientEmail",
          "recipientName",
          "createPaymentLink",
        ],
        input: SendBillingInvoice,
        output: BillingInvoiceView,
        touches: invoiceTouches,
        authorize: async (input, ctx) => {
          await resolveSendActor(ctx, config.rolePermissions, {
            allowUnapprovedAutomation: true,
          });
          const invoice = await loadInvoice(ctx, input.id);
          if (
            input.expectedVersion !== undefined &&
            invoice.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }
          if (invoice.status === "paid" || invoice.status === "void") {
            throw new ActionError(
              "CONFLICT",
              "Paid or voided invoices cannot be sent",
            );
          }
          if (invoice.totalMinor <= 0) {
            throw new ActionError(
              "CONFLICT",
              "Cannot send a zero-total invoice",
            );
          }
          if (
            invoice.emailStatus === "queued" ||
            invoice.emailStatus === "sending"
          ) {
            throw new ActionError(
              "CONFLICT",
              "Invoice email delivery is already queued or in progress",
            );
          }
          const recipient = input.recipientEmail ?? invoice.recipientEmail;
          if (!recipient) {
            throw new ActionError(
              "INVALID_INPUT",
              "Provide a recipientEmail before sending this invoice",
            );
          }
        },
        approvalPolicyFacts: async (input, ctx) => {
          const [invoice] = await ctx.tx
            .select({
              id: billingInvoices.id,
              totalMinor: billingInvoices.totalMinor,
              currency: billingInvoices.currency,
              recipientEmail: billingInvoices.recipientEmail,
            })
            .from(billingInvoices)
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                eq(billingInvoices.id, input.id),
              ),
            )
            .limit(1)
            .for("update");
          if (!invoice) return {};
          const settings = await billingConfiguration(
            ctx.tx,
            ctx.organizationId,
          );
          const recipient = input.recipientEmail ?? invoice.recipientEmail ?? null;
          return {
            amountMinor: invoice.totalMinor,
            currency: invoice.currency,
            externalSend: true,
            recipientCount: 1,
            recipientEmail: recipient ? recipient.trim().toLowerCase() : null,
            ...(settings.emailFromAddress
              ? { senderId: settings.emailFromAddress }
              : {}),
            targetRecordRef: {
              module: "billing",
              type: "invoice",
              id: invoice.id,
            },
          };
        },
        approvalSummary: async (input, ctx) => {
          const invoice = await loadInvoice(ctx, input.id);
          const recipient = input.recipientEmail ?? invoice.recipientEmail;
          let warning: string | null = null;
          if (
            input.expectedVersion !== undefined &&
            invoice.version !== input.expectedVersion
          ) {
            warning = "Invoice version changed since request was made.";
          } else if (invoice.status === "paid" || invoice.status === "void") {
            warning = `Invoice is ${invoice.status} and cannot be sent.`;
          } else if (invoice.totalMinor <= 0) {
            warning = "Zero-total invoices cannot be sent.";
          } else if (
            invoice.emailStatus === "queued" ||
            invoice.emailStatus === "sending"
          ) {
            warning = "Email delivery is already queued or in progress.";
          } else if (!recipient) {
            warning = "Recipient email is missing.";
          }
          return buildSendApprovalSummary(
            invoice,
            recipient,
            input.createPaymentLink !== false,
            warning,
          );
        },
        bindApprovalInput: async (input, ctx) => {
          if (input.expectedVersion !== undefined) return input;
          const invoice = await loadInvoice(ctx, input.id);
          return { ...input, expectedVersion: invoice.version };
        },
        approvalPreview: async (input, ctx) => {
          const invoice = await loadInvoice(ctx, input.id);
          const settings = await billingConfiguration(
            ctx.tx,
            ctx.organizationId,
          );
          const recipient = input.recipientEmail ?? invoice.recipientEmail;
          const paymentProviderConfigured =
            Boolean(context.ports.get(PaymentsProviderPort)) ||
            settings.hasProviderApiKey;
          const shouldCreateLink =
            input.createPaymentLink === true ||
            (input.createPaymentLink === undefined &&
              paymentProviderConfigured);
          const willCreatePaymentLink =
            shouldCreateLink &&
            invoice.paymentLinkStatus !== "created" &&
            invoice.paymentLinkStatus !== "queued" &&
            invoice.balanceDueMinor > 0;
          const previewInvoice = {
            ...invoice,
            status:
              invoice.status === "draft" ? ("sent" as const) : invoice.status,
          };
          return {
            sender: (
              settings.emailFromAddress ?? "Unconfigured billing sender"
            ).slice(0, 320),
            recipient: (recipient ?? "Missing recipient email").slice(0, 320),
            subject: `Invoice ${invoice.invoiceNumber}`.slice(0, 998),
            body: buildInvoiceEmailBody(previewInvoice, {
              pendingPaymentLinkNote:
                !invoice.paymentLinkUrl && willCreatePaymentLink,
            }),
            bodyFormat: "text" as const,
            mailLane: "transactional" as const,
          };
        },
        handler: async (input, ctx) => {
          const actor = await resolveSendActor(ctx, config.rolePermissions, {
            ports: context.ports,
          });
          const current = await loadInvoice(ctx, input.id, true);
          if (
            input.expectedVersion !== undefined &&
            current.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }
          if (current.status === "paid" || current.status === "void") {
            throw new ActionError(
              "CONFLICT",
              "Paid or voided invoices cannot be sent",
            );
          }
          if (current.totalMinor <= 0) {
            throw new ActionError(
              "CONFLICT",
              "Cannot send a zero-total invoice",
            );
          }
          if (
            current.emailStatus === "queued" ||
            current.emailStatus === "sending"
          ) {
            throw new ActionError(
              "CONFLICT",
              "Invoice email delivery is already queued or in progress",
            );
          }
          const recipientEmail =
            input.recipientEmail ?? current.recipientEmail ?? null;
          if (!recipientEmail) {
            throw new ActionError(
              "INVALID_INPUT",
              "Provide a recipientEmail before sending this invoice",
            );
          }
          const recipientName =
            input.recipientName ?? current.recipientName ?? null;
          const settings = await billingConfiguration(
            ctx.tx,
            ctx.organizationId,
          );
          if (ctx.executionAuthorizationId) {
            const authPort = context.ports.get(ExecutionAuthorizationPort);
            if (!authPort) {
              throw new ActionError(
                "CONFLICT",
                "Execution authorization service unavailable",
              );
            }
            const authRes = await authPort.verifyInTx(ctx.tx, {
              organizationId: ctx.organizationId,
              executionAuthorizationId: ctx.executionAuthorizationId,
              action: "billing.invoice.send",
              expectedTargetRecordRef: {
                module: "billing",
                type: "invoice",
                id: current.id,
              },
              ...(actor.kind === "user" && !ctx.approvedBy
                ? { expectedResponsibleMemberId: actor.id }
                : {}),
              requireUnpausedGrant: true,
            });
            if (!authRes.ok) {
              throw new ActionError("CONFLICT", authRes.reason);
            }
            if (authRes.factsJson != null) {
              const authAmount = authRes.factsJson["amountMinor"];
              if (
                authAmount !== undefined &&
                Number(authAmount) !== current.totalMinor
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Invoice amount changed after authorization",
                );
              }
              const authCurrency = authRes.factsJson["currency"];
              if (
                authCurrency !== undefined &&
                String(authCurrency) !== current.currency
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Invoice currency changed after authorization",
                );
              }
              const authRecipient = authRes.factsJson["recipientEmail"];
              if (
                authRecipient != null &&
                recipientEmail.trim().toLowerCase() !==
                  String(authRecipient).trim().toLowerCase()
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Invoice recipient changed after authorization",
                );
              }
              const authSender = authRes.factsJson["senderId"];
              if (
                authSender != null &&
                (settings.emailFromAddress ?? null) !== String(authSender)
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Billing sender changed after authorization",
                );
              }
            }
          }
          const paymentProviderConfigured =
            Boolean(context.ports.get(PaymentsProviderPort)) ||
            settings.hasProviderApiKey;
          const shouldCreateLink =
            input.createPaymentLink === true ||
            (input.createPaymentLink === undefined && paymentProviderConfigured);
          const queuePaymentLink =
            shouldCreateLink &&
            current.paymentLinkStatus !== "created" &&
            current.paymentLinkStatus !== "queued" &&
            current.balanceDueMinor > 0;
          const now = nowIso();
          const nextStatus = current.status === "draft" ? "sent" : current.status;
          const nextLinkGeneration =
            queuePaymentLink &&
            current.paymentLinkStatus === "failed" &&
            current.paymentLinkErrorCode !== "lease_expired"
              ? current.paymentLinkGeneration + 1
              : current.paymentLinkGeneration;
          const nextLinkRequestKey = queuePaymentLink
            ? buildPaymentLinkRequestKey(
                ctx.organizationId,
                current.id,
                current.balanceDueMinor,
                current.currency,
                nextLinkGeneration,
              )
            : null;

          const [updated] = await ctx.tx
            .update(billingInvoices)
            .set({
              status: nextStatus,
              sentAt: current.sentAt ?? now,
              recipientEmail,
              recipientName,
              emailStatus: "queued",
              emailAttemptedByActorKind: actor.kind,
              emailAttemptedByActorId: actor.id,
              emailLeaseToken: null,
              emailLeaseExpiresAt: null,
              emailErrorCode: null,
              executionAuthorizationId: ctx.executionAuthorizationId ?? null,
              ...(queuePaymentLink
                ? {
                    paymentLinkStatus: "queued" as const,
                    paymentLinkGeneration: nextLinkGeneration,
                    paymentLinkRequestKey: nextLinkRequestKey,
                    paymentLinkAttemptedByActorKind: actor.kind,
                    paymentLinkAttemptedByActorId: actor.id,
                    paymentLinkLeaseToken: null,
                    paymentLinkLeaseExpiresAt: null,
                    paymentLinkErrorCode: null,
                    paymentLinkExecutionAuthorizationId:
                      ctx.executionAuthorizationId ?? null,
                  }
                : !shouldCreateLink && current.paymentLinkStatus !== "created"
                  ? {
                      paymentLinkStatus: "none" as const,
                      paymentLinkGeneration: current.paymentLinkGeneration + 1,
                      paymentLinkRequestKey: null,
                      paymentLinkLeaseToken: null,
                      paymentLinkLeaseExpiresAt: null,
                      paymentLinkErrorCode: null,
                    }
                  : {}),
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                eq(billingInvoices.id, current.id),
                eq(billingInvoices.version, current.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }

          const view = presentInvoice(updated);
          await publish(
            "billing.invoice.sent",
            view.id,
            {
              invoiceId: view.id,
              invoiceNumber: view.invoiceNumber,
              companyId: view.companyId,
              status: view.status,
              currency: view.currency,
              totalMinor: view.totalMinor,
              balanceDueMinor: view.balanceDueMinor,
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      actions.register("billing", {
        name: "billing.invoice.createPaymentLink",
        description:
          "Queue creation of a hosted payment link for a sent or partially paid invoice.",
        permission: "billing:send",
        mutation: true,
        riskTier: "external_effect",
        governanceCategories: ["money_movement"],
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        input: CreateBillingPaymentLink,
        output: BillingInvoiceView,
        touches: invoiceTouches,
        authorize: async (input, ctx) => {
          await resolveSendActor(ctx);
          const invoice = await loadInvoice(ctx, input.id);
          if (
            input.expectedVersion !== undefined &&
            invoice.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }
          if (
            invoice.status !== "sent" &&
            invoice.status !== "partially_paid"
          ) {
            throw new ActionError(
              "CONFLICT",
              "Payment links require a sent or partially paid invoice",
            );
          }
          if (invoice.balanceDueMinor <= 0) {
            throw new ActionError(
              "CONFLICT",
              "Invoice has no remaining balance due",
            );
          }
        },
        approvalPolicyFacts: async (input, ctx) => {
          const [invoice] = await ctx.tx
            .select({
              id: billingInvoices.id,
              balanceDueMinor: billingInvoices.balanceDueMinor,
              totalMinor: billingInvoices.totalMinor,
              currency: billingInvoices.currency,
            })
            .from(billingInvoices)
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                eq(billingInvoices.id, input.id),
              ),
            )
            .limit(1)
            .for("update");
          if (!invoice) return {};
          return {
            amountMinor: invoice.balanceDueMinor ?? invoice.totalMinor,
            currency: invoice.currency,
            targetRecordRef: {
              module: "billing",
              type: "invoice",
              id: invoice.id,
            },
          };
        },
        approvalSummary: async (input, ctx) => {
          const invoice = await loadInvoice(ctx, input.id);
          let warning: string | null = null;
          if (
            input.expectedVersion !== undefined &&
            invoice.version !== input.expectedVersion
          ) {
            warning = "Invoice version changed since request was made.";
          } else if (
            invoice.status !== "sent" &&
            invoice.status !== "partially_paid"
          ) {
            warning = `Invoice is ${invoice.status}; payment link requires sent or partially paid status.`;
          } else if (invoice.balanceDueMinor <= 0) {
            warning = "Invoice has no remaining balance due.";
          }
          return {
            record: { module: "billing", type: "invoice", id: invoice.id },
            fields: [
              { label: "Invoice", value: invoice.invoiceNumber },
              {
                label: "Balance due",
                value: formatMinorUnits(
                  invoice.balanceDueMinor,
                  invoice.currency,
                ),
              },
              { label: "Current link status", value: invoice.paymentLinkStatus },
            ],
            excerpt: null,
            excerptCut: false,
            warning,
          };
        },
        handler: async (input, ctx) => {
          const actor = await resolveSendActor(ctx);
          const current = await loadInvoice(ctx, input.id, true);
          if (
            input.expectedVersion !== undefined &&
            current.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }
          if (
            current.status !== "sent" &&
            current.status !== "partially_paid"
          ) {
            throw new ActionError(
              "CONFLICT",
              "Payment links require a sent or partially paid invoice",
            );
          }
          if (current.balanceDueMinor <= 0) {
            throw new ActionError(
              "CONFLICT",
              "Invoice has no remaining balance due",
            );
          }
          if (
            current.paymentLinkStatus === "created" ||
            current.paymentLinkStatus === "queued"
          ) {
            return presentInvoice(current);
          }

          if (ctx.executionAuthorizationId) {
            const authPort = context.ports.get(ExecutionAuthorizationPort);
            if (!authPort) {
              throw new ActionError(
                "CONFLICT",
                "Execution authorization service unavailable",
              );
            }
            const authRes = await authPort.verifyInTx(ctx.tx, {
              organizationId: ctx.organizationId,
              executionAuthorizationId: ctx.executionAuthorizationId,
              action: "billing.invoice.createPaymentLink",
              expectedTargetRecordRef: {
                module: "billing",
                type: "invoice",
                id: current.id,
              },
              ...(actor.kind === "user" && !ctx.approvedBy
                ? { expectedResponsibleMemberId: actor.id }
                : {}),
              requireUnpausedGrant: true,
            });
            if (!authRes.ok) {
              throw new ActionError("CONFLICT", authRes.reason);
            }
            if (authRes.factsJson != null) {
              const authAmount = authRes.factsJson["amountMinor"];
              if (
                authAmount !== undefined &&
                Number(authAmount) !== current.balanceDueMinor
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Invoice balance due changed after authorization",
                );
              }
              const authCurrency = authRes.factsJson["currency"];
              if (
                authCurrency !== undefined &&
                String(authCurrency) !== current.currency
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "Invoice currency changed after authorization",
                );
              }
            }
          }

          const now = nowIso();
          const nextLinkGeneration =
            current.paymentLinkStatus === "failed" &&
            current.paymentLinkErrorCode !== "lease_expired"
              ? current.paymentLinkGeneration + 1
              : current.paymentLinkGeneration;
          const nextLinkRequestKey = buildPaymentLinkRequestKey(
            ctx.organizationId,
            current.id,
            current.balanceDueMinor,
            current.currency,
            nextLinkGeneration,
          );
          const [updated] = await ctx.tx
            .update(billingInvoices)
            .set({
              paymentLinkStatus: "queued",
              paymentLinkGeneration: nextLinkGeneration,
              paymentLinkRequestKey: nextLinkRequestKey,
              paymentLinkAttemptedByActorKind: actor.kind,
              paymentLinkAttemptedByActorId: actor.id,
              paymentLinkLeaseToken: null,
              paymentLinkLeaseExpiresAt: null,
              paymentLinkErrorCode: null,
              paymentLinkExecutionAuthorizationId:
                ctx.executionAuthorizationId ?? null,
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                eq(billingInvoices.id, current.id),
                eq(billingInvoices.version, current.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }
          return presentInvoice(updated);
        },
      });

      actions.register("billing", {
        name: "billing.invoice.recordPayment",
        description:
          "Record a full or partial payment against a sent invoice with externalRef idempotency.",
        permission: "billing:manage",
        mutation: true,
        riskTier: "external_effect",
        governanceCategories: ["money_movement"],
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        input: RecordBillingPayment,
        output: RecordBillingPaymentResult,
        touches: (_, out) => [
          { module: "billing", type: "invoice", id: out.invoice.id },
          { module: "crm", type: "company", id: out.invoice.companyId },
        ],
        authorize: async (input, ctx) => {
          if (ctx.actor.kind === "service") {
            if (ctx.actor.id !== BILLING_WEBHOOK_SERVICE) {
              throw new ActionError(
                "FORBIDDEN",
                "Untrusted service actor for billing payment",
              );
            }
          } else {
            await requireMemberWriter(ctx);
          }
          await loadInvoice(ctx, input.invoiceId);
        },
        approvalPolicyFacts: async (input, ctx) =>
          loadInvoicePolicyFacts(ctx, input.invoiceId, input.amountMinor),
        approvalSummary: async (input, ctx) => {
          const invoice = await loadInvoice(ctx, input.invoiceId);
          let warning: string | null = null;
          if (
            invoice.status === "draft" ||
            invoice.status === "void" ||
            invoice.status === "paid"
          ) {
            warning = `Invoice is ${invoice.status} and cannot accept payments.`;
          } else if (
            input.currency !== undefined &&
            input.currency !== invoice.currency
          ) {
            warning = `Currency ${input.currency} does not match invoice currency ${invoice.currency}.`;
          } else if (invoice.paidMinor + input.amountMinor > invoice.totalMinor) {
            warning = "Payment amount exceeds remaining balance due.";
          }
          return {
            record: { module: "billing", type: "invoice", id: invoice.id },
            fields: [
              { label: "Invoice", value: invoice.invoiceNumber },
              {
                label: "Amount",
                value: formatMinorUnits(
                  input.amountMinor,
                  input.currency ?? invoice.currency,
                ),
              },
              { label: "Method", value: input.method },
              ...(input.externalRef
                ? [{ label: "External ref", value: input.externalRef }]
                : []),
            ],
            excerpt: input.note ? input.note.slice(0, 500) : null,
            excerptCut: false,
            warning: warning ? warning.slice(0, 300) : null,
          };
        },
        handler: async (input, ctx) => {
          if (input.externalRef) {
            await ctx.tx.execute(
              sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["billing_external_ref", ctx.organizationId, input.externalRef])}, 0))`,
            );
          }
          const current = await loadInvoice(ctx, input.invoiceId, true);

          if (input.externalRef) {
            const [existingPayment] = await ctx.tx
              .select()
              .from(billingPayments)
              .where(
                and(
                  eq(billingPayments.organizationId, ctx.organizationId),
                  eq(billingPayments.externalRef, input.externalRef),
                ),
              )
              .limit(1);
            if (existingPayment) {
              if (
                existingPayment.invoiceId !== current.id ||
                existingPayment.amountMinor !== input.amountMinor ||
                existingPayment.currency !== (input.currency ?? current.currency)
              ) {
                throw new ActionError(
                  "CONFLICT",
                  "External payment reference does not match the recorded payment",
                  { unappliedReason: "external_ref_mismatch" },
                );
              }
              return {
                invoice: presentInvoice(current),
                payment: presentPayment(existingPayment),
                duplicate: true,
              };
            }
          }

          if (
            input.expectedVersion !== undefined &&
            current.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }

          if (
            current.status === "draft" ||
            current.status === "void" ||
            current.status === "paid"
          ) {
            const unappliedReason =
              current.status === "void"
                ? "invoice_void"
                : current.status === "draft"
                  ? "invoice_draft"
                  : "invoice_paid";
            throw new ActionError(
              "CONFLICT",
              `Cannot record payment for ${current.status} invoice`,
              { unappliedReason },
            );
          }

          if (
            input.currency !== undefined &&
            input.currency !== current.currency
          ) {
            throw new ActionError(
              "CONFLICT",
              "Payment currency does not match invoice currency",
              { unappliedReason: "currency_mismatch" },
            );
          }

          if (
            !Number.isSafeInteger(current.paidMinor + input.amountMinor) ||
            current.paidMinor + input.amountMinor > current.totalMinor
          ) {
            throw new ActionError(
              "CONFLICT",
              "Payment amount exceeds remaining invoice balance",
              { unappliedReason: "amount_exceeds_balance" },
            );
          }

          const now = nowIso();
          const receivedAt = input.receivedAt
            ? new Date(input.receivedAt).toISOString()
            : now;
          const nextPaidMinor = current.paidMinor + input.amountMinor;
          const nextBalanceDueMinor = current.totalMinor - nextPaidMinor;
          const nextStatus =
            nextBalanceDueMinor === 0 ? "paid" : "partially_paid";
          const nextPaidAt = nextBalanceDueMinor === 0 ? now : null;
          const createdBy =
            ctx.actor.kind === "user"
              ? ctx.actor.id
              : `${ctx.actor.kind}:${ctx.actor.id}`;

          const [payment] = await ctx.tx
            .insert(billingPayments)
            .values({
              organizationId: ctx.organizationId,
              id: randomUUID(),
              invoiceId: current.id,
              amountMinor: input.amountMinor,
              currency: current.currency,
              method: input.method,
              externalRef: input.externalRef ?? null,
              note: input.note ?? null,
              receivedAt,
              createdBy,
              createdAt: now,
            })
            .returning();

          const [updated] = await ctx.tx
            .update(billingInvoices)
            .set({
              paidMinor: nextPaidMinor,
              balanceDueMinor: nextBalanceDueMinor,
              status: nextStatus,
              paidAt: nextPaidAt,
              paymentLinkUrl: null,
              paymentLinkStatus: "none",
              paymentLinkProviderId: null,
              paymentLinkGeneration: current.paymentLinkGeneration + 1,
              paymentLinkRequestKey: null,
              paymentLinkLeaseToken: null,
              paymentLinkLeaseExpiresAt: null,
              paymentLinkErrorCode: null,
              ...(current.paymentLinkProviderId
                ? { paymentLinkDeactivateId: current.paymentLinkProviderId }
                : {}),
              version: current.version + 1,
              updatedAt: now,
            })
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                eq(billingInvoices.id, current.id),
                eq(billingInvoices.version, current.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }

          const invoiceView = presentInvoice(updated);
          const paymentView = presentPayment(payment!);

          await publish(
            "billing.payment.recorded",
            invoiceView.id,
            {
              paymentId: paymentView.id,
              invoiceId: invoiceView.id,
              invoiceNumber: invoiceView.invoiceNumber,
              status: invoiceView.status,
              amountMinor: paymentView.amountMinor,
              paidMinor: invoiceView.paidMinor,
              balanceDueMinor: invoiceView.balanceDueMinor,
              currency: paymentView.currency,
              method: paymentView.method,
              version: invoiceView.version,
            },
            ctx,
          );

          if (invoiceView.status === "paid") {
            await publish(
              "billing.invoice.paid",
              invoiceView.id,
              {
                invoiceId: invoiceView.id,
                invoiceNumber: invoiceView.invoiceNumber,
                companyId: invoiceView.companyId,
                currency: invoiceView.currency,
                totalMinor: invoiceView.totalMinor,
                paidMinor: invoiceView.paidMinor,
                version: invoiceView.version,
              },
              ctx,
            );
          }

          return {
            invoice: invoiceView,
            payment: paymentView,
            duplicate: false,
          };
        },
      });

      actions.register("billing", {
        name: "billing.invoice.void",
        description:
          "Void an unpaid draft or sent invoice. Rejects paid or partially paid invoices.",
        permission: "billing:manage",
        mutation: true,
        riskTier: "external_effect",
        governanceCategories: ["money_movement"],
        agentInvocable: true,
        alwaysRequireAgentApproval: true,
        editableApprovalFields: ["reason"],
        input: VoidBillingInvoice,
        output: BillingInvoiceView,
        touches: invoiceTouches,
        authorize: async (_, ctx) => requireMemberWriter(ctx),
        approvalPolicyFacts: async (input, ctx) =>
          loadInvoicePolicyFacts(ctx, input.id),
        bindApprovalInput: async (input, ctx) => {
          if (input.expectedVersion !== undefined) return input;
          const invoice = await loadInvoice(ctx, input.id);
          return { ...input, expectedVersion: invoice.version };
        },
        approvalSummary: async (input, ctx) => {
          const invoice = await loadInvoice(ctx, input.id);
          let warning: string | null = null;
          if (
            input.expectedVersion !== undefined &&
            invoice.version !== input.expectedVersion
          ) {
            warning = "Invoice version changed since request was made.";
          } else if (
            invoice.status === "paid" ||
            invoice.status === "void" ||
            invoice.paidMinor > 0
          ) {
            warning =
              "Paid, partially paid, or already voided invoices cannot be voided.";
          }
          return {
            record: { module: "billing", type: "invoice", id: invoice.id },
            fields: [
              { label: "Invoice", value: invoice.invoiceNumber },
              { label: "Status", value: invoice.status },
              {
                label: "Total",
                value: formatMinorUnits(invoice.totalMinor, invoice.currency),
              },
            ],
            excerpt: input.reason ? input.reason.slice(0, 500) : null,
            excerptCut: false,
            warning,
          };
        },
        handler: async (input, ctx) => {
          const current = await loadInvoice(ctx, input.id, true);
          if (
            input.expectedVersion !== undefined &&
            current.version !== input.expectedVersion
          ) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }
          if (
            current.status === "paid" ||
            current.status === "void" ||
            current.paidMinor > 0
          ) {
            throw new ActionError(
              "CONFLICT",
              "Paid, partially paid, or already voided invoices cannot be voided",
            );
          }

          const now = nowIso();
          const [updated] = await ctx.tx
            .update(billingInvoices)
            .set({
              status: "void",
              voidedAt: now,
              updatedAt: now,
              ...(current.emailStatus === "queued"
                ? { emailStatus: "none" as const }
                : {}),
              paymentLinkUrl: null,
              paymentLinkStatus: "none",
              paymentLinkProviderId: null,
              paymentLinkGeneration: current.paymentLinkGeneration + 1,
              paymentLinkRequestKey: null,
              paymentLinkLeaseToken: null,
              paymentLinkLeaseExpiresAt: null,
              paymentLinkErrorCode: null,
              ...(current.paymentLinkProviderId
                ? { paymentLinkDeactivateId: current.paymentLinkProviderId }
                : {}),
              version: current.version + 1,
            })
            .where(
              and(
                eq(billingInvoices.organizationId, ctx.organizationId),
                eq(billingInvoices.id, current.id),
                eq(billingInvoices.version, current.version),
              ),
            )
            .returning();

          if (!updated) {
            throw new ActionError(
              "CONFLICT",
              "Invoice changed; reload before continuing",
            );
          }

          const view = presentInvoice(updated);
          await publish(
            "billing.invoice.voided",
            view.id,
            {
              invoiceId: view.id,
              invoiceNumber: view.invoiceNumber,
              status: "void",
              version: view.version,
            },
            ctx,
          );
          return view;
        },
      });

      const RecordUnappliedPaymentInput = z.strictObject({
        invoiceId: z.uuid().nullable(),
        externalRef: z.string().trim().min(1).max(200),
        amountMinor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        currency: BillingCurrency,
        method: BillingPaymentMethod.default("card"),
        reason: BillingUnappliedPaymentReason,
        receivedAt: z.iso.datetime({ offset: true }).optional(),
      });

      const RecordUnappliedPaymentResult = z.strictObject({
        unappliedPayment: BillingUnappliedPaymentView,
        duplicate: z.boolean(),
      });

      actions.register("billing", {
        name: "billing.payment.recordUnapplied",
        description:
          "Service-only: persist a verified inbound webhook payment that could not be applied to an invoice for operator reconciliation.",
        permission: "billing:manage",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        input: RecordUnappliedPaymentInput,
        output: RecordUnappliedPaymentResult,
        touches: (_, out) => [
          {
            module: "billing",
            type: "unapplied_payment",
            id: out.unappliedPayment.id,
          },
          ...(out.unappliedPayment.invoiceId
            ? [
                {
                  module: "billing",
                  type: "invoice",
                  id: out.unappliedPayment.invoiceId,
                },
              ]
            : []),
        ],
        authorize: async (_, ctx) => {
          if (
            ctx.actor.kind !== "service" ||
            ctx.actor.id !== BILLING_WEBHOOK_SERVICE
          ) {
            throw new ActionError(
              "FORBIDDEN",
              "Billing webhook service required",
            );
          }
        },
        handler: async (input, ctx) => {
          await ctx.tx.execute(
            sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify(["billing_unapplied_ref", ctx.organizationId, input.externalRef])}, 0))`,
          );

          const [existing] = await ctx.tx
            .select()
            .from(billingUnappliedPayments)
            .where(
              and(
                eq(billingUnappliedPayments.organizationId, ctx.organizationId),
                eq(billingUnappliedPayments.externalRef, input.externalRef),
              ),
            )
            .limit(1);

          if (existing) {
            if (
              existing.invoiceId !== input.invoiceId ||
              existing.amountMinor !== input.amountMinor ||
              existing.currency !== input.currency
            ) {
              throw new ActionError(
                "CONFLICT",
                "External payment reference conflicts with an existing unapplied payment",
              );
            }
            return {
              unappliedPayment: presentUnappliedPayment(existing),
              duplicate: true,
            };
          }

          const now = nowIso();
          const receivedAt = input.receivedAt
            ? new Date(input.receivedAt).toISOString()
            : now;
          const [inserted] = await ctx.tx
            .insert(billingUnappliedPayments)
            .values({
              organizationId: ctx.organizationId,
              id: randomUUID(),
              invoiceId: input.invoiceId,
              externalRef: input.externalRef,
              amountMinor: input.amountMinor,
              currency: input.currency,
              method: input.method,
              reason: input.reason,
              status: "open",
              resolutionNote: null,
              receivedAt,
              createdAt: now,
              updatedAt: now,
              resolvedAt: null,
              resolvedBy: null,
            })
            .returning();

          const view = presentUnappliedPayment(inserted!);
          await publish(
            "billing.payment.unapplied",
            view.id,
            {
              unappliedPaymentId: view.id,
              invoiceId: view.invoiceId,
              amountMinor: view.amountMinor,
              currency: view.currency,
              method: view.method,
              reason: view.reason,
            },
            ctx,
          );
          return {
            unappliedPayment: view,
            duplicate: false,
          };
        },
      });

      actions.register("billing", {
        name: "billing.unappliedPayment.list",
        description:
          "List unapplied inbound payments awaiting reconciliation or already resolved.",
        permission: "billing:read",
        mutation: false,
        riskTier: "read",
        agentInvocable: false,
        personalAiCallable: false,
        input: ListBillingUnappliedPayments,
        output: BillingUnappliedPaymentPage,
        authorize: async (_, ctx) => requireMemberReader(ctx),
        handler: async (input, ctx) => {
          let cursorClause: ReturnType<typeof or> | undefined;
          if (input.cursor) {
            const match = CURSOR_PATTERN.exec(input.cursor);
            if (!match) {
              throw new ActionError("INVALID_INPUT", "Invalid pagination cursor");
            }
            const [, receivedAt, id] = match;
            cursorClause = or(
              lt(billingUnappliedPayments.receivedAt, receivedAt!),
              and(
                eq(billingUnappliedPayments.receivedAt, receivedAt!),
                lt(billingUnappliedPayments.id, id!),
              ),
            );
          }

          const rows = await ctx.tx
            .select()
            .from(billingUnappliedPayments)
            .where(
              and(
                eq(billingUnappliedPayments.organizationId, ctx.organizationId),
                input.status
                  ? eq(billingUnappliedPayments.status, input.status)
                  : undefined,
                input.invoiceId
                  ? eq(billingUnappliedPayments.invoiceId, input.invoiceId)
                  : undefined,
                cursorClause,
              ),
            )
            .orderBy(
              desc(billingUnappliedPayments.receivedAt),
              desc(billingUnappliedPayments.id),
            )
            .limit(input.limit + 1);

          const hasMore = rows.length > input.limit;
          const pageRows = hasMore ? rows.slice(0, input.limit) : rows;
          const last = pageRows[pageRows.length - 1];
          const nextCursor =
            hasMore && last ? `${last.receivedAt}~${last.id}` : null;

          return {
            rows: pageRows.map(presentUnappliedPayment),
            nextCursor,
          };
        },
      });

      actions.register("billing", {
        name: "billing.unappliedPayment.resolve",
        description:
          "Mark an unapplied inbound payment as resolved after refund or manual reconciliation.",
        permission: "billing:manage",
        mutation: true,
        riskTier: "admin",
        agentInvocable: false,
        personalAiCallable: false,
        input: ResolveBillingUnappliedPayment,
        output: BillingUnappliedPaymentView,
        touches: (_, out) => [
          { module: "billing", type: "unapplied_payment", id: out.id },
        ],
        authorize: async (_, ctx) => requireMemberWriter(ctx),
        handler: async (input, ctx) => {
          const [existing] = await ctx.tx
            .select()
            .from(billingUnappliedPayments)
            .where(
              and(
                eq(billingUnappliedPayments.organizationId, ctx.organizationId),
                eq(billingUnappliedPayments.id, input.id),
              ),
            )
            .for("update");
          if (!existing) {
            throw new ActionError(
              "NOT_FOUND",
              "Unapplied payment is not available in this workspace",
            );
          }
          if (existing.status === "resolved") {
            return presentUnappliedPayment(existing);
          }
          const now = nowIso();
          const resolvedBy =
            ctx.actor.kind === "user"
              ? ctx.actor.id
              : `${ctx.actor.kind}:${ctx.actor.id}`;
          const [updated] = await ctx.tx
            .update(billingUnappliedPayments)
            .set({
              status: "resolved",
              resolutionNote: input.resolutionNote,
              resolvedAt: now,
              resolvedBy,
              updatedAt: now,
            })
            .where(
              and(
                eq(billingUnappliedPayments.organizationId, ctx.organizationId),
                eq(billingUnappliedPayments.id, existing.id),
              ),
            )
            .returning();
          const view = presentUnappliedPayment(updated!);
          await publish(
            "billing.payment.unappliedResolved",
            view.id,
            {
              unappliedPaymentId: view.id,
              invoiceId: view.invoiceId,
              amountMinor: view.amountMinor,
              currency: view.currency,
              reason: view.reason,
            },
            ctx,
          );
          return view;
        },
      });
    },
  };
}

export const serverPlugin: ServerPlugin = createBillingServerPlugin();
