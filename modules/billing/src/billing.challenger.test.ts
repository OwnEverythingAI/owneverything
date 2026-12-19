import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import {
  BillingInvoiceDetailView,
  BillingInvoiceView,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  EmailOutboundPort,
  PLUGIN_API_VERSION,
  PaymentsProviderPort,
  PendingApprovalOutcome,
  type EmailOutbound,
  type PaymentsProvider,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  WorkerLoopRegistry,
  companies,
  createDb,
  migrateCore,
  personalMcpTokens,
  personalTokenHash,
  setWorkspaceAppEnabled,
  withDnsResolver,
  type Db,
  type Principal,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import { migrateBilling } from "./migrate.ts";
import { billingInvoices } from "./schema.ts";
import {
  createBillingServerPlugin,
  runBillingEmailOnce,
  runBillingPaymentLinkOnce,
} from "./server.ts";

const dbUrl = process.env["DATABASE_URL"];
const skip = dbUrl ? false : "DATABASE_URL not set";

const rolePermissions = {
  owner: [
    "app:manage",
    "agent:manage",
    "approval:read",
    "approval:manage",
    "configuration:publish",
    "email:manage",
    "billing:read",
    "billing:write",
    "billing:send",
    "billing:manage",
  ],
  editor: ["billing:read", "billing:write", "billing:send"],
  viewer: ["billing:read"],
} as const;

let connection: ReturnType<typeof createDb>;
let prevTestEncKey: string | undefined;

before(async () => {
  if (!dbUrl) return;
  prevTestEncKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  if (!process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"]) {
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = randomBytes(32).toString("base64");
  }
  connection = createDb(dbUrl);
  await migrateCore(connection.db);
  await migrateBilling(connection.db);
});

after(async () => {
  if (connection) await connection.close();
  if (prevTestEncKey === undefined) delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  else process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevTestEncKey;
});

function createPlatform(
  db: Db,
  options: { emailPort: EmailOutbound; paymentsPort: PaymentsProvider },
) {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const configurations = new ConfigurationRegistry();
  const attributes = new AttributeRegistry(plugins);
  const workers = new WorkerLoopRegistry(plugins);
  const bus = new InMemoryEventBus();
  const ports = new PortRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);

  plugins.register({
    name: "test-adapters",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    provides: [EmailOutboundPort.key, PaymentsProviderPort.key],
  });
  ports.provide("test-adapters", EmailOutboundPort, options.emailPort);
  ports.provide("test-adapters", PaymentsProviderPort, options.paymentsPort);

  const billingPlugin = createBillingServerPlugin({ rolePermissions });
  for (const p of [workspacePlugin, billingPlugin]) {
    plugins.register(p.manifest);
  }
  for (const p of [workspacePlugin, billingPlugin]) {
    p.install({
      actions,
      attributes,
      configurations,
      bus,
      ports,
      workers,
      execute: runtime.execute.bind(runtime),
    });
  }
  return { runtime, actions, ports, workers, bus };
}

async function seedBillingOrg() {
  const org = `billing-chal-${randomUUID()}`;
  const ownerId = `owner-${randomUUID()}`;
  await setWorkspaceAppEnabled(connection.db, org, "billing", true);
  await connection.db.execute(
    sql`insert into auth_user (id, name, email, email_verified, created_at, updated_at)
        values (${ownerId}, 'Chal Owner', ${`${ownerId}@example.test`}, true, now(), now())
        on conflict (id) do nothing`,
  );
  await connection.db.execute(
    sql`insert into memberships (organization_id, user_id, version, role)
        values (${org}, ${ownerId}, 1, 'owner')
        on conflict (organization_id, user_id) do update set role = excluded.role`,
  );
  const companyId = randomUUID();
  await connection.db.insert(companies).values({ organizationId: org, id: companyId, name: "Chal Co" });

  const tokenId = randomUUID();
  await connection.db.insert(personalMcpTokens).values({
    organizationId: org,
    id: tokenId,
    userId: ownerId,
    name: "Chal Billing PAI",
    authMethod: "token",
    secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
  });

  const createdLinks: Array<{ invoiceId: string; amountMinor: number }> = [];
  const sentEmails: Array<{ to: string; text: string }> = [];
  const platform = createPlatform(connection.db, {
    emailPort: {
      provider: "custom",
      async send({ message }) {
        sentEmails.push({ to: message.to, text: message.text });
        return {
          status: "sent",
          providerMessageId: `b_chal_${randomUUID()}`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    },
    paymentsPort: {
      async getCustomer() {
        return null;
      },
      async listInvoices() {
        return [];
      },
      async createPaymentLink({ amountMinor, metadata }) {
        createdLinks.push({ invoiceId: metadata?.["invoiceId"] ?? "", amountMinor });
        return { id: `plink_${randomUUID()}`, url: `https://pay.example.test/${randomUUID()}` };
      },
    },
  });

  const ownerP: Principal = {
    organizationId: org,
    actor: { kind: "user", id: ownerId },
    permissions: [...rolePermissions.owner],
  };
  await platform.runtime.execute(
    "workspace.app.configure",
    {
      appId: "billing",
      config: { emailFromAddress: "billing@chal.test" },
      secrets: { emailApiKey: "mail_key_chal" },
    },
    ownerP,
    randomUUID(),
  );
  await platform.runtime.execute(
    "workspace.email.sender.register",
    {
      senderKey: "billing:default",
      module: "billing",
      fromAddress: "billing@chal.test",
      mailLane: "transactional",
      providerKind: "custom",
      transport: "email.outbound",
    },
    ownerP,
    randomUUID(),
  );

  return { org, ownerId, companyId, tokenId, ownerP, platform, createdLinks, sentEmails };
}

test(
  "Challenger Billing 1: amountMinor tampering after human approval (basis: approval) must fail closed in email worker",
  { skip },
  async () => {
    const { org, ownerId, companyId, ownerP, platform, sentEmails } = await seedBillingOrg();
    const agentId = `agent:billing-chal-em-${randomUUID().slice(0, 6)}`;
    await platform.runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Billing Chal Email Agent",
        responsibleUserId: ownerId,
        autonomyPolicy: { ...DEFAULT_AGENT_AUTONOMY_POLICY, external_effect: "approve" },
      },
      ownerP,
      randomUUID(),
    );

    const invApproved = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "approved-email-tamper@chal.test",
          lineItems: [{ description: "Retainer", quantity: 1, unitAmountMinor: 10000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    const pendingSend = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invApproved.id, createPaymentLink: false },
        { organizationId: org, actor: { kind: "agent", id: agentId }, permissions: ["billing:send", "billing:read"] },
        randomUUID(),
      ),
    );
    await platform.runtime.execute("workspace.approval.approve", { id: pendingSend.approvalId }, ownerP, randomUUID());

    await connection.db
      .update(billingInvoices)
      .set({ totalMinor: 99900, subtotalMinor: 99900, balanceDueMinor: 99900 })
      .where(and(eq(billingInvoices.organizationId, org), eq(billingInvoices.id, invApproved.id)));

    const dns = {
      resolveTxt: async () => [] as string[][],
      resolveMx: async () => [{ exchange: "mx.chal.test", priority: 10 }],
    };
    await withDnsResolver(dns, () => runBillingEmailOnce({ ...platform, db: connection.db }, org));

    assert.equal(
      sentEmails.filter((e) => e.to === "approved-email-tamper@chal.test").length,
      0,
      `Email MUST NOT be sent for tampered approved invoice (got ${JSON.stringify(sentEmails)})`,
    );
    const invApprovedAfter = BillingInvoiceDetailView.parse(
      await platform.runtime.execute("billing.invoice.get", { id: invApproved.id }, ownerP),
    );
    assert.equal(invApprovedAfter.emailStatus, "blocked");
  },
);

test(
  "Challenger Billing 2: amountMinor tampering after human approval (basis: approval) must fail closed in paymentLink worker",
  { skip },
  async () => {
    const { org, ownerId, companyId, ownerP, platform, createdLinks } = await seedBillingOrg();
    const agentId = `agent:billing-chal-pl-${randomUUID().slice(0, 6)}`;
    await platform.runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Billing Chal PL Agent",
        responsibleUserId: ownerId,
        autonomyPolicy: { ...DEFAULT_AGENT_AUTONOMY_POLICY, external_effect: "approve" },
      },
      ownerP,
      randomUUID(),
    );

    const invApproved = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "approved-pl-tamper@chal.test",
          lineItems: [{ description: "Retainer", quantity: 1, unitAmountMinor: 10000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    const pendingSend = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invApproved.id, createPaymentLink: true },
        { organizationId: org, actor: { kind: "agent", id: agentId }, permissions: ["billing:send", "billing:read"] },
        randomUUID(),
      ),
    );
    await platform.runtime.execute("workspace.approval.approve", { id: pendingSend.approvalId }, ownerP, randomUUID());

    await connection.db
      .update(billingInvoices)
      .set({ totalMinor: 99900, subtotalMinor: 99900, balanceDueMinor: 99900 })
      .where(and(eq(billingInvoices.organizationId, org), eq(billingInvoices.id, invApproved.id)));

    await runBillingPaymentLinkOnce({ ...platform, db: connection.db }, org);
    assert.equal(
      createdLinks.filter((l) => l.invoiceId === invApproved.id).length,
      0,
      `Payment link MUST NOT be created for tampered approved invoice (got ${JSON.stringify(createdLinks)})`,
    );
  },
);
