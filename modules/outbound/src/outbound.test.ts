import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  BatchApproveWorkspaceApprovalsResult,
  CrmList,
  CrmListEntryPage,
  ContactRecord,
  CompanyRecord,
  EmailOutboundPort,
  EmailSender,
  OutboundDelivery,
  OutboundDomainHealth,
  OutboundEnrollment,
  OutboundMailboxView,
  OutboundReplyEvent,
  OutboundSequence,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  PrepareSequenceBatchResult,
  RecordDeliveryFeedbackResult,
  StepSendApprovalResult,
  WorkspaceApproval,
  type EmailOutbound,
  type EmailTransportKind,
  type OutboundEmail,
} from "@owneverything/contracts";
import {
  ActionError,
  clearRecipientMxCache,
  coreSchema,
  emailDispatches,
  findActiveSuppression,
  personalMcpTokens,
  personalTokenHash,
  resetSendBarrierCacheForTests,
  runWorkerLoopsOnce,
  workspaceApprovals,
  type DnsResolver,
  type Principal,
  type ServerPlugin,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import {
  call,
  createMember,
  createTestPlatform,
  drainEvents,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
  type Platform,
} from "@owneverything/testing";
import {
  outboundDeliveries,
  outboundDomainHealth,
  outboundEnrollments,
  outboundMailboxes,
  outboundReplyEvents,
} from "./schema.ts";
import {
  createOutboundServerPlugin,
  nextOutboundWakeAt,
  runOutboundSequenceOnce,
} from "./server.ts";

const { skip } = skipWithoutDatabase();

let sharedNow = new Date("2026-12-10T10:00:00.000Z");
const nowFn = () => new Date(sharedNow.getTime());
const fixedRng = () => 0;

interface SentEmailRecord {
  credentials: Readonly<Record<string, string>>;
  message: OutboundEmail;
}

const sentEmails: SentEmailRecord[] = [];
let nextOutboundOutcome:
  | { kind: "sent" }
  | { kind: "rejected"; code: string }
  | { kind: "throw"; code: string } = { kind: "sent" };
const mxLookupDomains: string[] = [];
const blockedMxDomains = new Set<string>();

const mockDnsResolver: DnsResolver = {
  async resolveTxt(hostname) {
    if (hostname.startsWith("_dmarc.")) return [["v=DMARC1; p=quarantine"]];
    if (hostname.includes("._domainkey.")) return [["v=DKIM1; k=rsa; p=ABC"]];
    return [["v=spf1 include:agentmail.to ~all"]];
  },
  async resolveMx(hostname) {
    mxLookupDomains.push(hostname);
    if (blockedMxDomains.has(hostname.toLowerCase())) {
      return [];
    }
    return [{ exchange: `mx.${hostname}`, priority: 10 }];
  },
};

const mockEmailAdapter: EmailOutbound = {
  provider: "agentmail",
  async send(input) {
    sentEmails.push({
      credentials: input.credentials,
      message: input.message,
    });
    if (nextOutboundOutcome.kind === "rejected") {
      return { status: "rejected", code: nextOutboundOutcome.code };
    }
    if (nextOutboundOutcome.kind === "throw") {
      const err = new Error("Simulated timeout");
      (err as { code?: string }).code = nextOutboundOutcome.code;
      throw err;
    }
    const msgId = `<msg-${randomUUID()}@out.acme.test>`;
    const threadId = input.message.inReplyTo
      ? `thr-${input.message.inReplyTo}`
      : `thr-${randomUUID()}`;
    return {
      status: "sent",
      providerMessageId: msgId,
      internetMessageId: msgId,
      providerThreadId: threadId,
    };
  },
};

const mockEmailPlugin: ServerPlugin = {
  manifest: {
    name: "test-outbound-email",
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
    ports.provide("test-outbound-email", EmailOutboundPort, mockEmailAdapter);
  },
};

// Lightweight synthetic CRM plugin for ADR 0002 isolated module tests.
const crmContacts = new Map<string, z.infer<typeof ContactRecord>>();
const crmCompanies = new Map<string, z.infer<typeof CompanyRecord>>();
const crmLists = new Map<string, z.infer<typeof CrmList>>();
const crmListEntries = new Map<
  string,
  Array<z.infer<typeof CrmListEntryPage>["rows"][number]>
>();

const mockCrmPlugin: ServerPlugin = {
  manifest: {
    name: "crm",
    version: "0.5.0",
    apiVersion: `^${PLUGIN_API_VERSION}`,
    entities: ["customer", "person"],
    permissions: ["customer:read", "person:read"],
    publishes: [],
    subscribes: [],
    actions: [
      "crm.list.get",
      "crm.listEntry.list",
      "crm.contact.get",
      "crm.company.get",
      "crm.contact.search",
    ],
  },
  install({ actions }) {
    actions.register("crm", {
      name: "crm.list.get",
      description: "Get list",
      permission: "customer:read",
      mutation: false,
      input: z.strictObject({ id: z.uuid() }),
      output: CrmList,
      handler: async (input) => {
        const list = crmLists.get(input.id);
        if (!list) throw new ActionError("NOT_FOUND", "List not found");
        return list;
      },
    });
    actions.register("crm", {
      name: "crm.listEntry.list",
      description: "List entries",
      permission: "customer:read",
      mutation: false,
      input: z.strictObject({
        listId: z.uuid(),
        limit: z.number().int().min(1).max(200).default(100),
        offset: z.number().int().nonnegative().default(0),
      }),
      output: CrmListEntryPage,
      handler: async (input) => {
        const all = crmListEntries.get(input.listId) ?? [];
        const rows = all.slice(input.offset, input.offset + input.limit);
        const nextOffset =
          input.offset + rows.length < all.length
            ? input.offset + rows.length
            : null;
        return { rows, nextOffset };
      },
    });
    actions.register("crm", {
      name: "crm.contact.get",
      description: "Get contact",
      permission: "person:read",
      mutation: false,
      input: z.strictObject({ id: z.uuid() }),
      output: ContactRecord,
      handler: async (input) => {
        const contact = crmContacts.get(input.id);
        if (!contact) throw new ActionError("NOT_FOUND", "Contact not found");
        return contact;
      },
    });
    actions.register("crm", {
      name: "crm.company.get",
      description: "Get company",
      permission: "customer:read",
      mutation: false,
      input: z.strictObject({ id: z.uuid() }),
      output: CompanyRecord,
      handler: async (input) => {
        const company = crmCompanies.get(input.id);
        if (!company) throw new ActionError("NOT_FOUND", "Company not found");
        return company;
      },
    });
    actions.register("crm", {
      name: "crm.contact.search",
      description: "Search contacts",
      permission: "person:read",
      mutation: false,
      input: z.strictObject({ query: z.string() }),
      output: z.array(ContactRecord),
      handler: async () => [],
    });
  },
};

const encryptionKey = randomBytes(32).toString("base64");

async function setupVerifiedSenderAndMailbox(
  platform: Platform,
  owner: Principal,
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
  // Test verifyDns using global mockDnsResolver via withDnsResolver in core?
  // Core's verifyDns uses default dns/promises unless withDnsResolver wraps it.
  // Let's wrap verifyDns with core's withDnsResolver!
  const { withDnsResolver } = await import("@owneverything/core");
  const verified = EmailSender.parse(
    await withDnsResolver(mockDnsResolver, () =>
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
      apiKey: "am_test_secret_key_123",
      minSpacingSeconds: options.minSpacingSeconds ?? 180,
      enabled: true,
    }),
  );
  return { sender: verified, mailbox };
}

function seedCrmContact(input: {
  id?: string;
  displayName: string;
  email: string | null;
  companyId?: string | null;
  mergedIntoId?: string | null;
}): z.infer<typeof ContactRecord> {
  const id = input.id ?? randomUUID();
  const nowIso = nowFn().toISOString();
  const contact = ContactRecord.parse({
    id,
    companyId: input.companyId ?? null,
    displayName: input.displayName,
    email: input.email,
    additionalEmails: [],
    phones: [],
    title: "VP Ops",
    attributes: {},
    mergedIntoId: input.mergedIntoId ?? null,
    version: 1,
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  crmContacts.set(id, contact);
  return contact;
}

let testPlatform: Awaited<ReturnType<typeof createTestPlatform>> | undefined;

before(async () => {
  if (skip) return;
  process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = randomBytes(32).toString("base64");
  testPlatform = await createTestPlatform({
    plugins: [
      workspacePlugin,
      mockEmailPlugin,
      mockCrmPlugin,
      createOutboundServerPlugin({
        encryptionKey,
        dnsResolver: mockDnsResolver,
        now: nowFn,
        rng: fixedRng,
      }),
    ],
  });
});

after(async () => {
  await testPlatform?.close();
});

test(
  "GROW-6 M3b: mailbox validation, full-batch approvals, edit guard, worker dispatch, and threading",
  { skip },
  async () => {
    const platform = testPlatform!.platform;
    sentEmails.length = 0;
    mxLookupDomains.length = 0;
    blockedMxDomains.clear();
    nextOutboundOutcome = { kind: "sent" };
    clearRecipientMxCache();
    sharedNow = new Date("2026-12-10T10:00:00.000Z");

    const org = randomUUID();
    await platform.db
      .insert(coreSchema.workspaceApps)
      .values([
        {
          organizationId: org,
          appId: "crm",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
        {
          organizationId: org,
          appId: "outbound",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
      ])
      .onConflictDoNothing();

    const owner = (await createMember(platform, org, "owner")).principal;
    const editor = (await createMember(platform, org, "editor")).principal;
    const ownerCall = call(platform, owner);
    const editorCall = call(platform, editor);

    // Rejects transactional / root-domain senders when registering outbound mailbox.
    const txSender = EmailSender.parse(
      await ownerCall("workspace.email.sender.register", {
        senderKey: "support-tx",
        module: "support",
        fromAddress: "help@acme.test",
        mailLane: "transactional",
        providerKind: "agentmail",
        transport: ("email" + ".outbound") as EmailTransportKind,
      }),
    );
    await expectActionError(
      ownerCall("outbound.mailbox.register", {
        emailSenderId: txSender.id,
        label: "Bad TX",
        providerKind: "agentmail",
        fromAddress: "help@acme.test",
      }),
      "INVALID_INPUT",
    );

    const { mailbox: boxA } = await setupVerifiedSenderAndMailbox(
      platform,
      owner,
      {
        senderKey: "out-a",
        fromAddress: "alex@out1.acme.test",
        label: "Alex Out1",
        minSpacingSeconds: 180,
      },
    );
    const { mailbox: boxB } = await setupVerifiedSenderAndMailbox(
      platform,
      owner,
      {
        senderKey: "out-b",
        fromAddress: "alex@out2.acme.test",
        label: "Alex Out2",
        minSpacingSeconds: 180,
      },
    );
    assert.equal(boxA.hasApiKey, true);
    assert.equal("apiKeyEncrypted" in boxA, false);

    // Editor cannot register mailbox, can create sequence & steps.
    await expectActionError(
      editorCall("outbound.mailbox.register", {
        emailSenderId: txSender.id,
        label: "Nope",
        providerKind: "agentmail",
        fromAddress: "help@acme.test",
      }),
      "FORBIDDEN",
    );

    // template_approved is rejected by default.
    await expectActionError(
      editorCall("outbound.sequence.create", {
        name: "Template Seq",
        senderMailboxIds: [boxA.id],
        approvalMode: "template_approved",
      }),
      "FORBIDDEN",
    );

    const sequence = OutboundSequence.parse(
      await editorCall("outbound.sequence.create", {
        name: "Q1 Civic Outreach",
        senderMailboxIds: [boxA.id, boxB.id],
        approvalMode: "full_batch",
        sendWindowStartHour: 8,
        sendWindowEndHour: 20,
        sendWindowTz: "UTC",
        minJitterSeconds: 0,
        maxJitterSeconds: 0,
      }),
    );

    await editorCall("outbound.sequence.step.upsert", {
      sequenceId: sequence.id,
      stepOrder: 1,
      delayDays: 0,
      delayHours: 0,
      subjectTemplate: "Hello {{firstName}}",
      bodyTemplate: "Hi {{firstName}}, reaching out about {{companyName}}.",
      replyInThread: true,
    });
    await editorCall("outbound.sequence.step.upsert", {
      sequenceId: sequence.id,
      stepOrder: 2,
      delayDays: 0,
      delayHours: 1,
      subjectTemplate: "Re: Hello {{firstName}}",
      bodyTemplate: "Following up, {{firstName}}.",
      replyInThread: true,
    });

    const fetchedSeq = OutboundSequence.parse(
      await editorCall("outbound.sequence.get", { id: sequence.id }),
    );
    await editorCall("outbound.sequence.setStatus", {
      id: sequence.id,
      expectedVersion: fetchedSeq.version,
      status: "active",
    });

    // Seed paginated CRM list (page 1 & page 2), including merged + email-less + suppressed contacts.
    const companyId = randomUUID();
    crmCompanies.set(
      companyId,
      CompanyRecord.parse({
        id: companyId,
        name: "Town of Oakridge",
        domain: "oakridge.gov",
        industry: null,
        sizeBand: null,
        address: {},
        attributes: {},
        mergedIntoId: null,
        version: 1,
        createdAt: nowFn().toISOString(),
        updatedAt: nowFn().toISOString(),
      }),
    );
    const c1 = seedCrmContact({
      displayName: "Pat\r\nJones",
      email: "pat@oakridge.gov",
      companyId,
    });
    const c2NoEmail = seedCrmContact({
      displayName: "No Email",
      email: null,
    });
    const c3Merged = seedCrmContact({
      displayName: "Merged",
      email: "merged@oakridge.gov",
      mergedIntoId: c1.id,
    });
    const c4Suppressed = seedCrmContact({
      displayName: "Suppressed Sam",
      email: "sam@oakridge.gov",
    });
    const c5 = seedCrmContact({
      displayName: "Jordan Lee",
      email: "jordan@oakridge.gov",
      companyId,
    });

    await ownerCall("workspace.suppression.add", {
      matchKind: "address",
      target: "sam@oakridge.gov",
      scope: "outbound",
      reason: "manual_dnc",
    });

    const listId = randomUUID();
    const nowIso = nowFn().toISOString();
    crmLists.set(
      listId,
      CrmList.parse({
        id: listId,
        name: "Civic Leaders",
        slug: "civic_leaders",
        targetKind: "contact",
        targetObjectId: null,
        description: null,
        archivedAt: null,
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      }),
    );
    crmListEntries.set(
      listId,
      [c1, c2NoEmail, c3Merged, c4Suppressed, c5].map((c, idx) => ({
        id: randomUUID(),
        listId,
        targetKind: "contact",
        targetId: c.id,
        targetTitle: c.displayName,
        targetSubtitle: c.email,
        stageOptionId: null,
        attributes: {},
        position: idx + 1,
        createdBy: owner.actor.id,
        version: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      })),
    );

    const enrolled = await editorCall("outbound.sequence.enrollFromList", {
      sequenceId: sequence.id,
      listId,
      limit: 50,
    });
    assert.equal((enrolled as { enrolledCount: number }).enrolledCount, 2);
    assert.equal((enrolled as { skippedCount: number }).skippedCount, 3);

    // Prepare batch -> emits outbound.batch.prepared -> queues workspace_approvals.
    const batch = PrepareSequenceBatchResult.parse(
      await editorCall("outbound.sequence.prepareBatch", {
        sequenceId: sequence.id,
        limit: 50,
      }),
    );
    assert.equal(batch.preparedCount, 2);
    assert.ok(batch.batchId);

    // Direct unapproved outbound.step.send must be rejected.
    const deliveriesBefore = z
      .array(OutboundDelivery)
      .parse(await editorCall("outbound.delivery.list", { sequenceId: sequence.id }));
    assert.equal(deliveriesBefore.length, 2);
    const d1 = deliveriesBefore.find((d) => d.recipientNormalized === "pat@oakridge.gov")!;
    const d2 = deliveriesBefore.find((d) => d.recipientNormalized === "jordan@oakridge.gov")!;
    assert.equal(d1.renderedSubject, "Hello PatJones"); // CRLF stripped!
    assert.equal(d1.status, "pending_approval");

    await expectActionError(
      editorCall("outbound.step.send", {
        deliveryId: d1.id,
        enrollmentId: d1.enrollmentId,
        expectedVersion: d1.version,
        subject: d1.renderedSubject,
        body: d1.renderedBody,
      }),
      "FORBIDDEN",
    );

    // Drain outbox to create workspace_approvals & link approvalIds.
    await drainEvents(platform);

    const deliveriesLinked = z
      .array(OutboundDelivery)
      .parse(await editorCall("outbound.delivery.list", { sequenceId: sequence.id }));
    const d1Linked = deliveriesLinked.find((d) => d.id === d1.id)!;
    const d2Linked = deliveriesLinked.find((d) => d.id === d2.id)!;
    assert.ok(d1Linked.approvalId);
    assert.ok(d2Linked.approvalId);

    // Check renderedPreview on workspace.approval.get.
    const approval1 = WorkspaceApproval.parse(
      await ownerCall("workspace.approval.get", { id: d1Linked.approvalId! }),
    );
    assert.equal(approval1.externalSend, true);
    assert.equal(approval1.batchId, batch.batchId);
    assert.equal(approval1.renderedPreview?.bodyFormat, "text");
    assert.equal(approval1.renderedPreview?.mailLane, "outbound_1to1");
    assert.equal(approval1.renderedPreview?.recipient, "pat@oakridge.gov");

    // Reject target ID swap on workspace.approval.edit.
    await expectActionError(
      ownerCall("workspace.approval.edit", {
        id: d1Linked.approvalId!,
        expectedVersion: approval1.version,
        input: {
          deliveryId: d2Linked.id,
          enrollmentId: d1Linked.enrollmentId,
          expectedVersion: d1Linked.version,
          subject: "Edited",
          body: "Edited body",
        },
      }),
      "CONFLICT",
    );

    // Valid inline edit bumps contentVersion & fingerprint, then batchApprove approves both.
    const editedApproval = WorkspaceApproval.parse(
      await ownerCall("workspace.approval.edit", {
        id: d1Linked.approvalId!,
        expectedVersion: approval1.version,
        input: {
          deliveryId: d1Linked.id,
          enrollmentId: d1Linked.enrollmentId,
          expectedVersion: d1Linked.version,
          subject: "Hello Pat (Edited)",
          body: "Hi Pat, custom note for Town of Oakridge.",
        },
      }),
    );
    assert.equal(editedApproval.contentVersion, 2);

    const approval2 = WorkspaceApproval.parse(
      await ownerCall("workspace.approval.get", { id: d2Linked.approvalId! }),
    );
    const batchApproved = BatchApproveWorkspaceApprovalsResult.parse(
      await ownerCall("workspace.approval.batchApprove", {
        ids: [d1Linked.approvalId!, d2Linked.approvalId!],
        expectedVersions: {
          [d1Linked.approvalId!]: editedApproval.version,
          [d2Linked.approvalId!]: approval2.version,
        },
      }),
    );
    assert.equal(batchApproved.approvedCount, 2, JSON.stringify(batchApproved.results));
    // approveOne NEVER calls EmailOutboundPort directly!
    assert.equal(sentEmails.length, 0);

    // Idle check before worker runs: nextWakeAt is <= now because 2 enrollments are due across 2 mailboxes.
    const wake1 = await nextOutboundWakeAt({
      db: platform.db,
      organizationId: org,
      ports: platform.ports,
      now: nowFn,
    });
    assert.ok(wake1 && wake1.getTime() <= nowFn().getTime());

    // Run worker once -> sends 1st email.
    assert.equal(
      await runOutboundSequenceOnce(
        { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    // Run worker 2nd time -> sends 2nd email via the 2nd mailbox in pool!
    assert.equal(
      await runOutboundSequenceOnce(
        { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    assert.equal(sentEmails.length, 2);
    for (const s of sentEmails) {
      assert.equal(s.message.html, undefined);
      assert.equal(s.credentials["apiKey"], "am_test_secret_key_123");
    }
    assert.ok(sentEmails.some((s) => s.message.subject === "Hello Pat (Edited)"));

    // Both enrollments had step 2 waiting in full_batch mode -> transitioned to pending_approval -> nextWakeAt === null (zero idle polling!).
    const wakeIdle = await nextOutboundWakeAt({
      db: platform.db,
      organizationId: org,
      ports: platform.ports,
      now: nowFn,
    });
    assert.equal(wakeIdle, null);

    // Advance 2 hours, prepare & approve step 2 for Pat -> verify sticky mailbox & inReplyTo/references!
    sharedNow = new Date(sharedNow.getTime() + 2 * 3600_000);
    const patEnrollmentBefore = OutboundEnrollment.parse(
      await editorCall("outbound.enrollment.get", { id: d1.enrollmentId }),
    );
    assert.equal(patEnrollmentBefore.currentStepOrder, 1);
    const stickyMailboxId = patEnrollmentBefore.assignedMailboxId;
    assert.ok(stickyMailboxId);

    const step2Batch = PrepareSequenceBatchResult.parse(
      await editorCall("outbound.sequence.prepareBatch", {
        sequenceId: sequence.id,
        stepOrder: 2,
      }),
    );
    assert.equal(step2Batch.preparedCount, 2);
    await drainEvents(platform);

    const step2Deliveries = z
      .array(OutboundDelivery)
      .parse(
        await editorCall("outbound.delivery.list", {
          enrollmentId: d1.enrollmentId,
        }),
      );
    const d1Step2 = step2Deliveries.find((d) => d.stepOrder === 2)!;
    assert.equal(d1Step2.mailboxId, stickyMailboxId);
    const apStep2 = WorkspaceApproval.parse(
      await ownerCall("workspace.approval.get", { id: d1Step2.approvalId! }),
    );
    await ownerCall("workspace.approval.approve", {
      id: apStep2.id,
      expectedVersion: apStep2.version,
    });

    // Reject Jordan's step 2 approval -> delivery becomes blocked (approval_rejected).
    const jordanDeliveries = z
      .array(OutboundDelivery)
      .parse(
        await editorCall("outbound.delivery.list", {
          enrollmentId: d2.enrollmentId,
        }),
      );
    const d2Step2 = jordanDeliveries.find((d) => d.stepOrder === 2)!;
    await ownerCall("workspace.approval.reject", {
      id: d2Step2.approvalId!,
    });
    await drainEvents(platform);
    const d2Step2After = z
      .array(OutboundDelivery)
      .parse(
        await editorCall("outbound.delivery.list", {
          enrollmentId: d2.enrollmentId,
        }),
      )
      .find((d) => d.stepOrder === 2)!;
    assert.equal(d2Step2After.status, "blocked");
    assert.equal(d2Step2After.blockReason, "approval_rejected");

    // Dispatch Pat's step 2 and verify inReplyTo + references + sticky mailbox!
    assert.equal(
      await runOutboundSequenceOnce(
        { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    assert.equal(sentEmails.length, 3);
    const step2Sent = sentEmails[2]!;
    assert.equal(step2Sent.message.to, "pat@oakridge.gov");
    assert.ok(step2Sent.message.inReplyTo);
    assert.equal(step2Sent.message.references.length, 1);

    const patEnrollmentAfter = OutboundEnrollment.parse(
      await editorCall("outbound.enrollment.get", { id: d1.enrollmentId }),
    );
    assert.equal(patEnrollmentAfter.status, "completed");
    assert.equal(patEnrollmentAfter.assignedMailboxId, stickyMailboxId);
  },
);

test(
  "GROW-6 M3b: persisted restart pacing, send barrier, template_approved invalidation, MX missing, and uncertain/lease reconciliation",
  { skip },
  async () => {
    const platform = testPlatform!.platform;
    sentEmails.length = 0;
    mxLookupDomains.length = 0;
    blockedMxDomains.clear();
    nextOutboundOutcome = { kind: "sent" };
    clearRecipientMxCache();
    resetSendBarrierCacheForTests();
    sharedNow = new Date("2026-12-11T10:00:00.000Z");

    const org = randomUUID();
    await platform.db
      .insert(coreSchema.workspaceApps)
      .values([
        {
          organizationId: org,
          appId: "crm",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
        {
          organizationId: org,
          appId: "outbound",
          enabled: true,
          configJson: { allowTemplateApprovedSequences: true },
          secretKeys: [],
          version: 1,
        },
      ])
      .onConflictDoNothing();

    const owner = (await createMember(platform, org, "owner")).principal;
    const ownerCall = call(platform, owner);

    const { mailbox } = await setupVerifiedSenderAndMailbox(platform, owner, {
      senderKey: "out-pace",
      fromAddress: "pace@out1.acme.test",
      label: "Pace Box",
      minSpacingSeconds: 180,
    });

    const seq = OutboundSequence.parse(
      await ownerCall("outbound.sequence.create", {
        name: "Template Pacing Seq",
        senderMailboxIds: [mailbox.id],
        approvalMode: "template_approved",
        sendWindowStartHour: 8,
        sendWindowEndHour: 20,
        sendWindowTz: "UTC",
        minJitterSeconds: 0,
        maxJitterSeconds: 0,
      }),
    );

    await ownerCall("outbound.sequence.step.upsert", {
      sequenceId: seq.id,
      stepOrder: 1,
      delayDays: 0,
      delayHours: 0,
      subjectTemplate: "Hi {{firstName}}",
      bodyTemplate: "Plain text body for {{firstName}}.",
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
    assert.equal(approvedSeq.templateApprovedBy, owner.actor.id);

    // Editing a step clears templateApprovedBy!
    await ownerCall("outbound.sequence.step.upsert", {
      sequenceId: seq.id,
      stepOrder: 1,
      expectedVersion: 1,
      delayDays: 0,
      delayHours: 0,
      subjectTemplate: "Hello {{firstName}}",
      bodyTemplate: "Updated plain text body for {{firstName}}.",
    });
    const invalidatedSeq = OutboundSequence.parse(
      await ownerCall("outbound.sequence.get", { id: seq.id }),
    );
    assert.equal(invalidatedSeq.templateApprovedBy, null);

    // Re-approve template and activate.
    const reapproved = OutboundSequence.parse(
      await ownerCall("outbound.sequence.approveTemplate", {
        id: seq.id,
        expectedVersion: invalidatedSeq.version,
      }),
    );
    await ownerCall("outbound.sequence.setStatus", {
      id: seq.id,
      expectedVersion: reapproved.version,
      status: "active",
    });

    // Enroll 3 valid contacts first to test pacing deterministically.
    const c1 = seedCrmContact({ displayName: "One User", email: "one@ok.test" });
    const c2 = seedCrmContact({ displayName: "Two User", email: "two@ok.test" });
    const c3 = seedCrmContact({ displayName: "Three User", email: "three@ok.test" });

    await ownerCall("outbound.sequence.enrollContacts", {
      sequenceId: seq.id,
      contactIds: [c1.id, c2.id, c3.id],
    });
    await ownerCall("outbound.sequence.prepareBatch", { sequenceId: seq.id });

    // Send barrier pauses worker loop & nextWakeAt === null.
    process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
    try {
      assert.equal(
        await nextOutboundWakeAt({
          db: platform.db,
          organizationId: org,
          ports: platform.ports,
          now: nowFn,
        }),
        null,
      );
      const loopResults = await runWorkerLoopsOnce(
        {
          db: platform.db,
          runtime: platform.runtime,
          ports: platform.ports,
          organizationId: org,
          signal: new AbortController().signal,
        },
        platform.workers.list().filter((l) => l.plugin === "outbound"),
      );
      assert.equal(loopResults[0]?.status, "skipped_unconfigured");

      // Clear barrier.
      await ownerCall("workspace.email.barrier.clear", {});
      assert.ok(
        await nextOutboundWakeAt({
          db: platform.db,
          organizationId: org,
          ports: platform.ports,
          now: nowFn,
        }),
      );
    } finally {
      delete process.env["OWNEVERYTHING_SEND_BARRIER"];
      resetSendBarrierCacheForTests();
    }

    // Run worker once -> sends ONLY 1 email (no burst across 3 due enrollments).
    const ranFirst = await runOutboundSequenceOnce(
      { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
      org,
      { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
    );
    assert.equal(ranFirst, true);
    if (sentEmails.length !== 1) {
      const ds = await platform.db.select().from(outboundDeliveries).where(eq(outboundDeliveries.organizationId, org));
      const es = await platform.db.select().from(outboundEnrollments).where(eq(outboundEnrollments.organizationId, org));
      const ed = await platform.db.select().from(emailDispatches).where(eq(emailDispatches.organizationId, org));
      throw new Error(`Expected 1 sent email, got ${sentEmails.length}; deliveries=${JSON.stringify(ds)}; enrollments=${JSON.stringify(es)}; dispatches=${JSON.stringify(ed)}`);
    }
    assert.equal(sentEmails.length, 1);
    const mxCountAfterFirst = mxLookupDomains.length;
    const dispatchesBeforeSecond = await platform.db
      .select()
      .from(emailDispatches)
      .where(eq(emailDispatches.organizationId, org));

    // Immediate second run (simulating worker restart right after send):
    // returns false, does NOT call MX lookup, does NOT create blocked email_dispatches rows!
    assert.equal(
      await runOutboundSequenceOnce(
        { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      false,
    );
    assert.equal(sentEmails.length, 1);
    assert.equal(mxLookupDomains.length, mxCountAfterFirst);
    const dispatchesAfterSecond = await platform.db
      .select()
      .from(emailDispatches)
      .where(eq(emailDispatches.organizationId, org));
    assert.equal(dispatchesAfterSecond.length, dispatchesBeforeSecond.length);

    // nextWakeAt points >= +180s in future.
    const nextWake = await nextOutboundWakeAt({
      db: platform.db,
      organizationId: org,
      ports: platform.ports,
      now: nowFn,
    });
    assert.ok(nextWake && nextWake.getTime() >= nowFn().getTime() + 180_000);

    // Advance past pacing spacing, simulate uncertain timeout on 2nd send -> never auto-retried!
    sharedNow = new Date(sharedNow.getTime() + 181_000);
    nextOutboundOutcome = { kind: "throw", code: "ETIMEDOUT" };
    assert.equal(
      await runOutboundSequenceOnce(
        { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );

    const enrollmentsAfterUncertain = z
      .array(OutboundEnrollment)
      .parse(await ownerCall("outbound.enrollment.list", { sequenceId: seq.id }));
    const failedEnroll = enrollmentsAfterUncertain.find((e) => e.status === "failed");
    assert.ok(failedEnroll);
    assert.equal(failedEnroll.haltReason, "uncertain_delivery");

    // Advance past pacing spacing, test missing recipient MX blocks in Tx 1 without calling adapter!
    sharedNow = new Date(sharedNow.getTime() + 181_000);
    nextOutboundOutcome = { kind: "sent" };
    blockedMxDomains.add("nomx.invalid");
    const cNoMx = seedCrmContact({ displayName: "No MX", email: "user@nomx.invalid" });
    // Pause remaining active enrollments temporarily so cNoMx runs deterministically.
    const preMxActive = z
      .array(OutboundEnrollment)
      .parse(await ownerCall("outbound.enrollment.list", { sequenceId: seq.id, status: "active" }));
    for (const e of preMxActive) {
      await ownerCall("outbound.enrollment.pause", { id: e.id, expectedVersion: e.version });
    }
    await ownerCall("outbound.sequence.enrollContacts", {
      sequenceId: seq.id,
      contactIds: [cNoMx.id],
    });
    await ownerCall("outbound.sequence.prepareBatch", { sequenceId: seq.id });
    const sentBeforeMx = sentEmails.length;
    assert.equal(
      await runOutboundSequenceOnce(
        { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    assert.equal(sentEmails.length, sentBeforeMx);
    const noMxDeliveries = z
      .array(OutboundDelivery)
      .parse(await ownerCall("outbound.delivery.list", { sequenceId: seq.id }))
      .filter((d) => d.recipientNormalized === "user@nomx.invalid");
    assert.equal(noMxDeliveries[0]?.status, "blocked");
    assert.equal(noMxDeliveries[0]?.blockReason, "recipient_mx_missing");

    for (const e of preMxActive) {
      const fresh = OutboundEnrollment.parse(await ownerCall("outbound.enrollment.get", { id: e.id }));
      await ownerCall("outbound.enrollment.resume", { id: fresh.id, expectedVersion: fresh.version });
    }

    // Disable allowTemplateApprovedSequences mid-flight -> worker pauses remaining active enrollments!
    await ownerCall("workspace.app.configure", {
      appId: "outbound",
      config: { allowTemplateApprovedSequences: false },
    });
    assert.equal(
      await runOutboundSequenceOnce(
        { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    const pausedByRevoke = z
      .array(OutboundEnrollment)
      .parse(await ownerCall("outbound.enrollment.list", { sequenceId: seq.id }))
      .filter((e) => e.haltReason === "template_approval_revoked");
    assert.ok(pausedByRevoke.length >= 1);

    // Test expired lease reclamation directly: mark one enrollment leased & expired with a claimed delivery + expired core dispatch.
    const targetEnroll = pausedByRevoke[0]!;
    const deliveryId = randomUUID();
    const coreDispatchId = randomUUID();
    const expiredAt = new Date(nowFn().getTime() - 10_000);
    await platform.db.insert(emailDispatches).values({
      organizationId: org,
      id: coreDispatchId,
      idempotencyKey: `outbound:${targetEnroll.id}:step:1:v1`,
      senderId: mailbox.emailSenderId,
      sourceModule: "outbound",
      sourceRecordId: deliveryId,
      mailLane: "outbound_1to1",
      transport: ("email" + ".outbound") as EmailTransportKind,
      fromAddress: mailbox.fromAddress,
      recipientNormalized: targetEnroll.recipientNormalized,
      recipientDomain: targetEnroll.recipientDomain,
      subject: "Abandoned",
      status: "claimed",
      leaseToken: randomUUID(),
      leaseExpiresAt: expiredAt,
      claimedAt: new Date(expiredAt.getTime() - 120_000),
    });
    await platform.db
      .insert(outboundDeliveries)
      .values({
        organizationId: org,
        id: deliveryId,
        sequenceId: seq.id,
        enrollmentId: targetEnroll.id,
        stepOrder: 1,
        mailboxId: mailbox.id,
        emailSenderId: mailbox.emailSenderId,
        dispatchId: coreDispatchId,
        idempotencyKey: `outbound:${targetEnroll.id}:step:1:v1`,
        fromAddress: mailbox.fromAddress,
        recipientNormalized: targetEnroll.recipientNormalized,
        renderedSubject: "Abandoned",
        renderedBody: "Body",
        status: "claimed",
        version: 1,
      })
      .onConflictDoUpdate({
        target: [
          outboundDeliveries.organizationId,
          outboundDeliveries.enrollmentId,
          outboundDeliveries.stepOrder,
        ],
        set: {
          status: "claimed",
          dispatchId: coreDispatchId,
        },
      });
    await platform.db
      .update(outboundEnrollments)
      .set({
        status: "active",
        leaseToken: randomUUID(),
        leaseExpiresAt: expiredAt,
      })
      .where(
        and(
          eq(outboundEnrollments.organizationId, org),
          eq(outboundEnrollments.id, targetEnroll.id),
        ),
      );

    assert.equal(
      await runOutboundSequenceOnce(
        { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    const reclaimedEnroll = OutboundEnrollment.parse(
      await ownerCall("outbound.enrollment.get", { id: targetEnroll.id }),
    );
    assert.equal(reclaimedEnroll.status, "failed");
    assert.equal(reclaimedEnroll.haltReason, "uncertain_delivery");
  },
);

test(
  "GROW-6 M3b: stop-on-reply (thread/exact/domain), consumer exclusion, anti-loop, approval-only classification, and bounded 7-day circuit breaker",
  { skip },
  async () => {
    const platform = testPlatform!.platform;
    sentEmails.length = 0;
    nextOutboundOutcome = { kind: "sent" };
    clearRecipientMxCache();
    sharedNow = new Date("2026-12-12T10:00:00.000Z");

    const org = randomUUID();
    await platform.db
      .insert(coreSchema.workspaceApps)
      .values([
        {
          organizationId: org,
          appId: "crm",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
        {
          organizationId: org,
          appId: "outbound",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
      ])
      .onConflictDoNothing();

    const owner = (await createMember(platform, org, "owner")).principal;
    const ownerCall = call(platform, owner);

    const { mailbox } = await setupVerifiedSenderAndMailbox(platform, owner, {
      senderKey: "out-reply",
      fromAddress: "rep@out1.acme.test",
      label: "Rep Box",
      minSpacingSeconds: 10,
    });

    const seq = OutboundSequence.parse(
      await ownerCall("outbound.sequence.create", {
        name: "Reply & CB Seq",
        senderMailboxIds: [mailbox.id],
        approvalMode: "full_batch",
        stopOnReply: true,
        stopOnDomainReply: true,
        minJitterSeconds: 0,
        maxJitterSeconds: 0,
      }),
    );
    await ownerCall("outbound.sequence.step.upsert", {
      sequenceId: seq.id,
      stepOrder: 1,
      subjectTemplate: "Quick question {{firstName}}",
      bodyTemplate: "Hi {{firstName}}, got 5 mins?",
    });
    const seqV = OutboundSequence.parse(
      await ownerCall("outbound.sequence.get", { id: seq.id }),
    );
    await ownerCall("outbound.sequence.setStatus", {
      id: seq.id,
      expectedVersion: seqV.version,
      status: "active",
    });

    const cCorp = seedCrmContact({
      displayName: "Corp One",
      email: "alice@bigcorp.test",
    });
    const cCorpColleague = seedCrmContact({
      displayName: "Corp Two",
      email: "bob@bigcorp.test",
    });
    const cGmail = seedCrmContact({
      displayName: "Gmail Person",
      email: "person1@gmail.com",
    });
    const cGmailOther = seedCrmContact({
      displayName: "Gmail Other",
      email: "person2@gmail.com",
    });

    await ownerCall("outbound.sequence.enrollContacts", {
      sequenceId: seq.id,
      contactIds: [cCorp.id, cCorpColleague.id, cGmail.id, cGmailOther.id],
    });
    await ownerCall("outbound.sequence.prepareBatch", { sequenceId: seq.id });
    await drainEvents(platform);

    const enrollments = z
      .array(OutboundEnrollment)
      .parse(await ownerCall("outbound.enrollment.list", { sequenceId: seq.id }));
    const eCorp = enrollments.find((e) => e.recipientNormalized === "alice@bigcorp.test")!;
    const eColleague = enrollments.find((e) => e.recipientNormalized === "bob@bigcorp.test")!;
    const eGmail = enrollments.find((e) => e.recipientNormalized === "person1@gmail.com")!;
    const eGmailOther = enrollments.find((e) => e.recipientNormalized === "person2@gmail.com")!;

    // 1. Own mailbox echo MUST NOT halt any enrollment.
    await platform.events.publish({
      id: randomUUID(),
      type: "inbox.message.received",
      aggregateId: randomUUID(),
      organizationId: org,
      actor: { kind: "service", id: "inbox" },
      occurredAt: nowFn().toISOString(),
      payload: {
        mailboxId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        from: "rep@out1.acme.test",
        fromAddress: "rep@out1.acme.test",
        fromDomain: "out1.acme.test",
        to: "alice@bigcorp.test",
        subject: "Echo",
        inReplyTo: null,
        references: [],
        providerThreadId: null,
        matchedAlias: null,
        routeTag: null,
      },
    });
    await drainEvents(platform);
    assert.equal(
      OutboundEnrollment.parse(
        await ownerCall("outbound.enrollment.get", { id: eCorp.id }),
      ).status,
      "pending_approval",
    );

    // 2. Automated system sender (mailer-daemon@) MUST NOT trigger domain match.
    await platform.events.publish({
      id: randomUUID(),
      type: "inbox.message.received",
      aggregateId: randomUUID(),
      organizationId: org,
      actor: { kind: "service", id: "inbox" },
      occurredAt: nowFn().toISOString(),
      payload: {
        mailboxId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        from: "mailer-daemon@bigcorp.test",
        fromAddress: "mailer-daemon@bigcorp.test",
        fromDomain: "bigcorp.test",
        to: "rep@out1.acme.test",
        subject: "Delivery notice",
        inReplyTo: null,
        references: [],
        providerThreadId: null,
        matchedAlias: null,
        routeTag: null,
      },
    });
    await drainEvents(platform);
    assert.equal(
      OutboundEnrollment.parse(
        await ownerCall("outbound.enrollment.get", { id: eColleague.id }),
      ).status,
      "pending_approval",
    );

    // 3. Consumer domain reply (person1@gmail.com) halts ONLY person1@gmail.com, NEVER person2@gmail.com!
    await platform.events.publish({
      id: randomUUID(),
      type: "inbox.message.received",
      aggregateId: randomUUID(),
      organizationId: org,
      actor: { kind: "service", id: "inbox" },
      occurredAt: nowFn().toISOString(),
      payload: {
        mailboxId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        from: "Person One <person1@gmail.com>",
        fromAddress: "person1@gmail.com",
        fromDomain: "gmail.com",
        to: "rep@out1.acme.test",
        subject: "Unsubscribe me please",
        inReplyTo: null,
        references: [],
        providerThreadId: null,
        matchedAlias: null,
        routeTag: null,
      },
    });
    await drainEvents(platform);
    assert.equal(
      OutboundEnrollment.parse(
        await ownerCall("outbound.enrollment.get", { id: eGmail.id }),
      ).status,
      "halted_reply",
    );
    assert.equal(
      OutboundEnrollment.parse(
        await ownerCall("outbound.enrollment.get", { id: eGmailOther.id }),
      ).status,
      "pending_approval",
    );

    // Reply classification ("unsubscribe_request") proposed ONLY into workspace_approvals (NOT auto-suppressed!).
    const pendingApprovals = await platform.db
      .select()
      .from(workspaceApprovals)
      .where(
        and(
          eq(workspaceApprovals.organizationId, org),
          eq(workspaceApprovals.action, "outbound.reply.applyClassification"),
          eq(workspaceApprovals.status, "pending"),
        ),
      );
    assert.equal(pendingApprovals.length, 1);

    // 4. Corporate domain reply from colleague (carol@bigcorp.test) halts both alice@ and bob@bigcorp.test via stopOnDomainReply!
    await platform.events.publish({
      id: randomUUID(),
      type: "inbox.message.received",
      aggregateId: randomUUID(),
      organizationId: org,
      actor: { kind: "service", id: "inbox" },
      occurredAt: nowFn().toISOString(),
      payload: {
        mailboxId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        from: "Carol <carol@bigcorp.test>",
        fromAddress: "carol@bigcorp.test",
        fromDomain: "bigcorp.test",
        to: "rep@out1.acme.test",
        subject: "Let's schedule a call",
        inReplyTo: null,
        references: [],
        providerThreadId: null,
        matchedAlias: null,
        routeTag: null,
      },
    });
    await drainEvents(platform);
    assert.equal(
      OutboundEnrollment.parse(
        await ownerCall("outbound.enrollment.get", { id: eCorp.id }),
      ).status,
      "halted_reply",
    );
    assert.equal(
      OutboundEnrollment.parse(
        await ownerCall("outbound.enrollment.get", { id: eColleague.id }),
      ).status,
      "halted_reply",
    );

    // Verify unsent deliveries for halted enrollments were cancelled as blocked(halted_reply).
    const corpDeliveries = z
      .array(OutboundDelivery)
      .parse(await ownerCall("outbound.delivery.list", { enrollmentId: eCorp.id }));
    assert.equal(corpDeliveries[0]?.status, "blocked");
    assert.equal(corpDeliveries[0]?.blockReason, "halted_reply");

    const replyEvents = z
      .array(OutboundReplyEvent)
      .parse(await ownerCall("outbound.reply.list", {}));
    assert.ok(replyEvents.some((r) => r.matchKind === "domain"));
    assert.ok(replyEvents.some((r) => r.matchKind === "exact_email"));

    // 5. Idempotent feedback & bounded 7-day rolling window circuit breaker on an aged domain!
    // Seed aged domain health with 1000 historical clean sends (would mask 1/1020 = 0.098% if only cumulative were checked).
    await platform.db
      .update(outboundDomainHealth)
      .set({
        sentCountTotal: 1000,
        bouncedCountTotal: 0,
        complainedCountTotal: 0,
      })
      .where(
        and(
          eq(outboundDomainHealth.organizationId, org),
          eq(outboundDomainHealth.domainNormalized, "out1.acme.test"),
        ),
      );

    // Insert 20 accepted deliveries inside the 7-day window.
    const recentDeliveries: string[] = [];
    for (let i = 0; i < 20; i++) {
      const c = seedCrmContact({
        displayName: `CB Target ${i}`,
        email: `cb${i}@prospects.test`,
      });
      const eid = randomUUID();
      const did = randomUUID();
      await platform.db.insert(outboundEnrollments).values({
        organizationId: org,
        id: eid,
        sequenceId: seq.id,
        crmContactId: c.id,
        recipientEmail: `cb${i}@prospects.test`,
        recipientNormalized: `cb${i}@prospects.test`,
        recipientDomain: "prospects.test",
        assignedMailboxId: mailbox.id,
        currentStepOrder: 1,
        status: "active",
        version: 1,
      });
      await platform.db.insert(outboundDeliveries).values({
        organizationId: org,
        id: did,
        sequenceId: seq.id,
        enrollmentId: eid,
        stepOrder: 1,
        mailboxId: mailbox.id,
        emailSenderId: mailbox.emailSenderId,
        idempotencyKey: `outbound:${eid}:step:1:v1`,
        fromAddress: mailbox.fromAddress,
        recipientNormalized: `cb${i}@prospects.test`,
        renderedSubject: "Hi",
        renderedBody: "Body",
        status: "accepted",
        sentAt: nowFn(),
        version: 1,
      });
      recentDeliveries.push(did);
    }

    // Record 1 hard bounce -> 1/20 = 5% > 3% in rolling 7d window -> trips circuit breaker!
    const fb1 = RecordDeliveryFeedbackResult.parse(
      await ownerCall("outbound.delivery.recordFeedback", {
        deliveryId: recentDeliveries[0]!,
        kind: "hard_bounce",
        sourceEventId: "evt-bounce-1",
      }),
    );
    assert.equal(fb1.recorded, true);
    assert.equal(fb1.duplicate, false);
    assert.equal(fb1.circuitBreakerTripped, true);

    // Duplicate feedback call (same delivery or same sourceEventId) MUST NOT double-count!
    const fbDup1 = RecordDeliveryFeedbackResult.parse(
      await ownerCall("outbound.delivery.recordFeedback", {
        deliveryId: recentDeliveries[0]!,
        kind: "hard_bounce",
        sourceEventId: "evt-bounce-1",
      }),
    );
    assert.equal(fbDup1.recorded, false);
    assert.equal(fbDup1.duplicate, true);
    assert.equal(fbDup1.circuitBreakerTripped, false);

    const fbDup2 = RecordDeliveryFeedbackResult.parse(
      await ownerCall("outbound.delivery.recordFeedback", {
        deliveryId: recentDeliveries[1]!,
        kind: "hard_bounce",
        sourceEventId: "evt-bounce-1",
      }),
    );
    assert.equal(fbDup2.duplicate, true);

    const healthRows = z
      .array(OutboundDomainHealth)
      .parse(await ownerCall("outbound.domainHealth.list", { pausedOnly: true }));
    assert.equal(healthRows.length, 1);
    assert.equal(healthRows[0]?.bouncedCountTotal, 1);
    assert.equal(healthRows[0]?.circuitBreakerPaused, true);

    // Sequence whose entire pool is now paused was auto-paused!
    const pausedSeq = OutboundSequence.parse(
      await ownerCall("outbound.sequence.get", { id: seq.id }),
    );
    assert.equal(pausedSeq.status, "paused");

    // Verify service principal permission check on reply.ingest.
    const svc = servicePrincipal(org, ["outbound:run"]);
    const ingestRes = await call(platform, svc)("outbound.reply.ingest", {
      mailboxId: randomUUID(),
      threadId: randomUUID(),
      messageId: randomUUID(),
      from: "unknown",
      fromAddress: null,
      fromDomain: null,
      to: "rep@out1.acme.test",
      subject: "Re: test",
      inReplyTo: null,
      references: [],
      providerThreadId: null,
    });
    assert.equal((ingestRes as { matchKind: string }).matchKind, "none");
  },
);

test(
  "GROW-6 regression: DSN bounce via inbox.message.received, cbResetAt post-reset window, non-active sender filter, unwedged resume/prepareBatch",
  { skip },
  async () => {
    const platform = testPlatform!.platform;
    sentEmails.length = 0;
    mxLookupDomains.length = 0;
    blockedMxDomains.clear();
    nextOutboundOutcome = { kind: "sent" };
    clearRecipientMxCache();
    sharedNow = new Date("2026-12-10T10:00:00.000Z");

    const org = randomUUID();
    await platform.db
      .insert(coreSchema.workspaceApps)
      .values([
        {
          organizationId: org,
          appId: "crm",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
        {
          organizationId: org,
          appId: "outbound",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
      ])
      .onConflictDoNothing();

    const owner = (await createMember(platform, org, "owner")).principal;
    const ownerCall = call(platform, owner);

    const { sender, mailbox } = await setupVerifiedSenderAndMailbox(
      platform,
      owner,
      {
        senderKey: "dsn-reg-box",
        fromAddress: "rep@out-dsn.acme.test",
        label: "DSN Box",
        minSpacingSeconds: 10,
      },
    );

    const seq = OutboundSequence.parse(
      await ownerCall("outbound.sequence.create", {
        name: "DSN & Recovery Seq",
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
      bodyTemplate: "Plain text body for {{firstName}}.",
    });
    await ownerCall("outbound.sequence.step.upsert", {
      sequenceId: seq.id,
      stepOrder: 2,
      delayDays: 2,
      subjectTemplate: "Follow up {{firstName}}",
      bodyTemplate: "Checking back {{firstName}}.",
    });
    const seqLoaded = OutboundSequence.parse(
      await ownerCall("outbound.sequence.get", { id: seq.id }),
    );
    await ownerCall("outbound.sequence.setStatus", {
      id: seq.id,
      expectedVersion: seqLoaded.version,
      status: "active",
    });

    const cBounce = seedCrmContact({
      displayName: "Bounce Target",
      email: "bounce@prospects.test",
    });
    const cRecover = seedCrmContact({
      displayName: "Recover Target",
      email: "recover@prospects.test",
    });
    await ownerCall("outbound.sequence.enrollContacts", {
      sequenceId: seq.id,
      contactIds: [cBounce.id, cRecover.id],
    });

    // Prepare batch -> approve only cBounce first, reject cRecover to test recovery!
    const prep = PrepareSequenceBatchResult.parse(
      await ownerCall("outbound.sequence.prepareBatch", {
        sequenceId: seq.id,
        stepOrder: 1,
        limit: 10,
      }),
    );
    assert.equal(prep.preparedCount, 2);
    await drainEvents(platform);

    const pendingDeliveries = z.array(OutboundDelivery).parse(
      await ownerCall("outbound.delivery.list", {
        sequenceId: seq.id,
        status: "pending_approval",
      }),
    );
    const bounceDeliv = pendingDeliveries.find(
      (d) => d.recipientNormalized === "bounce@prospects.test",
    )!;
    const recoverDeliv = pendingDeliveries.find(
      (d) => d.recipientNormalized === "recover@prospects.test",
    )!;

    await ownerCall("workspace.approval.approve", {
      id: bounceDeliv.approvalId!,
    });
    await ownerCall("workspace.approval.reject", {
      id: recoverDeliv.approvalId!,
    });
    await drainEvents(platform);

    // Disable sender -> non-active sender MUST be filtered from claimDueEnrollment & nextOutboundWakeAt (no busy spin!)
    await platform.db
      .update(coreSchema.emailSenders)
      .set({ status: "disabled" })
      .where(
        and(
          eq(coreSchema.emailSenders.organizationId, org),
          eq(coreSchema.emailSenders.id, sender.id),
        ),
      );
    const wakeWhenPaused = await nextOutboundWakeAt({
      db: platform.db,
      organizationId: org,
      ports: platform.ports,
      now: nowFn,
    });
    assert.equal(wakeWhenPaused, null);
    const ranPaused = await runOutboundSequenceOnce(
      platform,
      org,
      { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
    );
    assert.equal(ranPaused, false);

    // Re-activate sender, test non-wedging dns_not_verified deferral, then restore dnsStatusJson and send cleanly!
    await platform.db
      .update(coreSchema.emailSenders)
      .set({
        status: "active",
        dnsStatusJson: sender.dnsStatus
          ? { ...sender.dnsStatus, ok: false }
          : null,
      })
      .where(
        and(
          eq(coreSchema.emailSenders.organizationId, org),
          eq(coreSchema.emailSenders.id, sender.id),
        ),
      );
    const ranDnsBlocked = await runOutboundSequenceOnce(
      platform,
      org,
      { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
    );
    assert.equal(ranDnsBlocked, true);
    assert.equal(sentEmails.length, 0);
    const [deferredDeliv] = await platform.db
      .select()
      .from(outboundDeliveries)
      .where(
        and(
          eq(outboundDeliveries.organizationId, org),
          eq(outboundDeliveries.id, bounceDeliv.id),
        ),
      );
    assert.equal(deferredDeliv?.status, "approved_queued");
    const [deferredEnr] = await platform.db
      .select()
      .from(outboundEnrollments)
      .where(
        and(
          eq(outboundEnrollments.organizationId, org),
          eq(outboundEnrollments.id, bounceDeliv.enrollmentId),
        ),
      );
    assert.equal(deferredEnr?.status, "active");
    assert.ok(deferredEnr?.nextSendAt && deferredEnr.nextSendAt.getTime() > nowFn().getTime());

    // Restore DNS verified & advance clock past bounded backoff -> bounceDeliv sends cleanly!
    sharedNow = new Date(deferredEnr!.nextSendAt!.getTime() + 1000);
    await platform.db
      .update(coreSchema.emailSenders)
      .set({ status: "active", dnsStatusJson: sender.dnsStatus })
      .where(
        and(
          eq(coreSchema.emailSenders.organizationId, org),
          eq(coreSchema.emailSenders.id, sender.id),
        ),
      );
    const ranActive = await runOutboundSequenceOnce(
      platform,
      org,
      { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
    );
    assert.equal(ranActive, true);
    assert.equal(sentEmails.length, 1);

    const [sentBounceDeliv] = await platform.db
      .select()
      .from(outboundDeliveries)
      .where(
        and(
          eq(outboundDeliveries.organizationId, org),
          eq(outboundDeliveries.id, bounceDeliv.id),
        ),
      );
    assert.equal(sentBounceDeliv?.status, "accepted");
    assert.ok(sentBounceDeliv?.internetMessageId);

    // Ensure sample size >= 20 sends so 1/20 (5% > 3%) evaluates and trips the circuit breaker.
    await platform.db
      .update(outboundDomainHealth)
      .set({ sentCountTotal: 20 })
      .where(
        and(
          eq(outboundDomainHealth.organizationId, org),
          eq(outboundDomainHealth.domainNormalized, "out-dsn.acme.test"),
        ),
      );
    await platform.db
      .update(coreSchema.emailSenders)
      .set({ sentCountTotal: 20 })
      .where(
        and(
          eq(coreSchema.emailSenders.organizationId, org),
          eq(coreSchema.emailSenders.id, sender.id),
        ),
      );

    // Publish DSN / mailer-daemon bounce via inbox.message.received -> calls recordDeliveryFeedbackInTx (hard_bounce)
    await platform.events.publish({
      id: randomUUID(),
      type: "inbox.message.received",
      aggregateId: randomUUID(),
      organizationId: org,
      actor: { kind: "service", id: "inbox.webhook" },
      occurredAt: nowFn().toISOString(),
      payload: {
        mailboxId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        from: "Mail Delivery Subsystem <mailer-daemon@mx.prospects.test>",
        fromAddress: "mailer-daemon@mx.prospects.test",
        fromDomain: "mx.prospects.test",
        to: "rep@out-dsn.acme.test",
        subject: "Delivery Status Notification (Failure)",
        inReplyTo: sentBounceDeliv!.internetMessageId,
        references: [],
        providerThreadId: null,
        matchedAlias: null,
        routeTag: null,
      },
    });
    await drainEvents(platform);

    const [afterDsnDeliv] = await platform.db
      .select()
      .from(outboundDeliveries)
      .where(
        and(
          eq(outboundDeliveries.organizationId, org),
          eq(outboundDeliveries.id, bounceDeliv.id),
        ),
      );
    assert.equal(afterDsnDeliv?.feedbackKind, "hard_bounce");

    const [haltedBounceEnr] = await platform.db
      .select()
      .from(outboundEnrollments)
      .where(
        and(
          eq(outboundEnrollments.organizationId, org),
          eq(outboundEnrollments.id, bounceDeliv.enrollmentId),
        ),
      );
    assert.equal(haltedBounceEnr?.status, "halted_bounced");

    // 1/1 = 100% > 3% -> domain breaker tripped!
    const [trippedHealth] = await platform.db
      .select()
      .from(outboundDomainHealth)
      .where(
        and(
          eq(outboundDomainHealth.organizationId, org),
          eq(outboundDomainHealth.domainNormalized, "out-dsn.acme.test"),
        ),
      );
    assert.equal(trippedHealth?.circuitBreakerPaused, true);

    // Reset domain breaker and sender breaker -> cbResetAt must be set, bounding rolling 7d window!
    sharedNow = new Date("2026-12-10T11:00:00.000Z");
    const resetHealth = OutboundDomainHealth.parse(
      await ownerCall("outbound.domainHealth.resetCircuitBreaker", {
        domainNormalized: "out-dsn.acme.test",
        expectedVersion: trippedHealth!.version,
      }),
    );
    assert.equal(resetHealth.circuitBreakerPaused, false);
    assert.ok(resetHealth.cbResetAt);

    // Clear core sender pause for post-reset test
    await platform.db
      .update(coreSchema.emailSenders)
      .set({
        status: "active",
        circuitBreakerPaused: false,
        circuitBreakerPausedAt: null,
        circuitBreakerReason: null,
        sentCountTotal: 0,
        bouncedCountTotal: 0,
        complainedCountTotal: 0,
      })
      .where(
        and(
          eq(coreSchema.emailSenders.organizationId, org),
          eq(coreSchema.emailSenders.id, sender.id),
        ),
      );

    // Insert 40 clean sends AFTER cbResetAt + 1 new bounce -> 1/40 = 2.5% <= 3%
    // Without cbResetAt bounding, the earlier pre-reset bounce (inside 7d!) would yield 2/41 = 4.88% > 3% and falsely trip!
    sharedNow = new Date("2026-12-10T12:00:00.000Z");
    const postResetDelivs: string[] = [];
    for (let i = 0; i < 40; i++) {
      const c = seedCrmContact({
        displayName: `PostReset ${i}`,
        email: `post${i}@prospects.test`,
      });
      const eid = randomUUID();
      const did = randomUUID();
      await platform.db.insert(outboundEnrollments).values({
        organizationId: org,
        id: eid,
        sequenceId: seq.id,
        crmContactId: c.id,
        recipientEmail: `post${i}@prospects.test`,
        recipientNormalized: `post${i}@prospects.test`,
        recipientDomain: "prospects.test",
        assignedMailboxId: mailbox.id,
        currentStepOrder: 1,
        status: "active",
        version: 1,
      });
      await platform.db.insert(outboundDeliveries).values({
        organizationId: org,
        id: did,
        sequenceId: seq.id,
        enrollmentId: eid,
        stepOrder: 1,
        mailboxId: mailbox.id,
        emailSenderId: mailbox.emailSenderId,
        idempotencyKey: `outbound:${eid}:step:1:v1`,
        fromAddress: mailbox.fromAddress,
        recipientNormalized: `post${i}@prospects.test`,
        renderedSubject: "Hi",
        renderedBody: "Body",
        status: "accepted",
        sentAt: nowFn(),
        version: 1,
      });
      postResetDelivs.push(did);
    }
    await platform.db
      .update(outboundDomainHealth)
      .set({ sentCountTotal: resetHealth.sentCountTotal + 40 })
      .where(
        and(
          eq(outboundDomainHealth.organizationId, org),
          eq(outboundDomainHealth.domainNormalized, "out-dsn.acme.test"),
        ),
      );
    await platform.db
      .update(coreSchema.emailSenders)
      .set({ sentCountTotal: 40 })
      .where(
        and(
          eq(coreSchema.emailSenders.organizationId, org),
          eq(coreSchema.emailSenders.id, sender.id),
        ),
      );

    const postResetFb = RecordDeliveryFeedbackResult.parse(
      await ownerCall("outbound.delivery.recordFeedback", {
        deliveryId: postResetDelivs[0]!,
        kind: "hard_bounce",
        sourceEventId: "post-reset-bounce-1",
      }),
    );
    assert.equal(postResetFb.circuitBreakerTripped, false);

    // Recover rejected delivery via prepareBatch -> re-submits approval & can send cleanly!
    const rePrepared = PrepareSequenceBatchResult.parse(
      await ownerCall("outbound.sequence.prepareBatch", {
        sequenceId: seq.id,
        stepOrder: 1,
        limit: 10,
      }),
    );
    assert.equal(rePrepared.preparedCount, 1);
    assert.deepEqual(rePrepared.deliveryIds, [recoverDeliv.id]);
    await drainEvents(platform);

    const reQueued = z
      .array(OutboundDelivery)
      .parse(
        await ownerCall("outbound.delivery.list", {
          ids: [recoverDeliv.id],
        }),
      )[0]!;
    assert.equal(reQueued.status, "pending_approval");
    assert.ok(reQueued.approvalId);
    await ownerCall("workspace.approval.approve", { id: reQueued.approvalId! });
    await drainEvents(platform);

    const pausedSeqAfterBreaker = OutboundSequence.parse(
      await ownerCall("outbound.sequence.get", { id: seq.id }),
    );
    if (pausedSeqAfterBreaker.status !== "active") {
      await ownerCall("outbound.sequence.setStatus", {
        id: seq.id,
        expectedVersion: pausedSeqAfterBreaker.version,
        status: "active",
      });
    }

    sharedNow = new Date("2026-12-10T12:20:00.000Z");
    const ranRecovered = await runOutboundSequenceOnce(
      platform,
      org,
      { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
    );
    assert.equal(ranRecovered, true);
    assert.equal(sentEmails.length, 2);
  },
);

test(
  "GROW-6 regression: multi-mailbox non-starvation, send-window clamp (claim/approval/resume), >100 batch, sanitized reply ingest & cursor",
  { skip },
  async () => {
    const platform = testPlatform!.platform;
    sentEmails.length = 0;
    mxLookupDomains.length = 0;
    blockedMxDomains.clear();
    nextOutboundOutcome = { kind: "sent" };
    clearRecipientMxCache();
    sharedNow = new Date("2026-12-10T10:00:00.000Z");

    const org = randomUUID();
    await platform.db
      .insert(coreSchema.workspaceApps)
      .values([
        {
          organizationId: org,
          appId: "crm",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
        {
          organizationId: org,
          appId: "outbound",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
      ])
      .onConflictDoNothing();

    const owner = (await createMember(platform, org, "owner")).principal;
    const ownerCall = call(platform, owner);

    const { mailbox: boxA } = await setupVerifiedSenderAndMailbox(
      platform,
      owner,
      {
        senderKey: "pool-a",
        fromAddress: "a@out-pool-a.acme.test",
        label: "Pool A",
        minSpacingSeconds: 300,
      },
    );
    const { mailbox: boxB } = await setupVerifiedSenderAndMailbox(
      platform,
      owner,
      {
        senderKey: "pool-b",
        fromAddress: "b@out-pool-b.acme.test",
        label: "Pool B",
        minSpacingSeconds: 10,
      },
    );

    // 1. Multi-mailbox non-starvation: 12 paced enrollments on boxA, 1 ready on boxB
    const seq = OutboundSequence.parse(
      await ownerCall("outbound.sequence.create", {
        name: "Multi-Mailbox Window Seq",
        senderMailboxIds: [boxA.id, boxB.id],
        approvalMode: "full_batch",
        minJitterSeconds: 0,
        maxJitterSeconds: 0,
        sendWindowStartHour: 8,
        sendWindowEndHour: 18,
        sendWindowTz: "UTC",
      }),
    );
    await ownerCall("outbound.sequence.step.upsert", {
      sequenceId: seq.id,
      stepOrder: 1,
      subjectTemplate: "Hello {{firstName}}",
      bodyTemplate: "Body for {{firstName}}",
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

    // Pace boxA into the future (+300s)
    await platform.db
      .update(outboundMailboxes)
      .set({
        lastSentAt: nowFn(),
        nextEligibleSendAt: new Date(nowFn().getTime() + 300_000),
      })
      .where(
        and(
          eq(outboundMailboxes.organizationId, org),
          eq(outboundMailboxes.id, boxA.id),
        ),
      );

    // Insert 12 approved active enrollments on boxA due at 09:00 UTC (before boxB's 09:30 UTC!)
    for (let i = 0; i < 12; i++) {
      const c = seedCrmContact({
        displayName: `BoxA ${i}`,
        email: `boxa${i}@prospects.test`,
      });
      const eid = randomUUID();
      await platform.db.insert(outboundEnrollments).values({
        organizationId: org,
        id: eid,
        sequenceId: seq.id,
        crmContactId: c.id,
        recipientEmail: `boxa${i}@prospects.test`,
        recipientNormalized: `boxa${i}@prospects.test`,
        recipientDomain: "prospects.test",
        assignedMailboxId: boxA.id,
        currentStepOrder: 0,
        status: "active",
        nextSendAt: new Date("2026-12-10T09:00:00.000Z"),
        version: 1,
      });
      await platform.db.insert(outboundDeliveries).values({
        organizationId: org,
        id: randomUUID(),
        sequenceId: seq.id,
        enrollmentId: eid,
        stepOrder: 1,
        mailboxId: boxA.id,
        emailSenderId: boxA.emailSenderId,
        idempotencyKey: `outbound:${eid}:step:1:v1`,
        batchId: randomUUID(),
        approvedBy: owner.actor.id,
        fromAddress: boxA.fromAddress,
        recipientNormalized: `boxa${i}@prospects.test`,
        renderedSubject: "Hello",
        renderedBody: "Body",
        status: "approved_queued",
        version: 1,
      });
    }

    const cBoxB = seedCrmContact({
      displayName: "BoxB Ready",
      email: "ready@prospects.test",
    });
    const eidB = randomUUID();
    await platform.db.insert(outboundEnrollments).values({
      organizationId: org,
      id: eidB,
      sequenceId: seq.id,
      crmContactId: cBoxB.id,
      recipientEmail: "ready@prospects.test",
      recipientNormalized: "ready@prospects.test",
      recipientDomain: "prospects.test",
      assignedMailboxId: boxB.id,
      currentStepOrder: 0,
      status: "active",
      nextSendAt: new Date("2026-12-10T09:30:00.000Z"),
      version: 1,
    });
    await platform.db.insert(outboundDeliveries).values({
      organizationId: org,
      id: randomUUID(),
      sequenceId: seq.id,
      enrollmentId: eidB,
      stepOrder: 1,
      mailboxId: boxB.id,
      emailSenderId: boxB.emailSenderId,
      idempotencyKey: `outbound:${eidB}:step:1:v1`,
      batchId: randomUUID(),
      approvedBy: owner.actor.id,
      fromAddress: boxB.fromAddress,
      recipientNormalized: "ready@prospects.test",
      renderedSubject: "Hello B",
      renderedBody: "Body B",
      status: "approved_queued",
      version: 1,
    });

    // Despite 12 earlier-due rows on paced boxA, boxB MUST be claimed & sent immediately!
    const ranBoxB = await runOutboundSequenceOnce(
      platform,
      org,
      { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
    );
    assert.equal(ranBoxB, true);
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0]?.message.to, "ready@prospects.test");

    // 2. Send-window clamp at claim time, delayed approval, and resume (22:00 UTC outside 08:00-18:00 UTC)
    sharedNow = new Date("2026-12-10T22:00:00.000Z");
    await platform.db
      .update(outboundMailboxes)
      .set({ nextEligibleSendAt: null, lastSentAt: null })
      .where(
        and(
          eq(outboundMailboxes.organizationId, org),
          eq(outboundMailboxes.id, boxA.id),
        ),
      );
    // Claim outside window reschedules nextSendAt to 08:00 UTC next day without sending!
    const ranOutsideWindow = await runOutboundSequenceOnce(
      platform,
      org,
      { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
    );
    assert.equal(ranOutsideWindow, true);
    assert.equal(sentEmails.length, 1);

    const enrListAfterClamp = z.array(OutboundEnrollment).parse(
      await ownerCall("outbound.enrollment.list", {
        sequenceId: seq.id,
        limit: 50,
      }),
    );
    assert.ok(
      enrListAfterClamp.some(
        (e) => e.nextSendAt === "2026-12-11T08:00:00.000Z",
      ),
    );

    // Delayed approval + resume outside send window clamp nextSendAt to 08:00 UTC
    const cDelayed = seedCrmContact({
      displayName: "Delayed Window",
      email: "delayed@prospects.test",
    });
    await ownerCall("outbound.sequence.enrollContacts", {
      sequenceId: seq.id,
      contactIds: [cDelayed.id],
    });
    const prepDelayed = PrepareSequenceBatchResult.parse(
      await ownerCall("outbound.sequence.prepareBatch", {
        sequenceId: seq.id,
        stepOrder: 1,
        limit: 10,
      }),
    );
    await drainEvents(platform);
    const delayedDeliv = z
      .array(OutboundDelivery)
      .parse(
        await ownerCall("outbound.delivery.list", {
          ids: prepDelayed.deliveryIds,
        }),
      )[0]!;
    await ownerCall("workspace.approval.approve", {
      id: delayedDeliv.approvalId!,
    });
    await drainEvents(platform);

    const delayedEnrAfterApprove = OutboundEnrollment.parse(
      await ownerCall("outbound.enrollment.get", {
        id: delayedDeliv.enrollmentId,
      }),
    );
    assert.equal(delayedEnrAfterApprove.nextSendAt, "2026-12-11T08:00:00.000Z");

    const pausedEnr = OutboundEnrollment.parse(
      await ownerCall("outbound.enrollment.pause", {
        id: delayedEnrAfterApprove.id,
        expectedVersion: delayedEnrAfterApprove.version,
      }),
    );
    const resumedEnr = OutboundEnrollment.parse(
      await ownerCall("outbound.enrollment.resume", {
        id: pausedEnr.id,
        expectedVersion: pausedEnr.version,
      }),
    );
    assert.equal(resumedEnr.nextSendAt, "2026-12-11T08:00:00.000Z");

    // 3. outbound.delivery.list composite cursor pagination (no skips/duplicates on tied createdAt)
    const tiedTime = new Date("2026-12-10T10:00:00.000Z");
    await platform.db
      .update(outboundDeliveries)
      .set({ createdAt: tiedTime })
      .where(
        and(
          eq(outboundDeliveries.organizationId, org),
          eq(outboundDeliveries.sequenceId, seq.id),
        ),
      );
    const allDelivs = z.array(OutboundDelivery).parse(
      await ownerCall("outbound.delivery.list", {
        sequenceId: seq.id,
        limit: 100,
      }),
    );
    const page1 = z.array(OutboundDelivery).parse(
      await ownerCall("outbound.delivery.list", {
        sequenceId: seq.id,
        limit: 5,
      }),
    );
    const page2 = z.array(OutboundDelivery).parse(
      await ownerCall("outbound.delivery.list", {
        sequenceId: seq.id,
        limit: 5,
        after: page1[page1.length - 1]!.id,
      }),
    );
    assert.equal(page1.length, 5);
    assert.equal(page2.length, 5);
    assert.deepEqual(
      [...page1, ...page2].map((d) => d.id),
      allDelivs.slice(0, 10).map((d) => d.id),
    );

    // 4. >100-item outbound.batch.prepared subscriber creates approvals for ALL 105 deliveries
    const batch105Id = randomUUID();
    const batch105DeliveryIds: string[] = [];
    for (let i = 0; i < 105; i++) {
      const c = seedCrmContact({
        displayName: `Batch105 ${i}`,
        email: `b105_${i}@bigbatch.test`,
      });
      const eid = randomUUID();
      const did = randomUUID();
      await platform.db.insert(outboundEnrollments).values({
        organizationId: org,
        id: eid,
        sequenceId: seq.id,
        crmContactId: c.id,
        recipientEmail: `b105_${i}@bigbatch.test`,
        recipientNormalized: `b105_${i}@bigbatch.test`,
        recipientDomain: "bigbatch.test",
        assignedMailboxId: boxB.id,
        currentStepOrder: 0,
        status: "pending_approval",
        version: 1,
      });
      await platform.db.insert(outboundDeliveries).values({
        organizationId: org,
        id: did,
        sequenceId: seq.id,
        enrollmentId: eid,
        stepOrder: 1,
        mailboxId: boxB.id,
        emailSenderId: boxB.emailSenderId,
        idempotencyKey: `outbound:${eid}:step:1:v1`,
        batchId: batch105Id,
        fromAddress: boxB.fromAddress,
        recipientNormalized: `b105_${i}@bigbatch.test`,
        renderedSubject: "Hi",
        renderedBody: "Body",
        status: "pending_approval",
        version: 1,
      });
      batch105DeliveryIds.push(did);
    }

    await platform.events.publish({
      id: randomUUID(),
      type: "outbound.batch.prepared",
      aggregateId: batch105Id,
      organizationId: org,
      actor: owner.actor,
      occurredAt: nowFn().toISOString(),
      payload: {
        batchId: batch105Id,
        batchLabel: "Batch 105 Test",
        sequenceId: seq.id,
        stepOrder: 1,
        deliveryIds: batch105DeliveryIds,
        requesterActor: owner.actor,
        permissions: [...owner.permissions],
      },
    });
    await drainEvents(platform);

    const linkedBatch105 = await platform.db
      .select({
        id: outboundDeliveries.id,
        approvalId: outboundDeliveries.approvalId,
      })
      .from(outboundDeliveries)
      .where(
        and(
          eq(outboundDeliveries.organizationId, org),
          eq(outboundDeliveries.batchId, batch105Id),
        ),
      );
    assert.equal(linkedBatch105.length, 105);
    assert.ok(linkedBatch105.every((d) => Boolean(d.approvalId)));

    // 5. Oversized dirty inbox.message.received is sanitized + matches reference; non-match writes zero noisy reply events
    await platform.events.publish({
      id: randomUUID(),
      type: "inbox.message.received",
      aggregateId: randomUUID(),
      organizationId: org,
      actor: { kind: "service", id: "inbox.webhook" },
      occurredAt: nowFn().toISOString(),
      payload: {
        mailboxId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        from: "Non Matching Sender",
        fromAddress: "stranger@unmatched.test",
        fromDomain: "unmatched.test",
        to: boxA.fromAddress,
        subject: "Unrelated hello",
        inReplyTo: null,
        references: [],
        providerThreadId: null,
        matchedAlias: null,
        routeTag: null,
      },
    });
    await drainEvents(platform);
    const noiseRows = await platform.db
      .select()
      .from(outboundReplyEvents)
      .where(eq(outboundReplyEvents.organizationId, org));
    assert.equal(noiseRows.length, 0);

    // Now publish oversized dirty payload matching ready@prospects.test's sent message via references[10]
    const sentBId = (
      await platform.db
        .select({ internetMessageId: outboundDeliveries.internetMessageId })
        .from(outboundDeliveries)
        .where(
          and(
            eq(outboundDeliveries.organizationId, org),
            eq(outboundDeliveries.enrollmentId, eidB),
          ),
        )
    )[0]!.internetMessageId!;

    const dirtyRefs = [
      "<invalid\r\ninjected@evil.test>",
      ...Array.from({ length: 15 }, (_, k) => `<noise-${k}@other.test>`),
      sentBId,
      ...Array.from({ length: 110 }, (_, k) => `<extra-${k}@other.test>`),
    ];
    await platform.events.publish({
      id: randomUUID(),
      type: "inbox.message.received",
      aggregateId: randomUUID(),
      organizationId: org,
      actor: { kind: "service", id: "inbox.webhook" },
      occurredAt: nowFn().toISOString(),
      payload: {
        mailboxId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        from: "R".repeat(1500),
        fromAddress: "ready@prospects.test",
        fromDomain: "prospects.test",
        to: "T".repeat(5000),
        subject: `${"S".repeat(1200)}\r\nRe: Hello B`,
        inReplyTo: "<broken\r\nheader@bad.test>",
        references: dirtyRefs,
        providerThreadId: "P".repeat(1200),
        matchedAlias: null,
        routeTag: null,
        snippet: "Yes, interested! Let's book a call.",
      },
    });
    await drainEvents(platform);

    const [haltedB] = await platform.db
      .select()
      .from(outboundEnrollments)
      .where(
        and(
          eq(outboundEnrollments.organizationId, org),
          eq(outboundEnrollments.id, eidB),
        ),
      );
    assert.equal(haltedB?.status, "halted_reply");
    assert.equal(haltedB?.haltReason, "thread_header");

    const matchedReplyLogs = z
      .array(OutboundReplyEvent)
      .parse(await ownerCall("outbound.reply.list", { enrollmentId: eidB }));
    assert.equal(matchedReplyLogs.length, 1);
    assert.equal(matchedReplyLogs[0]?.classification, "meeting_request");
  },
);

test(
  "GROW-6 regression: recovery wakeActions, full_batch resume+prepareBatch, template_approved stale delivery clear, and DSN delay/warning filter",
  { skip },
  async () => {
    const platform = testPlatform!.platform;
    sentEmails.length = 0;
    mxLookupDomains.length = 0;
    blockedMxDomains.clear();
    nextOutboundOutcome = { kind: "sent" };
    clearRecipientMxCache();
    resetSendBarrierCacheForTests();
    sharedNow = new Date("2026-12-10T10:00:00.000Z");

    // 1. wakeActions includes all 5 recovery actions
    const outboundLoop = platform.workers
      .list()
      .find((w) => w.plugin === "outbound");
    assert.ok(outboundLoop);
    for (const action of [
      "outbound.domainHealth.resetCircuitBreaker",
      "outbound.mailbox.update",
      "workspace.email.sender.setStatus",
      "workspace.email.sender.verifyDns",
      "workspace.email.sender.update",
    ]) {
      assert.ok(
        outboundLoop.wakeActions?.includes(action),
        `Expected wakeActions to include ${action}`,
      );
    }

    const org = randomUUID();
    await platform.db
      .insert(coreSchema.workspaceApps)
      .values([
        {
          organizationId: org,
          appId: "crm",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
        {
          organizationId: org,
          appId: "outbound",
          enabled: true,
          configJson: { allowTemplateApprovedSequences: true },
          secretKeys: [],
          version: 1,
        },
      ])
      .onConflictDoNothing();

    const owner = (await createMember(platform, org, "owner")).principal;
    const ownerCall = call(platform, owner);

    const { mailbox } = await setupVerifiedSenderAndMailbox(platform, owner, {
      senderKey: "reg2-box",
      fromAddress: "rep@out-reg2.acme.test",
      label: "Reg2 Box",
      minSpacingSeconds: 10,
    });

    // 2. full_batch: resume + prepareBatch recovers a blocked enrollment
    const fullSeq = OutboundSequence.parse(
      await ownerCall("outbound.sequence.create", {
        name: "Full Batch Recovery Seq",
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
      sequenceId: fullSeq.id,
      stepOrder: 1,
      subjectTemplate: "Hello {{firstName}}",
      bodyTemplate: "Plain copy for {{firstName}}.",
    });
    const fullSeqLoaded = OutboundSequence.parse(
      await ownerCall("outbound.sequence.get", { id: fullSeq.id }),
    );
    await ownerCall("outbound.sequence.setStatus", {
      id: fullSeq.id,
      expectedVersion: fullSeqLoaded.version,
      status: "active",
    });

    blockedMxDomains.add("fb-recover.invalid");
    const cFull = seedCrmContact({
      displayName: "Full Recover",
      email: "user@fb-recover.invalid",
    });
    await ownerCall("outbound.sequence.enrollContacts", {
      sequenceId: fullSeq.id,
      contactIds: [cFull.id],
    });
    const prepFull = PrepareSequenceBatchResult.parse(
      await ownerCall("outbound.sequence.prepareBatch", {
        sequenceId: fullSeq.id,
      }),
    );
    assert.equal(prepFull.preparedCount, 1);
    await drainEvents(platform);

    const fbDeliv = z
      .array(OutboundDelivery)
      .parse(
        await ownerCall("outbound.delivery.list", {
          ids: prepFull.deliveryIds,
        }),
      )[0]!;
    await ownerCall("workspace.approval.approve", { id: fbDeliv.approvalId! });

    assert.equal(
      await runOutboundSequenceOnce(
        platform,
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    assert.equal(sentEmails.length, 0);

    const pausedFbEnr = OutboundEnrollment.parse(
      await ownerCall("outbound.enrollment.get", { id: fbDeliv.enrollmentId }),
    );
    assert.equal(pausedFbEnr.status, "paused");
    assert.equal(pausedFbEnr.haltReason, "recipient_mx_missing");

    // Resume in full_batch mode -> stays pending_approval and leaves blocked delivery for prepareBatch
    blockedMxDomains.delete("fb-recover.invalid");
    clearRecipientMxCache();
    const resumedFbEnr = OutboundEnrollment.parse(
      await ownerCall("outbound.enrollment.resume", {
        id: pausedFbEnr.id,
        expectedVersion: pausedFbEnr.version,
      }),
    );
    assert.equal(resumedFbEnr.status, "pending_approval");

    const rePrepFull = PrepareSequenceBatchResult.parse(
      await ownerCall("outbound.sequence.prepareBatch", {
        sequenceId: fullSeq.id,
      }),
    );
    assert.equal(rePrepFull.preparedCount, 1);
    assert.deepEqual(rePrepFull.deliveryIds, [fbDeliv.id]);
    await drainEvents(platform);

    const fbDelivLinked = z
      .array(OutboundDelivery)
      .parse(
        await ownerCall("outbound.delivery.list", {
          ids: [fbDeliv.id],
        }),
      )[0]!;
    assert.equal(fbDelivLinked.status, "pending_approval");
    assert.ok(fbDelivLinked.approvalId);
    await ownerCall("workspace.approval.approve", {
      id: fbDelivLinked.approvalId!,
    });

    assert.equal(
      await runOutboundSequenceOnce(
        platform,
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    assert.equal(sentEmails.length, 1);
    assert.equal(sentEmails[0]?.message.to, "user@fb-recover.invalid");
    const sentFbDeliv = z
      .array(OutboundDelivery)
      .parse(
        await ownerCall("outbound.delivery.list", {
          ids: [fbDeliv.id],
        }),
      )[0]!;
    assert.equal(sentFbDeliv.status, "accepted");
    assert.ok(sentFbDeliv.internetMessageId);

    // 3. DSN delay/warning notices do NOT trigger bounce/suppression, while permanent bounce DOES suppress
    await platform.events.publish({
      id: randomUUID(),
      type: "inbox.message.received",
      aggregateId: randomUUID(),
      organizationId: org,
      actor: { kind: "service", id: "inbox.webhook" },
      occurredAt: nowFn().toISOString(),
      payload: {
        mailboxId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        from: "Mail Delivery Subsystem <mailer-daemon@mx.fb-recover.invalid>",
        fromAddress: "mailer-daemon@mx.fb-recover.invalid",
        fromDomain: "mx.fb-recover.invalid",
        to: mailbox.fromAddress,
        subject: "Delivery delayed",
        inReplyTo: sentFbDeliv.internetMessageId,
        references: [],
        providerThreadId: null,
        matchedAlias: null,
        routeTag: null,
      },
    });
    await platform.events.publish({
      id: randomUUID(),
      type: "inbox.message.received",
      aggregateId: randomUUID(),
      organizationId: org,
      actor: { kind: "service", id: "inbox.webhook" },
      occurredAt: nowFn().toISOString(),
      payload: {
        mailboxId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        from: "postmaster@mx.fb-recover.invalid",
        fromAddress: "postmaster@mx.fb-recover.invalid",
        fromDomain: "mx.fb-recover.invalid",
        to: mailbox.fromAddress,
        subject: "Mailbox full - Delivery Status Notification (Delay)",
        inReplyTo: sentFbDeliv.internetMessageId,
        references: [],
        providerThreadId: null,
        matchedAlias: null,
        routeTag: null,
      },
    });
    await drainEvents(platform);

    const afterWarningsDeliv = z
      .array(OutboundDelivery)
      .parse(
        await ownerCall("outbound.delivery.list", {
          ids: [fbDeliv.id],
        }),
      )[0]!;
    assert.equal(afterWarningsDeliv.feedbackKind, null);
    assert.equal(
      await findActiveSuppression(
        platform.db,
        org,
        "user@fb-recover.invalid",
        ["marketing_all", "outbound"],
      ),
      null,
    );

    // Permanent DSN bounce suppresses and records hard_bounce
    await platform.events.publish({
      id: randomUUID(),
      type: "inbox.message.received",
      aggregateId: randomUUID(),
      organizationId: org,
      actor: { kind: "service", id: "inbox.webhook" },
      occurredAt: nowFn().toISOString(),
      payload: {
        mailboxId: randomUUID(),
        threadId: randomUUID(),
        messageId: randomUUID(),
        from: "Mail Delivery Subsystem <mailer-daemon@mx.fb-recover.invalid>",
        fromAddress: "mailer-daemon@mx.fb-recover.invalid",
        fromDomain: "mx.fb-recover.invalid",
        to: mailbox.fromAddress,
        subject: "Undelivered Mail Returned to Sender",
        inReplyTo: sentFbDeliv.internetMessageId,
        references: [],
        providerThreadId: null,
        matchedAlias: null,
        routeTag: null,
      },
    });
    await drainEvents(platform);

    const afterHardBounceDeliv = z
      .array(OutboundDelivery)
      .parse(
        await ownerCall("outbound.delivery.list", {
          ids: [fbDeliv.id],
        }),
      )[0]!;
    assert.equal(afterHardBounceDeliv.feedbackKind, "hard_bounce");
    const bounceSuppression = await findActiveSuppression(
      platform.db,
      org,
      "user@fb-recover.invalid",
      ["marketing_all"],
    );
    assert.ok(bounceSuppression);

    // 4. template_approved: resume after updating template clears stale blocked delivery so fresh copy renders
    sharedNow = new Date(sharedNow.getTime() + 60_000);
    const tplSeq = OutboundSequence.parse(
      await ownerCall("outbound.sequence.create", {
        name: "Template Recovery Seq",
        senderMailboxIds: [mailbox.id],
        approvalMode: "template_approved",
        minJitterSeconds: 0,
        maxJitterSeconds: 0,
        sendWindowStartHour: 0,
        sendWindowEndHour: 24,
        sendWindowTz: "UTC",
      }),
    );
    await ownerCall("outbound.sequence.step.upsert", {
      sequenceId: tplSeq.id,
      stepOrder: 1,
      subjectTemplate: "Stale Subject {{firstName}}",
      bodyTemplate: "Stale Body {{firstName}}.",
    });
    const tplV1 = OutboundSequence.parse(
      await ownerCall("outbound.sequence.get", { id: tplSeq.id }),
    );
    const tplApp1 = OutboundSequence.parse(
      await ownerCall("outbound.sequence.approveTemplate", {
        id: tplSeq.id,
        expectedVersion: tplV1.version,
      }),
    );
    await ownerCall("outbound.sequence.setStatus", {
      id: tplSeq.id,
      expectedVersion: tplApp1.version,
      status: "active",
    });

    blockedMxDomains.add("tpl-recover.invalid");
    clearRecipientMxCache();
    const cTpl = seedCrmContact({
      displayName: "Template Recover",
      email: "user@tpl-recover.invalid",
    });
    await ownerCall("outbound.sequence.enrollContacts", {
      sequenceId: tplSeq.id,
      contactIds: [cTpl.id],
    });
    await ownerCall("outbound.sequence.prepareBatch", {
      sequenceId: tplSeq.id,
    });

    assert.equal(
      await runOutboundSequenceOnce(
        platform,
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    assert.equal(sentEmails.length, 1);

    const blockedTplDeliveries = z.array(OutboundDelivery).parse(
      await ownerCall("outbound.delivery.list", {
        sequenceId: tplSeq.id,
      }),
    );
    assert.equal(blockedTplDeliveries.length, 1);
    assert.equal(blockedTplDeliveries[0]?.status, "blocked");
    assert.equal(blockedTplDeliveries[0]?.renderedSubject, "Stale Subject Template");

    // Update template and re-approve
    await ownerCall("outbound.sequence.step.upsert", {
      sequenceId: tplSeq.id,
      stepOrder: 1,
      expectedVersion: 1,
      subjectTemplate: "Updated Subject {{firstName}}",
      bodyTemplate: "Updated Body {{firstName}}.",
    });
    const tplV2 = OutboundSequence.parse(
      await ownerCall("outbound.sequence.get", { id: tplSeq.id }),
    );
    await ownerCall("outbound.sequence.approveTemplate", {
      id: tplSeq.id,
      expectedVersion: tplV2.version,
    });

    // Resume enrollment -> deletes stale blocked delivery and activates enrollment
    blockedMxDomains.delete("tpl-recover.invalid");
    clearRecipientMxCache();
    const pausedTplEnr = OutboundEnrollment.parse(
      await ownerCall("outbound.enrollment.get", {
        id: blockedTplDeliveries[0]!.enrollmentId,
      }),
    );
    assert.equal(pausedTplEnr.status, "paused");
    const resumedTplEnr = OutboundEnrollment.parse(
      await ownerCall("outbound.enrollment.resume", {
        id: pausedTplEnr.id,
        expectedVersion: pausedTplEnr.version,
      }),
    );
    assert.equal(resumedTplEnr.status, "active");

    const remainingTplDelivs = z.array(OutboundDelivery).parse(
      await ownerCall("outbound.delivery.list", {
        sequenceId: tplSeq.id,
      }),
    );
    assert.equal(remainingTplDelivs.length, 0);

    // Worker renders fresh copy from updated approved step
    assert.equal(
      await runOutboundSequenceOnce(
        platform,
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    assert.equal(sentEmails.length, 2);
    assert.equal(sentEmails[1]?.message.to, "user@tpl-recover.invalid");
    assert.equal(sentEmails[1]?.message.subject, "Updated Subject Template");
    assert.equal(sentEmails[1]?.message.text, "Updated Body Template.");
  },
);

test(
  "PROD-26: dedicated secondary outreach root domain works end-to-end with AgentMail DNS, outbound mailbox registration, and sequence dispatch",
  { skip },
  async () => {
    const platform = testPlatform!.platform;
    sentEmails.length = 0;
    mxLookupDomains.length = 0;
    blockedMxDomains.clear();
    nextOutboundOutcome = { kind: "sent" };
    clearRecipientMxCache();
    resetSendBarrierCacheForTests();
    sharedNow = new Date("2026-12-10T10:00:00.000Z");
    const org = randomUUID();
    await platform.db
      .insert(coreSchema.workspaceApps)
      .values([
        {
          organizationId: org,
          appId: "crm",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
        {
          organizationId: org,
          appId: "outbound",
          enabled: true,
          configJson: { allowTemplateApprovedSequences: true },
          secretKeys: [],
          version: 1,
        },
      ])
      .onConflictDoNothing();

    const owner = (await createMember(platform, org, "owner")).principal;
    const ownerCall = call(platform, owner);
    const { withDnsResolver } = await import("@owneverything/core");

    const secondaryDomain = "tryowneverything.test";
    const fromAddress = `jack@${secondaryDomain}`;
    const agentMailMxLookups: string[] = [];
    const agentMailDns: DnsResolver = {
      async resolveTxt(host) {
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
      async resolveMx(host) {
        agentMailMxLookups.push(host);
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

    const prevPublicUrl = process.env["OWNEVERYTHING_PUBLIC_URL"];
    process.env["OWNEVERYTHING_PUBLIC_URL"] = "https://oehq.owneverything.test";
    try {
      const sender = EmailSender.parse(
        await ownerCall("workspace.email.sender.register", {
          senderKey: `outbound:${fromAddress}`,
          module: "outbound",
          fromAddress,
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: ("email" + ".outbound") as EmailTransportKind,
          dedicatedSecondaryDomain: true,
        }),
      );
      assert.equal(sender.isRootDomain, true);
      assert.equal(sender.dedicatedSecondaryDomain, true);
      assert.equal(sender.status, "pending_dns");

      const verified = EmailSender.parse(
        await withDnsResolver(agentMailDns, () =>
          ownerCall("workspace.email.sender.verifyDns", {
            id: sender.id,
            expectedVersion: sender.version,
          }),
        ),
      );
      assert.equal(verified.status, "active");
      assert.equal(verified.dnsStatus?.ok, true);
      assert.ok(agentMailMxLookups.includes(`mail.${secondaryDomain}`));

      // Defense-in-depth: mailbox registration rejects dedicated secondary root if it conflicts with OWNEVERYTHING_ROOT_DOMAINS.
      const prevRoots = process.env["OWNEVERYTHING_ROOT_DOMAINS"];
      process.env["OWNEVERYTHING_ROOT_DOMAINS"] = secondaryDomain;
      try {
        await expectActionError(
          ownerCall("outbound.mailbox.register", {
            emailSenderId: verified.id,
            label: "Blocked Conflict",
            providerKind: "agentmail",
            fromAddress,
          }),
          "INVALID_INPUT",
          /configured workspace root domain/i,
        );
      } finally {
        if (prevRoots === undefined) {
          delete process.env["OWNEVERYTHING_ROOT_DOMAINS"];
        } else {
          process.env["OWNEVERYTHING_ROOT_DOMAINS"] = prevRoots;
        }
      }

      // Reject linking an inbox.mail transport sender to an outbound mailbox.
      const inboxTransportSender = EmailSender.parse(
        await ownerCall("workspace.email.sender.register", {
          senderKey: `outbound:inbox-transport-${randomUUID().slice(0, 6)}`,
          module: "inbox",
          fromAddress: "rep@inbox-only.acme.test",
          mailLane: "outbound_1to1",
          providerKind: "agentmail",
          transport: "inbox.mail",
        }),
      );
      await expectActionError(
        ownerCall("outbound.mailbox.register", {
          emailSenderId: inboxTransportSender.id,
          label: "Bad Transport",
          providerKind: "agentmail",
          fromAddress: "rep@inbox-only.acme.test",
        }),
        "INVALID_INPUT",
      );

      const mailbox = OutboundMailboxView.parse(
        await ownerCall("outbound.mailbox.register", {
          emailSenderId: verified.id,
          label: "Jack Secondary Outreach",
          providerKind: "agentmail",
          fromAddress,
          apiKey: "am_live_secondary_secret",
          minSpacingSeconds: 10,
          enabled: true,
        }),
      );
      assert.equal(mailbox.fromAddress, fromAddress);
      assert.equal(mailbox.domainNormalized, secondaryDomain);

      const seq = OutboundSequence.parse(
        await ownerCall("outbound.sequence.create", {
          name: "Secondary Root Domain Seq",
          senderMailboxIds: [mailbox.id],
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
        delayDays: 0,
        delayHours: 0,
        subjectTemplate: "Hi {{firstName}}",
        bodyTemplate: "Reaching out from a dedicated secondary outreach domain.",
        replyInThread: true,
      });
      const seqAfterStep = OutboundSequence.parse(
        await ownerCall("outbound.sequence.get", { id: seq.id }),
      );
      const seqApproved = OutboundSequence.parse(
        await ownerCall("outbound.sequence.approveTemplate", {
          id: seq.id,
          expectedVersion: seqAfterStep.version,
        }),
      );
      await ownerCall("outbound.sequence.setStatus", {
        id: seq.id,
        expectedVersion: seqApproved.version,
        status: "active",
      });

      const lead = seedCrmContact({
        displayName: "Taylor Buyer",
        email: "taylor@buyer.test",
      });
      await ownerCall("outbound.sequence.enrollContacts", {
        sequenceId: seq.id,
        contactIds: [lead.id],
      });
      await ownerCall("outbound.sequence.prepareBatch", {
        sequenceId: seq.id,
      });

      const dispatched = await runOutboundSequenceOnce(platform, org, {
        encryptionKey,
        dnsResolver: agentMailDns,
        now: nowFn,
        rng: fixedRng,
      });
      assert.equal(dispatched, true);
      assert.equal(sentEmails.length, 1);
      assert.equal(sentEmails[0]?.message.from, fromAddress);
      assert.equal(sentEmails[0]?.message.to, "taylor@buyer.test");
    } finally {
      if (prevPublicUrl === undefined) {
        delete process.env["OWNEVERYTHING_PUBLIC_URL"];
      } else {
        process.env["OWNEVERYTHING_PUBLIC_URL"] = prevPublicUrl;
      }
    }
  },
);

test(
  "workspace.approval.resolved blocks pending outbound deliveries on vetoed and expired resolutions",
  { skip },
  async () => {
    const platform = testPlatform!.platform;
    const org = `outbound-res-${randomUUID()}`;
    await platform.db.execute(
      `insert into workspace_apps (organization_id, app_id, enabled) values ('${org}', 'outbound', true), ('${org}', 'crm', true) on conflict do nothing`,
    );
    const owner = (await createMember(platform, org, "owner")).principal;

    const seqId = randomUUID();
    const stepId = randomUUID();
    const mailboxId = randomUUID();
    const emailSenderId = randomUUID();
    await platform.db.execute(
      `insert into email_senders (organization_id, id, sender_key, module, from_address, domain, mail_lane, provider_kind, transport, status, version, created_at, updated_at)
       values ('${org}', '${emailSenderId}', 'outbound:res-test', 'outbound', 'rep@res.acme.test', 'res.acme.test', 'outbound_1to1', 'agentmail', 'email.outbound', 'active', 1, now(), now())`,
    );
    await platform.db.insert(outboundMailboxes).values({
      organizationId: org,
      id: mailboxId,
      emailSenderId,
      label: "Resolution Test Box",
      providerKind: "agentmail",
      fromAddress: "rep@res.acme.test",
      domainNormalized: "res.acme.test",
      enabled: true,
    });
    await platform.db.execute(
      `insert into outbound_sequences (organization_id, id, name, status, sender_mailbox_ids, approval_mode, version, created_by, created_at, updated_at)
       values ('${org}', '${seqId}', 'Resolution Seq', 'active', ARRAY['${mailboxId}']::uuid[], 'per_recipient', 1, '${owner.actor.id}', now(), now())`,
    );
    await platform.db.execute(
      `insert into outbound_sequence_steps (organization_id, id, sequence_id, step_order, delay_days, delay_hours, subject_template, body_template, reply_in_thread, version, created_at, updated_at)
       values ('${org}', '${stepId}', '${seqId}', 1, 0, 0, 'Hi', 'Body', false, 1, now(), now())`,
    );

    for (const resolution of ["vetoed", "expired"] as const) {
      const enrollmentId = randomUUID();
      const deliveryId = randomUUID();
      const approvalId = randomUUID();
      const contactId = randomUUID();
      const email = `${resolution}-${randomUUID().slice(0, 6)}@buyer.test`;

      await platform.db.execute(
        `insert into outbound_enrollments (organization_id, id, sequence_id, crm_contact_id, recipient_email, recipient_normalized, recipient_domain, current_step_order, status, version, created_at, updated_at)
         values ('${org}', '${enrollmentId}', '${seqId}', '${contactId}', '${email}', '${email}', 'buyer.test', 1, 'active', 1, now(), now())`,
      );
      await platform.db.insert(outboundDeliveries).values({
        organizationId: org,
        id: deliveryId,
        sequenceId: seqId,
        enrollmentId,
        stepOrder: 1,
        mailboxId,
        emailSenderId,
        idempotencyKey: `res-${resolution}-${deliveryId}`,
        approvalId,
        fromAddress: "rep@res.acme.test",
        recipientNormalized: email,
        renderedSubject: "Hi",
        renderedBody: "Body",
        status: "pending_approval",
      });

      await platform.events.publish({
        id: randomUUID(),
        type: "workspace.approval.resolved",
        aggregateId: approvalId,
        organizationId: org,
        occurredAt: new Date().toISOString(),
        actor: owner.actor,
        payload: {
          approvalId,
          agentId: "agent:outbound",
          runId: null,
          action: "outbound.step.send",
          status: "rejected",
          resolution,
          resolvedBy: resolution === "expired" ? "system:ttl" : owner.actor.id,
        },
      });
      await drainEvents(platform);

      const [updated] = await platform.db
        .select()
        .from(outboundDeliveries)
        .where(
          and(
            eq(outboundDeliveries.organizationId, org),
            eq(outboundDeliveries.id, deliveryId),
          ),
        );
      assert.equal(updated?.status, "blocked");
      assert.equal(updated?.blockReason, "approval_rejected");
    }
  },
);

test(
  "outbound.step.send Trust Grant opt-in pins executionAuthorizationId through worker beforeClaimCheck, chokepoint, and circuit-breaker auto-pause",
  { skip },
  async () => {
    const platform = testPlatform!.platform;
    sentEmails.length = 0;
    mxLookupDomains.length = 0;
    blockedMxDomains.clear();
    nextOutboundOutcome = { kind: "sent" };
    clearRecipientMxCache();
    resetSendBarrierCacheForTests();
    sharedNow = new Date("2026-12-10T10:00:00.000Z");

    const org = `outbound-tg-${randomUUID()}`;
    await platform.db
      .insert(coreSchema.workspaceApps)
      .values([
        {
          organizationId: org,
          appId: "crm",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
        {
          organizationId: org,
          appId: "outbound",
          enabled: true,
          configJson: {},
          secretKeys: [],
          version: 1,
        },
      ])
      .onConflictDoNothing();

    assert.equal(platform.actions.get("outbound.step.send").allowPolicyGrant, true);
    assert.equal(platform.actions.get("outbound.step.send").hasCircuitBreaker, true);

    const owner = (await createMember(platform, org, "owner")).principal;
    const ownerCall = call(platform, owner);

    const tokenId = randomUUID();
    await platform.db.insert(personalMcpTokens).values({
      organizationId: org,
      id: tokenId,
      userId: owner.actor.id,
      name: "Outbound Grant AI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });
    const personalAiP: Principal = {
      organizationId: org,
      actor: {
        kind: "user",
        id: owner.actor.id,
        personalAi: {
          tokenId,
          name: "Outbound Grant AI",
          authMethod: "token",
        },
      },
      permissions: [...owner.permissions],
    };
    const personalAiCall = call(platform, personalAiP);

    const { mailbox } = await setupVerifiedSenderAndMailbox(platform, owner, {
      senderKey: "tg-out-box",
      fromAddress: "rep@out-tg.acme.test",
      label: "TG Box",
      minSpacingSeconds: 10,
    });

    const expiresAt = new Date(Date.now() + 29 * 86_400_000).toISOString();
    await ownerCall("workspace.approval.policy.publish", {
      expectedRevision: null,
      content: {
        schemaVersion: 2,
        humanConfirmationForAiSends: true,
        fourEyesApproval: false,
        extraChecks: [],
        trustGrants: [
          {
            id: "tg-outbound-send",
            name: "Auto Outbound Step Send",
            enabled: true,
            actor: { kind: "personal_ai", tokenId },
            action: "outbound.step.send",
            mode: "auto",
            duration: "30d",
            expiresAt,
            budget: {
              maxExecutionsPerWindow: 20,
              windowHours: 24,
              maxRecipientsPerExecution: 1,
            },
            pinnedScope: {
              senderIds: [mailbox.id],
            },
            createdByUserId: owner.actor.id,
          },
        ],
      },
    });

    const seq = OutboundSequence.parse(
      await ownerCall("outbound.sequence.create", {
        name: "TG Seq",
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
      bodyTemplate: "Plain copy for {{firstName}}.",
    });
    const seqLoaded = OutboundSequence.parse(
      await ownerCall("outbound.sequence.get", { id: seq.id }),
    );
    await ownerCall("outbound.sequence.setStatus", {
      id: seq.id,
      expectedVersion: seqLoaded.version,
      status: "active",
    });

    const c1 = seedCrmContact({
      displayName: "TG One",
      email: "tg1@out-target.test",
    });
    const c2 = seedCrmContact({
      displayName: "TG Two",
      email: "tg2@out-target.test",
    });
    await ownerCall("outbound.sequence.enrollContacts", {
      sequenceId: seq.id,
      contactIds: [c1.id, c2.id],
    });
    const prep = PrepareSequenceBatchResult.parse(
      await ownerCall("outbound.sequence.prepareBatch", { sequenceId: seq.id }),
    );
    assert.equal(prep.preparedCount, 2);
    await drainEvents(platform);

    const deliveries = z
      .array(OutboundDelivery)
      .parse(await ownerCall("outbound.delivery.list", { ids: prep.deliveryIds }));
    const d1 = deliveries.find((d) => d.recipientNormalized === "tg1@out-target.test")!;
    const d2 = deliveries.find((d) => d.recipientNormalized === "tg2@out-target.test")!;

    if (d1.approvalId) {
      await ownerCall("workspace.approval.reject", { id: d1.approvalId });
    }
    if (d2.approvalId) {
      await ownerCall("workspace.approval.reject", { id: d2.approvalId });
    }
    await drainEvents(platform);
    await platform.db
      .update(outboundDeliveries)
      .set({ status: "pending_approval", blockReason: null })
      .where(eq(outboundDeliveries.organizationId, org));
    await platform.db
      .update(outboundEnrollments)
      .set({ status: "pending_approval", haltReason: null, haltedAt: null })
      .where(eq(outboundEnrollments.organizationId, org));

    const freshDeliveries = z
      .array(OutboundDelivery)
      .parse(await ownerCall("outbound.delivery.list", { ids: prep.deliveryIds }));
    const d1Fresh = freshDeliveries.find(
      (d) => d.recipientNormalized === "tg1@out-target.test",
    )!;
    const d2Fresh = freshDeliveries.find(
      (d) => d.recipientNormalized === "tg2@out-target.test",
    )!;

    const sentBefore = sentEmails.length;

    // 1. Trust Grant authorizes d1 -> worker dispatches d1 cleanly.
    const step1Out = StepSendApprovalResult.parse(
      await personalAiCall("outbound.step.send", {
        deliveryId: d1Fresh.id,
        enrollmentId: d1Fresh.enrollmentId,
        expectedVersion: d1Fresh.version,
        subject: d1Fresh.renderedSubject,
        body: d1Fresh.renderedBody,
      }),
    );
    assert.equal(step1Out.status, "approved_queued");

    const [d1Row] = await platform.db
      .select()
      .from(outboundDeliveries)
      .where(
        and(
          eq(outboundDeliveries.organizationId, org),
          eq(outboundDeliveries.id, d1Fresh.id),
        ),
      );
    assert.ok(d1Row?.executionAuthorizationId);

    assert.equal(
      await runOutboundSequenceOnce(
        { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    const [d1After] = await platform.db
      .select()
      .from(outboundDeliveries)
      .where(
        and(
          eq(outboundDeliveries.organizationId, org),
          eq(outboundDeliveries.id, d1Fresh.id),
        ),
      );
    assert.equal(
      sentEmails.length,
      sentBefore + 1,
      `d1After=${JSON.stringify({ status: d1After?.status, blockReason: d1After?.blockReason, errorCode: d1After?.errorCode })}`,
    );
    assert.equal(sentEmails.at(-1)?.message.to, "tg1@out-target.test");

    // 2. Trust Grant authorizes d2, then Emergency Pause blocks d2 in worker before dispatch.
    const step2Out = StepSendApprovalResult.parse(
      await personalAiCall("outbound.step.send", {
        deliveryId: d2Fresh.id,
        enrollmentId: d2Fresh.enrollmentId,
        expectedVersion: d2Fresh.version,
        subject: d2Fresh.renderedSubject,
        body: d2Fresh.renderedBody,
      }),
    );
    assert.equal(step2Out.status, "approved_queued");

    await ownerCall("workspace.approval.emergencyPause.set", { paused: true });
    sharedNow = new Date(sharedNow.getTime() + 20_000);
    assert.equal(
      await runOutboundSequenceOnce(
        { db: platform.db, runtime: platform.runtime, ports: platform.ports, bus: platform.events },
        org,
        { encryptionKey, dnsResolver: mockDnsResolver, now: nowFn, rng: fixedRng },
      ),
      true,
    );
    assert.equal(sentEmails.length, sentBefore + 1);
    const [d2AfterPause] = await platform.db
      .select()
      .from(outboundDeliveries)
      .where(
        and(
          eq(outboundDeliveries.organizationId, org),
          eq(outboundDeliveries.id, d2Fresh.id),
        ),
      );
    assert.equal(d2AfterPause?.status, "blocked");
    assert.ok(
      d2AfterPause?.blockReason === "authorization_revoked" ||
        d2AfterPause?.blockReason === "policy_revoked",
    );

    // 3. Clear emergency pause, seed 19 accepted sends on same domain, then record hard_bounce on d1Fresh
    // -> trips circuit breaker AND auto-pauses Trust Grant so next personalAi step.send falls back to pending_approval.
    await ownerCall("workspace.approval.emergencyPause.set", { paused: false });
    for (let i = 0; i < 19; i++) {
      const eid = randomUUID();
      const cid = randomUUID();
      await platform.db.insert(outboundEnrollments).values({
        organizationId: org,
        id: eid,
        sequenceId: seq.id,
        crmContactId: cid,
        recipientEmail: `cb${i}@out-target.test`,
        recipientNormalized: `cb${i}@out-target.test`,
        recipientDomain: "out-target.test",
        assignedMailboxId: mailbox.id,
        currentStepOrder: 1,
        status: "active",
      });
      await platform.db.insert(outboundDeliveries).values({
        organizationId: org,
        id: randomUUID(),
        sequenceId: seq.id,
        enrollmentId: eid,
        stepOrder: 1,
        mailboxId: mailbox.id,
        emailSenderId: mailbox.emailSenderId,
        idempotencyKey: `cb-seed-${eid}`,
        fromAddress: mailbox.fromAddress,
        recipientNormalized: `cb${i}@out-target.test`,
        renderedSubject: "Hi",
        renderedBody: "Body",
        status: "accepted",
        sentAt: nowFn(),
        version: 1,
      });
    }
    const fb = RecordDeliveryFeedbackResult.parse(
      await ownerCall("outbound.delivery.recordFeedback", {
        deliveryId: d1Fresh.id,
        kind: "hard_bounce",
        sourceEventId: `tg-cb-${randomUUID()}`,
      }),
    );
    assert.equal(fb.circuitBreakerTripped, true);

    const healths = z
      .array(OutboundDomainHealth)
      .parse(await ownerCall("outbound.domainHealth.list", {}));
    const domHealth = healths.find(
      (h) => h.domainNormalized === mailbox.domainNormalized,
    )!;
    await ownerCall("outbound.domainHealth.resetCircuitBreaker", {
      domainNormalized: mailbox.domainNormalized,
      expectedVersion: domHealth.version,
    });
    const c3 = seedCrmContact({
      displayName: "TG Three",
      email: "tg3@out-target.test",
    });
    await ownerCall("outbound.sequence.enrollContacts", {
      sequenceId: seq.id,
      contactIds: [c3.id],
    });
    const prep3 = PrepareSequenceBatchResult.parse(
      await ownerCall("outbound.sequence.prepareBatch", { sequenceId: seq.id }),
    );
    const d3 = z
      .array(OutboundDelivery)
      .parse(await ownerCall("outbound.delivery.list", { ids: prep3.deliveryIds }))[0]!;
    const afterBreakerOutcome = PendingApprovalOutcome.parse(
      await personalAiCall("outbound.step.send", {
        deliveryId: d3.id,
        enrollmentId: d3.enrollmentId,
        expectedVersion: d3.version,
        subject: d3.renderedSubject,
        body: d3.renderedBody,
      }),
    );
    assert.equal(afterBreakerOutcome.status, "pending_approval");
  },
);
