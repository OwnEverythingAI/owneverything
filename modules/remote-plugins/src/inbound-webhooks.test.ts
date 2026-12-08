import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import {
  ExternalAppManifest,
  ExternalInboundWebhookPort,
  type EventEnvelope,
  type OpenIntegrationPackV2,
} from "@owneverything/contracts";
import {
  ActionRegistry,
  PluginRegistry,
  PortRegistry,
  WorkerLoopRegistry,
  type EventBus,
  type PublishOptions,
} from "@owneverything/core";
import {
  INBOUND_HOOK_TOKEN_SECRET_KEY,
  generateInboundHookToken,
  hashInboundHookToken,
} from "./external-apps.ts";
import {
  clearOutboundSuppressionCache,
  createExternalInboundWebhookService,
  extractWebhookPath,
  flattenWebhookPayload,
  isOutboundSuppressed,
  recordOutboundSuppression,
  verifyWebhookSignature,
} from "./inbound-webhooks.ts";
import { manifest as remotePluginsManifest } from "./index.ts";
import {
  externalApps,
  inboundWebhookDeliveries,
} from "./schema.ts";
import { sealExternalAppSecrets } from "./secrets.ts";
import { createRemotePluginsServerPlugin } from "./server.ts";

const ORG_ID = "org-webhook-test";
const TEST_KEY_BUF = randomBytes(32);
const TEST_KEY_B64 = TEST_KEY_BUF.toString("base64");
const FIXED_NOW_MS = 1_750_000_000_000;
const FIXED_NOW_SEC = Math.floor(FIXED_NOW_MS / 1000);

type ExternalAppRow = typeof externalApps.$inferSelect;
type InboundDeliveryInsert = typeof inboundWebhookDeliveries.$inferInsert;

function extractSqlStringParams(node: unknown, out: string[] = []): string[] {
  if (!node || typeof node !== "object") return out;
  const record = node as Record<string, unknown>;
  if ("value" in record && typeof record["value"] === "string") {
    out.push(record["value"]);
  }
  if (Array.isArray(record["queryChunks"])) {
    for (const chunk of record["queryChunks"]) {
      extractSqlStringParams(chunk, out);
    }
  }
  return out;
}

function createFakeDb(initialApps: ExternalAppRow[]) {
  const apps = [...initialApps];
  const deliveries = new Map<string, InboundDeliveryInsert>();
  const linkUpdates: Array<{
    set: Record<string, unknown>;
    params: string[];
  }> = [];

  const txObj = {
    insert(table: unknown) {
      assert.equal(table, inboundWebhookDeliveries);
      return {
        values(row: InboundDeliveryInsert) {
          const dedupeKey = `${row.organizationId}\0${row.appId}\0${row.deliveryKey}`;
          let inserted = false;
          const doInsert = () => {
            if (!deliveries.has(dedupeKey)) {
              deliveries.set(dedupeKey, row);
              inserted = true;
            }
          };
          return {
            onConflictDoNothing() {
              doInsert();
              return {
                async returning() {
                  return inserted ? [{ id: row.id }] : [];
                },
                then(
                  resolve: (value: unknown) => void,
                  reject?: (reason: unknown) => void,
                ) {
                  return Promise.resolve(undefined).then(resolve, reject);
                },
              };
            },
          };
        },
      };
    },
    update(_table: unknown) {
      return {
        set(fields: Record<string, unknown>) {
          return {
            async where(clause: unknown) {
              linkUpdates.push({
                set: fields,
                params: extractSqlStringParams(clause),
              });
              return [];
            },
          };
        },
      };
    },
  };

  const db = {
    select() {
      return {
        from(table: unknown) {
          assert.equal(table, externalApps);
          return {
            where(clause: unknown) {
              const params = extractSqlStringParams(clause);
              const tokenHash = params.find((p) => /^[a-f0-9]{64}$/.test(p));
              return {
                async limit(_n: number) {
                  if (!tokenHash) return [];
                  const match = apps.find(
                    (app) =>
                      app.inboundHookTokenHash === tokenHash &&
                      app.removedAt === null &&
                      app.state === "enabled",
                  );
                  return match ? [match] : [];
                },
              };
            },
          };
        },
      };
    },
    async transaction<T>(fn: (tx: typeof txObj) => Promise<T>): Promise<T> {
      return fn(txObj);
    },
  };

  return { db, apps, deliveries, linkUpdates, txObj };
}

function createCapturingBus() {
  const published: Array<{ event: EventEnvelope; options?: PublishOptions }> = [];
  const bus: EventBus = {
    async publish(event, options) {
      published.push({ event, ...(options ? { options } : {}) });
    },
    subscribe() {
      return { unsubscribe() {} };
    },
  };
  return { bus, published };
}

function makePackManifest(
  webhooks: NonNullable<OpenIntegrationPackV2["inbound"]>["webhooks"],
): OpenIntegrationPackV2 {
  return ExternalAppManifest.parse({
    schemaVersion: 2,
    id: "documenso",
    name: "Documenso",
    version: "1.0.0",
    trustTier: "curated",
    instance: {
      defaultBaseUrl: "https://sign.example.test",
      baseUrlEditable: true,
    },
    connection: {
      kind: "api_key",
      fields: [],
    },
    inbound: {
      webhooks,
    },
  }) as OpenIntegrationPackV2;
}

function makeInstalledApp(options: {
  manifest: OpenIntegrationPackV2;
  hookToken: string;
  webhookSecret?: string;
  setupSecrets?: Record<string, string>;
  enabledWebhookEvents?: string[];
  state?: "enabled" | "disabled";
  removedAt?: Date | null;
}): ExternalAppRow {
  const appId = randomUUID();
  const now = new Date(FIXED_NOW_MS);
  const setupSecrets: Record<string, string> = {
    ...(options.setupSecrets ?? {}),
    [INBOUND_HOOK_TOKEN_SECRET_KEY]: options.hookToken,
  };
  const sealed = sealExternalAppSecrets(
    {
      ...(options.webhookSecret ? { webhookSecret: options.webhookSecret } : {}),
      setupSecrets,
    },
    TEST_KEY_BUF,
    ORG_ID,
    appId,
    1,
  );
  return {
    organizationId: ORG_ID,
    id: appId,
    slug: options.manifest.id,
    agentId: `external-app:${appId}`,
    manifestUrl: null,
    manifest: options.manifest,
    state: options.state ?? "enabled",
    configJson: {},
    encryptedSecrets: sealed,
    secretKeys: Object.keys(options.setupSecrets ?? {}),
    hasWebhookSecret: Boolean(options.webhookSecret),
    webhookSecretVersion: 1,
    secretsVersion: 1,
    registeredBy: "user-owner",
    responsibleUserId: "user-owner",
    lastHealthStatus: "healthy",
    lastHealthAt: now,
    lastHealthError: null,
    baseUrlOverride: null,
    trustTier: "curated",
    inboundHookTokenHash: hashInboundHookToken(options.hookToken),
    enabledWebhookEvents: options.enabledWebhookEvents ?? [],
    confirmedVerifiedReads: [],
    pinnedMcpTools: {},
    toolApprovalOverrides: {},
    createdAt: now,
    updatedAt: now,
    removedAt: options.removedAt ?? null,
    version: 1,
  };
}

// ---------------------------------------------------------------------------
// 1. All 5 signature verifier presets (valid, tampered, expired)
// ---------------------------------------------------------------------------

test("verifyWebhookSignature: hmac_sha256_hex (with/without prefix, tampered)", () => {
  const secret = "hmac-super-secret";
  const body = Buffer.from(JSON.stringify({ event: "SIGNED", id: "1" }));
  const digestHex = createHmac("sha256", secret).update(body).digest("hex");

  const withPrefix = {
    kind: "hmac_sha256_hex" as const,
    headerName: "X-Hub-Signature-256",
    prefix: "sha256=",
  };
  assert.equal(
    verifyWebhookSignature(
      withPrefix,
      { "X-Hub-Signature-256": `sha256=${digestHex}` },
      body,
      secret,
      FIXED_NOW_MS,
    ).ok,
    true,
  );
  assert.equal(
    verifyWebhookSignature(
      withPrefix,
      { "x-hub-signature-256": digestHex },
      body,
      secret,
      FIXED_NOW_MS,
    ).ok,
    false,
  );
  assert.equal(
    verifyWebhookSignature(
      withPrefix,
      { "x-hub-signature-256": `sha256=${digestHex}` },
      Buffer.from('{"event":"SIGNED","id":"2"}'),
      secret,
      FIXED_NOW_MS,
    ).ok,
    false,
  );

  const withoutPrefix = {
    kind: "hmac_sha256_hex" as const,
    headerName: "X-Signature",
  };
  assert.equal(
    verifyWebhookSignature(
      withoutPrefix,
      { "x-signature": digestHex.toUpperCase() },
      body,
      secret,
      FIXED_NOW_MS,
    ).ok,
    true,
  );
});

test("verifyWebhookSignature: standard_webhooks_svix (valid, rotation, tampered, expired)", () => {
  const rawKey = randomBytes(32);
  const secret = `whsec_${rawKey.toString("base64")}`;
  const msgId = "msg_2abc123";
  const ts = String(FIXED_NOW_SEC);
  const body = Buffer.from(JSON.stringify({ type: "invoice.paid", id: "inv-1" }));
  const sig = createHmac("sha256", rawKey)
    .update(`${msgId}.${ts}.${body.toString("utf8")}`)
    .digest("base64");

  const verifier = {
    kind: "standard_webhooks_svix" as const,
    toleranceSeconds: 300,
  };

  // Valid with svix-* headers and multiple signatures (key rotation)
  assert.equal(
    verifyWebhookSignature(
      verifier,
      {
        "svix-id": msgId,
        "svix-timestamp": ts,
        "svix-signature": `v1,invalidSig== v1,${sig}`,
      },
      body,
      secret,
      FIXED_NOW_MS,
    ).ok,
    true,
  );

  // Valid with standard webhook-* headers
  assert.equal(
    verifyWebhookSignature(
      verifier,
      {
        "webhook-id": msgId,
        "webhook-timestamp": ts,
        "webhook-signature": `v1,${sig}`,
      },
      body,
      secret,
      FIXED_NOW_MS,
    ).ok,
    true,
  );

  // Tampered body fails
  assert.equal(
    verifyWebhookSignature(
      verifier,
      {
        "svix-id": msgId,
        "svix-timestamp": ts,
        "svix-signature": `v1,${sig}`,
      },
      Buffer.from(JSON.stringify({ type: "invoice.paid", id: "inv-999" })),
      secret,
      FIXED_NOW_MS,
    ).ok,
    false,
  );

  // Expired timestamp (> 300s old) fails
  const expiredTs = String(FIXED_NOW_SEC - 301);
  const expiredSig = createHmac("sha256", rawKey)
    .update(`${msgId}.${expiredTs}.${body.toString("utf8")}`)
    .digest("base64");
  const expiredRes = verifyWebhookSignature(
    verifier,
    {
      "svix-id": msgId,
      "svix-timestamp": expiredTs,
      "svix-signature": `v1,${expiredSig}`,
    },
    body,
    secret,
    FIXED_NOW_MS,
  );
  assert.equal(expiredRes.ok, false);
  assert.equal(expiredRes.reason, "timestamp_expired");
});

test("verifyWebhookSignature: hmac_timestamp_v1 (Stripe/Cal combined & separate headers, tampered, expired)", () => {
  const secret = "whsec_timestamp_secret";
  const ts = String(FIXED_NOW_SEC);
  const body = Buffer.from(JSON.stringify({ event: "BOOKING_CREATED", id: "bk-1" }));
  const digest = createHmac("sha256", secret)
    .update(`${ts}.${body.toString("utf8")}`)
    .digest("hex");

  const verifier = {
    kind: "hmac_timestamp_v1" as const,
    headerName: "Stripe-Signature",
    toleranceSeconds: 120,
  };

  // Combined t=...,v1=... format (with multiple v1 values)
  assert.equal(
    verifyWebhookSignature(
      verifier,
      {
        "Stripe-Signature": `t=${ts},v1=${"0".repeat(64)},v1=${digest}`,
      },
      body,
      secret,
      FIXED_NOW_MS,
    ).ok,
    true,
  );

  // Separate timestamp + signature headers
  assert.equal(
    verifyWebhookSignature(
      verifier,
      {
        "Stripe-Signature": `v1=${digest}`,
        "x-webhook-timestamp": ts,
      },
      body,
      secret,
      FIXED_NOW_MS,
    ).ok,
    true,
  );

  // Tampered body fails
  assert.equal(
    verifyWebhookSignature(
      verifier,
      { "Stripe-Signature": `t=${ts},v1=${digest}` },
      Buffer.from('{"event":"BOOKING_CREATED","id":"bk-2"}'),
      secret,
      FIXED_NOW_MS,
    ).ok,
    false,
  );

  // Expired timestamp (> 120s) fails
  const staleTs = String(FIXED_NOW_SEC - 121);
  const staleDigest = createHmac("sha256", secret)
    .update(`${staleTs}.${body.toString("utf8")}`)
    .digest("hex");
  const staleRes = verifyWebhookSignature(
    verifier,
    { "Stripe-Signature": `t=${staleTs},v1=${staleDigest}` },
    body,
    secret,
    FIXED_NOW_MS,
  );
  assert.equal(staleRes.ok, false);
  assert.equal(staleRes.reason, "timestamp_expired");
});

test("verifyWebhookSignature: header_secret and bearer_token", () => {
  const secret = "tok_exact_secret_value";
  const body = Buffer.from("{}");

  const headerVerifier = {
    kind: "header_secret" as const,
    headerName: "X-Webhook-Secret",
  };
  assert.equal(
    verifyWebhookSignature(
      headerVerifier,
      { "X-Webhook-Secret": secret },
      body,
      secret,
    ).ok,
    true,
  );
  assert.equal(
    verifyWebhookSignature(
      headerVerifier,
      { "X-Webhook-Secret": "wrong" },
      body,
      secret,
    ).ok,
    false,
  );

  const bearerVerifier = { kind: "bearer_token" as const };
  assert.equal(
    verifyWebhookSignature(
      bearerVerifier,
      { Authorization: `Bearer ${secret}` },
      body,
      secret,
    ).ok,
    true,
  );
  assert.equal(
    verifyWebhookSignature(
      bearerVerifier,
      { Authorization: `Basic ${secret}` },
      body,
      secret,
    ).ok,
    false,
  );
  assert.equal(
    verifyWebhookSignature(
      bearerVerifier,
      { Authorization: "Bearer wrong-token" },
      body,
      secret,
    ).ok,
    false,
  );
});

// ---------------------------------------------------------------------------
// 2. Safe dot/index path extraction & flat coercion (__proto__ safety)
// ---------------------------------------------------------------------------

test("extractWebhookPath and flattenWebhookPayload support dot/index/.length and block prototype keys", () => {
  const payload = {
    event: "DOCUMENT_COMPLETED",
    data: {
      id: 42,
      active: "true",
      amount: "199.50",
      nested: { raw: true },
      recipients: [
        { email: "alice@example.test", signed: true },
        { email: "bob@example.test", signed: false },
      ],
    },
  };

  assert.equal(
    extractWebhookPath(payload, "data.recipients[0].email"),
    "alice@example.test",
  );
  assert.equal(
    extractWebhookPath(payload, "data.recipients.1.email"),
    "bob@example.test",
  );
  assert.equal(extractWebhookPath(payload, "data.recipients.length"), 2);

  // Prototype pollution paths must return undefined
  assert.equal(extractWebhookPath(payload, "__proto__"), undefined);
  assert.equal(extractWebhookPath(payload, "constructor.prototype"), undefined);
  assert.equal(extractWebhookPath(payload, "data.__proto__.toString"), undefined);
  assert.equal(extractWebhookPath(payload, "data.recipients[__proto__]"), undefined);

  const flat = flattenWebhookPayload(payload, {
    documentId: { path: "data.id", type: "string" },
    firstEmail: { path: "data.recipients[0].email", type: "string" },
    recipientCount: { path: "data.recipients.length", type: "number" },
    amount: { path: "data.amount", type: "number" },
    isActive: { path: "data.active", type: "boolean" },
    ignoredObj: { path: "data.nested", type: "string" },
    blockedProto: { path: "__proto__.constructor", type: "string" },
  });

  assert.deepEqual(flat, {
    documentId: "42",
    firstEmail: "alice@example.test",
    recipientCount: 2,
    amount: 199.5,
    isActive: true,
  });
});

// ---------------------------------------------------------------------------
// 3. End-to-end receiveWebhook pipeline
// ---------------------------------------------------------------------------

test("receiveWebhook: opt-in allowlist returns 202 ignored without publishing, enabled event publishes ext.<slug>.<event> and updates link", async () => {
  clearOutboundSuppressionCache();
  const hookToken = generateInboundHookToken();
  const secret = "documenso-hmac-secret";
  const manifest = makePackManifest([
    {
      id: "primary",
      verifier: {
        kind: "hmac_sha256_hex",
        headerName: "X-Documenso-Signature",
        prefix: "sha256=",
      },
      deliveryIdPath: "deliveryId",
      eventTypePath: "event",
      events: [
        {
          externalEvent: "DOCUMENT_COMPLETED",
          eventSlug: "document.completed",
          extract: {
            documentId: { path: "payload.id", type: "string" },
            signerEmail: { path: "payload.recipients[0].email", type: "string" },
            recipientCount: { path: "payload.recipients.length", type: "number" },
            completed: { path: "payload.completed", type: "boolean" },
          },
          updateLink: {
            externalType: "envelope",
            externalId: "{{payload.id}}",
            title: "{{payload.title}}",
            status: "signed",
            badgeTone: "success",
            deepLinkUrl: "/documents/{{payload.id}}",
          },
        },
        {
          externalEvent: "DOCUMENT_OPENED",
          eventSlug: "document.opened",
          extract: {
            documentId: { path: "payload.id", type: "string" },
          },
        },
      ],
    },
  ]);

  const appRow = makeInstalledApp({
    manifest,
    hookToken,
    webhookSecret: secret,
    enabledWebhookEvents: ["document.completed"], // document.opened is NOT enabled
  });

  const { db, deliveries, linkUpdates, txObj } = createFakeDb([appRow]);
  const { bus, published } = createCapturingBus();
  const service = createExternalInboundWebhookService({
    bus,
    encryptionKey: TEST_KEY_B64,
    now: () => FIXED_NOW_MS,
  });

  const sign = (body: Buffer) => ({
    "x-documenso-signature": `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`,
  });

  // Disabled event -> 202 ignored, nothing published
  const openedBody = Buffer.from(
    JSON.stringify({
      deliveryId: "deliv-ignored-1",
      event: "DOCUMENT_OPENED",
      payload: { id: "env-100" },
    }),
  );
  const ignoredRes = await service.receiveWebhook(db, {
    hookToken,
    headers: sign(openedBody),
    rawBody: openedBody,
  });
  assert.equal(ignoredRes.status, 202);
  assert.deepEqual(ignoredRes.body, {
    status: "ignored",
    reason: "event_not_enabled",
  });
  assert.equal(published.length, 0);

  // Enabled event -> 202 accepted, outbox published inside tx, link updated
  const completedBody = Buffer.from(
    JSON.stringify({
      deliveryId: "deliv-ok-1",
      event: "DOCUMENT_COMPLETED",
      payload: {
        id: "env-100",
        title: "MSA Agreement",
        completed: true,
        recipients: [{ email: "signer@example.test" }],
      },
    }),
  );
  const acceptedRes = await service.receiveWebhook(db, {
    hookToken,
    headers: sign(completedBody),
    rawBody: completedBody,
  });
  assert.equal(acceptedRes.status, 202);
  assert.deepEqual(acceptedRes.body, {
    status: "accepted",
    eventType: "ext.documenso.document.completed",
    deliveryKey: "deliv-ok-1",
  });

  // Verify EventBus publication inside transaction
  assert.equal(published.length, 1);
  assert.equal(published[0]!.options?.tx, txObj);
  assert.equal(published[0]!.event.type, "ext.documenso.document.completed");
  assert.equal(published[0]!.event.aggregateId, "deliv-ok-1");
  assert.equal(published[0]!.event.organizationId, ORG_ID);
  assert.deepEqual(published[0]!.event.payload, {
    documentId: "env-100",
    signerEmail: "signer@example.test",
    recipientCount: 1,
    completed: true,
  });

  // Verify link update executed
  assert.equal(linkUpdates.length, 1);
  assert.equal(linkUpdates[0]!.set["status"], "signed");
  assert.equal(linkUpdates[0]!.set["title"], "MSA Agreement");
  assert.equal(linkUpdates[0]!.set["badgeTone"], "success");
  assert.equal(
    linkUpdates[0]!.set["deepLinkUrl"],
    "https://sign.example.test/documents/env-100",
  );
  assert.equal(deliveries.size, 1);

  // Replay same deliveryId -> 200 duplicate without re-publishing
  const dupRes = await service.receiveWebhook(db, {
    hookToken,
    headers: sign(completedBody),
    rawBody: completedBody,
  });
  assert.equal(dupRes.status, 200);
  assert.deepEqual(dupRes.body, {
    status: "duplicate",
    deliveryKey: "deliv-ok-1",
  });
  assert.equal(published.length, 1);
  assert.equal(linkUpdates.length, 1);
});

test("receiveWebhook: missing deliveryIdPath falls back to SHA-256 of rawBody for deduplication", async () => {
  const hookToken = generateInboundHookToken();
  const secret = "bearer-secret";
  const manifest = makePackManifest([
    {
      verifier: { kind: "bearer_token" },
      deliveryIdPath: "meta.nonexistent",
      eventTypePath: "event",
      events: [
        {
          externalEvent: "PING",
          eventSlug: "ping",
          extract: {},
        },
      ],
    },
  ]);
  const appRow = makeInstalledApp({
    manifest,
    hookToken,
    webhookSecret: secret,
    enabledWebhookEvents: ["ping"],
  });
  const { db } = createFakeDb([appRow]);
  const { bus, published } = createCapturingBus();
  const service = createExternalInboundWebhookService({
    bus,
    encryptionKey: TEST_KEY_B64,
    now: () => FIXED_NOW_MS,
  });

  const body = Buffer.from(JSON.stringify({ event: "PING" }));
  const expectedHash = createHash("sha256").update(body).digest("hex");

  const first = await service.receiveWebhook(db, {
    hookToken,
    headers: { authorization: `Bearer ${secret}` },
    rawBody: body,
  });
  assert.equal(first.status, 202);
  assert.equal(first.body["deliveryKey"], expectedHash);
  assert.equal(published.length, 1);

  const second = await service.receiveWebhook(db, {
    hookToken,
    headers: { authorization: `Bearer ${secret}` },
    rawBody: body,
  });
  assert.equal(second.status, 200);
  assert.equal(second.body["status"], "duplicate");
  assert.equal(published.length, 1);
});

test("receiveWebhook: enforces 404 (unknown/disabled), 413 (body size), 401 (bad signature), and 429 (rate limit)", async () => {
  let currentNow = FIXED_NOW_MS;
  const hookToken = generateInboundHookToken();
  const disabledToken = generateInboundHookToken();
  const secret = "header-secret-123";
  const manifest = makePackManifest([
    {
      verifier: { kind: "header_secret", headerName: "X-Secret" },
      deliveryIdPath: "id",
      eventTypePath: "event",
      events: [{ externalEvent: "CREATED", eventSlug: "item.created", extract: {} }],
    },
  ]);

  const enabledApp = makeInstalledApp({
    manifest,
    hookToken,
    webhookSecret: secret,
    enabledWebhookEvents: ["item.created"],
  });
  const disabledApp = makeInstalledApp({
    manifest,
    hookToken: disabledToken,
    webhookSecret: secret,
    enabledWebhookEvents: ["item.created"],
    state: "disabled",
  });

  const { db } = createFakeDb([enabledApp, disabledApp]);
  const { bus } = createCapturingBus();
  const service = createExternalInboundWebhookService({
    bus,
    encryptionKey: TEST_KEY_B64,
    maxBodyBytes: 128,
    rateLimitMax: 2,
    rateLimitWindowMs: 10_000,
    now: () => currentNow,
  });

  // 413 body too large
  const hugeRes = await service.receiveWebhook(db, {
    hookToken,
    headers: { "x-secret": secret },
    rawBody: Buffer.alloc(129, "a"),
  });
  assert.equal(hugeRes.status, 413);

  // 404 unknown token
  const unknownRes = await service.receiveWebhook(db, {
    hookToken: generateInboundHookToken(),
    headers: { "x-secret": secret },
    rawBody: Buffer.from("{}"),
  });
  assert.equal(unknownRes.status, 404);

  // 404 disabled app
  const disabledRes = await service.receiveWebhook(db, {
    hookToken: disabledToken,
    headers: { "x-secret": secret },
    rawBody: Buffer.from("{}"),
  });
  assert.equal(disabledRes.status, 404);

  // 401 wrong signature (counts toward rate limit: 1 of 2)
  const badSigRes = await service.receiveWebhook(db, {
    hookToken,
    headers: { "x-secret": "wrong" },
    rawBody: Buffer.from(JSON.stringify({ id: "1", event: "CREATED" })),
  });
  assert.equal(badSigRes.status, 401);

  // 202 valid (2 of 2)
  const okRes = await service.receiveWebhook(db, {
    hookToken,
    headers: { "x-secret": secret },
    rawBody: Buffer.from(JSON.stringify({ id: "2", event: "CREATED" })),
  });
  assert.equal(okRes.status, 202);

  // 429 rate limit exceeded (3rd within 10s window)
  const limitedRes = await service.receiveWebhook(db, {
    hookToken,
    headers: { "x-secret": secret },
    rawBody: Buffer.from(JSON.stringify({ id: "3", event: "CREATED" })),
  });
  assert.equal(limitedRes.status, 429);

  // Window slides forward -> allowed again
  currentNow += 10_001;
  const afterWindowRes = await service.receiveWebhook(db, {
    hookToken,
    headers: { "x-secret": secret },
    rawBody: Buffer.from(JSON.stringify({ id: "4", event: "CREATED" })),
  });
  assert.equal(afterWindowRes.status, 202);
});

test("receiveWebhook: deterministic loop suppression via origin header, hop count >= 2, and outbound suppression TTL cache", async () => {
  clearOutboundSuppressionCache();
  let currentNow = FIXED_NOW_MS;
  const hookToken = generateInboundHookToken();
  const secret = "loop-secret";
  const manifest = makePackManifest([
    {
      id: "loop-hook",
      verifier: { kind: "header_secret", headerName: "X-Secret" },
      deliveryIdPath: "id",
      eventTypePath: "event",
      events: [
        {
          externalEvent: "ENVELOPE_UPDATED",
          eventSlug: "envelope.updated",
          extract: {
            envelopeId: { path: "data.id", type: "string" },
          },
          updateLink: {
            externalType: "envelope",
            externalId: "{{data.id}}",
            status: "updated",
          },
        },
      ],
    },
  ]);

  const appRow = makeInstalledApp({
    manifest,
    hookToken,
    webhookSecret: secret,
    enabledWebhookEvents: ["envelope.updated"],
  });
  const { db, deliveries } = createFakeDb([appRow]);
  const { bus, published } = createCapturingBus();
  const service = createExternalInboundWebhookService({
    bus,
    encryptionKey: TEST_KEY_B64,
    now: () => currentNow,
  });

  // 1. Origin workspace header match
  const originRes = await service.receiveWebhook(db, {
    hookToken,
    headers: {
      "x-secret": secret,
      "x-owneverything-origin-workspace": ORG_ID,
    },
    rawBody: Buffer.from(
      JSON.stringify({ id: "sup-1", event: "ENVELOPE_UPDATED", data: { id: "e-1" } }),
    ),
  });
  assert.equal(originRes.status, 202);
  assert.equal(originRes.body["status"], "suppressed");
  assert.equal(originRes.body["reason"], "origin_workspace");
  assert.equal(published.length, 0);
  assert.equal(deliveries.get(`${ORG_ID}\0${appRow.id}\0sup-1`)?.status, "suppressed");

  // 2. Hop count >= 2
  const hopRes = await service.receiveWebhook(db, {
    hookToken,
    headers: {
      "x-secret": secret,
      "x-owneverything-hop-count": "2",
    },
    rawBody: Buffer.from(
      JSON.stringify({ id: "sup-2", event: "ENVELOPE_UPDATED", data: { id: "e-2" } }),
    ),
  });
  assert.equal(hopRes.status, 202);
  assert.equal(hopRes.body["status"], "suppressed");
  assert.equal(hopRes.body["reason"], "max_hops_exceeded");
  assert.equal(published.length, 0);
  assert.equal(deliveries.get(`${ORG_ID}\0${appRow.id}\0sup-2`)?.status, "suppressed");

  // 3. Outbound suppression cache (10s TTL)
  recordOutboundSuppression(ORG_ID, appRow.id, "envelope", "e-3", 10_000, currentNow);
  assert.equal(
    isOutboundSuppressed(ORG_ID, appRow.id, "envelope", "e-3", currentNow),
    true,
  );

  const cacheSuppressedRes = await service.receiveWebhook(db, {
    hookToken,
    headers: { "x-secret": secret },
    rawBody: Buffer.from(
      JSON.stringify({ id: "sup-3", event: "ENVELOPE_UPDATED", data: { id: "e-3" } }),
    ),
  });
  assert.equal(cacheSuppressedRes.status, 202);
  assert.equal(cacheSuppressedRes.body["status"], "suppressed");
  assert.equal(cacheSuppressedRes.body["reason"], "outbound_echo");
  assert.equal(published.length, 0);

  // After TTL expires, new delivery for the same object is accepted and published
  currentNow += 10_001;
  assert.equal(
    isOutboundSuppressed(ORG_ID, appRow.id, "envelope", "e-3", currentNow),
    false,
  );
  const afterTtlRes = await service.receiveWebhook(db, {
    hookToken,
    headers: { "x-secret": secret },
    rawBody: Buffer.from(
      JSON.stringify({ id: "ok-4", event: "ENVELOPE_UPDATED", data: { id: "e-3" } }),
    ),
  });
  assert.equal(afterTtlRes.status, 202);
  assert.equal(afterTtlRes.body["status"], "accepted");
  assert.equal(published.length, 1);
});

test("createRemotePluginsServerPlugin registers ExternalInboundWebhookPort in manifest and PortRegistry", () => {
  assert.ok(remotePluginsManifest.provides?.includes(ExternalInboundWebhookPort.key));

  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const ports = new PortRegistry(plugins);
  const workers = new WorkerLoopRegistry(plugins);
  const { bus } = createCapturingBus();
  const serverPlugin = createRemotePluginsServerPlugin({
    encryptionKey: TEST_KEY_B64,
  });

  plugins.register(serverPlugin.manifest);
  serverPlugin.install({
    actions,
    configurations: {} as never,
    attributes: {} as never,
    bus,
    execute: (async () => undefined) as never,
    ports,
    workers,
  });

  const inboundService = ports.get(ExternalInboundWebhookPort);
  assert.ok(inboundService);
  assert.equal(typeof inboundService.receiveWebhook, "function");
});
