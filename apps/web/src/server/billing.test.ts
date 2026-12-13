import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import {
  APP_CATALOG,
  BillingInvoiceDetailView,
  BillingInvoicePage,
  BillingInvoiceView,
  CompanyRecord,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  PendingApprovalOutcome,
  WorkspaceAppView,
  WorkspaceApproval,
} from "@owneverything/contracts";
import { signBillingWebhook } from "@owneverything/mod-billing/webhook";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { handleBillingWebhook } from "./billing.ts";
import { defaultPlugins } from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] ??= randomBytes(32).toString(
  "base64",
);

test("billing catalog entry and role permissions enforce least privilege", () => {
  const entry = APP_CATALOG.find((app) => app.id === "billing");
  assert.ok(entry, "billing must be registered in APP_CATALOG");
  assert.equal(entry.category, "revenue");
  assert.equal(entry.starter, false);
  assert.equal(entry.defaultEnabled, false);

  assert.deepEqual(
    rolePermissions.owner.filter((p) => p.startsWith("billing:")).sort(),
    ["billing:manage", "billing:read", "billing:send", "billing:write"],
  );
  assert.ok(
    !rolePermissions.owner.includes("billing:mail"),
    "billing:mail is strictly service-only",
  );
  assert.deepEqual(
    rolePermissions.editor.filter((p) => p.startsWith("billing:")).sort(),
    ["billing:read", "billing:send", "billing:write"],
  );
  assert.deepEqual(
    rolePermissions.viewer.filter((p) => p.startsWith("billing:")).sort(),
    ["billing:read"],
  );
});

test("handleBillingWebhook fails closed with 503 when workspace is unconfigured", async () => {
  const response = await handleBillingWebhook(
    new Request("https://workspace.example.test/api/billing/webhook", {
      method: "POST",
      body: "{}",
    }),
    null,
  );
  assert.equal(response.status, 503);
});

test(
  "composed host platform keeps billing disabled by default, settles invoices via signed webhook, and gates agent external effects",
  skipWithoutDatabase(),
  async () => {
    const f = await createTestPlatform({
      plugins: defaultPlugins,
    });
    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const editor = await createMember(
        f.platform,
        f.organizationId,
        "editor",
        { rolePermissions },
      );
      const viewer = await createMember(
        f.platform,
        f.organizationId,
        "viewer",
        { rolePermissions },
      );
      const asOwner = call(f.platform, owner.principal);
      const asEditor = call(f.platform, editor.principal);
      const asViewer = call(f.platform, viewer.principal);

      // Billing is a catalog app: disabled by default in APP_CATALOG.
      const apps = WorkspaceAppView.array().parse(
        await asOwner("workspace.app.list", {}),
      );
      const billingApp = apps.find((app) => app.id === "billing");
      assert.equal(billingApp?.enabled, false);
      await expectActionError(
        asOwner("billing.invoice.list", {}),
        "FORBIDDEN",
        /disabled/i,
      );

      // Enable CRM and Billing.
      await asOwner("workspace.app.enable", { appId: "crm" });
      await asOwner("workspace.app.enable", { appId: "billing" });

      const webhookSecret = `whsec_${randomBytes(16).toString("hex")}`;
      await asOwner("workspace.app.configure", {
        appId: "billing",
        config: {
          defaultCurrency: "USD",
          defaultDueDays: "14",
          paymentTermsNote: "Net 14",
        },
        secrets: {
          providerWebhookSecret: webhookSecret,
        },
      });

      const company = CompanyRecord.parse(
        await asOwner("crm.company.create", { name: "Acme Billing Co" }),
      );

      // Viewer cannot mutate billing invoices.
      await expectActionError(
        asViewer("billing.invoice.create", {
          companyId: company.id,
          lineItems: [
            { description: "Viewer attempt", quantity: 1, unitAmountMinor: 1000 },
          ],
        }),
        "FORBIDDEN",
      );

      // Editor creates and sends a draft invoice.
      const draft = BillingInvoiceView.parse(
        await asEditor("billing.invoice.create", {
          companyId: company.id,
          recipientEmail: "ap@acme.example.test",
          recipientName: "Acme AP",
          lineItems: [
            { description: "Platform seat", quantity: 2, unitAmountMinor: 5000 },
            { description: "Support add-on", quantity: 1, unitAmountMinor: 2500 },
          ],
        }),
      );
      assert.equal(draft.status, "draft");
      assert.equal(draft.invoiceNumber, "INV-1");
      assert.equal(draft.totalMinor, 12500);
      assert.equal(draft.note, "Net 14");

      const sent = BillingInvoiceView.parse(
        await asEditor("billing.invoice.send", {
          id: draft.id,
          createPaymentLink: false,
        }),
      );
      assert.equal(sent.status, "sent");
      assert.equal(sent.emailStatus, "queued");

      // Viewer can list and read the sent invoice.
      const listed = BillingInvoicePage.parse(
        await asViewer("billing.invoice.list", {}),
      );
      assert.equal(listed.rows.length, 1);
      assert.equal(listed.rows[0]?.id, draft.id);

      // Signed webhook settles the invoice against the composed runtime via handleBillingWebhook.
      const webhookWorkspace = {
        config: { organizationId: f.organizationId },
        platform: f.platform,
      } as Parameters<typeof handleBillingWebhook>[1];
      const externalRef = `pay_${randomUUID()}`;
      const webhookPayload = JSON.stringify({
        externalRef,
        invoiceId: draft.id,
        amountMinor: 12500,
        currency: "USD",
        method: "card",
      });
      const ts = Math.floor(Date.now() / 1000);
      const sig = signBillingWebhook(webhookSecret, ts, webhookPayload);

      const webhookResponse = await handleBillingWebhook(
        new Request("https://workspace.example.test/api/billing/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-billing-signature": sig,
          },
          body: webhookPayload,
        }),
        webhookWorkspace,
      );
      assert.equal(webhookResponse.status, 200);
      const webhookJson = (await webhookResponse.json()) as {
        ok: boolean;
        duplicate: boolean;
        invoiceId: string;
        status: string;
      };
      assert.deepEqual(webhookJson, {
        ok: true,
        duplicate: false,
        invoiceId: draft.id,
        status: "paid",
      });

      const paidDetail = BillingInvoiceDetailView.parse(
        await asOwner("billing.invoice.get", { id: draft.id }),
      );
      assert.equal(paidDetail.status, "paid");
      assert.equal(paidDetail.paidMinor, 12500);
      assert.equal(paidDetail.balanceDueMinor, 0);
      assert.equal(paidDetail.payments.length, 1);

      // Replay with a different delivery body (same externalRef) hits handler idempotency.
      const replayPayload = JSON.stringify({
        externalRef,
        invoiceId: draft.id,
        amountMinor: 12500,
        currency: "USD",
        method: "card",
        receivedAt: new Date().toISOString(),
      });
      const replaySig = signBillingWebhook(webhookSecret, ts, replayPayload);
      const replayResponse = await handleBillingWebhook(
        new Request("https://workspace.example.test/api/billing/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-billing-signature": replaySig,
          },
          body: replayPayload,
        }),
        webhookWorkspace,
      );
      assert.equal(replayResponse.status, 200);
      const replayJson = (await replayResponse.json()) as {
        ok: boolean;
        duplicate: boolean;
        status: string;
      };
      assert.equal(replayJson.ok, true);
      assert.equal(replayJson.duplicate, true);
      assert.equal(replayJson.status, "paid");
      assert.equal(
        BillingInvoiceDetailView.parse(
          await asOwner("billing.invoice.get", { id: draft.id }),
        ).payments.length,
        1,
      );

      // Autonomous agent approval gating on send, createPaymentLink, recordPayment, and void.
      const agentId = `agent:billing-${randomUUID().slice(0, 8)}`;
      await asOwner("workspace.agent.register", {
        agentId,
        name: "Billing Assistant",
        responsibleUserId: owner.userId,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          external_effect: "auto",
        },
      });
      const asAgent = call(
        f.platform,
        agentPrincipal(
          f.organizationId,
          ["billing:read", "billing:write", "billing:send", "billing:manage"],
          agentId,
          `run-${randomUUID().slice(0, 8)}`,
        ),
      );

      // internal_write executes directly for the agent.
      const agentInvoice = BillingInvoiceView.parse(
        await asAgent("billing.invoice.create", {
          companyId: company.id,
          recipientEmail: "finance@acme.example.test",
          lineItems: [
            { description: "Retainer", quantity: 1, unitAmountMinor: 7500 },
          ],
        }),
      );
      assert.equal(agentInvoice.status, "draft");

      // billing.invoice.send forces pending_approval even with external_effect: "auto".
      const pendingSend = PendingApprovalOutcome.parse(
        await asAgent("billing.invoice.send", {
          id: agentInvoice.id,
          createPaymentLink: false,
        }),
      );
      assert.equal(pendingSend.status, "pending_approval");
      const sendApproval = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", { id: pendingSend.approvalId }),
      );
      assert.equal(sendApproval.action, "billing.invoice.send");

      // Owner approves -> invoice transitions to sent.
      const approvedSend = WorkspaceApproval.parse(
        await asOwner("workspace.approval.approve", {
          id: pendingSend.approvalId,
        }),
      );
      assert.equal(approvedSend.status, "approved");
      const afterSend = BillingInvoiceDetailView.parse(
        await asOwner("billing.invoice.get", { id: agentInvoice.id }),
      );
      assert.equal(afterSend.status, "sent");

      // billing.invoice.createPaymentLink forces pending_approval.
      const pendingLink = PendingApprovalOutcome.parse(
        await asAgent("billing.invoice.createPaymentLink", {
          id: agentInvoice.id,
        }),
      );
      assert.equal(pendingLink.status, "pending_approval");
      const linkApproval = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", { id: pendingLink.approvalId }),
      );
      assert.equal(linkApproval.action, "billing.invoice.createPaymentLink");

      // billing.invoice.recordPayment forces pending_approval.
      const pendingPayment = PendingApprovalOutcome.parse(
        await asAgent("billing.invoice.recordPayment", {
          invoiceId: agentInvoice.id,
          amountMinor: 7500,
          currency: "USD",
          method: "ach",
        }),
      );
      assert.equal(pendingPayment.status, "pending_approval");
      const paymentApproval = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", {
          id: pendingPayment.approvalId,
        }),
      );
      assert.equal(paymentApproval.action, "billing.invoice.recordPayment");

      // billing.invoice.void forces pending_approval and executes on owner approval.
      const pendingVoid = PendingApprovalOutcome.parse(
        await asAgent("billing.invoice.void", {
          id: agentInvoice.id,
          reason: "Duplicate draft",
        }),
      );
      assert.equal(pendingVoid.status, "pending_approval");
      const voidApproval = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", { id: pendingVoid.approvalId }),
      );
      assert.equal(voidApproval.action, "billing.invoice.void");

      await asOwner("workspace.approval.approve", {
        id: pendingVoid.approvalId,
      });
      const voided = BillingInvoiceDetailView.parse(
        await asOwner("billing.invoice.get", { id: agentInvoice.id }),
      );
      assert.equal(voided.status, "void");

      // Stripe native checkout.session.completed event settles an open invoice over handleBillingWebhook.
      const stripeDraft = BillingInvoiceView.parse(
        await asEditor("billing.invoice.create", {
          companyId: company.id,
          recipientEmail: "stripe@acme.example.test",
          lineItems: [
            { description: "Stripe checkout", quantity: 1, unitAmountMinor: 10000 },
          ],
        }),
      );
      await asEditor("billing.invoice.send", {
        id: stripeDraft.id,
        expectedVersion: stripeDraft.version,
        createPaymentLink: false,
      });
      const stripePayload = JSON.stringify({
        id: `evt_${randomUUID()}`,
        type: "checkout.session.completed",
        created: ts,
        data: {
          object: {
            id: `cs_${randomUUID()}`,
            payment_status: "paid",
            payment_intent: `pi_${randomUUID()}`,
            amount_total: 10000,
            currency: "usd",
            metadata: { invoiceId: stripeDraft.id },
          },
        },
      });
      const stripeSig = signBillingWebhook(webhookSecret, ts, stripePayload);
      const stripeResponse = await handleBillingWebhook(
        new Request("https://workspace.example.test/api/billing/webhook", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "stripe-signature": stripeSig,
          },
          body: stripePayload,
        }),
        webhookWorkspace,
      );
      assert.equal(stripeResponse.status, 200);
      assert.deepEqual(await stripeResponse.json(), {
        ok: true,
        duplicate: false,
        invoiceId: stripeDraft.id,
        status: "paid",
      });
    } finally {
      await f.close();
    }
  },
);
