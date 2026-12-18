import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  EmailBulkPort,
  EmailDispatchPage,
  EmailDispatchRecord,
  EmailOutboundPort,
  EmailSender,
  PLUGIN_API_VERSION,
  type BulkEmailMessage,
  type ContactSuppression,
  type EmailBulk,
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
  PostgresOutboxEventBus,
  clearRecipientMxCache,
  createDb,
  dispatchBulkEmail,
  dispatchEmailWithTransport,
  dispatchOutboundEmail,
  migrateCore,
  reconcileExpiredEmailDispatches,
  recordEmailDeliveryFeedback,
  suppressContactInTx,
  tripEmailSenderCircuitBreakerInTx,
  withDnsResolver,
  type Db,
  type DnsResolver,
  type Principal,
  type ServerPlugin,
} from "../index.ts";
import { setMembership } from "../auth/admin.ts";
import { user } from "../auth/schema.ts";
import { outbox } from "../db/schema.ts";
import { emailDispatches, emailSenders } from "../workspace/email-dispatch-schema.ts";
import { contactSuppressions } from "../workspace/suppression-schema.ts";
import { workspacePlugin } from "../workspace/plugin.ts";
import { EMAIL_MANAGE, EMAIL_READ } from "./suppressions.ts";
import { acquireEmailRecipientLock } from "./locks.ts";

const url = process.env["DATABASE_URL"];
const skip = url ? false : "DATABASE_URL not set";

let db: Db;
let close: (() => Promise<void>) | undefined;

before(async () => {
  if (!url) return;
  ({ db, close } = createDb(url));
  await migrateCore(db);
});

after(async () => {
  await close?.();
});

function buildEmailTestPlatform(options: {
  outbound?: EmailOutbound;
  bulk?: EmailBulk;
} = {}) {
  const plugins = new PluginRegistry();
  const configurations = new ConfigurationRegistry();
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db);
  const ports = new PortRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);

  const provides: string[] = [];
  if (options.outbound) provides.push(EmailOutboundPort.key);
  if (options.bulk) provides.push(EmailBulkPort.key);

  const mailTestPlugin: ServerPlugin = {
    manifest: {
      name: "test-email-providers",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides,
    },
    install({ ports: reg }) {
      if (options.outbound) {
        reg.provide("test-email-providers", EmailOutboundPort, options.outbound);
      }
      if (options.bulk) {
        reg.provide("test-email-providers", EmailBulkPort, options.bulk);
      }
    },
  };

  for (const plugin of [workspacePlugin, mailTestPlugin]) {
    plugins.register(plugin.manifest);
    plugin.install({
      configurations,
      actions,
      attributes,
      bus,
      execute: runtime.execute.bind(runtime),
      ports,
    });
  }

  return { actions, bus, ports, runtime };
}

async function seedMember(
  organizationId: string,
  role: "owner" | "editor" | "viewer",
  permissions: readonly string[],
): Promise<Principal> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(user).values({
    id,
    name: `Grow1 ${role}`,
    email: `${id}@example.test`,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(db, organizationId, id, role);
  return { organizationId, actor: { kind: "user", id }, permissions };
}

function passingDnsResolver(domain: string, onLookup?: () => Promise<void>): DnsResolver {
  return {
    async resolveTxt(hostname: string) {
      await onLookup?.();
      if (hostname === domain) return [["v=spf1 include:mail.example ~all"]];
      if (hostname === `_dmarc.${domain}`) return [["v=DMARC1; p=quarantine"]];
      if (
        hostname === `default._domainkey.${domain}` ||
        hostname === `agentmail._domainkey.${domain}` ||
        hostname === `resend._domainkey.${domain}`
      ) {
        return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
      }
      throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    },
    async resolveMx(hostname: string) {
      await onLookup?.();
      if (hostname === "nomx.invalid") return [];
      return [{ exchange: `mx.${hostname}`, priority: 10 }];
    },
  };
}

function baseOutboundMessage(
  overrides: Partial<OutboundEmail> = {},
): OutboundEmail {
  return {
    from: "support@example.test",
    to: "ada@recipient.test",
    subject: "Hello from OwnEverything",
    text: "Plain text body",
    inReplyTo: null,
    references: [],
    replyToProviderMessageId: null,
    idempotencyKey: `idem:${randomUUID()}`,
    ...overrides,
  };
}

function rfc8058Headers(token = "tok1"): NonNullable<OutboundEmail["headers"]> {
  return {
    "List-Unsubscribe": `<https://app.example.test/p/u/${token}>, <mailto:unsub@mail.example.test>`,
    "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
  };
}

async function expectErrorCode(
  fn: () => Promise<unknown>,
  code: string,
): Promise<ActionError> {
  try {
    await fn();
    assert.fail(`Expected ActionError(${code}) but succeeded`);
  } catch (err) {
    assert.ok(err instanceof ActionError, `Expected ActionError, got ${String(err)}`);
    assert.equal(err.code, code);
    return err;
  }
}

test(
  "Gate 2: Two-transaction ADR 0036 chokepoint commits claimed before HTTP I/O, maps errors to uncertain with zero auto-resend, reconciles expired leases, and handles partial/malformed email.bulk + partial unique index",
  { skip },
  async () => {
    clearRecipientMxCache();
    const orgId = randomUUID();
    const owner = await seedMember(orgId, "owner", [EMAIL_READ, EMAIL_MANAGE]);
    const editor = await seedMember(orgId, "editor", [EMAIL_READ, EMAIL_MANAGE]);

    let outboundMode: "sent" | "timeout" | "reject" = "sent";
    let outboundCalls = 0;
    let sawCommittedClaimedDuringSend = false;
    let advisoryLockCountDuringSend = -1;
    let idleInTxCountDuringSend = -1;
    let tryLockFreeDuringSend = false;

    const outboundAdapter: EmailOutbound = {
      provider: "agentmail",
      async send({ message }) {
        outboundCalls += 1;
        // Separate connection query: Tx 1 must ALREADY be committed ('claimed') and advisory lock released.
        const [row] = await db
          .select()
          .from(emailDispatches)
          .where(
            and(
              eq(emailDispatches.organizationId, orgId),
              eq(emailDispatches.idempotencyKey, message.idempotencyKey),
            ),
          )
          .limit(1);
        sawCommittedClaimedDuringSend =
          row?.status === "claimed" && row.leaseToken !== null;

        const lockRes = await db.execute<{ cnt: number }>(
          sql`select count(*)::int as cnt from pg_locks l join pg_stat_activity a on l.pid = a.pid where a.datname = current_database() and l.locktype = 'advisory' and l.granted = true`,
        );
        const idleInTxRes = await db.execute<{ cnt: number }>(
          sql`select count(*)::int as cnt from pg_stat_activity where datname = current_database() and state in ('idle in transaction', 'idle in transaction (aborted)')`,
        );
        tryLockFreeDuringSend = await db.transaction(async (checkTx) => {
          const r = await checkTx.execute<{ free: boolean }>(
            sql`select pg_try_advisory_xact_lock(hashtextextended(${JSON.stringify(["email_addr", orgId, message.to.trim().toLowerCase()])}, 0)) as free`,
          );
          return r[0]?.free === true;
        });
        advisoryLockCountDuringSend = lockRes[0]?.cnt ?? -1;
        idleInTxCountDuringSend = idleInTxRes[0]?.cnt ?? -1;

        if (outboundMode === "timeout") {
          throw Object.assign(new Error("Request timed out"), {
            code: "ETIMEDOUT",
          });
        }
        if (outboundMode === "reject") {
          return { status: "rejected", code: "invalid_recipient" };
        }
        return {
          status: "sent",
          providerMessageId: `pm_${outboundCalls}`,
          internetMessageId: `<pm_${outboundCalls}@agentmail.to>`,
          providerThreadId: `thr_${outboundCalls}`,
        };
      },
    };

    let bulkMode: "mixed" | "missing_and_duplicate" | "throw" = "mixed";
    let bulkCalls = 0;
    let sawCommittedBulkClaimedDuringSend = false;
    let sawBulkTxOpenDuringSend = true;

    const bulkAdapter: EmailBulk = {
      provider: "resend",
      async sendBatch({ message }) {
        bulkCalls += 1;
        const rows = await db
          .select()
          .from(emailDispatches)
          .where(
            and(
              eq(emailDispatches.organizationId, orgId),
              eq(emailDispatches.fromAddress, message.from),
              eq(emailDispatches.status, "claimed"),
            ),
          );
        sawCommittedBulkClaimedDuringSend =
          rows.length === message.recipients.length;
        const bulkLockFree = await db.transaction(async (checkTx) => {
          const firstTo = message.recipients[0]?.to.trim().toLowerCase() ?? "";
          const r = await checkTx.execute<{ free: boolean }>(
            sql`select pg_try_advisory_xact_lock(hashtextextended(${JSON.stringify(["email_addr", orgId, firstTo])}, 0)) as free`,
          );
          return r[0]?.free === true;
        });
        sawBulkTxOpenDuringSend = !bulkLockFree;

        if (bulkMode === "throw") {
          throw Object.assign(new Error("503 upstream"), { code: "ECONNRESET" });
        }
        if (bulkMode === "missing_and_duplicate") {
          const first = message.recipients[0]!;
          // First recipient duplicated, second recipient omitted, third malformed.
          return {
            results: [
              {
                to: first.to,
                idempotencyKey: first.idempotencyKey,
                status: "accepted",
                providerMessageId: "b_dup_1",
                internetMessageId: null,
              },
              {
                to: first.to,
                idempotencyKey: first.idempotencyKey,
                status: "accepted",
                providerMessageId: "b_dup_2",
                internetMessageId: null,
              },
            ],
          };
        }
        const [r0, r1, r2] = message.recipients;
        return {
          results: [
            {
              to: r0!.to,
              idempotencyKey: r0!.idempotencyKey,
              status: "accepted",
              providerMessageId: "b_ok_1",
              internetMessageId: "<b_ok_1@resend.dev>",
            },
            {
              to: r1!.to,
              idempotencyKey: r1!.idempotencyKey,
              status: "rejected",
              code: "bounce_suppression",
            },
            {
              to: r2!.to,
              idempotencyKey: r2!.idempotencyKey,
              status: "uncertain",
              code: "upstream_502",
            },
          ],
        };
      },
    };

    const { ports, bus, runtime } = buildEmailTestPlatform({
      outbound: outboundAdapter,
      bulk: bulkAdapter,
    });

    // 1. Accepted send proves Tx 1 committed 'claimed' and released advisory locks before HTTP I/O.
    const okMsg = baseOutboundMessage({ idempotencyKey: `ok:${randomUUID()}` });
    const okOutcome = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "support",
      senderKey: "support:default",
      credentials: { apiKey: "k" },
      message: okMsg,
    });
    assert.equal(okOutcome.status, "accepted");
    assert.equal(sawCommittedClaimedDuringSend, true);
    assert.equal(advisoryLockCountDuringSend, 0);
    assert.equal(idleInTxCountDuringSend, 0);
    assert.equal(tryLockFreeDuringSend, true);

    // 2. Timeout -> 'uncertain' + outbox event + zero automatic resend on replay.
    outboundMode = "timeout";
    const callsBeforeTimeout = outboundCalls;
    const timeoutKey = `timeout:${randomUUID()}`;
    const timeoutMsg = baseOutboundMessage({ idempotencyKey: timeoutKey });
    const timeoutOutcome = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "support",
      senderKey: "support:default",
      credentials: { apiKey: "k" },
      message: timeoutMsg,
    });
    assert.equal(timeoutOutcome.status, "uncertain");
    if (timeoutOutcome.status === "uncertain") {
      assert.equal(timeoutOutcome.errorCode, "ETIMEDOUT");
    }
    assert.equal(outboundCalls, callsBeforeTimeout + 1);

    const uncertainEvents = await db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.organizationId, orgId),
          eq(outbox.type, "workspace.email.dispatch.uncertain"),
        ),
      );
    assert.ok(uncertainEvents.length >= 1);

    // Re-running with the same key must NOT resend!
    outboundMode = "sent";
    const replayOutcome = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "support",
      senderKey: "support:default",
      credentials: { apiKey: "k" },
      message: timeoutMsg,
    });
    assert.equal(replayOutcome.status, "uncertain");
    if (replayOutcome.status === "uncertain") {
      assert.equal(replayOutcome.idempotentReplay, true);
    }
    assert.equal(outboundCalls, callsBeforeTimeout + 1);

    // Non-owner cannot reconcile; owner can reconcile uncertain -> accepted.
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.email.dispatch.reconcile",
          {
            id: timeoutOutcome.dispatchId,
            outcome: "accepted",
            providerMessageId: "manual_pm_1",
          },
          editor,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    const reconciled = EmailDispatchRecord.parse(
      await runtime.execute(
        "workspace.email.dispatch.reconcile",
        {
          id: timeoutOutcome.dispatchId,
          outcome: "accepted",
          providerMessageId: "manual_pm_1",
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(reconciled.status, "accepted");
    assert.equal(reconciled.providerMessageId, "manual_pm_1");

    // 3. Partial unique index allows retrying the same idempotencyKey after 'rejected' or 'blocked'.
    outboundMode = "reject";
    const retryAfterRejectKey = `retry-rej:${randomUUID()}`;
    const rej1 = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "support",
      senderKey: "support:default",
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({ idempotencyKey: retryAfterRejectKey }),
    });
    assert.equal(rej1.status, "rejected");

    outboundMode = "sent";
    const rejRetry = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "support",
      senderKey: "support:default",
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({ idempotencyKey: retryAfterRejectKey }),
    });
    assert.equal(rejRetry.status, "accepted");
    assert.notEqual(rejRetry.dispatchId, rej1.dispatchId);

    // Partial unique index also allows retrying the exact same idempotencyKey after 'blocked'.
    const retryAfterBlockedKey = `retry-blk:${randomUUID()}`;
    const blk1 = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "support",
      senderKey: "support:default",
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({ idempotencyKey: retryAfterBlockedKey }),
      beforeClaimCheck: async () => ({ ok: false, reason: "temporary_hold" }),
    });
    assert.equal(blk1.status, "blocked");
    const blkRetry = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "support",
      senderKey: "support:default",
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({ idempotencyKey: retryAfterBlockedKey }),
    });
    assert.equal(blkRetry.status, "accepted");
    assert.notEqual(blkRetry.dispatchId, blk1.dispatchId);

    // 4. Abandoned 'claimed' row with expired lease transitions via reconcileExpiredEmailDispatches -> uncertain.
    const expiredId = randomUUID();
    const expiredAt = new Date(Date.now() - 60_000);
    await db.insert(emailDispatches).values({
      organizationId: orgId,
      id: expiredId,
      idempotencyKey: `abandoned:${randomUUID()}`,
      sourceModule: "support",
      mailLane: "transactional",
      transport: "email.outbound",
      fromAddress: "support@example.test",
      recipientNormalized: "abandoned@recipient.test",
      recipientDomain: "recipient.test",
      subject: "Stuck",
      status: "claimed",
      provider: "agentmail",
      leaseToken: randomUUID(),
      leaseExpiresAt: expiredAt,
      claimedAt: new Date(Date.now() - 180_000),
    });
    const reconciledCount = await reconcileExpiredEmailDispatches(
      db,
      bus,
      orgId,
    );
    assert.equal(reconciledCount, 1);
    const [expiredAfter] = await db
      .select()
      .from(emailDispatches)
      .where(eq(emailDispatches.id, expiredId));
    assert.equal(expiredAfter?.status, "uncertain");
    assert.equal(expiredAfter?.errorCode, "lease_expired");

    // 5. Dedicated email.bulk partial + missing/duplicate outcomes.
    const bulkDomain = "news.brand.test";
    const bulkSender = EmailSender.parse(
      await runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: "broadcast:news",
          module: "broadcasts",
          fromAddress: `updates@${bulkDomain}`,
          mailLane: "broadcast_bulk",
          providerKind: "resend",
          transport: "email.bulk",
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(bulkSender.status, "pending_dns");
    await withDnsResolver(passingDnsResolver(bulkDomain), () =>
      runtime.execute(
        "workspace.email.sender.verifyDns",
        { id: bulkSender.id },
        owner,
        randomUUID(),
      ),
    );

    const bulkMessage: BulkEmailMessage = {
      from: `updates@${bulkDomain}`,
      subject: "Monthly Digest",
      text: "Hello subscribers",
      batchIdempotencyKey: `batch:${randomUUID()}`,
      recipients: [
        {
          to: "r1@recipient.test",
          idempotencyKey: `b1:${randomUUID()}`,
          headers: rfc8058Headers("u1"),
        },
        {
          to: "r2@recipient.test",
          idempotencyKey: `b2:${randomUUID()}`,
          headers: rfc8058Headers("u2"),
        },
        {
          to: "r3@recipient.test",
          idempotencyKey: `b3:${randomUUID()}`,
          headers: rfc8058Headers("u3"),
        },
      ],
    };

    bulkMode = "mixed";
    const mixedRes = await dispatchBulkEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "broadcasts",
      senderId: bulkSender.id,
      credentials: { apiKey: "re_k" },
      message: bulkMessage,
      dnsResolver: passingDnsResolver(bulkDomain),
    });
    assert.equal(sawCommittedBulkClaimedDuringSend, true);
    assert.equal(sawBulkTxOpenDuringSend, false);
    assert.equal(mixedRes.results[0]?.outcome.status, "accepted");
    assert.equal(mixedRes.results[1]?.outcome.status, "rejected");
    assert.equal(mixedRes.results[2]?.outcome.status, "uncertain");

    // Missing or duplicate results in sendBatch must mark affected rows 'uncertain'.
    bulkMode = "missing_and_duplicate";
    const dupRes = await dispatchBulkEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "broadcasts",
      senderId: bulkSender.id,
      credentials: { apiKey: "re_k" },
      message: {
        ...bulkMessage,
        batchIdempotencyKey: `batch-dup:${randomUUID()}`,
        recipients: [
          {
            to: "d1@recipient.test",
            idempotencyKey: `d1:${randomUUID()}`,
            headers: rfc8058Headers("du1"),
          },
          {
            to: "d2@recipient.test",
            idempotencyKey: `d2:${randomUUID()}`,
            headers: rfc8058Headers("du2"),
          },
        ],
      },
      dnsResolver: passingDnsResolver(bulkDomain),
    });
    assert.equal(dupRes.results[0]?.outcome.status, "uncertain");
    assert.equal(dupRes.results[1]?.outcome.status, "uncertain");
    if (dupRes.results[0]?.outcome.status === "uncertain") {
      assert.equal(
        dupRes.results[0].outcome.errorCode,
        "missing_or_malformed_result",
      );
    }

    const dispatches = EmailDispatchPage.parse(
      await runtime.execute(
        "workspace.email.dispatch.list",
        { senderId: bulkSender.id, limit: 20 },
        owner,
      ),
    );
    assert.equal(dispatches.rows.length, 5);
  },
);

test(
  "Gate 3: 3-lane mail policy isolation, root-domain enforcement, content hygiene, outside-tx DNS preflight, MX check, ramp-up cap & circuit breaker",
  { skip },
  async () => {
    clearRecipientMxCache();
    const orgId = randomUUID();
    const owner = await seedMember(orgId, "owner", [EMAIL_READ, EMAIL_MANAGE]);
    let sendCalls = 0;

    const outboundAdapter: EmailOutbound = {
      provider: "agentmail",
      async send() {
        sendCalls += 1;
        return {
          status: "sent",
          providerMessageId: `out_${sendCalls}`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    const bulkAdapter: EmailBulk = {
      provider: "resend",
      async sendBatch({ message }) {
        return {
          results: message.recipients.map((r, i) => ({
            to: r.to,
            idempotencyKey: r.idempotencyKey,
            status: "accepted" as const,
            providerMessageId: `blk_${i}`,
            internetMessageId: null,
          })),
        };
      },
    };
    const { ports, bus, runtime } = buildEmailTestPlatform({
      outbound: outboundAdapter,
      bulk: bulkAdapter,
    });

    // 1. Server enforces apex/root domain detection even if caller sets isRootDomain: false.
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.email.sender.register",
          {
            senderKey: "bad-root-1",
            module: "outbound",
            fromAddress: "founder@acme.com",
            mailLane: "outbound_1to1",
            providerKind: "agentmail",
            transport: "email.outbound",
            isRootDomain: false,
          },
          owner,
          randomUUID(),
        ),
      "INVALID_INPUT",
    );
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.email.sender.register",
          {
            senderKey: "bad-root-2",
            module: "broadcasts",
            fromAddress: "news@acme.co.uk",
            mailLane: "broadcast_bulk",
            providerKind: "resend",
            transport: "email.bulk",
          },
          owner,
          randomUUID(),
        ),
      "INVALID_INPUT",
    );

    // 2. outbound_1to1 forbids bulk providers (resend/postmark/ses) & email.bulk transport.
    for (const providerKind of ["resend", "postmark", "ses"] as const) {
      await expectErrorCode(
        () =>
          runtime.execute(
            "workspace.email.sender.register",
            {
              senderKey: `bad-prov-${providerKind}`,
              module: "outbound",
              fromAddress: `hi@out.acme.test`,
              mailLane: "outbound_1to1",
              providerKind,
              transport: "email.outbound",
            },
            owner,
            randomUUID(),
          ),
        "INVALID_INPUT",
      );
    }
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.email.sender.register",
          {
            senderKey: "bad-bulk-transport",
            module: "outbound",
            fromAddress: "hi@out.acme.test",
            mailLane: "outbound_1to1",
            providerKind: "agentmail",
            transport: "email.bulk",
          },
          owner,
          randomUUID(),
        ),
      "INVALID_INPUT",
    );

    // 3. Register valid outbound_1to1 sender on subdomain; verify DNS runs outside DB tx!
    const outDomain = "out.acme.test";
    const outSender = EmailSender.parse(
      await runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: "outbound:main",
          module: "outbound",
          fromAddress: `alex@${outDomain}`,
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: "email.outbound",
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(outSender.status, "pending_dns");
    assert.equal(outSender.dailyCap, 10);

    // Dispatch while pending_dns must block without calling provider.
    const pendingDnsBlocked = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "outbound",
      senderId: outSender.id,
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({ from: outSender.fromAddress }),
      dnsResolver: passingDnsResolver(outDomain),
    });
    assert.deepEqual(
      { status: pendingDnsBlocked.status, reason: pendingDnsBlocked.status === "blocked" ? pendingDnsBlocked.blockReason : "" },
      { status: "blocked", reason: "sender_not_active" },
    );

    // Permissive +all SPF fails DNS preflight and keeps status pending_dns.
    const badSpfResolver: DnsResolver = {
      ...passingDnsResolver(outDomain),
      async resolveTxt(host) {
        if (host === outDomain) return [["v=spf1 +all"]];
        return passingDnsResolver(outDomain).resolveTxt(host);
      },
    };
    const failedDns = EmailSender.parse(
      await withDnsResolver(badSpfResolver, () =>
        runtime.execute(
          "workspace.email.sender.verifyDns",
          { id: outSender.id },
          owner,
          randomUUID(),
        ),
      ),
    );
    assert.equal(failedDns.status, "pending_dns");
    assert.equal(failedDns.dnsStatus?.spf.ok, false);

    // Passing DNS runs strictly outside any Postgres transaction (txid_current_if_assigned() is null).
    let dnsInsideTx = true;
    const goodResolver = passingDnsResolver(outDomain, async () => {
      const res = await db.execute<{ txid: string | null }>(
        sql`select txid_current_if_assigned()::text as txid`,
      );
      dnsInsideTx = res[0]?.txid !== null;
    });
    const verifiedSender = EmailSender.parse(
      await withDnsResolver(goodResolver, () =>
        runtime.execute(
          "workspace.email.sender.verifyDns",
          { id: outSender.id, expectedVersion: failedDns.version },
          owner,
          randomUUID(),
        ),
      ),
    );
    assert.equal(dnsInsideTx, false);
    assert.equal(verifiedSender.status, "active");

    // 4. Lane isolation & content hygiene checks.
    const policyCases: Array<{
      label: string;
      opts: Partial<Parameters<typeof dispatchOutboundEmail>[0]>;
      msgOverrides?: Partial<OutboundEmail>;
      expectedReason: string;
    }> = [
      {
        label: "caller mailLaneHint cannot override sender lane",
        opts: { mailLaneHint: "transactional" },
        expectedReason: "lane_policy_violation",
      },
      {
        label: "unconfigured sender forbidden outside support/inbox",
        opts: { senderId: null, senderKey: null, sourceModule: "outbound" },
        expectedReason: "sender_not_configured",
      },
      {
        label: "cold outbound rejects HTML",
        opts: { isColdOutbound: true },
        msgOverrides: { html: "<p>Hi there</p>" },
        expectedReason: "cold_outbound_html_forbidden",
      },
      {
        label: "outbound_1to1 rejects tracking pixel",
        opts: { isColdOutbound: false },
        msgOverrides: {
          html: '<p>Hi</p><img src="https://t.example/p.png" width="1" height="1" />',
        },
        expectedReason: "tracking_forbidden",
      },
      {
        label: "outbound_1to1 rejects click-redirect wrapper",
        opts: {},
        msgOverrides: {
          text: "Check https://trk.example/track/click?id=123",
        },
        expectedReason: "tracking_forbidden",
      },
      {
        label: "outbound_1to1 blocks recipient with missing MX",
        opts: {},
        msgOverrides: { to: "user@nomx.invalid" },
        expectedReason: "recipient_mx_missing",
      },
    ];

    for (const tc of policyCases) {
      const res = await dispatchOutboundEmail({
        db,
        bus,
        ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: outSender.id,
        credentials: { apiKey: "k" },
        message: baseOutboundMessage({
          from: outSender.fromAddress,
          ...tc.msgOverrides,
        }),
        dnsResolver: passingDnsResolver(outDomain),
        ...tc.opts,
      });
      assert.equal(res.status, "blocked", tc.label);
      if (res.status === "blocked") {
        assert.equal(res.blockReason, tc.expectedReason, tc.label);
      }
    }
    assert.equal(sendCalls, 0);

    // Transactional sender refuses sourceModule outbound | broadcasts.
    const txSender = EmailSender.parse(
      await runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: "tx:root",
          module: "support",
          fromAddress: "help@acme.com",
          mailLane: "transactional",
          providerKind: "agentmail",
          transport: "email.outbound",
        },
        owner,
        randomUUID(),
      ),
    );
    const txFromOutbound = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "outbound",
      senderId: txSender.id,
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({ from: txSender.fromAddress }),
    });
    assert.equal(txFromOutbound.status, "blocked");
    if (txFromOutbound.status === "blocked") {
      assert.equal(txFromOutbound.blockReason, "lane_policy_violation");
    }

    // broadcast_bulk rejects missing RFC 8058 List-Unsubscribe headers.
    const bcastDomain = "mail.acme.test";
    const bcastSender = EmailSender.parse(
      await runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: "bcast:main",
          module: "broadcasts",
          fromAddress: `news@${bcastDomain}`,
          mailLane: "broadcast_bulk",
          providerKind: "resend",
          transport: "email.bulk",
        },
        owner,
        randomUUID(),
      ),
    );
    await withDnsResolver(passingDnsResolver(bcastDomain), () =>
      runtime.execute(
        "workspace.email.sender.verifyDns",
        { id: bcastSender.id },
        owner,
        randomUUID(),
      ),
    );
    const missingUnsubRes = await dispatchBulkEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "broadcasts",
      senderId: bcastSender.id,
      credentials: { apiKey: "re_k" },
      message: {
        from: `news@${bcastDomain}`,
        subject: "Update",
        text: "News",
        batchIdempotencyKey: `b-unsub:${randomUUID()}`,
        recipients: [
          { to: "sub1@recipient.test", idempotencyKey: `su1:${randomUUID()}` },
        ],
      },
      dnsResolver: passingDnsResolver(bcastDomain),
    });
    assert.equal(missingUnsubRes.results[0]?.outcome.status, "blocked");
    if (missingUnsubRes.results[0]?.outcome.status === "blocked") {
      assert.equal(
        missingUnsubRes.results[0].outcome.blockReason,
        "missing_unsubscribe_headers",
      );
    }

    // 5. Ramp-up daily cap (10/day default): 10 succeed, 11th blocks with quota_exceeded.
    for (let i = 0; i < 10; i++) {
      const ok = await dispatchOutboundEmail({
        db,
        bus,
        ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: outSender.id,
        credentials: { apiKey: "k" },
        message: baseOutboundMessage({
          from: outSender.fromAddress,
          to: `lead${i}@recipient.test`,
        }),
        dnsResolver: passingDnsResolver(outDomain),
      });
      assert.equal(ok.status, "accepted");
    }
    const eleventh = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "outbound",
      senderId: outSender.id,
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({
        from: outSender.fromAddress,
        to: "lead10@recipient.test",
      }),
      dnsResolver: passingDnsResolver(outDomain),
    });
    assert.equal(eleventh.status, "blocked");
    if (eleventh.status === "blocked") {
      assert.equal(eleventh.blockReason, "quota_exceeded");
    }

    // 6. Circuit breaker: requires sentCountTotal >= 20; >3% bounce or >0.1% complaint trips & blocks Tx 1.
    const cbSender = EmailSender.parse(
      await runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: "outbound:cb",
          module: "outbound",
          fromAddress: `cb@${outDomain}`,
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: "email.outbound",
          dailyCap: 100,
        },
        owner,
        randomUUID(),
      ),
    );
    await withDnsResolver(passingDnsResolver(outDomain), () =>
      runtime.execute(
        "workspace.email.sender.verifyDns",
        { id: cbSender.id },
        owner,
        randomUUID(),
      ),
    );

    // Below 20 sends: 1 bounce does NOT trip.
    await db
      .update(emailSenders)
      .set({ sentCountTotal: 19 })
      .where(eq(emailSenders.id, cbSender.id));
    const below20 = await db.transaction((tx) =>
      recordEmailDeliveryFeedback(tx, bus, {
        organizationId: orgId,
        senderId: cbSender.id,
        kind: "hard_bounce",
      }),
    );
    assert.equal(below20.tripped, false);

    // At 20 sends: 1 more bounce -> 2/20 = 10% > 3%, trips circuit breaker!
    await db
      .update(emailSenders)
      .set({ sentCountTotal: 20 })
      .where(eq(emailSenders.id, cbSender.id));
    const at20 = await db.transaction((tx) =>
      recordEmailDeliveryFeedback(tx, bus, {
        organizationId: orgId,
        senderId: cbSender.id,
        kind: "hard_bounce",
      }),
    );
    assert.equal(at20.tripped, true);

    const trippedEvents = await db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.organizationId, orgId),
          eq(outbox.type, "workspace.email.sender.circuit_breaker_tripped"),
        ),
      );
    assert.equal(trippedEvents.length, 1);

    const cbBlocked = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "outbound",
      senderId: cbSender.id,
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({ from: cbSender.fromAddress }),
      dnsResolver: passingDnsResolver(outDomain),
    });
    assert.equal(cbBlocked.status, "blocked");
    if (cbBlocked.status === "blocked") {
      assert.equal(cbBlocked.blockReason, "circuit_breaker");
    }

    // Cannot re-activate without resetCircuitBreaker: true.
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.email.sender.setStatus",
          { id: cbSender.id, status: "active" },
          owner,
          randomUUID(),
        ),
      "CONFLICT",
    );
    const resetSender = EmailSender.parse(
      await runtime.execute(
        "workspace.email.sender.setStatus",
        { id: cbSender.id, status: "active", resetCircuitBreaker: true },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(resetSender.status, "active");

    // Complaint > 0.1% also trips circuit breaker (1 / 500 = 0.2% > 0.1%).
    await db
      .update(emailSenders)
      .set({ sentCountTotal: 500, bouncedCountTotal: 0, complainedCountTotal: 0 })
      .where(eq(emailSenders.id, cbSender.id));
    const complaintTrip = await db.transaction((tx) =>
      recordEmailDeliveryFeedback(tx, bus, {
        organizationId: orgId,
        senderId: cbSender.id,
        kind: "complaint",
      }),
    );
    assert.equal(complaintTrip.tripped, true);
  },
);

test(
  "Gate 4: Suppressions ledger, shared advisory-lock serialization, owner-only audited revocation, send barrier, beforeClaimCheck & blocked transport",
  { skip },
  async () => {
    clearRecipientMxCache();
    const orgId = randomUUID();
    const owner = await seedMember(orgId, "owner", [EMAIL_READ, EMAIL_MANAGE]);
    const editor = await seedMember(orgId, "editor", [EMAIL_READ, EMAIL_MANAGE]);
    const viewer = await seedMember(orgId, "viewer", [EMAIL_READ]);
    const service: Principal = {
      organizationId: orgId,
      actor: { kind: "service", id: "svc:suppression-test" },
      permissions: [EMAIL_MANAGE],
    };
    const agent: Principal = {
      organizationId: orgId,
      actor: { kind: "agent", id: "agent:suppression-test" },
      permissions: [EMAIL_MANAGE],
    };

    let sendCalls = 0;
    const outboundAdapter: EmailOutbound = {
      provider: "agentmail",
      async send() {
        sendCalls += 1;
        return {
          status: "sent",
          providerMessageId: `sup_${sendCalls}`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    };
    const { ports, bus, runtime } = buildEmailTestPlatform({
      outbound: outboundAdapter,
    });

    const outDomain = "out.sup.test";
    const sender = EmailSender.parse(
      await runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: "outbound:sup",
          module: "outbound",
          fromAddress: `rep@${outDomain}`,
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: "email.outbound",
        },
        owner,
        randomUUID(),
      ),
    );
    await withDnsResolver(passingDnsResolver(outDomain), () =>
      runtime.execute(
        "workspace.email.sender.verifyDns",
        { id: sender.id },
        owner,
        randomUUID(),
      ),
    );

    // 1. Hard bounce & complaint always force scope = "marketing_all", even if caller passed "outbound".
    const bounceRes = (await runtime.execute(
      "workspace.suppression.add",
      {
        matchKind: "address",
        target: "Bounced@Example.test",
        scope: "outbound",
        reason: "hard_bounce",
        sourceEventId: "evt_hb_1",
      },
      service,
      randomUUID(),
    )) as ContactSuppression;
    assert.equal(bounceRes.targetNormalized, "bounced@example.test");
    assert.equal(bounceRes.scope, "marketing_all");

    const complaintRes = await db.transaction((tx) =>
      suppressContactInTx(tx, bus, {
        organizationId: orgId,
        matchKind: "address",
        target: "complainer@example.test",
        scope: "broadcast",
        reason: "complaint",
        sourceEventId: "evt_comp_1",
        actor: service.actor,
      }),
    );
    assert.equal(complaintRes.suppression.scope, "marketing_all");

    // 2. Domain suppression blocks any address on that domain.
    const domainSup = (await runtime.execute(
      "workspace.suppression.add",
      {
        matchKind: "domain",
        target: "blocked-domain.test",
        scope: "marketing_all",
        reason: "manual_dnc",
      },
      owner,
      randomUUID(),
    )) as ContactSuppression;

    const blockedByDomain = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "outbound",
      senderId: sender.id,
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({
        from: sender.fromAddress,
        to: "Ada@Blocked-Domain.test",
      }),
      dnsResolver: passingDnsResolver(outDomain),
    });
    assert.equal(blockedByDomain.status, "blocked");
    if (blockedByDomain.status === "blocked") {
      assert.equal(blockedByDomain.blockReason, "suppressed");
    }

    // Transactional support/inbox direct reply is exempt from marketing suppression unless respectMarketingSuppression: true.
    const supportBypass = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "support",
      senderKey: "support:default",
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({ to: "ada@blocked-domain.test" }),
    });
    assert.equal(supportBypass.status, "accepted");

    const captureRespected = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "support",
      senderKey: "support:default",
      respectMarketingSuppression: true,
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({ to: "ada@blocked-domain.test" }),
    });
    assert.equal(captureRespected.status, "blocked");

    // 3. Audited owner-only revocation: editor/viewer/agent/service rejected with FORBIDDEN; owner succeeds.
    for (const nonOwner of [editor, viewer, agent, service]) {
      await expectErrorCode(
        () =>
          runtime.execute(
            "workspace.suppression.revoke",
            { id: domainSup.id, reason: "Unauthorized" },
            nonOwner,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
    }
    const revoked = (await runtime.execute(
      "workspace.suppression.revoke",
      { id: domainSup.id, reason: "Customer re-subscribed via support" },
      owner,
      randomUUID(),
    )) as ContactSuppression;
    assert.equal(revoked.revokedBy, owner.actor.id);
    assert.equal(revoked.revokeReason, "Customer re-subscribed via support");
    assert.ok(revoked.revokedAt !== null);

    // 4. Shared acquireEmailRecipientLock serialization between suppressContactInTx and dispatchOutboundEmail Tx 1.
    const raceAddr = "race@recipient.test";
    let lockHeldReady!: () => void;
    const lockHeldPromise = new Promise<void>((r) => {
      lockHeldReady = r;
    });
    let releaseSuppress!: () => void;
    const releasePromise = new Promise<void>((r) => {
      releaseSuppress = r;
    });

    const suppressTxPromise = db.transaction(async (tx) => {
      await acquireEmailRecipientLock(tx, orgId, raceAddr);
      lockHeldReady();
      await releasePromise;
      return suppressContactInTx(tx, bus, {
        organizationId: orgId,
        matchKind: "address",
        target: raceAddr,
        scope: "outbound",
        reason: "unsubscribe",
        actor: service.actor,
      });
    });

    await lockHeldPromise;
    // Start dispatchOutboundEmail while suppressTx holds the recipient advisory lock; Tx 1 must wait!
    let dispatchSettled = false;
    const dispatchPromise = dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "outbound",
      senderId: sender.id,
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({ from: sender.fromAddress, to: raceAddr }),
      dnsResolver: passingDnsResolver(outDomain),
    }).then((res) => {
      dispatchSettled = true;
      return res;
    });

    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      dispatchSettled,
      false,
      "dispatch Tx 1 must serialize behind acquireEmailRecipientLock",
    );

    releaseSuppress();
    await suppressTxPromise;
    const raceDispatchOutcome = await dispatchPromise;
    assert.equal(raceDispatchOutcome.status, "blocked");
    if (raceDispatchOutcome.status === "blocked") {
      assert.equal(raceDispatchOutcome.blockReason, "suppressed");
    }

    // 5. External send barrier blocks Tx 1 until cleared via workspace.email.barrier.clear.
    const barrierToken = `tok_${randomUUID()}`;
    const prevBarrier = process.env["OWNEVERYTHING_SEND_BARRIER"];
    const prevBarrierToken = process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
    process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
    process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = barrierToken;
    try {
      const barrierBlocked = await dispatchOutboundEmail({
        db,
        bus,
        ports,
        organizationId: orgId,
        sourceModule: "support",
        senderKey: "support:default",
        credentials: { apiKey: "k" },
        message: baseOutboundMessage({ to: "clear-me@recipient.test" }),
      });
      assert.equal(barrierBlocked.status, "blocked");
      if (barrierBlocked.status === "blocked") {
        assert.equal(barrierBlocked.blockReason, "send_barrier");
      }

      // Editor cannot clear send barrier; owner/service can.
      await expectErrorCode(
        () =>
          runtime.execute(
            "workspace.email.barrier.clear",
            { token: barrierToken },
            editor,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
      await runtime.execute(
        "workspace.email.barrier.clear",
        { token: barrierToken },
        owner,
        randomUUID(),
      );
      const afterClear = await dispatchOutboundEmail({
        db,
        bus,
        ports,
        organizationId: orgId,
        sourceModule: "support",
        senderKey: "support:default",
        credentials: { apiKey: "k" },
        message: baseOutboundMessage({ to: "clear-me@recipient.test" }),
      });
      assert.equal(afterClear.status, "accepted");
    } finally {
      if (prevBarrier === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      else process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier;
      if (prevBarrierToken === undefined) {
        delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
      } else {
        process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = prevBarrierToken;
      }
    }

    // 6. beforeClaimCheck returning cancelled blocks in Tx 1 without calling provider.
    const callsBeforeCancel = sendCalls;
    const cancelledOutcome = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "outbound",
      senderId: sender.id,
      credentials: { apiKey: "k" },
      message: baseOutboundMessage({
        from: sender.fromAddress,
        to: "replied-lead@recipient.test",
      }),
      dnsResolver: passingDnsResolver(outDomain),
      beforeClaimCheck: async () => ({ ok: false, reason: "reply_received" }),
    });
    assert.equal(cancelledOutcome.status, "blocked");
    if (cancelledOutcome.status === "blocked") {
      assert.equal(cancelledOutcome.blockReason, "reply_received");
    }
    assert.equal(sendCalls, callsBeforeCancel);

    // 7. dispatchEmailWithTransport maps gmailAdapter returning null (authorization_revoked) -> blocked (NOT uncertain).
    const gmailBlocked = await dispatchEmailWithTransport({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "inbox",
      sourceRecordId: randomUUID(),
      senderKey: "inbox:m1",
      transport: "inbox.mail",
      provider: "gmail",
      fromAddress: "team@example.test",
      to: "customer@recipient.test",
      subject: "Re: Hello",
      idempotencyKey: `gmail-auth:${randomUUID()}`,
      sendTransport: async () => ({
        status: "blocked",
        code: "authorization_revoked",
      }),
    });
    assert.equal(gmailBlocked.status, "blocked");
    if (gmailBlocked.status === "blocked") {
      assert.equal(gmailBlocked.blockReason, "authorization_revoked");
    }
    const [gmailDispatchRow] = await db
      .select()
      .from(emailDispatches)
      .where(eq(emailDispatches.id, gmailBlocked.dispatchId));
    assert.equal(gmailDispatchRow?.status, "blocked");
  },
);

test(
  "GROW-7 core bridges: beforeRecipientClaimCheck isolates per-recipient block, tripEmailSenderCircuitBreakerInTx pauses sender, and workspace.suppression.get resolves contact/replayed suppressions",
  { skip },
  async () => {
    clearRecipientMxCache();
    const orgId = randomUUID();
    const otherOrgId = randomUUID();
    const owner = await seedMember(orgId, "owner", [EMAIL_READ, EMAIL_MANAGE]);
    const otherOwner = await seedMember(otherOrgId, "owner", [EMAIL_READ, EMAIL_MANAGE]);

    const sentBatches: string[][] = [];
    const bulkAdapter: EmailBulk = {
      provider: "resend",
      async sendBatch({ message }) {
        sentBatches.push(message.recipients.map((r) => r.to));
        return {
          results: message.recipients.map((r, i) => ({
            to: r.to,
            idempotencyKey: r.idempotencyKey,
            status: "accepted" as const,
            providerMessageId: `bulk-msg-${i}-${randomUUID()}`,
            internetMessageId: null,
          })),
        };
      },
    };
    const { bus, ports, runtime } = buildEmailTestPlatform({ bulk: bulkAdapter });

    const bulkDomain = `news-${randomUUID().slice(0, 6)}.example.test`;
    const sender = EmailSender.parse(
      await runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: "broadcasts:isolation",
          module: "broadcasts",
          fromAddress: `updates@${bulkDomain}`,
          mailLane: "broadcast_bulk",
          providerKind: "resend",
          transport: "email.bulk",
        },
        owner,
        randomUUID(),
      ),
    );
    await withDnsResolver(passingDnsResolver(bulkDomain), () =>
      runtime.execute(
        "workspace.email.sender.verifyDns",
        { id: sender.id },
        owner,
        randomUUID(),
      ),
    );

    const bulkOutcome = await dispatchBulkEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "broadcasts",
      sourceRecordId: randomUUID(),
      senderId: sender.id,
      mailLaneHint: "broadcast_bulk",
      credentials: { apiKey: "re_test_key" },
      dnsResolver: passingDnsResolver(bulkDomain),
      beforeRecipientClaimCheck: async (_tx, recipient) =>
        recipient.to.toLowerCase() === "revoked@recipient.test"
          ? { ok: false, reason: "consent_revoked" }
          : { ok: true },
      message: {
        from: `updates@${bulkDomain}`,
        subject: "Batch isolation",
        text: "Body",
        batchIdempotencyKey: `batch-iso-${randomUUID()}`,
        recipients: [
          {
            to: "good1@recipient.test",
            idempotencyKey: `r1-${randomUUID()}`,
            headers: rfc8058Headers("t1"),
          },
          {
            to: "revoked@recipient.test",
            idempotencyKey: `r2-${randomUUID()}`,
            headers: rfc8058Headers("t2"),
          },
          {
            to: "good2@recipient.test",
            idempotencyKey: `r3-${randomUUID()}`,
            headers: rfc8058Headers("t3"),
          },
        ],
      },
    });
    assert.equal(sentBatches.length, 1);
    assert.deepEqual(sentBatches[0], [
      "good1@recipient.test",
      "good2@recipient.test",
    ]);
    assert.equal(bulkOutcome.results[0]?.outcome.status, "accepted");
    assert.equal(bulkOutcome.results[1]?.outcome.status, "blocked");
    if (bulkOutcome.results[1]?.outcome.status === "blocked") {
      assert.equal(bulkOutcome.results[1].outcome.blockReason, "consent_revoked");
    }
    assert.equal(bulkOutcome.results[2]?.outcome.status, "accepted");

    // tripEmailSenderCircuitBreakerInTx pauses core.email_senders and emits event
    await db.transaction(async (tx) => {
      const res = await tripEmailSenderCircuitBreakerInTx(tx, bus, {
        organizationId: orgId,
        senderId: sender.id,
        reason: "7-day rolling bounce rate exceeded",
        bounceRate: 0.05,
        complaintRate: 0,
      });
      assert.equal(res.tripped, true);
    });
    const [trippedSender] = await db
      .select()
      .from(emailSenders)
      .where(eq(emailSenders.id, sender.id));
    assert.equal(trippedSender?.status, "paused_circuit_breaker");
    assert.equal(trippedSender?.circuitBreakerPaused, true);
    assert.equal(
      trippedSender?.circuitBreakerReason,
      "7-day rolling bounce rate exceeded",
    );

    // workspace.suppression.get resolves contact suppressions & enforces tenant isolation
    const added = (await runtime.execute(
      "workspace.suppression.add",
      {
        matchKind: "address",
        target: "lookup@recipient.test",
        scope: "marketing_all",
        reason: "unsubscribe",
        consentSource: "rfc8058:one_click",
      },
      owner,
      randomUUID(),
    )) as ContactSuppression;
    const fetched = (await runtime.execute(
      "workspace.suppression.get",
      { id: added.id },
      owner,
    )) as ContactSuppression;
    assert.equal(fetched.id, added.id);
    assert.equal(fetched.targetNormalized, "lookup@recipient.test");

    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.suppression.get",
          { id: added.id },
          otherOwner,
        ),
      "NOT_FOUND",
    );
  },
);
