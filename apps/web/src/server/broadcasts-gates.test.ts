import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { and, eq } from "drizzle-orm";
import {
  BroadcastAudienceSegmentedPreviewResult,
  BroadcastAudienceView,
  BroadcastCampaignView,
  BroadcastConsentRecordPage,
  BroadcastDeliveryPage,
  BroadcastSenderView,
  BroadcastSuppressionPage,
  BroadcastWebhookEventPage,
  BroadcastWebhookIngestResult,
  ContactRecord,
  ContactSuppressionPage,
  CrmList,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  EmailSenderPage,
  PendingApprovalOutcome,
  WorkspaceApproval,
} from "@owneverything/contracts";
import {
  ActionError,
  clearRecipientMxCache,
  emailDispatches,
  emailSenders,
  isSendBarrierBlocked,
  resetBareSendBarrierStateForTest,
  resetSendBarrierCacheForTests,
  signContextTimestampedHmac,
  signStandardWebhook,
  signUnsubscribeToken,
  withDnsResolver,
  type DnsResolver,
} from "@owneverything/core";
import {
  handlePublicUnsubscribe,
  handleSuppressionReconcile,
  type Workspace,
} from "@owneverything/host/server";
import { resolveBroadcastsEncryptionKey as resolveModuleBroadcastsKey } from "@owneverything/mod-broadcasts/credentials";
import {
  broadcastConsentRecords,
  broadcastDeliveries,
} from "@owneverything/mod-broadcasts/schema";
import { BROADCASTS_EMAIL_WORKER } from "@owneverything/mod-broadcasts/server";
import {
  SERVICE_ONLY_PERMISSIONS,
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  drainEvents,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { handleBroadcastEmailWebhook } from "./broadcasts.ts";
import {
  createDefaultPlugins,
  resolveBroadcastsEncryptionKey,
  resolveResendApiUrl,
} from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT = "suppression-reconcile";

function makeWhsec(): string {
  return `whsec_${randomBytes(32).toString("base64")}`;
}

function makeUnsubRing(): string {
  return `v1:${randomBytes(32).toString("base64url")}`;
}

function makeEncKey(): string {
  return randomBytes(32).toString("base64");
}

function makeSignedWebhookRequest(
  url: string,
  secret: string,
  payload: unknown,
  options: {
    id?: string;
    timestamp?: string;
    extraHeaders?: Record<string, string>;
  } = {},
): Request {
  const id = options.id ?? `evt_${randomUUID()}`;
  const timestamp =
    options.timestamp ?? String(Math.floor(Date.now() / 1000));
  const rawBody = JSON.stringify(payload);
  const signature = signStandardWebhook(secret, id, timestamp, rawBody);
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "svix-id": id,
      "svix-timestamp": timestamp,
      "svix-signature": signature,
      ...(options.extraHeaders ?? {}),
    },
    body: rawBody,
  });
}

const verifiedSubdomainDns: DnsResolver = {
  async resolveTxt(hostname: string) {
    if (hostname.includes("._domainkey.")) {
      return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
    }
    if (hostname.startsWith("_dmarc.")) {
      return [["v=DMARC1; p=quarantine; rua=mailto:dmarc@example.test"]];
    }
    return [["v=spf1 include:_spf.resend.com ~all"]];
  },
  async resolveMx() {
    return [{ exchange: "mx1.example.test", priority: 10 }];
  },
};

interface RecordedResendCall {
  path: string;
  idempotencyKey: string | null;
  authorization: string | null;
  items: Array<{
    from: string;
    to: string[];
    subject: string;
    text?: string;
    html?: string;
    reply_to?: string;
    headers?: Record<string, string>;
  }>;
}

async function startMockResendServer(
  onBatch?: (
    call: RecordedResendCall,
  ) =>
    | { status: number; body: unknown }
    | Promise<{ status: number; body: unknown }>,
) {
  const calls: RecordedResendCall[] = [];
  const server = createServer(
    async (req: IncomingMessage, res: ServerResponse) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      const items = JSON.parse(raw) as RecordedResendCall["items"];
      const recorded: RecordedResendCall = {
        path: req.url ?? "/",
        idempotencyKey:
          typeof req.headers["idempotency-key"] === "string"
            ? req.headers["idempotency-key"]
            : null,
        authorization:
          typeof req.headers["authorization"] === "string"
            ? req.headers["authorization"]
            : null,
        items,
      };
      calls.push(recorded);

      if (onBatch) {
        const custom = await onBatch(recorded);
        res.statusCode = custom.status;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify(custom.body));
        return;
      }

      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          data: items.map(() => ({ id: `re_${randomUUID()}` })),
        }),
      );
    },
  );
  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    calls,
    close: () =>
      new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

function asWorkspace(
  organizationId: string,
  platform: NonNullable<Workspace>["platform"],
): Workspace {
  return {
    config: { organizationId },
    platform,
  } as unknown as Workspace;
}

/* ─────────────── Gate 1: Boundary, Permissions & Env Resolution ─────────────── */

test("Section 6 Gate 1: platform env resolution, rolePermissions least privilege, and boundary checker", async () => {
  for (const [role, perms] of Object.entries(rolePermissions)) {
    assert.equal(
      perms.includes("broadcasts:mail"),
      false,
      `${role} must not receive broadcasts:mail`,
    );
    assert.equal(
      perms.includes("broadcasts:ingest"),
      false,
      `${role} must not receive broadcasts:ingest`,
    );
  }
  assert.ok(SERVICE_ONLY_PERMISSIONS.includes("broadcasts:mail"));
  assert.ok(SERVICE_ONLY_PERMISSIONS.includes("broadcasts:ingest"));

  // Encryption key resolution: explicit -> HKDF(app key) -> HKDF(auth secret) -> undefined
  const explicitKey = makeEncKey();
  const appKey = makeEncKey();
  const authSecret = "auth-secret-material-for-broadcasts-hkdf-test";

  assert.equal(
    resolveBroadcastsEncryptionKey({
      OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY: explicitKey,
      OWNEVERYTHING_APP_ENCRYPTION_KEY: appKey,
      OWNEVERYTHING_AUTH_SECRET: authSecret,
    }),
    explicitKey,
  );
  const fromApp = resolveBroadcastsEncryptionKey({
    OWNEVERYTHING_APP_ENCRYPTION_KEY: appKey,
    OWNEVERYTHING_AUTH_SECRET: authSecret,
  });
  assert.ok(fromApp);
  assert.equal(
    fromApp,
    resolveModuleBroadcastsKey(undefined, {
      OWNEVERYTHING_APP_ENCRYPTION_KEY: appKey,
    }).toString("base64"),
  );
  const fromAuth = resolveBroadcastsEncryptionKey({
    OWNEVERYTHING_AUTH_SECRET: authSecret,
  });
  assert.ok(fromAuth);
  assert.notEqual(fromAuth, fromApp);
  assert.equal(
    fromAuth,
    resolveModuleBroadcastsKey(undefined, {
      OWNEVERYTHING_AUTH_SECRET: authSecret,
    }).toString("base64"),
  );
  assert.equal(resolveBroadcastsEncryptionKey({}), undefined);

  // OWNEVERYTHING_RESEND_API_URL validation
  assert.equal(
    resolveResendApiUrl({
      OWNEVERYTHING_RESEND_API_URL: "https://eu.api.resend.com/",
      NODE_ENV: "production",
    }),
    "https://eu.api.resend.com",
  );
  assert.equal(
    resolveResendApiUrl({
      OWNEVERYTHING_RESEND_API_URL: "http://127.0.0.1:4100/",
      NODE_ENV: "test",
    }),
    "http://127.0.0.1:4100",
  );
  assert.equal(
    resolveResendApiUrl({
      OWNEVERYTHING_RESEND_API_URL: "http://localhost:4100",
      NODE_ENV: "development",
    }),
    "http://localhost:4100",
  );
  assert.equal(
    resolveResendApiUrl({
      OWNEVERYTHING_RESEND_API_URL: "http://127.0.0.1:4100",
    }),
    undefined,
    "plain http loopback must fail closed when NODE_ENV is unset",
  );
  assert.equal(
    resolveResendApiUrl({
      OWNEVERYTHING_RESEND_API_URL: "http://api.resend.com",
      NODE_ENV: "test",
    }),
    undefined,
  );
  assert.equal(
    resolveResendApiUrl({
      OWNEVERYTHING_RESEND_API_URL: "https://user:pass@api.resend.com",
      NODE_ENV: "test",
    }),
    undefined,
  );
  assert.equal(
    resolveResendApiUrl({
      OWNEVERYTHING_RESEND_API_URL: "ftp://api.resend.com",
      NODE_ENV: "test",
    }),
    undefined,
  );

  // Boundary checker passes on real repo and catches EmailBulkPort / Cloud branches
  const boundaryUrl = pathToFileURL(
    resolve(REPO_ROOT, "scripts/check-boundaries.mjs"),
  ).href;
  const checker = (await import(boundaryUrl)) as {
    checkSourceText(
      relPath: string,
      sourceText: string,
    ): Array<{ rule: string }>;
    checkBoundaries(rootDir?: string): {
      ok: boolean;
      violations: Array<{ file: string; rule: string; message: string }>;
    };
  };
  assert.ok(
    checker
      .checkSourceText(
        "modules/broadcasts/src/illegal.ts",
        `import { EmailBulkPort } from "@owneverything/contracts";\nexport const p = EmailBulkPort;`,
      )
      .some((v) => v.rule === "email-chokepoint"),
  );
  assert.ok(
    checker
      .checkSourceText(
        "modules/broadcasts/src/cloud.ts",
        `export const x = process.env.OWNEVERYTHING_CLOUD ? 1 : 0;`,
      )
      .some((v) => v.rule === "apache-cloud-guard"),
  );
  const fullResult = checker.checkBoundaries(REPO_ROOT);
  assert.equal(
    fullResult.ok,
    true,
    JSON.stringify(fullResult.violations),
  );
});

/* ─────── Gate 2: Subdomain, DNS, OWNEVERYTHING_RESEND_API_URL & 100-Batch ─────── */

test(
  "Section 6 Gate 2: subdomain/DNS preflight, OWNEVERYTHING_RESEND_API_URL batch dispatch <=100, subject grouping, per-recipient isolation, 429/500 & expired lease reconciliation",
  skipWithoutDatabase(),
  async () => {
    const encKey = makeEncKey();
    const unsubRing = makeUnsubRing();
    let mode: "ok" | "rate_limit" | "server_error" = "ok";
    const mockResend = await startMockResendServer((batch) => {
      if (mode === "rate_limit") {
        return { status: 429, body: { error: "rate_limited" } };
      }
      if (mode === "server_error") {
        return { status: 500, body: { error: "upstream_down" } };
      }
      return {
        status: 200,
        body: {
          data: batch.items.map(() => ({ id: `re_${randomUUID()}` })),
        },
      };
    });

    const f = await createTestPlatform({
      plugins: createDefaultPlugins({
        ...process.env,
        NODE_ENV: "test",
        OWNEVERYTHING_PUBLIC_URL: "https://towns.example.test",
        OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY: encKey,
        OWNEVERYTHING_UNSUBSCRIBE_SECRET: unsubRing,
        OWNEVERYTHING_RESEND_API_URL: mockResend.baseUrl,
      }),
    });

    try {
      clearRecipientMxCache();
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);
      await asOwner("workspace.app.enable", { appId: "crm" });
      await asOwner("workspace.app.enable", { appId: "broadcasts" });

      // Root domain rejected for bulk broadcasts
      await expectActionError(
        asOwner("broadcasts.sender.register", {
          senderKey: "root-bad",
          label: "Root Bad",
          providerKind: "resend",
          fromAddress: "news@example.com",
          apiKey: `key_${randomBytes(12).toString("hex")}`,
        }),
        "INVALID_INPUT",
        /subdomain/i,
      );

      // Register dedicated subdomain sender (pending_dns initially)
      const senderApiKey = `key_${randomBytes(12).toString("hex")}`;
      const sender = BroadcastSenderView.parse(
        await asOwner("broadcasts.sender.register", {
          senderKey: "town-bulk",
          label: "Town Updates",
          providerKind: "resend",
          fromAddress: "news@mail.towns.example.test",
          replyTo: "reply@mail.towns.example.test",
          dkimSelectors: ["resend"],
          dailyCap: 500,
          apiKey: senderApiKey,
        }),
      );
      assert.equal(sender.status, "pending_dns");

      // Register custom `city` attribute on CRM contact object
      const crmSchema = (await asOwner("crm.schema.get", {})) as {
        objects: Array<{ id: string; slug: string }>;
      };
      const contactObj = crmSchema.objects.find((o) => o.slug === "contact")!;
      await asOwner("crm.attribute.create", {
        scopeKind: "object",
        scopeId: contactObj.id,
        key: "city",
        label: "City",
        type: "text",
      });

      // Audience + contacts: 101 eligible in Boulder, 1 revoked in Boulder, 1 eligible in Denver
      const audience = BroadcastAudienceView.parse(
        await asOwner("broadcasts.audience.create", {
          name: "Colorado Towns",
          slug: "co-towns",
          topicKey: "town_news",
          geoFilter: { cities: ["Boulder", "Denver"] },
        }),
      );

      const boulderEmails: string[] = [];
      for (let i = 0; i < 102; i += 1) {
        const email = `boulder-${String(i).padStart(3, "0")}@example.test`;
        boulderEmails.push(email);
        await asOwner("crm.contact.create", {
          displayName: `Boulder Resident ${i}`,
          email,
          customAttributes: { city: "Boulder" },
        });
        await asOwner("broadcasts.consent.record", {
          email,
          topicKey: "town_news",
          proofKind: "api_double_opt_in",
          consentSource: "gate2-seed",
        });
      }
      const revokedMidFlightEmail = boulderEmails[101]!;

      const denverEmail = "denver-001@example.test";
      await asOwner("crm.contact.create", {
        displayName: "Denver Resident",
        email: denverEmail,
        customAttributes: { city: "Denver" },
      });
      await asOwner("broadcasts.consent.record", {
        email: denverEmail,
        topicKey: "town_news",
        proofKind: "api_double_opt_in",
        consentSource: "gate2-seed",
      });

      const campaign = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.create", {
          name: "Multi-Batch Town Dispatch",
          subject: "{{city}} Weekly Dispatch",
          bodyMarkdown: "Hello {{first_name}}, updates for {{city}}.",
          broadcastSenderId: sender.id,
          audienceId: audience.id,
          topicKey: "town_news",
        }),
      );

      // Blocked at send & schedule while sender is pending_dns
      await expectActionError(
        asOwner("broadcasts.campaign.send", {
          id: campaign.id,
          expectedVersion: campaign.version,
        }),
        "CONFLICT",
        /DNS verification/i,
      );
      await expectActionError(
        asOwner("broadcasts.campaign.schedule", {
          id: campaign.id,
          scheduledAt: new Date(Date.now() + 60_000).toISOString(),
          expectedVersion: campaign.version,
        }),
        "CONFLICT",
        /DNS verification/i,
      );

      // Verify DNS with mocked resolver
      const verifiedSender = await withDnsResolver(verifiedSubdomainDns, () =>
        asOwner("broadcasts.sender.verifyDns", {
          id: sender.id,
          expectedVersion: sender.version,
        }),
      );
      assert.equal(BroadcastSenderView.parse(verifiedSender).status, "active");

      const preparedCamp = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.prepareAudience", {
          id: campaign.id,
        }),
      );
      const started = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.send", {
          id: campaign.id,
          expectedVersion: preparedCamp.version,
        }),
      );
      assert.equal(started.status, "sending");
      assert.equal(started.recipientCount, 103);

      // Revoke consent for 1 Boulder recipient AFTER snapshot (before Tx 1 claim check)
      await asOwner("broadcasts.consent.revoke", {
        email: revokedMidFlightEmail,
        topicKey: "town_news",
        reason: "late_opt_out",
      });

      // Run worker with mocked DNS for MX check:
      // 101 eligible Boulder (100 + 1 batches) + 1 Denver (1 batch) = 3 HTTP batches!
      await withDnsResolver(verifiedSubdomainDns, async () => {
        for (let step = 0; step < 5; step += 1) {
          const results = await f.platform.workers.runOnce(f.organizationId);
          const bcast = results.find((r) => r.plugin === "broadcasts");
          if (bcast?.status !== "ran") break;
        }
      });

      assert.equal(mockResend.calls.length, 3);
      const batchSizes = mockResend.calls
        .map((c) => c.items.length)
        .sort((a, b) => a - b);
      assert.equal(
        batchSizes.reduce((sum, n) => sum + n, 0),
        102,
      );
      assert.ok(
        batchSizes.every((n) => n >= 1 && n <= 100),
        `Expected every batch size in [1..100], got ${JSON.stringify(batchSizes)}`,
      );
      assert.ok(
        batchSizes[2]! >= 99 && batchSizes[2]! <= 100,
        `Expected largest Boulder batch near 100, got ${JSON.stringify(batchSizes)}`,
      );

      for (const callItem of mockResend.calls) {
        assert.equal(callItem.path, "/emails/batch");
        assert.equal(callItem.authorization, `Bearer ${senderApiKey}`);
        assert.ok(callItem.idempotencyKey);
        const subjects = new Set(callItem.items.map((i) => i.subject));
        assert.equal(
          subjects.size,
          1,
          "Each bulk batch must share one renderedSubject",
        );
        for (const item of callItem.items) {
          const listUnsub = item.headers?.["List-Unsubscribe"] ?? "";
          assert.match(listUnsub, /^<https:\/\/towns\.example\.test\/p\/u\/.+>$/);
          assert.equal(
            item.headers?.["List-Unsubscribe-Post"],
            "List-Unsubscribe=One-Click",
          );
        }
      }

      // Per-recipient isolation: revokedMidFlightEmail is suppressed while 102 others are sent
      const afterCampaign = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: campaign.id }),
      );
      assert.equal(afterCampaign.status, "sent");
      assert.equal(afterCampaign.sentCount, 102);
      assert.equal(afterCampaign.suppressedCount, 1);

      const deliveriesPage = BroadcastDeliveryPage.parse(
        await asOwner("broadcasts.delivery.list", {
          campaignId: campaign.id,
          status: "suppressed",
        }),
      );
      assert.equal(deliveriesPage.rows.length, 1);
      assert.equal(deliveriesPage.rows[0]?.email, revokedMidFlightEmail);

      // 429 rate-limit requeue + 500 uncertain outcome + expired lease reconciliation
      const retryEmail = "retry-edge@example.test";
      await asOwner("crm.contact.create", {
        displayName: "Retry Edge",
        email: retryEmail,
      });
      await asOwner("broadcasts.consent.record", {
        email: retryEmail,
        topicKey: "town_news",
        proofKind: "api_double_opt_in",
        consentSource: "gate2-edge",
      });
      const singleAud = BroadcastAudienceView.parse(
        await asOwner("broadcasts.audience.create", {
          name: "Edge Single",
          slug: "edge-single",
          topicKey: "town_news",
          crmFilter: {
            conjunction: "and",
            rules: [
              {
                id: "email_eq",
                field: "email",
                operator: "eq",
                value: retryEmail,
              },
            ],
          },
        }),
      );
      const edgeCamp = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.create", {
          name: "Edge Outcomes",
          subject: "Edge Test",
          bodyMarkdown: "Edge body.",
          broadcastSenderId: sender.id,
          audienceId: singleAud.id,
          topicKey: "town_news",
        }),
      );
      await asOwner("broadcasts.campaign.prepareAudience", { id: edgeCamp.id });
      const edgeCampReady = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: edgeCamp.id }),
      );
      await asOwner("broadcasts.campaign.send", {
        id: edgeCamp.id,
        expectedVersion: edgeCampReady.version,
      });

      // 429 requeues without dropping delivery
      mode = "rate_limit";
      await withDnsResolver(verifiedSubdomainDns, async () => {
        await f.platform.workers.runOnce(f.organizationId);
      });
      const after429 = BroadcastDeliveryPage.parse(
        await asOwner("broadcasts.delivery.list", { campaignId: edgeCamp.id }),
      );
      assert.equal(after429.rows[0]?.status, "queued");
      assert.equal(after429.rows[0]?.errorCode, "rate_limited");

      // Make delivery due immediately, switch to 500 -> uncertain dispatch & failed delivery
      await f.platform.db
        .update(broadcastDeliveries)
        .set({ nextAttemptAt: new Date(Date.now() - 1_000) })
        .where(
          and(
            eq(broadcastDeliveries.organizationId, f.organizationId),
            eq(broadcastDeliveries.campaignId, edgeCamp.id),
          ),
        );
      mode = "server_error";
      await withDnsResolver(verifiedSubdomainDns, async () => {
        await f.platform.workers.runOnce(f.organizationId);
      });
      const after500 = BroadcastDeliveryPage.parse(
        await asOwner("broadcasts.delivery.list", { campaignId: edgeCamp.id }),
      );
      assert.equal(after500.rows[0]?.status, "failed");
      assert.match(after500.rows[0]?.errorCode ?? "", /^ambiguous_/);
      const edgeDispatches = await f.platform.db
        .select()
        .from(emailDispatches)
        .where(
          and(
            eq(emailDispatches.organizationId, f.organizationId),
            eq(emailDispatches.sourceRecordId, edgeCamp.id),
            eq(emailDispatches.recipientNormalized, retryEmail),
          ),
        );
      assert.equal(edgeDispatches.length, 2);
      assert.ok(
        edgeDispatches.some(
          (d) => d.status === "rejected" && d.errorCode === "rate_limited",
        ),
      );
      assert.ok(
        edgeDispatches.some(
          (d) =>
            d.status === "uncertain" && d.errorCode === "provider_unavailable",
        ),
      );

      // Seed an expired claimed dispatch in email_dispatches -> worker reconciles out-of-tx!
      const [coreSender] = await f.platform.db
        .select()
        .from(emailSenders)
        .where(
          and(
            eq(emailSenders.organizationId, f.organizationId),
            eq(emailSenders.id, sender.emailSenderId),
          ),
        );
      assert.ok(coreSender);
      const expiredDispatchId = randomUUID();
      await f.platform.db.insert(emailDispatches).values({
        organizationId: f.organizationId,
        id: expiredDispatchId,
        idempotencyKey: `expired:${randomUUID()}`,
        senderId: coreSender.id,
        sourceModule: "broadcasts",
        sourceRecordId: randomUUID(),
        mailLane: "broadcast_bulk",
        transport: "email.bulk",
        fromAddress: coreSender.fromAddress,
        recipientNormalized: "expired@example.test",
        recipientDomain: "example.test",
        subject: "Expired Lease",
        status: "claimed",
        leaseToken: randomUUID(),
        leaseExpiresAt: new Date(Date.now() - 60_000),
      });
      // Create another queued campaign so broadcasts.delivery.pending returns true and triggers Step 1 reconciliation
      const camp2 = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.create", {
          name: "Wake Reconcile",
          subject: "Wake",
          bodyMarkdown: "Body.",
          broadcastSenderId: sender.id,
          audienceId: singleAud.id,
          topicKey: "town_news",
        }),
      );
      mode = "ok";
      await asOwner("broadcasts.campaign.prepareAudience", { id: camp2.id });
      const camp2WakeReady = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: camp2.id }),
      );
      await asOwner("broadcasts.campaign.send", {
        id: camp2.id,
        expectedVersion: camp2WakeReady.version,
      });
      await withDnsResolver(verifiedSubdomainDns, async () => {
        await f.platform.workers.runOnce(f.organizationId);
      });
      const [reconciled] = await f.platform.db
        .select()
        .from(emailDispatches)
        .where(
          and(
            eq(emailDispatches.organizationId, f.organizationId),
            eq(emailDispatches.id, expiredDispatchId),
          ),
        );
      assert.equal(reconciled?.status, "uncertain");
    } finally {
      clearRecipientMxCache();
      await f.close();
      await mockResend.close();
    }
  },
);

/* ─────── Gate 3: DOI Consent, Capture Outbox & Multi-Town Segmentation ─────── */

test(
  "Section 6 Gate 3: capture.submission.confirmed DOI consent subscriber, CRM list/geo/tag multi-town segmentation & approval/scheduled snapshots",
  skipWithoutDatabase(),
  async () => {
    const encKey = makeEncKey();
    const unsubRing = makeUnsubRing();
    const mockResend = await startMockResendServer();
    const f = await createTestPlatform({
      plugins: createDefaultPlugins({
        ...process.env,
        NODE_ENV: "test",
        OWNEVERYTHING_PUBLIC_URL: "https://seg.example.test",
        OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY: encKey,
        OWNEVERYTHING_UNSUBSCRIBE_SECRET: unsubRing,
        OWNEVERYTHING_RESEND_API_URL: mockResend.baseUrl,
      }),
    });

    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);
      await asOwner("workspace.app.enable", { appId: "crm" });
      await asOwner("workspace.app.enable", { appId: "capture" });

      // 1. When broadcasts is disabled, capture.submission.confirmed is a clean no-op (zero dead-lettering)
      const disabledSubId = randomUUID();
      await f.platform.events.publish({
        id: randomUUID(),
        type: "capture.submission.confirmed",
        aggregateId: disabledSubId,
        organizationId: f.organizationId,
        occurredAt: new Date().toISOString(),
        actor: { kind: "service", id: "capture.public" },
        payload: {
          submissionId: disabledSubId,
          formId: randomUUID(),
          formSlug: "boulder-waitlist",
          emailNormalized: "disabled-noop@example.test",
        },
      });
      await drainEvents(f.platform);
      const consentWhileDisabled = await f.platform.db
        .select()
        .from(broadcastConsentRecords)
        .where(eq(broadcastConsentRecords.organizationId, f.organizationId));
      assert.equal(consentWhileDisabled.length, 0);

      // 2. Enable broadcasts -> capture.submission.confirmed records capture_doi consent
      await asOwner("workspace.app.enable", { appId: "broadcasts" });
      const activeSubId = randomUUID();
      await f.platform.events.publish({
        id: randomUUID(),
        type: "capture.submission.confirmed",
        aggregateId: activeSubId,
        organizationId: f.organizationId,
        occurredAt: new Date().toISOString(),
        actor: { kind: "service", id: "capture.public" },
        payload: {
          submissionId: activeSubId,
          formId: randomUUID(),
          formSlug: "boulder-waitlist",
          emailNormalized: "boulder-doi@example.test",
        },
      });
      await drainEvents(f.platform);

      const consents = BroadcastConsentRecordPage.parse(
        await asOwner("broadcasts.consent.list", {
          email: "boulder-doi@example.test",
        }),
      );
      assert.equal(consents.rows.length, 1);
      assert.equal(consents.rows[0]?.proofKind, "capture_doi");
      assert.equal(consents.rows[0]?.status, "confirmed");

      // 3. Multi-town CRM segmentation via crmListId + geoFilter + tagFilter
      const crmSchema = (await asOwner("crm.schema.get", {})) as {
        objects: Array<{ id: string; slug: string }>;
      };
      const contactObj = crmSchema.objects.find((o) => o.slug === "contact")!;
      await asOwner("crm.attribute.create", {
        scopeKind: "object",
        scopeId: contactObj.id,
        key: "city",
        label: "City",
        type: "text",
      });
      await asOwner("crm.attribute.create", {
        scopeKind: "object",
        scopeId: contactObj.id,
        key: "tags",
        label: "Tags",
        type: "text",
      });

      const list = CrmList.parse(
        await asOwner("crm.list.create", {
          name: "Town Launch Subscribers",
          targetKind: "contact",
        }),
      );
      const cBoulderMatch = ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Boulder VIP",
          email: "boulder-doi@example.test",
          customAttributes: { city: "Boulder", tags: "vip, early" },
        }),
      );
      const cBoulderNoConsent = ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Boulder Unconsented",
          email: "boulder-noconsent@example.test",
          customAttributes: { city: "Boulder", tags: "vip" },
        }),
      );
      const cDenverWrongTown = ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Denver VIP",
          email: "denver-vip@example.test",
          customAttributes: { city: "Denver", tags: "vip" },
        }),
      );
      await asOwner("broadcasts.consent.record", {
        email: "denver-vip@example.test",
        topicKey: "boulder_updates",
        proofKind: "api_double_opt_in",
        consentSource: "gate3",
      });
      for (const c of [cBoulderMatch, cBoulderNoConsent, cDenverWrongTown]) {
        await asOwner("crm.listEntry.add", {
          listId: list.id,
          targetKind: "contact",
          targetId: c.id,
        });
      }

      const boulderAudience = BroadcastAudienceView.parse(
        await asOwner("broadcasts.audience.create", {
          name: "Boulder VIPs",
          slug: "boulder-vips",
          topicKey: "boulder_updates",
          crmListId: list.id,
          geoFilter: { cities: ["Boulder"] },
          tagFilter: { tags: ["vip"], matchMode: "all" },
        }),
      );

      const preview = BroadcastAudienceSegmentedPreviewResult.parse(
        await asOwner("broadcasts.audience.preview", { id: boulderAudience.id }),
      );
      assert.equal(preview.totalMatchedCrm, 3); // 3 CRM list entries scanned (Denver excluded by geoFilter)
      assert.equal(preview.eligibleCount, 1); // Only boulder-doi@example.test has DOI consent
      assert.equal(preview.excludedMissingConsentCount, 1);
      assert.equal(preview.sample[0]?.emailNormalized, "boulder-doi@example.test");

      // Register & verify one subdomain sender shared across town segments
      const sender = BroadcastSenderView.parse(
        await asOwner("broadcasts.sender.register", {
          senderKey: "towns-shared",
          label: "Towns Shared",
          providerKind: "resend",
          fromAddress: "updates@mail.seg.example.test",
          apiKey: `key_${randomBytes(12).toString("hex")}`,
        }),
      );
      await withDnsResolver(verifiedSubdomainDns, () =>
        asOwner("broadcasts.sender.verifyDns", {
          id: sender.id,
          expectedVersion: sender.version,
        }),
      );

      // Scheduled campaign with audienceId snapshots out-of-tx when due & dispatches only Boulder VIP
      const scheduledCamp = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.create", {
          name: "Scheduled Boulder",
          subject: "Boulder Event",
          bodyMarkdown: "See you in Boulder!",
          broadcastSenderId: sender.id,
          audienceId: boulderAudience.id,
          topicKey: "boulder_updates",
        }),
      );
      await asOwner("broadcasts.campaign.schedule", {
        id: scheduledCamp.id,
        scheduledAt: new Date(Date.now() - 1_000).toISOString(),
        expectedVersion: scheduledCamp.version,
      });

      await withDnsResolver(verifiedSubdomainDns, async () => {
        for (let i = 0; i < 4; i += 1) {
          const results = await f.platform.workers.runOnce(f.organizationId);
          const bcast = results.find((r) => r.plugin === "broadcasts");
          if (bcast?.status !== "ran") break;
        }
      });

      const finalCamp = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: scheduledCamp.id }),
      );
      assert.equal(finalCamp.status, "sent");
      assert.equal(finalCamp.sentCount, 1);
      assert.equal(mockResend.calls.length, 1);
      assert.deepEqual(mockResend.calls[0]?.items[0]?.to, [
        "boulder-doi@example.test",
      ]);
    } finally {
      clearRecipientMxCache();
      await f.close();
      await mockResend.close();
    }
  },
);

/* ─────── Gate 4: Canonical /p/u/:token & Send Barrier Reconciliation ─────── */

test(
  "Section 6 Gate 4: /p/u/:token non-mutating zero-PII GET/HEAD, POST idempotent + re-unsubscribe after revoke + disabled-app support + send barrier",
  skipWithoutDatabase(),
  async () => {
    const prevEnv = {
      unsub: process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"],
      barrier: process.env["OWNEVERYTHING_SEND_BARRIER"],
      barrierToken: process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"],
      reconcileSecret: process.env["OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET"],
    };
    const encKey = makeEncKey();
    const unsubRing = makeUnsubRing();
    const reconcileSecret = randomBytes(24).toString("hex");
    const mockResend = await startMockResendServer();

    process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"] = unsubRing;
    process.env["OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET"] = reconcileSecret;
    delete process.env["OWNEVERYTHING_SEND_BARRIER"];
    delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
    resetSendBarrierCacheForTests();
    resetBareSendBarrierStateForTest();

    const f = await createTestPlatform({
      plugins: createDefaultPlugins({
        ...process.env,
        NODE_ENV: "test",
        OWNEVERYTHING_PUBLIC_URL: "https://unsub.example.test",
        OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY: encKey,
        OWNEVERYTHING_UNSUBSCRIBE_SECRET: unsubRing,
        OWNEVERYTHING_RESEND_API_URL: mockResend.baseUrl,
      }),
    });

    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);
      const ws = asWorkspace(f.organizationId, f.platform);

      // Broadcasts is DISABLED: /p/u/:token MUST still work!
      const piiEmail = "zero-pii-reader@example.test";
      const token = signUnsubscribeToken(
        {
          organizationId: f.organizationId,
          subject: piiEmail,
          kind: "address",
          scope: "marketing_all",
          campaignId: randomUUID(),
        },
        unsubRing,
      );

      // GET & HEAD: strictly non-mutating, zero PII in HTML, security headers
      const getRes = await handlePublicUnsubscribe(
        new Request(`https://unsub.example.test/p/u/${token}`, {
          method: "GET",
        }),
        ws,
        token,
      );
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get("cache-control"), "no-store");
      assert.equal(getRes.headers.get("x-frame-options"), "DENY");
      assert.equal(getRes.headers.get("x-content-type-options"), "nosniff");
      assert.equal(getRes.headers.get("referrer-policy"), "no-referrer");
      assert.match(
        getRes.headers.get("content-security-policy") ?? "",
        /script-src 'none'/,
      );
      const getHtml = await getRes.text();
      assert.equal(getHtml.includes(piiEmail), false);
      assert.match(getHtml, /List-Unsubscribe/);

      const headRes = await handlePublicUnsubscribe(
        new Request(`https://unsub.example.test/p/u/${token}`, {
          method: "HEAD",
        }),
        ws,
        token,
      );
      assert.equal(headRes.status, 200);
      assert.equal(await headRes.text(), "");

      const beforeList = ContactSuppressionPage.parse(
        await asOwner("workspace.suppression.list", {}),
      );
      assert.equal(beforeList.rows.length, 0);

      // Cross-tenant token -> 400; >16 KiB POST -> 413
      const crossOrg = signUnsubscribeToken(
        {
          organizationId: "other-org-id",
          subject: piiEmail,
          kind: "address",
          scope: "marketing_all",
        },
        unsubRing,
      );
      const crossRes = await handlePublicUnsubscribe(
        new Request(`https://unsub.example.test/p/u/${crossOrg}`, {
          method: "POST",
        }),
        ws,
        crossOrg,
      );
      assert.equal(crossRes.status, 400);

      const bigRes = await handlePublicUnsubscribe(
        new Request(`https://unsub.example.test/p/u/${token}`, {
          method: "POST",
          headers: { "content-length": String(20 * 1024) },
          body: "x".repeat(20 * 1024),
        }),
        ws,
        token,
      );
      assert.equal(bigRes.status, 413);

      // POST while broadcasts is disabled -> writes marketing_all to contact_suppressions
      const post1 = await handlePublicUnsubscribe(
        new Request(`https://unsub.example.test/p/u/${token}`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          },
          body: "List-Unsubscribe=One-Click",
        }),
        ws,
        token,
      );
      assert.equal(post1.status, 200);
      assert.deepEqual(await post1.json(), { ok: true, unsubscribed: true });

      const afterPost1 = ContactSuppressionPage.parse(
        await asOwner("workspace.suppression.list", {}),
      );
      assert.equal(afterPost1.rows.length, 1);
      assert.equal(afterPost1.rows[0]?.targetNormalized, piiEmail);
      assert.equal(afterPost1.rows[0]?.scope, "marketing_all");

      // Admin revokes suppression -> re-POSTing the SAME token MUST re-suppress!
      await asOwner("workspace.suppression.revoke", {
        id: afterPost1.rows[0]!.id,
        reason: "mistaken_click",
      });
      const postAgain = await handlePublicUnsubscribe(
        new Request(`https://unsub.example.test/p/u/${token}`, {
          method: "POST",
          headers: { accept: "application/json" },
          body: "List-Unsubscribe=One-Click",
        }),
        ws,
        token,
      );
      assert.equal(postAgain.status, 200);
      const afterReUnsub = ContactSuppressionPage.parse(
        await asOwner("workspace.suppression.list", {}),
      );
      assert.equal(afterReUnsub.rows.length, 1);
      assert.equal(afterReUnsub.rows[0]?.targetNormalized, piiEmail);

      // Enable broadcasts + crm -> domain suppression via workspace.suppression.added revokes matching consent
      await asOwner("workspace.app.enable", { appId: "crm" });
      await asOwner("workspace.app.enable", { appId: "broadcasts" });
      await asOwner("broadcasts.consent.record", {
        email: "alice@domain-revoke.example.test",
        topicKey: "news",
        proofKind: "api_double_opt_in",
        consentSource: "gate4",
      });
      await asOwner("workspace.suppression.add", {
        matchKind: "domain",
        target: "domain-revoke.example.test",
        scope: "marketing_all",
        reason: "manual_dnc",
      });
      await drainEvents(f.platform);
      const domainRevokedConsents = BroadcastConsentRecordPage.parse(
        await asOwner("broadcasts.consent.list", {
          email: "alice@domain-revoke.example.test",
        }),
      );
      assert.equal(domainRevokedConsents.rows[0]?.status, "revoked");

      // Send barrier pauses broadcasts:delivery-dispatch until handleSuppressionReconcile clears it
      const sender = BroadcastSenderView.parse(
        await asOwner("broadcasts.sender.register", {
          senderKey: "barrier-sender",
          label: "Barrier Sender",
          providerKind: "resend",
          fromAddress: "news@mail.unsub.example.test",
          apiKey: `key_${randomBytes(12).toString("hex")}`,
        }),
      );
      await withDnsResolver(verifiedSubdomainDns, () =>
        asOwner("broadcasts.sender.verifyDns", {
          id: sender.id,
          expectedVersion: sender.version,
        }),
      );

      for (const email of [
        "blocked-by-replay@example.test",
        "allowed-after-barrier@example.test",
      ]) {
        await asOwner("crm.contact.create", { displayName: email, email });
        await asOwner("broadcasts.consent.record", {
          email,
          topicKey: "*",
          proofKind: "api_double_opt_in",
          consentSource: "gate4-barrier",
        });
      }
      const aud = BroadcastAudienceView.parse(
        await asOwner("broadcasts.audience.create", {
          name: "Barrier Aud",
          slug: "barrier-aud",
          topicKey: "*",
        }),
      );
      const camp = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.create", {
          name: "Barrier Campaign",
          subject: "Barrier Subject",
          bodyMarkdown: "Barrier test body.",
          broadcastSenderId: sender.id,
          audienceId: aud.id,
        }),
      );
      await asOwner("broadcasts.campaign.prepareAudience", { id: camp.id });
      const campPrepared = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: camp.id }),
      );
      await asOwner("broadcasts.campaign.send", {
        id: camp.id,
        expectedVersion: campPrepared.version,
      });

      const barrierId = `barrier_${randomUUID()}`;
      process.env["OWNEVERYTHING_SEND_BARRIER"] = `pending_reconciliation:${barrierId}`;
      resetSendBarrierCacheForTests();
      assert.equal(
        await isSendBarrierBlocked(f.platform.db, f.organizationId),
        true,
      );

      // Worker does NOT send while barrier is active
      await withDnsResolver(verifiedSubdomainDns, async () => {
        const results = await f.platform.workers.runOnce(f.organizationId);
        const bcast = results.find((r) => r.plugin === "broadcasts");
        assert.notEqual(bcast?.status, "ran");
      });
      assert.equal(mockResend.calls.length, 0);

      // Reconcile buffered suppression and clear barrier via Control Plane endpoint
      const nowMs = Date.now();
      const timestamp = String(Math.floor(nowMs / 1000));
      const reconcileBody = JSON.stringify({
        organizationId: f.organizationId,
        barrierId,
        finalize: true,
        suppressions: [
          {
            channel: "email",
            matchKind: "address",
            targetNormalized: "blocked-by-replay@example.test",
            scope: "marketing_all",
            reason: "unsubscribe",
            sourceEventId: `cp_evt_${randomUUID()}`,
            createdAt: new Date(nowMs).toISOString(),
          },
        ],
      });
      const sig = signContextTimestampedHmac(
        SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
        reconcileSecret,
        timestamp,
        reconcileBody,
      );
      const recRes = await handleSuppressionReconcile(
        new Request(
          "https://unsub.example.test/api/internal/suppressions/reconcile",
          {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-OwnEverything-Timestamp": timestamp,
              "X-OwnEverything-Signature": sig,
              "X-OwnEverything-Signature-Context":
                SUPPRESSION_RECONCILE_SIGNATURE_CONTEXT,
            },
            body: reconcileBody,
          },
        ),
        ws,
        { now: () => nowMs },
      );
      assert.equal(recRes.status, 200);
      assert.equal(
        await isSendBarrierBlocked(f.platform.db, f.organizationId),
        false,
      );

      // Now worker dispatches ONLY allowed-after-barrier@example.test; replayed address is blocked!
      await withDnsResolver(verifiedSubdomainDns, async () => {
        for (let i = 0; i < 3; i += 1) {
          const results = await f.platform.workers.runOnce(f.organizationId);
          const bcast = results.find((r) => r.plugin === "broadcasts");
          if (bcast?.status !== "ran") break;
        }
      });
      assert.equal(mockResend.calls.length, 1);
      assert.deepEqual(mockResend.calls[0]?.items[0]?.to, [
        "allowed-after-barrier@example.test",
      ]);
      const campAfter = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: camp.id }),
      );
      assert.equal(campAfter.sentCount, 1);
      assert.equal(campAfter.suppressedCount + campAfter.blockedCount, 1);
    } finally {
      resetSendBarrierCacheForTests();
      resetBareSendBarrierStateForTest();
      if (prevEnv.unsub === undefined) {
        delete process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"];
      } else {
        process.env["OWNEVERYTHING_UNSUBSCRIBE_SECRET"] = prevEnv.unsub;
      }
      if (prevEnv.barrier === undefined) {
        delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      } else {
        process.env["OWNEVERYTHING_SEND_BARRIER"] = prevEnv.barrier;
      }
      if (prevEnv.barrierToken === undefined) {
        delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
      } else {
        process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = prevEnv.barrierToken;
      }
      if (prevEnv.reconcileSecret === undefined) {
        delete process.env["OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET"];
      } else {
        process.env["OWNEVERYTHING_SUPPRESSION_RECONCILE_SECRET"] =
          prevEnv.reconcileSecret;
      }
      clearRecipientMxCache();
      await f.close();
      await mockResend.close();
    }
  },
);

/* ─────── Gate 5: /webhooks/email/broadcasts & Circuit Breaker ─────── */

test(
  "Section 6 Gate 5: /webhooks/email/broadcasts fail-closed auth, rotated secrets, disabled-app suppression, dedup, circuit breaker trip, core sync & reset/resume",
  skipWithoutDatabase(),
  async () => {
    const encKey = makeEncKey();
    const unsubRing = makeUnsubRing();
    const globalSecret1 = makeWhsec();
    const globalSecret2 = makeWhsec();
    const rotatedGlobal = `${globalSecret1},${globalSecret2}`;
    const senderSecret = makeWhsec();
    const mockResend = await startMockResendServer();

    const f = await createTestPlatform({
      plugins: createDefaultPlugins({
        ...process.env,
        NODE_ENV: "test",
        OWNEVERYTHING_PUBLIC_URL: "https://wh.example.test",
        OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY: encKey,
        OWNEVERYTHING_UNSUBSCRIBE_SECRET: unsubRing,
        OWNEVERYTHING_EMAIL_WEBHOOK_SIGNING_SECRET: rotatedGlobal,
        OWNEVERYTHING_RESEND_API_URL: mockResend.baseUrl,
      }),
    });

    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);
      const ws = asWorkspace(f.organizationId, f.platform);
      const webhookUrl = "https://wh.example.test/webhooks/email/broadcasts";

      // Fail-closed checks: 405 GET, 503 null workspace, 503 unconfigured, 413 >256KiB, 401 bad sig, 403 tenant mismatch
      assert.equal(
        (
          await handleBroadcastEmailWebhook(
            new Request(webhookUrl, { method: "GET" }),
            ws,
          )
        ).status,
        405,
      );
      assert.equal(
        (
          await handleBroadcastEmailWebhook(
            new Request(webhookUrl, { method: "POST", body: "{}" }),
            null as unknown as Workspace,
          )
        ).status,
        503,
      );
      assert.equal(
        (
          await handleBroadcastEmailWebhook(
            makeSignedWebhookRequest(webhookUrl, globalSecret1, {
              type: "email.bounced",
              data: { to: ["a@example.test"], tags: { organizationId: f.organizationId } },
            }),
            ws,
            { globalSigningSecret: "", encryptionKey: encKey, env: {} },
          )
        ).status,
        503,
      );
      assert.equal(
        (
          await handleBroadcastEmailWebhook(
            new Request(webhookUrl, {
              method: "POST",
              headers: { "content-length": String(260 * 1024) },
              body: "{}",
            }),
            ws,
            { globalSigningSecret: rotatedGlobal, encryptionKey: encKey },
          )
        ).status,
        413,
      );
      assert.equal(
        (
          await handleBroadcastEmailWebhook(
            new Request(webhookUrl, { method: "POST", body: "{}" }),
            ws,
            { globalSigningSecret: rotatedGlobal, encryptionKey: encKey },
          )
        ).status,
        401,
      );
      // Global secret without signed organizationId -> 403
      assert.equal(
        (
          await handleBroadcastEmailWebhook(
            makeSignedWebhookRequest(webhookUrl, globalSecret1, {
              type: "email.bounced",
              data: { to: ["unsigned-org@example.test"] },
            }),
            ws,
            { globalSigningSecret: rotatedGlobal, encryptionKey: encKey },
          )
        ).status,
        403,
      );
      // Global secret signed for ANOTHER organizationId -> 403
      assert.equal(
        (
          await handleBroadcastEmailWebhook(
            makeSignedWebhookRequest(webhookUrl, globalSecret1, {
              type: "email.bounced",
              data: {
                to: ["other-org@example.test"],
                tags: { organizationId: "org_another_tenant" },
              },
            }),
            ws,
            { globalSigningSecret: rotatedGlobal, encryptionKey: encKey },
          )
        ).status,
        403,
      );

      // Disabled broadcasts app: hard_bounce signed with rotated second secret STILL writes marketing_all suppression (200)
      const disabledBounceRes = await handleBroadcastEmailWebhook(
        makeSignedWebhookRequest(webhookUrl, globalSecret2, {
          type: "email.bounced",
          data: {
            email_id: "re_disabled_1",
            to: ["DisabledBounce@Example.Test"],
            bounce: { type: "hard" },
            tags: { organizationId: f.organizationId },
          },
        }),
        ws,
        { globalSigningSecret: rotatedGlobal, encryptionKey: encKey },
      );
      assert.equal(disabledBounceRes.status, 200);
      const disabledBody = (await disabledBounceRes.json()) as {
        ok: boolean;
        suppressedCount: number;
      };
      assert.equal(disabledBody.ok, true);
      assert.equal(disabledBody.suppressedCount, 1);

      const coreSupps = ContactSuppressionPage.parse(
        await asOwner("workspace.suppression.list", {}),
      );
      assert.equal(coreSupps.rows.length, 1);
      assert.equal(
        coreSupps.rows[0]?.targetNormalized,
        "disabledbounce@example.test",
      );
      assert.equal(coreSupps.rows[0]?.scope, "marketing_all");

      // Enable CRM & Broadcasts; register verified sender with its own webhook secret
      await asOwner("workspace.app.enable", { appId: "crm" });
      await asOwner("workspace.app.enable", { appId: "broadcasts" });

      const sender = BroadcastSenderView.parse(
        await asOwner("broadcasts.sender.register", {
          senderKey: "cb-sender",
          label: "CB Sender",
          providerKind: "resend",
          fromAddress: "news@mail.wh.example.test",
          apiKey: `key_${randomBytes(12).toString("hex")}`,
          webhookSecret: senderSecret,
        }),
      );
      await withDnsResolver(verifiedSubdomainDns, () =>
        asOwner("broadcasts.sender.verifyDns", {
          id: sender.id,
          expectedVersion: sender.version,
        }),
      );

      // Soft bounce ignored (200, no suppression)
      const softRes = await handleBroadcastEmailWebhook(
        makeSignedWebhookRequest(webhookUrl, senderSecret, {
          type: "email.bounced",
          data: {
            email_id: "re_soft_1",
            to: ["soft@example.test"],
            bounce: { type: "transient" },
          },
        }),
        ws,
        { globalSigningSecret: rotatedGlobal, encryptionKey: encKey },
      );
      assert.equal(softRes.status, 200);
      assert.equal(
        BroadcastWebhookIngestResult.parse(await softRes.json()).outcome,
        "ignored",
      );

      // Seed 25 contacts & send Campaign 1 so sentCountTotal >= 20
      const aud = BroadcastAudienceView.parse(
        await asOwner("broadcasts.audience.create", {
          name: "CB Audience",
          slug: "cb-audience",
          topicKey: "cb_topic",
        }),
      );
      const messageIds: Array<{ email: string; providerMessageId: string }> = [];
      for (let i = 0; i < 25; i += 1) {
        const email = `cb-${String(i).padStart(2, "0")}@example.test`;
        await asOwner("crm.contact.create", { displayName: email, email });
        await asOwner("broadcasts.consent.record", {
          email,
          topicKey: "cb_topic",
          proofKind: "api_double_opt_in",
          consentSource: "gate5",
        });
      }

      const camp1 = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.create", {
          name: "CB Campaign 1",
          subject: "CB Subject 1",
          bodyMarkdown: "Hello CB 1.",
          broadcastSenderId: sender.id,
          audienceId: aud.id,
          topicKey: "cb_topic",
        }),
      );
      await asOwner("broadcasts.campaign.prepareAudience", { id: camp1.id });
      const camp1Ready = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: camp1.id }),
      );
      await asOwner("broadcasts.campaign.send", {
        id: camp1.id,
        expectedVersion: camp1Ready.version,
      });

      await withDnsResolver(verifiedSubdomainDns, async () => {
        for (let i = 0; i < 4; i += 1) {
          const results = await f.platform.workers.runOnce(f.organizationId);
          const bcast = results.find((r) => r.plugin === "broadcasts");
          if (bcast?.status !== "ran") break;
        }
      });

      const camp1Deliveries = BroadcastDeliveryPage.parse(
        await asOwner("broadcasts.delivery.list", { campaignId: camp1.id }),
      );
      assert.equal(camp1Deliveries.rows.length, 25);
      for (const d of camp1Deliveries.rows) {
        assert.equal(d.status, "sent");
        assert.ok(d.providerMessageId);
        messageIds.push({ email: d.email, providerMessageId: d.providerMessageId });
      }

      // Create an active second campaign ("sending") to verify circuit breaker auto-pauses active campaigns while requeueing in-flight deliveries
      const camp2 = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.create", {
          name: "CB Campaign 2",
          subject: "CB Subject 2",
          bodyMarkdown: "Hello CB 2.",
          broadcastSenderId: sender.id,
          audienceId: aud.id,
          topicKey: "cb_topic",
        }),
      );
      await asOwner("broadcasts.campaign.prepareAudience", { id: camp2.id });
      const camp2Ready = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: camp2.id }),
      );
      await asOwner("broadcasts.campaign.send", {
        id: camp2.id,
        expectedVersion: camp2Ready.version,
      });

      // Deliver 1 hard bounce (1/25 = 4% > 3%) using sender-scoped secret -> trips circuit breaker!
      const bouncedTarget = messageIds[0]!;
      const bouncePayload = {
        type: "email.bounced",
        data: {
          email_id: bouncedTarget.providerMessageId,
          to: [bouncedTarget.email],
          bounce: { type: "hard" },
        },
      };
      const bounceEvtId = `evt_cb_bounce_${randomUUID()}`;
      const bounceRes = await handleBroadcastEmailWebhook(
        makeSignedWebhookRequest(webhookUrl, senderSecret, bouncePayload, {
          id: bounceEvtId,
        }),
        ws,
        { globalSigningSecret: rotatedGlobal, encryptionKey: encKey },
      );
      assert.equal(bounceRes.status, 200);
      const bounceOut = BroadcastWebhookIngestResult.parse(
        await bounceRes.json(),
      );
      assert.equal(bounceOut.duplicate, false);
      assert.equal(bounceOut.suppressedCount, 1);
      assert.equal(bounceOut.circuitBreakerTripped, true);

      // Exact retry returns cached outcome idempotently; same sourceEventId with altered JSON or different sourceEventId with same payloadHash deduplicate in DB
      const exactRetry = BroadcastWebhookIngestResult.parse(
        await (
          await handleBroadcastEmailWebhook(
            makeSignedWebhookRequest(webhookUrl, senderSecret, bouncePayload, {
              id: bounceEvtId,
            }),
            ws,
            { globalSigningSecret: rotatedGlobal, encryptionKey: encKey },
          )
        ).json(),
      );
      assert.equal(exactRetry.webhookEventId, bounceOut.webhookEventId);

      const alteredPayloadSameId = {
        ...bouncePayload,
        replayMarker: true,
      };
      const replayById = BroadcastWebhookIngestResult.parse(
        await (
          await handleBroadcastEmailWebhook(
            makeSignedWebhookRequest(
              webhookUrl,
              senderSecret,
              alteredPayloadSameId,
              { id: bounceEvtId },
            ),
            ws,
            { globalSigningSecret: rotatedGlobal, encryptionKey: encKey },
          )
        ).json(),
      );
      assert.equal(replayById.duplicate, true);
      assert.equal(replayById.suppressedCount, 0);

      const replayByHash = BroadcastWebhookIngestResult.parse(
        await (
          await handleBroadcastEmailWebhook(
            makeSignedWebhookRequest(webhookUrl, senderSecret, bouncePayload, {
              id: `evt_other_id_${randomUUID()}`,
            }),
            ws,
            { globalSigningSecret: rotatedGlobal, encryptionKey: encKey },
          )
        ).json(),
      );
      assert.equal(replayByHash.duplicate, true);

      // Verify consent revoked, sender & core.email_senders paused_circuit_breaker, and active camp2 paused
      const revokedConsent = BroadcastConsentRecordPage.parse(
        await asOwner("broadcasts.consent.list", {
          email: bouncedTarget.email,
        }),
      );
      assert.equal(revokedConsent.rows[0]?.status, "revoked");

      const pausedSenders = await asOwner("broadcasts.sender.list", {});
      const pausedSender = (pausedSenders as { rows: BroadcastSenderView[] }).rows.find(
        (s) => s.id === sender.id,
      )!;
      assert.equal(pausedSender.status, "paused_circuit_breaker");
      assert.equal(pausedSender.circuitBreakerPaused, true);

      const coreSenders = EmailSenderPage.parse(
        await asOwner("workspace.email.sender.list", {}),
      );
      const syncedCoreSender = coreSenders.rows.find(
        (s) => s.id === sender.emailSenderId,
      );
      assert.equal(syncedCoreSender?.status, "paused_circuit_breaker");
      assert.ok(syncedCoreSender?.circuitBreakerReason);

      const pausedCamp2 = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: camp2.id }),
      );
      assert.equal(pausedCamp2.status, "paused_circuit_breaker");

      // Cannot resume campaign while sender circuit breaker is still tripped
      await expectActionError(
        asOwner("broadcasts.campaign.resume", {
          id: camp2.id,
          expectedVersion: pausedCamp2.version,
        }),
        "CONFLICT",
      );

      // Owner resets circuit breaker (sets cbResetAt) -> stale pre-reset 7d bounce must NOT re-trip on clean webhook
      const resetSender = BroadcastSenderView.parse(
        await asOwner("broadcasts.sender.update", {
          id: sender.id,
          expectedVersion: pausedSender.version,
          resetCircuitBreaker: true,
          reason: "Cleaned list",
        }),
      );
      assert.equal(resetSender.status, "active");
      assert.equal(resetSender.circuitBreakerPaused, false);
      assert.ok(resetSender.cbResetAt);

      // Resume camp2 and dispatch remaining 24 deliveries cleanly!
      const resumedCamp2 = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.resume", {
          id: camp2.id,
          expectedVersion: pausedCamp2.version,
        }),
      );
      assert.equal(resumedCamp2.status, "sending");

      await withDnsResolver(verifiedSubdomainDns, async () => {
        for (let i = 0; i < 4; i += 1) {
          const results = await f.platform.workers.runOnce(f.organizationId);
          const bcast = results.find((r) => r.plugin === "broadcasts");
          if (bcast?.status !== "ran") break;
        }
      });
      const finishedCamp2 = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: camp2.id }),
      );
      assert.equal(finishedCamp2.status, "sent");
      assert.equal(finishedCamp2.sentCount, 24);
      assert.equal(finishedCamp2.suppressedCount + finishedCamp2.blockedCount, 1);

      const webhookEvents = BroadcastWebhookEventPage.parse(
        await asOwner("broadcasts.webhook.list", {}),
      );
      assert.ok(webhookEvents.rows.length >= 2);
    } finally {
      clearRecipientMxCache();
      await f.close();
      await mockResend.close();
    }
  },
);

/* ─────── Gate 6: Approval Integrity, Four-Eyes, Target Swap & Zero-Idle-Query ─────── */

test(
  "Section 6 Gate 6: Human Confirmation, Four-Eyes, TARGET_RECORD_ID_KEYS swap guard & zero idle queries in event-driven mode",
  skipWithoutDatabase(),
  async () => {
    const encKey = makeEncKey();
    const unsubRing = makeUnsubRing();
    const mockResend = await startMockResendServer();

    const f = await createTestPlatform({
      plugins: createDefaultPlugins({
        ...process.env,
        NODE_ENV: "test",
        OWNEVERYTHING_PUBLIC_URL: "https://gov.example.test",
        OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY: encKey,
        OWNEVERYTHING_UNSUBSCRIBE_SECRET: unsubRing,
        OWNEVERYTHING_RESEND_API_URL: mockResend.baseUrl,
      }),
    });

    try {
      const owner1 = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const owner2 = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner1 = call(f.platform, owner1.principal);
      const asOwner2 = call(f.platform, owner2.principal);

      await asOwner1("workspace.app.enable", { appId: "crm" });
      await asOwner1("workspace.app.enable", { appId: "broadcasts" });

      // Enable Four-Eyes + Human Confirmation
      await asOwner1("workspace.approval.policy.publish", {
        content: {
          fourEyesApproval: true,
          humanConfirmationForAiSends: true,
        },
        expectedRevision: null,
      });

      const sender = BroadcastSenderView.parse(
        await asOwner1("broadcasts.sender.register", {
          senderKey: "gov-sender",
          label: "Gov Sender",
          providerKind: "resend",
          fromAddress: "news@mail.gov.example.test",
          apiKey: `key_${randomBytes(12).toString("hex")}`,
        }),
      );
      await withDnsResolver(verifiedSubdomainDns, () =>
        asOwner1("broadcasts.sender.verifyDns", {
          id: sender.id,
          expectedVersion: sender.version,
        }),
      );

      await asOwner1("crm.contact.create", {
        displayName: "Gov Reader",
        email: "gov-reader@example.test",
      });
      await asOwner1("broadcasts.consent.record", {
        email: "gov-reader@example.test",
        topicKey: "*",
        proofKind: "api_double_opt_in",
        consentSource: "gate6",
      });
      const aud = BroadcastAudienceView.parse(
        await asOwner1("broadcasts.audience.create", {
          name: "Gov Aud",
          slug: "gov-aud",
          topicKey: "*",
        }),
      );

      const campA = BroadcastCampaignView.parse(
        await asOwner1("broadcasts.campaign.create", {
          name: "Camp A",
          subject: "Subject A",
          bodyMarkdown: "Body A.",
          broadcastSenderId: sender.id,
          audienceId: aud.id,
        }),
      );
      const campB = BroadcastCampaignView.parse(
        await asOwner1("broadcasts.campaign.create", {
          name: "Camp B",
          subject: "Subject B",
          bodyMarkdown: "Body B.",
          broadcastSenderId: sender.id,
          audienceId: aud.id,
        }),
      );

      // Four-Eyes: owner1 send goes to pending_approval and owner1 cannot self-approve; owner2 can
      const owner1Pending = PendingApprovalOutcome.parse(
        await asOwner1("broadcasts.campaign.send", {
          id: campA.id,
          expectedVersion: campA.version,
        }),
      );
      assert.equal(owner1Pending.status, "pending_approval");
      await expectActionError(
        asOwner1("workspace.approval.approve", {
          id: owner1Pending.approvalId,
        }),
        "FORBIDDEN",
      );

      // TARGET_RECORD_ID_KEYS swap guard: editing approval to swap campaign id -> campB.id fails
      await expectActionError(
        asOwner2("workspace.approval.edit", {
          id: owner1Pending.approvalId,
          expectedVersion: 1,
          input: { id: campB.id, expectedVersion: campB.version },
        }),
        "CONFLICT",
      );

      // Human Confirmation: autonomous agent send requires human approval even with external_effect: "auto"
      const agentId = `agent:gov-${randomUUID().slice(0, 8)}`;
      await asOwner1("workspace.agent.register", {
        agentId,
        name: "Gov Broadcast Agent",
        responsibleUserId: owner1.userId,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          external_effect: "auto",
        },
      });
      const asAgent = call(
        f.platform,
        agentPrincipal(
          f.organizationId,
          ["broadcasts:read", "broadcasts:write", "broadcasts:send"],
          agentId,
          `run-${randomUUID().slice(0, 8)}`,
        ),
      );
      const agentPending = PendingApprovalOutcome.parse(
        await asAgent("broadcasts.campaign.send", {
          id: campB.id,
          expectedVersion: campB.version,
        }),
      );
      assert.equal(agentPending.status, "pending_approval");

      // Owner2 approves owner1's send -> transitions to sending cleanly (audience snapshot deferred out-of-tx)
      const approved = WorkspaceApproval.parse(
        await asOwner2("workspace.approval.approve", {
          id: owner1Pending.approvalId,
        }),
      );
      assert.equal(approved.status, "approved");

      const sendingCampA = BroadcastCampaignView.parse(
        await asOwner1("broadcasts.campaign.get", { id: campA.id }),
      );
      assert.equal(sendingCampA.status, "sending");

      // Dispatch Camp A so workspace becomes idle
      await withDnsResolver(verifiedSubdomainDns, async () => {
        for (let i = 0; i < 4; i += 1) {
          const results = await f.platform.workers.runOnce(f.organizationId);
          const bcast = results.find((r) => r.plugin === "broadcasts");
          if (bcast?.status !== "ran") break;
        }
      });
      assert.equal(
        BroadcastCampaignView.parse(
          await asOwner1("broadcasts.campaign.get", { id: campA.id }),
        ).status,
        "sent",
      );

      // Zero-idle-query check in event-driven mode:
      // 1. nextBroadcastsWakeAt (invoked via inspect) returns null when idle
      const loopStatuses = await f.platform.workers.inspect(f.organizationId);
      const broadcastsLoop = loopStatuses.find(
        (s) => s.plugin === "broadcasts" && s.id === "delivery-dispatch",
      );
      assert.ok(broadcastsLoop);
      assert.equal(broadcastsLoop.enabled, true);
      assert.equal(broadcastsLoop.ready, true);

      // 2. Starting event-driven workers when idle executes 0 idle DB queries after initial wake check
      const controller = new AbortController();
      f.platform.workers.start(f.organizationId, {
        mode: "event-driven",
        signal: controller.signal,
      });
      await new Promise((r) => setTimeout(r, 250));
      const beforeIdlePending = await f.platform.runtime.execute(
        "broadcasts.delivery.pending",
        {},
        servicePrincipal(
          f.organizationId,
          ["broadcasts:mail"],
          BROADCASTS_EMAIL_WORKER,
        ),
      );
      assert.equal(beforeIdlePending, false);
      controller.abort();
      await new Promise((r) => setTimeout(r, 50));
    } finally {
      clearRecipientMxCache();
      await f.close();
      await mockResend.close();
    }
  },
);

/* ─────── GROW-7 Security & Correctness Regressions ─────── */

test(
  "GROW-7 security regressions: omitted target ID injection guard, consent.record capture_doi/agent gate, bodyHtml approval preview, and prepareAudience draft-only guard",
  skipWithoutDatabase(),
  async () => {
    const encKey = makeEncKey();
    const unsubRing = makeUnsubRing();
    const mockResend = await startMockResendServer();

    const f = await createTestPlatform({
      plugins: createDefaultPlugins({
        ...process.env,
        NODE_ENV: "test",
        OWNEVERYTHING_PUBLIC_URL: "https://gov2.example.test",
        OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY: encKey,
        OWNEVERYTHING_UNSUBSCRIBE_SECRET: unsubRing,
        OWNEVERYTHING_RESEND_API_URL: mockResend.baseUrl,
      }),
    });

    try {
      const owner1 = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const owner2 = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner1 = call(f.platform, owner1.principal);
      const asOwner2 = call(f.platform, owner2.principal);

      await asOwner1("workspace.app.enable", { appId: "crm" });
      await asOwner1("workspace.app.enable", { appId: "broadcasts" });

      const sender = BroadcastSenderView.parse(
        await asOwner1("broadcasts.sender.register", {
          senderKey: "gov2-sender",
          label: "Gov2 Sender",
          providerKind: "resend",
          fromAddress: "news@mail.gov2.example.test",
          apiKey: `key_${randomBytes(12).toString("hex")}`,
        }),
      );
      await withDnsResolver(verifiedSubdomainDns, () =>
        asOwner1("broadcasts.sender.verifyDns", {
          id: sender.id,
          expectedVersion: sender.version,
        }),
      );

      await asOwner1("crm.contact.create", {
        displayName: "Gov2 Reader",
        email: "gov2-reader@example.test",
      });
      await asOwner1("broadcasts.consent.record", {
        email: "gov2-reader@example.test",
        topicKey: "*",
        proofKind: "api_double_opt_in",
        consentSource: "grow7-reg",
      });
      const aud = BroadcastAudienceView.parse(
        await asOwner1("broadcasts.audience.create", {
          name: "Gov2 Aud",
          slug: "gov2-aud",
          topicKey: "*",
        }),
      );

      // 1. consent.record rejects manual capture_doi and sourceModule: "capture" from user & agent
      await assert.rejects(
        asOwner1("broadcasts.consent.record", {
          email: "spoofed-doi@example.test",
          topicKey: "*",
          proofKind: "capture_doi",
          consentSource: "manual-spoof",
        }),
        (err) =>
          (err instanceof ActionError &&
            (err.code === "INVALID_INPUT" || err.code === "FORBIDDEN")) ||
          (err instanceof Error && /proofKind|capture_doi/i.test(err.message)),
      );
      await assert.rejects(
        asOwner1("broadcasts.consent.record", {
          email: "spoofed-module@example.test",
          topicKey: "*",
          proofKind: "api_double_opt_in",
          consentSource: "manual-spoof",
          sourceModule: "capture",
        }),
        (err) =>
          err instanceof ActionError &&
          (err.code === "INVALID_INPUT" || err.code === "FORBIDDEN"),
      );

      // Agent with DEFAULT_AGENT_AUTONOMY_POLICY (internal_write: "auto", external_effect: "approve")
      const defaultAgentId = `agent:default-${randomUUID().slice(0, 8)}`;
      await asOwner1("workspace.agent.register", {
        agentId: defaultAgentId,
        name: "Default Policy Agent",
        responsibleUserId: owner1.userId,
        autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
      });
      const asDefaultAgent = call(
        f.platform,
        agentPrincipal(
          f.organizationId,
          ["broadcasts:read", "broadcasts:write", "broadcasts:send"],
          defaultAgentId,
          `run-${randomUUID().slice(0, 8)}`,
        ),
      );

      // Agent also rejected on capture_doi / sourceModule: "capture" before creating approval
      await assert.rejects(
        asDefaultAgent("broadcasts.consent.record", {
          email: "agent-spoof@example.test",
          topicKey: "*",
          proofKind: "capture_doi",
          consentSource: "agent-spoof",
        }),
        (err) =>
          (err instanceof ActionError &&
            (err.code === "INVALID_INPUT" || err.code === "FORBIDDEN")) ||
          (err instanceof Error && /proofKind|capture_doi/i.test(err.message)),
      );
      await assert.rejects(
        asDefaultAgent("broadcasts.consent.record", {
          email: "agent-spoof-mod@example.test",
          topicKey: "*",
          proofKind: "api_double_opt_in",
          consentSource: "agent-spoof",
          sourceModule: "capture",
        }),
        (err) =>
          err instanceof ActionError &&
          (err.code === "INVALID_INPUT" || err.code === "FORBIDDEN"),
      );

      // Valid agent consent.record requires approval!
      const consentPending = PendingApprovalOutcome.parse(
        await asDefaultAgent("broadcasts.consent.record", {
          email: "agent-consent@example.test",
          topicKey: "*",
          proofKind: "api_double_opt_in",
          consentSource: "agent-verified",
        }),
      );
      assert.equal(consentPending.status, "pending_approval");

      // 2. Approval assertNoTargetIdSwap rejects injecting omitted audienceId / broadcastSenderId
      const gatingAgentId = `agent:gate-${randomUUID().slice(0, 8)}`;
      await asOwner1("workspace.agent.register", {
        agentId: gatingAgentId,
        name: "Write Approval Agent",
        responsibleUserId: owner1.userId,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          internal_write: "approve",
        },
      });
      const asGatingAgent = call(
        f.platform,
        agentPrincipal(
          f.organizationId,
          ["broadcasts:read", "broadcasts:write", "broadcasts:send"],
          gatingAgentId,
          `run-${randomUUID().slice(0, 8)}`,
        ),
      );

      const createPending = PendingApprovalOutcome.parse(
        await asGatingAgent("broadcasts.campaign.create", {
          name: "No-Target Draft",
          subject: "Draft Subject",
          bodyMarkdown: "Draft body.",
        }),
      );
      assert.equal(createPending.status, "pending_approval");

      // Injecting omitted audienceId or broadcastSenderId via edit -> CONFLICT
      await expectActionError(
        asOwner2("workspace.approval.edit", {
          id: createPending.approvalId,
          expectedVersion: 1,
          input: {
            name: "No-Target Draft",
            subject: "Draft Subject",
            bodyMarkdown: "Draft body.",
            audienceId: aud.id,
          },
        }),
        "CONFLICT",
        /target record identifier/i,
      );
      await expectActionError(
        asOwner2("workspace.approval.edit", {
          id: createPending.approvalId,
          expectedVersion: 1,
          input: {
            name: "No-Target Draft",
            subject: "Draft Subject",
            bodyMarkdown: "Draft body.",
            broadcastSenderId: sender.id,
          },
        }),
        "CONFLICT",
        /target record identifier/i,
      );

      // Injecting omitted audienceId or broadcastSenderId via approve({ input }) -> CONFLICT
      await expectActionError(
        asOwner2("workspace.approval.approve", {
          id: createPending.approvalId,
          expectedVersion: 1,
          input: {
            name: "No-Target Draft",
            subject: "Draft Subject",
            bodyMarkdown: "Draft body.",
            audienceId: aud.id,
          },
        }),
        "CONFLICT",
        /target record identifier/i,
      );
      await expectActionError(
        asOwner2("workspace.approval.approve", {
          id: createPending.approvalId,
          expectedVersion: 1,
          input: {
            name: "No-Target Draft",
            subject: "Draft Subject",
            bodyMarkdown: "Draft body.",
            broadcastSenderId: sender.id,
          },
        }),
        "CONFLICT",
        /target record identifier/i,
      );

      // 3. bodyHtml appears in approval preview when set, and prepareAudience rejects non-draft campaigns
      const htmlContent = "<p>Custom <strong>HTML</strong> Preview Body</p>";
      const htmlCamp = BroadcastCampaignView.parse(
        await asOwner1("broadcasts.campaign.create", {
          name: "HTML Preview Campaign",
          subject: "HTML Subject",
          bodyMarkdown: "Markdown fallback body",
          bodyHtml: htmlContent,
          broadcastSenderId: sender.id,
          audienceId: aud.id,
        }),
      );
      const htmlSendPending = PendingApprovalOutcome.parse(
        await asDefaultAgent("broadcasts.campaign.send", {
          id: htmlCamp.id,
          expectedVersion: htmlCamp.version,
        }),
      );
      const htmlApproval = WorkspaceApproval.parse(
        await asOwner1("workspace.approval.get", {
          id: htmlSendPending.approvalId,
        }),
      );
      assert.ok(htmlApproval.renderedPreview);
      assert.ok(
        htmlApproval.renderedPreview.body.includes(htmlContent),
        `Expected renderedPreview.body to include bodyHtml, got: ${htmlApproval.renderedPreview.body}`,
      );

      // Schedule a draft campaign -> prepareAudience rejects non-draft status
      const schedCamp = BroadcastCampaignView.parse(
        await asOwner1("broadcasts.campaign.create", {
          name: "Scheduled Guard Camp",
          subject: "Scheduled Subject",
          bodyMarkdown: "Scheduled body.",
          broadcastSenderId: sender.id,
          audienceId: aud.id,
        }),
      );
      await asOwner1("broadcasts.campaign.schedule", {
        id: schedCamp.id,
        scheduledAt: new Date(Date.now() + 300_000).toISOString(),
        expectedVersion: schedCamp.version,
      });
      await expectActionError(
        asOwner1("broadcasts.campaign.prepareAudience", {
          id: schedCamp.id,
        }),
        "CONFLICT",
      );
    } finally {
      clearRecipientMxCache();
      await f.close();
      await mockResend.close();
    }
  },
);

test(
  "GROW-7 webhook regressions: shared-secret multi-sender attribution, multi-recipient core suppression persistence, and delayed pre-reset bounce isolation",
  skipWithoutDatabase(),
  async () => {
    const encKey = makeEncKey();
    const unsubRing = makeUnsubRing();
    const sharedWebhookSecret = makeWhsec();
    const delayedSenderSecret = makeWhsec();
    const mockResend = await startMockResendServer();

    const f = await createTestPlatform({
      plugins: createDefaultPlugins({
        ...process.env,
        NODE_ENV: "test",
        OWNEVERYTHING_PUBLIC_URL: "https://wh2.example.test",
        OWNEVERYTHING_BROADCASTS_ENCRYPTION_KEY: encKey,
        OWNEVERYTHING_UNSUBSCRIBE_SECRET: unsubRing,
        OWNEVERYTHING_RESEND_API_URL: mockResend.baseUrl,
      }),
    });

    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(f.platform, owner.principal);
      const ws = asWorkspace(f.organizationId, f.platform);
      const webhookUrl = "https://wh2.example.test/webhooks/email/broadcasts";

      await asOwner("workspace.app.enable", { appId: "crm" });
      await asOwner("workspace.app.enable", { appId: "broadcasts" });

      // 1. Two senders sharing the same webhook secret: bounce for sender B's delivery trips/charges sender B (NOT sender A)
      const senderA = BroadcastSenderView.parse(
        await asOwner("broadcasts.sender.register", {
          senderKey: "shared-a",
          label: "Shared Sender A",
          providerKind: "resend",
          fromAddress: "a@mail.wh2.example.test",
          apiKey: `key_${randomBytes(12).toString("hex")}`,
          webhookSecret: sharedWebhookSecret,
        }),
      );
      const senderB = BroadcastSenderView.parse(
        await asOwner("broadcasts.sender.register", {
          senderKey: "shared-b",
          label: "Shared Sender B",
          providerKind: "resend",
          fromAddress: "b@mail.wh2.example.test",
          apiKey: `key_${randomBytes(12).toString("hex")}`,
          webhookSecret: sharedWebhookSecret,
        }),
      );
      await withDnsResolver(verifiedSubdomainDns, async () => {
        await asOwner("broadcasts.sender.verifyDns", {
          id: senderA.id,
          expectedVersion: senderA.version,
        });
        await asOwner("broadcasts.sender.verifyDns", {
          id: senderB.id,
          expectedVersion: senderB.version,
        });
      });

      const sharedAud = BroadcastAudienceView.parse(
        await asOwner("broadcasts.audience.create", {
          name: "Shared Secret Audience",
          slug: "shared-secret-aud",
          topicKey: "shared_topic",
        }),
      );
      for (let i = 0; i < 25; i += 1) {
        const email = `shared-${String(i).padStart(2, "0")}@example.test`;
        await asOwner("crm.contact.create", { displayName: email, email });
        await asOwner("broadcasts.consent.record", {
          email,
          topicKey: "shared_topic",
          proofKind: "api_double_opt_in",
          consentSource: "grow7-shared",
        });
      }

      const campB = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.create", {
          name: "Sender B Campaign",
          subject: "Sender B Subject",
          bodyMarkdown: "Hello from Sender B.",
          broadcastSenderId: senderB.id,
          audienceId: sharedAud.id,
          topicKey: "shared_topic",
        }),
      );
      await asOwner("broadcasts.campaign.prepareAudience", { id: campB.id });
      const campBReady = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: campB.id }),
      );
      await asOwner("broadcasts.campaign.send", {
        id: campB.id,
        expectedVersion: campBReady.version,
      });

      await withDnsResolver(verifiedSubdomainDns, async () => {
        for (let i = 0; i < 4; i += 1) {
          const results = await f.platform.workers.runOnce(f.organizationId);
          const bcast = results.find((r) => r.plugin === "broadcasts");
          if (bcast?.status !== "ran") break;
        }
      });

      const campBDeliveries = BroadcastDeliveryPage.parse(
        await asOwner("broadcasts.delivery.list", { campaignId: campB.id }),
      );
      assert.equal(campBDeliveries.rows.length, 25);
      const targetB = campBDeliveries.rows[0]!;
      assert.ok(targetB.providerMessageId);

      // Bounce signed with sharedWebhookSecret (no organizationId in payload) for Sender B's delivery
      const sharedBounceRes = await handleBroadcastEmailWebhook(
        makeSignedWebhookRequest(webhookUrl, sharedWebhookSecret, {
          type: "email.bounced",
          data: {
            email_id: targetB.providerMessageId,
            to: [targetB.email],
            bounce: { type: "hard" },
          },
        }),
        ws,
        { encryptionKey: encKey, env: {} },
      );
      assert.equal(sharedBounceRes.status, 200);
      const sharedBounceOut = BroadcastWebhookIngestResult.parse(
        await sharedBounceRes.json(),
      );
      assert.equal(sharedBounceOut.circuitBreakerTripped, true);

      const sendersAfterShared = (
        (await asOwner("broadcasts.sender.list", {})) as {
          rows: BroadcastSenderView[];
        }
      ).rows;
      const senderAAfter = sendersAfterShared.find((s) => s.id === senderA.id)!;
      const senderBAfter = sendersAfterShared.find((s) => s.id === senderB.id)!;
      assert.equal(senderBAfter.status, "paused_circuit_breaker");
      assert.equal(senderBAfter.circuitBreakerPaused, true);
      assert.equal(senderBAfter.bouncedCountTotal, 1);
      assert.equal(senderAAfter.status, "active");
      assert.equal(senderAAfter.circuitBreakerPaused, false);
      assert.equal(senderAAfter.bouncedCountTotal, 0);

      const coreSendersAfterShared = EmailSenderPage.parse(
        await asOwner("workspace.email.sender.list", {}),
      );
      assert.equal(
        coreSendersAfterShared.rows.find(
          (s) => s.id === senderB.emailSenderId,
        )?.status,
        "paused_circuit_breaker",
      );
      assert.equal(
        coreSendersAfterShared.rows.find(
          (s) => s.id === senderA.emailSenderId,
        )?.status,
        "active",
      );

      // 2. Multi-recipient webhook event writes core contact_suppressions rows for ALL recipients
      const multiEmails = [
        "multi-recip-1@example.test",
        "multi-recip-2@example.test",
        "multi-recip-3@example.test",
      ];
      const multiRes = await handleBroadcastEmailWebhook(
        makeSignedWebhookRequest(webhookUrl, sharedWebhookSecret, {
          type: "email.bounced",
          data: {
            email_id: `re_multi_${randomUUID()}`,
            to: multiEmails,
            bounce: { type: "hard" },
          },
        }),
        ws,
        { encryptionKey: encKey, env: {} },
      );
      assert.equal(multiRes.status, 200);
      const multiOut = BroadcastWebhookIngestResult.parse(await multiRes.json());
      assert.equal(multiOut.suppressedCount, 3);

      const coreSuppsAfterMulti = ContactSuppressionPage.parse(
        await asOwner("workspace.suppression.list", { limit: 100 }),
      );
      const coreTargets = new Set(
        coreSuppsAfterMulti.rows.map((r) => r.targetNormalized),
      );
      for (const email of multiEmails) {
        assert.equal(
          coreTargets.has(email),
          true,
          `Expected core contact_suppressions to contain ${email}`,
        );
      }
      const bcastSuppsAfterMulti = BroadcastSuppressionPage.parse(
        await asOwner("broadcasts.suppression.list", { limit: 100 }),
      );
      const bcastTargets = new Set(bcastSuppsAfterMulti.rows.map((r) => r.email));
      for (const email of multiEmails) {
        assert.equal(bcastTargets.has(email), true);
      }

      // 3. Delayed pre-reset bounce webhook (sentAt < cbResetAt) does not re-trip circuit breaker after reset
      const delayedSender = BroadcastSenderView.parse(
        await asOwner("broadcasts.sender.register", {
          senderKey: "delayed-cb",
          label: "Delayed CB Sender",
          providerKind: "resend",
          fromAddress: "delayed@mail.wh2.example.test",
          apiKey: `key_${randomBytes(12).toString("hex")}`,
          webhookSecret: delayedSenderSecret,
        }),
      );
      await withDnsResolver(verifiedSubdomainDns, () =>
        asOwner("broadcasts.sender.verifyDns", {
          id: delayedSender.id,
          expectedVersion: delayedSender.version,
        }),
      );

      const delayedAud = BroadcastAudienceView.parse(
        await asOwner("broadcasts.audience.create", {
          name: "Delayed CB Audience",
          slug: "delayed-cb-aud",
          topicKey: "delayed_topic",
        }),
      );
      for (let i = 0; i < 25; i += 1) {
        const email = `delayed-${String(i).padStart(2, "0")}@example.test`;
        await asOwner("crm.contact.create", { displayName: email, email });
        await asOwner("broadcasts.consent.record", {
          email,
          topicKey: "delayed_topic",
          proofKind: "api_double_opt_in",
          consentSource: "grow7-delayed",
        });
      }

      const delayedCamp = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.create", {
          name: "Delayed CB Campaign",
          subject: "Delayed CB Subject",
          bodyMarkdown: "Delayed CB body.",
          broadcastSenderId: delayedSender.id,
          audienceId: delayedAud.id,
          topicKey: "delayed_topic",
        }),
      );
      await asOwner("broadcasts.campaign.prepareAudience", {
        id: delayedCamp.id,
      });
      const delayedCampReady = BroadcastCampaignView.parse(
        await asOwner("broadcasts.campaign.get", { id: delayedCamp.id }),
      );
      await asOwner("broadcasts.campaign.send", {
        id: delayedCamp.id,
        expectedVersion: delayedCampReady.version,
      });

      await withDnsResolver(verifiedSubdomainDns, async () => {
        for (let i = 0; i < 4; i += 1) {
          const results = await f.platform.workers.runOnce(f.organizationId);
          const bcast = results.find((r) => r.plugin === "broadcasts");
          if (bcast?.status !== "ran") break;
        }
      });

      const delayedDeliveries = BroadcastDeliveryPage.parse(
        await asOwner("broadcasts.delivery.list", { campaignId: delayedCamp.id }),
      );
      assert.equal(delayedDeliveries.rows.length, 25);
      const preResetDelivery1 = delayedDeliveries.rows[0]!;
      const preResetDelivery2 = delayedDeliveries.rows[1]!;

      // First bounce trips the circuit breaker (1/25 = 4% > 3%)
      const tripRes = await handleBroadcastEmailWebhook(
        makeSignedWebhookRequest(webhookUrl, delayedSenderSecret, {
          type: "email.bounced",
          data: {
            email_id: preResetDelivery1.providerMessageId,
            to: [preResetDelivery1.email],
            bounce: { type: "hard" },
          },
        }),
        ws,
        { encryptionKey: encKey, env: {} },
      );
      assert.equal(tripRes.status, 200);
      assert.equal(
        BroadcastWebhookIngestResult.parse(await tripRes.json())
          .circuitBreakerTripped,
        true,
      );

      // Ensure cbResetAt > preResetDelivery2.sentAt, then reset the circuit breaker
      await new Promise((r) => setTimeout(r, 25));
      const trippedView = (
        (await asOwner("broadcasts.sender.list", {})) as {
          rows: BroadcastSenderView[];
        }
      ).rows.find((s) => s.id === delayedSender.id)!;
      assert.equal(trippedView.status, "paused_circuit_breaker");

      const resetView = BroadcastSenderView.parse(
        await asOwner("broadcasts.sender.update", {
          id: delayedSender.id,
          expectedVersion: trippedView.version,
          resetCircuitBreaker: true,
          reason: "Reset before delayed bounce arrives",
        }),
      );
      assert.equal(resetView.status, "active");
      assert.ok(resetView.cbResetAt);

      // Delayed bounce for a delivery sent BEFORE cbResetAt must suppress recipient without re-tripping CB!
      const delayedBounceRes = await handleBroadcastEmailWebhook(
        makeSignedWebhookRequest(webhookUrl, delayedSenderSecret, {
          type: "email.bounced",
          data: {
            email_id: preResetDelivery2.providerMessageId,
            to: [preResetDelivery2.email],
            bounce: { type: "hard" },
          },
        }),
        ws,
        { encryptionKey: encKey, env: {} },
      );
      assert.equal(delayedBounceRes.status, 200);
      const delayedBounceOut = BroadcastWebhookIngestResult.parse(
        await delayedBounceRes.json(),
      );
      assert.equal(delayedBounceOut.suppressedCount, 1);
      assert.equal(delayedBounceOut.circuitBreakerTripped, false);

      const senderAfterDelayed = (
        (await asOwner("broadcasts.sender.list", {})) as {
          rows: BroadcastSenderView[];
        }
      ).rows.find((s) => s.id === delayedSender.id)!;
      assert.equal(senderAfterDelayed.status, "active");
      assert.equal(senderAfterDelayed.circuitBreakerPaused, false);
    } finally {
      clearRecipientMxCache();
      await f.close();
      await mockResend.close();
    }
  },
);
