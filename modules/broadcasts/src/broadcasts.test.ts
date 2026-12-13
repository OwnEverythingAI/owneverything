import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq, sql } from "drizzle-orm";
import {
  BroadcastAudiencePreviewView,
  BroadcastCampaignPage,
  BroadcastCampaignView,
  BroadcastDeliveryPage,
  BroadcastSuppressionPage,
  BroadcastSuppressionView,
  EmailOutboundPort,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  broadcastsEvents,
  type EmailOutbound,
  type OutboundEmail,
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
  coreSchema,
  createDb,
  migrateCore,
  resetSendBarrierCacheForTests,
  resolveAppEncryptionKey,
  sealAppSecrets,
  setWorkspaceAppEnabled,
  signUnsubscribeToken,
  workspaceReplayedSuppressions,
  type Db,
  type Principal,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import {
  BROADCASTS_EMAIL_WORKER,
  BROADCASTS_UNSUBSCRIBE_SERVICE,
  events,
  manifest,
} from "./index.ts";
import { migrateBroadcasts } from "./migrate.ts";
import {
  broadcastCampaigns,
  broadcastDeliveries,
  broadcastSuppressions,
} from "./schema.ts";
import {
  campaignsForAgents,
  createBroadcastsServerPlugin,
  deliveriesForAgents,
  runBroadcastsDeliveryOnce,
} from "./server.ts";
import { normalizeEmail } from "./store.ts";
import {
  MAX_UNSUBSCRIBE_BODY_BYTES,
  buildUnsubscribeUrl,
  createBroadcastUnsubscribeHandler,
  signCampaignUnsubscribeToken,
  verifyCampaignUnsubscribeToken,
} from "./unsubscribe.ts";

/* ───────────────────────── Pure unit tests (no DB) ───────────────────────── */

test("broadcasts manifest declares permissions, actions, and metadata-only events", () => {
  assert.equal(manifest.name, "broadcasts");
  assert.deepEqual(events, broadcastsEvents);
  for (const perm of [
    "broadcasts:read",
    "broadcasts:write",
    "broadcasts:send",
    "broadcasts:manage",
    "broadcasts:mail",
  ]) {
    assert.ok(manifest.permissions.includes(perm), `Missing ${perm}`);
  }
  for (const action of [
    "broadcasts.campaign.list",
    "broadcasts.campaign.get",
    "broadcasts.campaign.create",
    "broadcasts.campaign.update",
    "broadcasts.campaign.previewAudience",
    "broadcasts.campaign.schedule",
    "broadcasts.campaign.send",
    "broadcasts.campaign.pause",
    "broadcasts.campaign.cancel",
    "broadcasts.delivery.list",
    "broadcasts.suppression.list",
    "broadcasts.suppression.add",
    "broadcasts.suppression.remove",
    "broadcasts.suppression.unsubscribePublic",
    "broadcasts.delivery.pending",
    "broadcasts.delivery.claim",
    "broadcasts.delivery.authorize",
    "broadcasts.delivery.finish",
  ]) {
    assert.ok(manifest.actions.includes(action), `Missing ${action}`);
  }
  assert.equal(BROADCASTS_EMAIL_WORKER, "broadcasts.delivery.worker");
  assert.equal(BROADCASTS_UNSUBSCRIBE_SERVICE, "broadcasts.unsubscribe");
});

test("normalizeEmail trims and lowercases email addresses", () => {
  assert.equal(normalizeEmail("  Alice+News@Example.COM "), "alice+news@example.com");
});

test("campaignsForAgents and deliveriesForAgents follow ADR 0076 concise/detailed presentation", () => {
  assert.deepEqual(campaignsForAgents.defaults, { limit: 25 });
  assert.deepEqual(deliveriesForAgents.defaults, { limit: 25 });

  const campaignPage = BroadcastCampaignPage.parse({
    rows: [
      {
        id: randomUUID(),
        name: "Spring Launch",
        subject: "Announcing v2",
        bodyMarkdown: "# Big news\n\nLots of body text",
        bodyText: null,
        fromName: "Updates",
        fromEmail: "updates@example.test",
        replyToEmail: null,
        audienceFilter: {},
        status: "sending",
        scheduledAt: null,
        startedAt: "2026-12-01T00:00:00.000Z",
        sentAt: null,
        pausedAt: null,
        cancelledAt: null,
        recipientCount: 10,
        queuedCount: 5,
        sentCount: 5,
        suppressedCount: 0,
        bouncedCount: 0,
        failedCount: 0,
        rejectedCount: 0,
        blockedCount: 0,
        version: 2,
        createdBy: "user-1",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:01:00.000Z",
      },
    ],
    nextCursor: null,
  });

  const conciseCampaigns = campaignsForAgents.present!(campaignPage, {
    detail: "concise",
    input: {},
  }) as { rows: Record<string, unknown>[]; nextCursor: string | null };
  assert.equal("bodyMarkdown" in conciseCampaigns.rows[0]!, false);
  assert.equal("audienceFilter" in conciseCampaigns.rows[0]!, false);
  campaignsForAgents.output!.parse(conciseCampaigns);

  const detailedCampaigns = campaignsForAgents.present!(campaignPage, {
    detail: "detailed",
    input: {},
  });
  assert.equal(detailedCampaigns, campaignPage);
  campaignsForAgents.output!.parse(detailedCampaigns);

  const deliveryPage = BroadcastDeliveryPage.parse({
    rows: [
      {
        id: randomUUID(),
        campaignId: randomUUID(),
        contactId: randomUUID(),
        email: "alice@example.test",
        status: "sent",
        attempts: 1,
        nextAttemptAt: null,
        providerMessageId: "<msg-1@example.test>",
        errorCode: null,
        errorMessage: null,
        sentAt: "2026-12-01T00:02:00.000Z",
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:02:00.000Z",
      },
    ],
    nextCursor: null,
  });
  const conciseDeliveries = deliveriesForAgents.present!(deliveryPage, {
    detail: "concise",
    input: {},
  }) as { rows: Record<string, unknown>[]; nextCursor: string | null };
  assert.equal("providerMessageId" in conciseDeliveries.rows[0]!, false);
  deliveriesForAgents.output!.parse(conciseDeliveries);
  deliveriesForAgents.output!.parse(
    deliveriesForAgents.present!(deliveryPage, { detail: "detailed", input: {} }),
  );
});

function createMockBroadcastsDb(options: {
  enabled: boolean;
  unsubscribeSigningSecret?: string | null;
  encryptionKey?: string;
}): Db {
  let row: {
    enabled: boolean;
    configJson: Record<string, unknown>;
    secretKeys: string[];
    encryptedSecrets: string | null;
    version: number;
  };
  if (options.unsubscribeSigningSecret) {
    const key = resolveAppEncryptionKey(options.encryptionKey);
    row = {
      enabled: options.enabled,
      configJson: {},
      secretKeys: ["unsubscribeSigningSecret"],
      encryptedSecrets: sealAppSecrets(
        { unsubscribeSigningSecret: options.unsubscribeSigningSecret },
        key,
        "org-unsub",
        "broadcasts",
        1,
      ),
      version: 1,
    };
  } else {
    row = {
      enabled: options.enabled,
      configJson: {},
      secretKeys: [],
      encryptedSecrets: null,
      version: 1,
    };
  }
  return {
    select: (fields: Record<string, unknown>) => ({
      from: () => ({
        where: () => ({
          limit: async () => {
            if ("enabled" in fields) return [{ enabled: row.enabled }];
            if ("encryptedSecrets" in fields) {
              return [
                {
                  encryptedSecrets: row.encryptedSecrets,
                  version: row.version,
                },
              ];
            }
            if ("config" in fields || "secretKeys" in fields) {
              return [
                {
                  config: row.configJson,
                  secretKeys: row.secretKeys,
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

test("buildUnsubscribeUrl fails closed on missing, non-HTTP(S), or credentialed URLs", () => {
  assert.equal(buildUnsubscribeUrl(undefined, "tok"), null);
  assert.equal(buildUnsubscribeUrl("", "tok"), null);
  assert.equal(buildUnsubscribeUrl("   ", "tok"), null);
  assert.equal(buildUnsubscribeUrl("not-a-url", "tok"), null);
  assert.equal(buildUnsubscribeUrl("ftp://workspace.example.test", "tok"), null);
  assert.equal(buildUnsubscribeUrl("javascript:alert(1)", "tok"), null);
  assert.equal(
    buildUnsubscribeUrl("https://user:pass@workspace.example.test", "tok"),
    null,
  );
  assert.equal(
    buildUnsubscribeUrl("https://user@workspace.example.test", "tok"),
    null,
  );
  assert.equal(
    buildUnsubscribeUrl("https://workspace.example.test", "v1.abc.def"),
    "https://workspace.example.test/api/broadcasts/unsubscribe?token=v1.abc.def",
  );
});

test("unsubscribe token signing/verification uses workspace secret first, falls back to env, and fails closed when unset", async () => {
  const prevEncKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  const prevUnsubEnv = process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];
  process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] =
    randomBytes(32).toString("base64");
  delete process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];

  try {
    const campaignId = randomUUID();
    const unconfiguredDb = createMockBroadcastsDb({
      enabled: true,
      unsubscribeSigningSecret: null,
    });

    await assert.rejects(
      signCampaignUnsubscribeToken(unconfiguredDb, {
        organizationId: "org-unsub",
        email: "Alice@Example.com",
        campaignId,
      }),
      (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );
    const unconfiguredVerify = await verifyCampaignUnsubscribeToken(
      unconfiguredDb,
      "org-unsub",
      "v1.abc.def",
    );
    assert.equal(unconfiguredVerify.ok, false);

    // Per-workspace secret works even without env fallback
    const wsDb = createMockBroadcastsDb({
      enabled: true,
      unsubscribeSigningSecret: "workspace-hmac-secret-32-chars-minimum",
    });
    const wsToken = await signCampaignUnsubscribeToken(wsDb, {
      organizationId: "org-unsub",
      email: "  Alice+Test@Example.COM ",
      campaignId,
      issuedAtSeconds: 1_800_000_000,
    });
    assert.ok(wsToken.startsWith("v1."));
    const verified = await verifyCampaignUnsubscribeToken(
      wsDb,
      "org-unsub",
      wsToken,
    );
    assert.equal(verified.ok, true);
    if (verified.ok) {
      assert.equal(verified.claims.org, "org-unsub");
      assert.equal(verified.claims.sub, "alice+test@example.com");
      assert.equal(verified.claims.kind, "address");
      assert.equal(verified.claims.scope, "broadcast");
      assert.equal(verified.claims.cid, campaignId);
    }

    // Tampered token & cross-org mismatch fail closed
    const parts = wsToken.split(".");
    const tampered = `${parts[0]}.${parts[1]}.${"A".repeat(parts[2]!.length)}`;
    assert.equal(
      (await verifyCampaignUnsubscribeToken(wsDb, "org-unsub", tampered)).ok,
      false,
    );
    assert.equal(
      (
        await verifyCampaignUnsubscribeToken(
          createMockBroadcastsDb({
            enabled: true,
            unsubscribeSigningSecret: "different-secret",
          }),
          "org-other",
          wsToken,
        )
      ).ok,
      false,
    );

    // Env fallback when workspace secret is absent
    const envSecret = `v1:${randomBytes(32).toString("base64url")}`;
    const envToken = await signCampaignUnsubscribeToken(
      unconfiguredDb,
      {
        organizationId: "org-unsub",
        email: "Bob@Example.com",
        campaignId,
      },
      envSecret,
    );
    const envVerified = await verifyCampaignUnsubscribeToken(
      unconfiguredDb,
      "org-unsub",
      envToken,
      envSecret,
    );
    assert.equal(envVerified.ok, true);
    if (envVerified.ok) {
      assert.equal(envVerified.claims.sub, "bob@example.com");
    }

    // H1: Adding/rotating workspace secret STILL verifies previously issued env token (rotation-safe)
    const rotatedVerified = await verifyCampaignUnsubscribeToken(
      wsDb,
      "org-unsub",
      envToken,
      envSecret,
    );
    assert.equal(rotatedVerified.ok, true);
    if (rotatedVerified.ok) {
      assert.equal(rotatedVerified.claims.sub, "bob@example.com");
    }

    // H1: Workspace ring v2:...,v1:... verifies both v1 and v2 tokens
    const k1 = randomBytes(32).toString("base64url");
    const k2 = randomBytes(32).toString("base64url");
    const wsRingV1 = createMockBroadcastsDb({
      enabled: true,
      unsubscribeSigningSecret: `v1:${k1}`,
    });
    const wsRingV2 = createMockBroadcastsDb({
      enabled: true,
      unsubscribeSigningSecret: `v2:${k2},v1:${k1}`,
    });
    const ringTokenV1 = await signCampaignUnsubscribeToken(wsRingV1, {
      organizationId: "org-unsub",
      email: "Ring@Example.com",
      campaignId,
    });
    assert.ok(ringTokenV1.startsWith("v1."));
    const ringVerifiedV1 = await verifyCampaignUnsubscribeToken(
      wsRingV2,
      "org-unsub",
      ringTokenV1,
    );
    assert.equal(ringVerifiedV1.ok, true);

    // L3: Scope validation accepts "broadcast" and "marketing_all", rejects "outbound"
    const mktToken = signUnsubscribeToken(
      {
        organizationId: "org-unsub",
        subject: "mkt@example.com",
        kind: "address",
        scope: "marketing_all",
        campaignId,
      },
      envSecret,
    );
    assert.equal(
      (
        await verifyCampaignUnsubscribeToken(
          unconfiguredDb,
          "org-unsub",
          mktToken,
          envSecret,
        )
      ).ok,
      true,
    );
    const outboundToken = signUnsubscribeToken(
      {
        organizationId: "org-unsub",
        subject: "out@example.com",
        kind: "address",
        scope: "outbound",
        campaignId,
      },
      envSecret,
    );
    const outboundRes = await verifyCampaignUnsubscribeToken(
      unconfiguredDb,
      "org-unsub",
      outboundToken,
      envSecret,
    );
    assert.equal(outboundRes.ok, false);
  } finally {
    if (prevEncKey === undefined)
      delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    else process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevEncKey;
    if (prevUnsubEnv === undefined)
      delete process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];
    else process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"] = prevUnsubEnv;
  }
});

test("unsubscribe HTTP handler enforces read-only GET, XSS escaping, 16 KiB POST cap, RFC 8058 one-click POST, and fail-closed on disabled/invalid", async () => {
  const prevEncKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] =
    randomBytes(32).toString("base64");

  try {
    const db = createMockBroadcastsDb({
      enabled: true,
      unsubscribeSigningSecret: "ws-unsub-handler-secret-1234567890",
    });
    const calls: Array<{
      action: string;
      input: unknown;
      principal: unknown;
      idempotencyKey: string | undefined;
    }> = [];
    const runtime = {
      async execute(
        action: string,
        input: unknown,
        principal: unknown,
        idempotencyKey?: string,
      ) {
        calls.push({ action, input, principal, idempotencyKey });
        return {
          ok: true,
          email: "reader@example.test",
          alreadySuppressed: calls.length > 1,
        };
      },
    };

    const handler = createBroadcastUnsubscribeHandler(
      { runtime, db },
      { organizationId: "org-unsub" },
    );
    const campaignIdForToken = randomUUID();
    const token = await signCampaignUnsubscribeToken(db, {
      organizationId: "org-unsub",
      email: "Reader@Example.TEST",
      campaignId: campaignIdForToken,
    });

    // GET renders CSP-friendly confirmation form and executes ZERO mutations
    const getRes = await handler(
      new Request(
        `https://workspace.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent(token)}`,
        { method: "GET" },
      ),
    );
    assert.equal(getRes.status, 200);
    assert.equal(getRes.headers.get("cache-control"), "no-store");
    assert.match(
      getRes.headers.get("content-security-policy") ?? "",
      /script-src 'none'/,
    );
    const getHtml = await getRes.text();
    assert.match(getHtml, /<form method="POST">/);
    assert.match(getHtml, /reader@example\.test/);
    assert.equal(calls.length, 0);

    // GET with XSS payload rejects with 400 and never reflects unescaped markup
    const xssRes = await handler(
      new Request(
        `https://workspace.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent("<script>alert(1)</script>")}`,
        { method: "GET" },
      ),
    );
    assert.equal(xssRes.status, 400);
    assert.equal(xssRes.headers.get("cache-control"), "no-store");
    const xssHtml = await xssRes.text();
    assert.equal(xssHtml.includes("<script>"), false);
    assert.equal(calls.length, 0);

    // POST rejects > 16 KiB via content-length and streaming
    const oversizedHeader = await handler(
      new Request(
        `https://workspace.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent(token)}`,
        {
          method: "POST",
          headers: {
            "content-length": String(MAX_UNSUBSCRIBE_BODY_BYTES + 1),
          },
          body: "List-Unsubscribe=One-Click",
        },
      ),
    );
    assert.equal(oversizedHeader.status, 413);

    const streamOverLimit = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10 * 1024));
        controller.enqueue(new Uint8Array(10 * 1024));
        controller.close();
      },
    });
    const oversizedStream = await handler(
      new Request(
        `https://workspace.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent(token)}`,
        {
          method: "POST",
          body: streamOverLimit,
          duplex: "half",
        } as RequestInit,
      ),
    );
    assert.equal(oversizedStream.status, 413);
    assert.equal(calls.length, 0);

    // RFC 8058 One-Click POST with query token + List-Unsubscribe=One-Click body
    const rfcRes = await handler(
      new Request(
        `https://workspace.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent(token)}`,
        {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
          },
          body: "List-Unsubscribe=One-Click",
        },
      ),
    );
    assert.equal(rfcRes.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.action, "broadcasts.suppression.unsubscribePublic");
    assert.match(calls[0]!.idempotencyKey ?? "", /^unsub:[0-9a-f]{64}$/);
    assert.ok((calls[0]!.idempotencyKey ?? "").length <= 200);
    assert.deepEqual(calls[0]!.principal, {
      organizationId: "org-unsub",
      actor: { kind: "service", id: BROADCASTS_UNSUBSCRIBE_SERVICE },
      permissions: ["broadcasts:mail"],
    });

    // JSON POST also works & idempotent replay succeeds
    const jsonRes = await handler(
      new Request(
        "https://workspace.example.test/api/broadcasts/unsubscribe",
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ token }),
        },
      ),
    );
    assert.equal(jsonRes.status, 200);
    assert.deepEqual(await jsonRes.json(), {
      ok: true,
      suppressed: true,
      email: "reader@example.test",
      alreadySuppressed: true,
    });
    assert.equal(calls.length, 2);

    // 180-char valid email address keeps idempotencyKey <= 200 chars (fixed 70 chars)
    const longEmail180 = `${"a".repeat(64)}@${"b".repeat(50)}.${"c".repeat(51)}.example.test`;
    assert.equal(longEmail180.length, 180);
    const longEmailToken = await signCampaignUnsubscribeToken(db, {
      organizationId: "org-unsub",
      email: longEmail180,
      campaignId: campaignIdForToken,
    });
    const longEmailRes = await handler(
      new Request(
        `https://workspace.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent(longEmailToken)}`,
        {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "List-Unsubscribe=One-Click",
        },
      ),
    );
    assert.equal(longEmailRes.status, 200);
    assert.equal(calls.length, 3);
    assert.equal((calls[2]!.idempotencyKey ?? "").length, 70);
    assert.match(calls[2]!.idempotencyKey ?? "", /^unsub:[0-9a-f]{64}$/);

    // Disabled app returns 404 without calling runtime
    const disabledHandler = createBroadcastUnsubscribeHandler(
      {
        runtime,
        db: createMockBroadcastsDb({
          enabled: false,
          unsubscribeSigningSecret: "ws-unsub-handler-secret-1234567890",
        }),
      },
      { organizationId: "org-unsub" },
    );
    assert.equal(
      (
        await disabledHandler(
          new Request(
            `https://workspace.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent(token)}`,
            { method: "GET" },
          ),
        )
      ).status,
      404,
    );
    assert.equal(
      (
        await disabledHandler(
          new Request(
            `https://workspace.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent(token)}`,
            { method: "POST" },
          ),
        )
      ).status,
      404,
    );
    assert.equal(calls.length, 3);

    // Unsupported HTTP method -> 405
    assert.equal(
      (
        await handler(
          new Request(
            "https://workspace.example.test/api/broadcasts/unsubscribe",
            { method: "PUT" },
          ),
        )
      ).status,
      405,
    );
  } finally {
    if (prevEncKey === undefined)
      delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    else process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevEncKey;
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
    "broadcasts:read",
    "broadcasts:write",
    "broadcasts:send",
    "broadcasts:manage",
  ],
  editor: ["broadcasts:read", "broadcasts:write", "broadcasts:send"],
  viewer: ["broadcasts:read"],
} as const;

let connection: ReturnType<typeof createDb>;
let prevTestEncKey: string | undefined;

before(async () => {
  if (!dbUrl) return;
  prevTestEncKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
  if (!process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"]) {
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] =
      randomBytes(32).toString("base64");
  }
  connection = createDb(dbUrl);
  await migrateCore(connection.db);
  await migrateBroadcasts(connection.db);
  // Idempotent migration re-run
  await migrateCore(connection.db);
  await migrateBroadcasts(connection.db);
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
  await setWorkspaceAppEnabled(db, organizationId, "broadcasts", true);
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
    publicUrl?: string | null;
    unsubscribeSecretEnv?: string;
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

  if (options.emailPort) {
    plugins.register({
      name: "test-adapters",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      provides: [EmailOutboundPort.key],
    });
    ports.provide("test-adapters", EmailOutboundPort, options.emailPort);
  }

  const effectivePublicUrl =
    options.publicUrl === undefined
      ? "https://workspace.example.test"
      : options.publicUrl;

  const broadcastsPlugin = createBroadcastsServerPlugin({
    rolePermissions,
    ...(effectivePublicUrl !== null ? { publicUrl: effectivePublicUrl } : {}),
    ...(options.unsubscribeSecretEnv !== undefined
      ? { unsubscribeSecretEnv: options.unsubscribeSecretEnv }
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

  plugins.register(broadcastsPlugin.manifest);
  broadcastsPlugin.install({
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
  "audience preview & suppression composition (broadcast_suppressions + workspaceReplayedSuppressions), safe defaults, and optimistic concurrency",
  { skip },
  async () => {
    const orgA = `bcast-a-${randomUUID()}`;
    const orgB = `bcast-b-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const editorId = `editor-${randomUUID()}`;
    const viewerId = `viewer-${randomUUID()}`;
    await seedWorkspace(connection.db, orgA, [
      { id: ownerId, role: "owner" },
      { id: editorId, role: "editor" },
      { id: viewerId, role: "viewer" },
    ]);
    await seedWorkspace(connection.db, orgB, [{ id: ownerId, role: "owner" }]);

    const company1 = randomUUID();
    const company2 = randomUUID();
    await connection.db.insert(companies).values([
      { organizationId: orgA, id: company1, name: "Alpha Co" },
      { organizationId: orgA, id: company2, name: "Beta Co" },
    ]);

    await connection.db.insert(contacts).values([
      {
        organizationId: orgA,
        id: randomUUID(),
        displayName: "Eligible 1",
        email: "  Alice@Alpha.test ",
        companyId: company1,
        attributes: { emailOptIn: true },
      },
      {
        organizationId: orgA,
        id: randomUUID(),
        displayName: "Eligible 2 (no explicit optin)",
        email: "bob@beta.test",
        companyId: company2,
        attributes: {},
      },
      {
        organizationId: orgA,
        id: randomUUID(),
        displayName: "Suppressed Local",
        email: "local-sup@alpha.test",
        companyId: company1,
        attributes: { emailOptIn: true },
      },
      {
        organizationId: orgA,
        id: randomUUID(),
        displayName: "Suppressed Replay Address",
        email: "replay-addr@alpha.test",
        companyId: company1,
        attributes: { emailOptIn: true },
      },
      {
        organizationId: orgA,
        id: randomUUID(),
        displayName: "Suppressed Replay Domain",
        email: "anyone@blocked-domain.test",
        companyId: company1,
        attributes: { emailOptIn: true },
      },
      {
        organizationId: orgA,
        id: randomUUID(),
        displayName: "Opted Out",
        email: "optout@alpha.test",
        companyId: company1,
        attributes: { emailOptOut: true },
      },
      {
        organizationId: orgA,
        id: randomUUID(),
        displayName: "Missing Email",
        email: null,
        companyId: company1,
        attributes: {},
      },
    ]);

    const { runtime } = createPlatform(connection.db);
    const ownerPrincipal: Principal = {
      organizationId: orgA,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    const editorPrincipal: Principal = {
      organizationId: orgA,
      actor: { kind: "user", id: editorId },
      permissions: [...rolePermissions.editor],
    };
    const viewerPrincipal: Principal = {
      organizationId: orgA,
      actor: { kind: "user", id: viewerId },
      permissions: [...rolePermissions.viewer],
    };

    // Configure safe default defaultFromName
    await runtime.execute(
      "workspace.app.configureDefaults",
      {
        appId: "broadcasts",
        defaults: { defaultFromName: "Product Team" },
      },
      ownerPrincipal,
      randomUUID(),
    );

    // Add local suppression (mixed case normalized)
    const addedSup = BroadcastSuppressionView.parse(
      await runtime.execute(
        "broadcasts.suppression.add",
        { email: "LOCAL-SUP@alpha.test", reason: "manual", source: "ops" },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(addedSup.email, "local-sup@alpha.test");

    // Editor cannot manage suppressions
    await assert.rejects(
      runtime.execute(
        "broadcasts.suppression.add",
        { email: "someone@alpha.test", reason: "manual" },
        editorPrincipal,
        randomUUID(),
      ),
      (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // Insert core replayed suppressions (address + domain)
    await connection.db.insert(workspaceReplayedSuppressions).values([
      {
        organizationId: orgA,
        id: randomUUID(),
        channel: "email",
        matchKind: "address",
        targetNormalized: "replay-addr@alpha.test",
        scope: "marketing_all",
        reason: "unsubscribe",
        sourceEventId: `evt-addr-${randomUUID()}`,
        createdAt: new Date(),
        revokedAt: null,
      },
      {
        organizationId: orgA,
        id: randomUUID(),
        channel: "email",
        matchKind: "domain",
        targetNormalized: "blocked-domain.test",
        scope: "broadcast",
        reason: "complaint",
        sourceEventId: `evt-dom-${randomUUID()}`,
        createdAt: new Date(),
        revokedAt: null,
      },
    ]);

    // Preview all workspace contacts
    const previewAll = BroadcastAudiencePreviewView.parse(
      await runtime.execute(
        "broadcasts.campaign.previewAudience",
        {},
        viewerPrincipal,
      ),
    );
    assert.deepEqual(previewAll, {
      totalContacts: 7,
      sendableCount: 2, // alice@alpha.test + bob@beta.test
      suppressedCount: 3, // local-sup + replay-addr + blocked-domain
      missingEmailCount: 1,
      optOutCount: 1,
    });

    // Preview filtered by company1 + requireEmailOptIn
    const previewFiltered = BroadcastAudiencePreviewView.parse(
      await runtime.execute(
        "broadcasts.campaign.previewAudience",
        {
          audienceFilter: {
            companyIds: [company1, company2],
            requireEmailOptIn: true,
          },
        },
        viewerPrincipal,
      ),
    );
    assert.deepEqual(previewFiltered, {
      totalContacts: 7,
      sendableCount: 1, // only alice@alpha.test has emailOptIn: true
      suppressedCount: 3,
      missingEmailCount: 1,
      optOutCount: 2, // bob@beta.test lacks opt-in + optout@alpha.test opted out
    });

    // Create draft applies safe default defaultFromName
    const created = BroadcastCampaignView.parse(
      await runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Q4 Update",
          subject: "What is new in Q4",
          bodyMarkdown: "Hello world!",
          audienceFilter: { companyIds: [company1] },
        },
        editorPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(created.fromName, "Product Team");
    assert.equal(created.status, "draft");
    assert.equal(created.version, 1);

    // Cross-org isolation -> NOT_FOUND
    await assert.rejects(
      runtime.execute(
        "broadcasts.campaign.get",
        { id: created.id },
        {
          organizationId: orgB,
          actor: { kind: "user", id: ownerId },
          permissions: [...rolePermissions.owner],
        },
      ),
      (err: unknown) => err instanceof ActionError && err.code === "NOT_FOUND",
    );

    // Optimistic expectedVersion check on update
    const updated = BroadcastCampaignView.parse(
      await runtime.execute(
        "broadcasts.campaign.update",
        {
          id: created.id,
          expectedVersion: 1,
          subject: "Updated Subject",
        },
        editorPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(updated.version, 2);
    assert.equal(updated.subject, "Updated Subject");

    await assert.rejects(
      runtime.execute(
        "broadcasts.campaign.update",
        {
          id: created.id,
          expectedVersion: 1,
          subject: "Stale Subject",
        },
        editorPrincipal,
        randomUUID(),
      ),
      (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Remove manual suppression and confirm sendable count increases
    await runtime.execute(
      "broadcasts.suppression.remove",
      { email: "local-sup@alpha.test" },
      ownerPrincipal,
      randomUUID(),
    );
    const previewAfterRemove = BroadcastAudiencePreviewView.parse(
      await runtime.execute(
        "broadcasts.campaign.previewAudience",
        { campaignId: created.id },
        viewerPrincipal,
      ),
    );
    assert.equal(previewAfterRemove.sendableCount, 2);
    assert.equal(previewAfterRemove.suppressedCount, 2);

    const supList = BroadcastSuppressionPage.parse(
      await runtime.execute(
        "broadcasts.suppression.list",
        {},
        viewerPrincipal,
      ),
    );
    assert.equal(supList.rows.length, 0);
  },
);

test(
  "fail-closed send/schedule prerequisites, send barrier, agent alwaysRequireAgentApproval, DB-tx-free delivery, role downgrade, mid-flight re-suppression, expired lease, pause/cancel, and nextWakeAt",
  { skip },
  async () => {
    const prevBarrier = process.env["OWNEVERYTHING_SEND_BARRIER"];
    const prevUnsubEnv = process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];
    delete process.env["OWNEVERYTHING_SEND_BARRIER"];
    delete process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];
    resetSendBarrierCacheForTests();

    const org = `bcast-flow-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const editorId = `editor-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [
      { id: ownerId, role: "owner" },
      { id: editorId, role: "editor" },
    ]);

    const companyId = randomUUID();
    await connection.db
      .insert(companies)
      .values({ organizationId: org, id: companyId, name: "Launch Co" });

    await connection.db.insert(contacts).values([
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "One",
        email: "One@Launch.test",
        companyId,
      },
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "Two",
        email: "two@launch.test",
        companyId,
      },
    ]);

    const sentEmails: Array<{
      message: OutboundEmail;
      observedStatus: string | undefined;
    }> = [];
    const emailPort: EmailOutbound = {
      provider: "mock-mail",
      async send({ message }) {
        // Verify delivery row is ALREADY committed as 'sending' outside transaction!
        const match =
          /^broadcast-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-a\d+$/.exec(
            message.idempotencyKey,
          );
        const [row] = await connection.db
          .select({ status: broadcastDeliveries.status })
          .from(broadcastDeliveries)
          .where(
            and(
              eq(broadcastDeliveries.organizationId, org),
              eq(broadcastDeliveries.id, match![2]!),
            ),
          );
        sentEmails.push({ message, observedStatus: row?.status });
        return {
          status: "sent",
          providerMessageId: `<bcast-${randomUUID()}@mock.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };

    const platform = createPlatform(connection.db, {
      emailPort,
      publicUrl: "https://app.example.test",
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
    const agentPrincipal: Principal = {
      organizationId: org,
      actor: { kind: "agent", id: "agent-bcast" },
      permissions: [...rolePermissions.owner],
      autonomyPolicy: {
        read: "auto",
        internal_write: "auto",
        external_effect: "auto",
        admin: "deny",
        actionOverrides: {},
      },
    };

    const loop = platform.workers
      .list()
      .find((l) => l.plugin === "broadcasts" && l.id === "delivery-dispatch")!;

    try {
      // Idle nextWakeAt returns null
      assert.equal(
        await loop.nextWakeAt!({
          db: connection.db,
          organizationId: org,
          ports: platform.ports,
        }),
        null,
      );

      const draft = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "Product Release",
            subject: "Release Notes",
            bodyMarkdown: "We shipped **broadcasts**!",
          },
          editorPrincipal,
          randomUUID(),
        ),
      );

      // 1. Fail closed when sender / apiKey / unsubscribe secret missing
      await assert.rejects(
        platform.runtime.execute(
          "broadcasts.campaign.send",
          { id: draft.id },
          editorPrincipal,
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
      );
      await assert.rejects(
        platform.runtime.execute(
          "broadcasts.campaign.schedule",
          {
            id: draft.id,
            scheduledAt: new Date(Date.now() + 60_000).toISOString(),
          },
          editorPrincipal,
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
      );

      // Configure sender email + emailApiKey, STILL missing unsubscribeSigningSecret -> fails closed!
      await platform.runtime.execute(
        "workspace.app.configure",
        {
          appId: "broadcasts",
          config: { defaultFromEmail: "news@example.test" },
          secrets: { emailApiKey: "mail-key-123" },
        },
        ownerPrincipal,
        randomUUID(),
      );
      await assert.rejects(
        platform.runtime.execute(
          "broadcasts.campaign.send",
          { id: draft.id },
          editorPrincipal,
          randomUUID(),
        ),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "INVALID_INPUT" &&
          /unsubscribe/i.test(err.message),
      );

      // Configure workspace unsubscribeSigningSecret
      await platform.runtime.execute(
        "workspace.app.configure",
        {
          appId: "broadcasts",
          secrets: {
            unsubscribeSigningSecret: "ws-secret-for-e2e-broadcasts-123456",
          },
        },
        ownerPrincipal,
        randomUUID(),
      );

      // 2. Active send barrier blocks send fail-closed
      process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
      resetSendBarrierCacheForTests();
      await assert.rejects(
        platform.runtime.execute(
          "broadcasts.campaign.send",
          { id: draft.id },
          editorPrincipal,
          randomUUID(),
        ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );
      delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      resetSendBarrierCacheForTests();

      // 3. Autonomous agent calls to send/schedule/pause/cancel ALWAYS require human approval
      for (const [action, input] of [
        ["broadcasts.campaign.send", { id: draft.id }],
        [
          "broadcasts.campaign.schedule",
          {
            id: draft.id,
            scheduledAt: new Date(Date.now() + 60_000).toISOString(),
          },
        ],
      ] as const) {
        const intercepted = PendingApprovalOutcome.parse(
          await platform.runtime.execute(
            action,
            input,
            agentPrincipal,
            randomUUID(),
          ),
        );
        assert.equal(intercepted.status, "pending_approval");
      }

      // 4. Schedule campaign for future -> nextWakeAt returns scheduledAt
      const futureAt = new Date(Date.now() + 120_000);
      const scheduled = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.schedule",
          {
            id: draft.id,
            scheduledAt: futureAt.toISOString(),
            expectedVersion: draft.version,
          },
          editorPrincipal,
          randomUUID(),
        ),
      );
      assert.equal(scheduled.status, "scheduled");
      const wakeScheduled = await loop.nextWakeAt!({
        db: connection.db,
        organizationId: org,
        ports: platform.ports,
      });
      assert.ok(wakeScheduled);
      assert.equal(
        Math.abs(wakeScheduled.getTime() - futureAt.getTime()) < 1000,
        true,
      );

      // Move scheduledAt into past and run worker -> promotes campaign, snapshots deliveries, dispatches!
      await connection.db
        .update(broadcastCampaigns)
        .set({ scheduledAt: new Date(Date.now() - 1000) })
        .where(
          and(
            eq(broadcastCampaigns.organizationId, org),
            eq(broadcastCampaigns.id, scheduled.id),
          ),
        );

      const abort = new AbortController();
      const wakeDue = await loop.nextWakeAt!({
        db: connection.db,
        organizationId: org,
        ports: platform.ports,
      });
      assert.ok(wakeDue && wakeDue.getTime() <= Date.now());

      assert.equal(
        await loop.runOnce({
          db: connection.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId: org,
          signal: abort.signal,
        }),
        true,
      );
      assert.equal(sentEmails.length, 1);
      assert.equal(sentEmails[0]!.observedStatus, "sending");
      assert.match(
        sentEmails[0]!.message.text,
        /https:\/\/app\.example\.test\/api\/broadcasts\/unsubscribe\?token=/,
      );
      assert.match(
        sentEmails[0]!.message.html ?? "",
        /https:\/\/app\.example\.test\/api\/broadcasts\/unsubscribe\?token=/,
      );
      assert.match(
        sentEmails[0]!.message.headers?.["List-Unsubscribe"] ?? "",
        /^<https:\/\/app\.example\.test\/api\/broadcasts\/unsubscribe\?token=[^>]+>$/,
      );
      assert.equal(
        sentEmails[0]!.message.headers?.["List-Unsubscribe-Post"],
        "List-Unsubscribe=One-Click",
      );

      // Mid-flight re-suppression of remaining recipient before second worker tick!
      const deliveriesMid = BroadcastDeliveryPage.parse(
        await platform.runtime.execute(
          "broadcasts.delivery.list",
          { campaignId: scheduled.id },
          ownerPrincipal,
        ),
      );
      const remaining = deliveriesMid.rows.find((d) => d.status === "queued")!;
      assert.ok(remaining);
      await platform.runtime.execute(
        "broadcasts.suppression.add",
        { email: remaining.email, reason: "unsubscribe", source: "midflight" },
        ownerPrincipal,
        randomUUID(),
      );

      // Worker claim marks remaining delivery as "suppressed" without calling EmailOutboundPort, and finalizes campaign "sent"
      assert.equal(
        await loop.runOnce({
          db: connection.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId: org,
          signal: abort.signal,
        }),
        true,
      );
      assert.equal(sentEmails.length, 1);

      const finalCampaign = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.get",
          { id: scheduled.id },
          ownerPrincipal,
        ),
      );
      assert.equal(finalCampaign.status, "sent");
      assert.equal(finalCampaign.recipientCount, 2);
      assert.equal(finalCampaign.sentCount, 1);
      assert.equal(finalCampaign.suppressedCount, 1);
      assert.equal(finalCampaign.queuedCount, 0);

      // Idle again -> nextWakeAt returns null
      assert.equal(
        await loop.nextWakeAt!({
          db: connection.db,
          organizationId: org,
          ports: platform.ports,
        }),
        null,
      );

      // 5. Role downgrade blocks delivery before calling EmailOutboundPort
      const campRole = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "Role Test",
            subject: "Role check",
            bodyMarkdown: "Body",
          },
          editorPrincipal,
          randomUUID(),
        ),
      );
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: campRole.id },
        editorPrincipal,
        randomUUID(),
      );
      // Downgrade editor -> viewer
      await connection.db.execute(
        sql`update memberships set role = 'viewer' where organization_id = ${org} and user_id = ${editorId}`,
      );
      const sentBeforeRole = sentEmails.length;
      await loop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: abort.signal,
      });
      assert.equal(sentEmails.length, sentBeforeRole);
      const roleAfter = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.get",
          { id: campRole.id },
          ownerPrincipal,
        ),
      );
      assert.equal(roleAfter.blockedCount, 1);
      assert.equal(roleAfter.status, "sent");

      // 6. Pause, Resume, Cancel, and Expired Lease ("lease_expired_ambiguous")
      const campLease = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "Lease & Cancel",
            subject: "Lease check",
            bodyMarkdown: "Body",
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      const sentCamp = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.send",
          { id: campLease.id },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      assert.equal(sentCamp.status, "sending");

      // Pause stops worker from claiming
      const paused = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.pause",
          { id: campLease.id, expectedVersion: sentCamp.version },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      assert.equal(paused.status, "paused");
      assert.equal(
        await loop.runOnce({
          db: connection.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId: org,
          signal: abort.signal,
        }),
        false,
      );

      // Resume -> sending
      const resumed = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.send",
          { id: campLease.id, expectedVersion: paused.version },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      assert.equal(resumed.status, "sending");

      // Claim directly via service actor, then simulate expired lease in Postgres
      const claimRes = (await platform.runtime.execute(
        "broadcasts.delivery.claim",
        {},
        {
          organizationId: org,
          actor: { kind: "service", id: BROADCASTS_EMAIL_WORKER },
          permissions: ["broadcasts:mail"],
        },
        randomUUID(),
      )) as { claim: { id: string } | null };
      assert.ok(claimRes.claim);

      await connection.db
        .update(broadcastDeliveries)
        .set({ leaseExpiresAt: new Date(Date.now() - 5000) })
        .where(
          and(
            eq(broadcastDeliveries.organizationId, org),
            eq(broadcastDeliveries.id, claimRes.claim.id),
          ),
        );

      // Next claim marks expired lease as failed with "lease_expired_ambiguous"
      await loop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: abort.signal,
      });
      const [expiredDelivery] = await connection.db
        .select()
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, org),
            eq(broadcastDeliveries.id, claimRes.claim.id),
          ),
        );
      assert.equal(expiredDelivery?.status, "failed");
      assert.equal(expiredDelivery?.errorCode, "lease_expired_ambiguous");

      // Cancel a draft campaign with 0 queued deliveries (and verify queued delivery blocking on a sending campaign)
      const campCancel = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "Cancel Me",
            subject: "Cancel",
            bodyMarkdown: "Body",
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      const sentCancel = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.send",
          { id: campCancel.id },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      const cancelled = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.cancel",
          { id: campCancel.id, expectedVersion: sentCancel.version },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      assert.equal(cancelled.status, "cancelled");
      assert.equal(cancelled.queuedCount, 0);
      assert.equal(cancelled.blockedCount, 1);

      // Verify metadata-only outbox events never leak email addresses, subjects, or bodies
      const outboxRows = await connection.db
        .select()
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, org));
      const serializedOutbox = JSON.stringify(outboxRows);
      assert.equal(serializedOutbox.includes("one@launch.test"), false);
      assert.equal(serializedOutbox.includes("Release Notes"), false);
      assert.equal(serializedOutbox.includes("We shipped"), false);

      // Verify 0-queued campaign send transitions immediately to "sent"
      await platform.runtime.execute(
        "broadcasts.suppression.add",
        { email: "one@launch.test", reason: "manual" },
        ownerPrincipal,
        randomUUID(),
      );
      await platform.runtime.execute(
        "broadcasts.suppression.add",
        { email: "two@launch.test", reason: "manual" },
        ownerPrincipal,
        randomUUID(),
      );
      const campZero = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "Zero Queued",
            subject: "Empty",
            bodyMarkdown: "Nothing",
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      const sentZero = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.send",
          { id: campZero.id },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      assert.equal(sentZero.status, "sent");
      assert.equal(sentZero.queuedCount, 0);

      // 7. End-to-end RFC 8058 authorize -> List-Unsubscribe headers -> public HTTP GET/POST -> Postgres broadcast_suppressions
      const unsubEmail = "UnsubFlow@Launch.test";
      await connection.db.insert(contacts).values({
        organizationId: org,
        id: randomUUID(),
        displayName: "Unsub User",
        email: unsubEmail,
        companyId,
      });

      const campUnsub = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "Unsub E2E",
            subject: "Unsub test",
            bodyMarkdown: "Hello",
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: campUnsub.id },
        ownerPrincipal,
        randomUUID(),
      );

      const serviceWorkerPrincipal: Principal = {
        organizationId: org,
        actor: { kind: "service", id: BROADCASTS_EMAIL_WORKER },
        permissions: ["broadcasts:mail"],
      };
      const claimedForUnsub = (await platform.runtime.execute(
        "broadcasts.delivery.claim",
        {},
        serviceWorkerPrincipal,
        randomUUID(),
      )) as { claim: { id: string; campaignId: string; leaseToken: string; attempts: number } | null };
      assert.ok(claimedForUnsub.claim);

      const authorized = (await platform.runtime.execute(
        "broadcasts.delivery.authorize",
        claimedForUnsub.claim,
        serviceWorkerPrincipal,
      )) as {
        ok: true;
        unsubscribeUrl: string;
        headers: { "List-Unsubscribe": string; "List-Unsubscribe-Post": string };
        message: OutboundEmail;
      };
      assert.equal(authorized.ok, true);
      assert.equal(
        authorized.headers["List-Unsubscribe"],
        `<${authorized.unsubscribeUrl}>`,
      );
      assert.equal(
        authorized.headers["List-Unsubscribe-Post"],
        "List-Unsubscribe=One-Click",
      );

      const unsubHandler = createBroadcastUnsubscribeHandler(
        { runtime: platform.runtime, db: connection.db },
        { organizationId: org },
      );

      // GET does NOT mutate DB
      const getUnsubRes = await unsubHandler(
        new Request(authorized.unsubscribeUrl, { method: "GET" }),
      );
      assert.equal(getUnsubRes.status, 200);
      assert.equal(
        (
          await connection.db
            .select()
            .from(broadcastSuppressions)
            .where(
              and(
                eq(broadcastSuppressions.organizationId, org),
                eq(broadcastSuppressions.email, "unsubflow@launch.test"),
              ),
            )
        ).length,
        0,
      );

      // POST with RFC 8058 body idempotently suppresses in Postgres
      const postUnsubRes = await unsubHandler(
        new Request(authorized.unsubscribeUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "List-Unsubscribe=One-Click",
        }),
      );
      assert.equal(postUnsubRes.status, 200);

      const [supRow] = await connection.db
        .select()
        .from(broadcastSuppressions)
        .where(
          and(
            eq(broadcastSuppressions.organizationId, org),
            eq(broadcastSuppressions.email, "unsubflow@launch.test"),
          ),
        );
      assert.ok(supRow);
      assert.equal(supRow.reason, "unsubscribe");
      assert.equal(supRow.campaignId, campUnsub.id);

      // Idempotent second POST replays receipt cleanly without duplicating DB suppression
      const postUnsubRes2 = await unsubHandler(
        new Request(authorized.unsubscribeUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json",
          },
          body: JSON.stringify({
            token: new URL(authorized.unsubscribeUrl).searchParams.get("token"),
          }),
        }),
      );
      assert.equal(postUnsubRes2.status, 200);
      const postUnsubJson2 = (await postUnsubRes2.json()) as {
        ok: boolean;
        suppressed: boolean;
        email: string;
      };
      assert.equal(postUnsubJson2.ok, true);
      assert.equal(postUnsubJson2.suppressed, true);
      assert.equal(postUnsubJson2.email, "unsubflow@launch.test");
      assert.equal(
        (
          await connection.db
            .select()
            .from(broadcastSuppressions)
            .where(
              and(
                eq(broadcastSuppressions.organizationId, org),
                eq(broadcastSuppressions.email, "unsubflow@launch.test"),
              ),
            )
        ).length,
        1,
      );

      // Clean up the claimed delivery before finishing
      await platform.runtime.execute(
        "broadcasts.delivery.finish",
        { ...claimedForUnsub.claim, outcome: "suppressed", code: "suppressed" },
        serviceWorkerPrincipal,
        randomUUID(),
      );

      // 8. Transient DB error during runBroadcastsDeliveryOnce propagates (never swallowed into terminal block)
      await assert.rejects(
        runBroadcastsDeliveryOnce(
          {
            runtime: {
              async execute(action: string) {
                if (action === "broadcasts.delivery.pending") return true;
                if (action === "broadcasts.delivery.claim") {
                  return {
                    claim: {
                      id: randomUUID(),
                      campaignId: randomUUID(),
                      leaseToken: randomUUID(),
                      attempts: 1,
                    },
                  };
                }
                throw new Error("unexpected");
              },
            },
            db: {
              select: () => ({
                from: () => ({
                  where: () => ({
                    limit: async () => {
                      throw new Error("transient_db_connection_lost");
                    },
                  }),
                }),
              }),
            } as unknown as Db,
            ports: platform.ports,
          },
          org,
        ),
        /transient_db_connection_lost/,
      );

      // 9. Fail closed on missing or credentialed publicUrl during send & schedule
      for (const badPublicUrl of [null, "https://user:pass@example.test"]) {
        const badUrlPlatform = createPlatform(connection.db, {
          emailPort,
          publicUrl: badPublicUrl,
        });
        const badUrlCamp = BroadcastCampaignView.parse(
          await badUrlPlatform.runtime.execute(
            "broadcasts.campaign.create",
            {
              name: "Missing URL",
              subject: "No URL",
              bodyMarkdown: "Body",
            },
            ownerPrincipal,
            randomUUID(),
          ),
        );
        await assert.rejects(
          badUrlPlatform.runtime.execute(
            "broadcasts.campaign.send",
            { id: badUrlCamp.id },
            ownerPrincipal,
            randomUUID(),
          ),
          (err: unknown) =>
            err instanceof ActionError &&
            err.code === "CONFLICT" &&
            /Public URL/i.test(err.message),
        );
        await assert.rejects(
          badUrlPlatform.runtime.execute(
            "broadcasts.campaign.schedule",
            {
              id: badUrlCamp.id,
              scheduledAt: new Date(Date.now() + 60_000).toISOString(),
            },
            ownerPrincipal,
            randomUUID(),
          ),
          (err: unknown) =>
            err instanceof ActionError &&
            err.code === "CONFLICT" &&
            /Public URL/i.test(err.message),
        );
      }

      // 10. Transient requeue (pause, send barrier, and lease margin exhausted) preserves queued state & delivers after recovery
      await connection.db.insert(contacts).values({
        organizationId: org,
        id: randomUUID(),
        displayName: "Requeue User",
        email: "requeue@launch.test",
        companyId,
      });
      const requeueCamp = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "Requeue Test",
            subject: "Requeue",
            bodyMarkdown: "Hello requeue",
          },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      const requeueSending = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.send",
          { id: requeueCamp.id },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      assert.equal(requeueSending.queuedCount, 1);

      // 10a. Pause between claim and authorize -> finish("requeue") returns delivery to "queued"
      const claimPause = (await platform.runtime.execute(
        "broadcasts.delivery.claim",
        {},
        serviceWorkerPrincipal,
        randomUUID(),
      )) as { claim: { id: string; campaignId: string; leaseToken: string; attempts: number } | null };
      assert.ok(claimPause.claim);

      const pausedBetween = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.pause",
          { id: requeueCamp.id, expectedVersion: requeueSending.version },
          ownerPrincipal,
          randomUUID(),
        ),
      );
      const authPause = (await platform.runtime.execute(
        "broadcasts.delivery.authorize",
        claimPause.claim,
        serviceWorkerPrincipal,
      )) as { ok: false; outcome: string; code: string };
      assert.equal(authPause.ok, false);
      assert.equal(authPause.outcome, "requeue");
      assert.equal(authPause.code, "campaign_paused");

      await platform.runtime.execute(
        "broadcasts.delivery.finish",
        { ...claimPause.claim, outcome: "requeue", code: authPause.code },
        serviceWorkerPrincipal,
        randomUUID(),
      );
      const afterPauseRequeue = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.get",
          { id: requeueCamp.id },
          ownerPrincipal,
        ),
      );
      assert.equal(afterPauseRequeue.status, "paused");
      assert.equal(afterPauseRequeue.queuedCount, 1);
      assert.equal(afterPauseRequeue.blockedCount, 0);

      // Resume campaign
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: requeueCamp.id, expectedVersion: pausedBetween.version },
        ownerPrincipal,
        randomUUID(),
      );

      // 10b. Send barrier active between claim and authorize -> requeue, and nextWakeAt returns null while barrier active
      const claimBarrier = (await platform.runtime.execute(
        "broadcasts.delivery.claim",
        {},
        serviceWorkerPrincipal,
        randomUUID(),
      )) as { claim: { id: string; campaignId: string; leaseToken: string; attempts: number } | null };
      assert.ok(claimBarrier.claim);

      process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
      resetSendBarrierCacheForTests();
      assert.equal(
        await loop.nextWakeAt!({
          db: connection.db,
          organizationId: org,
          ports: platform.ports,
        }),
        null,
      );
      const authBarrier = (await platform.runtime.execute(
        "broadcasts.delivery.authorize",
        claimBarrier.claim,
        serviceWorkerPrincipal,
      )) as { ok: false; outcome: string; code: string };
      assert.equal(authBarrier.ok, false);
      assert.equal(authBarrier.outcome, "requeue");
      assert.equal(authBarrier.code, "send_barrier_active");
      await platform.runtime.execute(
        "broadcasts.delivery.finish",
        { ...claimBarrier.claim, outcome: "requeue", code: authBarrier.code },
        serviceWorkerPrincipal,
        randomUUID(),
      );
      delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      resetSendBarrierCacheForTests();

      // 10c. Lease margin exhausted between claim and authorize -> requeue, then next worker tick delivers!
      const claimMargin = (await platform.runtime.execute(
        "broadcasts.delivery.claim",
        {},
        serviceWorkerPrincipal,
        randomUUID(),
      )) as { claim: { id: string; campaignId: string; leaseToken: string; attempts: number } | null };
      assert.ok(claimMargin.claim);
      await connection.db
        .update(broadcastDeliveries)
        .set({ leaseExpiresAt: new Date(Date.now() + 5_000) })
        .where(
          and(
            eq(broadcastDeliveries.organizationId, org),
            eq(broadcastDeliveries.id, claimMargin.claim.id),
          ),
        );
      const authMargin = (await platform.runtime.execute(
        "broadcasts.delivery.authorize",
        claimMargin.claim,
        serviceWorkerPrincipal,
      )) as { ok: false; outcome: string; code: string };
      assert.equal(authMargin.ok, false);
      assert.equal(authMargin.outcome, "requeue");
      assert.equal(authMargin.code, "lease_margin_exhausted");
      await platform.runtime.execute(
        "broadcasts.delivery.finish",
        { ...claimMargin.claim, outcome: "requeue", code: authMargin.code },
        serviceWorkerPrincipal,
        randomUUID(),
      );

      // Now run worker -> delivers requeued email with RFC 8058 headers!
      const sentBeforeRequeueDeliver = sentEmails.length;
      assert.equal(
        await loop.runOnce({
          db: connection.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId: org,
          signal: abort.signal,
        }),
        true,
      );
      assert.equal(sentEmails.length, sentBeforeRequeueDeliver + 1);
      assert.equal(sentEmails.at(-1)!.message.to, "requeue@launch.test");
      assert.equal(
        sentEmails.at(-1)!.message.headers?.["List-Unsubscribe-Post"],
        "List-Unsubscribe=One-Click",
      );

      const requeueFinal = BroadcastCampaignView.parse(
        await platform.runtime.execute(
          "broadcasts.campaign.get",
          { id: requeueCamp.id },
          ownerPrincipal,
        ),
      );
      assert.equal(requeueFinal.status, "sent");
      assert.equal(requeueFinal.sentCount, 1);

      // 11. unsubscribeSecretEnv consistency across server plugin & HTTP unsubscribe handler without workspace secret or process.env
      const orgEnvSecret = `bcast-envsec-${randomUUID()}`;
      await seedWorkspace(connection.db, orgEnvSecret, [
        { id: ownerId, role: "owner" },
      ]);
      const envSecretComp = randomUUID();
      await connection.db.insert(companies).values({
        organizationId: orgEnvSecret,
        id: envSecretComp,
        name: "EnvSec Co",
      });
      await connection.db.insert(contacts).values({
        organizationId: orgEnvSecret,
        id: randomUUID(),
        displayName: "Env User",
        email: "envuser@launch.test",
        companyId: envSecretComp,
      });

      const explicitEnvSecret = `v1:${randomBytes(32).toString("base64url")}`;
      const envSecretPlatform = createPlatform(connection.db, {
        emailPort,
        publicUrl: "https://envsec.example.test",
        unsubscribeSecretEnv: explicitEnvSecret,
      });
      const envOwnerPrincipal: Principal = {
        organizationId: orgEnvSecret,
        actor: { kind: "user", id: ownerId },
        permissions: [...rolePermissions.owner],
      };
      await envSecretPlatform.runtime.execute(
        "workspace.app.configure",
        {
          appId: "broadcasts",
          config: { defaultFromEmail: "news@envsec.example.test" },
          secrets: { emailApiKey: "mail-key-envsec" },
        },
        envOwnerPrincipal,
        randomUUID(),
      );
      const envCamp = BroadcastCampaignView.parse(
        await envSecretPlatform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "EnvSec Campaign",
            subject: "EnvSec",
            bodyMarkdown: "Body",
          },
          envOwnerPrincipal,
          randomUUID(),
        ),
      );
      await envSecretPlatform.runtime.execute(
        "broadcasts.campaign.send",
        { id: envCamp.id },
        envOwnerPrincipal,
        randomUUID(),
      );
      const envLoop = envSecretPlatform.workers
        .list()
        .find((l) => l.plugin === "broadcasts" && l.id === "delivery-dispatch")!;
      await envLoop.runOnce({
        db: connection.db,
        runtime: envSecretPlatform.runtime,
        ports: envSecretPlatform.ports,
        organizationId: orgEnvSecret,
        signal: abort.signal,
      });
      const envSentMsg = sentEmails.at(-1)!.message;
      const envUnsubHeader = envSentMsg.headers?.["List-Unsubscribe"] ?? "";
      const envUnsubUrl = envUnsubHeader.slice(1, -1);
      assert.match(envUnsubUrl, /^https:\/\/envsec\.example\.test\/api\/broadcasts\/unsubscribe\?token=/);

      const envUnsubHandler = createBroadcastUnsubscribeHandler(
        { runtime: envSecretPlatform.runtime, db: connection.db },
        { organizationId: orgEnvSecret, secretEnv: explicitEnvSecret },
      );
      const envUnsubRes = await envUnsubHandler(
        new Request(envUnsubUrl, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: "List-Unsubscribe=One-Click",
        }),
      );
      assert.equal(envUnsubRes.status, 200);
      const [envSupRow] = await connection.db
        .select()
        .from(broadcastSuppressions)
        .where(
          and(
            eq(broadcastSuppressions.organizationId, orgEnvSecret),
            eq(broadcastSuppressions.email, "envuser@launch.test"),
          ),
        );
      assert.ok(envSupRow);
      assert.equal(envSupRow.reason, "unsubscribe");

      // 12. Review regressions (B1, H2, L6, M1, M3/L7, M4, L5)
      const reviewOrg = `bcast-review-${randomUUID()}`;
      const rOwner = `r-owner-${randomUUID()}`;
      const rEditor = `r-editor-${randomUUID()}`;
      const rEditor2 = `r-editor2-${randomUUID()}`;
      await seedWorkspace(connection.db, reviewOrg, [
        { id: rOwner, role: "owner" },
        { id: rEditor, role: "editor" },
        { id: rEditor2, role: "editor" },
      ]);
      const rCompany = randomUUID();
      await connection.db.insert(companies).values({
        organizationId: reviewOrg,
        id: rCompany,
        name: "Relay Co",
      });
      const rContactLive = randomUUID();
      const rContactDelete = randomUUID();
      const rContactKeep = randomUUID();
      await connection.db.insert(contacts).values([
        {
          organizationId: reviewOrg,
          id: rContactLive,
          displayName: "Live Contact",
          email: "live-relay@example.test",
          companyId: rCompany,
          attributes: { emailOptIn: true },
        },
        {
          organizationId: reviewOrg,
          id: rContactDelete,
          displayName: "Delete Contact",
          email: "delete-relay@example.test",
          companyId: rCompany,
          attributes: { emailOptIn: true },
        },
        {
          organizationId: reviewOrg,
          id: rContactKeep,
          displayName: "Keep Contact",
          email: "keep-relay@example.test",
          companyId: rCompany,
          attributes: {},
        },
      ]);

      let adapterBehavior: "send" | "throw" | "reject" = "send";
      const relayPort: EmailOutbound = {
        provider: "relay-mock",
        async send({ message }) {
          if (adapterBehavior === "throw") {
            throw Object.assign(new Error("transient timeout"), {
              code: "provider_timeout",
            });
          }
          if (adapterBehavior === "reject") {
            return { status: "rejected", code: "bad_recipient" };
          }
          sentEmails.push({ message, observedStatus: "sending" });
          return {
            status: "sent",
            providerMessageId: `<relay-${randomUUID()}@mock.test>`,
            internetMessageId: null,
            providerThreadId: null,
          };
        },
      };
      const relayPlatform = createPlatform(connection.db, {
        emailPort: relayPort,
        publicUrl: "https://relay.example.test",
      });
      const rOwnerP: Principal = {
        organizationId: reviewOrg,
        actor: { kind: "user", id: rOwner },
        permissions: [...rolePermissions.owner],
      };
      const rEditorP: Principal = {
        organizationId: reviewOrg,
        actor: { kind: "user", id: rEditor },
        permissions: [...rolePermissions.editor],
      };
      const rEditor2P: Principal = {
        organizationId: reviewOrg,
        actor: { kind: "user", id: rEditor2 },
        permissions: [...rolePermissions.editor],
      };
      const rAgentP: Principal = {
        organizationId: reviewOrg,
        actor: { kind: "agent", id: "agent-relay" },
        permissions: [...rolePermissions.owner],
        autonomyPolicy: {
          read: "auto",
          internal_write: "auto",
          external_effect: "auto",
          admin: "deny",
          actionOverrides: {},
        },
      };
      const rWorkerP: Principal = {
        organizationId: reviewOrg,
        actor: { kind: "service", id: BROADCASTS_EMAIL_WORKER },
        permissions: ["broadcasts:mail"],
      };
      const rLoop = relayPlatform.workers
        .list()
        .find((l) => l.plugin === "broadcasts" && l.id === "delivery-dispatch")!;

      await relayPlatform.runtime.execute(
        "workspace.app.configure",
        {
          appId: "broadcasts",
          config: { defaultFromEmail: "news@relay.example.test" },
          secrets: {
            emailApiKey: "mail-key-relay",
            unsubscribeSigningSecret: "ws-secret-relay-0123456789abcdef",
          },
        },
        rOwnerP,
        randomUUID(),
      );

      // B1: update locked strictly to "draft" (scheduled campaign cannot be edited)
      const b1Camp = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "B1 Draft",
            subject: "B1 Subject",
            bodyMarkdown: "Original body",
          },
          rEditorP,
          randomUUID(),
        ),
      );
      const b1Sched = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.schedule",
          {
            id: b1Camp.id,
            scheduledAt: new Date(Date.now() + 300_000).toISOString(),
            expectedVersion: b1Camp.version,
          },
          rEditor2P,
          randomUUID(),
        ),
      );
      await assert.rejects(
        relayPlatform.runtime.execute(
          "broadcasts.campaign.update",
          { id: b1Sched.id, subject: "Sneaky edit" },
          rEditorP,
          randomUUID(),
        ),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "CONFLICT" &&
          /Only draft campaigns can be edited/i.test(err.message),
      );

      // M3 + L7: createdBy stays rEditor while sentBy is rEditor2; downgrading rEditor does NOT block rEditor2's send!
      const [b1DbRow] = await connection.db
        .select()
        .from(broadcastCampaigns)
        .where(
          and(
            eq(broadcastCampaigns.organizationId, reviewOrg),
            eq(broadcastCampaigns.id, b1Sched.id),
          ),
        );
      assert.equal(b1DbRow?.createdByActorId, rEditor);
      assert.equal(b1DbRow?.sentByActorId, rEditor2);

      // Downgrade original creator rEditor -> viewer; promote scheduled campaign as rEditor2
      await connection.db.execute(
        sql`update memberships set role = 'viewer' where organization_id = ${reviewOrg} and user_id = ${rEditor}`,
      );
      await connection.db
        .update(broadcastCampaigns)
        .set({ scheduledAt: new Date(Date.now() - 1000) })
        .where(
          and(
            eq(broadcastCampaigns.organizationId, reviewOrg),
            eq(broadcastCampaigns.id, b1Sched.id),
          ),
        );

      // Run claim -> promotes scheduled campaign & snapshots all 3 contacts, claiming the first one
      const promotedClaim = (await relayPlatform.runtime.execute(
        "broadcasts.delivery.claim",
        {},
        rWorkerP,
        randomUUID(),
      )) as {
        claim: {
          id: string;
          campaignId: string;
          leaseToken: string;
          attempts: number;
        } | null;
      };
      assert.ok(promotedClaim.claim);
      // Finish the first claimed delivery cleanly so we test opt-out/delete on the remaining queued rows
      await relayPlatform.runtime.execute(
        "broadcasts.delivery.finish",
        { ...promotedClaim.claim, outcome: "requeue", code: "requeue_for_test" },
        rWorkerP,
        randomUUID(),
      );

      // M3: Deleting contact in Postgres succeeds cleanly with ON DELETE SET NULL ("contact_id")!
      await connection.db
        .delete(contacts)
        .where(
          and(
            eq(contacts.organizationId, reviewOrg),
            eq(contacts.id, rContactDelete),
          ),
        );
      const [delivAfterContactDelete] = await connection.db
        .select()
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.campaignId, b1Sched.id),
            eq(broadcastDeliveries.email, "delete-relay@example.test"),
          ),
        );
      assert.ok(delivAfterContactDelete);
      assert.equal(delivAfterContactDelete.contactId, null);
      assert.equal(delivAfterContactDelete.organizationId, reviewOrg);

      // M1: Opt-out rContactLive in live contacts AFTER snapshot & BEFORE worker sends
      await connection.db
        .update(contacts)
        .set({ attributes: { emailOptIn: true, emailOptOut: true } })
        .where(
          and(
            eq(contacts.organizationId, reviewOrg),
            eq(contacts.id, rContactLive),
          ),
        );

      // Drain b1Sched with worker loop: live-relay is suppressed (M1), keep-relay & delete-relay (contactId null) deliver via rEditor2's grants (L7)!
      while (
        await rLoop.runOnce({
          db: connection.db,
          runtime: relayPlatform.runtime,
          ports: relayPlatform.ports,
          organizationId: reviewOrg,
          signal: abort.signal,
        })
      ) {
        // drain
      }

      const [delivLiveOptOut] = await connection.db
        .select()
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.campaignId, b1Sched.id),
            eq(broadcastDeliveries.email, "live-relay@example.test"),
          ),
        );
      assert.equal(delivLiveOptOut?.status, "suppressed");
      assert.equal(delivLiveOptOut?.errorCode, "contact_opted_out");

      const b1AfterDrain = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.get",
          { id: b1Sched.id },
          rOwnerP,
        ),
      );
      assert.equal(b1AfterDrain.status, "sent");
      assert.equal(b1AfterDrain.sentCount, 2);
      assert.equal(b1AfterDrain.suppressedCount, 1);

      // M4: Transient retry backoff up to 3 attempts (1st throw -> queued +30s, 2nd throw -> queued +60s, 3rd throw -> terminal failed)
      const retryContactId = randomUUID();
      await connection.db.insert(contacts).values({
        organizationId: reviewOrg,
        id: retryContactId,
        displayName: "Retry Contact",
        email: "retry-relay@example.test",
        companyId: rCompany,
        attributes: { emailOptIn: true },
      });
      const m4Camp = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "M4 Retry",
            subject: "Retry test",
            bodyMarkdown: "Body",
            audienceFilter: { requireEmailOptIn: true },
          },
          rOwnerP,
          randomUUID(),
        ),
      );
      await relayPlatform.runtime.execute(
        "broadcasts.campaign.send",
        { id: m4Camp.id },
        rOwnerP,
        randomUUID(),
      );

      adapterBehavior = "throw";
      // Attempt 1 -> queued with nextAttemptAt ~ +30s
      await rLoop.runOnce({
        db: connection.db,
        runtime: relayPlatform.runtime,
        ports: relayPlatform.ports,
        organizationId: reviewOrg,
        signal: abort.signal,
      });
      const [afterAtt1] = await connection.db
        .select()
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.campaignId, m4Camp.id),
          ),
        );
      assert.equal(afterAtt1?.status, "queued");
      assert.equal(afterAtt1?.attempts, 1);
      assert.ok(afterAtt1?.nextAttemptAt && afterAtt1.nextAttemptAt.getTime() > Date.now() + 15_000);

      // nextWakeAt sees future nextAttemptAt for delayed retry
      const wakeRetry1 = await rLoop.nextWakeAt!({
        db: connection.db,
        organizationId: reviewOrg,
        ports: relayPlatform.ports,
      });
      assert.ok(wakeRetry1 && wakeRetry1.getTime() > Date.now() + 15_000);

      // Backdate nextAttemptAt -> Attempt 2 throws -> queued with nextAttemptAt ~ +60s
      await connection.db
        .update(broadcastDeliveries)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.id, afterAtt1!.id),
          ),
        );
      await rLoop.runOnce({
        db: connection.db,
        runtime: relayPlatform.runtime,
        ports: relayPlatform.ports,
        organizationId: reviewOrg,
        signal: abort.signal,
      });
      const [afterAtt2] = await connection.db
        .select()
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.id, afterAtt1!.id),
          ),
        );
      assert.equal(afterAtt2?.status, "queued");
      assert.equal(afterAtt2?.attempts, 2);
      assert.ok(afterAtt2?.nextAttemptAt && afterAtt2.nextAttemptAt.getTime() > Date.now() + 45_000);

      // Backdate nextAttemptAt -> Attempt 3 throws -> terminal "failed", campaign "sent"
      await connection.db
        .update(broadcastDeliveries)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.id, afterAtt1!.id),
          ),
        );
      await rLoop.runOnce({
        db: connection.db,
        runtime: relayPlatform.runtime,
        ports: relayPlatform.ports,
        organizationId: reviewOrg,
        signal: abort.signal,
      });
      const [afterAtt3] = await connection.db
        .select()
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.id, afterAtt1!.id),
          ),
        );
      assert.equal(afterAtt3?.status, "failed");
      assert.equal(afterAtt3?.attempts, 3);
      assert.equal(afterAtt3?.nextAttemptAt, null);
      const m4CampFinal = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.get",
          { id: m4Camp.id },
          rOwnerP,
        ),
      );
      assert.equal(m4CampFinal.status, "sent");
      assert.equal(m4CampFinal.failedCount, 1);

      // M4b: Transient failure on attempt 1, then adapter succeeds on attempt 2 -> status "sent"
      const m4bCamp = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "M4 Retry Succeeds",
            subject: "Retry success test",
            bodyMarkdown: "Body",
            audienceFilter: { requireEmailOptIn: true },
          },
          rOwnerP,
          randomUUID(),
        ),
      );
      await relayPlatform.runtime.execute(
        "broadcasts.campaign.send",
        { id: m4bCamp.id },
        rOwnerP,
        randomUUID(),
      );
      adapterBehavior = "throw";
      await rLoop.runOnce({
        db: connection.db,
        runtime: relayPlatform.runtime,
        ports: relayPlatform.ports,
        organizationId: reviewOrg,
        signal: abort.signal,
      });
      await connection.db
        .update(broadcastDeliveries)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.campaignId, m4bCamp.id),
          ),
        );
      adapterBehavior = "send";
      await rLoop.runOnce({
        db: connection.db,
        runtime: relayPlatform.runtime,
        ports: relayPlatform.ports,
        organizationId: reviewOrg,
        signal: abort.signal,
      });
      const m4bCampFinal = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.get",
          { id: m4bCamp.id },
          rOwnerP,
        ),
      );
      assert.equal(m4bCampFinal.status, "sent");
      assert.equal(m4bCampFinal.sentCount, 1);
      assert.equal(m4bCampFinal.failedCount, 0);

      // M4: 4xx rejected goes terminal on attempt 1 without retry
      adapterBehavior = "reject";
      const rejectCamp = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "M4 Reject",
            subject: "Reject test",
            bodyMarkdown: "Body",
            audienceFilter: { requireEmailOptIn: true },
          },
          rOwnerP,
          randomUUID(),
        ),
      );
      await relayPlatform.runtime.execute(
        "broadcasts.campaign.send",
        { id: rejectCamp.id },
        rOwnerP,
        randomUUID(),
      );
      await rLoop.runOnce({
        db: connection.db,
        runtime: relayPlatform.runtime,
        ports: relayPlatform.ports,
        organizationId: reviewOrg,
        signal: abort.signal,
      });
      const rejectCampAfter = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.get",
          { id: rejectCamp.id },
          rOwnerP,
        ),
      );
      assert.equal(rejectCampAfter.status, "sent");
      assert.equal(rejectCampAfter.rejectedCount, 1);

      // H2 + L6: suppression.remove requires agent approval; non-existent remove emits NO event; precedence preserves complaint/hard_bounce; added event is { id, reason } only
      const observedEvents: Array<{ type: string; payload: unknown }> = [];
      const unsubAdded = relayPlatform.bus.subscribe(
        "broadcasts.suppression.added",
        async (event) => {
          observedEvents.push({ type: event.type, payload: event.payload });
        },
      );
      const unsubRemoved = relayPlatform.bus.subscribe(
        "broadcasts.suppression.removed",
        async (event) => {
          observedEvents.push({ type: event.type, payload: event.payload });
        },
      );

      const compSup = BroadcastSuppressionView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.suppression.add",
          {
            email: "precedence@example.test",
            reason: "complaint",
            source: "isp_feedback",
          },
          rOwnerP,
          randomUUID(),
        ),
      );
      assert.equal(compSup.reason, "complaint");

      // Attempt lower-precedence manual & unsubscribe updates -> complaint MUST remain preserved!
      const afterManual = BroadcastSuppressionView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.suppression.add",
          {
            email: "precedence@example.test",
            reason: "manual",
            source: "manual_override",
          },
          rOwnerP,
          randomUUID(),
        ),
      );
      assert.equal(afterManual.reason, "complaint");

      const agentRemoveIntercept = PendingApprovalOutcome.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.suppression.remove",
          { email: "precedence@example.test" },
          rAgentP,
          randomUUID(),
        ),
      );
      assert.equal(agentRemoveIntercept.status, "pending_approval");

      // Removing non-existent email emits NO broadcasts.suppression.removed event
      const removeMissing = (await relayPlatform.runtime.execute(
        "broadcasts.suppression.remove",
        { email: "never-existed@example.test" },
        rOwnerP,
        randomUUID(),
      )) as { removed: boolean };
      assert.equal(removeMissing.removed, false);

      assert.equal(
        observedEvents.filter((e) => e.type === "broadcasts.suppression.removed").length,
        0,
      );
      const addedEvts = observedEvents.filter(
        (e) => e.type === "broadcasts.suppression.added",
      );
      assert.ok(addedEvts.length >= 1);
      for (const evt of addedEvts) {
        const keys = Object.keys(evt.payload as Record<string, unknown>).sort();
        assert.deepEqual(keys, ["id", "reason"]);
      }
      unsubAdded.unsubscribe();
      unsubRemoved.unsubscribe();

      // M3: Deleting broadcast_campaigns succeeds with ON DELETE SET NULL ("campaign_id") on broadcast_suppressions!
      const fkUnsubToken = await signCampaignUnsubscribeToken(
        connection.db,
        {
          organizationId: reviewOrg,
          email: "fk-camp@example.test",
          campaignId: rejectCamp.id,
        },
      );
      await relayPlatform.runtime.execute(
        "broadcasts.suppression.unsubscribePublic",
        { token: fkUnsubToken },
        {
          organizationId: reviewOrg,
          actor: { kind: "service", id: BROADCASTS_UNSUBSCRIBE_SERVICE },
          permissions: ["broadcasts:mail"],
        },
        randomUUID(),
      );
      await connection.db
        .delete(broadcastCampaigns)
        .where(
          and(
            eq(broadcastCampaigns.organizationId, reviewOrg),
            eq(broadcastCampaigns.id, rejectCamp.id),
          ),
        );
      const [supAfterCampDelete] = await connection.db
        .select()
        .from(broadcastSuppressions)
        .where(
          and(
            eq(broadcastSuppressions.organizationId, reviewOrg),
            eq(broadcastSuppressions.email, "fk-camp@example.test"),
          ),
        );
      assert.ok(supAfterCampDelete);
      assert.equal(supAfterCampDelete.campaignId, null);
      assert.equal(supAfterCampDelete.organizationId, reviewOrg);

      // L2 Postgres integration: 180-char email address succeeds via POST /api/broadcasts/unsubscribe (hashed idempotencyKey <= 200 chars)
      const longEmail180Pg = `${"x".repeat(64)}@${"y".repeat(50)}.${"z".repeat(51)}.example.test`;
      assert.equal(longEmail180Pg.length, 180);
      const longTokenPg = await signCampaignUnsubscribeToken(
        connection.db,
        {
          organizationId: reviewOrg,
          email: longEmail180Pg,
          campaignId: m4bCamp.id,
        },
      );
      const relayUnsubHandler = createBroadcastUnsubscribeHandler(
        { runtime: relayPlatform.runtime, db: connection.db },
        { organizationId: reviewOrg },
      );
      const longPostPg = await relayUnsubHandler(
        new Request(
          `https://relay.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent(longTokenPg)}`,
          {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: "List-Unsubscribe=One-Click",
          },
        ),
      );
      assert.equal(longPostPg.status, 200);
      const [longSupPg] = await connection.db
        .select()
        .from(broadcastSuppressions)
        .where(
          and(
            eq(broadcastSuppressions.organizationId, reviewOrg),
            eq(broadcastSuppressions.email, longEmail180Pg),
          ),
        );
      assert.ok(longSupPg);
      assert.equal(longSupPg.reason, "unsubscribe");

      // L5: nextBroadcastsWakeAt returns null immediately when broadcasts app is disabled
      const disabledCheckCamp = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "L5 Disabled",
            subject: "L5",
            bodyMarkdown: "Body",
          },
          rOwnerP,
          randomUUID(),
        ),
      );
      await relayPlatform.runtime.execute(
        "broadcasts.campaign.schedule",
        {
          id: disabledCheckCamp.id,
          scheduledAt: new Date(Date.now() + 60_000).toISOString(),
        },
        rOwnerP,
        randomUUID(),
      );
      assert.ok(
        await rLoop.nextWakeAt!({
          db: connection.db,
          organizationId: reviewOrg,
          ports: relayPlatform.ports,
        }),
      );
      await setWorkspaceAppEnabled(connection.db, reviewOrg, "broadcasts", false);
      assert.equal(
        await rLoop.nextWakeAt!({
          db: connection.db,
          organizationId: reviewOrg,
          ports: relayPlatform.ports,
        }),
        null,
      );
    } finally {
      if (prevBarrier === undefined)
        delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      else process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier;
      if (prevUnsubEnv === undefined)
        delete process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];
      else process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"] = prevUnsubEnv;
      resetSendBarrierCacheForTests();
    }
  },
);
