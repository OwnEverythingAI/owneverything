import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  AutomationApprovalPort,
  EmailBulkPort,
  EmailDispatchPort,
  EmailOutboundPort,
  PLUGIN_API_VERSION,
  type EmailBulk,
  type EmailOutbound,
  type WorkspaceApproval,
} from "@owneverything/contracts";
import {
  ActionError,
  ActionRegistry,
  AttributeRegistry,
  type Principal,
} from "../actions/registry.ts";
import { ActionRuntime } from "../actions/runtime.ts";
import { setMembership } from "../auth/admin.ts";
import { user } from "../auth/schema.ts";
import { ConfigurationRegistry } from "../configuration/registry.ts";
import { createDb, migrateCore, type Db } from "../db/index.ts";
import { InMemoryEventBus } from "../events/in-memory.ts";
import { PluginRegistry } from "../plugins/registry.ts";
import { PortRegistry } from "../plugins/ports.ts";
import type { ServerPlugin } from "../plugins/server.ts";
import { WorkerLoopRegistry } from "../plugins/workers.ts";
import {
  contactSuppressions,
  workspaceReplayedSuppressions,
} from "../workspace/suppression-schema.ts";
import { SUPPRESSION_RECONCILE } from "../workspace/suppressions.ts";
import { workspaceApps } from "../workspace/app-schema.ts";
import { workspaceApprovals } from "../workspace/approval-schema.ts";
import {
  emailBarrierClears,
  emailDispatches,
  emailSenders,
} from "../workspace/email-dispatch-schema.ts";
import { personalMcpTokens } from "../workspace/personal-token-schema.ts";
import { workspaceManifest } from "../workspace/manifest.ts";
import { workspacePlugin } from "../workspace/plugin.ts";
import { isSendBarrierActive, resetBareSendBarrierStateForTest } from "./barrier.ts";
import {
  PreClaimDispatchError,
  dispatchBulkEmail,
  dispatchEmailWithTransport,
  dispatchOutboundEmail,
  hasTrackingPixelOrClickWrapper,
  reconcileExpiredEmailDispatches,
  recordEmailDeliveryFeedback,
} from "./chokepoint.ts";
import { findActiveSuppression, suppressContactInTx } from "./suppressions.ts";
import { normalizeSenderKey } from "./locks.ts";
import {
  verifyRecipientMx,
  verifySenderDnsPreflight,
  withDnsResolver,
  type DnsResolver,
} from "./dns-preflight.ts";

const DATABASE_URL = process.env["DATABASE_URL"];

function passingDns(domain: string): DnsResolver {
  return {
    async resolveTxt(hostname: string) {
      if (hostname === domain) {
        return [["v=spf1 include:_spf.example.test -all"]];
      }
      if (hostname.includes("._domainkey.")) {
        return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
      }
      if (hostname === `_dmarc.${domain}`) {
        return [["v=DMARC1; p=reject; rua=mailto:dmarc@example.test"]];
      }
      return [];
    },
    async resolveMx() {
      return [{ exchange: "mx1.example.test", priority: 10 }];
    },
  };
}

let db: Db | null = null;
let close: (() => Promise<void>) | null = null;

before(async () => {
  if (!DATABASE_URL) return;
  const created = createDb(DATABASE_URL);
  db = created.db;
  close = created.close;
  await migrateCore(db);
});

after(async () => {
  await close?.();
});

async function seedOrgAndUsers(database: Db) {
  const organizationId = `org-${randomUUID()}`;
  const ownerId = randomUUID();
  const editorId = randomUUID();
  const viewerId = randomUUID();
  const now = new Date();
  for (const [id, name] of [
    [ownerId, "Owner"],
    [editorId, "Editor"],
    [viewerId, "Viewer"],
  ] as const) {
    await database.insert(user).values({
      id,
      name,
      email: `${id}@example.test`,
      emailVerified: true,
      createdAt: now,
      updatedAt: now,
    });
  }
  await setMembership(database, organizationId, ownerId, "owner");
  await setMembership(database, organizationId, editorId, "editor");
  await setMembership(database, organizationId, viewerId, "viewer");
  return { organizationId, ownerId, editorId, viewerId };
}

function buildCoreHarness(
  database: Db,
  opts: {
    extraPlugins?: ServerPlugin[];
    outboundProvider?: string;
    bulkProvider?: string;
    automationStandingOk?: boolean;
  } = {},
) {
  const plugins = new PluginRegistry();
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const configurations = new ConfigurationRegistry();
  const ports = new PortRegistry(plugins);
  const workers = new WorkerLoopRegistry(plugins);
  const bus = new InMemoryEventBus();

  const runtime = new ActionRuntime(database, actions, bus, ports);

  const testProviderPlugin: ServerPlugin = {
    manifest: {
      name: "test-email-ports",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: [],
      publishes: [],
      subscribes: [],
      actions: [],
      provides: [
        EmailOutboundPort.key,
        ...(opts.bulkProvider ? [EmailBulkPort.key] : []),
        ...(opts.automationStandingOk !== undefined
          ? [AutomationApprovalPort.key]
          : []),
      ],
    },
    install({ ports: regPorts }) {
      const outboundAdapter: EmailOutbound = {
        provider: opts.outboundProvider ?? "agentmail",
        send: async () => ({
          status: "sent",
          providerMessageId: `msg-${randomUUID()}`,
          internetMessageId: null,
          providerThreadId: null,
        }),
      };
      regPorts.provide(
        testProviderPlugin.manifest.name,
        EmailOutboundPort,
        outboundAdapter,
      );

      if (opts.bulkProvider) {
        const bulkAdapter: EmailBulk = {
          provider: opts.bulkProvider,
          sendBatch: async ({ message }) => ({
            results: message.recipients.map((r) => ({
              to: r.to,
              idempotencyKey: r.idempotencyKey,
              status: "accepted" as const,
              providerMessageId: `bulk-${randomUUID()}`,
              internetMessageId: null,
            })),
          }),
        };
        regPorts.provide(
          testProviderPlugin.manifest.name,
          EmailBulkPort,
          bulkAdapter,
        );
      }

      if (opts.automationStandingOk !== undefined) {
        regPorts.provide(
          testProviderPlugin.manifest.name,
          AutomationApprovalPort,
          {
            standing: async () =>
              opts.automationStandingOk
                ? {
                    ok: true,
                    responsibleMemberId: "00000000-0000-4000-8000-000000000001",
                    permissions: ["sample:send"],
                  }
                : {
                    ok: false,
                    reason: "Automation paused by regression test",
                  },
          },
        );
      }
    },
  };

  const installed: ServerPlugin[] = [
    workspacePlugin,
    testProviderPlugin,
    ...(opts.extraPlugins ?? []),
  ];
  for (const plugin of installed) {
    plugins.register(plugin.manifest);
  }
  for (const plugin of installed) {
    plugin.install({
      actions,
      attributes,
      configurations,
      bus,
      ports,
      workers,
      execute: (actionName, input, principal) =>
        runtime.execute(actionName, input, principal),
    });
  }

  return { actions, bus, ports, workers, runtime };
}

test("DNS preflight rejects bare SPF all, revoked DKIM p=;, requires DMARC p= with org-domain fallback, and skips caching transient MX errors", async () => {
  const badSpf = await verifySenderDnsPreflight("sub.acme.test", {
    resolver: {
      async resolveTxt(host) {
        if (host === "sub.acme.test") return [["v=spf1 a all"]];
        if (host.includes("._domainkey.")) return [["v=DKIM1; k=rsa; p=;"]];
        if (host === "_dmarc.sub.acme.test") return [["v=DMARC1; rua=mailto:a@acme.test"]];
        return [];
      },
      async resolveMx() {
        return [{ exchange: "mx.acme.test", priority: 10 }];
      },
    },
  });
  assert.equal(badSpf.ok, false);
  assert.equal(badSpf.spf.ok, false);
  assert.equal(badSpf.dkim.ok, false);
  assert.equal(badSpf.dmarc.ok, false);

  const orgFallback = await verifySenderDnsPreflight("mail.acme.test", {
    resolver: {
      async resolveTxt(host) {
        if (host === "mail.acme.test") return [["v=spf1 -all"]];
        if (host === "default._domainkey.mail.acme.test") {
          return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
        }
        if (host === "_dmarc.mail.acme.test") {
          throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        }
        if (host === "_dmarc.acme.test") {
          return [["v=DMARC1; p=quarantine"]];
        }
        return [];
      },
      async resolveMx() {
        return [{ exchange: "mx.acme.test", priority: 10 }];
      },
    },
  });
  assert.equal(orgFallback.ok, true);
  assert.equal(orgFallback.dmarc.ok, true);

  const cache = new Map();
  let calls = 0;
  const transientErr = await verifyRecipientMx("transient.test", {
    cache,
    resolver: {
      async resolveTxt() {
        return [];
      },
      async resolveMx() {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error("timeout"), { code: "ETIMEDOUT" });
        }
        return [{ exchange: "mx.transient.test", priority: 10 }];
      },
    },
  });
  assert.equal(transientErr.ok, false);
  assert.equal(cache.size, 0);

  const recovered = await verifyRecipientMx("transient.test", {
    cache,
    resolver: {
      async resolveTxt() {
        return [];
      },
      async resolveMx() {
        calls += 1;
        return [{ exchange: "mx.transient.test", priority: 10 }];
      },
    },
  });
  assert.equal(recovered.ok, true);
  assert.equal(cache.size, 1);

  assert.equal(
    hasTrackingPixelOrClickWrapper("", '<img src="https://x.test/logo.png" width="100" height="40">'),
    false,
  );
  assert.equal(
    hasTrackingPixelOrClickWrapper("", '<img src="https://x.test/p.gif" width="1" height="1">'),
    true,
  );
  assert.equal(
    hasTrackingPixelOrClickWrapper("", '<img src="https://x.test/p.gif" style="width: 1px">'),
    true,
  );
});

test("GROW-1 P1/P2 core regressions (sender binding, setStatus bypass, concurrent lock, dispatch.list RBAC, barrier, verifyDns prepared, idempotency, worker reconcile, editFingerprint, ramp & CB reset)", async (t) => {
  if (!db) {
    t.skip("DATABASE_URL not configured");
    return;
  }
  const database = db;
  const { organizationId, ownerId, editorId, viewerId } =
    await seedOrgAndUsers(database);
  const { actions, bus, ports, workers, runtime } = buildCoreHarness(database, {
    outboundProvider: "agentmail",
    bulkProvider: "resend",
    automationStandingOk: false,
    extraPlugins: [
      {
        manifest: {
          name: "sample",
          version: "0.5.0",
          apiVersion: `^${PLUGIN_API_VERSION}`,
          entities: [],
          permissions: ["sample:send"],
          publishes: [],
          subscribes: [],
          actions: ["sample.send"],
        },
        install({ actions: reg }) {
          reg.register("sample", {
            name: "sample.send",
            description: "Sample external send",
            permission: "sample:send",
            mutation: true,
            riskTier: "external_effect",
            externalSend: true,
            agentInvocable: true,
            editableApprovalFields: ["body"],
            input: z.object({ id: z.uuid(), body: z.string() }),
            output: z.object({ ok: z.boolean() }),
            handler: async () => ({ ok: true }),
          });
        },
      },
    ],
  });

  const ownerPrincipal: Principal = {
    organizationId,
    actor: { kind: "user", id: ownerId },
    permissions: [
      "email:read",
      "email:manage",
      "approval:read",
      "approval:manage",
      "sample:send",
    ],
  };
  const editorPrincipal: Principal = {
    organizationId,
    actor: { kind: "user", id: editorId },
    permissions: ["email:read", "approval:read"],
  };
  const viewerPrincipal: Principal = {
    organizationId,
    actor: { kind: "user", id: viewerId },
    permissions: ["email:read"],
  };

  const execMut = (actionName: string, input: unknown, principal: Principal) =>
    runtime.execute(actionName, input, principal, randomUUID());

  // 1. Register outbound_1to1 sender & verify DNS cleanly
  const outDomain = `out-${randomUUID().slice(0, 8)}.example.test`;
  const sender = (await execMut(
    "workspace.email.sender.register",
    {
      senderKey: `out:${outDomain}`,
      module: "outbound",
      fromAddress: `rep@${outDomain}`,
      mailLane: "outbound_1to1",
      providerKind: "agentmail",
      transport: "email.outbound",
    },
    ownerPrincipal,
  )) as { id: string; version: number; status: string };

  // P2 #8: verifyDns handler called directly inside tx without prepared fails closed
  await assert.rejects(
    async () => {
      await database.transaction(async (tx) => {
        const verifyAction = actions.get("workspace.email.sender.verifyDns");
        await verifyAction.handler(
          { id: sender.id, expectedVersion: sender.version },
          {
            organizationId,
            actor: ownerPrincipal.actor,
            permissions: ownerPrincipal.permissions,
            tx,
            prepared: undefined,
          },
        );
      });
    },
    (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
  );

  // P1 #2: disabled -> active without passing DNS verification must fail
  const disabledBeforeDns = (await execMut(
    "workspace.email.sender.setStatus",
    { id: sender.id, expectedVersion: sender.version, status: "disabled" },
    ownerPrincipal,
  )) as { id: string; version: number };
  await assert.rejects(
    execMut(
      "workspace.email.sender.setStatus",
      { id: sender.id, expectedVersion: disabledBeforeDns.version, status: "active" },
      ownerPrincipal,
    ),
    (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
  );

  const preflight = await verifySenderDnsPreflight(outDomain, {
    resolver: passingDns(outDomain),
  });
  await database
    .update(emailSenders)
    .set({
      dnsStatusJson: preflight,
      dnsCheckedAt: new Date(),
      status: "active",
      version: disabledBeforeDns.version + 1,
    })
    .where(and(eq(emailSenders.organizationId, organizationId), eq(emailSenders.id, sender.id)));

  // P1 #1: Sender from/provider/transport binding checks
  const spoofedFrom = await dispatchOutboundEmail({
    db: database,
    bus,
    ports,
    organizationId,
    sourceModule: "outbound",
    senderId: sender.id,
    credentials: { apiKey: "k" },
    dnsResolver: passingDns(outDomain),
    message: {
      from: "spoof@other-domain.test",
      to: "lead@example.test",
      subject: "Hi",
      text: "Hello",
      inReplyTo: null,
      references: [],
      replyToProviderMessageId: null,
      idempotencyKey: `from-${randomUUID()}`,
    },
  });
  assert.equal(spoofedFrom.status, "blocked");
  if (spoofedFrom.status === "blocked") {
    assert.equal(spoofedFrom.blockReason, "sender_from_mismatch");
  }

  const spoofedProvider = await dispatchOutboundEmail({
    db: database,
    bus,
    ports,
    organizationId,
    sourceModule: "outbound",
    senderId: sender.id,
    overrideAdapter: {
      provider: "resend",
      send: async () => ({
        status: "sent",
        providerMessageId: "x",
        internetMessageId: null,
        providerThreadId: null,
      }),
    },
    credentials: { apiKey: "k" },
    dnsResolver: passingDns(outDomain),
    message: {
      from: `rep@${outDomain}`,
      to: "lead@example.test",
      subject: "Hi",
      text: "Hello",
      inReplyTo: null,
      references: [],
      replyToProviderMessageId: null,
      idempotencyKey: `prov-${randomUUID()}`,
    },
  });
  assert.equal(spoofedProvider.status, "blocked");
  if (spoofedProvider.status === "blocked") {
    assert.equal(spoofedProvider.blockReason, "sender_provider_mismatch");
  }

  const spoofedTransport = await dispatchEmailWithTransport({
    db: database,
    bus,
    ports,
    organizationId,
    sourceModule: "outbound",
    senderId: sender.id,
    transport: "inbox.mail",
    provider: "agentmail",
    fromAddress: `rep@${outDomain}`,
    to: "lead@example.test",
    subject: "Hi",
    text: "Hello",
    idempotencyKey: `tr-${randomUUID()}`,
    dnsResolver: passingDns(outDomain),
    sendTransport: async () => ({
      status: "sent",
      providerMessageId: "m-1",
      internetMessageId: null,
      providerThreadId: null,
    }),
  });
  assert.equal(spoofedTransport.status, "blocked");
  if (spoofedTransport.status === "blocked") {
    assert.equal(spoofedTransport.blockReason, "sender_transport_mismatch");
  }

  const validKey = `ok-${randomUUID()}`;
  const validSend = await dispatchOutboundEmail({
    db: database,
    bus,
    ports,
    organizationId,
    sourceModule: "outbound",
    senderId: sender.id,
    credentials: { apiKey: "k" },
    dnsResolver: passingDns(outDomain),
    message: {
      from: `Acme Rep <rep@${outDomain}>`,
      to: "lead@example.test",
      subject: "Hello there",
      text: "Plain text body",
      inReplyTo: null,
      references: [],
      replyToProviderMessageId: null,
      idempotencyKey: validKey,
    },
  });
  assert.equal(validSend.status, "accepted");

  // P2 #10: Reusing same idempotencyKey with different recipient is rejected
  const mismatchReplay = await dispatchOutboundEmail({
    db: database,
    bus,
    ports,
    organizationId,
    sourceModule: "outbound",
    senderId: sender.id,
    credentials: { apiKey: "k" },
    dnsResolver: passingDns(outDomain),
    message: {
      from: `rep@${outDomain}`,
      to: "different@example.test",
      subject: "Hello there",
      text: "Plain text body",
      inReplyTo: null,
      references: [],
      replyToProviderMessageId: null,
      idempotencyKey: validKey,
    },
  });
  assert.equal(mismatchReplay.status, "rejected");
  if (mismatchReplay.status === "rejected") {
    assert.equal(mismatchReplay.code, "idempotency_key_conflict");
  }

  // P1 #4b: dispatch.list denies viewer and editor, allows owner
  await assert.rejects(
    runtime.execute("workspace.email.dispatch.list", {}, viewerPrincipal),
    (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
  );
  await assert.rejects(
    runtime.execute("workspace.email.dispatch.list", {}, editorPrincipal),
    (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
  );
  const dispatchPage = (await runtime.execute(
    "workspace.email.dispatch.list",
    {},
    ownerPrincipal,
  )) as { rows: unknown[] };
  assert.ok(dispatchPage.rows.length >= 1);

  // P1 #3: Concurrent senderId-only sends respect dailyCap=1 strictly
  const cap1Domain = `cap1-${randomUUID().slice(0, 8)}.example.test`;
  const [cap1Sender] = await database
    .insert(emailSenders)
    .values({
      organizationId,
      id: randomUUID(),
      senderKey: `cap1:${cap1Domain}`,
      module: "outbound",
      fromAddress: `rep@${cap1Domain}`,
      domain: cap1Domain,
      mailLane: "outbound_1to1",
      providerKind: "agentmail",
      transport: "email.outbound",
      isRootDomain: false,
      status: "active",
      dailyCap: 1,
      dnsStatusJson: await verifySenderDnsPreflight(cap1Domain, {
        resolver: passingDns(cap1Domain),
      }),
      dnsCheckedAt: new Date(),
    })
    .returning();
  const [rA, rB] = await Promise.all([
    dispatchOutboundEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "outbound",
      senderId: cap1Sender!.id,
      credentials: { apiKey: "k" },
      dnsResolver: passingDns(cap1Domain),
      message: {
        from: `rep@${cap1Domain}`,
        to: "a@example.test",
        subject: "S1",
        text: "Hi",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `c1-${randomUUID()}`,
      },
    }),
    dispatchOutboundEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "outbound",
      senderId: cap1Sender!.id,
      credentials: { apiKey: "k" },
      dnsResolver: passingDns(cap1Domain),
      message: {
        from: `rep@${cap1Domain}`,
        to: "b@example.test",
        subject: "S2",
        text: "Hi",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `c2-${randomUUID()}`,
      },
    }),
  ]);
  assert.equal([rA, rB].filter((r) => r.status === "accepted").length, 1);
  assert.equal(
    [rA, rB].filter(
      (r) => r.status === "blocked" && r.blockReason === "quota_exceeded",
    ).length,
    1,
  );

  // P1 #2 + P2 #15: paused_circuit_breaker -> disabled -> active bypass blocked,
  // and CB reset sets baseline counters so 1 subsequent bounce doesn't re-trip.
  const cbDomain = `cb-${randomUUID().slice(0, 8)}.example.test`;
  const [cbSender] = await database
    .insert(emailSenders)
    .values({
      organizationId,
      id: randomUUID(),
      senderKey: `cb:${cbDomain}`,
      module: "outbound",
      fromAddress: `rep@${cbDomain}`,
      domain: cbDomain,
      mailLane: "outbound_1to1",
      providerKind: "agentmail",
      transport: "email.outbound",
      isRootDomain: false,
      status: "active",
      dailyCap: 10,
      sentCountTotal: 30,
      bouncedCountTotal: 1,
      dnsStatusJson: await verifySenderDnsPreflight(cbDomain, {
        resolver: passingDns(cbDomain),
      }),
      dnsCheckedAt: new Date(),
    })
    .returning();
  const tripped = await database.transaction((tx) =>
    recordEmailDeliveryFeedback(tx, bus, {
      organizationId,
      senderId: cbSender!.id,
      kind: "hard_bounce",
    }),
  );
  assert.equal(tripped.tripped, true);

  const [pausedRow] = await database
    .select()
    .from(emailSenders)
    .where(and(eq(emailSenders.organizationId, organizationId), eq(emailSenders.id, cbSender!.id)));
  assert.equal(pausedRow!.circuitBreakerPaused, true);

  const dis = (await execMut(
    "workspace.email.sender.setStatus",
    { id: cbSender!.id, expectedVersion: pausedRow!.version, status: "disabled" },
    ownerPrincipal,
  )) as { version: number };
  await assert.rejects(
    execMut(
      "workspace.email.sender.setStatus",
      { id: cbSender!.id, expectedVersion: dis.version, status: "active" },
      ownerPrincipal,
    ),
    (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
  );
  const reset = (await execMut(
    "workspace.email.sender.setStatus",
    {
      id: cbSender!.id,
      expectedVersion: dis.version,
      status: "active",
      resetCircuitBreaker: true,
    },
    ownerPrincipal,
  )) as { status: string; version: number };
  assert.equal(reset.status, "active");

  const afterResetBounce = await database.transaction((tx) =>
    recordEmailDeliveryFeedback(tx, bus, {
      organizationId,
      senderId: cbSender!.id,
      kind: "hard_bounce",
    }),
  );
  assert.equal(afterResetBounce.tripped, false);

  // P2 #15: rampStage advances 1 -> 2 on a later UTC day after 10 sends
  const rampDomain = `ramp-${randomUUID().slice(0, 8)}.example.test`;
  const day1 = new Date("2026-12-10T10:00:00.000Z");
  const day2 = new Date("2026-12-11T10:00:00.000Z");
  const [rampSender] = await database
    .insert(emailSenders)
    .values({
      organizationId,
      id: randomUUID(),
      senderKey: `ramp:${rampDomain}`,
      module: "outbound",
      fromAddress: `rep@${rampDomain}`,
      domain: rampDomain,
      mailLane: "outbound_1to1",
      providerKind: "agentmail",
      transport: "email.outbound",
      isRootDomain: false,
      status: "active",
      dailyCap: 10,
      rampStage: 1,
      sentCountTotal: 10,
      dnsStatusJson: await verifySenderDnsPreflight(rampDomain, {
        resolver: passingDns(rampDomain),
      }),
      dnsCheckedAt: day1,
      createdAt: day1,
      updatedAt: day1,
    })
    .returning();
  const rampDay2Send = await dispatchOutboundEmail({
    db: database,
    bus,
    ports,
    organizationId,
    sourceModule: "outbound",
    senderId: rampSender!.id,
    credentials: { apiKey: "k" },
    dnsResolver: passingDns(rampDomain),
    now: () => day2,
    message: {
      from: `rep@${rampDomain}`,
      to: "lead@example.test",
      subject: "Day 2",
      text: "Hello",
      inReplyTo: null,
      references: [],
      replyToProviderMessageId: null,
      idempotencyKey: `ramp-${randomUUID()}`,
    },
  });
  assert.equal(rampDay2Send.status, "accepted");
  const [ramped] = await database
    .select()
    .from(emailSenders)
    .where(and(eq(emailSenders.organizationId, organizationId), eq(emailSenders.id, rampSender!.id)));
  assert.equal(ramped!.rampStage, 2);
  assert.equal(ramped!.dailyCap, 20);

  // P2 #7: Bare barrier without token clears in-process without DB "default" row & fails closed on reset
  const prevBarrier = process.env["OWNEVERYTHING_SEND_BARRIER"];
  const prevToken = process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
  try {
    process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
    delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
    resetBareSendBarrierStateForTest();
    assert.equal(await isSendBarrierActive(database, organizationId), true);
    await assert.rejects(
      execMut(
        "workspace.email.barrier.clear",
        { token: "wrong-token" },
        ownerPrincipal,
      ),
      (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
    );
    await execMut("workspace.email.barrier.clear", {}, ownerPrincipal);
    assert.equal(await isSendBarrierActive(database, organizationId), false);
    const defaultRows = await database
      .select()
      .from(emailBarrierClears)
      .where(
        and(
          eq(emailBarrierClears.organizationId, organizationId),
          eq(emailBarrierClears.barrierToken, "default"),
        ),
      );
    assert.equal(defaultRows.length, 0);
    resetBareSendBarrierStateForTest();
    assert.equal(await isSendBarrierActive(database, organizationId), true);
  } finally {
    if (prevBarrier === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER"];
    else process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier;
    if (prevToken === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
    else process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = prevToken;
    resetBareSendBarrierStateForTest();
  }

  // P2 #11: Core email-reconcile worker loop nextWakeAt & runOnce
  const reconcileWorker = workers
    .list()
    .find((w) => w.plugin === workspaceManifest.name && w.id === "email-reconcile");
  assert.ok(reconcileWorker);
  assert.equal(
    await reconcileWorker.nextWakeAt?.({ db: database, organizationId, ports }),
    null,
  );
  const expiredId = randomUUID();
  const expiredAt = new Date(Date.now() - 60_000);
  await database.insert(emailDispatches).values({
    organizationId,
    id: expiredId,
    idempotencyKey: `exp-${randomUUID()}`,
    sourceModule: "outbound",
    mailLane: "outbound_1to1",
    transport: "email.outbound",
    fromAddress: `rep@${outDomain}`,
    recipientNormalized: "exp@example.test",
    recipientDomain: "example.test",
    subject: "Expired",
    status: "claimed",
    leaseToken: randomUUID(),
    leaseExpiresAt: expiredAt,
    claimedAt: new Date(Date.now() - 120_000),
  });
  const wakeAt = await reconcileWorker.nextWakeAt?.({
    db: database,
    organizationId,
    ports,
  });
  assert.ok(wakeAt instanceof Date);
  const didWork = await reconcileWorker.runOnce({
    db: database,
    runtime,
    ports,
    organizationId,
    signal: new AbortController().signal,
  });
  assert.equal(didWork, true);
  assert.equal(
    await reconcileWorker.nextWakeAt?.({ db: database, organizationId, ports }),
    null,
  );

  // P1 #5: Pre-upgrade automation row (requesterId="") falls back to agentId prefix and invokes AutomationApprovalPort
  const legacyApprovalId = randomUUID();
  await database.insert(workspaceApprovals).values({
    organizationId,
    id: legacyApprovalId,
    agentId: "automation:rule-123",
    action: "sample.send",
    riskTier: "external_effect",
    input: { id: randomUUID(), body: "Auto" },
    permissions: ["sample:send"],
    status: "pending",
    idempotencyKey: `legacy-${randomUUID()}`,
    fingerprint: "legacy-fp",
    requesterKind: "agent",
    requesterId: "",
  });
  const legacyFetched = (await runtime.execute(
    "workspace.approval.get",
    { id: legacyApprovalId },
    ownerPrincipal,
  )) as WorkspaceApproval;
  assert.equal(legacyFetched.requesterKind, "automation");
  assert.equal(legacyFetched.requesterId, "rule-123");
  await assert.rejects(
    execMut(
      "workspace.approval.approve",
      { id: legacyApprovalId, expectedVersion: 1 },
      ownerPrincipal,
    ),
    (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
  );

  // P2 #12: workspace.approval.edit stores editFingerprint separately so requester idempotent retry returns pending_approval
  const targetId = randomUUID();
  const reqIdemKey = `req-${randomUUID()}`;
  const reqPrincipal: Principal = {
    organizationId,
    actor: { kind: "user", id: ownerId },
    permissions: ["sample:send"],
    forceApproval: true,
  };
  const firstReq = (await runtime.execute(
    "sample.send",
    { id: targetId, body: "Initial" },
    reqPrincipal,
    reqIdemKey,
  )) as { status: string; approvalId: string };
  assert.equal(firstReq.status, "pending_approval");
  await execMut(
    "workspace.approval.edit",
    {
      id: firstReq.approvalId,
      expectedVersion: 1,
      input: { id: targetId, body: "Edited body" },
    },
    ownerPrincipal,
  );
  const retryReq = (await runtime.execute(
    "sample.send",
    { id: targetId, body: "Initial" },
    reqPrincipal,
    reqIdemKey,
  )) as { status: string; approvalId: string };
  assert.equal(retryReq.status, "pending_approval");
  assert.equal(retryReq.approvalId, firstReq.approvalId);

  // Verify bulk from mismatch
  const bulkDomain = `bulk-${randomUUID().slice(0, 8)}.example.test`;
  const [bulkSender] = await database
    .insert(emailSenders)
    .values({
      organizationId,
      id: randomUUID(),
      senderKey: `bulk:${bulkDomain}`,
      module: "broadcasts",
      fromAddress: `news@${bulkDomain}`,
      domain: bulkDomain,
      mailLane: "broadcast_bulk",
      providerKind: "resend",
      transport: "email.bulk",
      isRootDomain: false,
      status: "active",
      dailyCap: 10,
      dnsStatusJson: await verifySenderDnsPreflight(bulkDomain, {
        resolver: passingDns(bulkDomain),
      }),
      dnsCheckedAt: new Date(),
    })
    .returning();
  const bulkMismatch = await dispatchBulkEmail({
    db: database,
    bus,
    ports,
    organizationId,
    sourceModule: "broadcasts",
    senderId: bulkSender!.id,
    batchId: randomUUID(),
    credentials: { apiKey: "k" },
    dnsResolver: passingDns(bulkDomain),
    message: {
      batchIdempotencyKey: `batch-${randomUUID()}`,
      from: `spoof@${bulkDomain}`,
      subject: "News",
      text: "Hi",
      html: "<p>Hi</p>",
      recipients: [
        {
          to: "sub@example.test",
          idempotencyKey: `bm-${randomUUID()}`,
          headers: {
            "List-Unsubscribe": "<https://example.test/unsub>",
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
        },
      ],
    },
  });
  assert.equal(bulkMismatch.results[0]?.outcome.status, "blocked");
  if (bulkMismatch.results[0]?.outcome.status === "blocked") {
    assert.equal(
      bulkMismatch.results[0].outcome.blockReason,
      "sender_from_mismatch",
    );
  }

  // Failed DNS revalidation downgrades active non-transactional sender to pending_dns,
  // and Tx 1 rejects active sender if dnsStatusJson.ok !== true.
  const revDomain = `rev-${randomUUID().slice(0, 8)}.example.test`;
  const [revSender] = await database
    .insert(emailSenders)
    .values({
      organizationId,
      id: randomUUID(),
      senderKey: `rev:${revDomain}`,
      module: "outbound",
      fromAddress: `rep@${revDomain}`,
      domain: revDomain,
      mailLane: "outbound_1to1",
      providerKind: "agentmail",
      transport: "email.outbound",
      isRootDomain: false,
      status: "active",
      dailyCap: 10,
      dnsStatusJson: await verifySenderDnsPreflight(revDomain, {
        resolver: passingDns(revDomain),
      }),
      dnsCheckedAt: new Date(),
    })
    .returning();
  const revalidatedFail = (await withDnsResolver(
    {
      async resolveTxt() {
        return [];
      },
      async resolveMx() {
        return [];
      },
    },
    () =>
      execMut(
        "workspace.email.sender.verifyDns",
        { id: revSender!.id, expectedVersion: revSender!.version },
        ownerPrincipal,
      ),
  )) as { status: string; dnsStatus: { ok: boolean } };
  assert.equal(revalidatedFail.dnsStatus.ok, false);
  assert.equal(revalidatedFail.status, "pending_dns");

  // Also check Tx 1 blocks directly even if DB status was forced active without passing DNS
  const unverifiedDomain = `unv-${randomUUID().slice(0, 8)}.example.test`;
  const [unverifiedActive] = await database
    .insert(emailSenders)
    .values({
      organizationId,
      id: randomUUID(),
      senderKey: `unv:${unverifiedDomain}`,
      module: "outbound",
      fromAddress: `rep@${unverifiedDomain}`,
      domain: unverifiedDomain,
      mailLane: "outbound_1to1",
      providerKind: "agentmail",
      transport: "email.outbound",
      isRootDomain: false,
      status: "active",
      dailyCap: 10,
      dnsStatusJson: null,
    })
    .returning();
  const unverifiedBlock = await dispatchOutboundEmail({
    db: database,
    bus,
    ports,
    organizationId,
    sourceModule: "outbound",
    senderId: unverifiedActive!.id,
    credentials: { apiKey: "k" },
    dnsResolver: passingDns(unverifiedDomain),
    message: {
      from: `rep@${unverifiedDomain}`,
      to: "lead@example.test",
      subject: "Blocked",
      text: "Hi",
      inReplyTo: null,
      references: [],
      replyToProviderMessageId: null,
      idempotencyKey: `unv-${randomUUID()}`,
    },
  });
  assert.equal(unverifiedBlock.status, "blocked");
  if (unverifiedBlock.status === "blocked") {
    assert.equal(unverifiedBlock.blockReason, "dns_not_verified");
  }

  // Clearing barrier while inactive is rejected cleanly
  await assert.rejects(
    execMut("workspace.email.barrier.clear", { token: "future-tok" }, ownerPrincipal),
    (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
  );

  // Legacy personal-ai:<tokenId> resolves userId via personal_mcp_tokens,
  // while deleted token stays "agent" instead of leaking <tokenId>.
  const liveTokenId = randomUUID();
  await database.insert(personalMcpTokens).values({
    organizationId,
    id: liveTokenId,
    userId: editorId,
    name: "Editor PAI",
    authMethod: "token",
  });
  const liveLegacyPaiId = randomUUID();
  const deadLegacyPaiId = randomUUID();
  await database.insert(workspaceApprovals).values([
    {
      organizationId,
      id: liveLegacyPaiId,
      agentId: `personal-ai:${liveTokenId}`,
      action: "sample.send",
      riskTier: "external_effect",
      input: { id: randomUUID(), body: "Live PAI" },
      permissions: ["sample:send"],
      status: "pending",
      idempotencyKey: `pai-live-${randomUUID()}`,
      fingerprint: "fp-live",
      requesterKind: "agent",
      requesterId: "",
    },
    {
      organizationId,
      id: deadLegacyPaiId,
      agentId: `personal-ai:${randomUUID()}`,
      action: "sample.send",
      riskTier: "external_effect",
      input: { id: randomUUID(), body: "Dead PAI" },
      permissions: ["sample:send"],
      status: "pending",
      idempotencyKey: `pai-dead-${randomUUID()}`,
      fingerprint: "fp-dead",
      requesterKind: "agent",
      requesterId: "",
    },
  ]);
  const livePaiView = (await runtime.execute(
    "workspace.approval.get",
    { id: liveLegacyPaiId },
    ownerPrincipal,
  )) as WorkspaceApproval;
  assert.equal(livePaiView.requesterKind, "personal_ai");
  assert.equal(livePaiView.requesterId, editorId);
  const deadPaiView = (await runtime.execute(
    "workspace.approval.get",
    { id: deadLegacyPaiId },
    ownerPrincipal,
  )) as WorkspaceApproval;
  assert.equal(deadPaiView.requesterKind, "agent");
  assert.equal(deadPaiView.requesterId?.startsWith("personal-ai:"), true);

  // Full payload fingerprint rejects idempotency reuse when body text differs
  const fpKey = `fp-${randomUUID()}`;
  const fpFirst = await dispatchOutboundEmail({
    db: database,
    bus,
    ports,
    organizationId,
    sourceModule: "outbound",
    senderId: sender.id,
    credentials: { apiKey: "k" },
    dnsResolver: passingDns(outDomain),
    message: {
      from: `rep@${outDomain}`,
      to: "lead@example.test",
      subject: "Same subject",
      text: "Body v1",
      inReplyTo: null,
      references: [],
      replyToProviderMessageId: null,
      idempotencyKey: fpKey,
    },
  });
  assert.equal(fpFirst.status, "accepted");
  const fpMutatedBody = await dispatchOutboundEmail({
    db: database,
    bus,
    ports,
    organizationId,
    sourceModule: "outbound",
    senderId: sender.id,
    credentials: { apiKey: "k" },
    dnsResolver: passingDns(outDomain),
    message: {
      from: `rep@${outDomain}`,
      to: "lead@example.test",
      subject: "Same subject",
      text: "Body v2 tampered",
      inReplyTo: null,
      references: [],
      replyToProviderMessageId: null,
      idempotencyKey: fpKey,
    },
  });
  assert.equal(fpMutatedBody.status, "rejected");
  if (fpMutatedBody.status === "rejected") {
    assert.equal(fpMutatedBody.code, "idempotency_key_conflict");
  }

  // Tripping CB while sender is disabled still sets circuitBreakerPaused=true
  const disCbDomain = `discb-${randomUUID().slice(0, 8)}.example.test`;
  const [disCbSender] = await database
    .insert(emailSenders)
    .values({
      organizationId,
      id: randomUUID(),
      senderKey: `discb:${disCbDomain}`,
      module: "outbound",
      fromAddress: `rep@${disCbDomain}`,
      domain: disCbDomain,
      mailLane: "outbound_1to1",
      providerKind: "agentmail",
      transport: "email.outbound",
      isRootDomain: false,
      status: "disabled",
      dailyCap: 10,
      sentCountTotal: 30,
      bouncedCountTotal: 1,
      dnsStatusJson: await verifySenderDnsPreflight(disCbDomain, {
        resolver: passingDns(disCbDomain),
      }),
      dnsCheckedAt: new Date(),
    })
    .returning();
  const disTripped = await database.transaction((tx) =>
    recordEmailDeliveryFeedback(tx, bus, {
      organizationId,
      senderId: disCbSender!.id,
      kind: "hard_bounce",
    }),
  );
  assert.equal(disTripped.tripped, true);
  await assert.rejects(
    execMut(
      "workspace.email.sender.setStatus",
      { id: disCbSender!.id, expectedVersion: disCbSender!.version + 1, status: "active" },
      ownerPrincipal,
    ),
    (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
  );

  // normalizeSenderKey trims & lowercases consistently
  assert.equal(normalizeSenderKey("  Out:CaseKey  "), "out:casekey");

  // Tx 2 lease_lost promotion updates reconciled uncertain row to accepted with providerMessageId & acceptedAt
  const promoKey = `promo-${randomUUID()}`;
  const promoOutcome = await dispatchOutboundEmail({
    db: database,
    bus,
    ports,
    organizationId,
    sourceModule: "outbound",
    senderId: sender.id,
    credentials: { apiKey: "k" },
    dnsResolver: passingDns(outDomain),
    leaseMs: 1,
    overrideAdapter: {
      provider: "agentmail",
      send: async () => {
        await new Promise((r) => setTimeout(r, 25));
        const reconciled = await reconcileExpiredEmailDispatches(
          database,
          bus,
          organizationId,
        );
        assert.ok(reconciled >= 1);
        return {
          status: "sent",
          providerMessageId: "late-provider-msg-1",
          internetMessageId: "<late-1@example.test>",
          providerThreadId: "thd-late-1",
        };
      },
    },
    message: {
      from: `rep@${outDomain}`,
      to: "lead@example.test",
      subject: "Late settle",
      text: "Body",
      inReplyTo: null,
      references: [],
      replyToProviderMessageId: null,
      idempotencyKey: promoKey,
    },
  });
  assert.equal(promoOutcome.status, "accepted");
  if (promoOutcome.status === "accepted") {
    assert.equal(promoOutcome.providerMessageId, "late-provider-msg-1");
  }
  const [promoRow] = await database
    .select()
    .from(emailDispatches)
    .where(
      and(
        eq(emailDispatches.organizationId, organizationId),
        eq(emailDispatches.idempotencyKey, promoKey),
      ),
    );
  assert.equal(promoRow?.status, "accepted");
  assert.equal(promoRow?.providerMessageId, "late-provider-msg-1");
  assert.ok(promoRow?.acceptedAt instanceof Date);
});

test(
  "GROW-3 integration regressions: suppression scope union & 1:1 rules, malformed barrier fail-closed with token, bulk replyTo/text/html fingerprint, and reconcile token alignment",
  { skip: DATABASE_URL ? false : "DATABASE_URL not set" },
  async () => {
    const database = db!;
    const organizationId = `grow3-int-${randomUUID()}`;
    const ownerId = `owner_${randomUUID()}`;
    await database.insert(user).values({
      id: ownerId,
      name: "Owner",
      email: `owner-${ownerId}@example.test`,
      emailVerified: true,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await setMembership(database, organizationId, ownerId, "owner");

    const plugins = new PluginRegistry();
    plugins.register(workspaceManifest);
    plugins.register({
      name: "test-email-ports",
      version: "1.0.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      permissions: ["test-email-ports:run"],
      actions: ["test-email-ports.oncommit.savepoint"],
      provides: [EmailOutboundPort.key, EmailBulkPort.key],
    });
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const ports = new PortRegistry(plugins);
    const bus = new InMemoryEventBus();
    const configurations = new ConfigurationRegistry();
    const workers = new WorkerLoopRegistry(plugins);
    const runtime = new ActionRuntime(database, actions, bus, ports);
    const sentOutbound: string[] = [];
    const sentBulk: string[] = [];

    ports.provide("test-email-ports", EmailOutboundPort, {
      provider: "agentmail",
      async send({ message }) {
        sentOutbound.push(`${message.to}:${message.idempotencyKey}`);
        return {
          status: "sent",
          providerMessageId: `out_${randomUUID()}`,
          internetMessageId: null,
          providerThreadId: null,
        };
      },
    });
    ports.provide("test-email-ports", EmailBulkPort, {
      provider: "resend",
      async sendBatch({ message }) {
        sentBulk.push(`${message.batchIdempotencyKey}:${message.replyTo ?? ""}`);
        return {
          results: message.recipients.map((r) => ({
            to: r.to,
            idempotencyKey: r.idempotencyKey,
            status: "accepted" as const,
            providerMessageId: `bulk_${randomUUID()}`,
            internetMessageId: null,
          })),
        };
      },
    });

    workspacePlugin.install({
      actions,
      attributes,
      bus,
      configurations,
      execute: runtime.execute.bind(runtime),
      ports,
      workers,
    });

    const ownerPrincipal: Principal = {
      organizationId,
      actor: { kind: "user", id: ownerId },
      permissions: ["email:read", "email:manage"],
    };
    const servicePrincipal: Principal = {
      organizationId,
      actor: { kind: "service", id: "suppression-reconcile" },
      permissions: ["suppression:reconcile"],
    };

    // 1. Union checkSuppressionScopes with outbound_1to1 and default transactional = bounce/complaint only.
    const domain = `out.mail-${randomUUID().slice(0, 6)}.test`;
    const outSender = (await runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: `out:${domain}`,
        module: "outbound",
        fromAddress: `rep@${domain}`,
        mailLane: "outbound_1to1",
        providerKind: "agentmail",
        transport: "email.outbound",
      },
      ownerPrincipal,
      randomUUID(),
    )) as { id: string };
    await withDnsResolver(passingDns(domain), () =>
      runtime.execute(
        "workspace.email.sender.verifyDns",
        { id: outSender.id },
        ownerPrincipal,
        randomUUID(),
      ),
    );

    await runtime.execute(
      "workspace.suppression.add",
      {
        matchKind: "address",
        target: "outbound-blocked@example.test",
        scope: "outbound",
        reason: "unsubscribe",
      },
      ownerPrincipal,
      randomUUID(),
    );

    // Passing checkSuppressionScopes: ["broadcast"] on outbound_1to1 must STILL block on "outbound".
    const unionBlocked = await dispatchOutboundEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "outbound",
      senderId: outSender.id,
      credentials: { apiKey: "k" },
      dnsResolver: passingDns(domain),
      checkSuppressionScopes: ["broadcast"],
      message: {
        from: `rep@${domain}`,
        to: "outbound-blocked@example.test",
        subject: "Should block on mandatory outbound scope",
        text: "Hello",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `union-out-${randomUUID()}`,
      },
    });
    assert.equal(unionBlocked.status, "blocked");
    if (unionBlocked.status === "blocked") {
      assert.equal(unionBlocked.blockReason, "suppressed");
    }

    // Default transactional 1:1 (support/inbox) allows "outbound" + "unsubscribe" while blocking hard_bounce.
    const txAllowedOutbound = await dispatchOutboundEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "support",
      senderKey: "support:default",
      credentials: { apiKey: "k" },
      message: {
        from: `help@${domain}`,
        to: "outbound-blocked@example.test",
        subject: "Human 1:1 reply",
        text: "Hello",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `tx-allow-${randomUUID()}`,
      },
    });
    assert.equal(txAllowedOutbound.status, "accepted");

    // 2. Malformed barrier fails closed even with previously cleared token;
    //    reconcile keeps barrierCleared=false when OWNEVERYTHING_SEND_BARRIER_TOKEN requires token clear.
    const prevBarrier = process.env["OWNEVERYTHING_SEND_BARRIER"];
    const prevToken = process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
    const legacyToken = `tok_${randomUUID()}`;
    try {
      process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
      process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = legacyToken;
      const reconcileResult = (await runtime.execute(
        "workspace.suppression.reconcile",
        { finalize: true, suppressions: [] },
        servicePrincipal,
        randomUUID(),
      )) as { ok: true; barrierCleared: boolean };
      assert.equal(reconcileResult.barrierCleared, false);
      assert.equal(await isSendBarrierActive(database, organizationId), true);

      await runtime.execute(
        "workspace.email.barrier.clear",
        { token: legacyToken },
        ownerPrincipal,
        randomUUID(),
      );
      assert.equal(await isSendBarrierActive(database, organizationId), false);

      // Even with a previously cleared legacyToken row, malformed env MUST fail closed.
      assert.equal(
        await isSendBarrierActive(database, organizationId, {
          OWNEVERYTHING_SEND_BARRIER: "bogus_malformed_value",
          OWNEVERYTHING_SEND_BARRIER_TOKEN: legacyToken,
        }),
        true,
      );
    } finally {
      if (prevBarrier === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      else process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrier;
      if (prevToken === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
      else process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = prevToken;
      resetBareSendBarrierStateForTest();
    }

    // 3. Bulk payloadFingerprint covers recipient text, html, and message.replyTo.
    const bcastDomain = `news.bcast-${randomUUID().slice(0, 6)}.test`;
    const bcastSender = (await runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: `bcast:${bcastDomain}`,
        module: "broadcasts",
        fromAddress: `news@${bcastDomain}`,
        mailLane: "broadcast_bulk",
        providerKind: "resend",
        transport: "email.bulk",
      },
      ownerPrincipal,
      randomUUID(),
    )) as { id: string };
    await withDnsResolver(passingDns(bcastDomain), () =>
      runtime.execute(
        "workspace.email.sender.verifyDns",
        { id: bcastSender.id },
        ownerPrincipal,
        randomUUID(),
      ),
    );
    const bulkKey = `bulk-fp-${randomUUID()}`;
    const firstBulk = await dispatchBulkEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "broadcasts",
      senderId: bcastSender.id,
      credentials: { apiKey: "k" },
      dnsResolver: passingDns(bcastDomain),
      message: {
        from: `news@${bcastDomain}`,
        replyTo: `reply1@${bcastDomain}`,
        subject: "Newsletter",
        text: "Default body",
        batchIdempotencyKey: bulkKey,
        recipients: [
          {
            to: "reader@recipient.test",
            idempotencyKey: bulkKey,
            text: "Recipient custom text v1",
            html: "<p>v1</p>",
            headers: {
              "List-Unsubscribe": "<https://example.test/unsub>",
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            },
          },
        ],
      },
    });
    assert.equal(firstBulk.results[0]?.outcome.status, "accepted");

    const mismatchBulkText = await dispatchBulkEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "broadcasts",
      senderId: bcastSender.id,
      credentials: { apiKey: "k" },
      dnsResolver: passingDns(bcastDomain),
      message: {
        from: `news@${bcastDomain}`,
        replyTo: `reply1@${bcastDomain}`,
        subject: "Newsletter",
        text: "Default body",
        batchIdempotencyKey: `${bulkKey}-2`,
        recipients: [
          {
            to: "reader@recipient.test",
            idempotencyKey: bulkKey,
            text: "Recipient custom text CHANGED",
            html: "<p>v1</p>",
            headers: {
              "List-Unsubscribe": "<https://example.test/unsub>",
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            },
          },
        ],
      },
    });
    assert.equal(mismatchBulkText.results[0]?.outcome.status, "rejected");
    if (mismatchBulkText.results[0]?.outcome.status === "rejected") {
      assert.equal(mismatchBulkText.results[0].outcome.code, "idempotency_key_conflict");
    }

    const mismatchBulkReplyTo = await dispatchBulkEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "broadcasts",
      senderId: bcastSender.id,
      credentials: { apiKey: "k" },
      dnsResolver: passingDns(bcastDomain),
      message: {
        from: `news@${bcastDomain}`,
        replyTo: `reply2@${bcastDomain}`,
        subject: "Newsletter",
        text: "Default body",
        batchIdempotencyKey: `${bulkKey}-3`,
        recipients: [
          {
            to: "reader@recipient.test",
            idempotencyKey: bulkKey,
            text: "Recipient custom text v1",
            html: "<p>v1</p>",
            headers: {
              "List-Unsubscribe": "<https://example.test/unsub>",
              "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
            },
          },
        ],
      },
    });
    assert.equal(mismatchBulkReplyTo.results[0]?.outcome.status, "rejected");
    if (mismatchBulkReplyTo.results[0]?.outcome.status === "rejected") {
      assert.equal(mismatchBulkReplyTo.results[0].outcome.code, "idempotency_key_conflict");
    }

    // 4. Stronger suppression reason supersedes weaker active row while preserving both sourceEventIds.
    const promoEmail = `promote-${randomUUID().slice(0, 8)}@example.test`;
    const evtUnsub = `evt_unsub_${randomUUID()}`;
    const evtComp = `evt_comp_${randomUUID()}`;
    const unsubCreated = (await runtime.execute(
      "workspace.suppression.add",
      {
        matchKind: "address",
        target: promoEmail,
        scope: "marketing_all",
        reason: "unsubscribe",
        sourceEventId: evtUnsub,
      },
      ownerPrincipal,
      randomUUID(),
    )) as { id: string };
    const txBeforePromote = await dispatchOutboundEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "support",
      senderKey: "support:default",
      credentials: { apiKey: "k" },
      message: {
        from: `help@${domain}`,
        to: promoEmail,
        subject: "Allowed before promote",
        text: "Hello",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `tx-before-promote-${randomUUID()}`,
      },
    });
    assert.equal(txBeforePromote.status, "accepted");

    const promotedRes = await database.transaction((tx) =>
      suppressContactInTx(tx, bus, {
        organizationId,
        matchKind: "address",
        target: promoEmail,
        scope: "marketing_all",
        reason: "complaint",
        sourceEventId: evtComp,
        actor: servicePrincipal.actor,
      }),
    );
    assert.equal(promotedRes.created, true);
    assert.equal(promotedRes.promoted, true);
    assert.notEqual(promotedRes.suppression.id, unsubCreated.id);

    const promoLedgerRows = await database
      .select()
      .from(contactSuppressions)
      .where(
        and(
          eq(contactSuppressions.organizationId, organizationId),
          eq(contactSuppressions.targetNormalized, promoEmail),
        ),
      );
    assert.equal(promoLedgerRows.length, 2);
    const supersededUnsubRow = promoLedgerRows.find((r) => r.id === unsubCreated.id);
    const activeCompRow = promoLedgerRows.find((r) => r.id === promotedRes.suppression.id);
    assert.equal(supersededUnsubRow?.sourceEventId, evtUnsub);
    assert.ok(supersededUnsubRow?.revokedAt);
    assert.equal(supersededUnsubRow?.revokeReason, "superseded_by_higher_severity");
    assert.equal(activeCompRow?.sourceEventId, evtComp);
    assert.equal(activeCompRow?.revokedAt, null);

    const txAfterPromote = await dispatchOutboundEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "support",
      senderKey: "support:default",
      credentials: { apiKey: "k" },
      message: {
        from: `help@${domain}`,
        to: promoEmail,
        subject: "Blocked after complaint promotion",
        text: "Hello",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `tx-after-promote-${randomUUID()}`,
      },
    });
    assert.equal(txAfterPromote.status, "blocked");
    if (txAfterPromote.status === "blocked") {
      assert.equal(txAfterPromote.blockReason, "suppressed");
    }

    // Revoking the active complaint row leaves both sourceEventIds revoked; replaying either never resurrects.
    await runtime.execute(
      "workspace.suppression.revoke",
      { id: activeCompRow!.id, reason: "False-positive feedback loop" },
      ownerPrincipal,
      randomUUID(),
    );
    assert.equal(
      await findActiveSuppression(database, organizationId, promoEmail, ["marketing_all"]),
      null,
    );
    await database.transaction((tx) =>
      suppressContactInTx(tx, bus, {
        organizationId,
        matchKind: "address",
        target: promoEmail,
        scope: "marketing_all",
        reason: "unsubscribe",
        sourceEventId: evtUnsub,
        actor: servicePrincipal.actor,
      }),
    );
    await database.transaction((tx) =>
      suppressContactInTx(tx, bus, {
        organizationId,
        matchKind: "address",
        target: promoEmail,
        scope: "marketing_all",
        reason: "complaint",
        sourceEventId: evtComp,
        actor: servicePrincipal.actor,
      }),
    );
    assert.equal(
      await findActiveSuppression(database, organizationId, promoEmail, ["marketing_all"]),
      null,
    );

    // 4b. Concurrent revoke(unsub) vs complaint(suppressContactInTx) serializes via recipient lock + FOR UPDATE,
    //     so the newly arriving complaint is NEVER wiped out.
    const raceEmail = `race-${randomUUID().slice(0, 8)}@example.test`;
    const raceUnsub = (await runtime.execute(
      "workspace.suppression.add",
      {
        matchKind: "address",
        target: raceEmail,
        scope: "marketing_all",
        reason: "unsubscribe",
        sourceEventId: `evt_race_unsub_${randomUUID()}`,
      },
      ownerPrincipal,
      randomUUID(),
    )) as { id: string };
    await Promise.allSettled([
      runtime.execute(
        "workspace.suppression.revoke",
        { id: raceUnsub.id, reason: "Concurrent owner revoke" },
        ownerPrincipal,
        randomUUID(),
      ),
      database.transaction((tx) =>
        suppressContactInTx(tx, bus, {
          organizationId,
          matchKind: "address",
          target: raceEmail,
          scope: "marketing_all",
          reason: "complaint",
          sourceEventId: `evt_race_comp_${randomUUID()}`,
          actor: servicePrincipal.actor,
        }),
      ),
    ]);
    const postRaceActive = await findActiveSuppression(
      database,
      organizationId,
      raceEmail,
      ["marketing_all"],
    );
    assert.ok(postRaceActive);
    assert.equal(postRaceActive?.reason, "complaint");

    // 5. batchApprove per-savepoint onCommit hooks must NOT fire when a savepoint rolls back.
    let savepointHookCalls = 0;
    actions.register("test-email-ports", {
      name: "test-email-ports.oncommit.savepoint",
      description: "Test per-savepoint onCommit rollback safety",
      permission: "test-email-ports:run",
      mutation: true,
      riskTier: "external_effect",
      input: z.strictObject({ shouldFail: z.boolean() }),
      output: z.strictObject({ ok: z.literal(true) }),
      handler: async (inVal, actCtx) => {
        actCtx.onCommit?.(() => {
          savepointHookCalls += 1;
        });
        if (inVal.shouldFail) {
          throw new ActionError("CONFLICT", "Simulated savepoint failure");
        }
        return { ok: true as const };
      },
    });

    const failApprovalId = randomUUID();
    const passApprovalId = randomUUID();
    await database.insert(workspaceApprovals).values([
      {
        organizationId,
        id: failApprovalId,
        agentId: "agent-savepoint",
        action: "test-email-ports.oncommit.savepoint",
        riskTier: "external_effect",
        input: { shouldFail: true },
        permissions: ["test-email-ports:run"],
        status: "pending",
        idempotencyKey: `sp-fail-${randomUUID()}`,
        fingerprint: "sp-fp-1",
        requesterKind: "agent",
        requesterId: "agent-savepoint",
      },
      {
        organizationId,
        id: passApprovalId,
        agentId: "agent-savepoint",
        action: "test-email-ports.oncommit.savepoint",
        riskTier: "external_effect",
        input: { shouldFail: false },
        permissions: ["test-email-ports:run"],
        status: "pending",
        idempotencyKey: `sp-pass-${randomUUID()}`,
        fingerprint: "sp-fp-2",
        requesterKind: "agent",
        requesterId: "agent-savepoint",
      },
    ]);

    const batchRes = (await runtime.execute(
      "workspace.approval.batchApprove",
      {
        ids: [failApprovalId, passApprovalId],
        expectedVersions: { [failApprovalId]: 1, [passApprovalId]: 1 },
      },
      {
        organizationId,
        actor: { kind: "user", id: ownerId },
        permissions: ["approval:read", "approval:manage", "test-email-ports:run"],
      },
      randomUUID(),
    )) as { approvedCount: number; failedCount: number };
    assert.equal(batchRes.approvedCount, 1);
    assert.equal(batchRes.failedCount, 1);
    assert.equal(savepointHookCalls, 1);

    // 6. Initial sender SELECT transient failure throws PreClaimDispatchError before tx1.
    const rawClient = (
      database as unknown as {
        $client: { unsafe: (...args: unknown[]) => unknown };
      }
    ).$client;
    const origRawUnsafe = rawClient.unsafe.bind(rawClient);
    let failSenderSelect = true;
    rawClient.unsafe = ((...args: unknown[]) => {
      if (failSenderSelect && String(args[0] ?? "").includes("email_senders")) {
        failSenderSelect = false;
        return {
          then: (
            _onFulfilled?: ((v: unknown) => unknown) | null,
            onRejected?: ((r: unknown) => unknown) | null,
          ) =>
            Promise.reject(new Error("Transient sender lookup failure")).then(
              undefined,
              onRejected,
            ),
        };
      }
      return origRawUnsafe(...args);
    }) as typeof rawClient.unsafe;
    try {
      await assert.rejects(
        () =>
          dispatchOutboundEmail({
            db: database,
            bus,
            ports,
            organizationId,
            sourceModule: "outbound",
            senderId: outSender.id,
            credentials: { apiKey: "k" },
            dnsResolver: passingDns(domain),
            message: {
              from: `rep@${domain}`,
              to: "lead@example.test",
              subject: "Should fail as PreClaimDispatchError",
              text: "Hello",
              inReplyTo: null,
              references: [],
              replyToProviderMessageId: null,
              idempotencyKey: `preclaim-sender-${randomUUID()}`,
            },
          }),
        (err: unknown) => err instanceof PreClaimDispatchError,
      );
    } finally {
      rawClient.unsafe = origRawUnsafe;
    }

    // 7. EmailDispatchPort.dispatchTransactional maps Tx 2 exceptions after provider submission to "uncertain", never "deferred".
    const tx2CaptureSender = (await runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: `capture-tx2-${randomUUID().slice(0, 6)}`,
        module: "capture",
        fromAddress: `capture-tx2-${randomUUID().slice(0, 6)}@${domain}`,
        mailLane: "transactional",
        providerKind: "agentmail",
        transport: "email.outbound",
      },
      ownerPrincipal,
      randomUUID(),
    )) as { fromAddress: string };
    const dispatchPort = ports.get(EmailDispatchPort);
    assert.ok(dispatchPort);
    const tx2Client = (
      database as unknown as {
        $client: {
          begin: (
            optionsOrFn: unknown,
            maybeFn?: (txSql: unknown) => Promise<unknown>,
          ) => Promise<unknown>;
        };
      }
    ).$client;
    const origBegin = tx2Client.begin.bind(tx2Client);
    let txCount = 0;
    tx2Client.begin = ((
      optionsOrFn: unknown,
      maybeFn?: (txSql: unknown) => Promise<unknown>,
    ) => {
      txCount += 1;
      if (txCount === 2) {
        return Promise.reject(new Error("Simulated Tx 2 commit failure"));
      }
      return typeof optionsOrFn === "function"
        ? origBegin(optionsOrFn)
        : origBegin(optionsOrFn, maybeFn);
    }) as typeof tx2Client.begin;
    try {
      const tx2Outcome = await dispatchPort.dispatchTransactional(database, {
        organizationId,
        senderAddress: tx2CaptureSender.fromAddress,
        to: "tx2-err@example.test",
        subject: "Tx 2 failure test",
        text: "Confirming link",
        idempotencyKey: `tx2-err-${randomUUID()}`,
      });
      assert.equal(tx2Outcome.status, "uncertain");
      assert.equal(tx2Outcome.code, "dispatch_error");
    } finally {
      tx2Client.begin = origBegin;
    }

    // 8. Unregistered "capture" and "billing" dispatches fail closed with sender_not_configured (legacy fallback restricted to support/inbox).
    const unregCapturePortOutcome = await dispatchPort.dispatchTransactional(
      database,
      {
        organizationId,
        senderAddress: `unreg-capture@${domain}`,
        to: "lead@example.test",
        subject: "Confirm",
        text: "Confirm link",
        idempotencyKey: `unreg-capture-port-${randomUUID()}`,
      },
    );
    assert.equal(unregCapturePortOutcome.status, "rejected");
    assert.equal(unregCapturePortOutcome.code, "sender_not_configured");

    const unregCaptureDirect = await dispatchOutboundEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "capture",
      mailLaneHint: "transactional",
      credentials: { apiKey: "k" },
      message: {
        from: `unreg-capture@${domain}`,
        to: "lead@example.test",
        subject: "Confirm direct",
        text: "Confirm link",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `unreg-capture-direct-${randomUUID()}`,
      },
    });
    assert.equal(unregCaptureDirect.status, "blocked");
    assert.equal(unregCaptureDirect.blockReason, "sender_not_configured");

    const unregBillingDirect = await dispatchOutboundEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "billing",
      mailLaneHint: "transactional",
      credentials: { apiKey: "k" },
      message: {
        from: `unreg-billing@${domain}`,
        to: "buyer@example.test",
        subject: "Invoice 1",
        text: "Please pay",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `unreg-billing-direct-${randomUUID()}`,
      },
    });
    assert.equal(unregBillingDirect.status, "blocked");
    assert.equal(unregBillingDirect.blockReason, "sender_not_configured");

    // 9. Replaying an already-revoked sourceEventId via workspace.suppression.reconcile does NOT resurrect suppression.
    const revokedReplayEmail = `revoked-replay-${randomUUID().slice(0, 8)}@example.test`;
    const revokedSourceEventId = `evt-revoked-${randomUUID()}`;
    const addedSupp = (await runtime.execute(
      "workspace.suppression.add",
      {
        matchKind: "address",
        target: revokedReplayEmail,
        scope: "marketing_all",
        reason: "complaint",
        sourceEventId: revokedSourceEventId,
      },
      ownerPrincipal,
      randomUUID(),
    )) as { id: string };
    await runtime.execute(
      "workspace.suppression.revoke",
      { id: addedSupp.id, reason: "Customer opted back in" },
      ownerPrincipal,
      randomUUID(),
    );

    const reconcilePrincipal: Principal = {
      organizationId,
      actor: { kind: "service", id: SUPPRESSION_RECONCILE },
      permissions: ["suppression:reconcile"],
    };
    await runtime.execute(
      "workspace.suppression.reconcile",
      {
        finalize: false,
        suppressions: [
          {
            channel: "email",
            matchKind: "address",
            targetNormalized: revokedReplayEmail,
            scope: "marketing_all",
            reason: "complaint",
            sourceEventId: revokedSourceEventId,
            createdAt: new Date().toISOString(),
          },
        ],
      },
      reconcilePrincipal,
      randomUUID(),
    );

    const [replayedRow] = await database
      .select({ revokedAt: workspaceReplayedSuppressions.revokedAt })
      .from(workspaceReplayedSuppressions)
      .where(
        and(
          eq(workspaceReplayedSuppressions.organizationId, organizationId),
          eq(workspaceReplayedSuppressions.sourceEventId, revokedSourceEventId),
        ),
      );
    assert.ok(replayedRow?.revokedAt instanceof Date);

    assert.equal(
      await findActiveSuppression(database, organizationId, revokedReplayEmail, {
        scopes: ["marketing_all", "outbound", "broadcast"],
      }),
      null,
    );
    const checkAfterReconcile = (await runtime.execute(
      "workspace.suppression.check",
      {
        email: revokedReplayEmail,
        scopes: ["marketing_all", "outbound", "broadcast"],
      },
      ownerPrincipal,
    )) as { suppressed: boolean };
    assert.equal(checkAfterReconcile.suppressed, false);

    // Replaying a second time remains non-resurrected and outbound send succeeds.
    await runtime.execute(
      "workspace.suppression.reconcile",
      {
        finalize: false,
        suppressions: [
          {
            channel: "email",
            matchKind: "address",
            targetNormalized: revokedReplayEmail,
            scope: "marketing_all",
            reason: "complaint",
            sourceEventId: revokedSourceEventId,
            createdAt: new Date().toISOString(),
          },
        ],
      },
      reconcilePrincipal,
      randomUUID(),
    );
    const txSender = (await runtime.execute(
      "workspace.email.sender.register",
      {
        senderKey: `tx-revoked-replay-${randomUUID().slice(0, 6)}`,
        module: "support",
        fromAddress: `support-${randomUUID().slice(0, 6)}@${domain}`,
        mailLane: "transactional",
        providerKind: "agentmail",
        transport: "email.outbound",
      },
      ownerPrincipal,
      randomUUID(),
    )) as { id: string; fromAddress: string };
    const sendAfterRevokedReconcile = await dispatchOutboundEmail({
      db: database,
      bus,
      ports,
      organizationId,
      sourceModule: "support",
      senderId: txSender.id,
      credentials: { apiKey: "k" },
      message: {
        from: txSender.fromAddress,
        to: revokedReplayEmail,
        subject: "Still un-suppressed",
        text: "Welcome back",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `revoked-replay-send-${randomUUID()}`,
      },
    });
    assert.equal(sendAfterRevokedReconcile.status, "accepted");
  },
);

test(
  "PROD-26: dedicated secondary outreach root domains on outbound_1to1 honor primary/transactional isolation and AgentMail DNS",
  { skip: !DATABASE_URL },
  async () => {
    const database = db!;
    const { bus, ports, runtime } = buildCoreHarness(database);
    const { organizationId, ownerId } = await seedOrgAndUsers(database);

    const ownerPrincipal: Principal = {
      organizationId,
      actor: { kind: "user", id: ownerId },
      permissions: ["email:read", "email:manage"],
    };
    const execMut = (actionName: string, input: unknown) =>
      runtime.execute(actionName, input, ownerPrincipal, randomUUID());

    const prevPublicUrl = process.env["OWNEVERYTHING_PUBLIC_URL"];
    const prevRootDomains = process.env["OWNEVERYTHING_ROOT_DOMAINS"];
    process.env["OWNEVERYTHING_PUBLIC_URL"] = "https://app.primarybrand.test";
    process.env["OWNEVERYTHING_ROOT_DOMAINS"] = "configured-primary.test";
    try {
      // 0. Seed legacy enabled Support app inbox on legacy-support.test.
      await database
        .insert(workspaceApps)
        .values({
          organizationId,
          appId: "support",
          enabled: true,
          configJson: { emailInbox: "support@legacy-support.test" },
          secretKeys: [],
          version: 1,
        })
        .onConflictDoNothing();

      // 1. Register a transactional sender on txbrand.test subdomain.
      await execMut("workspace.email.sender.register", {
        senderKey: `tx:${randomUUID().slice(0, 6)}`,
        module: "support",
        fromAddress: "support@mail.txbrand.test",
        mailLane: "transactional",
        providerKind: "agentmail",
        transport: "email.outbound",
      });

      // 2. Reject root domain on outbound_1to1 when dedicatedSecondaryDomain is omitted/false,
      //    including multi-label PSL public suffixes like com.my.
      for (const addr of ["jack@trybrand.test", "jack@brand.com.my"]) {
        await assert.rejects(
          execMut("workspace.email.sender.register", {
            senderKey: `out-root-noflag-${randomUUID().slice(0, 6)}`,
            module: "outbound",
            fromAddress: addr,
            mailLane: "outbound_1to1",
            providerKind: "agentmail",
            transport: "email.outbound",
          }),
          (err: unknown) =>
            err instanceof ActionError &&
            err.code === "INVALID_INPUT" &&
            /root\/apex domain/.test(err.message),
        );
      }

      // 3. Reject broadcast_bulk on brand.com.my and with dedicatedSecondaryDomain: true.
      await assert.rejects(
        execMut("workspace.email.sender.register", {
          senderKey: `bulk-psl-${randomUUID().slice(0, 6)}`,
          module: "broadcasts",
          fromAddress: "news@brand.com.my",
          mailLane: "broadcast_bulk",
          providerKind: "resend",
          transport: "email.bulk",
        }),
        (err: unknown) =>
          err instanceof ActionError && err.code === "INVALID_INPUT",
      );
      await assert.rejects(
        execMut("workspace.email.sender.register", {
          senderKey: `bulk-sec-${randomUUID().slice(0, 6)}`,
          module: "broadcasts",
          fromAddress: "news@trybrand.test",
          mailLane: "broadcast_bulk",
          providerKind: "resend",
          transport: "email.bulk",
          dedicatedSecondaryDomain: true,
        }),
        (err: unknown) =>
          err instanceof ActionError && err.code === "INVALID_INPUT",
      );

      // 3b. Reject dedicatedSecondaryDomain: true on ordinary subdomains (even if caller asserts isRootDomain: true).
      for (const extra of [{}, { isRootDomain: true }] as const) {
        await assert.rejects(
          execMut("workspace.email.sender.register", {
            senderKey: `out-sub-sec-${randomUUID().slice(0, 6)}`,
            module: "outbound",
            fromAddress: "jack@out.trybrand.test",
            mailLane: "outbound_1to1",
            providerKind: "agentmail",
            transport: "email.outbound",
            dedicatedSecondaryDomain: true,
            ...extra,
          }),
          (err: unknown) =>
            err instanceof ActionError && err.code === "INVALID_INPUT",
        );
      }

      // 4. Reject dedicatedSecondaryDomain matching OWNEVERYTHING_PUBLIC_URL,
      //    OWNEVERYTHING_ROOT_DOMAINS, malformed public URL, or legacy Support inbox.
      await assert.rejects(
        execMut("workspace.email.sender.register", {
          senderKey: `out-primary-${randomUUID().slice(0, 6)}`,
          module: "outbound",
          fromAddress: "jack@primarybrand.test",
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: "email.outbound",
          dedicatedSecondaryDomain: true,
        }),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "INVALID_INPUT" &&
          /workspace primary domain/i.test(err.message),
      );
      await assert.rejects(
        execMut("workspace.email.sender.register", {
          senderKey: `out-configured-root-${randomUUID().slice(0, 6)}`,
          module: "outbound",
          fromAddress: "jack@configured-primary.test",
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: "email.outbound",
          dedicatedSecondaryDomain: true,
        }),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "INVALID_INPUT" &&
          /configured workspace root domain/i.test(err.message),
      );
      await assert.rejects(
        execMut("workspace.email.sender.register", {
          senderKey: `out-legacy-support-${randomUUID().slice(0, 6)}`,
          module: "outbound",
          fromAddress: "jack@legacy-support.test",
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: "email.outbound",
          dedicatedSecondaryDomain: true,
        }),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "INVALID_INPUT" &&
          /Support inbox/i.test(err.message),
      );
      process.env["OWNEVERYTHING_PUBLIC_URL"] = "not-a-valid-url";
      await assert.rejects(
        execMut("workspace.email.sender.register", {
          senderKey: `out-malformed-url-${randomUUID().slice(0, 6)}`,
          module: "outbound",
          fromAddress: "jack@trybrand.test",
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: "email.outbound",
          dedicatedSecondaryDomain: true,
        }),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "INVALID_INPUT" &&
          /malformed/i.test(err.message),
      );
      process.env["OWNEVERYTHING_PUBLIC_URL"] = "https://app.primarybrand.test";

      // 5. Reject dedicatedSecondaryDomain matching a transactional sender's org domain.
      await assert.rejects(
        execMut("workspace.email.sender.register", {
          senderKey: `out-tx-overlap-${randomUUID().slice(0, 6)}`,
          module: "outbound",
          fromAddress: "jack@txbrand.test",
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: "email.outbound",
          dedicatedSecondaryDomain: true,
        }),
        (err: unknown) =>
          err instanceof ActionError &&
          err.code === "INVALID_INPUT" &&
          /transactional sender/i.test(err.message),
      );

      // 5b. Concurrent transactional + dedicated secondary outreach registrations on the
      //     same org domain serialize on the org-domain advisory lock: exactly one commits.
      const raceDomain = `race-${randomUUID().slice(0, 6)}.test`;
      const [raceOut, raceTx] = await Promise.allSettled([
        execMut("workspace.email.sender.register", {
          senderKey: `race-out-${randomUUID().slice(0, 6)}`,
          module: "outbound",
          fromAddress: `jack@${raceDomain}`,
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: "email.outbound",
          dedicatedSecondaryDomain: true,
        }),
        execMut("workspace.email.sender.register", {
          senderKey: `race-tx-${randomUUID().slice(0, 6)}`,
          module: "support",
          fromAddress: `help@mail.${raceDomain}`,
          mailLane: "transactional",
          providerKind: "agentmail",
          transport: "email.outbound",
        }),
      ]);
      const fulfilled = [raceOut, raceTx].filter((r) => r.status === "fulfilled");
      const rejected = [raceOut, raceTx].filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 1);
      assert.equal(rejected.length, 1);
      assert.ok(
        rejected[0]!.status === "rejected" &&
          rejected[0]!.reason instanceof ActionError &&
          rejected[0]!.reason.code === "INVALID_INPUT",
      );

      // 6. Accept dedicated secondary outreach root domain on outbound_1to1.
      const secondaryDomain = "trybrand.test";
      const created = (await execMut("workspace.email.sender.register", {
        senderKey: `out-secondary-${randomUUID().slice(0, 6)}`,
        module: "outbound",
        fromAddress: `jack@${secondaryDomain}`,
        mailLane: "outbound_1to1",
        providerKind: "agentmail",
        transport: "email.outbound",
        dedicatedSecondaryDomain: true,
      })) as {
        id: string;
        version: number;
        status: string;
        isRootDomain: boolean;
        dedicatedSecondaryDomain: boolean;
        fromAddress: string;
      };
      assert.equal(created.isRootDomain, true);
      assert.equal(created.dedicatedSecondaryDomain, true);
      assert.equal(created.status, "pending_dns");

      // 7. Reject registering a transactional sender on the same org domain afterward.
      await assert.rejects(
        execMut("workspace.email.sender.register", {
          senderKey: `tx-conflict-${randomUUID().slice(0, 6)}`,
          module: "support",
          fromAddress: `help@mail.${secondaryDomain}`,
          mailLane: "transactional",
          providerKind: "agentmail",
          transport: "email.outbound",
        }),
        (err: unknown) =>
          err instanceof ActionError && err.code === "INVALID_INPUT",
      );

      // 8. Verify DNS using AgentMail exact DNS layout (mail.<domain> SPF + MX, agentmail._domainkey, _dmarc, apex MX).
      const agentMailDns = {
        async resolveTxt(host: string) {
          if (host === secondaryDomain) {
            throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
          }
          if (host === `mail.${secondaryDomain}`) {
            return [["v=spf1 include:amazonses.com -all"]];
          }
          if (host === `agentmail._domainkey.${secondaryDomain}`) {
            return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
          }
          if (host === `_dmarc.${secondaryDomain}`) {
            return [["v=DMARC1; p=none;"]];
          }
          throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        },
        async resolveMx(host: string) {
          if (host === secondaryDomain) {
            return [
              { exchange: "inbound-smtp.us-east-1.amazonaws.com", priority: 10 },
            ];
          }
          if (host === `mail.${secondaryDomain}`) {
            return [
              { exchange: "feedback-smtp.us-east-1.amazonses.com", priority: 10 },
            ];
          }
          if (host === "buyer.test") {
            return [{ exchange: "mx.buyer.test", priority: 10 }];
          }
          return [];
        },
      };

      const verified = (await withDnsResolver(agentMailDns, () =>
        execMut("workspace.email.sender.verifyDns", {
          id: created.id,
          expectedVersion: created.version,
        }),
      )) as { id: string; status: string; dnsStatus: { ok: boolean } | null };
      assert.equal(verified.status, "active");
      assert.equal(verified.dnsStatus?.ok, true);

      // 9. Dispatch succeeds through chokepoint on the verified dedicated secondary root domain.
      const accepted = await dispatchOutboundEmail({
        db: database,
        bus,
        ports,
        organizationId,
        sourceModule: "outbound",
        senderId: created.id,
        mailLaneHint: "outbound_1to1",
        credentials: { apiKey: "am_live_key" },
        dnsResolver: agentMailDns,
        message: {
          from: created.fromAddress,
          to: "prospect@buyer.test",
          subject: "Quick question",
          text: "Plain text outreach from dedicated secondary root domain.",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `sec-root-ok-${randomUUID()}`,
        },
      });
      assert.equal(accepted.status, "accepted");

      // 10. Defense-in-depth: chokepoint blocks with root_domain_forbidden if public URL
      //     or OWNEVERYTHING_ROOT_DOMAINS later conflicts.
      const blockedConflict = await dispatchOutboundEmail({
        db: database,
        bus,
        ports,
        organizationId,
        sourceModule: "outbound",
        senderId: created.id,
        mailLaneHint: "outbound_1to1",
        credentials: { apiKey: "am_live_key" },
        dnsResolver: agentMailDns,
        env: { OWNEVERYTHING_PUBLIC_URL: `https://app.${secondaryDomain}` },
        message: {
          from: created.fromAddress,
          to: "prospect2@buyer.test",
          subject: "Should block on conflict",
          text: "Plain text.",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `sec-root-conflict-${randomUUID()}`,
        },
      });
      assert.equal(blockedConflict.status, "blocked");
      assert.equal(blockedConflict.blockReason, "root_domain_forbidden");

      const blockedConfiguredRoot = await dispatchOutboundEmail({
        db: database,
        bus,
        ports,
        organizationId,
        sourceModule: "outbound",
        senderId: created.id,
        mailLaneHint: "outbound_1to1",
        credentials: { apiKey: "am_live_key" },
        dnsResolver: agentMailDns,
        env: { OWNEVERYTHING_ROOT_DOMAINS: secondaryDomain },
        message: {
          from: created.fromAddress,
          to: "prospect3@buyer.test",
          subject: "Should block on configured root",
          text: "Plain text.",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `sec-root-cfg-conflict-${randomUUID()}`,
        },
      });
      assert.equal(blockedConfiguredRoot.status, "blocked");
      assert.equal(blockedConfiguredRoot.blockReason, "root_domain_forbidden");

      // 11. Legacy Inbox transactional dispatch without senderId must block if its
      //     fromAddress shares an organizational domain with a dedicated secondary outreach root.
      const blockedLegacyInbox = await dispatchOutboundEmail({
        db: database,
        bus,
        ports,
        organizationId,
        sourceModule: "inbox",
        credentials: { apiKey: "am_live_key" },
        dnsResolver: agentMailDns,
        message: {
          from: `reply@${secondaryDomain}`,
          to: "customer@buyer.test",
          subject: "Legacy inbox on secondary domain",
          text: "Should block.",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `sec-root-legacy-inbox-${randomUUID()}`,
        },
      });
      assert.equal(blockedLegacyInbox.status, "blocked");
      assert.equal(blockedLegacyInbox.blockReason, "root_domain_forbidden");
    } finally {
      if (prevPublicUrl === undefined) {
        delete process.env["OWNEVERYTHING_PUBLIC_URL"];
      } else {
        process.env["OWNEVERYTHING_PUBLIC_URL"] = prevPublicUrl;
      }
      if (prevRootDomains === undefined) {
        delete process.env["OWNEVERYTHING_ROOT_DOMAINS"];
      } else {
        process.env["OWNEVERYTHING_ROOT_DOMAINS"] = prevRootDomains;
      }
    }
  },
);
