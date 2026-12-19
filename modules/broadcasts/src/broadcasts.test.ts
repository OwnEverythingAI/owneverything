import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AutomationApprovalPort,
  BroadcastAudiencePreviewView,
  BroadcastCampaignPage,
  BroadcastCampaignView,
  BroadcastDeliveryPage,
  BroadcastSenderView,
  BroadcastSuppressionPage,
  BroadcastSuppressionView,
  ContactSearchPage,
  EmailBulkPort,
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
  PreClaimDispatchError,
  WorkerLoopRegistry,
  clearRecipientMxCache,
  companies,
  contacts,
  coreSchema,
  createDb,
  dispatchBulkEmail,
  emailDispatches,
  emailSenders,
  migrateCore,
  personalMcpTokens,
  personalTokenHash,
  resetSendBarrierCacheForTests,
  resolveAppEncryptionKey,
  sealAppSecrets,
  setWorkspaceAppEnabled,
  signUnsubscribeToken,
  withDnsResolver,
  workspaceReplayedSuppressions,
  type Db,
  type DnsResolver,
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
  computeCampaignAudienceDefinitionHash,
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
    "broadcasts:ingest",
  ]) {
    assert.ok(manifest.permissions.includes(perm), `Missing ${perm}`);
  }
  for (const action of [
    "broadcasts.sender.register",
    "broadcasts.sender.verifyDns",
    "broadcasts.sender.update",
    "broadcasts.sender.list",
    "broadcasts.audience.create",
    "broadcasts.audience.update",
    "broadcasts.audience.list",
    "broadcasts.audience.preview",
    "broadcasts.consent.record",
    "broadcasts.consent.revoke",
    "broadcasts.consent.list",
    "broadcasts.consent.syncCapture",
    "broadcasts.suppression.syncWorkspace",
    "broadcasts.campaign.list",
    "broadcasts.campaign.get",
    "broadcasts.campaign.create",
    "broadcasts.campaign.update",
    "broadcasts.campaign.previewAudience",
    "broadcasts.campaign.prepareAudience",
    "broadcasts.campaign.saveAudienceSnapshot",
    "broadcasts.campaign.schedule",
    "broadcasts.campaign.send",
    "broadcasts.campaign.pause",
    "broadcasts.campaign.resume",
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
    "broadcasts.delivery.claimBatch",
    "broadcasts.delivery.finishBatch",
    "broadcasts.webhook.ingest",
    "broadcasts.webhook.list",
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
    "configuration:publish",
    "email:manage",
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

const offlineBroadcastDns: DnsResolver = {
  async resolveTxt(hostname: string) {
    if (hostname.includes("._domainkey.")) {
      return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
    }
    if (hostname.startsWith("_dmarc.")) {
      return [["v=DMARC1; p=reject; rua=mailto:dmarc@example.test"]];
    }
    return [["v=spf1 include:_spf.example.test -all"]];
  },
  async resolveMx() {
    return [{ exchange: "mx1.example.test", priority: 10 }];
  },
};

async function registerVerifiedBroadcastSender(
  runtime: ActionRuntime,
  ownerPrincipal: Principal,
  fromAddress: string,
  senderKey = "broadcasts:default",
) {
  const registered = (await runtime.execute(
    "workspace.email.sender.register",
    {
      senderKey,
      module: "broadcasts",
      fromAddress,
      mailLane: "broadcast_bulk",
      providerKind: "custom",
      transport: "email.bulk",
    },
    ownerPrincipal,
    randomUUID(),
  )) as { id: string };
  await withDnsResolver(offlineBroadcastDns, () =>
    runtime.execute(
      "workspace.email.sender.verifyDns",
      { id: registered.id },
      ownerPrincipal,
      randomUUID(),
    ),
  );
  return registered;
}

function createPlatform(
  db: Db,
  options: {
    emailPort?: EmailOutbound;
    publicUrl?: string | null;
    unsubscribeSecretEnv?: string;
    withCrmSearch?: boolean;
    automationStanding?: {
      standing: (
        tx: unknown,
        input: { organizationId: string; automationId: string; retryKey: string },
      ) => Promise<{ ok: true; responsibleMemberId: string; permissions: readonly string[] }>;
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

  if (options.emailPort || options.automationStanding) {
    plugins.register({
      name: "test-adapters",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      provides: [
        ...(options.emailPort ? [EmailBulkPort.key] : []),
        ...(options.automationStanding ? [AutomationApprovalPort.key] : []),
      ],
    });
    if (options.emailPort) {
      const outbound = options.emailPort;
      ports.provide("test-adapters", EmailBulkPort, {
        provider: outbound.provider,
        async sendBatch({ credentials, message, signal }) {
          const results = [];
          for (const recipient of message.recipients) {
            const single = await outbound.send({
              credentials,
              message: {
                from: message.from,
                ...(message.fromName !== undefined
                  ? { fromName: message.fromName }
                  : {}),
                to: recipient.to,
                ...(message.replyTo !== undefined
                  ? { replyTo: message.replyTo }
                  : {}),
                subject: message.subject,
                text: recipient.text ?? message.text,
                ...(recipient.html ?? message.html
                  ? { html: recipient.html ?? message.html }
                  : {}),
                ...(recipient.headers ? { headers: recipient.headers } : {}),
                inReplyTo: null,
                references: [],
                replyToProviderMessageId: null,
                idempotencyKey: recipient.idempotencyKey,
              },
              ...(signal ? { signal } : {}),
            });
            if (single.status === "sent") {
              results.push({
                to: recipient.to,
                idempotencyKey: recipient.idempotencyKey,
                status: "accepted" as const,
                providerMessageId: single.providerMessageId,
                internetMessageId: single.internetMessageId,
              });
            } else {
              results.push({
                to: recipient.to,
                idempotencyKey: recipient.idempotencyKey,
                status: "rejected" as const,
                code: single.code,
              });
            }
          }
          return { results };
        },
      });
    }
    if (options.automationStanding) {
      ports.provide(
        "test-adapters",
        AutomationApprovalPort,
        options.automationStanding,
      );
    }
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

  if (options.withCrmSearch) {
    plugins.register({
      name: "crm",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      permissions: ["customer:read", "person:read"],
      actions: ["crm.contact.search"],
    });
    actions.register("crm", {
      name: "crm.contact.search",
      description: "Test CRM contact search",
      permission: "person:read",
      mutation: false,
      input: z
        .object({
          query: z.string().optional(),
          limit: z.number().int().positive().max(200).optional(),
          after: z.string().optional(),
        })
        .passthrough(),
      output: ContactSearchPage,
      handler: async (_rawInput, ctx) => {
        const rows = await ctx.tx
          .select()
          .from(contacts)
          .where(eq(contacts.organizationId, ctx.organizationId))
          .orderBy(asc(contacts.id));
        return ContactSearchPage.parse({
          rows: rows.map((r) => ({
            id: r.id,
            companyId: r.companyId,
            displayName: r.displayName,
            email: r.email,
            companyName: null,
            attributes: {},
            customAttributes: Object.fromEntries(
              Object.entries(r.attributes ?? {}).filter(([k]) =>
                /^[a-z][a-z0-9_]*$/.test(k),
              ),
            ),
            title: null,
            additionalEmails: [],
            phones: [],
            mergedIntoId: null,
            version: r.version,
          })),
          nextCursor: null,
        });
      },
    });
  }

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
  async () => withDnsResolver(offlineBroadcastDns, async () => {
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
          config: {
            defaultFromEmail: "news@mail.example.test",
            defaultFromName: "Launch Team",
          },
          secrets: { emailApiKey: "mail-key-123" },
        },
        ownerPrincipal,
        randomUUID(),
      );
      await registerVerifiedBroadcastSender(
        platform.runtime,
        ownerPrincipal,
        "news@mail.example.test",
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
      assert.equal(sentEmails[0]!.message.fromName, "Launch Team");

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
      await registerVerifiedBroadcastSender(
        envSecretPlatform.runtime,
        envOwnerPrincipal,
        "news@envsec.example.test",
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
      await registerVerifiedBroadcastSender(
        relayPlatform.runtime,
        rOwnerP,
        "news@relay.example.test",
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

      // M4: Provider exception during sendBatch -> dispatchBulkEmail settles email_dispatches as "uncertain"
      // and broadcasts finishes terminal "failed" ("ambiguous_provider_timeout") with ZERO automatic re-send.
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
            name: "M4 Uncertain No Auto Retry",
            subject: "Uncertain test",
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
      await rLoop.runOnce({
        db: connection.db,
        runtime: relayPlatform.runtime,
        ports: relayPlatform.ports,
        organizationId: reviewOrg,
        signal: abort.signal,
      });
      const [afterUncertain] = await connection.db
        .select()
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.campaignId, m4Camp.id),
          ),
        );
      assert.equal(afterUncertain?.status, "failed");
      assert.equal(afterUncertain?.attempts, 1);
      assert.equal(afterUncertain?.errorCode, "ambiguous_provider_timeout");
      assert.equal(afterUncertain?.nextAttemptAt, null);
      const [uncertainDispatch] = await connection.db
        .select({
          status: emailDispatches.status,
          errorCode: emailDispatches.errorCode,
        })
        .from(emailDispatches)
        .where(
          and(
            eq(emailDispatches.organizationId, reviewOrg),
            eq(emailDispatches.sourceModule, "broadcasts"),
            eq(emailDispatches.sourceRecordId, m4Camp.id),
          ),
        );
      assert.equal(uncertainDispatch?.status, "uncertain");
      assert.equal(uncertainDispatch?.errorCode, "provider_timeout");
      const m4CampFinal = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.get",
          { id: m4Camp.id },
          rOwnerP,
        ),
      );
      assert.equal(m4CampFinal.status, "sent");
      assert.equal(m4CampFinal.failedCount, 1);

      // M4b: Transient pre-provider failure backoff (attempt 1 -> queued +30s, attempt 2 -> queued +60s, attempt 3 -> terminal failed)
      const m4BackoffCamp = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "M4 Retry Backoff",
            subject: "Retry backoff test",
            bodyMarkdown: "Body",
            audienceFilter: { requireEmailOptIn: true },
          },
          rOwnerP,
          randomUUID(),
        ),
      );
      await relayPlatform.runtime.execute(
        "broadcasts.campaign.send",
        { id: m4BackoffCamp.id },
        rOwnerP,
        randomUUID(),
      );
      const claimAtt1 = (await relayPlatform.runtime.execute(
        "broadcasts.delivery.claim",
        {},
        rWorkerP,
        randomUUID(),
      )) as { claim: { id: string; campaignId: string; leaseToken: string; attempts: number } };
      assert.ok(claimAtt1.claim);
      await relayPlatform.runtime.execute(
        "broadcasts.delivery.finish",
        { ...claimAtt1.claim, outcome: "failed", code: "transient_db_error" },
        rWorkerP,
        randomUUID(),
      );
      const [afterAtt1] = await connection.db
        .select()
        .from(broadcastDeliveries)
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.id, claimAtt1.claim.id),
          ),
        );
      assert.equal(afterAtt1?.status, "queued");
      assert.equal(afterAtt1?.attempts, 1);
      assert.ok(afterAtt1?.nextAttemptAt && afterAtt1.nextAttemptAt.getTime() > Date.now() + 15_000);
      const wakeRetry1 = await rLoop.nextWakeAt!({
        db: connection.db,
        organizationId: reviewOrg,
        ports: relayPlatform.ports,
      });
      assert.ok(wakeRetry1 && wakeRetry1.getTime() > Date.now() + 15_000);

      await connection.db
        .update(broadcastDeliveries)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.id, afterAtt1!.id),
          ),
        );
      const claimAtt2 = (await relayPlatform.runtime.execute(
        "broadcasts.delivery.claim",
        {},
        rWorkerP,
        randomUUID(),
      )) as { claim: { id: string; campaignId: string; leaseToken: string; attempts: number } };
      await relayPlatform.runtime.execute(
        "broadcasts.delivery.finish",
        { ...claimAtt2.claim, outcome: "failed", code: "transient_db_error" },
        rWorkerP,
        randomUUID(),
      );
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

      await connection.db
        .update(broadcastDeliveries)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) })
        .where(
          and(
            eq(broadcastDeliveries.organizationId, reviewOrg),
            eq(broadcastDeliveries.id, afterAtt1!.id),
          ),
        );
      const claimAtt3 = (await relayPlatform.runtime.execute(
        "broadcasts.delivery.claim",
        {},
        rWorkerP,
        randomUUID(),
      )) as { claim: { id: string; campaignId: string; leaseToken: string; attempts: number } };
      await relayPlatform.runtime.execute(
        "broadcasts.delivery.finish",
        { ...claimAtt3.claim, outcome: "failed", code: "transient_db_error" },
        rWorkerP,
        randomUUID(),
      );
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

      // Recovery on attempt 2 via adapter send
      const m4RecoverCamp = BroadcastCampaignView.parse(
        await relayPlatform.runtime.execute(
          "broadcasts.campaign.create",
          {
            name: "M4 Recover Send",
            subject: "Recover test",
            bodyMarkdown: "Body",
            audienceFilter: { requireEmailOptIn: true },
          },
          rOwnerP,
          randomUUID(),
        ),
      );
      await relayPlatform.runtime.execute(
        "broadcasts.campaign.send",
        { id: m4RecoverCamp.id },
        rOwnerP,
        randomUUID(),
      );
      const claimRec1 = (await relayPlatform.runtime.execute(
        "broadcasts.delivery.claim",
        {},
        rWorkerP,
        randomUUID(),
      )) as { claim: { id: string; campaignId: string; leaseToken: string; attempts: number } };
      await relayPlatform.runtime.execute(
        "broadcasts.delivery.finish",
        { ...claimRec1.claim, outcome: "requeue", code: "pre_claim_error" },
        rWorkerP,
        randomUUID(),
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
          { id: m4RecoverCamp.id },
          rOwnerP,
        ),
      );
      assert.equal(m4bCampFinal.status, "sent");
      assert.equal(m4bCampFinal.sentCount, 1);
      assert.equal(m4bCampFinal.failedCount, 0);
      const m4bCamp = m4RecoverCamp;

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
  }),
);

test(
  "broadcasts.campaign.send/schedule enforce externalSend, bindApprovalInput, approvalPreview, Personal AI / Four-Eyes / Automation approver attribution, and unregistered sender fail-closed",
  { skip },
  async () => {
    const org = `bcast-grow1-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const secondOwnerId = `owner2-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [
      { id: ownerId, role: "owner" },
      { id: secondOwnerId, role: "owner" },
    ]);
    const compId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: compId,
      name: "Broadcast Safety Co",
    });
    await connection.db.insert(contacts).values({
      organizationId: org,
      id: randomUUID(),
      displayName: "Subscriber One",
      email: "sub1@launch.test",
      companyId: compId,
    });

    let sentCount = 0;
    const emailPort: EmailOutbound = {
      provider: "custom",
      async send() {
        sentCount += 1;
        return {
          status: "sent",
          providerMessageId: `<bcast-safety-${randomUUID()}@mock.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    const platform = createPlatform(connection.db, {
      emailPort,
      publicUrl: "https://safety.example.test",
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
    for (const actionName of [
      "broadcasts.campaign.send",
      "broadcasts.campaign.schedule",
    ]) {
      const action = platform.actions.get(actionName);
      assert.equal(action?.externalSend, true);
      assert.equal(action?.alwaysRequireAgentApproval, true);
      assert.equal(typeof action?.bindApprovalInput, "function");
      assert.equal(typeof action?.approvalPreview, "function");
      assert.equal(typeof action?.approvalPolicyFacts, "function");
    }

    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    const secondOwnerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: secondOwnerId },
      permissions: [...rolePermissions.owner],
    };
    const personalAiTokenId = randomUUID();
    await connection.db.insert(personalMcpTokens).values({
      organizationId: org,
      id: personalAiTokenId,
      userId: ownerId,
      name: "Broadcast AI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });
    const personalAiP: Principal = {
      organizationId: org,
      actor: {
        kind: "user",
        id: ownerId,
        personalAi: {
          tokenId: personalAiTokenId,
          name: "Broadcast AI",
          authMethod: "token",
        },
      },
      permissions: [...rolePermissions.owner],
    };
    const automationP: Principal = {
      organizationId: org,
      actor: {
        kind: "user",
        id: ownerId,
        automation: {
          id: "auto:bcast-weekly",
          revisionId: randomUUID(),
        },
      },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "news@mail.safety.test" },
        secrets: {
          emailApiKey: "mail-key-safety",
          unsubscribeSigningSecret: `v1:${randomBytes(32).toString("base64url")}`,
        },
      },
      ownerP,
      randomUUID(),
    );

    // 0. Unregistered broadcast_bulk sender fails fast on send & schedule with CONFLICT (campaign stays draft)
    const campUnreg = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Unregistered Sender Camp",
          subject: "No Sender",
          bodyMarkdown: "Should block before sending",
        },
        ownerP,
        randomUUID(),
      ),
    );
    for (const [act, inp] of [
      ["broadcasts.campaign.send", { id: campUnreg.id }],
      [
        "broadcasts.campaign.schedule",
        {
          id: campUnreg.id,
          scheduledAt: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
    ] as const) {
      await assert.rejects(
        () => platform.runtime.execute(act, inp, ownerP, randomUUID()),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "CONFLICT" &&
          /Register and DNS-verify sender/.test(err.message),
      );
    }
    const unregStillDraft = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: campUnreg.id },
        ownerP,
      ),
    );
    assert.equal(unregStillDraft.status, "draft");

    // Register & DNS-verify sender for the remaining approval & dispatch safety checks.
    await registerVerifiedBroadcastSender(
      platform.runtime,
      ownerP,
      "news@mail.safety.test",
    );

    // 1. Personal AI send binds expectedVersion, exposes approvalPreview, and fails closed if campaign mutates before approval
    const campAi = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "AI Preview Camp",
          subject: "Hello Subscribers",
          bodyMarkdown: "Original safe body",
        },
        ownerP,
        randomUUID(),
      ),
    );
    const pendingAi = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: campAi.id },
        personalAiP,
        randomUUID(),
      ),
    );
    const previewRow = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingAi.approvalId },
      ownerP,
    )) as {
      input: { expectedVersion?: number };
      externalSend?: boolean;
      renderedPreview: {
        sender: string;
        recipient: string;
        subject: string;
        body: string;
        mailLane: string;
      } | null;
    };
    assert.equal(previewRow.externalSend, true);
    assert.equal(previewRow.input.expectedVersion, campAi.version);
    assert.equal(previewRow.renderedPreview?.sender, "news@mail.safety.test");
    assert.match(previewRow.renderedPreview?.recipient ?? "", /1 sendable recipients/);
    assert.equal(previewRow.renderedPreview?.subject, "Hello Subscribers");
    assert.equal(previewRow.renderedPreview?.body, "Original safe body");
    assert.equal(previewRow.renderedPreview?.mailLane, "broadcast_bulk");

    // Mutate campaign after approval requested -> inline edit omitting/substituting expectedVersion still fails with CONFLICT
    await platform.runtime.execute(
      "broadcasts.campaign.update",
      {
        id: campAi.id,
        expectedVersion: campAi.version,
        bodyMarkdown: "Hijacked body",
      },
      ownerP,
      randomUUID(),
    );
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "workspace.approval.approve",
          {
            id: pendingAi.approvalId,
            input: { id: campAi.id, expectedVersion: campAi.version + 1 },
          },
          secondOwnerP,
          randomUUID(),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
    );
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "workspace.approval.approve",
          { id: pendingAi.approvalId, input: { id: campAi.id } },
          secondOwnerP,
          randomUUID(),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "INVALID_INPUT" &&
        /does not allow editing approval inputs/.test(err.message),
    );
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "workspace.approval.approve",
          { id: pendingAi.approvalId },
          secondOwnerP,
          randomUUID(),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "CONFLICT" &&
        /Campaign changed/.test(err.message),
    );

    // 2. Worker defense-in-depth: if the core email_senders row is removed after queuing,
    //    dispatchBulkEmail still fails closed without calling EmailBulkPort.
    await platform.runtime.execute(
      "broadcasts.campaign.send",
      { id: campUnreg.id },
      ownerP,
      randomUUID(),
    );
    await connection.db
      .delete(emailSenders)
      .where(
        and(
          eq(emailSenders.organizationId, org),
          eq(emailSenders.senderKey, "broadcasts:default"),
        ),
      );
    const loop = platform.workers
      .list()
      .find((l) => l.plugin === "broadcasts" && l.id === "delivery-dispatch")!;
    await withDnsResolver(offlineBroadcastDns, () =>
      loop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: new AbortController().signal,
      }),
    );
    assert.equal(sentCount, 0);
    const unregAfter = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: campUnreg.id },
        ownerP,
      ),
    );
    assert.equal(unregAfter.status, "sent");
    assert.equal(unregAfter.blockedCount, 1);

    // Re-register verified sender for parts 3+ below.
    await registerVerifiedBroadcastSender(
      platform.runtime,
      ownerP,
      "news@mail.safety.test",
    );

    // 3. Automation send intercepts when humanConfirmationForAiSends=true, attributes approver on execute,
    //    and rejects unapproved automation send when humanConfirmationForAiSends=false.
    const campAuto = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Auto Camp",
          subject: "Auto Subject",
          bodyMarkdown: "Auto body",
        },
        ownerP,
        randomUUID(),
      ),
    );
    const pendingAuto = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: campAuto.id },
        automationP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "workspace.approval.approve",
      { id: pendingAuto.approvalId },
      secondOwnerP,
      randomUUID(),
    );
    const [campAutoRow] = await connection.db
      .select({
        kind: broadcastCampaigns.sentByActorKind,
        id: broadcastCampaigns.sentByActorId,
      })
      .from(broadcastCampaigns)
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, campAuto.id),
        ),
      );
    assert.equal(campAutoRow?.kind, "user");
    assert.equal(campAutoRow?.id, secondOwnerId);
    await platform.runtime.execute(
      "broadcasts.campaign.cancel",
      { id: campAuto.id },
      ownerP,
      randomUUID(),
    );

    // Four-Eyes human schedule attribution + unapproved automation refusal
    let policyRev = (await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: { fourEyesApproval: true, humanConfirmationForAiSends: false },
        expectedRevision: null,
      },
      ownerP,
      randomUUID(),
    )) as { revision: number };
    assert.ok(policyRev.revision >= 1);

    const campSched = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Four Eyes Schedule",
          subject: "Scheduled Subject",
          bodyMarkdown: "Scheduled body",
        },
        ownerP,
        randomUUID(),
      ),
    );
    const pendingSched = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.schedule",
        {
          id: campSched.id,
          scheduledAt: new Date(Date.now() + 60_000).toISOString(),
        },
        ownerP,
        randomUUID(),
      ),
    );
    const schedPreview = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingSched.approvalId },
      secondOwnerP,
    )) as {
      input: { expectedVersion?: number };
      renderedPreview: { mailLane: string } | null;
    };
    assert.equal(schedPreview.input.expectedVersion, campSched.version);
    assert.equal(schedPreview.renderedPreview?.mailLane, "broadcast_bulk");
    const editedScheduledAt = new Date(Date.now() + 120_000).toISOString();
    const editedSched = (await platform.runtime.execute(
      "workspace.approval.edit",
      {
        id: pendingSched.approvalId,
        expectedVersion: 1,
        input: {
          id: campSched.id,
          scheduledAt: editedScheduledAt,
        },
      },
      secondOwnerP,
      randomUUID(),
    )) as { version: number; input: { scheduledAt: string } };
    assert.equal(editedSched.input.scheduledAt, editedScheduledAt);
    await platform.runtime.execute(
      "workspace.approval.approve",
      { id: pendingSched.approvalId, expectedVersion: editedSched.version },
      secondOwnerP,
      randomUUID(),
    );
    const [campSchedRow] = await connection.db
      .select({
        kind: broadcastCampaigns.sentByActorKind,
        id: broadcastCampaigns.sentByActorId,
      })
      .from(broadcastCampaigns)
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, campSched.id),
        ),
      );
    assert.equal(campSchedRow?.kind, "user");
    assert.equal(campSchedRow?.id, secondOwnerId);

    const campAutoBlocked = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Auto Blocked",
          subject: "Blocked",
          bodyMarkdown: "Blocked",
        },
        ownerP,
        randomUUID(),
      ),
    );
    // With fourEyesApproval=true and humanConfirmationForAiSends=false active,
    // an automation send is intercepted by policy into pending_approval.
    const autoFourEyesPending = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: campAutoBlocked.id },
        automationP,
        randomUUID(),
      ),
    );
    assert.equal(autoFourEyesPending.status, "pending_approval");

    // Once fourEyesApproval=false and humanConfirmationForAiSends=false,
    // unapproved automation sends are rejected by the action handler.
    policyRev = (await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: { fourEyesApproval: false, humanConfirmationForAiSends: false },
        expectedRevision: policyRev.revision,
      },
      ownerP,
      randomUUID(),
    )) as { revision: number };

    await assert.rejects(
      () =>
        platform.runtime.execute(
          "broadcasts.campaign.send",
          { id: campAutoBlocked.id },
          automationP,
          randomUUID(),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "FORBIDDEN" &&
        /Automation broadcast sends require human confirmation/.test(err.message),
    );

    // Unapproved automation cannot bypass schedule authorization regardless of humanConfirmationForAiSends
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "broadcasts.campaign.schedule",
          {
            id: campAutoBlocked.id,
            scheduledAt: new Date(Date.now() + 60_000).toISOString(),
          },
          automationP,
          randomUUID(),
        ),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "FORBIDDEN" &&
        /Automation broadcast sends require human confirmation/.test(err.message),
    );

    // 4. Missing EmailBulkPort fails closed with CONFLICT on send & schedule
    const noPortPlatform = createPlatform(connection.db, {
      publicUrl: "https://safety.example.test",
    });
    const noPortCamp = BroadcastCampaignView.parse(
      await noPortPlatform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "No Bulk Port",
          subject: "Missing Adapter",
          bodyMarkdown: "Body",
        },
        ownerP,
        randomUUID(),
      ),
    );
    for (const [act, inp] of [
      ["broadcasts.campaign.send", { id: noPortCamp.id }],
      [
        "broadcasts.campaign.schedule",
        {
          id: noPortCamp.id,
          scheduledAt: new Date(Date.now() + 60_000).toISOString(),
        },
      ],
    ] as const) {
      await assert.rejects(
        () => noPortPlatform.runtime.execute(act, inp, ownerP, randomUUID()),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "CONFLICT" &&
          /No bulk email adapter is composed/.test(err.message),
      );
    }

    // 5. Approval preview shows full untruncated HTML Markdown source & divergent bodyText (~17k chars each)
    await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: { fourEyesApproval: false, humanConfirmationForAiSends: true },
        expectedRevision: policyRev.revision,
      },
      ownerP,
      randomUUID(),
    );
    const longMarkdown = `**HTML-START** ${"m".repeat(17_000)} **HTML-END**`;
    const longText = `TEXT-START ${"t".repeat(17_000)} TEXT-END`;
    const divCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Divergent Preview",
          subject: "HTML vs Text",
          bodyMarkdown: longMarkdown,
          bodyText: longText,
        },
        ownerP,
        randomUUID(),
      ),
    );
    const divPending = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: divCamp.id },
        personalAiP,
        randomUUID(),
      ),
    );
    const divPreview = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: divPending.approvalId },
      ownerP,
    )) as {
      renderedPreview: {
        body: string;
        bodyFormat: string;
        textBody?: string | null;
      } | null;
    };
    assert.equal(divPreview.renderedPreview?.bodyFormat, "text");
    assert.equal(divPreview.renderedPreview?.body, longMarkdown);
    assert.equal(divPreview.renderedPreview?.textBody, longText);
    assert.doesNotMatch(
      divPreview.renderedPreview?.body ?? "",
      /HTML \(rendered from Markdown\):/,
    );

    // 6. Concurrent one-click unsubscribe during pre-Tx MX lookup is blocked by Tx 1 beforeClaimCheck
    const raceDomain = `race-${randomUUID().slice(0, 6)}.example.test`;
    const raceEmail = `race-user@${raceDomain}`;
    const raceCompId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: raceCompId,
      name: "Race Co",
    });
    await connection.db.insert(contacts).values({
      organizationId: org,
      id: randomUUID(),
      displayName: "Race Unsub",
      email: raceEmail,
      companyId: raceCompId,
      attributes: { emailOptIn: true },
    });
    const raceCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Unsub Race Camp",
          subject: "Unsub Race",
          bodyMarkdown: "Race test",
          audienceFilter: { companyIds: [raceCompId] },
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "broadcasts.campaign.send",
      { id: raceCamp.id },
      ownerP,
      randomUUID(),
    );
    const raceUnsubToken = await signCampaignUnsubscribeToken(connection.db, {
      organizationId: org,
      email: raceEmail,
      campaignId: raceCamp.id,
    });
    const raceUnsubHandler = createBroadcastUnsubscribeHandler(
      { runtime: platform.runtime, db: connection.db },
      { organizationId: org },
    );
    clearRecipientMxCache();
    let unsubFiredDuringMx = false;
    const raceDns: DnsResolver = {
      resolveTxt: offlineBroadcastDns.resolveTxt,
      async resolveMx(hostname) {
        if (hostname === raceDomain && !unsubFiredDuringMx) {
          unsubFiredDuringMx = true;
          const res = await raceUnsubHandler(
            new Request(
              `https://safety.example.test/api/broadcasts/unsubscribe?token=${encodeURIComponent(raceUnsubToken)}`,
              {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body: "List-Unsubscribe=One-Click",
              },
            ),
          );
          assert.equal(res.status, 200);
        }
        return [{ exchange: "mx1.example.test", priority: 10 }];
      },
    };
    const sentBeforeRace = sentCount;
    await withDnsResolver(raceDns, () =>
      loop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: new AbortController().signal,
      }),
    );
    assert.equal(unsubFiredDuringMx, true);
    assert.equal(sentCount, sentBeforeRace);
    const [raceDeliv] = await connection.db
      .select({ status: broadcastDeliveries.status })
      .from(broadcastDeliveries)
      .where(
        and(
          eq(broadcastDeliveries.organizationId, org),
          eq(broadcastDeliveries.campaignId, raceCamp.id),
        ),
      );
    assert.equal(raceDeliv?.status, "suppressed");

    // 7. dispatchBulkEmail wraps pre-Tx/Tx 1 DB errors in PreClaimDispatchError (requeues cleanly),
    //    while Tx 2 errors after provider HTTP submission settle as terminal ambiguous failure.
    const errDomain = `err-${randomUUID().slice(0, 6)}.example.test`;
    const errCompId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: errCompId,
      name: "PreClaim Error Co",
    });
    await connection.db.insert(contacts).values({
      organizationId: org,
      id: randomUUID(),
      displayName: "PreClaim Error",
      email: `err-user@${errDomain}`,
      companyId: errCompId,
    });
    const errCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "PreClaim Requeue Camp",
          subject: "PreClaim Test",
          bodyMarkdown: "Body",
          audienceFilter: { companyIds: [errCompId] },
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "broadcasts.campaign.send",
      { id: errCamp.id },
      ownerP,
      randomUUID(),
    );

    const txClient = (
      connection.db as unknown as {
        $client: {
          begin: (
            optionsOrFn: unknown,
            maybeFn?: (txSql: unknown) => Promise<unknown>,
          ) => Promise<unknown>;
        };
      }
    ).$client;
    const origBegin = txClient.begin.bind(txClient);
    let failNextBegin = false;
    txClient.begin = ((
      optionsOrFn: unknown,
      maybeFn?: (txSql: unknown) => Promise<unknown>,
    ) => {
      if (failNextBegin) {
        failNextBegin = false;
        return Promise.reject(new Error("Transient Tx 1 begin failure"));
      }
      return typeof optionsOrFn === "function"
        ? origBegin(optionsOrFn)
        : origBegin(optionsOrFn, maybeFn);
    }) as typeof txClient.begin;
    clearRecipientMxCache();
    let armedTx1 = false;
    const preClaimErrDns: DnsResolver = {
      resolveTxt: offlineBroadcastDns.resolveTxt,
      async resolveMx(hostname) {
        if (hostname === errDomain && !armedTx1) {
          armedTx1 = true;
          failNextBegin = true;
        }
        return [{ exchange: "mx1.example.test", priority: 10 }];
      },
    };
    try {
      const ranPreClaimFail = await withDnsResolver(preClaimErrDns, () =>
        loop.runOnce({
          db: connection.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId: org,
          signal: new AbortController().signal,
        }),
      );
      assert.equal(armedTx1, true);
      assert.equal(ranPreClaimFail, false);
    } finally {
      txClient.begin = origBegin;
    }
    const [afterPreClaimErr] = await connection.db
      .select({
        status: broadcastDeliveries.status,
        errorCode: broadcastDeliveries.errorCode,
      })
      .from(broadcastDeliveries)
      .where(
        and(
          eq(broadcastDeliveries.organizationId, org),
          eq(broadcastDeliveries.campaignId, errCamp.id),
        ),
      );
    assert.equal(afterPreClaimErr?.status, "queued");
    assert.equal(afterPreClaimErr?.errorCode, "pre_claim_error");

    // Tx 2 DB error after provider submission must NOT turn into PreClaimDispatchError (settles as terminal ambiguous failure)
    const tx2Client = (
      connection.db as unknown as {
        $client: {
          begin: (
            optionsOrFn: unknown,
            maybeFn?: (txSql: unknown) => Promise<unknown>,
          ) => Promise<unknown>;
        };
      }
    ).$client;
    const origTx2Begin = tx2Client.begin.bind(tx2Client);
    let tx2BeginCount = 0;
    let failNextTx2Begin = false;
    tx2Client.begin = ((
      optionsOrFn: unknown,
      maybeFn?: (txSql: unknown) => Promise<unknown>,
    ) => {
      tx2BeginCount += 1;
      if (failNextTx2Begin) {
        failNextTx2Begin = false;
        return Promise.reject(new Error("Simulated Tx 2 begin failure"));
      }
      return typeof optionsOrFn === "function"
        ? origTx2Begin(optionsOrFn)
        : origTx2Begin(optionsOrFn, maybeFn);
    }) as typeof tx2Client.begin;
    const prevSentCountBeforeTx2 = sentCount;
    const origClearClient = tx2Client;
    void origClearClient;
    clearRecipientMxCache();
    let armedTx2 = false;
    const tx2ErrDns: DnsResolver = {
      resolveTxt: offlineBroadcastDns.resolveTxt,
      async resolveMx(hostname) {
        if (hostname === errDomain && !armedTx2) {
          // Arm Tx 2 failure right before dispatchBulkEmail Tx 1; skip Tx 1 itself (tx2BeginCount + 1), fail Tx 2!
          const targetBegin = tx2BeginCount + 2;
          const curBegin = tx2Client.begin;
          tx2Client.begin = ((
            optionsOrFn: unknown,
            maybeFn?: (txSql: unknown) => Promise<unknown>,
          ) => {
            if (tx2BeginCount + 1 === targetBegin) {
              failNextTx2Begin = true;
            }
            return (curBegin as (...a: unknown[]) => Promise<unknown>)(
              optionsOrFn,
              maybeFn,
            );
          }) as typeof tx2Client.begin;
          armedTx2 = true;
        }
        return [{ exchange: "mx1.example.test", priority: 10 }];
      },
    };
    try {
      const ranTx2Fail = await withDnsResolver(tx2ErrDns, () =>
        loop.runOnce({
          db: connection.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId: org,
          signal: new AbortController().signal,
        }),
      );
      assert.equal(armedTx2, true);
      assert.equal(ranTx2Fail, true);
      assert.equal(sentCount, prevSentCountBeforeTx2 + 1);
    } finally {
      tx2Client.begin = origTx2Begin;
    }
    const [afterTx2Err] = await connection.db
      .select({
        status: broadcastDeliveries.status,
        errorCode: broadcastDeliveries.errorCode,
      })
      .from(broadcastDeliveries)
      .where(
        and(
          eq(broadcastDeliveries.organizationId, org),
          eq(broadcastDeliveries.campaignId, errCamp.id),
        ),
      );
    assert.equal(afterTx2Err?.status, "failed");
    assert.match(afterTx2Err?.errorCode ?? "", /^ambiguous_/);

    // Verify direct dispatchBulkEmail throws PreClaimDispatchError on Tx 1 DB failure
    await assert.rejects(
      () =>
        dispatchBulkEmail({
          db: {
            transaction: async () => {
              throw new Error("Tx 1 unavailable");
            },
          } as unknown as Db,
          ports: platform.ports,
          organizationId: org,
          sourceModule: "broadcasts",
          senderKey: "broadcasts:default",
          credentials: { apiKey: "k" },
          dnsResolver: offlineBroadcastDns,
          message: {
            from: "news@mail.safety.test",
            subject: "Tx1 fail",
            text: "Hello",
            batchIdempotencyKey: `tx1-${randomUUID()}`,
            recipients: [
              {
                to: "direct@example.test",
                idempotencyKey: `tx1-r-${randomUUID()}`,
                headers: {
                  "List-Unsubscribe": "<https://safety.example.test/unsub>",
                  "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
                },
              },
            ],
          },
        }),
      (err: unknown) => err instanceof PreClaimDispatchError,
    );

    // 8. quota_exceeded requeues excess deliveries to next UTC midnight and circuit_breaker requeues without burning recipients
    const quotaDomain = `quota-${randomUUID().slice(0, 6)}.example.test`;
    const quotaCompId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: quotaCompId,
      name: "Quota Defer Co",
    });
    await connection.db.insert(contacts).values([
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "Quota One",
        email: `q1@${quotaDomain}`,
        companyId: quotaCompId,
      },
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "Quota Two",
        email: `q2@${quotaDomain}`,
        companyId: quotaCompId,
      },
    ]);
    const existingDispatchesToday = await connection.db
      .select({ id: emailDispatches.id })
      .from(emailDispatches)
      .where(
        and(
          eq(emailDispatches.organizationId, org),
          sql`${emailDispatches.status} in ('claimed', 'accepted', 'uncertain')`,
        ),
      );
    await connection.db
      .update(emailSenders)
      .set({ dailyCap: existingDispatchesToday.length + 1 })
      .where(
        and(
          eq(emailSenders.organizationId, org),
          eq(emailSenders.senderKey, "broadcasts:default"),
        ),
      );
    const quotaCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Quota Defer Camp",
          subject: "Quota Defer",
          bodyMarkdown: "Body",
          audienceFilter: { companyIds: [quotaCompId] },
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "broadcasts.campaign.send",
      { id: quotaCamp.id },
      ownerP,
      randomUUID(),
    );
    // Tick 1: delivers one recipient (consumes dailyCap = 1)
    await withDnsResolver(offlineBroadcastDns, () =>
      loop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: new AbortController().signal,
      }),
    );
    // Tick 2: q2 hits quota_exceeded -> requeued with nextAttemptAt at next UTC midnight, campaign stays "sending"
    const ranQuota = await withDnsResolver(offlineBroadcastDns, () =>
      loop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: new AbortController().signal,
      }),
    );
    assert.equal(ranQuota, false);
    const quotaRows = await connection.db
      .select({
        id: broadcastDeliveries.id,
        status: broadcastDeliveries.status,
        errorCode: broadcastDeliveries.errorCode,
        nextAttemptAt: broadcastDeliveries.nextAttemptAt,
      })
      .from(broadcastDeliveries)
      .where(
        and(
          eq(broadcastDeliveries.organizationId, org),
          eq(broadcastDeliveries.campaignId, quotaCamp.id),
        ),
      );
    assert.equal(quotaRows.filter((r) => r.status === "sent").length, 1);
    const deferredQuotaRow = quotaRows.find((r) => r.status === "queued");
    assert.ok(deferredQuotaRow);
    assert.equal(deferredQuotaRow.errorCode, "quota_exceeded");
    const expectedMidnight = new Date(
      Date.UTC(
        new Date().getUTCFullYear(),
        new Date().getUTCMonth(),
        new Date().getUTCDate() + 1,
        0,
        0,
        0,
        0,
      ),
    );
    assert.ok(
      deferredQuotaRow.nextAttemptAt &&
        Math.abs(deferredQuotaRow.nextAttemptAt.getTime() - expectedMidnight.getTime()) < 5_000,
    );
    const quotaCampMid = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: quotaCamp.id },
        ownerP,
      ),
    );
    assert.equal(quotaCampMid.status, "sending");
    assert.equal(quotaCampMid.blockedCount, 0);

    // Trigger circuit_breaker on sender and backdate deferred row -> requeues cleanly (+5m), not terminal blocked
    await connection.db
      .update(emailSenders)
      .set({ circuitBreakerPaused: true, status: "paused_circuit_breaker" })
      .where(
        and(
          eq(emailSenders.organizationId, org),
          eq(emailSenders.senderKey, "broadcasts:default"),
        ),
      );
    await connection.db
      .update(broadcastDeliveries)
      .set({ nextAttemptAt: new Date(Date.now() - 1000) })
      .where(
        and(
          eq(broadcastDeliveries.organizationId, org),
          eq(broadcastDeliveries.id, deferredQuotaRow.id),
        ),
      );
    const ranCb = await withDnsResolver(offlineBroadcastDns, () =>
      loop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: new AbortController().signal,
      }),
    );
    assert.equal(ranCb, false);
    const [q2AfterCb] = await connection.db
      .select({
        status: broadcastDeliveries.status,
        errorCode: broadcastDeliveries.errorCode,
        nextAttemptAt: broadcastDeliveries.nextAttemptAt,
      })
      .from(broadcastDeliveries)
      .where(
        and(
          eq(broadcastDeliveries.organizationId, org),
          eq(broadcastDeliveries.id, deferredQuotaRow.id),
        ),
      );
    assert.equal(q2AfterCb?.status, "queued");
    assert.equal(q2AfterCb?.errorCode, "circuit_breaker");
    assert.ok(
      q2AfterCb?.nextAttemptAt &&
        q2AfterCb.nextAttemptAt.getTime() > Date.now() + 4 * 60_000,
    );

    // 9. Concurrent CRM contact opt-out during pre-Tx MX lookup is caught by Tx 1 beforeClaimCheck
    await platform.runtime.execute(
      "broadcasts.campaign.cancel",
      { id: quotaCamp.id },
      ownerP,
      randomUUID(),
    );
    await connection.db
      .update(emailSenders)
      .set({
        circuitBreakerPaused: false,
        status: "active",
        dailyCap: 100,
      })
      .where(
        and(
          eq(emailSenders.organizationId, org),
          eq(emailSenders.senderKey, "broadcasts:default"),
        ),
      );
    const optOutRaceDomain = `crmrace-${randomUUID().slice(0, 6)}.example.test`;
    const optOutRaceCompId = randomUUID();
    const optOutRaceContactId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: optOutRaceCompId,
      name: "CRM Race Co",
    });
    await connection.db.insert(contacts).values({
      organizationId: org,
      id: optOutRaceContactId,
      displayName: "CRM OptOut Race",
      email: `crm-user@${optOutRaceDomain}`,
      companyId: optOutRaceCompId,
      attributes: { emailOptIn: true },
    });
    const optOutRaceCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "CRM OptOut Race Camp",
          subject: "CRM OptOut Race",
          bodyMarkdown: "Should suppress in Tx 1",
          audienceFilter: { companyIds: [optOutRaceCompId] },
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "broadcasts.campaign.send",
      { id: optOutRaceCamp.id },
      ownerP,
      randomUUID(),
    );
    clearRecipientMxCache();
    let crmOptOutAppliedDuringMx = false;
    const crmRaceDns: DnsResolver = {
      resolveTxt: offlineBroadcastDns.resolveTxt,
      async resolveMx(hostname) {
        if (hostname === optOutRaceDomain && !crmOptOutAppliedDuringMx) {
          crmOptOutAppliedDuringMx = true;
          await connection.db
            .update(contacts)
            .set({ attributes: { emailOptIn: true, emailOptOut: true } })
            .where(
              and(
                eq(contacts.organizationId, org),
                eq(contacts.id, optOutRaceContactId),
              ),
            );
        }
        return [{ exchange: "mx1.example.test", priority: 10 }];
      },
    };
    const sentBeforeCrmRace = sentCount;
    await withDnsResolver(crmRaceDns, () =>
      loop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: new AbortController().signal,
      }),
    );
    assert.equal(crmOptOutAppliedDuringMx, true);
    assert.equal(sentCount, sentBeforeCrmRace);
    const [crmRaceDeliv] = await connection.db
      .select({
        status: broadcastDeliveries.status,
        errorCode: broadcastDeliveries.errorCode,
      })
      .from(broadcastDeliveries)
      .where(
        and(
          eq(broadcastDeliveries.organizationId, org),
          eq(broadcastDeliveries.campaignId, optOutRaceCamp.id),
        ),
      );
    assert.equal(crmRaceDeliv?.status, "suppressed");
    assert.equal(crmRaceDeliv?.errorCode, "contact_opted_out");

    // 10. 429 rate_limited rejection from EmailBulkPort requeues cleanly (+60s) without burning recipient
    const rlOrg = `bcast-rl-${randomUUID()}`;
    const rlOwnerId = `rl-owner-${randomUUID()}`;
    await seedWorkspace(connection.db, rlOrg, [{ id: rlOwnerId, role: "owner" }]);
    const rlCompId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: rlOrg,
      id: rlCompId,
      name: "RateLimit Co",
    });
    await connection.db.insert(contacts).values({
      organizationId: rlOrg,
      id: randomUUID(),
      displayName: "RateLimit User",
      email: "rl-user@launch.test",
      companyId: rlCompId,
    });
    const rlPort: EmailOutbound = {
      provider: "custom",
      async send() {
        return { status: "rejected", code: "rate_limited" };
      },
    };
    const rlPlatform = createPlatform(connection.db, {
      emailPort: rlPort,
      publicUrl: "https://rl.example.test",
    });
    const rlOwnerP: Principal = {
      organizationId: rlOrg,
      actor: { kind: "user", id: rlOwnerId },
      permissions: [...rolePermissions.owner],
    };
    await rlPlatform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "news@mail.rl.test" },
        secrets: {
          emailApiKey: "mail-key-rl",
          unsubscribeSigningSecret: `v1:${randomBytes(32).toString("base64url")}`,
        },
      },
      rlOwnerP,
      randomUUID(),
    );
    await registerVerifiedBroadcastSender(
      rlPlatform.runtime,
      rlOwnerP,
      "news@mail.rl.test",
    );
    const rlCamp = BroadcastCampaignView.parse(
      await rlPlatform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Rate Limit Camp",
          subject: "Rate limit",
          bodyMarkdown: "Body",
        },
        rlOwnerP,
        randomUUID(),
      ),
    );
    await rlPlatform.runtime.execute(
      "broadcasts.campaign.send",
      { id: rlCamp.id },
      rlOwnerP,
      randomUUID(),
    );
    const rlLoop = rlPlatform.workers
      .list()
      .find((l) => l.plugin === "broadcasts" && l.id === "delivery-dispatch")!;
    const ranRl = await withDnsResolver(offlineBroadcastDns, () =>
      rlLoop.runOnce({
        db: connection.db,
        runtime: rlPlatform.runtime,
        ports: rlPlatform.ports,
        organizationId: rlOrg,
        signal: new AbortController().signal,
      }),
    );
    assert.equal(ranRl, false);
    const [rlDeliv] = await connection.db
      .select({
        status: broadcastDeliveries.status,
        errorCode: broadcastDeliveries.errorCode,
        nextAttemptAt: broadcastDeliveries.nextAttemptAt,
      })
      .from(broadcastDeliveries)
      .where(
        and(
          eq(broadcastDeliveries.organizationId, rlOrg),
          eq(broadcastDeliveries.campaignId, rlCamp.id),
        ),
      );
    assert.equal(rlDeliv?.status, "queued");
    assert.equal(rlDeliv?.errorCode, "rate_limited");
    assert.ok(
      rlDeliv?.nextAttemptAt &&
        rlDeliv.nextAttemptAt.getTime() > Date.now() + 45_000,
    );
  },
);

test(
  "broadcasts approvalPolicyFacts (send & schedule) and clean HTML/text approvalPreview split",
  { skip },
  async () => {
    const org = `bcast-facts-${randomUUID()}`;
    const ownerId = `facts-owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);
    await setWorkspaceAppEnabled(connection.db, org, "crm", true);

    const compId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: compId,
      name: "Facts Broadcast Co",
    });
    await connection.db.insert(contacts).values([
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "Facts Sub 1",
        email: "facts1@launch.test",
        companyId: compId,
        attributes: { town: "Westport" },
      },
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "Facts Sub 2",
        email: "facts2@launch.test",
        companyId: compId,
        attributes: { town: "Westport" },
      },
    ]);

    const emailPort: EmailOutbound = {
      provider: "custom",
      async send() {
        return {
          status: "sent",
          providerMessageId: `<bcast-facts-${randomUUID()}@mock.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    const platform = createPlatform(connection.db, {
      emailPort,
      publicUrl: "https://facts.example.test",
      withCrmSearch: true,
    });
    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    const personalAiTokenId = randomUUID();
    await connection.db.insert(personalMcpTokens).values({
      organizationId: org,
      id: personalAiTokenId,
      userId: ownerId,
      name: "Facts AI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });
    const personalAiP: Principal = {
      organizationId: org,
      actor: {
        kind: "user",
        id: ownerId,
        personalAi: {
          tokenId: personalAiTokenId,
          name: "Facts AI",
          authMethod: "token",
        },
      },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "news@mail.facts.test" },
        secrets: {
          emailApiKey: "mail-key-facts",
          unsubscribeSigningSecret: `v1:${randomBytes(32).toString("base64url")}`,
        },
      },
      ownerP,
      randomUUID(),
    );
    const sender = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "sender-facts",
          label: "Facts Sender",
          providerKind: "resend",
          fromAddress: "news@mail.facts.test",
          dkimSelectors: ["resend"],
          apiKey: "re_facts_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: sender.id },
        ownerP,
        randomUUID(),
      ),
    );

    // 1. HTML campaign approvalPreview returns bodyFormat: "html" + clean textBody (never concatenated)
    const htmlWithText = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Clean HTML Split",
          subject: "Clean HTML",
          bodyMarkdown: "Markdown fallback",
          bodyText: "Clean plain text alt",
          bodyHtml: "<h1>Hello</h1><p>World</p>",
          broadcastSenderId: sender.id,
          audienceFilter: { companyIds: [compId] },
        },
        ownerP,
        randomUUID(),
      ),
    );
    const pendingHtmlSend = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: htmlWithText.id },
        personalAiP,
        randomUUID(),
      ),
    );
    const htmlSendApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingHtmlSend.approvalId },
      ownerP,
    )) as {
      renderedPreview: {
        body: string;
        bodyFormat: string;
        textBody?: string | null;
      } | null;
      policyDecision?: { factsSnapshot?: Record<string, unknown> } | null;
    };
    assert.equal(htmlSendApproval.renderedPreview?.bodyFormat, "html");
    assert.equal(
      htmlSendApproval.renderedPreview?.body,
      "<h1>Hello</h1><p>World</p>",
    );
    assert.equal(
      htmlSendApproval.renderedPreview?.textBody,
      "Clean plain text alt",
    );
    assert.doesNotMatch(
      htmlSendApproval.renderedPreview?.body ?? "",
      /HTML body:|Markdown body:/,
    );
    assert.deepEqual(htmlSendApproval.policyDecision?.factsSnapshot, {
      recipientCount: 2,
      audienceId: null,
      senderId: sender.id,
      targetRecordRef: {
        module: "broadcasts",
        type: "campaign",
        id: htmlWithText.id,
      },
    });

    // When bodyText is null and bodyHtml is set, textBody falls back to bodyMarkdown
    const htmlWithMarkdownFallback = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "HTML Markdown Fallback",
          subject: "HTML Fallback",
          bodyMarkdown: "Markdown fallback text",
          bodyHtml: "<p>HTML Only</p>",
          broadcastSenderId: sender.id,
          audienceFilter: { companyIds: [compId] },
        },
        ownerP,
        randomUUID(),
      ),
    );
    const htmlSchedScheduledAt = new Date(Date.now() + 3600_000).toISOString();
    const pendingHtmlSched = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.schedule",
        {
          id: htmlWithMarkdownFallback.id,
          scheduledAt: htmlSchedScheduledAt,
        },
        personalAiP,
        randomUUID(),
      ),
    );
    const htmlSchedApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingHtmlSched.approvalId },
      ownerP,
    )) as {
      renderedPreview: {
        body: string;
        bodyFormat: string;
        textBody?: string | null;
      } | null;
      policyDecision?: { factsSnapshot?: Record<string, unknown> } | null;
    };
    assert.equal(htmlSchedApproval.renderedPreview?.bodyFormat, "html");
    assert.equal(htmlSchedApproval.renderedPreview?.body, "<p>HTML Only</p>");
    assert.equal(
      htmlSchedApproval.renderedPreview?.textBody,
      "Markdown fallback text",
    );
    assert.deepEqual(htmlSchedApproval.policyDecision?.factsSnapshot, {
      recipientCount: 2,
      audienceId: null,
      audienceDefinitionHash: computeCampaignAudienceDefinitionHash({
        audienceId: null,
        topicKey: "*",
        audienceFilter: { companyIds: [compId] },
      }),
      senderId: sender.id,
      scheduledForAt: htmlSchedScheduledAt,
      externalSend: true,
      allowedRecipientScope: "pinned_audience",
      targetRecordRef: {
        module: "broadcasts",
        type: "campaign",
        id: htmlWithMarkdownFallback.id,
      },
    });

    // 2. Segmented audience uses ctx.prepared from prepareOutsideTx and gates via Extra Check minRecipients
    await platform.runtime.execute(
      "broadcasts.consent.record",
      {
        email: "facts1@launch.test",
        topicKey: "town_news",
        proofKind: "api_double_opt_in",
        consentSource: "api:test",
      },
      ownerP,
      randomUUID(),
    );
    await platform.runtime.execute(
      "broadcasts.consent.record",
      {
        email: "facts2@launch.test",
        topicKey: "town_news",
        proofKind: "api_double_opt_in",
        consentSource: "api:test",
      },
      ownerP,
      randomUUID(),
    );
    const audience = (await platform.runtime.execute(
      "broadcasts.audience.create",
      {
        name: "Westport Facts Audience",
        slug: "westport-facts",
        topicKey: "town_news",
        geoFilter: { cities: ["Westport"] },
      },
      ownerP,
      randomUUID(),
    )) as { id: string };
    const segmentedCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Segmented Facts Camp",
          subject: "Segmented Facts",
          bodyMarkdown: "Segmented body",
          audienceId: audience.id,
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );

    const policyState = (await platform.runtime.execute(
      "workspace.approval.policy.get",
      {},
      ownerP,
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
              id: "min-recipients-check",
              name: "Require approval for >= 2 recipients",
              enabled: true,
              actions: [
                "broadcasts.campaign.send",
                "broadcasts.campaign.schedule",
              ],
              conditions: { minRecipients: 2 },
              effect: "require_approval",
            },
          ],
          trustGrants: [],
        },
      },
      ownerP,
      randomUUID(),
    );

    // Human owner scheduling segmented campaign (prepared via prepareOutsideTx) gets intercepted by minRecipients: 2
    const segSchedScheduledAt = new Date(Date.now() + 7200_000).toISOString();
    const pendingSegSched = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.schedule",
        {
          id: segmentedCamp.id,
          scheduledAt: segSchedScheduledAt,
        },
        ownerP,
        randomUUID(),
      ),
    );
    const segSchedApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingSegSched.approvalId },
      ownerP,
    )) as { policyDecision?: { factsSnapshot?: Record<string, unknown> } | null };
    assert.deepEqual(segSchedApproval.policyDecision?.factsSnapshot, {
      recipientCount: 2,
      audienceId: audience.id,
      audienceDefinitionHash: computeCampaignAudienceDefinitionHash({
        audienceId: audience.id,
        topicKey: "town_news",
        audienceConfig: {
          id: audience.id,
          topicKey: "town_news",
          crmListId: null,
          crmFilterJson: null,
          geoFilterJson: { cities: ["Westport"] },
          tagFilterJson: null,
          captureFormSlugs: [],
          requireDoubleOptIn: true,
        },
      }),
      senderId: sender.id,
      scheduledForAt: segSchedScheduledAt,
      externalSend: true,
      allowedRecipientScope: "pinned_audience",
      targetRecordRef: {
        module: "broadcasts",
        type: "campaign",
        id: segmentedCamp.id,
      },
    });

    // And after prepareAudience stores audienceSnapshotJson, send falls back cleanly to audienceSnapshotJson
    await platform.runtime.execute(
      "broadcasts.campaign.prepareAudience",
      { id: segmentedCamp.id },
      ownerP,
      randomUUID(),
    );
    const pendingSegSend = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: segmentedCamp.id },
        ownerP,
        randomUUID(),
      ),
    );
    const segSendApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingSegSend.approvalId },
      ownerP,
    )) as { policyDecision?: { factsSnapshot?: Record<string, unknown> } | null };
    assert.deepEqual(segSendApproval.policyDecision?.factsSnapshot, {
      recipientCount: 2,
      audienceId: audience.id,
      senderId: sender.id,
      targetRecordRef: {
        module: "broadcasts",
        type: "campaign",
        id: segmentedCamp.id,
      },
    });

    // 3. senderId resolves identically to assertBroadcastSendPrerequisites when broadcastSenderId is null
    const promoSender = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "sender-promo-facts",
          label: "Promo Facts Sender",
          providerKind: "resend",
          fromAddress: "promo@mail.facts.test",
          dkimSelectors: ["resend"],
          apiKey: "re_promo_facts_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: promoSender.id },
        ownerP,
        randomUUID(),
      ),
    );

    // 3a. broadcastSenderId is null, resolved via campaign.fromEmail
    const byFromEmailCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Fallback fromEmail Camp",
          subject: "Fallback fromEmail",
          bodyMarkdown: "Fallback body",
          fromEmail: "promo@mail.facts.test",
          audienceFilter: { companyIds: [compId] },
        },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(byFromEmailCamp.broadcastSenderId, null);
    const pendingFromEmail = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: byFromEmailCamp.id },
        ownerP,
        randomUUID(),
      ),
    );
    const fromEmailApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingFromEmail.approvalId },
      ownerP,
    )) as { policyDecision?: { factsSnapshot?: Record<string, unknown> } | null };
    assert.deepEqual(fromEmailApproval.policyDecision?.factsSnapshot, {
      recipientCount: 2,
      audienceId: null,
      senderId: promoSender.id,
      targetRecordRef: {
        module: "broadcasts",
        type: "campaign",
        id: byFromEmailCamp.id,
      },
    });

    // 3b. broadcastSenderId and fromEmail are both null, resolved via settings.defaultFromEmail
    const byDefaultFromCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Fallback defaultFromEmail Camp",
          subject: "Fallback defaultFromEmail",
          bodyMarkdown: "Fallback default body",
          audienceFilter: { companyIds: [compId] },
        },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(byDefaultFromCamp.broadcastSenderId, null);
    assert.equal(byDefaultFromCamp.fromEmail, null);
    const defaultFromScheduledAt = new Date(Date.now() + 10_800_000).toISOString();
    const pendingDefaultFrom = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.schedule",
        {
          id: byDefaultFromCamp.id,
          scheduledAt: defaultFromScheduledAt,
        },
        ownerP,
        randomUUID(),
      ),
    );
    const defaultFromApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingDefaultFrom.approvalId },
      ownerP,
    )) as { policyDecision?: { factsSnapshot?: Record<string, unknown> } | null };
    assert.deepEqual(defaultFromApproval.policyDecision?.factsSnapshot, {
      recipientCount: 2,
      audienceId: null,
      audienceDefinitionHash: computeCampaignAudienceDefinitionHash({
        audienceId: null,
        topicKey: "*",
        audienceFilter: { companyIds: [compId] },
      }),
      senderId: sender.id,
      scheduledForAt: defaultFromScheduledAt,
      externalSend: true,
      allowedRecipientScope: "pinned_audience",
      targetRecordRef: {
        module: "broadcasts",
        type: "campaign",
        id: byDefaultFromCamp.id,
      },
    });
  },
);

test(
  "segmented audienceId campaign passes prepared cleanly without prematurely freezing draft and preserves pinned snapshot across approval",
  { skip },
  async () => {
    const org = `bcast-seg-pin-${randomUUID()}`;
    const ownerId = `seg-owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);
    await setWorkspaceAppEnabled(connection.db, org, "crm", true);

    const compId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: compId,
      name: "Segmented Pin Co",
    });
    await connection.db.insert(contacts).values([
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "Pin Sub 1",
        email: "pin1@launch.test",
        companyId: compId,
        attributes: { town: "Westport" },
      },
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "Pin Sub 2",
        email: "pin2@launch.test",
        companyId: compId,
        attributes: { town: "Westport" },
      },
    ]);

    const emailPort: EmailOutbound = {
      provider: "custom",
      async send() {
        return {
          status: "sent",
          providerMessageId: `<bcast-pin-${randomUUID()}@mock.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    const platform = createPlatform(connection.db, {
      emailPort,
      publicUrl: "https://pin.example.test",
      withCrmSearch: true,
    });
    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "news@mail.pin.test" },
        secrets: {
          emailApiKey: "mail-key-pin",
          unsubscribeSigningSecret: `v1:${randomBytes(32).toString("base64url")}`,
        },
      },
      ownerP,
      randomUUID(),
    );
    const sender = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "sender-pin",
          label: "Pin Sender",
          providerKind: "resend",
          fromAddress: "news@mail.pin.test",
          dkimSelectors: ["resend"],
          apiKey: "re_pin_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: sender.id },
        ownerP,
        randomUUID(),
      ),
    );

    for (const email of ["pin1@launch.test", "pin2@launch.test", "pin3@launch.test"]) {
      await platform.runtime.execute(
        "broadcasts.consent.record",
        {
          email,
          topicKey: "town_news",
          proofKind: "api_double_opt_in",
          consentSource: "api:test",
        },
        ownerP,
        randomUUID(),
      );
    }

    const audience = (await platform.runtime.execute(
      "broadcasts.audience.create",
      {
        name: "Westport Pin Audience",
        slug: "westport-pin",
        topicKey: "town_news",
        geoFilter: { cities: ["Westport"] },
      },
      ownerP,
      randomUUID(),
    )) as { id: string };

    const policyState = (await platform.runtime.execute(
      "workspace.approval.policy.get",
      {},
      ownerP,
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
              id: "seg-pin-check",
              name: "Require approval for >= 2 recipients",
              enabled: true,
              actions: ["broadcasts.campaign.send"],
              conditions: { minRecipients: 2 },
              effect: "require_approval",
            },
          ],
          trustGrants: [],
        },
      },
      ownerP,
      randomUUID(),
    );

    // 1. Intercepting send without prepareAudience passes prepared to policyFacts without writing audienceSnapshotJson to draft
    const unpinnedCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Unpinned Draft Camp",
          subject: "Unpinned",
          bodyMarkdown: "Unpinned body",
          audienceId: audience.id,
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    const pendingUnpinned = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: unpinnedCamp.id },
        ownerP,
        randomUUID(),
      ),
    );
    const unpinnedApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: pendingUnpinned.approvalId },
      ownerP,
    )) as {
      input: { expectedVersion?: number };
      policyDecision?: { factsSnapshot?: Record<string, unknown> } | null;
    };
    assert.equal(unpinnedApproval.input.expectedVersion, unpinnedCamp.version);
    assert.equal(unpinnedApproval.policyDecision?.factsSnapshot?.recipientCount, 2);
    const [unpinnedRow] = await connection.db
      .select({ audienceSnapshotJson: broadcastCampaigns.audienceSnapshotJson })
      .from(broadcastCampaigns)
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, unpinnedCamp.id),
        ),
      );
    assert.equal(unpinnedRow?.audienceSnapshotJson, null);

    // 2. Campaign prepared via prepareAudience at N=2 pins audienceSnapshotJson across approval even if a 3rd contact joins before approval
    const pinnedCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Pinned Segmented Camp",
          subject: "Pinned",
          bodyMarkdown: "Pinned body",
          audienceId: audience.id,
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "broadcasts.campaign.prepareAudience",
      { id: pinnedCamp.id },
      ownerP,
      randomUUID(),
    );
    const pendingPinned = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: pinnedCamp.id },
        ownerP,
        randomUUID(),
      ),
    );

    // A new 3rd contact joins the segment before approval
    await connection.db.insert(contacts).values({
      organizationId: org,
      id: randomUUID(),
      displayName: "Pin Sub 3",
      email: "pin3@launch.test",
      companyId: compId,
      attributes: { town: "Westport" },
    });

    await platform.runtime.execute(
      "workspace.approval.approve",
      { id: pendingPinned.approvalId },
      ownerP,
      randomUUID(),
    );

    const sentCampaign = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: pinnedCamp.id },
        ownerP,
      ),
    );
    assert.equal(sentCampaign.recipientCount, 2);
  },
);

test(
  "segmented broadcasts.campaign.send and schedule fail closed when segmentation preparation or audience resolution fails",
  { skip },
  async () => {
    const org = `bcast-seg-failclosed-${randomUUID()}`;
    const ownerId = `seg-fc-owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const emailPort: EmailOutbound = {
      provider: "custom",
      async send() {
        return {
          status: "sent",
          providerMessageId: `<bcast-fc-${randomUUID()}@mock.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    // Omit withCrmSearch so CRM segmentation preparation fails
    const platform = createPlatform(connection.db, {
      emailPort,
      publicUrl: "https://fc.example.test",
      withCrmSearch: false,
    });
    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "news@mail.fc.test" },
        secrets: {
          emailApiKey: "mail-key-fc",
          unsubscribeSigningSecret: `v1:${randomBytes(32).toString("base64url")}`,
        },
      },
      ownerP,
      randomUUID(),
    );
    const sender = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "sender-fc",
          label: "FC Sender",
          providerKind: "resend",
          fromAddress: "news@mail.fc.test",
          dkimSelectors: ["resend"],
          apiKey: "re_fc_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: sender.id },
        ownerP,
        randomUUID(),
      ),
    );

    const audience = (await platform.runtime.execute(
      "broadcasts.audience.create",
      {
        name: "Unresolvable Audience",
        slug: "unresolvable-audience",
        topicKey: "town_news",
        geoFilter: { cities: ["Westport"] },
      },
      ownerP,
      randomUUID(),
    )) as { id: string };

    const camp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Fail-Closed Segmented Camp",
          subject: "Fail Closed",
          bodyMarkdown: "Body",
          audienceId: audience.id,
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );

    const policyState = (await platform.runtime.execute(
      "workspace.approval.policy.get",
      {},
      ownerP,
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
              id: "min-recipients-fc",
              name: "Require approval for >= 2 recipients",
              enabled: true,
              actions: [
                "broadcasts.campaign.send",
                "broadcasts.campaign.schedule",
              ],
              conditions: { minRecipients: 2 },
              effect: "require_approval",
            },
          ],
          trustGrants: [],
        },
      },
      ownerP,
      randomUUID(),
    );

    // Neither send nor schedule may fall back to recipientCount: 0 and bypass minRecipients
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "broadcasts.campaign.send",
          { id: camp.id },
          ownerP,
          randomUUID(),
        ),
      /crm\.contact\.search/,
    );
    await assert.rejects(
      () =>
        platform.runtime.execute(
          "broadcasts.campaign.schedule",
          {
            id: camp.id,
            scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
          ownerP,
          randomUUID(),
        ),
      /crm\.contact\.search/,
    );

    // Direct approvalPolicyFacts without prepared/audienceSnapshotJson also fails closed with CONFLICT
    for (const actionName of [
      "broadcasts.campaign.send",
      "broadcasts.campaign.schedule",
    ] as const) {
      const def = platform.actions.get(actionName);
      assert.ok(def.approvalPolicyFacts);
      const factsInput =
        actionName === "broadcasts.campaign.schedule"
          ? {
              id: camp.id,
              scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
            }
          : { id: camp.id };
      await connection.db.transaction(async (tx) => {
        await assert.rejects(
          async () => def.approvalPolicyFacts!(factsInput, { ...ownerP, tx }),
          (err: unknown) =>
            err instanceof ActionError &&
            err.code === "CONFLICT" &&
            /Segmented audience snapshot could not be resolved/.test(
              err.message,
            ),
        );
      });
    }

    const updated = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: camp.id },
        ownerP,
      ),
    );
    assert.equal(updated.status, "draft");
  },
);

test(
  "broadcasts trust grant opt-in, audienceDefinitionHash pinning, paused_policy_revoked recovery, and circuit breaker grant auto-pause",
  { skip },
  async () => {
    const org = `bcast-tg-${randomUUID()}`;
    const ownerId = `tg-owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);
    await setWorkspaceAppEnabled(connection.db, org, "crm", true);

    const compId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: compId,
      name: "Trust Grant Broadcast Co",
    });
    await connection.db.insert(contacts).values([
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "TG One",
        email: "tg1@launch.test",
        companyId: compId,
        attributes: { town: "Westport" },
      },
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "TG Two",
        email: "tg2@launch.test",
        companyId: compId,
        attributes: { town: "Westport" },
      },
    ]);

    const sentEmails: string[] = [];
    const grantId = "tg-broadcast-schedule";
    const vetoGrantId = "tg-broadcast-veto";

    const personalAiTokenId = randomUUID();
    await connection.db.insert(personalMcpTokens).values({
      organizationId: org,
      id: personalAiTokenId,
      userId: ownerId,
      name: "TG Broadcast AI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });

    const emailPort: EmailOutbound = {
      provider: "resend",
      async send({ message }) {
        sentEmails.push(message.to);
        return {
          status: "sent",
          providerMessageId: `<tg-${randomUUID()}@resend.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };

    const platform = createPlatform(connection.db, {
      emailPort,
      publicUrl: "https://tg.example.test",
      withCrmSearch: true,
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
          tokenId: personalAiTokenId,
          name: "TG Broadcast AI",
          authMethod: "token",
        },
      },
      permissions: [...rolePermissions.owner],
    };

    // 1. broadcasts.campaign.schedule opts into allowPolicyGrant: true, send/resume do not.
    assert.equal(
      platform.actions.get("broadcasts.campaign.schedule").allowPolicyGrant,
      true,
    );
    assert.equal(
      platform.actions.get("broadcasts.campaign.send").allowPolicyGrant,
      false,
    );
    assert.equal(
      platform.actions.get("broadcasts.campaign.resume").allowPolicyGrant,
      false,
    );

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "news@mail.tg.test" },
        secrets: {
          emailApiKey: "mail-key-tg",
          unsubscribeSigningSecret: `v1:${randomBytes(32).toString("base64url")}`,
        },
      },
      ownerP,
      randomUUID(),
    );
    const sender = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "sender-tg",
          label: "TG Sender",
          providerKind: "resend",
          fromAddress: "news@mail.tg.test",
          dkimSelectors: ["resend"],
          apiKey: "re_tg_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: sender.id },
        ownerP,
        randomUUID(),
      ),
    );

    for (const email of ["tg1@launch.test", "tg2@launch.test"]) {
      await platform.runtime.execute(
        "broadcasts.consent.record",
        {
          email,
          topicKey: "town_news",
          proofKind: "api_double_opt_in",
          consentSource: "api:test",
        },
        ownerP,
        randomUUID(),
      );
    }

    const audience = (await platform.runtime.execute(
      "broadcasts.audience.create",
      {
        name: "TG Westport",
        slug: "tg-westport",
        topicKey: "town_news",
        geoFilter: { cities: ["Westport"] },
      },
      ownerP,
      randomUUID(),
    )) as { id: string; version: number };

    const camp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "TG Pinned Audience Camp",
          subject: "Weekly Dispatch",
          bodyMarkdown: "Pinned audience newsletter",
          audienceId: audience.id,
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );

    // 2. Publish real Trust Grant pinning audienceDefinitionHash; modifying audience invalidates it.
    const scheduleDef = platform.actions.get("broadcasts.campaign.schedule");
    const scheduledAt = new Date(Date.now() + 60_000).toISOString();
    const facts1 = await connection.db.transaction(async (tx) =>
      scheduleDef.approvalPolicyFacts!(
        { id: camp.id, scheduledAt },
        { ...ownerP, tx, prepared: { candidates: [] } },
      ),
    );
    assert.equal(facts1["externalSend"], true);
    assert.equal(facts1["allowedRecipientScope"], "pinned_audience");
    assert.equal(typeof facts1["audienceDefinitionHash"], "string");
    const hash1 = facts1["audienceDefinitionHash"] as string;
    const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();

    const policyRev1 = (await platform.runtime.execute(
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
              id: grantId,
              name: "Weekly Westport Auto Grant",
              enabled: true,
              actor: { kind: "personal_ai", tokenId: personalAiTokenId },
              action: "broadcasts.campaign.schedule",
              mode: "auto",
              duration: "30d",
              expiresAt,
              budget: {
                maxExecutionsPerWindow: 10,
                windowHours: 24,
                maxRecipientsPerExecution: 100,
                maxRecipientsPerWindow: 500,
              },
              pinnedScope: {
                audienceDefinitionHash: hash1,
                senderIds: [sender.id],
                allowedRecipientScope: "pinned_audience",
              },
              createdByUserId: ownerId,
            },
          ],
        },
      },
      ownerP,
      randomUUID(),
    )) as { revision: number };

    // Modify audience -> audienceDefinitionHash changes -> Trust Grant no longer matches (requires approval).
    await platform.runtime.execute(
      "broadcasts.audience.update",
      {
        id: audience.id,
        expectedVersion: audience.version,
        geoFilter: { cities: ["Westport", "Portland"] },
      },
      ownerP,
      randomUUID(),
    );
    const facts2 = await connection.db.transaction(async (tx) =>
      scheduleDef.approvalPolicyFacts!(
        { id: camp.id, scheduledAt },
        { ...ownerP, tx, prepared: { candidates: [] } },
      ),
    );
    const hash2 = facts2["audienceDefinitionHash"] as string;
    assert.notEqual(hash2, hash1);

    const mismatchedOutcome = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.schedule",
        { id: camp.id, scheduledAt },
        personalAiP,
        randomUUID(),
      ),
    );
    assert.equal(mismatchedOutcome.status, "pending_approval");
    await platform.runtime.execute(
      "workspace.approval.reject",
      { id: mismatchedOutcome.approvalId, note: "Discard after audience hash mismatch check" },
      ownerP,
      randomUUID(),
    );

    // Also verify veto_window Trust Grant creates a veto-window approval when audience hash matches.
    const policyRev2 = (await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        expectedRevision: policyRev1.revision,
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: false,
          extraChecks: [],
          trustGrants: [
            {
              id: vetoGrantId,
              name: "Weekly Westport Veto Grant",
              enabled: true,
              actor: { kind: "personal_ai", tokenId: personalAiTokenId },
              action: "broadcasts.campaign.schedule",
              mode: "veto_window",
              vetoWindowMinutes: 15,
              duration: "30d",
              expiresAt,
              budget: {
                maxExecutionsPerWindow: 10,
                windowHours: 24,
                maxRecipientsPerExecution: 100,
                maxRecipientsPerWindow: 500,
              },
              pinnedScope: {
                audienceDefinitionHash: hash2,
                senderIds: [sender.id],
                allowedRecipientScope: "pinned_audience",
              },
              createdByUserId: ownerId,
            },
          ],
        },
      },
      ownerP,
      randomUUID(),
    )) as { revision: number };

    const vetoOutcome = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.schedule",
        { id: camp.id, scheduledAt },
        personalAiP,
        randomUUID(),
      ),
    );
    assert.equal(vetoOutcome.status, "pending_approval");
    const vetoApproval = (await platform.runtime.execute(
      "workspace.approval.get",
      { id: vetoOutcome.approvalId },
      ownerP,
    )) as { vetoExpiresAt?: string | null };
    assert.ok(vetoApproval.vetoExpiresAt);
    await platform.runtime.execute(
      "workspace.approval.veto",
      { id: vetoOutcome.approvalId, note: "Veto before scheduling auto campaign" },
      ownerP,
      randomUUID(),
    );

    // Switch grant to mode: "auto" pinned to hash2 -> personalAi schedules directly without approval.
    await platform.runtime.execute(
      "workspace.approval.policy.publish",
      {
        expectedRevision: policyRev2.revision,
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: false,
          extraChecks: [],
          trustGrants: [
            {
              id: grantId,
              name: "Weekly Westport Auto Grant",
              enabled: true,
              actor: { kind: "personal_ai", tokenId: personalAiTokenId },
              action: "broadcasts.campaign.schedule",
              mode: "auto",
              duration: "30d",
              expiresAt,
              budget: {
                maxExecutionsPerWindow: 10,
                windowHours: 24,
                maxRecipientsPerExecution: 100,
                maxRecipientsPerWindow: 500,
              },
              pinnedScope: {
                audienceDefinitionHash: hash2,
                senderIds: [sender.id],
                allowedRecipientScope: "pinned_audience",
              },
              createdByUserId: ownerId,
            },
          ],
        },
      },
      ownerP,
      randomUUID(),
    );

    // 3. Campaign scheduled under Trust Grant transitions to paused_policy_revoked on Emergency Pause.
    const pastScheduledAt = new Date(Date.now() - 5_000).toISOString();
    const scheduledCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.schedule",
        { id: camp.id, scheduledAt: pastScheduledAt },
        personalAiP,
        randomUUID(),
      ),
    );
    assert.equal(scheduledCamp.status, "scheduled");
    const [scheduledRow] = await connection.db
      .select()
      .from(broadcastCampaigns)
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, camp.id),
        ),
      )
      .limit(1);
    assert.ok(scheduledRow?.executionAuthorizationId);

    // Trigger real workspace Emergency Pause before worker promotes due scheduled campaign.
    await platform.runtime.execute(
      "workspace.approval.emergencyPause.set",
      { paused: true },
      ownerP,
      randomUUID(),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      runBroadcastsDeliveryOnce(
        {
          runtime: platform.runtime,
          db: connection.db,
          ports: platform.ports,
          bus: platform.bus,
          config: { publicUrl: "https://tg.example.test" },
        },
        org,
      ),
    );
    assert.equal(sentEmails.length, 0);
    const afterPromotePaused = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: camp.id },
        ownerP,
      ),
    );
    assert.equal(afterPromotePaused.status, "paused_policy_revoked");

    await platform.runtime.execute(
      "workspace.approval.emergencyPause.set",
      { paused: false },
      ownerP,
      randomUUID(),
    );

    // Non-human automation cannot resume a paused_policy_revoked campaign without human approval.
    const autoPrincipal: Principal = {
      organizationId: org,
      actor: {
        kind: "user",
        id: ownerId,
        automation: { id: randomUUID(), revisionId: randomUUID() },
      },
      permissions: [...rolePermissions.owner],
    };
    const autoResumeAttempt = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: camp.id },
        autoPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(autoResumeAttempt.status, "pending_approval");
    await platform.runtime.execute(
      "workspace.approval.reject",
      { id: autoResumeAttempt.approvalId, note: "Automation cannot bypass human recovery" },
      ownerP,
      randomUUID(),
    );

    // Human 1-click "Approve remainder manually" via broadcasts.campaign.send succeeds.
    const resumedManually = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: camp.id, expectedVersion: afterPromotePaused.version },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(resumedManually.status, "sending");
    await withDnsResolver(offlineBroadcastDns, () =>
      runBroadcastsDeliveryOnce(
        {
          runtime: platform.runtime,
          db: connection.db,
          ports: platform.ports,
          bus: platform.bus,
          config: { publicUrl: "https://tg.example.test" },
        },
        org,
      ),
    );
    assert.equal(sentEmails.length, 2);

    // 4. Mid-flight Trust Grant pause transitions sending campaign -> paused_policy_revoked.
    const campMid = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "TG Mid-Flight Camp",
          subject: "Mid Flight Dispatch",
          bodyMarkdown: "Mid flight newsletter",
          audienceId: audience.id,
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "broadcasts.campaign.schedule",
      { id: campMid.id, scheduledAt: new Date(Date.now() - 5_000).toISOString() },
      personalAiP,
      randomUUID(),
    );
    // Pause the Trust Grant while campMid is due for delivery.
    await platform.runtime.execute(
      "workspace.approval.grant.pause",
      { grantId, reason: "Operator review" },
      ownerP,
      randomUUID(),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      runBroadcastsDeliveryOnce(
        {
          runtime: platform.runtime,
          db: connection.db,
          ports: platform.ports,
          bus: platform.bus,
          config: { publicUrl: "https://tg.example.test" },
        },
        org,
      ),
    );
    assert.equal(sentEmails.length, 2);
    const midFlightPaused = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: campMid.id },
        ownerP,
      ),
    );
    assert.equal(midFlightPaused.status, "paused_policy_revoked");

    // Resume manually and let campMid finish delivering.
    await platform.runtime.execute(
      "broadcasts.campaign.send",
      { id: campMid.id, expectedVersion: midFlightPaused.version },
      ownerP,
      randomUUID(),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      runBroadcastsDeliveryOnce(
        {
          runtime: platform.runtime,
          db: connection.db,
          ports: platform.ports,
          bus: platform.bus,
          config: { publicUrl: "https://tg.example.test" },
        },
        org,
      ),
    );
    assert.equal(sentEmails.length, 4);

    // 5. Circuit breaker trip auto-pauses the backing Trust Grant in workspace_grant_state.
    await platform.runtime.execute(
      "workspace.approval.grant.resume",
      { grantId },
      ownerP,
      randomUUID(),
    );
    const campCb = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "TG Circuit Breaker Camp",
          subject: "CB Dispatch",
          bodyMarkdown: "CB newsletter",
          audienceId: audience.id,
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "broadcasts.campaign.schedule",
      { id: campCb.id, scheduledAt: new Date(Date.now() - 5_000).toISOString() },
      personalAiP,
      randomUUID(),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      runBroadcastsDeliveryOnce(
        {
          runtime: platform.runtime,
          db: connection.db,
          ports: platform.ports,
          bus: platform.bus,
          config: { publicUrl: "https://tg.example.test" },
        },
        org,
      ),
    );
    assert.equal(sentEmails.length, 6);

    const [deliv] = await connection.db
      .select()
      .from(broadcastDeliveries)
      .where(
        and(
          eq(broadcastDeliveries.organizationId, org),
          eq(broadcastDeliveries.campaignId, campCb.id),
        ),
      )
      .limit(1);
    assert.ok(deliv?.providerMessageId);
    // Bump sender sentCountTotal to >= 20 so a single hard bounce (> 3%) trips the circuit breaker.
    await connection.db.execute(sql`
      update broadcast_senders
      set sent_count_total = 20
      where organization_id = ${org} and id = ${sender.id}
    `);
    await connection.db.execute(sql`
      update email_senders
      set sent_count_total = 20
      where organization_id = ${org} and id = ${sender.emailSenderId}
    `);
    const ingestRes = (await platform.runtime.execute(
      "broadcasts.webhook.ingest",
      {
        provider: "resend",
        sourceEventId: `cb-grant-${randomUUID()}`,
        eventType: "email.bounced",
        payloadHash: createHashSha256(`cb-grant-${randomUUID()}`),
        kind: "hard_bounce",
        recipientEmails: [deliv.email],
        providerMessageId: deliv.providerMessageId,
        senderId: sender.id,
      },
      {
        organizationId: org,
        actor: { kind: "service", id: "broadcasts.webhook" },
        permissions: ["broadcasts:ingest"],
      },
      randomUUID(),
    )) as { circuitBreakerTripped: boolean };
    assert.equal(ingestRes.circuitBreakerTripped, true);

    const grantStatesRes = (await platform.runtime.execute(
      "workspace.approval.grant.states",
      {},
      ownerP,
    )) as {
      states: Array<{
        grantId: string;
        pausedAt: string | null;
        autoPausedByBreaker: boolean;
      }>;
    };
    const grantState = grantStatesRes.states.find((s) => s.grantId === grantId);
    assert.ok(grantState);
    assert.equal(grantState.autoPausedByBreaker, true);
    assert.ok(grantState.pausedAt);
  },
);

function createHashSha256(value: string): string {
  return randomBytes(32).toString("hex") + value.slice(0, 0);
}

test(
  "broadcasts loadCampaignPolicyFacts locks campaign & audience and fails closed on concurrent audience mutation",
  { skip },
  async () => {
    const org = `bcast-lock-${randomUUID()}`;
    const ownerId = `lock-owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);
    await setWorkspaceAppEnabled(connection.db, org, "crm", true);

    const emailPort: EmailOutbound = {
      provider: "resend",
      async send() {
        return {
          status: "sent",
          providerMessageId: `<lock-${randomUUID()}@resend.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    const platform = createPlatform(connection.db, {
      emailPort,
      publicUrl: "https://lock.example.test",
      withCrmSearch: true,
    });
    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "news@mail.lock.test" },
        secrets: {
          emailApiKey: "mail-key-lock",
          unsubscribeSigningSecret: `v1:${randomBytes(32).toString("base64url")}`,
        },
      },
      ownerP,
      randomUUID(),
    );
    const sender = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "sender-lock",
          label: "Lock Sender",
          providerKind: "resend",
          fromAddress: "news@mail.lock.test",
          dkimSelectors: ["resend"],
          apiKey: "re_lock_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: sender.id },
        ownerP,
        randomUUID(),
      ),
    );

    const audience = (await platform.runtime.execute(
      "broadcasts.audience.create",
      {
        name: "Lock Westport",
        slug: "lock-westport",
        topicKey: "town_news",
        geoFilter: { cities: ["Westport"] },
      },
      ownerP,
      randomUUID(),
    )) as { id: string; version: number };

    const camp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Lock Campaign",
          subject: "Lock Subject",
          bodyMarkdown: "Lock body",
          audienceId: audience.id,
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );

    // 1. Stale prepared.audienceDefinitionHash fails closed with CONFLICT in approvalPolicyFacts and schedule handler.
    const scheduleDef = platform.actions.get("broadcasts.campaign.schedule");
    const scheduledAt = new Date(Date.now() + 60_000).toISOString();
    await assert.rejects(
      () =>
        connection.db.transaction(async (tx) =>
          scheduleDef.approvalPolicyFacts!(
            { id: camp.id, scheduledAt },
            {
              ...ownerP,
              tx,
              prepared: {
                audienceId: audience.id,
                totalMatchedCrm: 0,
                candidates: [],
                evaluatedAt: new Date().toISOString(),
                audienceDefinitionHash: "0".repeat(64),
              },
            },
          ),
        ),
      (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // 2. Concurrent campaign/audience update is blocked while loadCampaignPolicyFacts holds its row locks.
    await connection.db.transaction(async (tx) => {
      await scheduleDef.approvalPolicyFacts!(
        { id: camp.id, scheduledAt },
        { ...ownerP, tx, prepared: { candidates: [] } },
      );

      await assert.rejects(
        () =>
          connection.db.transaction(async (concurrentTx) => {
            await concurrentTx.execute(sql`set local lock_timeout = '50ms'`);
            await concurrentTx
              .update(broadcastCampaigns)
              .set({ name: "Race Campaign" })
              .where(
                and(
                  eq(broadcastCampaigns.organizationId, org),
                  eq(broadcastCampaigns.id, camp.id),
                ),
              );
          }),
        (err: unknown) => {
          const cause =
            err instanceof Error
              ? (err.cause as { code?: string; message?: string } | undefined)
              : undefined;
          return (
            cause?.code === "55P03" ||
            Boolean(cause?.message?.includes("lock timeout"))
          );
        },
      );

      await assert.rejects(
        () =>
          connection.db.transaction(async (concurrentTx) => {
            await concurrentTx.execute(sql`set local lock_timeout = '50ms'`);
            await concurrentTx.execute(sql`
              update broadcast_audiences
              set name = 'Race Audience'
              where organization_id = ${org} and id = ${audience.id}
            `);
          }),
        (err: unknown) => {
          const cause =
            err instanceof Error
              ? (err.cause as { code?: string; message?: string } | undefined)
              : undefined;
          return (
            cause?.code === "55P03" ||
            Boolean(cause?.message?.includes("lock timeout"))
          );
        },
      );
    });
  },
);

test(
  "broadcasts Wave 3B: grant recipient cap prevents over-delivery, scheduled pause->resume works, and manual policy_revoked recovery preserves existing deliveries",
  { skip },
  async () => {
    const org = `bcast-w3b-${randomUUID()}`;
    const ownerId = `w3b-owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);
    await setWorkspaceAppEnabled(connection.db, org, "crm", true);

    const compId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: compId,
      name: "Wave 3B Co",
    });
    await connection.db.insert(contacts).values([
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "Cap One",
        email: "cap1@launch.test",
        companyId: compId,
        attributes: { town: "Westport" },
      },
      {
        organizationId: org,
        id: randomUUID(),
        displayName: "Cap Two",
        email: "cap2@launch.test",
        companyId: compId,
        attributes: { town: "Westport" },
      },
    ]);

    const personalAiTokenId = randomUUID();
    await connection.db.insert(personalMcpTokens).values({
      organizationId: org,
      id: personalAiTokenId,
      userId: ownerId,
      name: "Wave3B AI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });

    const sentEmails: string[] = [];
    const emailPort: EmailOutbound = {
      provider: "resend",
      async send({ message }) {
        sentEmails.push(message.to);
        return {
          status: "sent",
          providerMessageId: `<w3b-${randomUUID()}@resend.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    const platform = createPlatform(connection.db, {
      emailPort,
      publicUrl: "https://w3b.example.test",
      withCrmSearch: true,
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
          tokenId: personalAiTokenId,
          name: "Wave3B AI",
          authMethod: "token",
        },
      },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "news@mail.w3b.test" },
        secrets: {
          emailApiKey: "mail-key-w3b",
          unsubscribeSigningSecret: `v1:${randomBytes(32).toString("base64url")}`,
        },
      },
      ownerP,
      randomUUID(),
    );
    const sender = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "sender-w3b",
          label: "Wave3B Sender",
          providerKind: "resend",
          fromAddress: "news@mail.w3b.test",
          dkimSelectors: ["resend"],
          apiKey: "re_w3b_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: sender.id },
        ownerP,
        randomUUID(),
      ),
    );

    // Only cap1 has DOI consent at schedule time (cap2 confirms later!).
    await platform.runtime.execute(
      "broadcasts.consent.record",
      {
        email: "cap1@launch.test",
        topicKey: "town_news",
        proofKind: "api_double_opt_in",
        consentSource: "api:test",
      },
      ownerP,
      randomUUID(),
    );

    const audience = (await platform.runtime.execute(
      "broadcasts.audience.create",
      {
        name: "Wave3B Westport",
        slug: "w3b-westport",
        topicKey: "town_news",
        geoFilter: { cities: ["Westport"] },
      },
      ownerP,
      randomUUID(),
    )) as { id: string; version: number };

    const camp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Wave3B Budget Cap",
          subject: "Budget Check",
          bodyMarkdown: "Budget body",
          audienceId: audience.id,
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );

    const scheduleDef = platform.actions.get("broadcasts.campaign.schedule");
    const facts = await connection.db.transaction(async (tx) =>
      scheduleDef.approvalPolicyFacts!(
        { id: camp.id, scheduledAt: new Date(Date.now() + 60_000).toISOString() },
        { ...ownerP, tx, prepared: { candidates: [] } },
      ),
    );
    const audienceHash = facts["audienceDefinitionHash"] as string;
    const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();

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
              id: "tg-w3b-cap",
              name: "Wave3B Auto Grant",
              enabled: true,
              actor: { kind: "personal_ai", tokenId: personalAiTokenId },
              action: "broadcasts.campaign.schedule",
              mode: "auto",
              duration: "30d",
              expiresAt,
              budget: {
                maxExecutionsPerWindow: 10,
                windowHours: 24,
                maxRecipientsPerExecution: 1,
                maxRecipientsPerWindow: 10,
              },
              pinnedScope: {
                audienceDefinitionHash: audienceHash,
                senderIds: [sender.id],
                allowedRecipientScope: "pinned_audience",
              },
              createdByUserId: ownerId,
            },
          ],
        },
      },
      ownerP,
      randomUUID(),
    );

    // 1. Scheduled under Trust Grant reserves recipientCount = 1 (cap1 only).
    const futureScheduledAt = new Date(Date.now() + 60_000).toISOString();
    const scheduled = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.schedule",
        { id: camp.id, scheduledAt: futureScheduledAt },
        personalAiP,
        randomUUID(),
      ),
    );
    assert.equal(scheduled.status, "scheduled");
    assert.equal(scheduled.recipientCount, 1);

    // Pause -> resume while still scheduled preserves recipientCount=1 and executionAuthorizationId.
    const pausedScheduled = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.pause",
        { id: camp.id, expectedVersion: scheduled.version },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(pausedScheduled.status, "paused");
    const resumedScheduled = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.resume",
        { id: camp.id, expectedVersion: pausedScheduled.version },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(resumedScheduled.status, "scheduled");
    assert.equal(resumedScheduled.recipientCount, 1);

    // Advance scheduledAt into the past so the worker promotes the campaign.
    await connection.db
      .update(broadcastCampaigns)
      .set({ scheduledAt: new Date(Date.now() - 5_000) })
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, camp.id),
        ),
      );

    // 2. cap2 gains consent before promotion -> eligible grows to 2 (> reserved 1) -> fails closed into paused_policy_revoked.
    await platform.runtime.execute(
      "broadcasts.consent.record",
      {
        email: "cap2@launch.test",
        topicKey: "town_news",
        proofKind: "api_double_opt_in",
        consentSource: "api:test",
      },
      ownerP,
      randomUUID(),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      runBroadcastsDeliveryOnce(
        {
          runtime: platform.runtime,
          db: connection.db,
          ports: platform.ports,
          bus: platform.bus,
          config: { publicUrl: "https://w3b.example.test" },
        },
        org,
      ),
    );
    assert.equal(sentEmails.length, 0);
    const overBudgetPaused = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: camp.id },
        ownerP,
      ),
    );
    assert.equal(overBudgetPaused.status, "paused_policy_revoked");

    // 3. Manual resume on legacy paused_policy_revoked campaign with existing materialized deliveries does not expand to newly joined contacts.
    const legacyCompId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: legacyCompId,
      name: "Legacy Paused Co",
    });
    await connection.db.insert(contacts).values({
      organizationId: org,
      id: randomUUID(),
      displayName: "Legacy One",
      email: "legacy1@launch.test",
      companyId: legacyCompId,
      attributes: {},
    });
    const legacyCamp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Wave3B Legacy Paused",
          subject: "Legacy Subject",
          bodyMarkdown: "Legacy Body",
          audienceFilter: {
            companyIds: [legacyCompId],
            requireEmailOptIn: false,
          },
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "broadcasts.consent.record",
      {
        email: "legacy1@launch.test",
        topicKey: "marketing",
        proofKind: "api_double_opt_in",
        consentSource: "api:test",
      },
      ownerP,
      randomUUID(),
    );
    const legacySending = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: legacyCamp.id },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(legacySending.recipientCount, 1);
    // Simulate mid-flight policy revocation AND a newly added eligible contact before manual recovery.
    await connection.db
      .update(broadcastCampaigns)
      .set({ status: "paused_policy_revoked" })
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, legacyCamp.id),
        ),
      );
    await connection.db.insert(contacts).values({
      organizationId: org,
      id: randomUUID(),
      displayName: "Legacy Two",
      email: "legacy2@launch.test",
      companyId: legacyCompId,
      attributes: {},
    });
    await platform.runtime.execute(
      "broadcasts.consent.record",
      {
        email: "legacy2@launch.test",
        topicKey: "marketing",
        proofKind: "api_double_opt_in",
        consentSource: "api:test",
      },
      ownerP,
      randomUUID(),
    );

    const legacyBeforeResume = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: legacyCamp.id },
        ownerP,
      ),
    );
    await platform.runtime.execute(
      "broadcasts.campaign.send",
      { id: legacyCamp.id, expectedVersion: legacyBeforeResume.version },
      ownerP,
      randomUUID(),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      runBroadcastsDeliveryOnce(
        {
          runtime: platform.runtime,
          db: connection.db,
          ports: platform.ports,
          bus: platform.bus,
          config: { publicUrl: "https://w3b.example.test" },
        },
        org,
      ),
    );
    assert.deepEqual(sentEmails, ["legacy1@launch.test"]);
  },
);

test(
  "broadcasts persists resolved default sender on grant-scheduled campaigns and supports resume on paused deferred segmented campaigns",
  { skip },
  async () => {
    const org = `bcast-r2-${randomUUID()}`;
    const ownerId = `r2-owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);
    await setWorkspaceAppEnabled(connection.db, org, "crm", true);

    const compId = randomUUID();
    await connection.db.insert(companies).values({
      organizationId: org,
      id: compId,
      name: "Round 2 Co",
    });
    await connection.db.insert(contacts).values({
      organizationId: org,
      id: randomUUID(),
      displayName: "Round2 One",
      email: "r2@launch.test",
      companyId: compId,
      attributes: { town: "Westport" },
    });

    const personalAiTokenId = randomUUID();
    await connection.db.insert(personalMcpTokens).values({
      organizationId: org,
      id: personalAiTokenId,
      userId: ownerId,
      name: "Round2 AI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });

    const sentFroms: string[] = [];
    const emailPort: EmailOutbound = {
      provider: "resend",
      async send({ message }) {
        sentFroms.push(message.from);
        return {
          status: "sent",
          providerMessageId: `<r2-${randomUUID()}@resend.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    const platform = createPlatform(connection.db, {
      emailPort,
      publicUrl: "https://r2.example.test",
      withCrmSearch: true,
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
          tokenId: personalAiTokenId,
          name: "Round2 AI",
          authMethod: "token",
        },
      },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "sender-a@mail.r2.test" },
        secrets: {
          emailApiKey: "mail-key-r2",
          unsubscribeSigningSecret: `v1:${randomBytes(32).toString("base64url")}`,
        },
      },
      ownerP,
      randomUUID(),
    );
    const senderA = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "sender-a",
          label: "Sender A",
          providerKind: "resend",
          fromAddress: "sender-a@mail.r2.test",
          dkimSelectors: ["resend"],
          apiKey: "re_a_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    const senderB = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "sender-b",
          label: "Sender B",
          providerKind: "resend",
          fromAddress: "sender-b@mail.r2.test",
          dkimSelectors: ["resend"],
          apiKey: "re_b_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    await withDnsResolver(offlineBroadcastDns, async () => {
      await platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: senderA.id },
        ownerP,
        randomUUID(),
      );
      await platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: senderB.id },
        ownerP,
        randomUUID(),
      );
    });

    await platform.runtime.execute(
      "broadcasts.consent.record",
      {
        email: "r2@launch.test",
        topicKey: "town_news",
        proofKind: "api_double_opt_in",
        consentSource: "api:test",
      },
      ownerP,
      randomUUID(),
    );
    const audience = (await platform.runtime.execute(
      "broadcasts.audience.create",
      {
        name: "Round2 Westport",
        slug: "r2-westport",
        topicKey: "town_news",
        geoFilter: { cities: ["Westport"] },
      },
      ownerP,
      randomUUID(),
    )) as { id: string };

    // 1. Campaign created with null sender resolves default senderA at schedule time and persists it.
    const camp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Null Sender Grant Camp",
          subject: "Pinned Sender A",
          bodyMarkdown: "Body",
          audienceId: audience.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(camp.broadcastSenderId, null);
    assert.equal(camp.fromEmail, null);

    const scheduleDef = platform.actions.get("broadcasts.campaign.schedule");
    const facts = await connection.db.transaction(async (tx) =>
      scheduleDef.approvalPolicyFacts!(
        { id: camp.id, scheduledAt: new Date(Date.now() + 60_000).toISOString() },
        { ...ownerP, tx, prepared: { candidates: [] } },
      ),
    );
    const audienceHash = facts["audienceDefinitionHash"] as string;
    const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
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
              id: "tg-sender-a-pin",
              name: "Pin Sender A",
              enabled: true,
              actor: { kind: "personal_ai", tokenId: personalAiTokenId },
              action: "broadcasts.campaign.schedule",
              mode: "auto",
              duration: "30d",
              expiresAt,
              budget: {
                maxExecutionsPerWindow: 5,
                windowHours: 24,
                maxRecipientsPerExecution: 50,
                maxRecipientsPerWindow: 100,
              },
              pinnedScope: {
                audienceDefinitionHash: audienceHash,
                senderIds: [senderA.id],
                allowedRecipientScope: "pinned_audience",
              },
              createdByUserId: ownerId,
            },
          ],
        },
      },
      ownerP,
      randomUUID(),
    );

    const scheduled = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.schedule",
        { id: camp.id, scheduledAt: new Date(Date.now() - 5_000).toISOString() },
        personalAiP,
        randomUUID(),
      ),
    );
    assert.equal(scheduled.broadcastSenderId, senderA.id);
    assert.equal(scheduled.fromEmail, "sender-a@mail.r2.test");

    // Mutate workspace defaultFromEmail from A -> B before dispatch; delivery must still NEVER send via B.
    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "sender-b@mail.r2.test" },
      },
      ownerP,
      randomUUID(),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      runBroadcastsDeliveryOnce(
        {
          runtime: platform.runtime,
          db: connection.db,
          ports: platform.ports,
          bus: platform.bus,
          config: { publicUrl: "https://r2.example.test" },
        },
        org,
      ),
    );
    assert.deepEqual(sentFroms, ["sender-a@mail.r2.test"]);

    // Even if broadcastSenderId/fromEmail were cleared on a grant-backed campaign, worker refuses to swap to default B.
    const campUnpersisted = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Null Sender Refuses Default Swap",
          subject: "No Swap",
          bodyMarkdown: "Body",
          audienceId: audience.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "sender-a@mail.r2.test" },
      },
      ownerP,
      randomUUID(),
    );
    await platform.runtime.execute(
      "broadcasts.campaign.schedule",
      { id: campUnpersisted.id, scheduledAt: new Date(Date.now() - 5_000).toISOString() },
      personalAiP,
      randomUUID(),
    );
    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "sender-b@mail.r2.test" },
      },
      ownerP,
      randomUUID(),
    );
    // Simulate a legacy row where sender fields were null despite executionAuthorizationId -> pauses to paused_policy_revoked instead of sending via B.
    await connection.db
      .update(broadcastCampaigns)
      .set({ broadcastSenderId: null, fromEmail: null })
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, campUnpersisted.id),
        ),
      );
    await withDnsResolver(offlineBroadcastDns, () =>
      runBroadcastsDeliveryOnce(
        {
          runtime: platform.runtime,
          db: connection.db,
          ports: platform.ports,
          bus: platform.bus,
          config: { publicUrl: "https://r2.example.test" },
        },
        org,
      ),
    );
    assert.deepEqual(sentFroms, ["sender-a@mail.r2.test"]);
    const refusedSwap = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: campUnpersisted.id },
        ownerP,
      ),
    );
    assert.equal(refusedSwap.status, "paused_policy_revoked");

    // 2. broadcasts.campaign.resume succeeds on paused deferred segmented campaign via prepareOutsideTx.
    const campResumeSeg = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Paused Deferred Segmented",
          subject: "Resume Segmented",
          bodyMarkdown: "Body",
          audienceId: audience.id,
          broadcastSenderId: senderA.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    await connection.db
      .update(broadcastCampaigns)
      .set({
        status: "paused",
        pausedAt: new Date(),
        scheduledAt: new Date(Date.now() + 60_000),
      })
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, campResumeSeg.id),
        ),
      );
    const resumedSeg = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.resume",
        { id: campResumeSeg.id, expectedVersion: campResumeSeg.version },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(resumedSeg.status, "scheduled");
  },
);

test(
  "broadcasts enforces immutable authorization factsJson in handlers and workers and rejects backdated Trust Grant budget bypass",
  { skip },
  async () => {
    const org = `bcast-r3-${randomUUID()}`;
    const ownerId = `r3-owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);
    await setWorkspaceAppEnabled(connection.db, org, "crm", true);

    const personalAiTokenId = randomUUID();
    await connection.db.insert(personalMcpTokens).values({
      organizationId: org,
      id: personalAiTokenId,
      userId: ownerId,
      name: "Round3 AI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });

    const sentEmails: string[] = [];
    const emailPort: EmailOutbound = {
      provider: "resend",
      async send({ message }) {
        sentEmails.push(message.to);
        return {
          status: "sent",
          providerMessageId: `<r3-${randomUUID()}@resend.test>`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    const platform = createPlatform(connection.db, {
      emailPort,
      publicUrl: "https://r3.example.test",
      withCrmSearch: true,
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
          tokenId: personalAiTokenId,
          name: "Round3 AI",
          authMethod: "token",
        },
      },
      permissions: [...rolePermissions.owner],
    };

    await platform.runtime.execute(
      "workspace.app.configure",
      {
        appId: "broadcasts",
        config: { defaultFromEmail: "sender-a@mail.r3.test" },
        secrets: {
          emailApiKey: "mail-key-r3",
          unsubscribeSigningSecret: `v1:${randomBytes(32).toString("base64url")}`,
        },
      },
      ownerP,
      randomUUID(),
    );
    const senderA = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "r3-sender-a",
          label: "R3 Sender A",
          providerKind: "resend",
          fromAddress: "sender-a@mail.r3.test",
          dkimSelectors: ["resend"],
          apiKey: "re_r3_a_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    const senderB = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "r3-sender-b",
          label: "R3 Sender B",
          providerKind: "resend",
          fromAddress: "sender-b@mail.r3.test",
          dkimSelectors: ["resend"],
          apiKey: "re_r3_b_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    await withDnsResolver(offlineBroadcastDns, async () => {
      await platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: senderA.id },
        ownerP,
        randomUUID(),
      );
      await platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: senderB.id },
        ownerP,
        randomUUID(),
      );
    });

    await connection.db.insert(contacts).values({
      organizationId: org,
      id: randomUUID(),
      displayName: "Round3 C1",
      email: "r3-c1@launch.test",
    });
    await platform.runtime.execute(
      "broadcasts.consent.record",
      {
        email: "r3-c1@launch.test",
        topicKey: "r3_news",
        proofKind: "api_double_opt_in",
        consentSource: "api:test",
      },
      ownerP,
      randomUUID(),
    );

    const scheduleDef = platform.actions.get("broadcasts.campaign.schedule");
    const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();

    const camp1 = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "R3 Budget Cap Camp 1",
          subject: "Cap 1",
          bodyMarkdown: "Body 1",
          topicKey: "r3_news",
          broadcastSenderId: senderA.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    const facts1 = await connection.db.transaction(async (tx) =>
      scheduleDef.approvalPolicyFacts!(
        { id: camp1.id, scheduledAt: new Date(Date.now() + 60_000).toISOString() },
        { ...ownerP, tx, prepared: { candidates: [] } },
      ),
    );
    const audienceHash = facts1["audienceDefinitionHash"] as string;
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
              id: "tg-r3-budget",
              name: "R3 1-Recipient Window Grant",
              enabled: true,
              actor: { kind: "personal_ai", tokenId: personalAiTokenId },
              action: "broadcasts.campaign.schedule",
              mode: "auto",
              duration: "30d",
              expiresAt,
              budget: {
                maxExecutionsPerWindow: 5,
                windowHours: 24,
                maxRecipientsPerExecution: 5,
                maxRecipientsPerWindow: 1,
              },
              pinnedScope: {
                audienceDefinitionHash: audienceHash,
                senderIds: [senderA.id],
                allowedRecipientScope: "pinned_audience",
              },
              createdByUserId: ownerId,
            },
          ],
        },
      },
      ownerP,
      randomUUID(),
    );

    // 1. Schedule camp1 (1 recipient) -> consumes the 1-recipient 24h budget.
    const scheduledCamp1 = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.schedule",
        {
          id: camp1.id,
          scheduledAt: new Date(Date.now() - 1_000).toISOString(),
        },
        personalAiP,
        randomUUID(),
      ),
    );
    assert.equal(scheduledCamp1.status, "scheduled");
    assert.equal(scheduledCamp1.recipientCount, 1);
    const [camp1Row] = await connection.db
      .select()
      .from(broadcastCampaigns)
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, camp1.id),
        ),
      )
      .limit(1);
    assert.ok(camp1Row?.executionAuthorizationId);

    // 2. Backdating camp1's submission window (created_at / window_start_at / window_end_at)
    // while keeping scheduled_for_at in the current delivery window proves the clamped
    // delivery-window check itself blocks a 2nd backdated scheduledAt (now - 72h) request.
    await connection.db.execute(sql`
      UPDATE workspace_grant_reservations
      SET
        created_at = NOW() - INTERVAL '72 hours',
        window_start_at = NOW() - INTERVAL '96 hours',
        window_end_at = NOW() - INTERVAL '72 hours'
      WHERE organization_id = ${org}
    `);

    const campBackdated = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "R3 Backdated Bypass",
          subject: "Backdated",
          bodyMarkdown: "Body",
          topicKey: "r3_news",
          broadcastSenderId: senderA.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    const backdatedOutcome = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.schedule",
        {
          id: campBackdated.id,
          scheduledAt: new Date(Date.now() - 72 * 3_600_000).toISOString(),
        },
        personalAiP,
        randomUUID(),
      ),
    );
    assert.equal(backdatedOutcome.status, "pending_approval");

    // 3. Worker refuses promotion if live consent growth pushes recipient count past auth.factsJson.recipientCount (1).
    await connection.db.insert(contacts).values({
      organizationId: org,
      id: randomUUID(),
      displayName: "Round3 C2",
      email: "r3-c2@launch.test",
    });
    await platform.runtime.execute(
      "broadcasts.consent.record",
      {
        email: "r3-c2@launch.test",
        topicKey: "r3_news",
        proofKind: "api_double_opt_in",
        consentSource: "api:test",
      },
      ownerP,
      randomUUID(),
    );
    await withDnsResolver(offlineBroadcastDns, () =>
      runBroadcastsDeliveryOnce(
        {
          runtime: platform.runtime,
          db: connection.db,
          ports: platform.ports,
          bus: platform.bus,
          config: { publicUrl: "https://r3.example.test" },
        },
        org,
      ),
    );
    assert.equal(sentEmails.length, 0);
    const camp1PausedGrowth = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: camp1.id },
        ownerP,
      ),
    );
    assert.equal(camp1PausedGrowth.status, "paused_policy_revoked");

    // 4. Handler fails closed with CONFLICT if resolved recipients > auth.factsJson.recipientCount or sender diverges from auth.factsJson.senderId.
    await connection.db
      .update(broadcastCampaigns)
      .set({ status: "draft", pausedAt: null, scheduledAt: null })
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, camp1.id),
        ),
      );
    await assert.rejects(
      connection.db.transaction(async (tx) =>
        scheduleDef.handler(
          {
            id: camp1.id,
            scheduledAt: new Date(Date.now() + 60_000).toISOString(),
          },
          {
            organizationId: org,
            actor: personalAiP.actor,
            permissions: [...personalAiP.permissions],
            tx,
            executionAuthorizationId: camp1Row.executionAuthorizationId!,
            touch: () => {},
          },
        ),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Also verify senderId mismatch against auth.factsJson.senderId fails closed in handler (CONFLICT) and worker (paused_policy_revoked).
    await connection.db
      .update(broadcastCampaigns)
      .set({ broadcastSenderId: senderB.id, fromEmail: "sender-b@mail.r3.test" })
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, camp1.id),
        ),
      );
    await assert.rejects(
      connection.db.transaction(async (tx) =>
        scheduleDef.handler(
          {
            id: camp1.id,
            scheduledAt: new Date(Date.now() + 60_000).toISOString(),
          },
          {
            organizationId: org,
            actor: personalAiP.actor,
            permissions: [...personalAiP.permissions],
            tx,
            executionAuthorizationId: camp1Row.executionAuthorizationId!,
            touch: () => {},
          },
        ),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // Re-put camp1 into scheduled status with senderB while auth.factsJson pins senderA -> worker must pause instead of sending.
    await connection.db
      .update(broadcastCampaigns)
      .set({
        status: "scheduled",
        scheduledAt: new Date(Date.now() - 1_000),
        pausedAt: null,
        recipientCount: 2,
      })
      .where(
        and(
          eq(broadcastCampaigns.organizationId, org),
          eq(broadcastCampaigns.id, camp1.id),
        ),
      );
    await withDnsResolver(offlineBroadcastDns, () =>
      runBroadcastsDeliveryOnce(
        {
          runtime: platform.runtime,
          db: connection.db,
          ports: platform.ports,
          bus: platform.bus,
          config: { publicUrl: "https://r3.example.test" },
        },
        org,
      ),
    );
    assert.equal(sentEmails.length, 0);
    const camp1PausedSender = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: camp1.id },
        ownerP,
      ),
    );
    assert.equal(camp1PausedSender.status, "paused_policy_revoked");
  },
);
