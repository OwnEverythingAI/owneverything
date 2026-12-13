import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import {
  BillingInvoiceDetailView,
  BillingInvoicePage,
  BillingInvoiceView,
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
  resolveAppEncryptionKey,
  sealAppSecrets,
  setWorkspaceAppEnabled,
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
import { createBillingServerPlugin, invoicesForAgents } from "./server.ts";
import { computeLineItems } from "./store.ts";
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

  if (options.emailPort || options.paymentsPort) {
    plugins.register({
      name: "test-adapters",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      provides: [
        ...(options.emailPort ? [EmailOutboundPort.key] : []),
        ...(options.paymentsPort ? [PaymentsProviderPort.key] : []),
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

    // Send as owner -> draft -> sent; draft update now blocked
    const sent = BillingInvoiceView.parse(
      await runtime.execute(
        "billing.invoice.send",
        { id: draft.id, createPaymentLink: false },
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

    // Local mock Stripe server
    const stripeCalls: { url: string; auth: string | undefined; body: string }[] = [];
    const stripeServer = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req as IncomingMessage) chunks.push(chunk as Buffer);
      stripeCalls.push({
        url: req.url ?? "",
        auth: req.headers.authorization,
        body: Buffer.concat(chunks).toString("utf8"),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "plink_stripe_test_1",
          url: "https://pay.stripe.test/plink_stripe_test_1",
        }),
      );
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

      // nextWakeAt <= now when queued
      const wakeEmail = await emailLoop.nextWakeAt!({
        db: connection.db,
        organizationId: org,
        ports: platformWithPorts.ports,
      });
      assert.ok(wakeEmail && wakeEmail.getTime() <= Date.now());
      const wakeLink = await linkLoop.nextWakeAt!({
        db: connection.db,
        organizationId: org,
        ports: platformWithPorts.ports,
      });
      assert.ok(wakeLink && wakeLink.getTime() <= Date.now());

      // Run workers outside tx
      const abort = new AbortController();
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

      // Stripe HTTP fallback when PaymentsProviderPort is NOT composed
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
      assert.equal(stripeCalls.length, 1);
      assert.equal(stripeCalls[0]!.url, "/v1/payment_links");
      assert.equal(stripeCalls[0]!.auth, "Bearer sk_test_stripe_key_123");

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

      // End-to-end signed webhook settlement against real Postgres + ActionRuntime
      const webhookHandler = createBillingWebhookHandler(
        { runtime: platformStripeOnly.runtime, db: connection.db },
        { organizationId: org },
      );
      const hookBody = JSON.stringify({
        externalRef: "pi_e2e_1",
        invoiceId: inv3.id,
        amountMinor: 7500,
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
      assert.equal(paymentCount?.count, 1);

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
    const [emailWorked, linkWorked] = await Promise.all([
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
    assert.equal(linkWorked, true);
    assert.equal(emailCalls, 1);
    assert.equal(linkCalls, 1);

    const detail = BillingInvoiceDetailView.parse(
      await platform.runtime.execute(
        "billing.invoice.get",
        { id: draft.id },
        ownerPrincipal,
      ),
    );
    assert.equal(detail.emailStatus, "sent");
    assert.equal(detail.paymentLinkStatus, "created");
    assert.equal(detail.paymentLinkUrl, "https://payments.example.test/pl_conc");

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
