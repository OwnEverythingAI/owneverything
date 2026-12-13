import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import {
  BroadcastAudienceSegmentedPreviewResult,
  BroadcastAudienceView,
  BroadcastCampaignView,
  BroadcastConsentRecordPage,
  BroadcastConsentRecordView,
  BroadcastDeliveryPage,
  BroadcastSenderView,
  BroadcastSuppressionPage,
  BroadcastWebhookEventPage,
  BroadcastWebhookIngestResult,
  CompanyRecord,
  ContactRecord,
  ContactSearchPage,
  ContactSuppressionPage,
  CrmListEntryPage,
  EmailBulkPort,
  EmailSenderPage,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  type BulkEmailMessage,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  ActionRuntime,
  AttributeRegistry,
  ConfigurationRegistry,
  PluginRegistry,
  PortRegistry,
  PostgresOutboxEventBus,
  WorkerLoopRegistry,
  clearRecipientMxCache,
  companies,
  contacts,
  coreSchema,
  createDb,
  migrateCore,
  setWorkspaceAppEnabled,
  verifyUnsubscribeToken,
  withDnsResolver,
  type Db,
  type DnsResolver,
  type Principal,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import {
  createBroadcastsServerPlugin,
  migrateBroadcasts,
} from "./server.ts";
import {
  broadcastConsentRecords,
  broadcastSenders,
} from "./schema.ts";
import { openSenderSecret, resolveBroadcastsEncryptionKey } from "./credentials.ts";
import { computeRollingWindowCutoff } from "./webhooks.ts";

const dbUrl = process.env["DATABASE_URL"];
const skip = dbUrl ? false : "DATABASE_URL not set";

const rolePermissions = {
  owner: [
    "app:manage",
    "approval:read",
    "approval:manage",
    "configuration:publish",
    "email:read",
    "email:manage",
    "broadcasts:read",
    "broadcasts:write",
    "broadcasts:send",
    "broadcasts:manage",
    "broadcasts:ingest",
  ],
  editor: [
    "broadcasts:read",
    "broadcasts:write",
    "broadcasts:send",
    "customer:read",
    "person:read",
  ],
  viewer: ["broadcasts:read"],
} as const;

let connection: ReturnType<typeof createDb>;

before(async () => {
  if (!dbUrl) return;
  connection = createDb(dbUrl);
  await migrateCore(connection.db);
  await migrateBroadcasts(connection.db);
});

after(async () => {
  if (connection) await connection.close();
});

const verifiedDns: DnsResolver = {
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

async function seedWorkspace(
  db: Db,
  organizationId: string,
  members: Array<{ id: string; role: "owner" | "editor" | "viewer" }>,
) {
  await setWorkspaceAppEnabled(db, organizationId, "broadcasts", true);
  await setWorkspaceAppEnabled(db, organizationId, "crm", true);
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

interface CapturedBatch {
  credentials: Readonly<Record<string, string>>;
  message: BulkEmailMessage;
}

function buildGrow7Platform(
  db: Db,
  options: {
    encryptionKey?: string;
    unsubscribeSecret?: string;
    publicUrl?: string;
    onBatchSend?: (batch: CapturedBatch) => Promise<void> | void;
  } = {},
) {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const configurations = new ConfigurationRegistry();
  const attributes = new AttributeRegistry(plugins);
  const workers = new WorkerLoopRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db, { mode: "poll" });
  const ports = new PortRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);
  const execute: ActionRuntime["execute"] = (...args) =>
    runtime.execute(...args);

  const sentBatches: CapturedBatch[] = [];

  plugins.register({
    name: "resend-mock",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    provides: [EmailBulkPort.key],
  });
  ports.provide("resend-mock", EmailBulkPort, {
    provider: "resend",
    async sendBatch({ credentials, message }) {
      const captured = { credentials, message };
      sentBatches.push(captured);
      if (options.onBatchSend) {
        await options.onBatchSend(captured);
      }
      return {
        results: message.recipients.map((r) => ({
          to: r.to,
          idempotencyKey: r.idempotencyKey,
          status: "accepted" as const,
          providerMessageId: `msg_${randomUUID()}`,
          internetMessageId: `<${randomUUID()}@mail.grow7.test>`,
        })),
      };
    },
  });

  // Lightweight CRM read actions backed by Postgres contacts & companies tables
  plugins.register({
    name: "crm",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    permissions: ["customer:read", "person:read"],
    actions: [
      "crm.contact.search",
      "crm.contact.get",
      "crm.company.get",
      "crm.listEntry.list",
    ],
  });
  actions.register("crm", {
    name: "crm.contact.search",
    description: "Test CRM contact search",
    permission: "person:read",
    mutation: false,
    input: z.object({
      query: z.string().optional(),
      limit: z.number().int().positive().max(200).optional(),
      after: z.string().optional(),
    }).passthrough(),
    output: ContactSearchPage,
    handler: async (rawInput, ctx) => {
      const limit = Math.min(Number(rawInput.limit ?? 100), 200);
      const conditions = [eq(contacts.organizationId, ctx.organizationId)];
      if (rawInput.after) {
        conditions.push(gt(contacts.id, rawInput.after));
      }
      const rows = await ctx.tx
        .select()
        .from(contacts)
        .where(and(...conditions))
        .orderBy(asc(contacts.id))
        .limit(limit + 1);
      const hasMore = rows.length > limit;
      const pageRows = hasMore ? rows.slice(0, limit) : rows;
      return ContactSearchPage.parse({
        rows: pageRows.map((r) => ({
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
        nextCursor: hasMore ? pageRows[pageRows.length - 1]!.id : null,
      });
    },
  });
  actions.register("crm", {
    name: "crm.contact.get",
    description: "Test CRM contact get",
    permission: "person:read",
    mutation: false,
    input: z.object({ id: z.uuid() }),
    output: ContactRecord,
    handler: async (rawInput, ctx) => {
      const [r] = await ctx.tx
        .select()
        .from(contacts)
        .where(
          and(
            eq(contacts.organizationId, ctx.organizationId),
            eq(contacts.id, rawInput.id),
          ),
        )
        .limit(1);
      if (!r) throw new ActionError("NOT_FOUND", "Contact not found");
      return ContactRecord.parse({
        id: r.id,
        companyId: r.companyId,
        displayName: r.displayName,
        email: r.email,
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
      });
    },
  });
  actions.register("crm", {
    name: "crm.company.get",
    description: "Test CRM company get",
    permission: "customer:read",
    mutation: false,
    input: z.object({ id: z.uuid() }),
    output: CompanyRecord,
    handler: async (rawInput, ctx) => {
      const [r] = await ctx.tx
        .select()
        .from(companies)
        .where(
          and(
            eq(companies.organizationId, ctx.organizationId),
            eq(companies.id, rawInput.id),
          ),
        )
        .limit(1);
      if (!r) throw new ActionError("NOT_FOUND", "Company not found");
      return CompanyRecord.parse({
        id: r.id,
        name: r.name,
        domain: null,
        industry: null,
        sizeBand: null,
        address: null,
        attributes: {},
        customAttributes: Object.fromEntries(
          Object.entries(r.attributes ?? {}).filter(([k]) =>
            /^[a-z][a-z0-9_]*$/.test(k),
          ),
        ),
        version: r.version,
      });
    },
  });
  actions.register("crm", {
    name: "crm.listEntry.list",
    description: "Test CRM list entries empty page",
    permission: "person:read",
    mutation: false,
    input: z.object({ listId: z.string() }).passthrough(),
    output: CrmListEntryPage,
    handler: async () => ({ rows: [], nextOffset: null }),
  });

  const encKey = options.encryptionKey ?? randomBytes(32).toString("base64");
  const unsubSecret =
    options.unsubscribeSecret ?? `v1:${randomBytes(32).toString("base64url")}`;
  const publicUrl = options.publicUrl ?? "https://app.grow7.test";

  const broadcastsPlugin = createBroadcastsServerPlugin({
    rolePermissions,
    publicUrl,
    encryptionKey: encKey,
    unsubscribeSecret: unsubSecret,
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

  return {
    runtime,
    actions,
    workers,
    bus,
    ports,
    sentBatches,
    encKey,
    unsubSecret,
    publicUrl,
  };
}

test(
  "GROW-7: sender registration enforces subdomain policy, seals & rotates credentials, verifies DNS outside tx, and gates campaign send",
  { skip },
  async () => {
    const org = `g7-sender-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const editorId = `editor-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [
      { id: ownerId, role: "owner" },
      { id: editorId, role: "editor" },
    ]);

    const platform = buildGrow7Platform(connection.db);
    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };
    const editorP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: editorId },
      permissions: [...rolePermissions.editor],
    };

    // 1. Editor forbidden from registering sender
    await assert.rejects(
      platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "broadcasts-editor-try",
          label: "Blocked",
          fromAddress: "news@mail.grow7.test",
        },
        editorP,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "FORBIDDEN",
    );

    // 2. Apex / root domain rejected
    await assert.rejects(
      platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "broadcasts-apex",
          label: "Apex Domain",
          fromAddress: "news@grow7apex.com",
        },
        ownerP,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "INVALID_INPUT",
    );

    // 3. Dedicated subdomain succeeds and seals both apiKey and webhookSecret
    const registered = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "broadcasts-main",
          label: "Main Subdomain Sender",
          providerKind: "resend",
          fromAddress: "newsletter@mail.grow7.test",
          replyTo: "replies@grow7.test",
          dkimSelectors: ["resend"],
          dailyCap: 500,
          apiKey: "re_test_key_v1",
          webhookSecret: "whsec_v1_secret",
        },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(registered.status, "pending_dns");
    assert.equal(registered.hasApiKey, true);
    assert.equal(registered.hasWebhookSecret, true);
    assert.equal(registered.credentialVersion, 1);

    const coreSenders = EmailSenderPage.parse(
      await platform.runtime.execute("workspace.email.sender.list", {}, ownerP),
    );
    assert.equal(
      coreSenders.rows.some(
        (s) =>
          s.id === registered.emailSenderId && s.mailLane === "broadcast_bulk",
      ),
      true,
    );

    // 4. Rotate only apiKey -> bumps credentialVersion to 2 and preserves untouched webhookSecret under version 2 AAD
    const updated = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.update",
        {
          id: registered.id,
          expectedVersion: registered.version,
          apiKey: "re_test_key_v2",
        },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(updated.credentialVersion, 2);

    const [senderRow] = await connection.db
      .select()
      .from(broadcastSenders)
      .where(
        and(
          eq(broadcastSenders.organizationId, org),
          eq(broadcastSenders.id, registered.id),
        ),
      );
    const derivedKey = resolveBroadcastsEncryptionKey(platform.encKey);
    assert.equal(
      openSenderSecret(
        senderRow!.apiKeyEncrypted!,
        derivedKey,
        org,
        registered.id,
        2,
        "api_key",
      ),
      "re_test_key_v2",
    );
    assert.equal(
      openSenderSecret(
        senderRow!.webhookSecretEncrypted!,
        derivedKey,
        org,
        registered.id,
        2,
        "webhook_secret",
      ),
      "whsec_v1_secret",
    );

    // 5. Campaign cannot send before DNS verification passes
    const camp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "DNS Gate Campaign",
          subject: "Hello {{first_name}}",
          bodyMarkdown: "Test body",
          broadcastSenderId: registered.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    await assert.rejects(
      platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: camp.id },
        ownerP,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    // 6. Verify DNS outside tx -> sender activates cleanly
    const verified = BroadcastSenderView.parse(
      await withDnsResolver(verifiedDns, () =>
        platform.runtime.execute(
          "broadcasts.sender.verifyDns",
          { id: registered.id, expectedVersion: updated.version },
          ownerP,
          randomUUID(),
        ),
      ),
    );
    assert.equal(verified.status, "active");
    assert.equal(verified.dnsStatus?.ok, true);
  },
);

test(
  "GROW-7: outbox subscribers (guarded when disabled), multi-town segmentation, DOI consent gate, <=100 batching, beforeRecipientClaimCheck isolation, /p/u/<token> minting & suppression sync, and deferred approval snapshot",
  { skip },
  async () => {
    const org = `g7-batch-${randomUUID()}`;
    const orgDisabled = `g7-disabled-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    const agentId = `agent-${randomUUID()}`;

    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);
    await setWorkspaceAppEnabled(connection.db, orgDisabled, "broadcasts", false);

    const platform = buildGrow7Platform(connection.db);
    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    // 1. Outbox subscriber guard: disabled org receives capture.submission.confirmed without failing or inserting consent
    await platform.bus.publish({
      id: randomUUID(),
      type: "capture.submission.confirmed",
      aggregateId: randomUUID(),
      organizationId: orgDisabled,
      occurredAt: new Date().toISOString(),
      actor: { kind: "service", id: "capture.test" },
      payload: {
        submissionId: randomUUID(),
        formId: randomUUID(),
        formSlug: "town-news",
        emailNormalized: "disabled@town.test",
      },
    });
    await platform.bus.drain();

    const disabledConsent = await connection.db
      .select()
      .from(broadcastConsentRecords)
      .where(eq(broadcastConsentRecords.organizationId, orgDisabled));
    assert.equal(disabledConsent.length, 0);

    // 2. Register and verify sender
    const sender = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "broadcasts-towns",
          label: "Town Updates",
          providerKind: "resend",
          fromAddress: "updates@news.grow7.test",
          dkimSelectors: ["resend"],
          apiKey: "re_town_secret",
          webhookSecret: "whsec_town_secret",
        },
        ownerP,
        randomUUID(),
      ),
    );
    await withDnsResolver(verifiedDns, () =>
      platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: sender.id },
        ownerP,
        randomUUID(),
      ),
    );

    // 3. Seed 103 Westport eligible residents, 1 Fairfield resident (excluded town), 1 Westport user without confirmed consent
    for (let i = 0; i < 103; i += 1) {
      const email = `resident-${String(i).padStart(3, "0")}@westport.test`;
      await connection.db.insert(contacts).values({
        organizationId: org,
        id: randomUUID(),
        displayName: `Resident ${i}`,
        email,
        attributes: {
          town: "Westport",
          tags: ["town_digest", i === 1 ? "vip" : "general"],
          emailOptIn: true,
        },
        version: 1,
      });
    }
    await connection.db.insert(contacts).values({
      organizationId: org,
      id: randomUUID(),
      displayName: "Fairfield User",
      email: "user@fairfield.test",
      attributes: { town: "Fairfield", tags: ["town_digest"] },
      version: 1,
    });
    await connection.db.insert(contacts).values({
      organizationId: org,
      id: randomUUID(),
      displayName: "No Consent User",
      email: "noconsent@westport.test",
      attributes: { town: "Westport", tags: ["town_digest"] },
      version: 1,
    });

    // Grant DOI consent via capture.submission.confirmed outbox (resident-000) and API consent (1..102)
    await platform.bus.publish({
      id: randomUUID(),
      type: "capture.submission.confirmed",
      aggregateId: randomUUID(),
      organizationId: org,
      occurredAt: new Date().toISOString(),
      actor: { kind: "service", id: "capture.test" },
      payload: {
        submissionId: randomUUID(),
        formId: randomUUID(),
        formSlug: "westport-digest",
        emailNormalized: "resident-000@westport.test",
      },
    });
    await platform.bus.drain();

    const consentList = BroadcastConsentRecordPage.parse(
      await platform.runtime.execute(
        "broadcasts.consent.list",
        { email: "resident-000@westport.test" },
        ownerP,
      ),
    );
    assert.equal(consentList.rows.length, 1);
    assert.equal(consentList.rows[0]!.proofKind, "capture_doi");

    for (let i = 1; i < 103; i += 1) {
      BroadcastConsentRecordView.parse(
        await platform.runtime.execute(
          "broadcasts.consent.record",
          {
            email: `resident-${String(i).padStart(3, "0")}@westport.test`,
            topicKey: "town_digest",
            proofKind: "api_double_opt_in",
            consentSource: "api:signup",
          },
          ownerP,
          randomUUID(),
        ),
      );
    }

    // Revoke noconsent@ after confirmation
    await platform.runtime.execute(
      "broadcasts.consent.record",
      {
        email: "noconsent@westport.test",
        topicKey: "town_digest",
        proofKind: "api_double_opt_in",
        consentSource: "api:signup",
      },
      ownerP,
      randomUUID(),
    );
    await platform.runtime.execute(
      "broadcasts.consent.revoke",
      {
        email: "noconsent@westport.test",
        topicKey: "town_digest",
        reason: "user_requested",
      },
      ownerP,
      randomUUID(),
    );

    // 4. Create segmented multi-town audience (any DOI source) + capture-scoped audience
    const audience = BroadcastAudienceView.parse(
      await platform.runtime.execute(
        "broadcasts.audience.create",
        {
          name: "Westport Digest",
          slug: "westport-digest",
          topicKey: "town_digest",
          geoFilter: { cities: ["Westport"], townAttributeKey: "town" },
          tagFilter: { tags: ["town_digest"], matchMode: "any" },
          captureFormSlugs: [],
          requireDoubleOptIn: true,
        },
        ownerP,
        randomUUID(),
      ),
    );

    const captureOnlyAudience = BroadcastAudienceView.parse(
      await platform.runtime.execute(
        "broadcasts.audience.create",
        {
          name: "Westport Capture Only",
          slug: "westport-capture-only",
          topicKey: "town_digest",
          geoFilter: { cities: ["Westport"], townAttributeKey: "town" },
          tagFilter: { tags: ["town_digest"], matchMode: "any" },
          captureFormSlugs: ["westport-digest"],
          requireDoubleOptIn: true,
        },
        ownerP,
        randomUUID(),
      ),
    );
    const captureOnlyPreview = BroadcastAudienceSegmentedPreviewResult.parse(
      await platform.runtime.execute(
        "broadcasts.audience.preview",
        { id: captureOnlyAudience.id, limit: 10 },
        ownerP,
      ),
    );
    assert.equal(captureOnlyPreview.eligibleCount, 1);

    const preview = BroadcastAudienceSegmentedPreviewResult.parse(
      await platform.runtime.execute(
        "broadcasts.audience.preview",
        { id: audience.id, limit: 10 },
        ownerP,
      ),
    );
    assert.equal(preview.totalMatchedCrm, 105); // 103 residents + noconsent + fairfield scanned
    assert.equal(preview.eligibleCount, 103); // Fairfield excluded by geoFilter, noconsent by DOI gate
    assert.equal(preview.excludedMissingConsentCount, 1);

    // 5. Agent approval in tx -> deferred worker pre-snapshot (no premature "sent"!)
    await connection.db.execute(
      sql`insert into managed_agents (organization_id, agent_id, owner_user_id, enabled, created_at, updated_at)
          values (${org}, ${agentId}, ${ownerId}, true, now(), now())
          on conflict do nothing`,
    );
    const agentP: Principal = {
      organizationId: org,
      actor: { kind: "agent", id: agentId },
      permissions: [...rolePermissions.editor],
    };

    const camp = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Westport Weekly",
          subject: "Westport Town Digest",
          previewText: "This week in {{town}}",
          bodyMarkdown: "Hi {{display_name}}, news from {{town}}!",
          broadcastSenderId: sender.id,
          audienceId: audience.id,
        },
        ownerP,
        randomUUID(),
      ),
    );

    const pending = PendingApprovalOutcome.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.send",
        { id: camp.id },
        agentP,
        randomUUID(),
      ),
    );
    assert.equal(pending.status, "pending_approval");

    const approved = z
      .object({ status: z.string() })
      .parse(
        await platform.runtime.execute(
          "workspace.approval.approve",
          { id: pending.approvalId, note: "Send digest" },
          ownerP,
          randomUUID(),
        ),
      );
    assert.equal(approved.status, "approved");

    const afterApprove = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: camp.id },
        ownerP,
      ),
    );
    assert.equal(afterApprove.status, "sending");

    const loop = platform.workers
      .list()
      .find((w) => w.id === "delivery-dispatch")!;
    clearRecipientMxCache();

    // Suppress resident-001 mid-batch during pre-Tx MX lookup -> isolated-blocked while remaining 99 recipients in batch 1 send cleanly!
    let raceTriggered = false;
    await withDnsResolver(
      {
        resolveTxt: verifiedDns.resolveTxt,
        async resolveMx() {
          if (!raceTriggered) {
            raceTriggered = true;
            await platform.runtime.execute(
              "workspace.suppression.add",
              {
                matchKind: "address",
                target: "resident-001@westport.test",
                scope: "marketing_all",
                reason: "unsubscribe",
              },
              ownerP,
              randomUUID(),
            );
            await platform.bus.drain();
          }
          return [{ exchange: "mx1.example.test", priority: 10 }];
        },
      },
      async () => {
        const progressed = await loop.runOnce({
          db: connection.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId: org,
          signal: new AbortController().signal,
        });
        assert.equal(progressed, true);
      },
    );

    assert.equal(platform.sentBatches.length, 1);
    assert.equal(platform.sentBatches[0]!.credentials["apiKey"], "re_town_secret");
    assert.equal(platform.sentBatches[0]!.message.recipients.length, 99);

    const sampleRecipient = platform.sentBatches[0]!.message.recipients[0]!;
    assert.match(sampleRecipient.text ?? "", /https:\/\/app\.grow7\.test\/p\/u\//);
    assert.match(sampleRecipient.html ?? "", /https:\/\/app\.grow7\.test\/p\/u\//);
    const listUnsubHeader = sampleRecipient.headers?.["List-Unsubscribe"] ?? "";
    const tokenMatch = /<https:\/\/app\.grow7\.test\/p\/u\/([^>]+)>/.exec(
      listUnsubHeader,
    );
    assert.ok(tokenMatch?.[1], `Expected /p/u/<token> header, got ${listUnsubHeader}`);

    // Run worker tick 2 for remaining 3 queued deliveries (103 - 100 = 3)
    await withDnsResolver(verifiedDns, async () => {
      const progressed2 = await loop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: new AbortController().signal,
      });
      assert.equal(progressed2, true);
    });
    assert.equal(platform.sentBatches.length, 2);
    assert.equal(platform.sentBatches[1]!.message.recipients.length, 3);

    const completed = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: camp.id },
        ownerP,
      ),
    );
    assert.equal(completed.status, "sent");
    assert.equal(completed.recipientCount, 103);
    assert.equal(completed.sentCount, 102);
    assert.equal(completed.suppressedCount, 1);

    // Verify minted /p/u/<token> verifies with marketing_all scope
    const tokenRaw = decodeURIComponent(tokenMatch[1]);
    const verifiedToken = verifyUnsubscribeToken(tokenRaw, {
      expectedOrganizationId: org,
      secretEnv: platform.unsubSecret,
    });
    assert.equal(verifiedToken.ok, true);
    if (verifiedToken.ok) {
      assert.equal(verifiedToken.claims.sub, sampleRecipient.to);
      assert.equal(verifiedToken.claims.scope, "marketing_all");
    }

    // Verify workspace.suppression.added outbox mirrored resident-001 into broadcast_suppressions & contact_suppressions
    const coreSup = ContactSuppressionPage.parse(
      await platform.runtime.execute(
        "workspace.suppression.list",
        { target: "resident-001@westport.test" },
        ownerP,
      ),
    );
    assert.equal(coreSup.rows.length, 1);
    assert.equal(coreSup.rows[0]!.scope, "marketing_all");

    const bcastSup = BroadcastSuppressionPage.parse(
      await platform.runtime.execute("broadcasts.suppression.list", {}, ownerP),
    );
    assert.equal(
      bcastSup.rows.some((s) => s.email === "resident-001@westport.test"),
      true,
    );
  },
);

test(
  "GROW-7: webhook ingest deduplicates replays, revokes consent, trips circuit breaker (>3% bounces on >=20 sends), pauses active campaigns -> reset -> resume cleanly",
  { skip },
  async () => {
    const org = `g7-webhook-${randomUUID()}`;
    const ownerId = `owner-${randomUUID()}`;
    await seedWorkspace(connection.db, org, [{ id: ownerId, role: "owner" }]);

    const platform = buildGrow7Platform(connection.db);
    const ownerP: Principal = {
      organizationId: org,
      actor: { kind: "user", id: ownerId },
      permissions: [...rolePermissions.owner],
    };

    const sender = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.register",
        {
          senderKey: "broadcasts-cb",
          label: "Circuit Breaker Sender",
          providerKind: "resend",
          fromAddress: "cb@mail.grow7.test",
          dkimSelectors: ["resend"],
          apiKey: "re_cb_key",
        },
        ownerP,
        randomUUID(),
      ),
    );
    await withDnsResolver(verifiedDns, () =>
      platform.runtime.execute(
        "broadcasts.sender.verifyDns",
        { id: sender.id },
        ownerP,
        randomUUID(),
      ),
    );

    // Seed 25 opted-in contacts and send campaign 1 (all 25 sent cleanly)
    for (let i = 0; i < 25; i += 1) {
      await connection.db.insert(contacts).values({
        organizationId: org,
        id: randomUUID(),
        displayName: `CB User ${i}`,
        email: `cb-${i}@domain.test`,
        attributes: { emailOptIn: true },
        version: 1,
      });
    }

    const camp1 = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Campaign One",
          subject: "CB Test 1",
          bodyMarkdown: "Body 1",
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "broadcasts.campaign.send",
      { id: camp1.id },
      ownerP,
      randomUUID(),
    );

    const loop = platform.workers
      .list()
      .find((w) => w.id === "delivery-dispatch")!;
    clearRecipientMxCache();
    await withDnsResolver(verifiedDns, () =>
      loop.runOnce({
        db: connection.db,
        runtime: platform.runtime,
        ports: platform.ports,
        organizationId: org,
        signal: new AbortController().signal,
      }),
    );

    const camp1Delivs = BroadcastDeliveryPage.parse(
      await platform.runtime.execute(
        "broadcasts.delivery.list",
        { campaignId: camp1.id, limit: 50 },
        ownerP,
      ),
    );
    assert.equal(camp1Delivs.rows.length, 25);

    const camp2 = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.create",
        {
          name: "Campaign Two Active",
          subject: "CB Test 2",
          bodyMarkdown: "Body 2",
          broadcastSenderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    await platform.runtime.execute(
      "broadcasts.campaign.schedule",
      {
        id: camp2.id,
        scheduledAt: new Date(Date.now() + 3_600_000).toISOString(),
      },
      ownerP,
      randomUUID(),
    );

    // Ingest 1 hard bounce -> bounce rate 1/25 = 4% (> 3% threshold) -> TRIPS CIRCUIT BREAKER!
    const bouncedDelivery = camp1Delivs.rows[0]!;
    const hash1 = createHash("sha256").update("evt-bounce-1").digest("hex");
    const ingest1 = BroadcastWebhookIngestResult.parse(
      await platform.runtime.execute(
        "broadcasts.webhook.ingest",
        {
          provider: "resend",
          sourceEventId: "evt_bounce_1",
          eventType: "email.bounced",
          payloadHash: hash1,
          kind: "hard_bounce",
          recipientEmails: [bouncedDelivery.email],
          providerMessageId: bouncedDelivery.providerMessageId,
          senderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(ingest1.duplicate, false);
    assert.equal(ingest1.suppressedCount, 1);
    assert.equal(ingest1.circuitBreakerTripped, true);

    // Duplicate replay with same eventId returns duplicate: true with 0 extra mutations
    const replay = BroadcastWebhookIngestResult.parse(
      await platform.runtime.execute(
        "broadcasts.webhook.ingest",
        {
          provider: "resend",
          sourceEventId: "evt_bounce_1",
          eventType: "email.bounced",
          payloadHash: hash1,
          kind: "hard_bounce",
          recipientEmails: [bouncedDelivery.email],
          providerMessageId: bouncedDelivery.providerMessageId,
          senderId: sender.id,
        },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(replay.duplicate, true);
    assert.equal(replay.suppressedCount, 0);

    const eventsPage = BroadcastWebhookEventPage.parse(
      await platform.runtime.execute("broadcasts.webhook.list", {}, ownerP),
    );
    assert.equal(eventsPage.rows.length, 1);

    const camp2Paused = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.get",
        { id: camp2.id },
        ownerP,
      ),
    );
    assert.equal(camp2Paused.status, "paused_circuit_breaker");

    // Cannot resume campaign while sender is circuit-breaker-paused
    await assert.rejects(
      platform.runtime.execute(
        "broadcasts.campaign.resume",
        { id: camp2.id },
        ownerP,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );

    const senderListBeforeReset = (
      await platform.runtime.execute("broadcasts.sender.list", {}, ownerP)
    ) as { rows: BroadcastSenderView[] };
    const senderTripped = senderListBeforeReset.rows.find(
      (s) => s.id === sender.id,
    )!;
    assert.equal(senderTripped.status, "paused_circuit_breaker");
    assert.equal(senderTripped.sentCountTotal, 25);
    assert.equal(senderTripped.bouncedCountTotal, 1);

    const senderReset = BroadcastSenderView.parse(
      await platform.runtime.execute(
        "broadcasts.sender.update",
        {
          id: sender.id,
          expectedVersion: senderTripped.version,
          resetCircuitBreaker: true,
          reason: "Cleaned bounce list",
        },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(senderReset.status, "active");
    assert.equal(senderReset.circuitBreakerPaused, false);
    assert.ok(senderReset.cbResetAt);
    assert.equal(senderReset.cbResetSentTotal, 25);
    assert.equal(senderReset.cbResetBouncedTotal, 1);

    const cutoff = computeRollingWindowCutoff(
      new Date(),
      7,
      new Date(senderReset.cbResetAt!),
    );
    assert.equal(cutoff.toISOString(), senderReset.cbResetAt);

    const camp2Resumed = BroadcastCampaignView.parse(
      await platform.runtime.execute(
        "broadcasts.campaign.resume",
        { id: camp2.id },
        ownerP,
        randomUUID(),
      ),
    );
    assert.equal(camp2Resumed.status, "sending");

    const outboxRows = await connection.db
      .select({ type: coreSchema.outbox.type })
      .from(coreSchema.outbox)
      .where(eq(coreSchema.outbox.organizationId, org));
    assert.equal(
      outboxRows.some((r) => r.type === "broadcasts.circuit_breaker.tripped"),
      true,
    );
  },
);
