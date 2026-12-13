import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  APP_CATALOG,
  BatchApproveWorkspaceApprovalsResult,
  CompanyRecord,
  ContactRecord,
  CrmEnrichmentJob,
  CrmEnrichmentPort,
  CrmList,
  EmailOutboundPort,
  EmailSender,
  OutboundDelivery,
  OutboundDomainHealth,
  OutboundEnrollment,
  OutboundMailboxView,
  OutboundReplyEvent,
  OutboundSequence,
  PLUGIN_API_VERSION,
  PrepareSequenceBatchResult,
  RecordDeliveryFeedbackResult,
  WorkspaceApproval,
  type EmailOutbound,
  type EmailTransportKind,
} from "@owneverything/contracts";
import {
  clearRecipientMxCache,
  coreSchema,
  dispatchOutboundEmail,
  emailDispatches,
  emailSenders,
  findActiveSuppression,
  resetSendBarrierCacheForTests,
  runWorkerLoopsOnce,
  signStandardWebhook,
  withDnsResolver,
  workspaceApprovals,
  type DnsResolver,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { corePlugins, createPlatform as createHostPlatform } from "@owneverything/host/server";
import {
  createCrmServerPlugin,
  createMultiCrmEnrichmentAdapter,
} from "@owneverything/mod-crm/server";
import {
  outboundDeliveries,
  outboundDomainHealth,
  outboundDomainQuotas,
  outboundEnrollments,
} from "@owneverything/mod-outbound/schema";
import {
  createOutboundServerPlugin,
  nextOutboundWakeAt,
  runOutboundSequenceOnce,
} from "@owneverything/mod-outbound/server";
import {
  call,
  composePlatform,
  createMember,
  createTestPlatform,
  drainEvents,
  enableApps,
  expectActionError,
  SERVICE_ONLY_PERMISSIONS,
  servicePrincipal,
  skipWithoutDatabase,
  type Platform,
} from "@owneverything/testing";
import { createDefaultPlugins, defaultPlugins } from "./platform.ts";
import { createOutboundEmailWebhookHandler } from "./outbound.ts";
import { rolePermissions } from "./role-permissions.ts";
import { Route as OutboundWebhookRoute } from "../routes/webhooks.email.outbound.ts";

const { skip } = skipWithoutDatabase();

function createMockDnsResolver(blockedMxDomains = new Set<string>()): {
  resolver: DnsResolver;
  mxLookups: string[];
  failPreflightDomains: Set<string>;
} {
  const mxLookups: string[] = [];
  const failPreflightDomains = new Set<string>();
  const resolver: DnsResolver = {
    async resolveTxt(hostname) {
      const bare = hostname
        .replace(/^_dmarc\./, "")
        .replace(/^[^.]+\._domainkey\./, "")
        .toLowerCase();
      if (failPreflightDomains.has(bare)) {
        return [];
      }
      if (hostname.startsWith("_dmarc.")) return [["v=DMARC1; p=quarantine"]];
      if (hostname.includes("._domainkey.")) return [["v=DKIM1; k=rsa; p=ABC"]];
      return [["v=spf1 include:agentmail.to ~all"]];
    },
    async resolveMx(hostname) {
      mxLookups.push(hostname.toLowerCase());
      if (failPreflightDomains.has(hostname.toLowerCase()) || blockedMxDomains.has(hostname.toLowerCase())) {
        return [];
      }
      return [{ exchange: `mx.${hostname}`, priority: 10 }];
    },
  };
  return { resolver, mxLookups, failPreflightDomains };
}

async function startMockAgentMailServer(): Promise<{
  baseUrl: string;
  requests: Array<{ path: string; body: Record<string, unknown> }>;
  close: () => Promise<void>;
}> {
  const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
      requests.push({ path: req.url ?? "", body: parsed });
      const msgId = `<am-${randomUUID()}@out1.acme.test>`;
      const thrId = `thr-${randomUUID()}`;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ message_id: msgId, thread_id: thrId }));
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections?.();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

async function registerVerifiedMailbox(
  platform: Platform,
  owner: Principal,
  resolver: DnsResolver,
  options: {
    senderKey: string;
    fromAddress: string;
    label: string;
    minSpacingSeconds?: number;
  },
) {
  const ownerCall = call(platform, owner);
  const sender = EmailSender.parse(
    await ownerCall("workspace.email.sender.register", {
      senderKey: options.senderKey,
      module: "outbound",
      fromAddress: options.fromAddress,
      mailLane: "outbound_1to1",
      providerKind: "agentmail",
      transport: ("email" + ".outbound") as EmailTransportKind,
    }),
  );
  const verified = EmailSender.parse(
    await withDnsResolver(resolver, () =>
      ownerCall("workspace.email.sender.verifyDns", {
        id: sender.id,
        expectedVersion: sender.version,
      }),
    ),
  );
  assert.equal(verified.status, "active");
  const mailbox = OutboundMailboxView.parse(
    await ownerCall("outbound.mailbox.register", {
      emailSenderId: verified.id,
      label: options.label,
      providerKind: "agentmail",
      fromAddress: options.fromAddress,
      apiKey: "am_live_gate_secret",
      minSpacingSeconds: options.minSpacingSeconds ?? 180,
      enabled: true,
    }),
  );
  return { sender: verified, mailbox };
}

test("GROW-6 Gate 1: defaultPlugins composition, RBAC, catalog defaults, and action approval guardrails", async () => {
  const outboundCatalog = APP_CATALOG.find((a) => a.id === "outbound");
  assert.ok(outboundCatalog, "outbound must be in APP_CATALOG");
  assert.equal(outboundCatalog.defaultEnabled, false);
  assert.equal(outboundCatalog.starter, false);
  const templateToggle = outboundCatalog.fields.find(
    (f) => f.key === "allowTemplateApprovedSequences",
  );
  assert.ok(templateToggle);
  assert.notEqual(templateToggle.safeDefault, true);

  assert.ok(rolePermissions.owner.includes("outbound:read"));
  assert.ok(rolePermissions.owner.includes("outbound:write"));
  assert.ok(rolePermissions.owner.includes("outbound:send"));
  assert.ok(rolePermissions.owner.includes("outbound:manage"));
  assert.ok(rolePermissions.editor.includes("outbound:read"));
  assert.ok(rolePermissions.editor.includes("outbound:write"));
  assert.ok(rolePermissions.editor.includes("outbound:send"));
  assert.equal(rolePermissions.editor.includes("outbound:manage"), false);
  assert.ok(rolePermissions.viewer.includes("outbound:read"));
  assert.equal(rolePermissions.viewer.includes("outbound:write"), false);
  assert.equal(rolePermissions.viewer.includes("outbound:send"), false);

  for (const role of ["owner", "editor", "viewer"] as const) {
    assert.equal(rolePermissions[role].includes("outbound:run"), false);
  }
  assert.ok(SERVICE_ONLY_PERMISSIONS.includes("outbound:run"));

  const composed = composePlatform(defaultPlugins);
  try {
    const byName = new Map(composed.actions.describe().map((a) => [a.name, a]));
    assert.equal(composed.actions.get("outbound.step.send").externalSend, true);
    for (const guarded of [
      "outbound.sequence.create",
      "outbound.sequence.update",
      "outbound.sequence.setStatus",
      "outbound.sequence.step.upsert",
      "outbound.sequence.approveTemplate",
    ]) {
      assert.equal(
        byName.get(guarded)?.agentInvocable,
        false,
        `${guarded} must keep agentInvocable: false`,
      );
    }
  } finally {
    await composed.close();
  }
});

test(
  "GROW-6 Gate 2: full createDefaultPlugins e2e — DNS/MX preflight, root/bulk/pixel rejection, paginated CRM targeting, sticky pool, full-body batch approvals, and send barrier",
  { skip },
  async () => {
    const agentMailServer = await startMockAgentMailServer();
    const blockedMx = new Set<string>(["nomx.invalid"]);
    const { resolver, failPreflightDomains } = createMockDnsResolver(blockedMx);
    const encryptionKey = randomBytes(32).toString("base64");
    const plugins = createDefaultPlugins({
      ...process.env,
      OWNEVERYTHING_OUTBOUND_ENCRYPTION_KEY: encryptionKey,
      OWNEVERYTHING_AGENTMAIL_API_URL: agentMailServer.baseUrl,
    });
    const { platform, organizationId, close } = await createTestPlatform({
      plugins,
      enableApps: ["crm", "outbound"],
    });

    try {
      clearRecipientMxCache();
      resetSendBarrierCacheForTests();
      const owner = (await createMember(platform, organizationId, "owner", { rolePermissions })).principal;
      const editor = (await createMember(platform, organizationId, "editor", { rolePermissions })).principal;
      const ownerCall = call(platform, owner);
      const editorCall = call(platform, editor);

      // 1. Reject root-domain sender & bulk provider for outbound_1to1 mailbox pool
      await expectActionError(
        ownerCall("workspace.email.sender.register", {
          senderKey: "root-outbound",
          module: "outbound",
          fromAddress: "root@acme.test",
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: ("email" + ".outbound") as EmailTransportKind,
        }),
        "INVALID_INPUT",
        /root\/apex domain/,
      );
      const rootSender = EmailSender.parse(
        await ownerCall("workspace.email.sender.register", {
          senderKey: "root-tx",
          module: "support",
          fromAddress: "root@acme.test",
          mailLane: "transactional",
          providerKind: "agentmail",
          transport: ("email" + ".outbound") as EmailTransportKind,
        }),
      );
      assert.equal(rootSender.isRootDomain, true);
      await expectActionError(
        ownerCall("outbound.mailbox.register", {
          emailSenderId: rootSender.id,
          label: "Root Disallowed",
          providerKind: "agentmail",
          fromAddress: "root@acme.test",
        }),
        "INVALID_INPUT",
      );

      // Direct dispatchOutboundEmail on root domain, HTML cold outbound, and tracking pixels/click wrappers must block in core chokepoint
      const { mailbox: boxA, sender: senderA } = await registerVerifiedMailbox(
        platform,
        owner,
        resolver,
        {
          senderKey: "gate-out-a",
          fromAddress: "alex@out1.acme.test",
          label: "Alex Out1",
          minSpacingSeconds: 10,
        },
      );
      const { mailbox: boxB } = await registerVerifiedMailbox(
        platform,
        owner,
        resolver,
        {
          senderKey: "gate-out-b",
          fromAddress: "alex@out2.acme.test",
          label: "Alex Out2",
          minSpacingSeconds: 10,
        },
      );

      // Verify pre-flight DNS failure keeps unverified sender pending_dns
      failPreflightDomains.add("nodns.acme.test");
      const badDnsSender = EmailSender.parse(
        await ownerCall("workspace.email.sender.register", {
          senderKey: "gate-bad-dns",
          module: "outbound",
          fromAddress: "alex@nodns.acme.test",
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: ("email" + ".outbound") as EmailTransportKind,
        }),
      );
      const badDnsResult = EmailSender.parse(
        await withDnsResolver(resolver, () =>
          ownerCall("workspace.email.sender.verifyDns", {
            id: badDnsSender.id,
            expectedVersion: badDnsSender.version,
          }),
        ),
      );
      assert.equal(badDnsResult.status, "pending_dns");

      // Direct chokepoint rejection checks: HTML + tracking pixel + click wrapper + root domain
      const htmlBlocked = await withDnsResolver(resolver, () =>
        dispatchOutboundEmail({
          db: platform.db,
          bus: platform.events,
          ports: platform.ports,
          organizationId,
          sourceModule: "outbound",
          senderId: senderA.id,
          credentials: { apiKey: "am_live_gate_secret" },
          mailLaneHint: "outbound_1to1",
          isColdOutbound: true,
          dnsResolver: resolver,
          message: {
            from: senderA.fromAddress,
            to: "lead@target.test",
            subject: "HTML Blocked",
            text: "Plain fallback",
            html: "<p>Cold HTML</p>",
            inReplyTo: null,
            references: [],
            replyToProviderMessageId: null,
            idempotencyKey: `gate-html-${randomUUID()}`,
          },
        }),
      );
      assert.equal(htmlBlocked.status, "blocked");
      assert.equal(htmlBlocked.blockReason, "cold_outbound_html_forbidden");

      const pixelBlocked = await withDnsResolver(resolver, () =>
        dispatchOutboundEmail({
          db: platform.db,
          bus: platform.events,
          ports: platform.ports,
          organizationId,
          sourceModule: "outbound",
          senderId: senderA.id,
          credentials: { apiKey: "am_live_gate_secret" },
          mailLaneHint: "outbound_1to1",
          isColdOutbound: false,
          dnsResolver: resolver,
          message: {
            from: senderA.fromAddress,
            to: "lead@target.test",
            subject: "Pixel Blocked",
            text: "Plain",
            html: '<img src="https://tracker.test/p.gif" width="1" height="1" />',
            inReplyTo: null,
            references: [],
            replyToProviderMessageId: null,
            idempotencyKey: `gate-pixel-${randomUUID()}`,
          },
        }),
      );
      assert.equal(pixelBlocked.status, "blocked");
      assert.equal(pixelBlocked.blockReason, "tracking_forbidden");

      const clickBlocked = await withDnsResolver(resolver, () =>
        dispatchOutboundEmail({
          db: platform.db,
          bus: platform.events,
          ports: platform.ports,
          organizationId,
          sourceModule: "outbound",
          senderId: senderA.id,
          credentials: { apiKey: "am_live_gate_secret" },
          mailLaneHint: "outbound_1to1",
          isColdOutbound: false,
          dnsResolver: resolver,
          message: {
            from: senderA.fromAddress,
            to: "lead@target.test",
            subject: "Click Wrapper Blocked",
            text: "Visit https://track.test/track/click?url=https%3A%2F%2Ftarget.test",
            inReplyTo: null,
            references: [],
            replyToProviderMessageId: null,
            idempotencyKey: `gate-click-${randomUUID()}`,
          },
        }),
      );
      assert.equal(clickBlocked.status, "blocked");
      assert.equal(clickBlocked.blockReason, "tracking_forbidden");

      const rootBlocked = await withDnsResolver(resolver, () =>
        dispatchOutboundEmail({
          db: platform.db,
          bus: platform.events,
          ports: platform.ports,
          organizationId,
          sourceModule: "outbound",
          senderId: rootSender.id,
          credentials: { apiKey: "am_live_gate_secret" },
          mailLaneHint: "outbound_1to1",
          isColdOutbound: true,
          dnsResolver: resolver,
          message: {
            from: rootSender.fromAddress,
            to: "lead@target.test",
            subject: "Root Blocked",
            text: "Plain",
            inReplyTo: null,
            references: [],
            replyToProviderMessageId: null,
            idempotencyKey: `gate-root-${randomUUID()}`,
          },
        }),
      );
      assert.equal(rootBlocked.status, "blocked");
      assert.equal(rootBlocked.blockReason, "lane_policy_violation");

      // 2. template_approved is OFF by default
      await expectActionError(
        editorCall("outbound.sequence.create", {
          name: "Default Rejected Template",
          senderMailboxIds: [boxA.id],
          approvalMode: "template_approved",
        }),
        "FORBIDDEN",
      );

      // 3. Create 2-step sequence across 2-domain pool
      const seq = OutboundSequence.parse(
        await editorCall("outbound.sequence.create", {
          name: "Gate Multi-Domain Sequence",
          senderMailboxIds: [boxA.id, boxB.id],
          approvalMode: "full_batch",
          minJitterSeconds: 0,
          maxJitterSeconds: 0,
          sendWindowStartHour: 0,
          sendWindowEndHour: 24,
          sendWindowTz: "UTC",
        }),
      );
      await editorCall("outbound.sequence.step.upsert", {
        sequenceId: seq.id,
        stepOrder: 1,
        delayDays: 0,
        delayHours: 0,
        subjectTemplate: "Hello {{firstName}}",
        bodyTemplate: "Hi {{firstName}} from {{companyName}}.",
        replyInThread: true,
      });
      await editorCall("outbound.sequence.step.upsert", {
        sequenceId: seq.id,
        stepOrder: 2,
        delayDays: 0,
        delayHours: 0,
        subjectTemplate: "Re: Hello {{firstName}}",
        bodyTemplate: "Quick follow-up {{firstName}}.",
        replyInThread: true,
      });
      const seqLoaded = OutboundSequence.parse(
        await editorCall("outbound.sequence.get", { id: seq.id }),
      );
      await editorCall("outbound.sequence.setStatus", {
        id: seq.id,
        expectedVersion: seqLoaded.version,
        status: "active",
      });

      // 4. Paginated CRM List targeting (>100 entries spanning 2+ pages + merged + email-less + suppressed)
      const company = CompanyRecord.parse(
        await editorCall("crm.company.create", {
          name: "Oakridge Municipal",
          domain: "oakridge.gov",
        }),
      );
      const list = CrmList.parse(
        await editorCall("crm.list.create", {
          name: "Multi-page Outreach List",
          targetKind: "contact",
        }),
      );

      const primary = ContactRecord.parse(
        await editorCall("crm.contact.create", {
          displayName: "Pat\r\nJones",
          email: "pat@oakridge.gov",
          companyId: company.id,
        }),
      );
      const noEmail = ContactRecord.parse(
        await editorCall("crm.contact.create", {
          displayName: "No Email Contact",
          companyId: company.id,
        }),
      );
      const suppressed = ContactRecord.parse(
        await editorCall("crm.contact.create", {
          displayName: "Suppressed Sam",
          email: "sam@oakridge.gov",
          companyId: company.id,
        }),
      );
      await ownerCall("workspace.suppression.add", {
        matchKind: "address",
        target: "sam@oakridge.gov",
        scope: "marketing_all",
        reason: "manual_dnc",
      });
      const mergedSrc = ContactRecord.parse(
        await editorCall("crm.contact.create", {
          displayName: "Merged Contact",
          email: "merged@oakridge.gov",
          companyId: company.id,
        }),
      );
      await editorCall("crm.contact.merge", {
        sourceId: mergedSrc.id,
        targetId: primary.id,
        sourceVersion: mergedSrc.version,
        targetVersion: primary.version,
      });

      const validContacts: z.infer<typeof ContactRecord>[] = [primary];
      for (let i = 0; i < 104; i++) {
        validContacts.push(
          ContactRecord.parse(
            await editorCall("crm.contact.create", {
              displayName: `Lead ${i}`,
              email: `lead${i}@oakridge.gov`,
              companyId: company.id,
            }),
          ),
        );
      }

      for (const contact of [...validContacts, noEmail, suppressed, mergedSrc]) {
        await editorCall("crm.listEntry.add", {
          listId: list.id,
          targetKind: "contact",
          targetId: contact.id,
        });
      }

      // Enroll via prepareOutsideTx across paginated crm.listEntry.list (105 valid, 3 skipped)
      const enrollRes = (await editorCall("outbound.sequence.enrollFromList", {
        sequenceId: seq.id,
        listId: list.id,
        limit: 120,
      })) as { enrolledCount: number; skippedCount: number };
      assert.equal(enrollRes.enrolledCount, 105);
      assert.equal(enrollRes.skippedCount, 3);

      // Idempotent repeat call skips already-enrolled contacts
      const repeatEnroll = (await editorCall("outbound.sequence.enrollFromList", {
        sequenceId: seq.id,
        listId: list.id,
        limit: 120,
      })) as { enrolledCount: number; skippedCount: number };
      assert.equal(repeatEnroll.enrolledCount, 0);

      // Verify pool spread across both domains (paginated list)
      const page1 = z
        .array(OutboundEnrollment)
        .parse(await editorCall("outbound.enrollment.list", { sequenceId: seq.id, limit: 100 }));
      const page2 = z
        .array(OutboundEnrollment)
        .parse(
          await editorCall("outbound.enrollment.list", {
            sequenceId: seq.id,
            limit: 100,
            after: page1[page1.length - 1]!.id,
          }),
        );
      const allEnrollments = [...page1, ...page2];
      assert.equal(allEnrollments.length, 105);
      const mailboxIdsUsed = new Set(allEnrollments.map((e) => e.assignedMailboxId));
      assert.equal(mailboxIdsUsed.size, 2);

      // Also enroll a missing-MX contact to test Tx 1 recipient_mx_missing check
      const noMxContact = ContactRecord.parse(
        await editorCall("crm.contact.create", {
          displayName: "No MX",
          email: "broken@nomx.invalid",
        }),
      );
      await editorCall("outbound.sequence.enrollContacts", {
        sequenceId: seq.id,
        contactIds: [noMxContact.id],
      });

      // Pause bulk leads except Pat + NoMX so we deterministically exercise step 1 & step 2 through real AgentMail HTTP server
      for (const e of allEnrollments) {
        if (e.recipientNormalized !== "pat@oakridge.gov") {
          await editorCall("outbound.enrollment.pause", {
            id: e.id,
            expectedVersion: e.version,
          });
        }
      }

      const batch = PrepareSequenceBatchResult.parse(
        await editorCall("outbound.sequence.prepareBatch", {
          sequenceId: seq.id,
          limit: 50,
        }),
      );
      assert.equal(batch.preparedCount, 2);

      // Direct unapproved outbound.step.send must fail
      const pendingDeliveries = z
        .array(OutboundDelivery)
        .parse(await editorCall("outbound.delivery.list", { sequenceId: seq.id }));
      const patDel = pendingDeliveries.find((d) => d.recipientNormalized === "pat@oakridge.gov")!;
      const noMxDel = pendingDeliveries.find((d) => d.recipientNormalized === "broken@nomx.invalid")!;
      assert.equal(patDel.renderedSubject, "Hello PatJones"); // CRLF sanitized

      await expectActionError(
        editorCall("outbound.step.send", {
          deliveryId: patDel.id,
          enrollmentId: patDel.enrollmentId,
          expectedVersion: patDel.version,
          subject: patDel.renderedSubject,
          body: patDel.renderedBody,
        }),
        "FORBIDDEN",
      );

      await drainEvents(platform);

      const linkedDeliveries = z
        .array(OutboundDelivery)
        .parse(await editorCall("outbound.delivery.list", { sequenceId: seq.id }));
      const patLinked = linkedDeliveries.find((d) => d.id === patDel.id)!;
      const noMxLinked = linkedDeliveries.find((d) => d.id === noMxDel.id)!;
      assert.ok(patLinked.approvalId);
      assert.ok(noMxLinked.approvalId);

      // Full-body approvalPreview check
      const patApproval = WorkspaceApproval.parse(
        await ownerCall("workspace.approval.get", { id: patLinked.approvalId! }),
      );
      assert.equal(patApproval.renderedPreview?.bodyFormat, "text");
      assert.equal(patApproval.renderedPreview?.mailLane, "outbound_1to1");
      assert.equal(patApproval.renderedPreview?.body, patLinked.renderedBody);

      // Block deliveryId/enrollmentId swap on workspace.approval.edit
      await expectActionError(
        ownerCall("workspace.approval.edit", {
          id: patLinked.approvalId!,
          expectedVersion: patApproval.version,
          input: {
            deliveryId: noMxLinked.id,
            enrollmentId: patLinked.enrollmentId,
            expectedVersion: patLinked.version,
            subject: "Swapped",
            body: "Swapped body",
          },
        }),
        "CONFLICT",
      );

      // Valid inline edit + batchApprove (must NOT send inside approveOne)
      const editedPat = WorkspaceApproval.parse(
        await ownerCall("workspace.approval.edit", {
          id: patLinked.approvalId!,
          expectedVersion: patApproval.version,
          input: {
            deliveryId: patLinked.id,
            enrollmentId: patLinked.enrollmentId,
            expectedVersion: patLinked.version,
            subject: "Hello Pat (Gate Edited)",
            body: "Hi Pat, plain-text gate check.",
          },
        }),
      );
      assert.equal(editedPat.contentVersion, 2);

      const noMxApproval = WorkspaceApproval.parse(
        await ownerCall("workspace.approval.get", { id: noMxLinked.approvalId! }),
      );
      const batchApproved = BatchApproveWorkspaceApprovalsResult.parse(
        await ownerCall("workspace.approval.batchApprove", {
          ids: [patLinked.approvalId!, noMxLinked.approvalId!],
          expectedVersions: {
            [patLinked.approvalId!]: editedPat.version,
            [noMxLinked.approvalId!]: noMxApproval.version,
          },
        }),
      );
      assert.equal(batchApproved.approvedCount, 2);
      assert.equal(agentMailServer.requests.length, 0);

      // Send barrier blocks worker loop until workspace.suppression.reconcile / clear
      process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
      try {
        assert.equal(
          await nextOutboundWakeAt({
            db: platform.db,
            organizationId,
            ports: platform.ports,
          }),
          null,
        );
        const loopRes = await runWorkerLoopsOnce(
          {
            db: platform.db,
            runtime: platform.runtime,
            ports: platform.ports,
            organizationId,
            signal: new AbortController().signal,
          },
          platform.workers.list().filter((l) => l.plugin === "outbound"),
        );
        assert.equal(loopRes[0]?.status, "skipped_unconfigured");
        await ownerCall("workspace.email.barrier.clear", {});
      } finally {
        delete process.env["OWNEVERYTHING_SEND_BARRIER"];
        resetSendBarrierCacheForTests();
      }

      // Run worker twice to dispatch Pat + attempt NoMX
      await withDnsResolver(resolver, async () => {
        await runOutboundSequenceOnce(
          { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
          organizationId,
          { encryptionKey, dnsResolver: resolver },
        );
        await new Promise((r) => setTimeout(r, 1100));
        await runOutboundSequenceOnce(
          { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
          organizationId,
          { encryptionKey, dnsResolver: resolver },
        );
      });

      assert.equal(agentMailServer.requests.length, 1);
      assert.equal(agentMailServer.requests[0]?.body["subject"], "Hello Pat (Gate Edited)");
      assert.equal("html" in (agentMailServer.requests[0]?.body ?? {}), false);

      const postStep1Deliveries = z
        .array(OutboundDelivery)
        .parse(await editorCall("outbound.delivery.list", { sequenceId: seq.id }));
      const noMxAfter = postStep1Deliveries.find((d) => d.id === noMxLinked.id)!;
      assert.equal(noMxAfter.status, "blocked");
      assert.equal(noMxAfter.blockReason, "recipient_mx_missing");

      // Step 2: sticky mailbox preserved + In-Reply-To sent
      const patEnrollBeforeStep2 = OutboundEnrollment.parse(
        await editorCall("outbound.enrollment.get", { id: patLinked.enrollmentId }),
      );
      const step2Batch = PrepareSequenceBatchResult.parse(
        await editorCall("outbound.sequence.prepareBatch", {
          sequenceId: seq.id,
          stepOrder: 2,
        }),
      );
      assert.equal(step2Batch.preparedCount, 1);
      await drainEvents(platform);

      const patStep2Del = z
        .array(OutboundDelivery)
        .parse(
          await editorCall("outbound.delivery.list", {
            enrollmentId: patLinked.enrollmentId,
          }),
        )
        .find((d) => d.stepOrder === 2)!;
      assert.equal(patStep2Del.mailboxId, patEnrollBeforeStep2.assignedMailboxId);

      const step2App = WorkspaceApproval.parse(
        await ownerCall("workspace.approval.get", { id: patStep2Del.approvalId! }),
      );
      await ownerCall("workspace.approval.approve", {
        id: step2App.id,
        expectedVersion: step2App.version,
      });

      await new Promise((r) => setTimeout(r, 10_200));
      await withDnsResolver(resolver, () =>
        runOutboundSequenceOnce(
          { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
          organizationId,
          { encryptionKey, dnsResolver: resolver },
        ),
      );
      assert.equal(agentMailServer.requests.length, 2);
      const step2Headers = agentMailServer.requests[1]?.body["headers"] as
        | Record<string, string>
        | undefined;
      assert.ok(step2Headers?.["In-Reply-To"]);
    } finally {
      await close();
      await agentMailServer.close();
    }
  },
);

test(
  "GROW-6 Gate 3: persisted last_sent_at restart pacing safety, ramp-up caps (10->20->35->50), and >3% bounce / >0.1% complaint circuit breakers",
  { skip },
  async () => {
    let fakeNow = new Date("2026-12-10T10:00:00.000Z");
    const nowFn = () => new Date(fakeNow.getTime());
    const fixedRng = () => 0;
    const encryptionKey = randomBytes(32).toString("base64");
    const { resolver, mxLookups } = createMockDnsResolver();
    const sentMessages: Array<{ from: string; to: string }> = [];

    const mockMailPlugin: ServerPlugin = {
      manifest: {
        name: "support-agentmail",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [EmailOutboundPort.key],
      },
      install({ ports }) {
        const adapter: EmailOutbound = {
          provider: "agentmail",
          async send(input) {
            sentMessages.push({ from: input.message.from, to: input.message.to });
            const msgId = `<msg-${randomUUID()}@out1.acme.test>`;
            return {
              status: "sent",
              providerMessageId: msgId,
              internetMessageId: msgId,
              providerThreadId: `thr-${randomUUID()}`,
            };
          },
        };
        ports.provide("support-agentmail", EmailOutboundPort, adapter);
      },
    };

    const buildPlatform = () => {
      const basePlugins = createDefaultPlugins({
        ...process.env,
        OWNEVERYTHING_OUTBOUND_ENCRYPTION_KEY: encryptionKey,
      }).map((plugin) => {
        if (plugin.manifest.name === "support-agentmail") return mockMailPlugin;
        if (plugin.manifest.name === "outbound") {
          return createOutboundServerPlugin({
            rolePermissions,
            encryptionKey,
            dnsResolver: resolver,
            now: nowFn,
            rng: fixedRng,
          });
        }
        return plugin;
      });
      return createHostPlatform(process.env["DATABASE_URL"]!, basePlugins);
    };

    const organizationId = randomUUID();
    const p1 = buildPlatform();
    let p1Closed = false;
    let p2: Platform | undefined;

    try {
      await p1.migrate();
      await enableApps(p1, organizationId, ["crm", "outbound"]);
      await p1.db
        .update(coreSchema.workspaceApps)
        .set({ configJson: { allowTemplateApprovedSequences: true } })
        .where(
          and(
            eq(coreSchema.workspaceApps.organizationId, organizationId),
            eq(coreSchema.workspaceApps.appId, "outbound"),
          ),
        );

      const owner = (await createMember(p1, organizationId, "owner", { rolePermissions })).principal;
      const ownerCall = call(p1, owner);

      const { mailbox: box1 } = await registerVerifiedMailbox(p1, owner, resolver, {
        senderKey: "pace-box-1",
        fromAddress: "pace@out1.acme.test",
        label: "Pace Box 1",
        minSpacingSeconds: 180,
      });
      const { mailbox: box2 } = await registerVerifiedMailbox(p1, owner, resolver, {
        senderKey: "pace-box-2",
        fromAddress: "pace2@out2.acme.test",
        label: "Pace Box 2",
        minSpacingSeconds: 10,
      });

      const seq = OutboundSequence.parse(
        await ownerCall("outbound.sequence.create", {
          name: "Restart Pacing & Ramp Seq",
          senderMailboxIds: [box1.id],
          approvalMode: "template_approved",
          minJitterSeconds: 0,
          maxJitterSeconds: 0,
          sendWindowStartHour: 0,
          sendWindowEndHour: 24,
          sendWindowTz: "UTC",
        }),
      );
      await ownerCall("outbound.sequence.step.upsert", {
        sequenceId: seq.id,
        stepOrder: 1,
        subjectTemplate: "Hi {{firstName}}",
        bodyTemplate: "Plain body {{firstName}}.",
      });
      const seqAfterStep = OutboundSequence.parse(
        await ownerCall("outbound.sequence.get", { id: seq.id }),
      );
      const approvedSeq = OutboundSequence.parse(
        await ownerCall("outbound.sequence.approveTemplate", {
          id: seq.id,
          expectedVersion: seqAfterStep.version,
        }),
      );
      await ownerCall("outbound.sequence.setStatus", {
        id: seq.id,
        expectedVersion: approvedSeq.version,
        status: "active",
      });

      const contactIds: string[] = [];
      for (let i = 0; i < 11; i++) {
        const c = ContactRecord.parse(
          await ownerCall("crm.contact.create", {
            displayName: `Pacing ${i}`,
            email: `p${i}@prospects.test`,
          }),
        );
        contactIds.push(c.id);
      }
      await ownerCall("outbound.sequence.enrollContacts", {
        sequenceId: seq.id,
        contactIds,
      });
      await ownerCall("outbound.sequence.prepareBatch", { sequenceId: seq.id });

      // Send 1st email in p1
      const sent1 = await runOutboundSequenceOnce(
        { db: p1.db, runtime: p1.runtime, ports: p1.ports, bus: p1.events },
        organizationId,
        { encryptionKey, dnsResolver: resolver, now: nowFn, rng: fixedRng },
      );
      assert.equal(sent1, true);
      assert.equal(sentMessages.length, 1);
      await p1.close();
      p1Closed = true;

      // Restart: spin up a brand new Platform instance p2 against the same DB
      p2 = buildPlatform();
      const mxBeforeRestartRun = mxLookups.length;
      const dispatchesBefore = await p2.db
        .select()
        .from(emailDispatches)
        .where(eq(emailDispatches.organizationId, organizationId));

      // Immediate run after restart must send 0 emails, run 0 MX lookups, and write 0 spurious blocked rows!
      const restartedRun = await runOutboundSequenceOnce(
        { db: p2.db, runtime: p2.runtime, ports: p2.ports, bus: p2.events },
        organizationId,
        { encryptionKey, dnsResolver: resolver, now: nowFn, rng: fixedRng },
      );
      assert.equal(restartedRun, false);
      assert.equal(sentMessages.length, 1);
      assert.equal(mxLookups.length, mxBeforeRestartRun);
      const dispatchesAfter = await p2.db
        .select()
        .from(emailDispatches)
        .where(eq(emailDispatches.organizationId, organizationId));
      assert.equal(dispatchesAfter.length, dispatchesBefore.length);

      // Advance past minSpacingSeconds (180s) -> sends 1 at a time up to Stage 1 daily cap = 10; 11th blocks!
      for (let step = 2; step <= 10; step++) {
        fakeNow = new Date(fakeNow.getTime() + 185_000);
        const ok = await runOutboundSequenceOnce(
          { db: p2.db, runtime: p2.runtime, ports: p2.ports, bus: p2.events },
          organizationId,
          { encryptionKey, dnsResolver: resolver, now: nowFn, rng: fixedRng },
        );
        assert.equal(ok, true, `send ${step} should succeed`);
      }
      assert.equal(sentMessages.length, 10);

      // 11th attempt on the same UTC day hits Stage 1 daily cap (10)
      fakeNow = new Date(fakeNow.getTime() + 185_000);
      await runOutboundSequenceOnce(
        { db: p2.db, runtime: p2.runtime, ports: p2.ports, bus: p2.events },
        organizationId,
        { encryptionKey, dnsResolver: resolver, now: nowFn, rng: fixedRng },
      );
      assert.equal(sentMessages.length, 10);
      const [quotaDay1] = await p2.db
        .select()
        .from(outboundDomainQuotas)
        .where(
          and(
            eq(outboundDomainQuotas.organizationId, organizationId),
            eq(outboundDomainQuotas.domainNormalized, "out1.acme.test"),
          ),
        );
      assert.equal(quotaDay1?.dailyCapSnapshot, 10);
      assert.equal(quotaDay1?.sentCount, 10);

      // Verify natural ramp progression (10 -> 20 -> 35 -> 50) as sentCountTotal crosses 25, 100, 250 across UTC days
      for (const [seedTotal, expectedStage, expectedCap] of [
        [24, 2, 20],
        [99, 3, 35],
        [249, 4, 50],
      ] as const) {
        fakeNow = new Date(fakeNow.getTime() + 24 * 3600_000);
        await p2.db
          .update(outboundDomainHealth)
          .set({ sentCountTotal: seedTotal })
          .where(
            and(
              eq(outboundDomainHealth.organizationId, organizationId),
              eq(outboundDomainHealth.domainNormalized, "out1.acme.test"),
            ),
          );
        await p2.db
          .update(emailSenders)
          .set({
            sentCountTotal: seedTotal,
            updatedAt: new Date(fakeNow.getTime() - 24 * 3600_000),
          })
          .where(
            and(
              eq(emailSenders.organizationId, organizationId),
              eq(emailSenders.id, box1.emailSenderId),
            ),
          );
        const extraC = ContactRecord.parse(
          await call(p2, owner)("crm.contact.create", {
            displayName: `Ramp ${seedTotal}`,
            email: `ramp${seedTotal}@prospects.test`,
          }),
        );
        await call(p2, owner)("outbound.sequence.enrollContacts", {
          sequenceId: seq.id,
          contactIds: [extraC.id],
        });
        await call(p2, owner)("outbound.sequence.prepareBatch", { sequenceId: seq.id });
        const sent = await runOutboundSequenceOnce(
          { db: p2.db, runtime: p2.runtime, ports: p2.ports, bus: p2.events },
          organizationId,
          { encryptionKey, dnsResolver: resolver, now: nowFn, rng: fixedRng },
        );
        assert.equal(sent, true);
        const [health] = await p2.db
          .select()
          .from(outboundDomainHealth)
          .where(
            and(
              eq(outboundDomainHealth.organizationId, organizationId),
              eq(outboundDomainHealth.domainNormalized, "out1.acme.test"),
            ),
          );
        assert.equal(health?.rampStage, expectedStage);
        assert.equal(health?.dailyCap, expectedCap);
      }

      // Seed 7 more deliveries on out1.acme.test (total >= 20 in 7d window) and record 1 hard_bounce -> >3% trips circuit breaker!
      const out1Deliveries = await p2.db
        .select()
        .from(outboundDeliveries)
        .where(
          and(
            eq(outboundDeliveries.organizationId, organizationId),
            eq(outboundDeliveries.mailboxId, box1.id),
            eq(outboundDeliveries.status, "accepted"),
          ),
        );
      for (let i = out1Deliveries.length; i < 20; i++) {
        const eid = randomUUID();
        const cid = randomUUID();
        await p2.db.insert(outboundEnrollments).values({
          organizationId,
          id: eid,
          sequenceId: seq.id,
          crmContactId: cid,
          recipientEmail: `cb${i}@prospects.test`,
          recipientNormalized: `cb${i}@prospects.test`,
          recipientDomain: "prospects.test",
          assignedMailboxId: box1.id,
          currentStepOrder: 1,
          status: "completed",
          version: 1,
        });
        await p2.db.insert(outboundDeliveries).values({
          organizationId,
          id: randomUUID(),
          sequenceId: seq.id,
          enrollmentId: eid,
          stepOrder: 1,
          mailboxId: box1.id,
          emailSenderId: box1.emailSenderId,
          idempotencyKey: `cb:${eid}`,
          fromAddress: box1.fromAddress,
          recipientNormalized: `cb${i}@prospects.test`,
          renderedSubject: "Hi",
          renderedBody: "Body",
          status: "accepted",
          sentAt: fakeNow,
          version: 1,
        });
      }
      const bounceTarget = out1Deliveries[0]!;
      const fbBounce = RecordDeliveryFeedbackResult.parse(
        await call(p2, owner)("outbound.delivery.recordFeedback", {
          deliveryId: bounceTarget.id,
          kind: "hard_bounce",
          sourceEventId: "bounce-gate-1",
        }),
      );
      assert.equal(fbBounce.circuitBreakerTripped, true);

      // Duplicate feedback event does NOT double-count
      const fbDup = RecordDeliveryFeedbackResult.parse(
        await call(p2, owner)("outbound.delivery.recordFeedback", {
          deliveryId: bounceTarget.id,
          kind: "hard_bounce",
          sourceEventId: "bounce-gate-1",
        }),
      );
      assert.equal(fbDup.duplicate, true);
      assert.equal(fbDup.recorded, false);

      const sup = await findActiveSuppression(
        p2.db,
        organizationId,
        bounceTarget.recipientNormalized,
        ["marketing_all"],
      );
      assert.ok(sup && sup.scope === "marketing_all");

      const seqAfterBounce = OutboundSequence.parse(
        await call(p2, owner)("outbound.sequence.get", { id: seq.id }),
      );
      assert.equal(seqAfterBounce.status, "paused");

      // Also verify >0.1% complaint threshold trips circuit breaker on box2 (out2.acme.test)
      const seq2 = OutboundSequence.parse(
        await call(p2, owner)("outbound.sequence.create", {
          name: "Complaint CB Seq",
          senderMailboxIds: [box2.id],
          approvalMode: "template_approved",
        }),
      );
      const box2DeliveryIds: string[] = [];
      for (let i = 0; i < 20; i++) {
        const eid = randomUUID();
        const did = randomUUID();
        await p2.db.insert(outboundEnrollments).values({
          organizationId,
          id: eid,
          sequenceId: seq2.id,
          crmContactId: randomUUID(),
          recipientEmail: `cmp${i}@prospects.test`,
          recipientNormalized: `cmp${i}@prospects.test`,
          recipientDomain: "prospects.test",
          assignedMailboxId: box2.id,
          currentStepOrder: 1,
          status: "active",
          version: 1,
        });
        await p2.db.insert(outboundDeliveries).values({
          organizationId,
          id: did,
          sequenceId: seq2.id,
          enrollmentId: eid,
          stepOrder: 1,
          mailboxId: box2.id,
          emailSenderId: box2.emailSenderId,
          idempotencyKey: `cmp:${eid}`,
          fromAddress: box2.fromAddress,
          recipientNormalized: `cmp${i}@prospects.test`,
          renderedSubject: "Hi",
          renderedBody: "Body",
          status: "accepted",
          sentAt: fakeNow,
          version: 1,
        });
        box2DeliveryIds.push(did);
      }
      const fbComplaint = RecordDeliveryFeedbackResult.parse(
        await call(p2, owner)("outbound.delivery.recordFeedback", {
          deliveryId: box2DeliveryIds[0]!,
          kind: "complaint",
          sourceEventId: "complaint-gate-1",
        }),
      );
      assert.equal(fbComplaint.circuitBreakerTripped, true);
      const pausedHealth = z
        .array(OutboundDomainHealth)
        .parse(await call(p2, owner)("outbound.domainHealth.list", { pausedOnly: true }));
      assert.ok(pausedHealth.some((h) => h.domainNormalized === "out2.acme.test"));
    } finally {
      if (!p1Closed) await p1.close();
      await p2?.close();
    }
  },
);

test(
  "GROW-6 Gate 4: deterministic row-locked stop-on-reply (inbox.message.received), consumer domain isolation, reply-before-dispatch race, and approval-only classification",
  { skip },
  async () => {
    const encryptionKey = randomBytes(32).toString("base64");
    const { resolver } = createMockDnsResolver();
    const agentMailServer = await startMockAgentMailServer();
    const plugins = createDefaultPlugins({
      ...process.env,
      OWNEVERYTHING_OUTBOUND_ENCRYPTION_KEY: encryptionKey,
      OWNEVERYTHING_AGENTMAIL_API_URL: agentMailServer.baseUrl,
    });
    const { platform, organizationId, close } = await createTestPlatform({
      plugins,
      enableApps: ["crm", "inbox", "outbound"],
    });

    try {
      const owner = (await createMember(platform, organizationId, "owner", { rolePermissions })).principal;
      const ownerCall = call(platform, owner);

      const { mailbox } = await registerVerifiedMailbox(platform, owner, resolver, {
        senderKey: "reply-gate-box",
        fromAddress: "rep@out1.acme.test",
        label: "Reply Gate Box",
        minSpacingSeconds: 10,
      });

      const seq = OutboundSequence.parse(
        await ownerCall("outbound.sequence.create", {
          name: "Reply Gate Seq",
          senderMailboxIds: [mailbox.id],
          approvalMode: "full_batch",
          stopOnReply: true,
          stopOnDomainReply: true,
          minJitterSeconds: 0,
          maxJitterSeconds: 0,
          sendWindowStartHour: 0,
          sendWindowEndHour: 24,
          sendWindowTz: "UTC",
        }),
      );
      await ownerCall("outbound.sequence.step.upsert", {
        sequenceId: seq.id,
        stepOrder: 1,
        subjectTemplate: "Hi {{firstName}}",
        bodyTemplate: "Checking in {{firstName}}.",
      });
      const seqV = OutboundSequence.parse(
        await ownerCall("outbound.sequence.get", { id: seq.id }),
      );
      await ownerCall("outbound.sequence.setStatus", {
        id: seq.id,
        expectedVersion: seqV.version,
        status: "active",
      });

      const cCorp1 = ContactRecord.parse(
        await ownerCall("crm.contact.create", { displayName: "Alice Corp", email: "alice@bigcorp.test" }),
      );
      const cCorp2 = ContactRecord.parse(
        await ownerCall("crm.contact.create", { displayName: "Bob Corp", email: "bob@bigcorp.test" }),
      );
      const cGmail1 = ContactRecord.parse(
        await ownerCall("crm.contact.create", { displayName: "Gmail One", email: "one@gmail.com" }),
      );
      const cGmail2 = ContactRecord.parse(
        await ownerCall("crm.contact.create", { displayName: "Gmail Two", email: "two@gmail.com" }),
      );
      const cYahoo1 = ContactRecord.parse(
        await ownerCall("crm.contact.create", { displayName: "Yahoo One", email: "one@yahoo.com" }),
      );

      await ownerCall("outbound.sequence.enrollContacts", {
        sequenceId: seq.id,
        contactIds: [cCorp1.id, cCorp2.id, cGmail1.id, cGmail2.id, cYahoo1.id],
      });
      await ownerCall("outbound.sequence.prepareBatch", { sequenceId: seq.id });
      await drainEvents(platform);

      const enrollments = z
        .array(OutboundEnrollment)
        .parse(await ownerCall("outbound.enrollment.list", { sequenceId: seq.id }));
      const eCorp1 = enrollments.find((e) => e.recipientNormalized === "alice@bigcorp.test")!;
      const eCorp2 = enrollments.find((e) => e.recipientNormalized === "bob@bigcorp.test")!;
      const eGmail1 = enrollments.find((e) => e.recipientNormalized === "one@gmail.com")!;
      const eGmail2 = enrollments.find((e) => e.recipientNormalized === "two@gmail.com")!;
      const eYahoo1 = enrollments.find((e) => e.recipientNormalized === "one@yahoo.com")!;

      // Consumer domain reply from one@gmail.com MUST halt ONLY one@gmail.com, NEVER two@gmail.com
      await platform.events.publish({
        id: randomUUID(),
        type: "inbox.message.received",
        aggregateId: randomUUID(),
        organizationId,
        actor: { kind: "service", id: "inbox" },
        occurredAt: new Date().toISOString(),
        payload: {
          mailboxId: randomUUID(),
          threadId: randomUUID(),
          messageId: randomUUID(),
          from: "Gmail One <one@gmail.com>",
          fromAddress: "one@gmail.com",
          fromDomain: "gmail.com",
          to: "rep@out1.acme.test",
          subject: "Not interested, unsubscribe me",
          inReplyTo: null,
          references: [],
          providerThreadId: null,
          matchedAlias: null,
          routeTag: null,
        },
      });
      await drainEvents(platform);

      assert.equal(
        OutboundEnrollment.parse(await ownerCall("outbound.enrollment.get", { id: eGmail1.id })).status,
        "halted_reply",
      );
      assert.equal(
        OutboundEnrollment.parse(await ownerCall("outbound.enrollment.get", { id: eGmail2.id })).status,
        "pending_approval",
      );

      // Post-halt classification proposes ONLY into workspace_approvals (never auto-executes)
      const proposed = await platform.db
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, organizationId),
            eq(workspaceApprovals.action, "outbound.reply.applyClassification"),
            eq(workspaceApprovals.status, "pending"),
          ),
        );
      assert.equal(proposed.length, 1);
      assert.equal(
        await findActiveSuppression(
          platform.db,
          organizationId,
          "one@gmail.com",
          ["marketing_all", "outbound"],
        ),
        null,
      );

      // Corporate domain reply (carol@bigcorp.test) halts both alice@ & bob@bigcorp.test via stopOnDomainReply
      await platform.events.publish({
        id: randomUUID(),
        type: "inbox.message.received",
        aggregateId: randomUUID(),
        organizationId,
        actor: { kind: "service", id: "inbox" },
        occurredAt: new Date().toISOString(),
        payload: {
          mailboxId: randomUUID(),
          threadId: randomUUID(),
          messageId: randomUUID(),
          from: "Carol <carol@bigcorp.test>",
          fromAddress: "carol@bigcorp.test",
          fromDomain: "bigcorp.test",
          to: "rep@out1.acme.test",
          subject: "Let's chat next week",
          inReplyTo: null,
          references: [],
          providerThreadId: null,
          matchedAlias: null,
          routeTag: null,
        },
      });
      await drainEvents(platform);

      assert.equal(
        OutboundEnrollment.parse(await ownerCall("outbound.enrollment.get", { id: eCorp1.id })).status,
        "halted_reply",
      );
      assert.equal(
        OutboundEnrollment.parse(await ownerCall("outbound.enrollment.get", { id: eCorp2.id })).status,
        "halted_reply",
      );

      // Reply-before-dispatch race: approve Yahoo enrollment, then commit reply ingest BEFORE worker dispatch
      const yahooDel = z
        .array(OutboundDelivery)
        .parse(await ownerCall("outbound.delivery.list", { enrollmentId: eYahoo1.id }))[0]!;
      const yahooApp = WorkspaceApproval.parse(
        await ownerCall("workspace.approval.get", { id: yahooDel.approvalId! }),
      );
      await ownerCall("workspace.approval.approve", {
        id: yahooApp.id,
        expectedVersion: yahooApp.version,
      });

      await call(
        platform,
        servicePrincipal(organizationId, ["outbound:run"], "outbound.reply.ingest"),
      )("outbound.reply.ingest", {
        mailboxId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        from: "one@yahoo.com",
        fromAddress: "one@yahoo.com",
        fromDomain: "yahoo.com",
        to: "rep@out1.acme.test",
        subject: "Re: Hi Yahoo",
        inReplyTo: null,
        references: [],
        providerThreadId: null,
      });

      await withDnsResolver(resolver, () =>
        runOutboundSequenceOnce(
          { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
          organizationId,
          { encryptionKey, dnsResolver: resolver },
        ),
      );
      assert.equal(agentMailServer.requests.length, 0);
      assert.equal(
        OutboundEnrollment.parse(await ownerCall("outbound.enrollment.get", { id: eYahoo1.id })).status,
        "halted_reply",
      );

      const replies = z
        .array(OutboundReplyEvent)
        .parse(await ownerCall("outbound.reply.list", {}));
      assert.ok(replies.some((r) => r.matchKind === "exact_email"));
      assert.ok(replies.some((r) => r.matchKind === "domain"));
    } finally {
      await close();
      await agentMailServer.close();
    }
  },
);

test(
  "GROW-6 Gate 5: multi-adapter CrmEnrichmentPort (domain_html SSRF guard + CSV offline + mocked Google Places non-overwrite & secret scrub)",
  { skip },
  async () => {
    const placesKey = `test-places-${randomUUID().slice(0, 8)}`;
    const placesRequests: Array<{ url: string; headers: Headers; body: string }> = [];
    const adapter = createMultiCrmEnrichmentAdapter({
      domainHtml: {
        resolveDns: async (hostname) => {
          if (hostname === "rebind.example") return [{ address: "10.0.0.1", family: 4 }];
          return [{ address: "93.184.216.34", family: 4 }];
        },
        fetchFn: async () =>
          new Response(
            "<html><head><title>Oakridge Civic</title><meta name='description' content='Municipal partner'></head></html>",
            { status: 200, headers: { "content-type": "text/html" } },
          ),
      },
      googlePlaces: {
        apiKey: placesKey,
        resolveDns: async () => [{ address: "142.250.190.10", family: 4 }],
        fetchFn: async (url, init) => {
          const headers = new Headers(init?.headers);
          placesRequests.push({
            url: String(url),
            headers,
            body: typeof init?.body === "string" ? init.body : "",
          });
          return new Response(
            JSON.stringify({
              places: [
                {
                  id: "places/oakridge-123",
                  displayName: { text: "Oakridge Civic Center" },
                  nationalPhoneNumber: "+1 512-555-0199",
                  websiteUri: "https://oakridge.gov",
                  primaryTypeDisplayName: { text: "City Government Office" },
                  postalAddress: {
                    addressLines: ["100 Main St"],
                    locality: "Oakridge",
                    administrativeArea: "TX",
                    postalCode: "78701",
                    regionCode: "US",
                  },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      },
    });

    const multiPortPlugin: ServerPlugin = {
      manifest: {
        name: "test-multi-crm-enrichment",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [CrmEnrichmentPort.key],
      },
      install({ ports }) {
        ports.provide("test-multi-crm-enrichment", CrmEnrichmentPort, adapter);
      },
    };

    const { platform, organizationId, close } = await createTestPlatform({
      plugins: [
        ...corePlugins,
        createCrmServerPlugin({ googlePlacesApiKey: placesKey }),
        multiPortPlugin,
      ],
      enableApps: ["crm"],
    });

    try {
      const owner = (await createMember(platform, organizationId, "owner", { rolePermissions })).principal;
      const ownerCall = call(platform, owner);

      // 1. domain_html SSRF guard blocks loopback & metadata & private DNS rebinding
      await assert.rejects(
        adapter.enrich({
          organizationId,
          targetKind: "company",
          targetId: randomUUID(),
          adapter: "domain_html",
          domain: "127.0.0.1",
        }),
        /Blocked|loopback|private|Invalid domain/i,
      );
      await assert.rejects(
        adapter.enrich({
          organizationId,
          targetKind: "company",
          targetId: randomUUID(),
          adapter: "domain_html",
          domain: "rebind.example",
        }),
        /Blocked outbound DNS target/i,
      );

      // 2. CSV offline enrichment with domain: null & non-overwrite apply
      const csvCompany = CompanyRecord.parse(
        await ownerCall("crm.company.create", {
          name: "Trusted Name Co",
          industry: "Existing Industry",
        }),
      );
      const csvJob = CrmEnrichmentJob.parse(
        await ownerCall("crm.enrichment.request", {
          targetKind: "company",
          targetId: csvCompany.id,
          adapter: "csv",
          csvRow: {
            name: "CSV Overwrite Attempt",
            industry: "CSV Industry",
            phone: "+1 512-555-0100",
            city: "Austin",
            state: "TX",
          },
        }),
      );
      assert.equal(csvJob.adapter, "csv");
      await runWorkerLoopsOnce(
        {
          db: platform.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId,
          signal: new AbortController().signal,
        },
        platform.workers.list().filter((l) => l.plugin === "crm"),
      );
      const csvJobs = CrmEnrichmentJob.array().parse(
        await ownerCall("crm.enrichment.list", {
          targetKind: "company",
          targetId: csvCompany.id,
        }),
      );
      assert.equal(csvJobs[0]?.status, "completed");
      assert.equal(csvJobs[0]?.result?.phone, "+1 512-555-0100");
      const appliedCsv = CompanyRecord.parse(
        await ownerCall("crm.company.get", { id: csvCompany.id }),
      );
      assert.equal(appliedCsv.name, "Trusted Name Co");
      assert.equal(appliedCsv.industry, "Existing Industry"); // never overwritten
      assert.equal(appliedCsv.phone, "+1 512-555-0100");

      // 3. Google Places enrichment calls places.googleapis.com with headers & populates missing fields
      const placesCompany = CompanyRecord.parse(
        await ownerCall("crm.company.create", {
          name: "Oakridge Civic",
        }),
      );
      await ownerCall("crm.enrichment.request", {
        targetKind: "company",
        targetId: placesCompany.id,
        adapter: "google_places",
        query: "Oakridge Civic Center TX",
      });
      await runWorkerLoopsOnce(
        {
          db: platform.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId,
          signal: new AbortController().signal,
        },
        platform.workers.list().filter((l) => l.plugin === "crm"),
      );
      assert.equal(placesRequests.length, 1);
      assert.equal(
        placesRequests[0]?.url,
        "https://places.googleapis.com/v1/places:searchText",
      );
      assert.equal(placesRequests[0]?.headers.get("X-Goog-Api-Key"), placesKey);
      assert.ok(placesRequests[0]?.headers.get("X-Goog-FieldMask")?.includes("places.id"));

      const placesJobs = CrmEnrichmentJob.array().parse(
        await ownerCall("crm.enrichment.list", {
          targetKind: "company",
          targetId: placesCompany.id,
        }),
      );
      assert.equal(placesJobs[0]?.status, "completed");
      const appliedPlaces = CompanyRecord.parse(
        await ownerCall("crm.company.get", { id: placesCompany.id }),
      );
      assert.equal(appliedPlaces.domain, "oakridge.gov");
      assert.equal(appliedPlaces.phone, "+1 512-555-0199");
      assert.equal(appliedPlaces.placeId, "places/oakridge-123");
      assert.equal(appliedPlaces.address?.city, "Oakridge");
    } finally {
      await close();
    }
  },
);

test(
  "GROW-6 regression: POST /webhooks/email/outbound Standard Webhooks verification, providerMessageId/dispatchId resolution, suppression & circuit breaker",
  { skip },
  async () => {
    assert.ok(OutboundWebhookRoute);
    const appEncryptionKey = randomBytes(32).toString("base64");
    const prevAppEncKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = appEncryptionKey;
    const encryptionKey = randomBytes(32).toString("base64");
    const webhookSecret = `whsec_${randomBytes(24).toString("base64")}`;
    const envSecret = `whsec_${randomBytes(24).toString("base64")}`;
    const { resolver } = createMockDnsResolver();
    const agentMailServer = await startMockAgentMailServer();
    const plugins = createDefaultPlugins({
      ...process.env,
      OWNEVERYTHING_APP_ENCRYPTION_KEY: appEncryptionKey,
      OWNEVERYTHING_OUTBOUND_ENCRYPTION_KEY: encryptionKey,
      OWNEVERYTHING_AGENTMAIL_API_URL: agentMailServer.baseUrl,
    });
    const { platform, organizationId, close } = await createTestPlatform({
      plugins,
      enableApps: ["crm", "outbound"],
    });

    try {
      const owner = (
        await createMember(platform, organizationId, "owner", { rolePermissions })
      ).principal;
      const ownerCall = call(platform, owner);

      // 1. Configure workspace encrypted emailWebhookSigningSecret
      await ownerCall("workspace.app.configure", {
        appId: "outbound",
        secrets: { emailWebhookSigningSecret: webhookSecret },
      });

      const { mailbox } = await registerVerifiedMailbox(
        platform,
        owner,
        resolver,
        {
          senderKey: "wh-gate-box",
          fromAddress: "wh@out1.acme.test",
          label: "Webhook Gate Box",
          minSpacingSeconds: 10,
        },
      );

      const seq = OutboundSequence.parse(
        await ownerCall("outbound.sequence.create", {
          name: "Webhook Feedback Seq",
          senderMailboxIds: [mailbox.id],
          approvalMode: "full_batch",
          minJitterSeconds: 0,
          maxJitterSeconds: 0,
          sendWindowStartHour: 0,
          sendWindowEndHour: 24,
          sendWindowTz: "UTC",
        }),
      );
      await ownerCall("outbound.sequence.step.upsert", {
        sequenceId: seq.id,
        stepOrder: 1,
        subjectTemplate: "Hi {{firstName}}",
        bodyTemplate: "Plain text body for {{firstName}}",
      });
      await ownerCall("outbound.sequence.step.upsert", {
        sequenceId: seq.id,
        stepOrder: 2,
        delayDays: 2,
        subjectTemplate: "Follow up {{firstName}}",
        bodyTemplate: "Checking back {{firstName}}",
      });
      const seqLoaded = OutboundSequence.parse(
        await ownerCall("outbound.sequence.get", { id: seq.id }),
      );
      await ownerCall("outbound.sequence.setStatus", {
        id: seq.id,
        expectedVersion: seqLoaded.version,
        status: "active",
      });

      const c1 = ContactRecord.parse(
        await ownerCall("crm.contact.create", {
          displayName: "Bounce Webhook",
          email: "wbounce@prospects.test",
        }),
      );
      const c2 = ContactRecord.parse(
        await ownerCall("crm.contact.create", {
          displayName: "Complaint Webhook",
          email: "wcomplaint@prospects.test",
        }),
      );
      await ownerCall("outbound.sequence.enrollContacts", {
        sequenceId: seq.id,
        contactIds: [c1.id, c2.id],
      });

      const prep = PrepareSequenceBatchResult.parse(
        await ownerCall("outbound.sequence.prepareBatch", {
          sequenceId: seq.id,
          stepOrder: 1,
          limit: 10,
        }),
      );
      await drainEvents(platform);

      const batchDeliveries = z.array(OutboundDelivery).parse(
        await ownerCall("outbound.delivery.list", {
          ids: prep.deliveryIds,
        }),
      );
      for (const d of batchDeliveries) {
        await ownerCall("workspace.approval.approve", { id: d.approvalId! });
      }
      await drainEvents(platform);

      // Send delivery 1 (and wait for pacing or adjust mailbox for delivery 2)
      await withDnsResolver(resolver, async () => {
        await runOutboundSequenceOnce(
          platform,
          organizationId,
          { encryptionKey, dnsResolver: resolver },
        );
      });
      // Clear pacing between the 2 test sends
      const { outboundMailboxes } = await import("@owneverything/mod-outbound/schema");
      await platform.db
        .update(outboundMailboxes)
        .set({ lastSentAt: null, nextEligibleSendAt: null })
        .where(eq(outboundMailboxes.organizationId, organizationId));
      await withDnsResolver(resolver, async () => {
        await runOutboundSequenceOnce(
          platform,
          organizationId,
          { encryptionKey, dnsResolver: resolver },
        );
      });

      const sentList = z.array(OutboundDelivery).parse(
        await ownerCall("outbound.delivery.list", {
          sequenceId: seq.id,
          status: "accepted",
        }),
      );
      assert.equal(sentList.length, 2);
      const delivBounce = sentList.find(
        (d) => d.recipientNormalized === "wbounce@prospects.test",
      )!;
      const delivComplaint = sentList.find(
        (d) => d.recipientNormalized === "wcomplaint@prospects.test",
      )!;
      assert.ok(delivBounce.providerMessageId);
      assert.ok(delivComplaint.dispatchId);

      // Seed >= 20 sends sample threshold so 1/20 = 5% > 3% trips the breaker cleanly.
      await platform.db
        .update(outboundDomainHealth)
        .set({ sentCountTotal: 20 })
        .where(
          and(
            eq(outboundDomainHealth.organizationId, organizationId),
            eq(outboundDomainHealth.domainNormalized, "out1.acme.test"),
          ),
        );
      await platform.db
        .update(coreSchema.emailSenders)
        .set({ sentCountTotal: 20 })
        .where(eq(coreSchema.emailSenders.organizationId, organizationId));

      const handler = createOutboundEmailWebhookHandler(
        { runtime: platform.runtime, db: platform.db },
        { organizationId },
      );

      // 2. Reject missing/invalid signatures with 401
      const badRes = await handler(
        new Request("http://127.0.0.1/webhooks/email/outbound", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "message.bounced",
            providerMessageId: delivBounce.providerMessageId,
          }),
        }),
      );
      assert.equal(badRes.status, 401);

      // 3. Valid Standard Webhooks signed hard_bounce via providerMessageId
      const bounceBody = JSON.stringify({
        event_type: "message.bounced",
        event_id: "wh-bounce-evt-1",
        bounce: { type: "Permanent", message_id: delivBounce.providerMessageId },
      });
      const svixId1 = "msg_bounce_1";
      const ts1 = Math.floor(Date.now() / 1000);
      const sig1 = signStandardWebhook(
        webhookSecret,
        svixId1,
        String(ts1),
        bounceBody,
      );
      const okBounceRes = await handler(
        new Request("http://127.0.0.1/webhooks/email/outbound", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "svix-id": svixId1,
            "svix-timestamp": String(ts1),
            "svix-signature": sig1,
          },
          body: bounceBody,
        }),
      );
      assert.equal(okBounceRes.status, 200);
      const bounceJson = (await okBounceRes.json()) as {
        ok: boolean;
        matched: boolean;
        deliveryId: string | null;
        recorded: boolean;
        duplicate: boolean;
        circuitBreakerTripped: boolean;
      };
      assert.equal(bounceJson.ok, true);
      assert.equal(bounceJson.matched, true);
      assert.equal(bounceJson.deliveryId, delivBounce.id);
      assert.equal(bounceJson.recorded, true);
      assert.equal(bounceJson.duplicate, false);
      assert.equal(bounceJson.circuitBreakerTripped, true);

      // Suppression written, enrollment halted, domain circuit breaker tripped
      const suppressedBounce = await findActiveSuppression(
        platform.db,
        organizationId,
        "wbounce@prospects.test",
        ["marketing_all"],
      );
      assert.ok(suppressedBounce);
      const haltedBounceEnr = OutboundEnrollment.parse(
        await ownerCall("outbound.enrollment.get", {
          id: delivBounce.enrollmentId,
        }),
      );
      assert.equal(haltedBounceEnr.status, "halted_bounced");

      // Replay idempotently -> duplicate: true
      const replayRes = await handler(
        new Request("http://127.0.0.1/webhooks/email/outbound", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "svix-id": svixId1,
            "svix-timestamp": String(ts1),
            "svix-signature": sig1,
          },
          body: bounceBody,
        }),
      );
      assert.equal(replayRes.status, 200);
      const replayJson = (await replayRes.json()) as {
        duplicate: boolean;
        recorded: boolean;
      };
      assert.equal(replayJson.duplicate, true);
      assert.equal(replayJson.recorded, false);

      // 4. Clear workspace secret and verify env OWNEVERYTHING_EMAIL_WEBHOOK_SIGNING_SECRET fallback + dispatchId match
      await ownerCall("workspace.app.configure", {
        appId: "outbound",
        clearKeys: ["emailWebhookSigningSecret"],
      });
      const envHandler = createOutboundEmailWebhookHandler(
        { runtime: platform.runtime, db: platform.db },
        { organizationId, envSecret: () => envSecret },
      );
      const complaintBody = JSON.stringify({
        type: "email.complained",
        id: "wh-complaint-evt-1",
        data: { dispatchId: delivComplaint.dispatchId },
      });
      const svixId2 = "msg_complaint_1";
      const ts2 = Math.floor(Date.now() / 1000);
      const sig2 = signStandardWebhook(
        envSecret,
        svixId2,
        String(ts2),
        complaintBody,
      );
      const complaintRes = await envHandler(
        new Request("http://127.0.0.1/webhooks/email/outbound", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "webhook-id": svixId2,
            "webhook-timestamp": String(ts2),
            "webhook-signature": sig2,
          },
          body: complaintBody,
        }),
      );
      assert.equal(complaintRes.status, 200);
      const complaintJson = (await complaintRes.json()) as {
        matched: boolean;
        deliveryId: string | null;
        recorded: boolean;
      };
      assert.equal(complaintJson.matched, true);
      assert.equal(complaintJson.deliveryId, delivComplaint.id);
      assert.equal(complaintJson.recorded, true);
      const haltedComplaintEnr = OutboundEnrollment.parse(
        await ownerCall("outbound.enrollment.get", {
          id: delivComplaint.enrollmentId,
        }),
      );
      assert.equal(haltedComplaintEnr.status, "halted_suppressed");
    } finally {
      if (prevAppEncKey === undefined) {
        delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
      } else {
        process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevAppEncKey;
      }
      await agentMailServer.close();
      await close();
    }
  },
);
