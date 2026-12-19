import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import {
  AutomationApprovalPort,
  BillingInvoiceDetailView,
  BillingInvoicePage,
  BillingInvoiceView,
  BillingUnappliedPaymentPage,
  BillingUnappliedPaymentView,
  EmailOutboundPort,
  PaymentsProviderPort,
  PendingApprovalOutcome,
  billingEvents,
  type EmailOutbound,
  type OutboundEmail,
  type PaymentsProvider,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  InMemoryEventBus,
  PluginRegistry,
  PortRegistry,
  WorkerLoopRegistry,
  companies,
  contacts,
  createDb,
  migrateCore,
  personalMcpTokens,
  personalTokenHash,
  resolveAppEncryptionKey,
  sealAppSecrets,
  setWorkspaceAppEnabled,
  withDnsResolver,
  type Db,
  type Principal,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import { PLUGIN_API_VERSION } from "@owneverything/contracts";
import {
  BILLING_EMAIL_WORKER,
  BILLING_PAYMENT_LINK_WORKER,
  BILLING_WEBHOOK_SERVICE,
  events,
  manifest,
} from "./index.ts";
import { migrateBilling } from "./migrate.ts";
import { billingInvoices, billingPayments } from "./schema.ts";
import {
  createBillingServerPlugin,
  invoicesForAgents,
  runBillingEmailOnce,
  runBillingPaymentLinkOnce,
} from "./server.ts";
import { computeLineItems } from "./store.ts";
import {
  currencyFractionDigits,
  formatMinorUnits,
  parseMajorUnitsToMinor,
} from "./currency.ts";
import {
  MAX_BILLING_WEBHOOK_BYTES,
  createBillingWebhookHandler,
  signBillingWebhook,
} from "./webhook.ts";

/* ───────────────────────── Pure unit tests (no DB) ───────────────────────── */

test("billing manifest declares permissions, actions, and metadata-only events", () => {
  assert.equal(manifest.name, "billing");
  assert.deepEqual(events, billingEvents);
  for (const perm of [
    "billing:read",
    "billing:write",
    "billing:send",
    "billing:manage",
    "billing:mail",
  ]) {
    assert.ok(manifest.permissions.includes(perm), `Missing ${perm}`);
  }
  assert.ok(manifest.actions.includes("billing.invoice.create"));
  assert.ok(manifest.actions.includes("billing.invoice.recordPayment"));
  assert.ok(manifest.publishes.includes("billing.invoice.paid"));
  assert.equal(BILLING_EMAIL_WORKER, "billing.email.worker");
  assert.equal(BILLING_PAYMENT_LINK_WORKER, "billing.paymentLink.worker");
  assert.equal(BILLING_WEBHOOK_SERVICE, "billing.webhook");
});

test("invoicesForAgents presents concise rows by default and full rows for detailed (ADR 0076)", () => {
  assert.deepEqual(invoicesForAgents.defaults, { limit: 25 });
  const samplePage = BillingInvoicePage.parse({
    rows: [
      {
        id: randomUUID(),
        invoiceNumber: "INV-1",
        companyId: randomUUID(),
        contactId: null,
        status: "sent",
        currency: "USD",
        issueDate: "2026-12-01",
        dueDate: "2026-12-31",
        subtotalMinor: 10000,
        totalMinor: 10000,
        paidMinor: 0,
        balanceDueMinor: 10000,
        paymentLinkUrl: "https://pay.example.test/pl_1",
        paymentLinkStatus: "created",
        emailStatus: "sent",
        recipientEmail: "ap@example.test",
        recipientName: "AP Team",
        note: "x".repeat(500),
        lineItems: [
          {
            id: randomUUID(),
            description: "Subscription",
            quantity: 1,
            unitAmountMinor: 10000,
            lineTotalMinor: 10000,
          },
        ],
        version: 2,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:01:00.000Z",
        sentAt: "2026-12-01T00:01:00.000Z",
        paidAt: null,
        voidedAt: null,
      },
    ],
    nextCursor: null,
  });
  const concise = invoicesForAgents.present!(samplePage, {
    detail: "concise",
    input: {},
  }) as { rows: Record<string, unknown>[]; nextCursor: string | null };
  assert.equal("lineItems" in concise.rows[0]!, false);
  assert.equal("note" in concise.rows[0]!, false);
  assert.equal("contactId" in concise.rows[0]!, false);
  invoicesForAgents.output!.parse(concise);

  const detailed = invoicesForAgents.present!(samplePage, {
    detail: "detailed",
    input: {},
  });
  assert.equal(detailed, samplePage);
  invoicesForAgents.output!.parse(detailed);
});

test("currency helpers respect 0, 2, and 3 decimal currencies (JPY, USD, KWD)", () => {
  assert.equal(currencyFractionDigits("USD"), 2);
  assert.equal(currencyFractionDigits("JPY"), 0);
  assert.equal(currencyFractionDigits("KWD"), 3);

  assert.equal(formatMinorUnits(1234, "USD"), "$12.34");
  assert.equal(formatMinorUnits(1500, "JPY"), "¥1,500");
  assert.match(formatMinorUnits(1500, "KWD"), /1\.500/);

  assert.equal(parseMajorUnitsToMinor("12.34", "USD"), 1234);
  assert.equal(parseMajorUnitsToMinor("1500", "JPY"), 1500);
  assert.equal(parseMajorUnitsToMinor("15.5", "JPY"), null);
  assert.equal(parseMajorUnitsToMinor("1.500", "KWD"), 1500);
  assert.equal(parseMajorUnitsToMinor("1.5", "KWD"), 1500);
});

test("computeLineItems enforces exact integer minor-unit arithmetic and safe integer bounds", () => {
  const result = computeLineItems([
    { description: "Platform license", quantity: 3, unitAmountMinor: 1999 },
    { description: "Onboarding", quantity: 1, unitAmountMinor: 25000 },
  ]);
  assert.equal(result.subtotalMinor, 3 * 1999 + 25000);
  assert.equal(result.totalMinor, 30997);
  assert.equal(result.lineItems[0]?.lineTotalMinor, 5997);
  assert.equal(result.lineItems[1]?.lineTotalMinor, 25000);

  assert.throws(
    () =>
      computeLineItems([
        {
          description: "Overflow A",
          quantity: 1_000_000,
          unitAmountMinor: 1_000_000_000,
        },
        {
          description: "Overflow B",
          quantity: 10_000_000,
          unitAmountMinor: 1_000_000_000,
        },
      ]),
    /safe integer/,
  );
});

function createMockWebhookDb(options: {
  enabled: boolean;
  webhookSecret?: string | null;
  encryptionKey?: string;
}): Db {
  let row: {
    enabled: boolean;
    encryptedSecrets: string | null;
    version: number;
  } | null = null;
  if (options.webhookSecret) {
    const key = resolveAppEncryptionKey(options.encryptionKey);
    row = {
      enabled: options.enabled,
      encryptedSecrets: sealAppSecrets(
        { providerWebhookSecret: options.webhookSecret },
        key,
        "org-webhook",
        "billing",
        1,
      ),
      version: 1,
    };
  } else {
    row = {
      enabled: options.enabled,
      encryptedSecrets: null,
      version: 1,
    };
  }
  return {
    select: (fields: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            if (!row) return [];
            if ("enabled" in fields) return [{ enabled: row.enabled }];
            if ("encryptedSecrets" in fields) {
              return [
                {
                  encryptedSecrets: row.encryptedSecrets,
                  version: row.version,
                },
              ];
            }
            return [];
          },
        }),
      }),
    }),
  } as unknown as Db;
}

test("webhook enforces 1 MiB limit, raw-byte HMAC before JSON.parse, uniform 401 on disabled/missing/bad sig, and idempotency", async () => {
  const prevKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  const testEncKey = randomBytes(32).toString("base64");
  process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = testEncKey;

  try {
    const webhookSecret = "whsec_billing_unit_test_secret_0123456789abcdef";
    const nowMs = 1_800_000_000_000;
    const ts = String(nowMs / 1000);
    const invoiceId = randomUUID();
    const payload = {
      externalRef: "evt_unit_1",
      invoiceId,
      amountMinor: 5000,
      currency: "USD",
      method: "card",
    };
    const body = JSON.stringify(payload);

    const calls: { action: string; input: unknown; principal: unknown; key: string }[] = [];
    let mockOutcome: unknown = {
      duplicate: false,
      invoice: { id: invoiceId, status: "paid" },
    };
    const runtime = {
      async execute(
        action: string,
        input: unknown,
        principal: unknown,
        key: string,
      ) {
        calls.push({ action, input, principal, key });
        if (mockOutcome instanceof Error) throw mockOutcome;
        return mockOutcome;
      },
    };

    const enabledHandler = createBillingWebhookHandler(
      { runtime, db: createMockWebhookDb({ enabled: true, webhookSecret }) },
      { organizationId: "org-webhook" },
      () => nowMs,
    );

    // Non-POST rejected
    assert.equal(
      (
        await enabledHandler(
          new Request("https://example.test/api/billing/webhook", {
            method: "GET",
          }),
        )
      ).status,
      405,
    );

    // 1 MiB body limit via Content-Length and via stream
    const oversizedHeader = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "content-length": String(MAX_BILLING_WEBHOOK_BYTES + 1),
          "stripe-signature": signBillingWebhook(webhookSecret, ts, "{}"),
        },
        body: "{}",
      }),
    );
    assert.equal(oversizedHeader.status, 413);

    const streamOverLimit = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(600 * 1024));
        controller.enqueue(new Uint8Array(600 * 1024));
        controller.close();
      },
    });
    const oversizedStream = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, "{}"),
        },
        body: streamOverLimit,
        duplex: "half",
      } as RequestInit),
    );
    assert.equal(oversizedStream.status, 413);

    // Invalid JSON with invalid signature MUST return 401 (signature verified before JSON.parse)
    const forgedNotJson = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": `t=${ts},v1=${"a".repeat(64)}`,
        },
        body: "{not-json",
      }),
    );
    assert.equal(forgedNotJson.status, 401);
    assert.equal(forgedNotJson.headers.get("cache-control"), "no-store");
    const forgedBodyText = await forgedNotJson.text();

    // Reformatted JSON fails signature computed over compact JSON
    const pretty = JSON.stringify(payload, null, 2);
    const reformattedRes = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, body),
        },
        body: pretty,
      }),
    );
    assert.equal(reformattedRes.status, 401);

    // Stale timestamp fails
    const staleRes = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(
            webhookSecret,
            Number(ts) - 301,
            body,
          ),
        },
        body,
      }),
    );
    assert.equal(staleRes.status, 401);

    // Disabled app returns uniform 401 (exact same response body as invalid sig)
    const disabledHandler = createBillingWebhookHandler(
      { runtime, db: createMockWebhookDb({ enabled: false, webhookSecret }) },
      { organizationId: "org-webhook" },
      () => nowMs,
    );
    const disabledRes = await disabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, body),
        },
        body,
      }),
    );
    assert.equal(disabledRes.status, 401);
    assert.equal(disabledRes.headers.get("cache-control"), "no-store");
    assert.equal(await disabledRes.text(), forgedBodyText);

    // Missing secret returns uniform 401
    const missingSecretHandler = createBillingWebhookHandler(
      { runtime, db: createMockWebhookDb({ enabled: true, webhookSecret: null }) },
      { organizationId: "org-webhook" },
      () => nowMs,
    );
    const missingSecretRes = await missingSecretHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, body),
        },
        body,
      }),
    );
    assert.equal(missingSecretRes.status, 401);
    assert.equal(await missingSecretRes.text(), forgedBodyText);

    // Unreadable secret (encrypted under different key) returns uniform 401
    const logs: string[] = [];
    const wrongKeyDb = createMockWebhookDb({
      enabled: true,
      webhookSecret,
      encryptionKey: randomBytes(32).toString("base64"),
    });
    const unreadableHandler = createBillingWebhookHandler(
      { runtime, db: wrongKeyDb },
      { organizationId: "org-webhook", log: (m) => logs.push(m) },
      () => nowMs,
    );
    const unreadableRes = await unreadableHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, body),
        },
        body,
      }),
    );
    assert.equal(unreadableRes.status, 401);
    assert.equal(await unreadableRes.text(), forgedBodyText);
    assert.equal(logs.length, 1);

    assert.equal(calls.length, 0);

    // Valid signature -> 200
    const validRes = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, body),
        },
        body,
      }),
    );
    assert.equal(validRes.status, 200);
    assert.deepEqual(await validRes.json(), {
      ok: true,
      duplicate: false,
      invoiceId,
      status: "paid",
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.action, "billing.invoice.recordPayment");
    assert.deepEqual(calls[0]!.principal, {
      organizationId: "org-webhook",
      actor: { kind: "service", id: BILLING_WEBHOOK_SERVICE },
      permissions: ["billing:manage"],
    });

    // Valid signature + malformed JSON -> 400
    const badJsonRes = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "x-billing-signature": signBillingWebhook(
            webhookSecret,
            ts,
            "{bad",
          ),
        },
        body: "{bad",
      }),
    );
    assert.equal(badJsonRes.status, 400);

    // Valid signature + CONFLICT from recordPayment -> 409
    mockOutcome = new ActionError("CONFLICT", "Currency mismatch");
    const conflictRes = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, body),
        },
        body,
      }),
    );
    assert.equal(conflictRes.status, 409);

    // Native Stripe events: checkout.session.completed, payment_intent.succeeded, and ignored events
    mockOutcome = {
      duplicate: false,
      invoice: { id: invoiceId, status: "paid" },
    };
    const callsBeforeStripe = calls.length;

    const csBody = JSON.stringify({
      id: "evt_cs_1",
      type: "checkout.session.completed",
      created: 1800000000,
      data: {
        object: {
          id: "cs_test_1",
          payment_status: "paid",
          payment_intent: "pi_from_cs_1",
          amount_total: 5000,
          currency: "usd",
          metadata: { invoiceId },
        },
      },
    });
    const csRes = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, csBody),
        },
        body: csBody,
      }),
    );
    assert.equal(csRes.status, 200);
    assert.equal(calls.length, callsBeforeStripe + 1);
    assert.deepEqual(calls.at(-1)!.input, {
      invoiceId,
      amountMinor: 5000,
      currency: "USD",
      method: "card",
      externalRef: "pi_from_cs_1",
      receivedAt: "2027-01-15T08:00:00.000Z",
    });

    const piBody = JSON.stringify({
      id: "evt_pi_1",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_direct_1",
          amount: 2500,
          amount_received: 2500,
          currency: "eur",
          metadata: { invoiceId },
        },
      },
    });
    const piRes = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, piBody),
        },
        body: piBody,
      }),
    );
    assert.equal(piRes.status, 200);
    assert.deepEqual(calls.at(-1)!.input, {
      invoiceId,
      amountMinor: 2500,
      currency: "EUR",
      method: "card",
      externalRef: "pi_direct_1",
    });

    const ignoredBody = JSON.stringify({
      id: "evt_ignored_1",
      type: "payment_link.created",
      data: { object: { id: "plink_1" } },
    });
    const ignoredRes = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, ignoredBody),
        },
        body: ignoredBody,
      }),
    );
    assert.equal(ignoredRes.status, 200);
    assert.deepEqual(await ignoredRes.json(), { ok: true, ignored: true });

    const unpaidCsBody = JSON.stringify({
      id: "evt_cs_unpaid",
      type: "checkout.session.completed",
      data: {
        object: {
          id: "cs_unpaid",
          payment_status: "unpaid",
          amount_total: 5000,
          currency: "usd",
          metadata: { invoiceId },
        },
      },
    });
    const unpaidCsRes = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, unpaidCsBody),
        },
        body: unpaidCsBody,
      }),
    );
    assert.equal(unpaidCsRes.status, 200);
    assert.deepEqual(await unpaidCsRes.json(), { ok: true, ignored: true });

    const missingMetaBody = JSON.stringify({
      id: "evt_pi_bad",
      type: "payment_intent.succeeded",
      data: {
        object: {
          id: "pi_missing_meta",
          amount_received: 2500,
          currency: "usd",
          metadata: {},
        },
      },
    });
    const missingMetaRes = await enabledHandler(
      new Request("https://example.test/api/billing/webhook", {
        method: "POST",
        headers: {
          "stripe-signature": signBillingWebhook(webhookSecret, ts, missingMetaBody),
        },
        body: missingMetaBody,
      }),
    );
    assert.equal(missingMetaRes.status, 400);
  } finally {
    if (prevKey === undefined) delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    else process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevKey;
  }
});

/* ───────────────────────── Postgres integration tests ───────────────────────── */

const dbUrl = process.env["DATABASE_URL"];
const skip = dbUrl ? false : "DATABASE_URL not set";

const rolePermissions = {
  owner: [
    "app:manage",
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
  // Idempotent migration re-run
  await migrateCore(connection.db);
  await migrateBilling(connection.db);
});

after(async () => {
  if (connection) await connection.close();
  if (prevTestEncKey === undefined) {
    delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  } else {
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevTestEncKey;
  }
});

async function seedWorkspace(
  db: Db,
  organizationId: string,
  members: Array<{ id: string; role: "owner" | "editor" | "viewer" }>,
) {
  await setWorkspaceAppEnabled(db, organizationId, "billing", true);
  for (const m of members) {
    await db.execute(
      sql`insert into auth_user (id, name, email, email_verified, created_at, updated_at)
          values (${m.id}, ${`User ${m.role}`}, ${`${m.id}@example.test`}, true, now(), now())
          on conflict (id) do nothing`,
    );
    await db.execute(
      sql`insert into memberships (organization_id, user_id, version, role)
          values (${organizationId}, ${m.id}, 1, ${m.role})
          on conflict (organization_id, user_id) do update set role = excluded.role`,
    );
  }
}

function createPlatform(
  db: Db,
  options: {
    emailPort?: EmailOutbound;
    paymentsPort?: PaymentsProvider;
    stripeApiBaseUrl?: string;
    automationStanding?: {
      standing: (
        tx: unknown,
        input: { organizationId: string; automationId: string; retryKey: string },
      ) => Promise<{
        ok: true;
        responsibleMemberId: string;
        permissions: readonly string[];
        definitionHash?: string;
      }>;
    };
  } = {},
) {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const configurations = new ConfigurationRegistry();
  const attributes = new AttributeRegistry(plugins);
  const workers = new WorkerLoopRegistry(plugins);
  const bus = new InMemoryEventBus();
  const ports = new PortRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);
  const execute: ActionRuntime["execute"] = (...args) =>
    runtime.execute(...args);

  if (options.emailPort || options.paymentsPort || options.automationStanding) {
    plugins.register({
      name: "test-adapters",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      provides: [
        ...(options.emailPort ? [EmailOutboundPort.key] : []),
        ...(options.paymentsPort ? [PaymentsProviderPort.key] : []),
        ...(options.automationStanding ? [AutomationApprovalPort.key] : []),
      ],
    });
    if (options.emailPort) {
      ports.provide("test-adapters", EmailOutboundPort, options.emailPort);
    }
    if (options.paymentsPort) {
      ports.provide(
        "test-adapters",
        PaymentsProviderPort,
        options.paymentsPort,
      );
    }
    if (options.automationStanding) {
      ports.provide(
        "test-adapters",
        AutomationApprovalPort,
        options.automationStanding,
      );
    }
  }

  const billingPlugin = createBillingServerPlugin({
    rolePermissions,
    ...(options.stripeApiBaseUrl
      ? { stripeApiBaseUrl: options.stripeApiBaseUrl }
      : {}),
  });

  plugins.register(workspacePlugin.manifest);
  workspacePlugin.install({
    actions,
    configurations,
    attributes,
    bus,
    execute,
    ports,
    workers,
  });

  plugins.register(billingPlugin.manifest);
  billingPlugin.install({
    actions,
    configurations,
    attributes,
    bus,
    execute,
    ports,
    workers,
  });

  return { runtime, actions, workers, bus, ports };
}

test(
  "atomic INV-N allocation under concurrency, defaults, company/contact constraints, and draft-only edits",
  { skip },
  async () => {
    const orgA = `billing-a-${randomUUID()}`;
    const orgB = `billing-b-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, orgA, [{ id: ownerId, role: "owner" }]);
    await seedWorkspace(connection.db, orgB, [{ id: ownerId, role: "owner" }]);

    const companyAId = randomUUID();
    const companyBId = randomUUID();
    const contactAId = randomUUID();
    const contactOtherCompanyId = randomUUID();

    await connection.db.insert(companies).values([
      { organizationId: orgA, id: companyAId, name: "Acme Corp" },
      { organizationId: orgB, id: companyBId, name: "Beta Corp" },
    ]);
    await connection.db.insert(contacts).values([
      {
        organizationId: orgA,
        id: contactAId,
        displayName: "Ada Lovelace",
        email: "ada@acme.example",
        companyId: companyAId,
      },
      {
        organizationId: orgB,
        id: contactOtherCompanyId,
        displayName: "Grace Hopper",
        email: "grace@beta.example",
        companyId: companyBId,
      },
    ]);

    const { runtime } = createPlatform(connection.db);
    const ownerPrincipal: Principal = {
      organizationId: orgA,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    // Configure billing safe defaults via workspace.app.configureDefaults
    await runtime.execute(
      "workspace.app.configureDefaults",
      {
        appId: "billing",
        defaults: {
          defaultCurrency: "EUR",
          defaultDueDays: "15",
          paymentTermsNote: "Net 15 terms apply.",
        },
      },
      ownerPrincipal,
      randomUUID(),
    );

    // Cross-org company/contact rejected
    await assert.rejects(
      runtime.execute(
        "billing.invoice.create",
        {
          companyId: companyBId,
          lineItems: [{ description: "Item", quantity: 1, unitAmountMinor: 100 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
      /Company is not available/,
    );
    await assert.rejects(
      runtime.execute(
        "billing.invoice.create",
        {
          companyId: companyAId,
          contactId: contactOtherCompanyId,
          lineItems: [{ description: "Item", quantity: 1, unitAmountMinor: 100 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
      /Contact is not available/,
    );

    // Parallel invoice creations allocate unique contiguous INV-1..INV-5
    const created = await Promise.all(
      Array.from({ length: 5 }, (_, i) =>
        runtime
          .execute(
            "billing.invoice.create",
            {
              companyId: companyAId,
              contactId: i === 0 ? contactAId : null,
              lineItems: [
                {
                  description: `Line ${i}`,
                  quantity: 2,
                  unitAmountMinor: 1500,
                },
              ],
            },
            ownerPrincipal,
            randomUUID(),
          )
          .then((res) => BillingInvoiceView.parse(res)),
      ),
    );
    const numbers = created.map((inv) => inv.invoiceNumber).sort();
    assert.deepEqual(numbers, ["INV-1", "INV-2", "INV-3", "INV-4", "INV-5"]);
    assert.equal(created[0]!.currency, "EUR");
    assert.equal(created[0]!.note, "Net 15 terms apply.");
    assert.equal(created[0]!.totalMinor, 3000);
    assert.equal(created[0]!.balanceDueMinor, 3000);

    // Separate org starts at INV-1
    const invOrgB = BillingInvoiceView.parse(
      await runtime.execute(
        "billing.invoice.create",
        {
          companyId: companyBId,
          lineItems: [{ description: "Setup", quantity: 1, unitAmountMinor: 500 }],
        },
        { ...ownerPrincipal, organizationId: orgB },
        randomUUID(),
      ),
    );
    assert.equal(invOrgB.invoiceNumber, "INV-1");

    // Cross-org read returns NOT_FOUND
    await assert.rejects(
      runtime.execute(
        "billing.invoice.get",
        { id: invOrgB.id },
        ownerPrincipal,
      ),
      (err) => err instanceof ActionError && err.code === "NOT_FOUND",
    );

    // Draft update & optimistic concurrency
    const draft = created.find((i) => i.contactId === contactAId)!;
    const updated = BillingInvoiceView.parse(
      await runtime.execute(
        "billing.invoice.update",
        {
          id: draft.id,
          expectedVersion: draft.version,
          lineItems: [
            { description: "Updated", quantity: 3, unitAmountMinor: 2000 },
          ],
          recipientEmail: "ada@acme.example",
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(updated.version, 2);
    assert.equal(updated.totalMinor, 6000);

    // Stale expectedVersion fails
    await assert.rejects(
      runtime.execute(
        "billing.invoice.update",
        { id: draft.id, expectedVersion: 1, note: "stale" },
        ownerPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Deleting referenced contact sets contact_id to NULL cleanly; deleting company is restricted
    await connection.db
      .delete(contacts)
      .where(and(eq(contacts.organizationId, orgA), eq(contacts.id, contactAId)));
    const afterContactDelete = BillingInvoiceDetailView.parse(
      await runtime.execute("billing.invoice.get", { id: draft.id }, ownerPrincipal),
    );
    assert.equal(afterContactDelete.contactId, null);
    await assert.rejects(
      connection.db
        .delete(companies)
        .where(and(eq(companies.organizationId, orgA), eq(companies.id, companyAId))),
    );
  },
);

test(
  "payment recording invariants, externalRef idempotency, void guards, and agent approval gating",
  { skip },
  async () => {
    const org = `billing-pay-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Pay Co" });

    const { runtime, bus } = createPlatform(connection.db);
    const published: string[] = [];
    for (const evt of events) {
      bus.subscribe(evt.type, async (event) => {
        if (event.organizationId === org) published.push(event.type);
      });
    }

    const ownerPrincipal: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    const draft = BillingInvoiceView.parse(
      await runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "ap@payco.example",
          lineItems: [
            { description: "Consulting", quantity: 1, unitAmountMinor: 10000 },
          ],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );

    // Cannot record payment on draft
    await assert.rejects(
      runtime.execute(
        "billing.invoice.recordPayment",
        { invoiceId: draft.id, amountMinor: 5000, currency: "USD" },
        ownerPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Autonomous agent calling external_effect actions is intercepted for approval
    const agentPrincipal: Principal = {
      organizationId: org,
      actor: { kind: "agent", id: "billing-agent", runId: "run-1" },
      permissions: [...rolePermissions.owner],
      autonomyPolicy: {
        read: "auto",
        internal_write: "auto",
        external_effect: "auto",
        admin: "deny",
        actionOverrides: {},
      },
    };
    const pendingOutcome = PendingApprovalOutcome.parse(
      await runtime.execute(
        "billing.invoice.send",
        { id: draft.id, createPaymentLink: false },
        agentPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(pendingOutcome.status, "pending_approval");

    // Zero-total invoice cannot be sent
    const zeroDraft = BillingInvoiceView.parse(
      await runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "ap@payco.example",
          lineItems: [{ description: "Free", quantity: 1, unitAmountMinor: 0 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    await assert.rejects(
      runtime.execute(
        "billing.invoice.send",
        { id: zeroDraft.id, createPaymentLink: false },
        ownerPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // expectedVersion mismatch rejected on send
    await assert.rejects(
      runtime.execute(
        "billing.invoice.send",
        { id: draft.id, expectedVersion: 99, createPaymentLink: false },
        ownerPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Send as owner -> draft -> sent; draft update now blocked
    const sent = BillingInvoiceView.parse(
      await runtime.execute(
        "billing.invoice.send",
        { id: draft.id, expectedVersion: draft.version, createPaymentLink: false },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(sent.status, "sent");
    assert.equal(sent.emailStatus, "queued");
    assert.equal(sent.paymentLinkStatus, "none");

    // Double-send while email is still queued is blocked
    await assert.rejects(
      runtime.execute(
        "billing.invoice.send",
        { id: draft.id },
        ownerPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Update after send fails
    await assert.rejects(
      runtime.execute(
        "billing.invoice.update",
        { id: draft.id, note: "nope" },
        ownerPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Currency mismatch rejected
    await assert.rejects(
      runtime.execute(
        "billing.invoice.recordPayment",
        { invoiceId: draft.id, amountMinor: 4000, currency: "EUR" },
        ownerPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Overpayment rejected
    await assert.rejects(
      runtime.execute(
        "billing.invoice.recordPayment",
        { invoiceId: draft.id, amountMinor: 10001, currency: "USD" },
        ownerPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Partial payment -> partially_paid
    const partial = (await runtime.execute(
      "billing.invoice.recordPayment",
      {
        invoiceId: draft.id,
        amountMinor: 4000,
        currency: "USD",
        method: "ach",
        externalRef: "ach_001",
      },
      ownerPrincipal,
      randomUUID(),
    )) as { invoice: BillingInvoiceView; duplicate: boolean };
    assert.equal(partial.duplicate, false);
    assert.equal(partial.invoice.status, "partially_paid");
    assert.equal(partial.invoice.paidMinor, 4000);
    assert.equal(partial.invoice.balanceDueMinor, 6000);

    // Duplicate externalRef returns idempotently without double-crediting
    const dup = (await runtime.execute(
      "billing.invoice.recordPayment",
      {
        invoiceId: draft.id,
        amountMinor: 4000,
        currency: "USD",
        method: "ach",
        externalRef: "ach_001",
      },
      ownerPrincipal,
      randomUUID(),
    )) as { invoice: BillingInvoiceView; duplicate: boolean };
    assert.equal(dup.duplicate, true);
    assert.equal(dup.invoice.paidMinor, 4000);

    // Same externalRef on same invoice with DIFFERENT amountMinor -> CONFLICT
    await assert.rejects(
      runtime.execute(
        "billing.invoice.recordPayment",
        {
          invoiceId: draft.id,
          amountMinor: 5000,
          currency: "USD",
          method: "ach",
          externalRef: "ach_001",
        },
        ownerPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // expectedVersion mismatch on recordPayment -> CONFLICT
    await assert.rejects(
      runtime.execute(
        "billing.invoice.recordPayment",
        {
          invoiceId: draft.id,
          expectedVersion: 1,
          amountMinor: 1000,
          currency: "USD",
        },
        ownerPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Voiding partially paid invoice is rejected
    await assert.rejects(
      runtime.execute(
        "billing.invoice.void",
        { id: draft.id },
        ownerPrincipal,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Remaining payment -> paid
    const paid = (await runtime.execute(
      "billing.invoice.recordPayment",
      {
        invoiceId: draft.id,
        amountMinor: 6000,
        currency: "USD",
        method: "wire",
        externalRef: "wire_002",
      },
      ownerPrincipal,
      randomUUID(),
    )) as { invoice: BillingInvoiceView; duplicate: boolean };
    assert.equal(paid.invoice.status, "paid");
    assert.equal(paid.invoice.paidMinor, 10000);
    assert.equal(paid.invoice.balanceDueMinor, 0);
    assert.ok(paid.invoice.paidAt);

    // Voiding a second unpaid draft succeeds and clears queued status
    const draft2 = BillingInvoiceView.parse(
      await runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "ap@payco.example",
          lineItems: [{ description: "Item", quantity: 1, unitAmountMinor: 500 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    await runtime.execute(
      "billing.invoice.send",
      { id: draft2.id },
      ownerPrincipal,
      randomUUID(),
    );
    const voided = BillingInvoiceView.parse(
      await runtime.execute(
        "billing.invoice.void",
        { id: draft2.id },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(voided.status, "void");
    assert.equal(voided.emailStatus, "none");
    assert.equal(voided.paymentLinkStatus, "none");
    assert.ok(voided.voidedAt);

    // List pagination check
    const page = BillingInvoicePage.parse(
      await runtime.execute(
        "billing.invoice.list",
        { limit: 1 },
        ownerPrincipal,
      ),
    );
    assert.equal(page.rows.length, 1);
    assert.ok(page.nextCursor);

    assert.ok(published.includes("billing.invoice.created"));
    assert.ok(published.includes("billing.invoice.sent"));
    assert.ok(published.includes("billing.payment.recorded"));
    assert.ok(published.includes("billing.invoice.paid"));
    assert.ok(published.includes("billing.invoice.voided"));
  },
);

test(
  "DB-tx-free email & paymentLink workers (port + Stripe HTTP fallback), role downgrade block, and nextWakeAt idle null",
  { skip },
  async () => {
    const org = `billing-wrk-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const editorId = `editor-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [
      { id: ownerId, role: "owner" },
      { id: editorId, role: "editor" },
    ]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Worker Co" });

    // Local mock Stripe server (2-step /v1/prices -> /v1/payment_links + deactivation)
    const stripeCalls: {
      url: string;
      auth: string | undefined;
      stripeVersion: string | undefined;
      idempotencyKey: string | undefined;
      body: string;
    }[] = [];
    const stripeServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req as IncomingMessage) chunks.push(chunk as Buffer);
      const url = req.url ?? "";
      stripeCalls.push({
        url,
        auth: req.headers.authorization,
        stripeVersion:
          typeof req.headers["stripe-version"] === "string"
            ? req.headers["stripe-version"]
            : undefined,
        idempotencyKey:
          typeof req.headers["idempotency-key"] === "string"
            ? req.headers["idempotency-key"]
            : undefined,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      if (url === "/v1/prices") {
        res.end(JSON.stringify({ id: "price_stripe_test_1" }));
      } else if (url === "/v1/payment_links") {
        res.end(
          JSON.stringify({
            id: "plink_stripe_test_1",
            url: "https://pay.stripe.test/plink_stripe_test_1",
          }),
        );
      } else {
        res.end(JSON.stringify({ id: "plink_stripe_test_1", active: false }));
      }
    });
    await new Promise<void>((done) => stripeServer.listen(0, "127.0.0.1", done));
    const stripeBaseUrl = `http://127.0.0.1:${(stripeServer.address() as AddressInfo).port}`;

    try {
      const sentEmails: { message: OutboundEmail; statusObservedInDb: string | undefined }[] = [];
      const emailPort: EmailOutbound = {
        provider: "mock-mail",
        async send({ message }) {
          // Verify claim transaction ALREADY committed before external HTTP call!
          const invoiceIdMatch = /^billing-invoice-([0-9a-f-]+)-v\d+$/.exec(
            message.idempotencyKey,
          );
          const [row] = await connection.db
            .select({ emailStatus: billingInvoices.emailStatus })
            .from(billingInvoices)
            .where(
              and(
                eq(billingInvoices.organizationId, org),
                eq(billingInvoices.id, invoiceIdMatch![1]!),
              ),
            );
          sentEmails.push({ message, statusObservedInDb: row?.emailStatus });
          return {
            status: "sent",
            providerMessageId: `<msg-${randomUUID()}@mock.test>`,
            internetMessageId: null,
            providerThreadId: null,
          };
        },
      };

      const portLinksCalled: string[] = [];
      const paymentsPort: PaymentsProvider = {
        async getCustomer() {
          return null;
        },
        async listInvoices() {
          return [];
        },
        async createPaymentLink(input) {
          portLinksCalled.push(input.idempotencyKey);
          return {
            id: "pl_port_123",
            url: "https://payments.example.test/pl_port_123",
          };
        },
      };

      const platformWithPorts = createPlatform(connection.db, {
        emailPort,
        paymentsPort,
        stripeApiBaseUrl: stripeBaseUrl,
      });

      const ownerPrincipal: Principal = {
        organizationId: org,
        actor: { kind: "user", id: ownerId },
        permissions: [...rolePermissions.owner],
      };
      const editorPrincipal: Principal = {
        organizationId: org,
        actor: { kind: "user", id: editorId },
        permissions: [...rolePermissions.editor],
      };

      // Configure secrets via workspace.app.configure
      await platformWithPorts.runtime.execute(
        "workspace.app.configure",
        {
          appId: "billing",
          config: { emailFromAddress: "billing@example.test" },
          secrets: {
            emailApiKey: "mail_key_test_123",
            providerApiKey: "sk_test_stripe_key_123",
            providerWebhookSecret: "whsec_test_billing_123",
          },
        },
        ownerPrincipal,
        randomUUID(),
      );
      await platformWithPorts.runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: "billing:default",
          module: "billing",
          fromAddress: "billing@example.test",
          mailLane: "transactional",
          providerKind: "custom",
          transport: "email.outbound",
        },
        ownerPrincipal,
        randomUUID(),
      );

      const emailLoop = platformWithPorts.workers
        .list()
        .find((l) => l.plugin === "billing" && l.id === "email-deliveries")!;
      const linkLoop = platformWithPorts.workers
        .list()
        .find((l) => l.plugin === "billing" && l.id === "payment-links")!;

      // Idle nextWakeAt returns null
      assert.equal(
        await emailLoop.nextWakeAt!({
          db: connection.db,
          organizationId: org,
          ports: platformWithPorts.ports,
        }),
        null,
      );
      assert.equal(
        await linkLoop.nextWakeAt!({
          db: connection.db,
          organizationId: org,
          ports: platformWithPorts.ports,
        }),
        null,
      );

      // Create & send invoice 1 as editor
      const inv1 = BillingInvoiceView.parse(
        await platformWithPorts.runtime.execute(
          "billing.invoice.create",
          {
            companyId,
            currency: "USD",
            recipientEmail: "buyer@example.test",
            lineItems: [{ description: "Plan", quantity: 1, unitAmountMinor: 5000 }],
          },
          editorPrincipal,
          randomUUID(),
        ),
      );
      await platformWithPorts.runtime.execute(
        "billing.invoice.send",
        { id: inv1.id, createPaymentLink: true },
        editorPrincipal,
        randomUUID(),
      );

      // H1: emailLoop waits while paymentLinkStatus === "queued"!
      assert.equal(
        await emailLoop.nextWakeAt!({
          db: connection.db,
          organizationId: org,
          ports: platformWithPorts.ports,
        }),
        null,
      );
      const abort = new AbortController();
      assert.equal(
        await emailLoop.runOnce({
          db: connection.db,
          runtime: platformWithPorts.runtime,
          ports: platformWithPorts.ports,
          organizationId: org,
          signal: abort.signal,
        }),
        false,
      );
      assert.equal(sentEmails.length, 0);

      const wakeLink = await linkLoop.nextWakeAt!({
        db: connection.db,
        organizationId: org,
        ports: platformWithPorts.ports,
      });
      assert.ok(wakeLink && wakeLink.getTime() <= Date.now());

      assert.equal(
        await linkLoop.runOnce({
          db: connection.db,
          runtime: platformWithPorts.runtime,
          ports: platformWithPorts.ports,
          organizationId: org,
          signal: abort.signal,
        }),
        true,
      );
      assert.equal(portLinksCalled.length, 1);

      // Now emailLoop wakes and sends email WITH the payment link URL in the body!
      const wakeEmail = await emailLoop.nextWakeAt!({
        db: connection.db,
        organizationId: org,
        ports: platformWithPorts.ports,
      });
      assert.ok(wakeEmail && wakeEmail.getTime() <= Date.now());
      assert.equal(
        await emailLoop.runOnce({
          db: connection.db,
          runtime: platformWithPorts.runtime,
          ports: platformWithPorts.ports,
          organizationId: org,
          signal: abort.signal,
        }),
        true,
      );
      assert.equal(sentEmails.length, 1);
      assert.equal(sentEmails[0]!.statusObservedInDb, "sending");
      assert.match(
        sentEmails[0]!.message.text,
        /https:\/\/payments\.example\.test\/pl_port_123/,
      );

      const inv1After = BillingInvoiceDetailView.parse(
        await platformWithPorts.runtime.execute(
          "billing.invoice.get",
          { id: inv1.id },
          ownerPrincipal,
        ),
      );
      assert.equal(inv1After.emailStatus, "sent");
      assert.equal(inv1After.paymentLinkStatus, "created");
      assert.equal(
        inv1After.paymentLinkUrl,
        "https://payments.example.test/pl_port_123",
      );

      // Idle again -> nextWakeAt returns null
      assert.equal(
        await emailLoop.nextWakeAt!({
          db: connection.db,
          organizationId: org,
          ports: platformWithPorts.ports,
        }),
        null,
      );
      assert.equal(
        await linkLoop.nextWakeAt!({
          db: connection.db,
          organizationId: org,
          ports: platformWithPorts.ports,
        }),
        null,
      );

      // Role downgrade blocks queued send before calling EmailOutboundPort
      const inv2 = BillingInvoiceView.parse(
        await platformWithPorts.runtime.execute(
          "billing.invoice.create",
          {
            companyId,
            currency: "USD",
            recipientEmail: "buyer2@example.test",
            lineItems: [{ description: "Plan", quantity: 1, unitAmountMinor: 2500 }],
          },
          editorPrincipal,
          randomUUID(),
        ),
      );
      await platformWithPorts.runtime.execute(
        "billing.invoice.send",
        { id: inv2.id, createPaymentLink: false },
        editorPrincipal,
        randomUUID(),
      );
      // Downgrade editor -> viewer before worker runs
      await connection.db.execute(
        sql`update memberships set role = 'viewer' where organization_id = ${org} and user_id = ${editorId}`,
      );
      const sentBefore = sentEmails.length;
      await emailLoop.runOnce({
        db: connection.db,
        runtime: platformWithPorts.runtime,
        ports: platformWithPorts.ports,
        organizationId: org,
        signal: abort.signal,
      });
      assert.equal(sentEmails.length, sentBefore);
      const inv2After = BillingInvoiceDetailView.parse(
        await platformWithPorts.runtime.execute(
          "billing.invoice.get",
          { id: inv2.id },
          ownerPrincipal,
        ),
      );
      assert.equal(inv2After.emailStatus, "blocked");

      // Two-step Stripe HTTP fallback: /v1/prices -> /v1/payment_links + deactivation on partial payment
      const platformStripeOnly = createPlatform(connection.db, {
        stripeApiBaseUrl: stripeBaseUrl,
      });
      const stripeLinkLoop = platformStripeOnly.workers
        .list()
        .find((l) => l.plugin === "billing" && l.id === "payment-links")!;

      const inv3 = BillingInvoiceView.parse(
        await platformStripeOnly.runtime.execute(
          "billing.invoice.create",
          {
            companyId,
            currency: "USD",
            recipientEmail: "stripe@example.test",
            lineItems: [{ description: "Stripe Plan", quantity: 1, unitAmountMinor: 7500 }],
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      await platformStripeOnly.runtime.execute(
        "billing.invoice.send",
        { id: inv3.id, createPaymentLink: true },
        ownerPrincipal,
        randomUUID(),
      );
      await stripeLinkLoop.runOnce({
        db: connection.db,
        runtime: platformStripeOnly.runtime,
        ports: platformStripeOnly.ports,
        organizationId: org,
        signal: abort.signal,
      });
      assert.equal(stripeCalls.length, 2);
      assert.equal(stripeCalls[0]!.url, "/v1/prices");
      assert.equal(stripeCalls[0]!.stripeVersion, "2024-06-20");
      assert.match(stripeCalls[0]!.idempotencyKey ?? "", /:price$/);
      assert.equal(stripeCalls[1]!.url, "/v1/payment_links");
      assert.equal(stripeCalls[1]!.stripeVersion, "2024-06-20");
      assert.match(stripeCalls[1]!.idempotencyKey ?? "", /:link$/);
      assert.equal(stripeCalls[1]!.auth, "Bearer sk_test_stripe_key_123");
      const linkParams = new URLSearchParams(stripeCalls[1]!.body);
      assert.equal(linkParams.get("line_items[0][price]"), "price_stripe_test_1");
      assert.equal(linkParams.get("restrictions[completed_sessions][limit]"), "1");
      assert.equal(linkParams.get("payment_intent_data[metadata][invoiceId]"), inv3.id);

      const inv3After = BillingInvoiceDetailView.parse(
        await platformStripeOnly.runtime.execute(
          "billing.invoice.get",
          { id: inv3.id },
          ownerPrincipal,
        ),
      );
      assert.equal(inv3After.paymentLinkStatus, "created");
      assert.equal(
        inv3After.paymentLinkUrl,
        "https://pay.stripe.test/plink_stripe_test_1",
      );

      // Partial payment clears active link and queues deactivation
      await platformStripeOnly.runtime.execute(
        "billing.invoice.recordPayment",
        {
          invoiceId: inv3.id,
          amountMinor: 2500,
          currency: "USD",
          method: "manual",
          externalRef: "manual_partial_1",
        },
        ownerPrincipal,
        randomUUID(),
      );
      const inv3Partial = BillingInvoiceDetailView.parse(
        await platformStripeOnly.runtime.execute(
          "billing.invoice.get",
          { id: inv3.id },
          ownerPrincipal,
        ),
      );
      assert.equal(inv3Partial.paymentLinkStatus, "none");
      assert.equal(inv3Partial.paymentLinkUrl, null);
      const wakeDeactivate = await stripeLinkLoop.nextWakeAt!({
        db: connection.db,
        organizationId: org,
        ports: platformStripeOnly.ports,
      });
      assert.ok(wakeDeactivate && wakeDeactivate.getTime() <= Date.now());
      assert.equal(
        await stripeLinkLoop.runOnce({
          db: connection.db,
          runtime: platformStripeOnly.runtime,
          ports: platformStripeOnly.ports,
          organizationId: org,
          signal: abort.signal,
        }),
        true,
      );
      assert.equal(stripeCalls.length, 3);
      assert.equal(stripeCalls[2]!.url, "/v1/payment_links/plink_stripe_test_1");
      assert.equal(stripeCalls[2]!.body, "active=false");
      assert.equal(
        await stripeLinkLoop.nextWakeAt!({
          db: connection.db,
          organizationId: org,
          ports: platformStripeOnly.ports,
        }),
        null,
      );

      // End-to-end signed webhook settlement for remaining balance (5000)
      const webhookHandler = createBillingWebhookHandler(
        { runtime: platformStripeOnly.runtime, db: connection.db },
        { organizationId: org },
      );
      const hookBody = JSON.stringify({
        externalRef: "pi_e2e_1",
        invoiceId: inv3.id,
        amountMinor: 5000,
        currency: "USD",
        method: "card",
      });
      const tsNow = Math.floor(Date.now() / 1000);
      const sig = signBillingWebhook("whsec_test_billing_123", tsNow, hookBody);

      const res1 = await webhookHandler(
        new Request("https://example.test/api/billing/webhook", {
          method: "POST",
          headers: { "stripe-signature": sig },
          body: hookBody,
        }),
      );
      assert.equal(res1.status, 200);
      assert.deepEqual(await res1.json(), {
        ok: true,
        duplicate: false,
        invoiceId: inv3.id,
        status: "paid",
      });

      // Redelivery with different JSON spacing -> still duplicate: true via externalRef
      const hookBody2 = JSON.stringify(JSON.parse(hookBody), null, 2);
      const sig2 = signBillingWebhook("whsec_test_billing_123", tsNow, hookBody2);
      const res2 = await webhookHandler(
        new Request("https://example.test/api/billing/webhook", {
          method: "POST",
          headers: { "stripe-signature": sig2 },
          body: hookBody2,
        }),
      );
      assert.equal(res2.status, 200);
      assert.deepEqual(await res2.json(), {
        ok: true,
        duplicate: true,
        invoiceId: inv3.id,
        status: "paid",
      });

      const [paymentCount] = await connection.db
        .select({ count: sql<number>`count(*)::int` })
        .from(billingPayments)
        .where(
          and(
            eq(billingPayments.organizationId, org),
            eq(billingPayments.invoiceId, inv3.id),
          ),
        );
      assert.equal(paymentCount?.count, 2);

      // Disabling billing app -> webhook returns uniform 401
      await setWorkspaceAppEnabled(connection.db, org, "billing", false);
      const disabledHookRes = await webhookHandler(
        new Request("https://example.test/api/billing/webhook", {
          method: "POST",
          headers: { "stripe-signature": sig },
          body: hookBody,
        }),
      );
      assert.equal(disabledHookRes.status, 401);
    } finally {
      await new Promise((done) => stripeServer.close(done));
    }
  },
);

test(
  "concurrent recordPayment overpayment, shared externalRef, and cross-invoice externalRef conflict handling",
  { skip },
  async () => {
    const org = `billing-race-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Race Co" });

    const { runtime } = createPlatform(connection.db);
    const ownerPrincipal: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    const makeSentInvoice = async (amountMinor: number) => {
      const inv = BillingInvoiceView.parse(
        await runtime.execute(
          "billing.invoice.create",
          {
            companyId,
            currency: "USD",
            recipientEmail: "race@example.test",
            lineItems: [{ description: "Item", quantity: 1, unitAmountMinor: amountMinor }],
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      await runtime.execute(
        "billing.invoice.send",
        { id: inv.id, createPaymentLink: false },
        ownerPrincipal,
        randomUUID(),
      );
      return inv;
    };

    // 1. Concurrent overpayment race: 6 x 2500 on 10000 invoice -> 4 succeed, 2 CONFLICT, balance=0
    const invOver = await makeSentInvoice(10000);
    const overOutcomes = await Promise.allSettled(
      Array.from({ length: 6 }, () =>
        runtime.execute(
          "billing.invoice.recordPayment",
          { invoiceId: invOver.id, amountMinor: 2500, currency: "USD" },
          ownerPrincipal,
          randomUUID(),
        ),
      ),
    );
    assert.equal(overOutcomes.filter((r) => r.status === "fulfilled").length, 4);
    const overRejected = overOutcomes.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    assert.equal(overRejected.length, 2);
    for (const r of overRejected) {
      assert.ok(r.reason instanceof ActionError && r.reason.code === "CONFLICT");
    }
    const overDetail = BillingInvoiceDetailView.parse(
      await runtime.execute("billing.invoice.get", { id: invOver.id }, ownerPrincipal),
    );
    assert.equal(overDetail.paidMinor, 10000);
    assert.equal(overDetail.balanceDueMinor, 0);
    assert.equal(overDetail.status, "paid");

    // 2. Concurrent same externalRef on one invoice -> 1 non-duplicate, rest duplicate: true
    const invSameRef = await makeSentInvoice(10000);
    const sharedRef = `same_ref_${randomUUID()}`;
    const sameRefOutcomes = (await Promise.all(
      Array.from({ length: 6 }, () =>
        runtime.execute(
          "billing.invoice.recordPayment",
          {
            invoiceId: invSameRef.id,
            amountMinor: 4000,
            currency: "USD",
            externalRef: sharedRef,
          },
          ownerPrincipal,
          randomUUID(),
        ),
      ),
    )) as Array<{ duplicate: boolean }>;
    assert.equal(sameRefOutcomes.filter((r) => !r.duplicate).length, 1);
    assert.equal(sameRefOutcomes.filter((r) => r.duplicate).length, 5);
    const sameRefDetail = BillingInvoiceDetailView.parse(
      await runtime.execute("billing.invoice.get", { id: invSameRef.id }, ownerPrincipal),
    );
    assert.equal(sameRefDetail.paidMinor, 4000);
    assert.equal(sameRefDetail.payments.length, 1);

    // 3. Concurrent same externalRef across two different invoices -> loser must fail with ActionError("CONFLICT"), not raw 23505
    const inv1 = await makeSentInvoice(5000);
    const inv2 = await makeSentInvoice(5000);
    const crossRef = `cross_ref_${randomUUID()}`;
    const crossOutcomes = await Promise.allSettled([
      runtime.execute(
        "billing.invoice.recordPayment",
        { invoiceId: inv1.id, amountMinor: 5000, currency: "USD", externalRef: crossRef },
        ownerPrincipal,
        randomUUID(),
      ),
      runtime.execute(
        "billing.invoice.recordPayment",
        { invoiceId: inv2.id, amountMinor: 5000, currency: "USD", externalRef: crossRef },
        ownerPrincipal,
        randomUUID(),
      ),
    ]);
    assert.equal(crossOutcomes.filter((r) => r.status === "fulfilled").length, 1);
    const crossRejected = crossOutcomes.filter(
      (r): r is PromiseRejectedResult => r.status === "rejected",
    );
    assert.equal(crossRejected.length, 1);
    assert.ok(
      crossRejected[0]!.reason instanceof ActionError &&
        crossRejected[0]!.reason.code === "CONFLICT",
      `Expected ActionError(CONFLICT), got ${String(crossRejected[0]!.reason)}`,
    );
  },
);

test(
  "concurrent email-deliveries and payment-links workers succeed on the same sent invoice without version collision",
  { skip },
  async () => {
    const org = `billing-conc-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Concurrent Co" });

    let emailCalls = 0;
    let linkCalls = 0;
    const emailPort: EmailOutbound = {
      provider: "mock-mail",
      async send() {
        emailCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return {
          status: "sent",
          providerMessageId: `<conc-${randomUUID()}@mock.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    const paymentsPort: PaymentsProvider = {
      async getCustomer() {
        return null;
      },
      async listInvoices() {
        return [];
      },
      async createPaymentLink() {
        linkCalls += 1;
        await new Promise((r) => setTimeout(r, 25));
        return {
          id: `pl_conc_${randomUUID()}`,
          url: "https://payments.example.test/pl_conc",
        };
      },
    };

    const platform = createPlatform(connection.db, { emailPort, paymentsPort });
    const ownerPrincipal: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "billing",
        config: { emailFromAddress: "billing@example.test" },
        secrets: { emailApiKey: "mail_key_concurrent" },
      },
      ownerPrincipal,
      randomUUID(),
    );
    await platform.runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: "billing:default",
        module: "billing",
        fromAddress: "billing@example.test",
        mailLane: "transactional",
        providerKind: "custom",
        transport: "email.outbound",
      },
      ownerPrincipal,
      randomUUID(),
    );

    const draft = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "conc@example.test",
          lineItems: [{ description: "Seat", quantity: 2, unitAmountMinor: 5000 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "billing.invoice.send",
      { id: draft.id, createPaymentLink: true },
      ownerPrincipal,
      randomUUID(),
    );

    const emailLoop = platform.workers
      .list()
      .find((l) => l.plugin === "billing" && l.id === "email-deliveries")!;
    const linkLoop = platform.workers
      .list()
      .find((l) => l.plugin === "billing" && l.id === "payment-links")!;

    const abort = new AbortController();
    // Under H1, emailLoop waits while paymentLinkStatus === "queued"
    const [emailWaiting, linkWorked] = await Promise.all([
      emailLoop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: abort.signal,
      }),
      linkLoop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: abort.signal,
      }),
    ]);
    assert.equal(emailWaiting, false);
    assert.equal(linkWorked, true);
    assert.equal(linkCalls, 1);

    // Partial payment clears link + queues deactivation while email is still queued; run BOTH workers concurrently on the same row
    await platform.runtime.execute(
      "billing.invoice.recordPayment",
      {
        invoiceId: draft.id,
        amountMinor: 2000,
        currency: "USD",
        method: "manual",
        externalRef: "conc_partial_1",
      },
      ownerPrincipal,
      randomUUID(),
    );

    const [emailWorked, deactivateWorked] = await Promise.all([
      emailLoop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: abort.signal,
      }),
      linkLoop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: abort.signal,
      }),
    ]);

    assert.equal(emailWorked, true);
    assert.equal(deactivateWorked, true);
    assert.equal(emailCalls, 1);

    const detail = BillingInvoiceDetailView.parse(
      await platform.runtime.execute(
        "billing.invoice.get",
        { id: draft.id },
        ownerPrincipal,
      ),
    );
    assert.equal(detail.emailStatus, "sent");
    assert.equal(detail.paymentLinkStatus, "none");
    assert.equal(detail.paymentLinkUrl, null);

    // Also verify send with omitted createPaymentLink on an unconfigured provider sets paymentLinkStatus="none" and sends email immediately
    const orgNoProvider = `billing-noprov-${randomUUID()}`;
    await seedWorkspace(connection.db, orgNoProvider, [{ id: ownerId, role: "owner" }]);
    const compNoProv = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: orgNoProvider, id: compNoProv, name: "NoProv Co" });
    const platformNoProv = createPlatform(connection.db, { emailPort });
    const noProvOwner: Principal = {
      organizationId: orgNoProvider,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    await platformNoProv.runtime.execute(
      "workspace.app.configure",
      {
        appId: "billing",
        config: { emailFromAddress: "billing@example.test" },
        secrets: { emailApiKey: "mail_key_noprov" },
      },
      noProvOwner,
      randomUUID(),
    );
    await platformNoProv.runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: "billing:default",
        module: "billing",
        fromAddress: "billing@example.test",
        mailLane: "transactional",
        providerKind: "custom",
        transport: "email.outbound",
      },
      noProvOwner,
      randomUUID(),
    );
    const invNoProv = BillingInvoiceView.parse(
      await platformNoProv.runtime.execute(
        "billing.invoice.create",
        {
          companyId: compNoProv,
          currency: "USD",
          recipientEmail: "noprov@example.test",
          lineItems: [{ description: "Seat", quantity: 1, unitAmountMinor: 1000 }],
        },
        noProvOwner,
        randomUUID(),
      ),
    );
    const sentNoProv = BillingInvoiceView.parse(
      await platformNoProv.runtime.execute(
        "billing.invoice.send",
        { id: invNoProv.id },
        noProvOwner,
        randomUUID(),
      ),
    );
    assert.equal(sentNoProv.paymentLinkStatus, "none");
    const noProvEmailLoop = platformNoProv.workers
      .list()
      .find((l) => l.plugin === "billing" && l.id === "email-deliveries")!;
    assert.equal(
      await noProvEmailLoop.runOnce({
        db: connection.db,
        runtime: platformNoProv.runtime,
        ports: platformNoProv.ports,
        organizationId: orgNoProvider,
        signal: abort.signal,
      }),
      true,
    );
    const noProvDetail = BillingInvoiceDetailView.parse(
      await platformNoProv.runtime.execute(
        "billing.invoice.get",
        { id: invNoProv.id },
        noProvOwner,
      ),
    );
    assert.equal(noProvDetail.emailStatus, "sent");

    assert.equal(
      await emailLoop.nextWakeAt!({
        db: connection.db,
        organizationId: org,
        ports: platform.ports,
      }),
      null,
    );
    assert.equal(
      await linkLoop.nextWakeAt!({
        db: connection.db,
        organizationId: org,
        ports: platform.ports,
      }),
      null,
    );
  },
);

test(
  "billing.invoice.send enforces externalSend, approvalPreview, Personal AI / Four-Eyes / Automation approver attribution, send barrier claim gating, and registered transactional sender requirement",
  { skip },
  async () => {
    const org = `billing-safety-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const secondOwnerId = `owner2-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [
      { id: ownerId, role: "owner" },
      { id: secondOwnerId, role: "owner" },
    ]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Safety Co" });

    let emailCalls = 0;
    const emailPort: EmailOutbound = {
      provider: "custom",
      async send() {
        emailCalls += 1;
        return {
          status: "sent",
          providerMessageId: `<safety-${randomUUID()}@mock.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    const platform = createPlatform(connection.db, {
      emailPort,
      automationStanding: {
        async standing() {
          return {
            ok: true,
            responsibleMemberId: ownerId,
            permissions: [...rolePermissions.owner],
          };
        },
      },
    });
    const sendAction = platform.actions.get("billing.invoice.send");
    assert.equal(sendAction?.externalSend, true);
    assert.equal(sendAction?.alwaysRequireAgentApproval, true);
    assert.equal(typeof sendAction?.approvalPreview, "function");
    assert.equal(typeof sendAction?.approvalPolicyFacts, "function");
    assert.equal(
      typeof platform.actions.get("billing.invoice.void")?.approvalPolicyFacts,
      "function",
    );
    assert.equal(
      typeof platform.actions.get("billing.invoice.recordPayment")
        ?.approvalPolicyFacts,
      "function",
    );

    const ownerPrincipal: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    const secondOwnerPrincipal: Principal = {
      organizationId: org,
      actor: { kind: "user", id: secondOwnerId },
      permissions: [...rolePermissions.owner],
    };
    const personalAiTokenId = randomUUID();
    await connection.db.insert(personalMcpTokens).values({
      organizationId: org,
      id: personalAiTokenId,
      userId: ownerId,
      name: "Billing AI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });
    const personalAiPrincipal: Principal = {
      organizationId: org,
      actor: {
        kind: "user",
        id: ownerId,
        personalAi: {
          tokenId: personalAiTokenId,
          name: "Billing AI",
          authMethod: "token",
        },
      },
      permissions: [...rolePermissions.owner],
    };
    const automationPrincipal: Principal = {
      organizationId: org,
      actor: {
        kind: "user",
        id: ownerId,
        automation: { id: "auto:billing-dunning", revisionId: randomUUID() },
      },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "billing",
        config: { emailFromAddress: "billing@example.test" },
        secrets: { emailApiKey: "mail_key_safety" },
      },
      ownerPrincipal,
      randomUUID(),
    );

    // 1. Personal AI send creates pending_approval with rich approvalPreview and attributes approver on execute
    const invAi = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "ai-recipient@example.test",
          lineItems: [{ description: "Retainer", quantity: 1, unitAmountMinor: 5000 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    const aiRetryKey = randomUUID();
    const pendingAi = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invAi.id, createPaymentLink: false },
        personalAiPrincipal,
        aiRetryKey,
      ),
    );
    const pendingAiReplay = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invAi.id, createPaymentLink: false },
        personalAiPrincipal,
        aiRetryKey,
      ),
    );
    assert.equal(pendingAiReplay.approvalId, pendingAi.approvalId);
    const aiApprovalRow = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingAi.approvalId },
      ownerPrincipal,
    )) as {
      id: string;
      version: number;
      input: { expectedVersion?: number };
      externalSend?: boolean;
      summary?: {
        record?: { module: string; type: string; id: string } | null;
      } | null;
      renderedPreview: {
        sender: string;
        recipient: string;
        subject: string;
        body: string;
        bodyFormat: string;
        mailLane: string;
      } | null;
    };
    assert.equal(aiApprovalRow.externalSend, true);
    assert.equal(aiApprovalRow.input.expectedVersion, invAi.version);
    assert.ok(aiApprovalRow.renderedPreview);
    assert.equal(aiApprovalRow.renderedPreview.sender, "billing@example.test");
    assert.equal(aiApprovalRow.renderedPreview.recipient, "ai-recipient@example.test");
    assert.equal(aiApprovalRow.renderedPreview.subject, `Invoice ${invAi.invoiceNumber}`);
    assert.match(aiApprovalRow.renderedPreview.body, /Status: sent/);
    assert.match(aiApprovalRow.renderedPreview.body, /\$50\.00/);
    assert.equal(aiApprovalRow.renderedPreview.mailLane, "transactional");
    assert.deepEqual(aiApprovalRow.summary?.record, {
      module: "billing",
      type: "invoice",
      id: invAi.id,
    });

    // Editing a pending invoice approval cannot swap id or invoiceId
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "workspace.approval.edit",
          {
            id: pendingAi.approvalId,
            expectedVersion: aiApprovalRow.version,
            input: { id: randomUUID(), createPaymentLink: false },
          },
          ownerPrincipal,
          randomUUID(),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "CONFLICT" &&
        /Cannot swap target record identifier/.test(err.message),
    );

    await platform.runtime.execute(
      "workspace.approval.approve",
      { id: pendingAi.approvalId },
      secondOwnerPrincipal,
      randomUUID(),
    );
    const [invAiRow] = await connection.db
      .select({
        emailStatus: billingInvoices.emailStatus,
        kind: billingInvoices.emailAttemptedByActorKind,
        id: billingInvoices.emailAttemptedByActorId,
      })
      .from(billingInvoices)
      .where(and(eq(billingInvoices.organizationId, org), eq(billingInvoices.id, invAi.id)));
    assert.equal(invAiRow?.emailStatus, "queued");
    assert.equal(invAiRow?.kind, "user");
    assert.equal(invAiRow?.id, secondOwnerId);

    // 2. Unregistered billing sender fails closed with sender_not_configured (no legacy fallback)
    const emailLoop = platform.workers
      .list()
      .find((l) => l.plugin === "billing" && l.id === "email-deliveries")!;
    const abort = new AbortController();
    await emailLoop.runOnce({
      db: connection.db,
      runtime: platform.runtime,
      ports: platform.ports,
      organizationId: org,
      signal: abort.signal,
    });
    assert.equal(emailCalls, 0);
    const [invAiBlockedRow] = await connection.db
      .select({
        emailStatus: billingInvoices.emailStatus,
        emailErrorCode: billingInvoices.emailErrorCode,
      })
      .from(billingInvoices)
      .where(and(eq(billingInvoices.organizationId, org), eq(billingInvoices.id, invAi.id)));
    assert.equal(invAiBlockedRow?.emailStatus, "blocked");
    assert.equal(invAiBlockedRow?.emailErrorCode, "sender_not_configured");

    // 3. Automation send intercepts into pending_approval when human confirmation is on,
    //    rejects unapproved execution when off, and attributes approver once approved.
    const invAuto = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "auto-recipient@example.test",
          lineItems: [{ description: "Dunning", quantity: 1, unitAmountMinor: 3000 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    const pendingAuto = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invAuto.id, createPaymentLink: false },
        automationPrincipal,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "workspace.approval.approve",
      { id: pendingAuto.approvalId },
      secondOwnerPrincipal,
      randomUUID(),
    );
    const [invAutoRow] = await connection.db
      .select({
        emailStatus: billingInvoices.emailStatus,
        kind: billingInvoices.emailAttemptedByActorKind,
        id: billingInvoices.emailAttemptedByActorId,
      })
      .from(billingInvoices)
      .where(and(eq(billingInvoices.organizationId, org), eq(billingInvoices.id, invAuto.id)));
    assert.equal(invAutoRow?.emailStatus, "queued");
    assert.equal(invAutoRow?.kind, "user");
    assert.equal(invAutoRow?.id, secondOwnerId);

    // Register sender and verify send barrier prevents billing.email.claim from claiming queued invoices
    await platform.runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: "billing:default",
        module: "billing",
        fromAddress: "billing@example.test",
        mailLane: "transactional",
        providerKind: "custom",
        transport: "email.outbound",
      },
      ownerPrincipal,
      randomUUID(),
    );

    const prevBarrier = process.env["OWNEVERYTHING_SEND_BARRIER"];
    const prevBarrierToken = process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
    process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
    delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
    try {
      const claimResult = (await platform.runtime.execute(
        "billing.email.claim",
        {},
        {
          organizationId: org,
          actor: { kind: "service", id: BILLING_EMAIL_WORKER },
          permissions: ["billing:mail"],
        },
        randomUUID(),
      )) as { claim: unknown };
      assert.equal(claimResult.claim, null);
    } finally {
      if (prevBarrier === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      else process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier;
      if (prevBarrierToken === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
      else process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = prevBarrierToken;
    }

    // 4. Four-Eyes human send + Automation direct-send block when humanConfirmationForAiSends is off
    let policyRev1 = (await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: { fourEyesApproval: true, humanConfirmationForAiSends: false },
        expectedRevision: null,
      },
      ownerPrincipal,
      randomUUID(),
    )) as { revision: number };
    const invFourEyes = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "foureyes@example.test",
          lineItems: [{ description: "Audit", quantity: 1, unitAmountMinor: 4000 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    const pendingHuman = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invFourEyes.id, createPaymentLink: false },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "workspace.approval.approve",
      { id: pendingHuman.approvalId },
      secondOwnerPrincipal,
      randomUUID(),
    );
    const [invFourEyesRow] = await connection.db
      .select({
        kind: billingInvoices.emailAttemptedByActorKind,
        id: billingInvoices.emailAttemptedByActorId,
      })
      .from(billingInvoices)
      .where(and(eq(billingInvoices.organizationId, org), eq(billingInvoices.id, invFourEyes.id)));
    assert.equal(invFourEyesRow?.kind, "user");
    assert.equal(invFourEyesRow?.id, secondOwnerId);

    const invAutoBlocked = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "auto-blocked@example.test",
          lineItems: [{ description: "Blocked Auto", quantity: 1, unitAmountMinor: 1000 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    // With fourEyesApproval=true and humanConfirmationForAiSends=false active,
    // an automation send is intercepted by policy into pending_approval.
    const autoFourEyesPending = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invAutoBlocked.id, createPaymentLink: false },
        automationPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(autoFourEyesPending.status, "pending_approval");

    // Once fourEyesApproval=false and humanConfirmationForAiSends=false,
    // unapproved automation sends are rejected by the action handler.
    policyRev1 = (await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: { fourEyesApproval: false, humanConfirmationForAiSends: false },
        expectedRevision: policyRev1.revision,
      },
      ownerPrincipal,
      randomUUID(),
    )) as { revision: number };
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "billing.invoice.send",
          { id: invAutoBlocked.id, createPaymentLink: false },
          automationPrincipal,
          randomUUID(),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "FORBIDDEN" &&
        /Automation invoice sends require human confirmation/.test(err.message),
    );

    // 5. Approval binds invoice expectedVersion & payment-link preview note; post-request mutation blocks approval.
    await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: { fourEyesApproval: false, humanConfirmationForAiSends: true },
        expectedRevision: policyRev1.revision,
      },
      ownerPrincipal,
      randomUUID(),
    );
    const invMutate = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "mutate-guard@example.test",
          lineItems: [{ description: "Link Item", quantity: 1, unitAmountMinor: 8000 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    const pendingMutate = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invMutate.id, createPaymentLink: true },
        personalAiPrincipal,
        randomUUID(),
      ),
    );
    const mutatePreviewRow = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingMutate.approvalId },
      ownerPrincipal,
    )) as {
      version: number;
      input: { expectedVersion?: number };
      renderedPreview: { body: string } | null;
    };
    assert.equal(mutatePreviewRow.input.expectedVersion, invMutate.version);
    assert.match(mutatePreviewRow.renderedPreview?.body ?? "", /Status: sent/);
    assert.match(
      mutatePreviewRow.renderedPreview?.body ?? "",
      /Pay online: \(generated payment link will be included on send\)/,
    );

    // workspace.approval.edit substituting expectedVersion must fail with CONFLICT
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "workspace.approval.edit",
          {
            id: pendingMutate.approvalId,
            expectedVersion: mutatePreviewRow.version,
            input: {
              id: invMutate.id,
              expectedVersion: invMutate.version + 99,
              recipientEmail: "edited@example.test",
            },
          },
          ownerPrincipal,
          randomUUID(),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "CONFLICT" &&
        /expectedVersion/.test(err.message),
    );

    // workspace.approval.edit omitting expectedVersion preserves original bound expectedVersion
    const editedKeepVersion = (await platform.runtime.execute(
      "workspace.approval.edit",
      {
        id: pendingMutate.approvalId,
        expectedVersion: mutatePreviewRow.version,
        input: {
          id: invMutate.id,
          recipientEmail: "edited-safe@example.test",
          createPaymentLink: true,
        },
      },
      ownerPrincipal,
      randomUUID(),
    )) as { version: number; input: { expectedVersion?: number } };
    assert.equal(editedKeepVersion.input.expectedVersion, invMutate.version);

    // Mutate invoice after preview/edit -> approve (even with inline input omitting expectedVersion)
    // must still preserve bound expectedVersion and fail closed with CONFLICT.
    await platform.runtime.execute(
      "billing.invoice.update",
      {
        id: invMutate.id,
        expectedVersion: invMutate.version,
        recipientEmail: "hijacked@evil.test",
      },
      ownerPrincipal,
      randomUUID(),
    );
    // Inline edit substituting a bumped expectedVersion must fail with CONFLICT
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "workspace.approval.approve",
          {
            id: pendingMutate.approvalId,
            input: {
              id: invMutate.id,
              expectedVersion: invMutate.version + 1,
              recipientEmail: "override@evil.test",
            },
          },
          ownerPrincipal,
          randomUUID(),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "CONFLICT" &&
        /expectedVersion/.test(err.message),
    );
    // Inline edit omitting expectedVersion preserves bound expectedVersion and rejects mutated invoice
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "workspace.approval.approve",
          {
            id: pendingMutate.approvalId,
            input: {
              id: invMutate.id,
              recipientEmail: "inline-omit@example.test",
            },
          },
          ownerPrincipal,
          randomUUID(),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "CONFLICT" &&
        /Invoice changed/.test(err.message),
    );
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "workspace.approval.approve",
          { id: pendingMutate.approvalId },
          ownerPrincipal,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // 6. Send barrier blocks billing.email.claim but NEVER blocks billing.paymentLink.claim (Stripe link generation).
    const invLinkWhileBarrier = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "link-barrier@example.test",
          lineItems: [{ description: "Stripe Link", quantity: 1, unitAmountMinor: 6000 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "billing.invoice.send",
      { id: invLinkWhileBarrier.id, createPaymentLink: true },
      ownerPrincipal,
      randomUUID(),
    );
    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "billing",
        config: { emailFromAddress: "billing@example.test" },
        secrets: {
          emailApiKey: "mail_key_safety",
          providerApiKey: "sk_test_link_barrier",
        },
      },
      ownerPrincipal,
      randomUUID(),
    );
    const prevBarrier2 = process.env["OWNEVERYTHING_SEND_BARRIER"];
    const prevBarrierToken2 = process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
    process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
    delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
    try {
      const emailClaimWhileBarrier = (await platform.runtime.execute(
        "billing.email.claim",
        {},
        {
          organizationId: org,
          actor: { kind: "service", id: BILLING_EMAIL_WORKER },
          permissions: ["billing:mail"],
        },
        randomUUID(),
      )) as { claim: unknown };
      assert.equal(emailClaimWhileBarrier.claim, null);

      const linkClaimWhileBarrier = (await platform.runtime.execute(
        "billing.paymentLink.claim",
        {},
        {
          organizationId: org,
          actor: { kind: "service", id: BILLING_PAYMENT_LINK_WORKER },
          permissions: ["billing:mail"],
        },
        randomUUID(),
      )) as { claim: { id: string; kind: string } | null };
      assert.equal(linkClaimWhileBarrier.claim?.id, invLinkWhileBarrier.id);
      assert.equal(linkClaimWhileBarrier.claim?.kind, "create");
    } finally {
      if (prevBarrier2 === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      else process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier2;
      if (prevBarrierToken2 === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
      else process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = prevBarrierToken2;
    }
  },
);

test(
  "hardening: unapplied webhook reconciliation (B2), link failure blocks email send (H1), stable idempotency key across lease expiry (M1), and orphan link deactivation",
  { skip },
  async () => {
    const org = `org-billing-harden-${randomUUID().slice(0, 8)}`;
    const ownerId = `owner-${randomUUID().slice(0, 8)}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const ownerPrincipal: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    const companyId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: companyId,
      name: "Hardening Co",
    });

    // Mock Stripe HTTP server capturing Idempotency-Key and deactivation calls
    let failNextStripeCreate = false;
    let voidInvoiceOnNextLinkCreate: { id: string } | null = null;
    let onNextCreatePaymentLink: (() => Promise<void>) | null = null;
    const stripePriceIdempotencyKeys: string[] = [];
    const stripeLinkIdempotencyKeys: string[] = [];
    const deactivatedLinkIds: string[] = [];
    let stripeLinkCounter = 0;

    let runtimeRef: ActionRuntime | null = null;
    const stripeServer = createServer(async (req: IncomingMessage, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const url = req.url ?? "";
      const idemKey = String(req.headers["idempotency-key"] ?? "");

      if (req.method === "POST" && url === "/v1/prices") {
        stripePriceIdempotencyKeys.push(idemKey);
        if (failNextStripeCreate) {
          failNextStripeCreate = false;
          res.writeHead(502, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "Bad gateway" } }));
          return;
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: `price_${stripePriceIdempotencyKeys.length}` }));
        return;
      }

      if (req.method === "POST" && url === "/v1/payment_links") {
        stripeLinkIdempotencyKeys.push(idemKey);
        stripeLinkCounter += 1;
        const plId = `plink_harden_${stripeLinkCounter}`;
        if (voidInvoiceOnNextLinkCreate && runtimeRef) {
          const targetId = voidInvoiceOnNextLinkCreate.id;
          voidInvoiceOnNextLinkCreate = null;
          await runtimeRef.execute(
            "billing.invoice.void",
            { id: targetId, reason: "Voided mid-flight" },
            ownerPrincipal,
            randomUUID(),
          );
        }
        if (onNextCreatePaymentLink) {
          const hook = onNextCreatePaymentLink;
          onNextCreatePaymentLink = null;
          await hook();
        }
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: plId,
            url: `https://buy.stripe.test/${plId}`,
          }),
        );
        return;
      }

      const deactivateMatch = /^\/v1\/payment_links\/([^/]+)$/.exec(url);
      if (req.method === "POST" && deactivateMatch) {
        deactivatedLinkIds.push(decodeURIComponent(deactivateMatch[1]!));
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: deactivateMatch[1], active: false }));
        return;
      }

      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => stripeServer.listen(0, "127.0.0.1", resolve));
    const stripePort = (stripeServer.address() as AddressInfo).port;
    const stripeApiBaseUrl = `http://127.0.0.1:${stripePort}`;

    try {
      const sentEmails: OutboundEmail[] = [];
      const emailPort: EmailOutbound = {
        provider: "custom",
        async send(req) {
          sentEmails.push(req.message);
          return {
            status: "sent" as const,
            providerMessageId: `msg_${sentEmails.length}`,
            internetMessageId: `<msg_${sentEmails.length}@example.test>`,
            providerThreadId: null,
          };
        },
      };

      const platform = createPlatform(connection.db, {
        emailPort,
        stripeApiBaseUrl,
      });
      runtimeRef = platform.runtime;
      await setWorkspaceAppEnabled(connection.db, org, "billing", true);
      const webhookSecret = `whsec_${randomBytes(16).toString("hex")}`;
      await platform.runtime.execute(
        "workspace.app.configure",
        {
          appId: "billing",
          config: { emailFromAddress: "billing@example.test" },
          secrets: {
            emailApiKey: "mail_key_harden",
            providerApiKey: "sk_test_harden",
            providerWebhookSecret: webhookSecret,
          },
        },
        ownerPrincipal,
        randomUUID(),
      );
      await platform.runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: "billing:default",
          module: "billing",
          fromAddress: "billing@example.test",
          mailLane: "transactional",
          providerKind: "custom",
          transport: "email.outbound",
        },
        ownerPrincipal,
        randomUUID(),
      );

      const emailLoop = platform.workers.list().find((w) => w.id === "email-deliveries")!;
      const linkLoop = platform.workers.list().find((w) => w.id === "payment-links")!;
      const abort = new AbortController();

      // 1. H1: When createPaymentLink fails, emailStatus becomes "blocked" (payment_link_failed) and NO email is sent.
      const invFailLink = BillingInvoiceView.parse(
        await platform.runtime.execute(
          "billing.invoice.create",
          {
            companyId,
            currency: "USD",
            recipientEmail: "h1@example.test",
            lineItems: [{ description: "Plan", quantity: 1, unitAmountMinor: 5000 }],
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invFailLink.id, createPaymentLink: true },
        ownerPrincipal,
        randomUUID(),
      );
      failNextStripeCreate = true;
      await linkLoop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: abort.signal,
      });
      const afterLinkFail = BillingInvoiceDetailView.parse(
        await platform.runtime.execute(
          "billing.invoice.get",
          { id: invFailLink.id },
          ownerPrincipal,
        ),
      );
      assert.equal(afterLinkFail.paymentLinkStatus, "failed");
      assert.equal(afterLinkFail.emailStatus, "blocked");
      const [failDbRow] = await connection.db
        .select({ emailErrorCode: billingInvoices.emailErrorCode })
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, org),
            eq(billingInvoices.id, invFailLink.id),
          ),
        );
      assert.equal(failDbRow?.emailErrorCode, "payment_link_failed");
      assert.equal(
        await emailLoop.runOnce({
          db: connection.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId: org,
          signal: abort.signal,
        }),
        false,
      );
      assert.equal(sentEmails.length, 0);

      // Explicitly resending with createPaymentLink: false clears failed link state and sends email.
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invFailLink.id, createPaymentLink: false },
        ownerPrincipal,
        randomUUID(),
      );
      assert.equal(
        await emailLoop.runOnce({
          db: connection.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId: org,
          signal: abort.signal,
        }),
        true,
      );
      assert.equal(sentEmails.length, 1);

      // 2. M1: Lease expiry + retry reuses the EXACT same deterministic Stripe Idempotency-Key;
      //        after partial payment, new link uses a distinct Idempotency-Key.
      const invIdem = BillingInvoiceView.parse(
        await platform.runtime.execute(
          "billing.invoice.create",
          {
            companyId,
            currency: "USD",
            recipientEmail: "m1@example.test",
            lineItems: [{ description: "Retainer", quantity: 1, unitAmountMinor: 10000 }],
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invIdem.id, createPaymentLink: true },
        ownerPrincipal,
        randomUUID(),
      );
      const linkPrincipal: Principal = {
        organizationId: org,
        actor: { kind: "service", id: BILLING_PAYMENT_LINK_WORKER },
        permissions: ["billing:mail"],
      };
      const firstClaim = (await platform.runtime.execute(
        "billing.paymentLink.claim",
        {},
        linkPrincipal,
        randomUUID(),
      )) as { claim: { id: string; leaseToken: string; version: number; kind: "create" } };
      const firstAuth = (await platform.runtime.execute(
        "billing.paymentLink.authorize",
        firstClaim.claim,
        linkPrincipal,
      )) as { ok: true; requestKey: string };
      assert.ok(firstAuth.requestKey.startsWith("billing-pl-"));

      // Expire the lease -> claim marks link failed(lease_expired) AND blocks queued email
      await connection.db
        .update(billingInvoices)
        .set({ paymentLinkLeaseExpiresAt: new Date(Date.now() - 60_000).toISOString() })
        .where(
          and(
            eq(billingInvoices.organizationId, org),
            eq(billingInvoices.id, invIdem.id),
          ),
        );
      await platform.runtime.execute(
        "billing.paymentLink.claim",
        {},
        linkPrincipal,
        randomUUID(),
      );
      const [expiredRow] = await connection.db
        .select({
          paymentLinkStatus: billingInvoices.paymentLinkStatus,
          paymentLinkErrorCode: billingInvoices.paymentLinkErrorCode,
          emailStatus: billingInvoices.emailStatus,
          emailErrorCode: billingInvoices.emailErrorCode,
        })
        .from(billingInvoices)
        .where(
          and(
            eq(billingInvoices.organizationId, org),
            eq(billingInvoices.id, invIdem.id),
          ),
        );
      assert.equal(expiredRow?.paymentLinkStatus, "failed");
      assert.equal(expiredRow?.paymentLinkErrorCode, "lease_expired");
      assert.equal(expiredRow?.emailStatus, "blocked");
      assert.equal(expiredRow?.emailErrorCode, "payment_link_failed");

      // Re-queueing after lease_expired reuses the EXACT same requestKey!
      await platform.runtime.execute(
        "billing.invoice.createPaymentLink",
        { id: invIdem.id },
        ownerPrincipal,
        randomUUID(),
      );
      const retryClaim = (await platform.runtime.execute(
        "billing.paymentLink.claim",
        {},
        linkPrincipal,
        randomUUID(),
      )) as { claim: { id: string; leaseToken: string; version: number; kind: "create" } };
      assert.notEqual(retryClaim.claim.leaseToken, firstClaim.claim.leaseToken);
      const retryAuth = (await platform.runtime.execute(
        "billing.paymentLink.authorize",
        retryClaim.claim,
        linkPrincipal,
      )) as { ok: true; requestKey: string };
      assert.equal(retryAuth.requestKey, firstAuth.requestKey);

      // Finish creating the link, record partial payment -> link deactivated & next link gets a new requestKey
      await platform.runtime.execute(
        "billing.paymentLink.finish",
        {
          ...retryClaim.claim,
          outcome: "created",
          providerId: "plink_initial",
          url: "https://buy.stripe.test/plink_initial",
        },
        linkPrincipal,
        randomUUID(),
      );
      await platform.runtime.execute(
        "billing.invoice.recordPayment",
        { invoiceId: invIdem.id, amountMinor: 4000, method: "manual" },
        ownerPrincipal,
        randomUUID(),
      );
      // Run deactivation
      await linkLoop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: abort.signal,
      });
      assert.ok(deactivatedLinkIds.includes("plink_initial"));

      await platform.runtime.execute(
        "billing.invoice.createPaymentLink",
        { id: invIdem.id },
        ownerPrincipal,
        randomUUID(),
      );
      const afterPartialClaim = (await platform.runtime.execute(
        "billing.paymentLink.claim",
        {},
        linkPrincipal,
        randomUUID(),
      )) as { claim: { id: string; leaseToken: string; version: number; kind: "create" } };
      const afterPartialAuth = (await platform.runtime.execute(
        "billing.paymentLink.authorize",
        afterPartialClaim.claim,
        linkPrincipal,
      )) as { ok: true; requestKey: string; amountMinor: number };
      assert.equal(afterPartialAuth.amountMinor, 6000);
      assert.notEqual(afterPartialAuth.requestKey, firstAuth.requestKey);

      // 3. B2 (orphan deactivation): voiding invoice while Stripe creation is in flight deactivates the orphaned link!
      const invOrphan = BillingInvoiceView.parse(
        await platform.runtime.execute(
          "billing.invoice.create",
          {
            companyId,
            currency: "USD",
            recipientEmail: "orphan@example.test",
            lineItems: [{ description: "Orphan test", quantity: 1, unitAmountMinor: 7500 }],
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invOrphan.id, createPaymentLink: true },
        ownerPrincipal,
        randomUUID(),
      );
      voidInvoiceOnNextLinkCreate = { id: invOrphan.id };
      await linkLoop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: abort.signal,
      });
      assert.ok(
        deactivatedLinkIds.some((id) => id.startsWith("plink_harden_")),
        `Expected orphaned link to be deactivated, got: ${JSON.stringify(deactivatedLinkIds)}`,
      );

      // 4. B2 (unapplied payment reconciliation): Stripe webhook arriving for voided invoice and overpaid invoice
      //    persists unapplied reconciliation records idempotently instead of dropping 409s!
      const webhookHandler = createBillingWebhookHandler(
        { runtime: platform.runtime, db: connection.db },
        { organizationId: org },
      );
      const ts = Math.floor(Date.now() / 1000);
      const voidedEventBody = JSON.stringify({
        id: "evt_voided_1",
        type: "checkout.session.completed",
        created: ts,
        data: {
          object: {
            id: "cs_voided_1",
            payment_status: "paid",
            payment_intent: "pi_voided_reconcile_1",
            amount_total: 7500,
            currency: "usd",
            metadata: { invoiceId: invOrphan.id },
          },
        },
      });
      const resVoided = await webhookHandler(
        new Request("https://example.test/api/billing/webhook", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "stripe-signature": signBillingWebhook(webhookSecret, ts, voidedEventBody),
          },
          body: voidedEventBody,
        }),
      );
      assert.equal(resVoided.status, 200);
      const voidedJson = (await resVoided.json()) as {
        ok: boolean;
        unapplied: boolean;
        duplicate: boolean;
        unappliedPaymentId: string;
        reason: string;
      };
      assert.equal(voidedJson.ok, true);
      assert.equal(voidedJson.unapplied, true);
      assert.equal(voidedJson.duplicate, false);
      assert.equal(voidedJson.reason, "invoice_void");

      // Replay of same externalRef with a different delivery event hits handler idempotency (duplicate: true)
      const voidedReplayBody = JSON.stringify({
        id: "evt_voided_2",
        type: "checkout.session.completed",
        created: ts + 1,
        data: {
          object: {
            id: "cs_voided_1",
            payment_status: "paid",
            payment_intent: "pi_voided_reconcile_1",
            amount_total: 7500,
            currency: "usd",
            metadata: { invoiceId: invOrphan.id },
          },
        },
      });
      const resVoidedReplay = await webhookHandler(
        new Request("https://example.test/api/billing/webhook", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "stripe-signature": signBillingWebhook(webhookSecret, ts, voidedReplayBody),
          },
          body: voidedReplayBody,
        }),
      );
      assert.equal(resVoidedReplay.status, 200);
      const voidedReplayJson = (await resVoidedReplay.json()) as {
        unapplied: boolean;
        duplicate: boolean;
        unappliedPaymentId: string;
      };
      assert.equal(voidedReplayJson.unapplied, true);
      assert.equal(voidedReplayJson.duplicate, true);
      assert.equal(voidedReplayJson.unappliedPaymentId, voidedJson.unappliedPaymentId);

      // Overpayment webhook after manual partial payment (invIdem has balanceDueMinor = 6000, webhook pays old 10000)
      const overpayBody = JSON.stringify({
        id: "evt_overpay_1",
        type: "checkout.session.completed",
        created: ts,
        data: {
          object: {
            id: "cs_overpay_1",
            payment_status: "paid",
            payment_intent: "pi_overpay_reconcile_1",
            amount_total: 10000,
            currency: "usd",
            metadata: { invoiceId: invIdem.id },
          },
        },
      });
      const resOverpay = await webhookHandler(
        new Request("https://example.test/api/billing/webhook", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "stripe-signature": signBillingWebhook(webhookSecret, ts, overpayBody),
          },
          body: overpayBody,
        }),
      );
      assert.equal(resOverpay.status, 200);
      const overpayJson = (await resOverpay.json()) as {
        unapplied: boolean;
        reason: string;
      };
      assert.equal(overpayJson.unapplied, true);
      assert.equal(overpayJson.reason, "amount_exceeds_balance");

      // Operator can list and resolve unapplied payments
      const openList = BillingUnappliedPaymentPage.parse(
        await platform.runtime.execute(
          "billing.unappliedPayment.list",
          { status: "open" },
          ownerPrincipal,
        ),
      );
      assert.equal(openList.rows.length, 2);

      const resolved = BillingUnappliedPaymentView.parse(
        await platform.runtime.execute(
          "billing.unappliedPayment.resolve",
          {
            id: voidedJson.unappliedPaymentId,
            resolutionNote: "Refunded via Stripe dashboard ref re_123",
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      assert.equal(resolved.status, "resolved");
      assert.equal(resolved.resolutionNote, "Refunded via Stripe dashboard ref re_123");
      assert.ok(resolved.resolvedAt);

      const openAfterResolve = BillingUnappliedPaymentPage.parse(
        await platform.runtime.execute(
          "billing.unappliedPayment.list",
          { status: "open" },
          ownerPrincipal,
        ),
      );
      assert.equal(openAfterResolve.rows.length, 1);

      // L-4: Canonical webhook payload with timezone offset normalizes receivedAt to .SSSZ UTC so pagination cursors work
      const offsetBody = JSON.stringify({
        externalRef: "pi_offset_ts_1",
        invoiceId: invOrphan.id,
        amountMinor: 1200,
        currency: "USD",
        method: "card",
        receivedAt: "2026-04-15T14:30:00+02:00",
      });
      const resOffset = await webhookHandler(
        new Request("https://example.test/api/billing/webhook", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "stripe-signature": signBillingWebhook(webhookSecret, ts, offsetBody),
          },
          body: offsetBody,
        }),
      );
      assert.equal(resOffset.status, 200);
      const page1 = BillingUnappliedPaymentPage.parse(
        await platform.runtime.execute(
          "billing.unappliedPayment.list",
          { status: "open", limit: 1 },
          ownerPrincipal,
        ),
      );
      assert.equal(page1.rows.length, 1);
      assert.ok(page1.nextCursor, "Expected pagination cursor for second page");
      const page2 = BillingUnappliedPaymentPage.parse(
        await platform.runtime.execute(
          "billing.unappliedPayment.list",
          { status: "open", limit: 1, cursor: page1.nextCursor },
          ownerPrincipal,
        ),
      );
      assert.equal(page2.rows.length, 1);
      assert.equal(page2.rows[0]!.receivedAt, "2026-04-15T12:30:00.000Z");

      // H-3: If a payment-link lease expires mid-flight on the SAME paymentLinkGeneration,
      // finish CONFLICT must NOT deactivate the Stripe link so the retry with the same
      // Idempotency-Key gets the live active link instead of a deactivated one.
      const invLeaseRace = BillingInvoiceView.parse(
        await platform.runtime.execute(
          "billing.invoice.create",
          {
            companyId,
            currency: "USD",
            recipientEmail: "leaserace@example.test",
            lineItems: [{ description: "Lease Race", quantity: 1, unitAmountMinor: 5000 }],
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invLeaseRace.id, createPaymentLink: true },
        ownerPrincipal,
        randomUUID(),
      );
      const deactivatedBeforeLeaseRace = deactivatedLinkIds.length;
      onNextCreatePaymentLink = async () => {
        // Simulate lease expiring / being replaced while Stripe creation is in flight
        // (same paymentLinkGeneration, invoice still sent & payable)
        await connection.db.execute(
          sql`update billing_invoices set payment_link_lease_token = null, payment_link_lease_expires_at = null where organization_id = ${org} and id = ${invLeaseRace.id}`,
        );
      };
      await linkLoop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: abort.signal,
      });
      assert.equal(
        deactivatedLinkIds.length,
        deactivatedBeforeLeaseRace,
        "Lease-expiry conflict on the same generation must NOT deactivate the newly created Stripe link",
      );
    } finally {
      await new Promise<void>((resolve) => stripeServer.close(() => resolve()));
    }
  },
);

test(
  "billing approvalPolicyFacts exposes amountMinor & currency for send, void, and recordPayment Extra Checks",
  { skip },
  async () => {
    const org = `billing-facts-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Facts Co" });

    const platform = createPlatform(connection.db);
    const ownerPrincipal: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "billing",
        config: { emailFromAddress: "billing@example.test" },
        secrets: { emailApiKey: "mail_key_facts" },
      },
      ownerPrincipal,
      randomUUID(),
    );

    const smallInv = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "small@example.test",
          lineItems: [{ description: "Small", quantity: 1, unitAmountMinor: 4000 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    const largeInv = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "large@example.test",
          lineItems: [{ description: "Large", quantity: 1, unitAmountMinor: 15000 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    const paymentInv = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "pay@example.test",
          lineItems: [{ description: "Payable", quantity: 1, unitAmountMinor: 20000 }],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "billing.invoice.send",
      { id: paymentInv.id, createPaymentLink: false },
      ownerPrincipal,
      randomUUID(),
    );

    const policyState = (await platform.runtime.execute(
      "workspace.approval.policy.get",
      {},
      ownerPrincipal,
    )) as { revision: number };
    await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        expectedRevision: policyState.revision,
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: false,
          extraChecks: [
            {
              id: "high-value-usd",
              name: "High value USD billing actions",
              enabled: true,
              actions: [
                "billing.invoice.send",
                "billing.invoice.createPaymentLink",
                "billing.invoice.void",
                "billing.invoice.recordPayment",
              ],
              conditions: { minAmountMinor: 10000, currency: "USD" },
              effect: "require_approval",
            },
          ],
          trustGrants: [],
        },
      },
      ownerPrincipal,
      randomUUID(),
    );

    // Below threshold ($40) sends immediately
    const sentSmall = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: smallInv.id, createPaymentLink: false },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(sentSmall.status, "sent");

    // Above threshold ($150) is intercepted with factsSnapshot
    const pendingSend = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: largeInv.id, createPaymentLink: false },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    const sendApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingSend.approvalId },
      ownerPrincipal,
    )) as { policyDecision?: { factsSnapshot?: Record<string, unknown> } | null };
    assert.deepEqual(sendApproval.policyDecision?.factsSnapshot, {
      amountMinor: 15000,
      currency: "USD",
      externalSend: true,
      recipientCount: 1,
      recipientEmail: "large@example.test",
      senderId: "billing@example.test",
      targetRecordRef: {
        module: "billing",
        type: "invoice",
        id: largeInv.id,
      },
    });

    // createPaymentLink uses balanceDueMinor & currency against ExtraCheck minAmountMinor/currency:
    // paymentInv has balanceDueMinor = 20000 (>= 10000 USD) -> intercepted with factsSnapshot
    const pendingCreateLink = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.createPaymentLink",
        { id: paymentInv.id },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    const createLinkApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingCreateLink.approvalId },
      ownerPrincipal,
    )) as { policyDecision?: { factsSnapshot?: Record<string, unknown> } | null };
    assert.deepEqual(createLinkApproval.policyDecision?.factsSnapshot, {
      amountMinor: 20000,
      currency: "USD",
      targetRecordRef: {
        module: "billing",
        type: "invoice",
        id: paymentInv.id,
      },
    });

    // smallInv ($40 < $100) creates payment link immediately without approval
    const smallLinkInv = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.createPaymentLink",
        { id: smallInv.id },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(smallLinkInv.paymentLinkStatus, "queued");

    // Void above threshold ($150) is intercepted with factsSnapshot
    const pendingVoid = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.void",
        { id: largeInv.id, reason: "Duplicate" },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    const voidApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingVoid.approvalId },
      ownerPrincipal,
    )) as { policyDecision?: { factsSnapshot?: Record<string, unknown> } | null };
    assert.deepEqual(voidApproval.policyDecision?.factsSnapshot, {
      amountMinor: 15000,
      currency: "USD",
    });

    // recordPayment below threshold ($30 on $200 invoice) runs immediately
    await platform.runtime.execute(
      "billing.invoice.recordPayment",
      { invoiceId: paymentInv.id, amountMinor: 3000, method: "manual" },
      ownerPrincipal,
      randomUUID(),
    );

    // recordPayment above threshold ($120 on $200 invoice) intercepts with input.amountMinor in factsSnapshot
    const pendingPay = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.recordPayment",
        { invoiceId: paymentInv.id, amountMinor: 12000, method: "manual" },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    const payApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingPay.approvalId },
      ownerPrincipal,
    )) as { policyDecision?: { factsSnapshot?: Record<string, unknown> } | null };
    assert.deepEqual(payApproval.policyDecision?.factsSnapshot, {
      amountMinor: 12000,
      currency: "USD",
    });

    // Partial payment lowered paymentInv balanceDueMinor to $170 (still >= $100), then another $80 brings balanceDueMinor to $90 (< $100)
    await platform.runtime.execute(
      "billing.invoice.recordPayment",
      { invoiceId: paymentInv.id, amountMinor: 8000, method: "manual" },
      ownerPrincipal,
      randomUUID(),
    );
    const partiallyPaidLinkInv = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.createPaymentLink",
        { id: paymentInv.id },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(partiallyPaidLinkInv.balanceDueMinor, 9000);
    assert.equal(partiallyPaidLinkInv.paymentLinkStatus, "queued");

    // Missing invoice fails in authorize with NOT_FOUND even when an unconditional ExtraCheck applies to recordPayment
    const policyState2 = (await platform.runtime.execute(
      "workspace.approval.policy.get",
      {},
      ownerPrincipal,
    )) as { revision: number };
    await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        expectedRevision: policyState2.revision,
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: false,
          extraChecks: [
            {
              id: "always-check-record-payment",
              name: "Require approval for every recordPayment",
              enabled: true,
              actions: ["billing.invoice.recordPayment"],
              conditions: {},
              effect: "require_approval",
            },
          ],
          trustGrants: [],
        },
      },
      ownerPrincipal,
      randomUUID(),
    );
    const approvalsBeforeMissing = (await platform.runtime.execute(
      "workspace.approval.list",
      {},
      ownerPrincipal,
    )) as { rows: unknown[] };
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "billing.invoice.recordPayment",
          { invoiceId: randomUUID(), amountMinor: 12000, method: "manual" },
          ownerPrincipal,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "NOT_FOUND",
    );
    const approvalsAfterMissing = (await platform.runtime.execute(
      "workspace.approval.list",
      {},
      ownerPrincipal,
    )) as { rows: unknown[] };
    assert.equal(
      approvalsAfterMissing.rows.length,
      approvalsBeforeMissing.rows.length,
    );
  },
);

test(
  "billing.invoice.void binds expectedVersion at approval evaluation and rejects post-request invoice edits with CONFLICT",
  { skip },
  async () => {
    const org = `org-bill-void-conflict-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Void Guard Co" });

    const platform = createPlatform(connection.db);
    const ownerPrincipal: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    const invoice = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "void-guard@example.test",
          lineItems: [
            { description: "Consulting", quantity: 1, unitAmountMinor: 15000 },
          ],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(invoice.version, 1);

    const policyState = (await platform.runtime.execute(
      "workspace.approval.policy.get",
      {},
      ownerPrincipal,
    )) as { revision: number };
    await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        expectedRevision: policyState.revision,
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: false,
          extraChecks: [
            {
              id: "money-movement-void-gate",
              name: "Require approval for money movement",
              enabled: true,
              governanceCategories: ["money_movement"],
              actions: ["billing.invoice.void"],
              conditions: { minAmountMinor: 10000, currency: "USD" },
              effect: "require_approval",
            },
          ],
          trustGrants: [],
        },
      },
      ownerPrincipal,
      randomUUID(),
    );

    const pendingVoid = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.void",
        { id: invoice.id, reason: "Duplicate invoice" },
        ownerPrincipal,
        randomUUID(),
      ),
    );

    const storedApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingVoid.approvalId },
      ownerPrincipal,
    )) as { input: { expectedVersion?: number } };
    assert.equal(storedApproval.input.expectedVersion, invoice.version);

    const edited = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.update",
        {
          id: invoice.id,
          expectedVersion: invoice.version,
          lineItems: [
            { description: "Consulting", quantity: 1, unitAmountMinor: 99900 },
          ],
        },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(edited.version, 2);
    assert.equal(edited.totalMinor, 99900);

    await assert.rejects(
      () =>
        platform.runtime.execute(
          "workspace.approval.approve",
          { id: pendingVoid.approvalId },
          ownerPrincipal,
          randomUUID(),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "CONFLICT" &&
        /Invoice changed/.test(err.message),
    );

    const afterAttempt = BillingInvoiceDetailView.parse(
      await platform.runtime.execute(
        "billing.invoice.get",
        { id: invoice.id },
        ownerPrincipal,
      ),
    );
    assert.equal(afterAttempt.status, "draft");
    assert.equal(afterAttempt.totalMinor, 99900);
    assert.equal(afterAttempt.version, 2);
  },
);

test(
  "billing.invoice.send Trust Grant opt-in populates executionAuthorizationId and both paymentLink and email workers verify it cleanly",
  { skip },
  async () => {
    const org = `billing-tg-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Grant Billing Co" });

    const tokenId = randomUUID();
    await connection.db.insert(personalMcpTokens).values({
      organizationId: org,
      id: tokenId,
      userId: ownerId,
      name: "Billing Grant AI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });

    const createdLinks: string[] = [];
    const sentEmails: string[] = [];
    const platform = createPlatform(connection.db, {
      emailPort: {
        provider: "custom",
        async send({ message }) {
          sentEmails.push(message.to);
          return {
            status: "sent",
            providerMessageId: `b_msg_${randomUUID()}`,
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
        async createPaymentLink({ metadata }) {
          createdLinks.push(metadata?.["invoiceId"] ?? "");
          return {
            id: `plink_${randomUUID()}`,
            url: `https://pay.example.test/${randomUUID()}`,
          };
        },
      },
    });

    assert.equal(platform.actions.get("billing.invoice.send").allowPolicyGrant, true);
    assert.equal(platform.actions.get("billing.invoice.send").hasCircuitBreaker, false);
    assert.equal(platform.actions.get("billing.invoice.void").allowPolicyGrant, false);
    assert.equal(platform.actions.get("billing.invoice.recordPayment").allowPolicyGrant, false);

    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    const personalAiP: Principal = {
      organizationId: org,
      actor: {
        kind: "user",
        id: ownerId,
        personalAi: {
          tokenId,
          name: "Billing Grant AI",
          authMethod: "token",
        },
      },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "billing",
        config: { emailFromAddress: "billing@example.test" },
        secrets: { emailApiKey: "mail_key_tg" },
      },
      ownerP,
      randomUUID(),
    );
    await platform.runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: "billing:default",
        module: "billing",
        fromAddress: "billing@example.test",
        mailLane: "transactional",
        providerKind: "custom",
        transport: "email.outbound",
      },
      ownerP,
      randomUUID(),
    );

    const expiresAt = new Date(Date.now() + 29 * 86_400_000).toISOString();
    await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        expectedRevision: null,
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: false,
          extraChecks: [],
          trustGrants: [
            {
              id: "tg-billing-send",
              name: "Auto Invoice Send Grant",
              enabled: true,
              actor: { kind: "personal_ai", tokenId },
              action: "billing.invoice.send",
              mode: "auto",
              duration: "30d",
              expiresAt,
              budget: {
                maxExecutionsPerWindow: 10,
                windowHours: 24,
                maxRecipientsPerExecution: 1,
                maxAmountMinorPerWindow: 50000,
                currency: "USD",
              },
              pinnedScope: {
                senderIds: ["billing@example.test"],
              },
              createdByUserId: ownerId,
            },
          ],
        },
      },
      ownerP,
      randomUUID(),
    );

    // 1. Happy path: grant authorizes send -> both paymentLink & email workers succeed.
    const inv1 = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "ap1@example.test",
          lineItems: [{ description: "Retainer", quantity: 1, unitAmountMinor: 12000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    const sent1 = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: inv1.id, createPaymentLink: true },
        personalAiP,
        randomUUID(),
      ),
    );
    assert.equal(sent1.status, "sent");
    const [row1] = await connection.db
      .select()
      .from(billingInvoices)
      .where(and(eq(billingInvoices.organizationId, org), eq(billingInvoices.id, inv1.id)))
      .limit(1);
    assert.ok(row1?.executionAuthorizationId);

    const workerPlatform = { ...platform, db: connection.db };
    const dns = {
      resolveTxt: async () => [] as string[][],
      resolveMx: async () => [{ exchange: "mx.example.test", priority: 10 }],
    };
    assert.equal(await runBillingPaymentLinkOnce(workerPlatform, org), true);
    assert.equal(
      await withDnsResolver(dns, () => runBillingEmailOnce(workerPlatform, org)),
      true,
    );
    assert.deepEqual(createdLinks, [inv1.id]);
    assert.deepEqual(sentEmails, ["ap1@example.test"]);

    // 2. Amount tampering after authorization blocks BOTH paymentLink & email workers.
    const inv2 = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "ap2@example.test",
          lineItems: [{ description: "Retainer 2", quantity: 1, unitAmountMinor: 10000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "billing.invoice.send",
      { id: inv2.id, createPaymentLink: true },
      personalAiP,
      randomUUID(),
    );
    await connection.db
      .update(billingInvoices)
      .set({ totalMinor: 25000, subtotalMinor: 25000, balanceDueMinor: 25000 })
      .where(and(eq(billingInvoices.organizationId, org), eq(billingInvoices.id, inv2.id)));
    assert.equal(await runBillingPaymentLinkOnce(workerPlatform, org), true);
    assert.equal(await runBillingEmailOnce(workerPlatform, org), false);
    const afterTamper = BillingInvoiceDetailView.parse(
      await platform.runtime.execute("billing.invoice.get", { id: inv2.id }, ownerP),
    );
    assert.equal(afterTamper.paymentLinkStatus, "failed");
    assert.equal(afterTamper.emailStatus, "blocked");
    assert.deepEqual(createdLinks, [inv1.id]);
    assert.deepEqual(sentEmails, ["ap1@example.test"]);

    // 3. Emergency Pause blocks both paymentLink & email workers cleanly without dispatching.
    const inv3 = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "ap3@example.test",
          lineItems: [{ description: "Retainer 3", quantity: 1, unitAmountMinor: 8000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "billing.invoice.send",
      { id: inv3.id, createPaymentLink: true },
      personalAiP,
      randomUUID(),
    );
    await platform.runtime.execute(
      "workspace.approval.emergencyPause.set",
      { paused: true },
      ownerP,
      randomUUID(),
    );
    assert.equal(await runBillingPaymentLinkOnce(workerPlatform, org), true);
    assert.equal(await runBillingEmailOnce(workerPlatform, org), false);
    const afterPause = BillingInvoiceDetailView.parse(
      await platform.runtime.execute("billing.invoice.get", { id: inv3.id }, ownerP),
    );
    assert.equal(afterPause.paymentLinkStatus, "failed");
    assert.equal(afterPause.emailStatus, "blocked");
    assert.deepEqual(createdLinks, [inv1.id]);
    assert.deepEqual(sentEmails, ["ap1@example.test"]);
  },
);

test(
  "human billing.invoice.createPaymentLink clears/replaces expired send grant auth and still blocks post-approval tampering",
  { skip },
  async () => {
    const org = `billing-pl-follow-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "PL Follow Co" });

    const tokenId = randomUUID();
    await connection.db.insert(personalMcpTokens).values({
      organizationId: org,
      id: tokenId,
      userId: ownerId,
      name: "Billing PL AI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });
    const createdLinks: string[] = [];
    const sentEmails: string[] = [];
    const platform = createPlatform(connection.db, {
      emailPort: {
        provider: "custom",
        async send({ message }) {
          sentEmails.push(message.to);
          return {
            status: "sent",
            providerMessageId: `b_msg_${randomUUID()}`,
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
        async createPaymentLink({ metadata }) {
          createdLinks.push(metadata?.["invoiceId"] ?? "");
          return {
            id: `plink_${randomUUID()}`,
            url: `https://pay.example.test/${randomUUID()}`,
          };
        },
      },
    });

    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    const personalAiP: Principal = {
      organizationId: org,
      actor: {
        kind: "user",
        id: ownerId,
        personalAi: {
          tokenId,
          name: "Billing Grant AI",
          authMethod: "token",
        },
      },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "billing",
        config: { emailFromAddress: "billing@example.test" },
        secrets: { emailApiKey: "mail_key_pl_follow" },
      },
      ownerP,
      randomUUID(),
    );
    await platform.runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: "billing:default",
        module: "billing",
        fromAddress: "billing@example.test",
        mailLane: "transactional",
        providerKind: "custom",
        transport: "email.outbound",
      },
      ownerP,
      randomUUID(),
    );

    const expiresAt = new Date(Date.now() + 29 * 86_400_000).toISOString();
    const policyRes = (await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        expectedRevision: null,
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: false,
          extraChecks: [],
          trustGrants: [
            {
              id: "tg-billing-send-only",
              name: "Auto Invoice Send Grant",
              enabled: true,
              actor: { kind: "personal_ai", tokenId },
              action: "billing.invoice.send",
              mode: "auto",
              duration: "30d",
              expiresAt,
              budget: {
                maxExecutionsPerWindow: 10,
                windowHours: 24,
                maxRecipientsPerExecution: 1,
                maxAmountMinorPerWindow: 50000,
                currency: "USD",
              },
              pinnedScope: {
                senderIds: ["billing@example.test"],
              },
              createdByUserId: ownerId,
            },
          ],
        },
      },
      ownerP,
      randomUUID(),
    )) as { revision: number };

    const inv = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "pl-followup@example.test",
          lineItems: [{ description: "Setup", quantity: 1, unitAmountMinor: 12000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "billing.invoice.send",
      { id: inv.id, createPaymentLink: false },
      personalAiP,
      randomUUID(),
    );
    const [rowBeforeLink] = await connection.db
      .select({
        executionAuthorizationId: billingInvoices.executionAuthorizationId,
        paymentLinkExecutionAuthorizationId:
          billingInvoices.paymentLinkExecutionAuthorizationId,
      })
      .from(billingInvoices)
      .where(
        and(
          eq(billingInvoices.organizationId, org),
          eq(billingInvoices.id, inv.id),
        ),
      );
    assert.ok(rowBeforeLink?.executionAuthorizationId);
    assert.equal(rowBeforeLink?.paymentLinkExecutionAuthorizationId, null);

    // Pause the send Trust Grant so the old policy_grant executionAuthorizationId is revoked.
    await platform.runtime.execute(
      "workspace.approval.emergencyPause.set",
      { paused: true },
      ownerP,
      randomUUID(),
    );

    // Later human createPaymentLink sets ONLY paymentLinkExecutionAuthorizationId and succeeds cleanly,
    // while leaving the queued email's executionAuthorizationId untouched so email STILL fails closed.
    const queuedLink = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.createPaymentLink",
        { id: inv.id },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(queuedLink.paymentLinkStatus, "queued");
    const [rowAfterLink] = await connection.db
      .select({
        executionAuthorizationId: billingInvoices.executionAuthorizationId,
        paymentLinkExecutionAuthorizationId:
          billingInvoices.paymentLinkExecutionAuthorizationId,
      })
      .from(billingInvoices)
      .where(
        and(
          eq(billingInvoices.organizationId, org),
          eq(billingInvoices.id, inv.id),
        ),
      );
    assert.equal(
      rowAfterLink?.executionAuthorizationId,
      rowBeforeLink?.executionAuthorizationId,
    );

    const workerPlatform = {
      runtime: platform.runtime,
      db: connection.db,
      ports: platform.ports,
    };
    assert.equal(await runBillingPaymentLinkOnce(workerPlatform, org), true);
    assert.deepEqual(createdLinks, [inv.id]);
    const dns = {
      resolveTxt: async () => [] as string[][],
      resolveMx: async () => [{ exchange: "mx.example.test", priority: 10 }],
    };
    await withDnsResolver(dns, () => runBillingEmailOnce(workerPlatform, org));
    assert.deepEqual(sentEmails, []);
    const afterCreated = BillingInvoiceDetailView.parse(
      await platform.runtime.execute("billing.invoice.get", { id: inv.id }, ownerP),
    );
    assert.equal(afterCreated.paymentLinkStatus, "created");
    assert.equal(afterCreated.emailStatus, "blocked");

    // Post-approval tampering on createPaymentLink fails closed in worker.
    await platform.runtime.execute(
      "workspace.approval.emergencyPause.set",
      { paused: false },
      ownerP,
      randomUUID(),
    );
    await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        expectedRevision: policyRes.revision,
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: false,
          extraChecks: [
            {
              id: "ec-link-100",
              name: "Link over 100",
              enabled: true,
              actions: ["billing.invoice.createPaymentLink"],
              conditions: { minAmountMinor: 10000, currency: "USD" },
              effect: "require_approval",
            },
          ],
          trustGrants: [],
        },
      },
      ownerP,
      randomUUID(),
    );
    const inv2 = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "pl-tamper@example.test",
          lineItems: [{ description: "Big Setup", quantity: 1, unitAmountMinor: 15000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "billing.invoice.send",
      { id: inv2.id, createPaymentLink: false },
      ownerP,
      randomUUID(),
    );
    const pendingLink = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.createPaymentLink",
        { id: inv2.id },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "workspace.approval.approve",
      { id: pendingLink.approvalId },
      ownerP,
      randomUUID(),
    );
    await connection.db
      .update(billingInvoices)
      .set({ balanceDueMinor: 99900, totalMinor: 99900, subtotalMinor: 99900 })
      .where(and(eq(billingInvoices.organizationId, org), eq(billingInvoices.id, inv2.id)));
    assert.equal(await runBillingPaymentLinkOnce(workerPlatform, org), true);
    const afterTamper = BillingInvoiceDetailView.parse(
      await platform.runtime.execute("billing.invoice.get", { id: inv2.id }, ownerP),
    );
    assert.equal(afterTamper.paymentLinkStatus, "failed");
    assert.deepEqual(createdLinks, [inv.id]);
  },
);

test(
  "billing.invoice.send allows automation_rule Trust Grant via delegated executionAuthorizationId while still rejecting unapproved automation calls",
  { skip },
  async () => {
    const org = `billing-auto-tg-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Automation Billing Co" });

    const ruleId = randomUUID();
    const definitionHash = `hash-billing-auto-${randomUUID()}`;
    const sentEmails: string[] = [];
    const createdLinks: string[] = [];
    const platform = createPlatform(connection.db, {
      emailPort: {
        provider: "custom",
        async send({ message }) {
          sentEmails.push(message.to);
          return {
            status: "sent",
            providerMessageId: `b_auto_${randomUUID()}`,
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
        async createPaymentLink({ metadata }) {
          createdLinks.push(metadata?.["invoiceId"] ?? "");
          return {
            id: `plink_${randomUUID()}`,
            url: `https://pay.example.test/${randomUUID()}`,
          };
        },
      },
      automationStanding: {
        async standing() {
          return {
            ok: true,
            responsibleMemberId: ownerId,
            permissions: [...rolePermissions.owner],
            definitionHash,
          };
        },
      },
    });

    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    const automationP: Principal = {
      organizationId: org,
      actor: {
        kind: "user",
        id: ownerId,
        automation: { id: ruleId, revisionId: randomUUID() },
      },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "billing",
        config: { emailFromAddress: "billing@example.test" },
        secrets: { emailApiKey: "mail_key_auto_tg" },
      },
      ownerP,
      randomUUID(),
    );
    await platform.runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: "billing:default",
        module: "billing",
        fromAddress: "billing@example.test",
        mailLane: "transactional",
        providerKind: "custom",
        transport: "email.outbound",
      },
      ownerP,
      randomUUID(),
    );

    const invUnapproved = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "auto-unapproved@example.test",
          lineItems: [{ description: "Monthly", quantity: 1, unitAmountMinor: 5000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    // Without a matching automation_rule Trust Grant, automation send is intercepted for human confirmation.
    const unapprovedOutcome = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invUnapproved.id, createPaymentLink: true },
        automationP,
        randomUUID(),
      ),
    );
    assert.equal(unapprovedOutcome.status, "pending_approval");

    // Verify direct unapproved automation handler invocation without authorization is rejected by resolveSendActor.
    const sendDef = platform.actions.get("billing.invoice.send");
    await assert.rejects(
      () =>
        connection.db.transaction((tx) =>
          sendDef.handler(
            { id: invUnapproved.id, createPaymentLink: false },
            {
              ...automationP,
              tx,
              onAbort: () => {},
              onCommit: () => {},
            },
          ),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "FORBIDDEN" &&
        /Automation invoice sends require human confirmation/.test(err.message),
    );

    // Publish automation_rule Trust Grant -> automation send executes cleanly via delegated authorization.
    const expiresAt = new Date(Date.now() + 29 * 86_400_000).toISOString();
    await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        expectedRevision: null,
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: false,
          extraChecks: [],
          trustGrants: [
            {
              id: "tg-billing-auto-rule",
              name: "Automation Rule Invoice Send Grant",
              enabled: true,
              actor: { kind: "automation_rule", ruleId, definitionHash },
              action: "billing.invoice.send",
              mode: "auto",
              duration: "30d",
              expiresAt,
              budget: {
                maxExecutionsPerWindow: 10,
                windowHours: 24,
                maxRecipientsPerExecution: 1,
                maxAmountMinorPerWindow: 50000,
                currency: "USD",
              },
              pinnedScope: {
                senderIds: ["billing@example.test"],
              },
              createdByUserId: ownerId,
            },
          ],
        },
      },
      ownerP,
      randomUUID(),
    );

    const invAuto = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "auto-granted@example.test",
          lineItems: [{ description: "Auto Monthly", quantity: 1, unitAmountMinor: 7500 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    const sentAuto = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.send",
        { id: invAuto.id, createPaymentLink: true },
        automationP,
        randomUUID(),
      ),
    );
    assert.equal(sentAuto.status, "sent");
    assert.equal(sentAuto.emailStatus, "queued");
    assert.equal(sentAuto.paymentLinkStatus, "queued");

    const workerPlatform = {
      runtime: platform.runtime,
      db: connection.db,
      ports: platform.ports,
    };
    assert.equal(await runBillingPaymentLinkOnce(workerPlatform, org), true);
    const dns = {
      resolveTxt: async () => [] as string[][],
      resolveMx: async () => [{ exchange: "mx.example.test", priority: 10 }],
    };
    assert.equal(
      await withDnsResolver(dns, () => runBillingEmailOnce(workerPlatform, org)),
      true,
    );
    assert.deepEqual(createdLinks, [invAuto.id]);
    assert.deepEqual(sentEmails, ["auto-granted@example.test"]);
  },
);

test(
  "runBillingPaymentLinkOnce aborts before provider call when partial payment reduces balanceDueMinor after authorize (human null auth & Trust Grant auth)",
  { skip },
  async () => {
    const org = `billing-pl-stale-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Stale PL Co" });

    const tokenId = randomUUID();
    await connection.db.insert(personalMcpTokens).values({
      organizationId: org,
      id: tokenId,
      userId: ownerId,
      name: "Stale PL AI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });

    const providerRequests: Array<{ invoiceId: string; amountMinor: number }> = [];
    const platform = createPlatform(connection.db, {
      emailPort: {
        provider: "custom",
        async send() {
          return {
            status: "sent",
            providerMessageId: `b_stale_${randomUUID()}`,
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
          providerRequests.push({
            invoiceId: metadata?.["invoiceId"] ?? "",
            amountMinor,
          });
          return {
            id: `plink_${randomUUID()}`,
            url: `https://pay.example.test/${randomUUID()}`,
          };
        },
      },
    });

    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    const personalAiP: Principal = {
      organizationId: org,
      actor: {
        kind: "user",
        id: ownerId,
        personalAi: {
          tokenId,
          name: "Stale PL AI",
          authMethod: "token",
        },
      },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "billing",
        config: { emailFromAddress: "billing@example.test" },
        secrets: { emailApiKey: "mail_key_stale_pl" },
      },
      ownerP,
      randomUUID(),
    );
    await platform.runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: "billing:default",
        module: "billing",
        fromAddress: "billing@example.test",
        mailLane: "transactional",
        providerKind: "custom",
        transport: "email.outbound",
      },
      ownerP,
      randomUUID(),
    );

    const expiresAt = new Date(Date.now() + 29 * 86_400_000).toISOString();
    await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        expectedRevision: null,
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: false,
          extraChecks: [],
          trustGrants: [
            {
              id: "tg-billing-stale-pl",
              name: "Auto Invoice Send Grant",
              enabled: true,
              actor: { kind: "personal_ai", tokenId },
              action: "billing.invoice.send",
              mode: "auto",
              duration: "30d",
              expiresAt,
              budget: {
                maxExecutionsPerWindow: 10,
                windowHours: 24,
                maxRecipientsPerExecution: 1,
                maxAmountMinorPerWindow: 50000,
                currency: "USD",
              },
              pinnedScope: {
                senderIds: ["billing@example.test"],
              },
              createdByUserId: ownerId,
            },
          ],
        },
      },
      ownerP,
      randomUUID(),
    );

    // 1. Human-sent invoice (with paymentLinkExecutionAuthorizationId === null)
    const invHuman = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "human-stale@example.test",
          lineItems: [{ description: "Setup", quantity: 1, unitAmountMinor: 10000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "billing.invoice.send",
      { id: invHuman.id, createPaymentLink: true },
      ownerP,
      randomUUID(),
    );
    await connection.db
      .update(billingInvoices)
      .set({ paymentLinkExecutionAuthorizationId: null })
      .where(
        and(
          eq(billingInvoices.organizationId, org),
          eq(billingInvoices.id, invHuman.id),
        ),
      );

    let raceTargetId = invHuman.id;
    let raceInjected = false;
    const racingRuntime: Pick<ActionRuntime, "execute"> = {
      async execute(name, input, principal, idempotencyKey) {
        const res = await platform.runtime.execute(
          name,
          input,
          principal,
          idempotencyKey,
        );
        if (name === "billing.paymentLink.authorize" && !raceInjected) {
          raceInjected = true;
          await platform.runtime.execute(
            "billing.invoice.recordPayment",
            {
              invoiceId: raceTargetId,
              amountMinor: 6000,
              currency: "USD",
              method: "manual",
              externalRef: `stale_pl_${raceTargetId}`,
            },
            ownerP,
            randomUUID(),
          );
        }
        return res;
      },
    };

    assert.equal(
      await runBillingPaymentLinkOnce(
        { runtime: racingRuntime, db: connection.db, ports: platform.ports },
        org,
      ),
      true,
    );
    assert.deepEqual(providerRequests, []);
    const afterHuman = BillingInvoiceDetailView.parse(
      await platform.runtime.execute("billing.invoice.get", { id: invHuman.id }, ownerP),
    );
    assert.equal(afterHuman.status, "partially_paid");
    assert.equal(afterHuman.balanceDueMinor, 4000);
    assert.equal(afterHuman.paymentLinkStatus, "none");

    // 2. Grant-sent invoice (with non-null paymentLinkExecutionAuthorizationId)
    const invGrant = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "grant-stale@example.test",
          lineItems: [{ description: "Grant Setup", quantity: 1, unitAmountMinor: 10000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "billing.invoice.send",
      { id: invGrant.id, createPaymentLink: true },
      personalAiP,
      randomUUID(),
    );

    raceTargetId = invGrant.id;
    raceInjected = false;
    assert.equal(
      await runBillingPaymentLinkOnce(
        { runtime: racingRuntime, db: connection.db, ports: platform.ports },
        org,
      ),
      true,
    );
    assert.deepEqual(providerRequests, []);
    const afterGrant = BillingInvoiceDetailView.parse(
      await platform.runtime.execute("billing.invoice.get", { id: invGrant.id }, ownerP),
    );
    assert.equal(afterGrant.status, "partially_paid");
    assert.equal(afterGrant.balanceDueMinor, 4000);
    assert.equal(afterGrant.paymentLinkStatus, "none");
  },
);

test(
  "runBillingPaymentLinkOnce never invokes provider adapter when signal aborts before or during liveCheck, and blocks expired lease via clock_timestamp",
  { skip },
  async () => {
    const org = `billing-pl-abort-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Abort PL Co" });

    let providerCalls = 0;
    const platform = createPlatform(connection.db, {
      emailPort: {
        provider: "custom",
        async send() {
          return {
            status: "sent",
            providerMessageId: `b_abort_${randomUUID()}`,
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
        async createPaymentLink() {
          providerCalls += 1;
          return {
            id: `plink_${randomUUID()}`,
            url: `https://pay.example.test/${randomUUID()}`,
          };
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
        config: { emailFromAddress: "billing@example.test" },
        secrets: { emailApiKey: "mail_key_abort_pl" },
      },
      ownerP,
      randomUUID(),
    );
    await platform.runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: "billing:default",
        module: "billing",
        fromAddress: "billing@example.test",
        mailLane: "transactional",
        providerKind: "custom",
        transport: "email.outbound",
      },
      ownerP,
      randomUUID(),
    );

    // 1. Signal aborts right after authorize (simulating cancellation during liveCheck)
    const invAbort = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "abort-pl@example.test",
          lineItems: [{ description: "Setup", quantity: 1, unitAmountMinor: 8000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "billing.invoice.send",
      { id: invAbort.id, createPaymentLink: true },
      ownerP,
      randomUUID(),
    );

    const abortController = new AbortController();
    const abortingRuntime: Pick<ActionRuntime, "execute"> = {
      async execute(name, input, principal, idempotencyKey) {
        const res = await platform.runtime.execute(
          name,
          input,
          principal,
          idempotencyKey,
        );
        if (name === "billing.paymentLink.authorize") {
          abortController.abort(new Error("worker cancelled during liveCheck"));
        }
        return res;
      },
    };

    assert.equal(
      await runBillingPaymentLinkOnce(
        { runtime: abortingRuntime, db: connection.db, ports: platform.ports },
        org,
        { signal: abortController.signal },
      ),
      true,
    );
    assert.equal(providerCalls, 0);
    const afterAbort = BillingInvoiceDetailView.parse(
      await platform.runtime.execute("billing.invoice.get", { id: invAbort.id }, ownerP),
    );
    assert.equal(afterAbort.paymentLinkStatus, "failed");

    // 2. Lease expires before liveCheck runs -> clock_timestamp() blocks dispatch cleanly
    const invExpired = BillingInvoiceView.parse(
      await platform.runtime.execute(
        "billing.invoice.create",
        {
          companyId,
          currency: "USD",
          recipientEmail: "expired-pl@example.test",
          lineItems: [{ description: "Expired Lease", quantity: 1, unitAmountMinor: 8000 }],
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "billing.invoice.send",
      { id: invExpired.id, createPaymentLink: true },
      ownerP,
      randomUUID(),
    );

    const expiringRuntime: Pick<ActionRuntime, "execute"> = {
      async execute(name, input, principal, idempotencyKey) {
        const res = await platform.runtime.execute(
          name,
          input,
          principal,
          idempotencyKey,
        );
        if (name === "billing.paymentLink.authorize") {
          await connection.db
            .update(billingInvoices)
            .set({
              paymentLinkLeaseExpiresAt: new Date(Date.now() - 60_000).toISOString(),
            })
            .where(
              and(
                eq(billingInvoices.organizationId, org),
                eq(billingInvoices.id, invExpired.id),
              ),
            );
        }
        return res;
      },
    };

    assert.equal(
      await runBillingPaymentLinkOnce(
        { runtime: expiringRuntime, db: connection.db, ports: platform.ports },
        org,
      ),
      true,
    );
    assert.equal(providerCalls, 0);
    const afterExpired = BillingInvoiceDetailView.parse(
      await platform.runtime.execute("billing.invoice.get", { id: invExpired.id }, ownerP),
    );
    assert.equal(afterExpired.paymentLinkStatus, "failed");
  },
);
