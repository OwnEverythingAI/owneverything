import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AgentIdentity,
  ApprovalPolicyState,
  AutomationApprovalPort,
  BatchApproveWorkspaceApprovalsResult,
  BatchRejectWorkspaceApprovalsResult,
  EmailOutboundPort,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  type EmailOutbound,
  type OutboundEmail,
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
  createDb,
  dispatchOutboundEmail,
  migrateCore,
  setWorkspaceAppEnabled,
  type Db,
  type Principal,
  type ServerPlugin,
} from "../index.ts";
import { setMembership } from "../auth/admin.ts";
import { user } from "../auth/schema.ts";
import { outbox } from "../db/schema.ts";
import { APPROVAL_MANAGE, APPROVAL_READ } from "./approvals.ts";
import { personalMcpTokens } from "./personal-token-schema.ts";
import { personalTokenHash } from "./personal-tokens.ts";
import { workspacePlugin } from "./plugin.ts";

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

function buildApprovalTestPlatform(options: {
  automationStanding?: {
    ok: true;
    responsibleMemberId: string;
    permissions: readonly string[];
  };
  outbound?: EmailOutbound;
} = {}) {
  const plugins = new PluginRegistry();
  const configurations = new ConfigurationRegistry();
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db);
  const ports = new PortRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);

  const executed: Array<{
    action: string;
    input: unknown;
    actorKind: string;
    actorId: string;
    approvalContext?: {
      approvalId: string;
      contentVersion: number;
      fingerprint: string;
    };
  }> = [];

  const sendMod: ServerPlugin = {
    manifest: {
      name: "support",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["support:send", "support:read"],
      publishes: [],
      subscribes: [],
      actions: ["support.mock.send", "support.mock.summarySend"],
      provides: [
        ...(options.automationStanding ? [AutomationApprovalPort.key] : []),
        ...(options.outbound ? [EmailOutboundPort.key] : []),
      ],
    },
    install({ actions: reg, ports: portReg }) {
      if (options.automationStanding) {
        const standing = options.automationStanding;
        portReg.provide("support", AutomationApprovalPort, {
          standing: async () => standing,
        });
      }
      if (options.outbound) {
        portReg.provide("support", EmailOutboundPort, options.outbound);
      }

      const SendInput = z.strictObject({
        to: z.email(),
        subject: z.string().min(1).max(200),
        body: z.string().min(1).max(20000),
        audienceId: z.uuid().optional(),
        broadcastSenderId: z.uuid().optional(),
      });

      reg.register("support", {
        name: "support.mock.send",
        description: "Send external email",
        permission: "support:send",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        agentInvocable: true,
        personalAiCallable: true,
        editableApprovalFields: ["subject", "body"],
        input: SendInput,
        output: z.strictObject({ sent: z.literal(true), to: z.string() }),
        approvalPreview: async (input) => ({
          sender: "support@example.test",
          recipient: input.to,
          subject: input.subject,
          body: input.body,
          bodyFormat: "text" as const,
          mailLane: "transactional" as const,
        }),
        handler: async (input, ctx) => {
          if (input.subject === "FAIL_EXEC") {
            throw new ActionError("CONFLICT", "Simulated execution failure");
          }
          executed.push({
            action: "support.mock.send",
            input,
            actorKind: ctx.actor.kind,
            actorId: ctx.actor.id,
            ...(ctx.approvalContext ? { approvalContext: ctx.approvalContext } : {}),
          });
          return { sent: true as const, to: input.to };
        },
      });

      reg.register("support", {
        name: "support.mock.summarySend",
        description: "External send with approvalSummary",
        permission: "support:send",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        agentInvocable: true,
        editableApprovalFields: ["to", "subject", "body"],
        input: SendInput,
        output: z.strictObject({ sent: z.literal(true) }),
        approvalSummary: async (input, ctx) => {
          await ctx.tx.execute(sql`select 1`);
          return {
            record: null,
            fields: [{ label: "To", value: input.to }],
            excerpt: input.body.slice(0, 200),
            excerptCut: input.body.length > 200,
            warning: null,
          };
        },
        approvalPreview: async (input, ctx) => {
          await ctx.tx.execute(sql`select 1`);
          return {
            sender: "support@example.test",
            recipient: input.to,
            subject: input.subject,
            body: input.body,
            bodyFormat: "text" as const,
            mailLane: "transactional" as const,
          };
        },
        handler: async (input, ctx) => {
          executed.push({
            action: "support.mock.summarySend",
            input,
            actorKind: ctx.actor.kind,
            actorId: ctx.actor.id,
            ...(ctx.approvalContext ? { approvalContext: ctx.approvalContext } : {}),
          });
          return { sent: true as const };
        },
      });
    },
  };

  for (const plugin of [workspacePlugin, sendMod]) {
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

  return { actions, bus, ports, runtime, executed };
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
    name: `Approvals ${role}`,
    email: `${id}@example.test`,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(db, organizationId, id, role);
  return { organizationId, actor: { kind: "user", id }, permissions };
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
  "Gate 5a: Human Confirmation vs Four-Eyes policies, Personal AI resolution guard, provenance & agentId compatibility",
  { skip },
  async () => {
    const orgId = randomUUID();
    const { runtime, executed } = buildApprovalTestPlatform();

    const owner1 = await seedMember(orgId, "owner", [
      "agent:manage",
      "configuration:publish",
      "support:send",
      "support:read",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const owner2 = await seedMember(orgId, "owner", [
      "support:send",
      "support:read",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const editor = await seedMember(orgId, "editor", [
      "support:send",
      "support:read",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);

    await setWorkspaceAppEnabled(db, orgId, "support", true);

    // Default policy: humanConfirmationForAiSends=true, fourEyesApproval=false.
    const defaultPolicy = ApprovalPolicyState.parse(
      await runtime.execute("workspace.approval.policy.get", {}, owner1),
    );
    assert.equal(defaultPolicy.content.humanConfirmationForAiSends, true);
    assert.equal(defaultPolicy.content.fourEyesApproval, false);

    // Editor cannot publish approval policy.
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              humanConfirmationForAiSends: true,
              fourEyesApproval: true,
            },
            expectedRevision: null,
          },
          editor,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // Register managed agent whose autonomyPolicy explicitly sets external_effect: "auto"
    // AND actionOverrides["support.mock.send"] = "auto".
    const agentId = `agent:auto-sender-${randomUUID().slice(0, 8)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Auto Sender",
        description: "Tests human confirmation override",
        responsibleUserId: owner1.actor.id,
      },
      owner1,
      randomUUID(),
    );
    await runtime.execute(
      "workspace.agent.setPolicy",
      {
        agentId,
        autonomyPolicy: {
          read: "auto",
          internal_write: "auto",
          external_effect: "auto",
          admin: "deny",
          actionOverrides: { "support.mock.send": "auto" },
        },
        expectedVersion: 1,
      },
      owner1,
      randomUUID(),
    );

    const agentPrincipal: Principal = {
      organizationId: orgId,
      actor: { kind: "agent", id: agentId },
      permissions: ["support:send", "support:read"],
    };

    // 1. Human Confirmation ON overrides agent "auto" for externalSend=true!
    const agentPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "support.mock.send",
        { to: "lead@example.test", subject: "Hi", body: "Agent body" },
        agentPrincipal,
        randomUUID(),
      ),
    );
    const agentRow = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: agentPending.approvalId },
        owner1,
      ),
    );
    assert.equal(agentRow.agentId, agentId);
    assert.equal(agentRow.requesterKind, "agent");
    assert.equal(agentRow.requesterId, agentId);
    assert.equal(executed.length, 0);

    // 2. Personal AI externalSend is intercepted with agentId="personal-ai:<tokenId>" & requesterKind="personal_ai",
    // AND Personal AI cannot approve/edit/batchApprove externalSend approvals!
    await db.insert(personalMcpTokens).values({
      organizationId: orgId,
      id: "tok-pai-1",
      userId: owner1.actor.id,
      name: "Personal AI CLI",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });
    const personalAiPrincipal: Principal = {
      organizationId: orgId,
      actor: {
        kind: "user",
        id: owner1.actor.id,
        personalAi: { tokenId: "tok-pai-1", name: "Personal AI CLI", authMethod: "token" },
      },
      permissions: [
        "support:send",
        "support:read",
        APPROVAL_READ,
        APPROVAL_MANAGE,
      ],
    };
    const paiPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "support.mock.send",
        { to: "lead2@example.test", subject: "PAI", body: "PAI body" },
        personalAiPrincipal,
        randomUUID(),
      ),
    );
    const paiRow = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: paiPending.approvalId },
        owner1,
      ),
    );
    assert.equal(paiRow.agentId, `personal-ai:tok-pai-1`);
    assert.equal(paiRow.requesterKind, "personal_ai");
    assert.equal(paiRow.requesterId, owner1.actor.id);

    // Personal AI blocked from resolving externalSend via approve & batchApprove,
    // and blocked from hijacking recipient/sender routing on edit.
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: paiRow.id, expectedVersion: paiRow.version },
          personalAiPrincipal,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.approval.edit",
          {
            id: paiRow.id,
            expectedVersion: paiRow.version,
            input: { to: "hijack@example.test", subject: "Hijack", body: "No" },
          },
          personalAiPrincipal,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // Personal AI MAY revise content (subject/body) on its own pending draft without changing recipients.
    const paiEdited = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.edit",
        {
          id: paiRow.id,
          expectedVersion: paiRow.version,
          input: { to: "lead2@example.test", subject: "PAI revised", body: "Tighter body" },
        },
        personalAiPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(paiEdited.status, "pending");
    assert.equal(paiEdited.version, paiRow.version + 1);
    assert.equal(paiEdited.contentVersion, (paiRow.contentVersion ?? 1) + 1);

    // Stale human approval referencing the pre-edit version fails with CONFLICT.
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          {
            id: paiEdited.id,
            expectedVersion: paiRow.version,
          },
          owner1,
          randomUUID(),
        ),
      "CONFLICT",
    );

    // Personal AI still blocked from approving or batch-approving its revised draft.
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: paiEdited.id, expectedVersion: paiEdited.version },
          personalAiPrincipal,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    const paiBatchAttempt = BatchApproveWorkspaceApprovalsResult.parse(
      await runtime.execute(
        "workspace.approval.batchApprove",
        { ids: [paiEdited.id] },
        personalAiPrincipal,
        randomUUID(),
      ),
    );
    assert.equal(paiBatchAttempt.approvedCount, 0);
    assert.equal(paiBatchAttempt.failedCount, 1);
    assert.equal(
      paiBatchAttempt.results[0]?.ok === false && paiBatchAttempt.results[0].code,
      "FORBIDDEN",
    );

    // Personal AI blocked from editing another user's pending externalSend draft.
    const owner2Pending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "support.mock.send",
        { to: "peer@example.test", subject: "Peer", body: "Peer body" },
        { ...owner2, forceApproval: true },
        randomUUID(),
      ),
    );
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.approval.edit",
          {
            id: owner2Pending.approvalId,
            expectedVersion: 1,
            input: { to: "peer@example.test", subject: "Tamper", body: "No" },
          },
          personalAiPrincipal,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // 3. Four-Eyes OFF by default: solo founder can approve their own forceApproval user request.
    const soloForced = PendingApprovalOutcome.parse(
      await runtime.execute(
        "support.mock.send",
        { to: "solo@example.test", subject: "Solo", body: "Solo body" },
        { ...owner1, forceApproval: true },
        randomUUID(),
      ),
    );
    const soloRow = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: soloForced.approvalId },
        owner1,
      ),
    );
    assert.equal(soloRow.agentId, `user:${owner1.actor.id}`);
    assert.equal(soloRow.requesterKind, "user");
    assert.equal(soloRow.requesterId, owner1.actor.id);

    const soloApproved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: soloRow.id, expectedVersion: soloRow.version },
        owner1,
        randomUUID(),
      ),
    );
    assert.equal(soloApproved.status, "approved");

    // 4. Enable Four-Eyes ON: human externalSend is queued automatically, self-approval blocked, peer owner succeeds!
    await runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: { humanConfirmationForAiSends: true, fourEyesApproval: true },
        expectedRevision: null,
      },
      owner1,
      randomUUID(),
    );
    const fourEyesPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "support.mock.send",
        { to: "peer@example.test", subject: "4-eyes", body: "Needs peer" },
        owner1,
        randomUUID(),
      ),
    );
    // owner1 cannot approve their own request.
    await expectErrorCode(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: fourEyesPending.approvalId, expectedVersion: 1 },
          owner1,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    const fourEyesBatchSelf = BatchApproveWorkspaceApprovalsResult.parse(
      await runtime.execute(
        "workspace.approval.batchApprove",
        { ids: [fourEyesPending.approvalId] },
        owner1,
        randomUUID(),
      ),
    );
    assert.equal(fourEyesBatchSelf.approvedCount, 0);
    assert.equal(
      fourEyesBatchSelf.results[0]?.ok === false &&
        fourEyesBatchSelf.results[0].code,
      "FORBIDDEN",
    );

    // owner2 CAN approve owner1's request.
    const peerApproved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: fourEyesPending.approvalId, expectedVersion: 1 },
        owner2,
        randomUUID(),
      ),
    );
    assert.equal(peerApproved.status, "approved");
    assert.equal(peerApproved.resolvedBy, owner2.actor.id);
    assert.equal(executed.at(-1)?.actorId, owner1.actor.id);

    // 5. Turning Human Confirmation OFF lets agent with external_effect="auto" execute immediately.
    await runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: { humanConfirmationForAiSends: false, fourEyesApproval: false },
        expectedRevision: 1,
      },
      owner1,
      randomUUID(),
    );
    const directRes = (await runtime.execute(
      "support.mock.send",
      { to: "auto@example.test", subject: "Direct", body: "Auto body" },
      agentPrincipal,
      randomUUID(),
    )) as { sent: boolean };
    assert.equal(directRes.sent, true);
  },
);

test(
  "Gate 5b: batchId/batchLabel, reviewIndividually off for batched rows, batchReject, approvalPreview enforcement, canonical edit re-fingerprinting & stale dispatch block",
  { skip },
  async () => {
    const orgId = randomUUID();
    const owner1 = await seedMember(orgId, "owner", [
      "agent:manage",
      "configuration:publish",
      "support:send",
      "support:read",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const ownerNoSupport = await seedMember(orgId, "owner", [
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);

    const sentMessages: OutboundEmail[] = [];
    const { runtime, executed } = buildApprovalTestPlatform({
      automationStanding: {
        ok: true,
        responsibleMemberId: owner1.actor.id,
        permissions: ["support:send", "support:read"],
      },
      outbound: {
        provider: "agentmail",
        async send({ message }) {
          sentMessages.push(message);
          return {
            status: "sent",
            providerMessageId: `pm_edit_${sentMessages.length}`,
            internetMessageId: null,
            providerThreadId: null,
          };
        },
      },
    });
    await setWorkspaceAppEnabled(db, orgId, "support", true);

    const batchId = randomUUID();
    const batchLabel = "Q1 Outbound Wave 1";

    // 1. Batched items with approvalSummary omit reviewIndividually and pass batchApprove;
    // unbatched approvalSummary item retains reviewIndividually=true and is refused by batchApprove.
    const batched1 = PendingApprovalOutcome.parse(
      await runtime.execute(
        "support.mock.summarySend",
        { to: "b1@example.test", subject: "Batch 1", body: "Full body 1" },
        {
          ...owner1,
          forceApproval: true,
          approvalBatch: { id: batchId, label: batchLabel },
        },
        randomUUID(),
      ),
    );
    const batched2 = PendingApprovalOutcome.parse(
      await runtime.execute(
        "support.mock.summarySend",
        { to: "b2@example.test", subject: "Batch 2", body: "Full body 2" },
        {
          ...owner1,
          forceApproval: true,
          approvalBatch: { id: batchId, label: batchLabel },
        },
        randomUUID(),
      ),
    );
    const unbatchedSummary = PendingApprovalOutcome.parse(
      await runtime.execute(
        "support.mock.summarySend",
        { to: "single@example.test", subject: "Single", body: "Single body" },
        { ...owner1, forceApproval: true },
        randomUUID(),
      ),
    );

    const listedBatch = WorkspaceApprovalPage.parse(
      await runtime.execute(
        "workspace.approval.list",
        { batchId, requesterKind: "user" },
        owner1,
      ),
    );
    assert.equal(listedBatch.rows.length, 2);
    for (const row of listedBatch.rows) {
      assert.equal(row.batchId, batchId);
      assert.equal(row.batchLabel, batchLabel);
      assert.equal(row.contentVersion, 1);
      assert.equal(row.reviewIndividually, undefined);
      assert.equal(row.renderedPreview?.sender, "support@example.test");
      assert.match(row.renderedPreview?.body ?? "", /^Full body/);
    }

    const unbatchedRow = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: unbatchedSummary.approvalId },
        owner1,
      ),
    );
    assert.equal(unbatchedRow.reviewIndividually, true);

    // approvalPreview permission & app-enablement enforcement:
    // Reviewer without support:send gets no renderedPreview.
    const noPermRow = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: batched1.approvalId },
        ownerNoSupport,
      ),
    );
    assert.equal(noPermRow.renderedPreview, undefined);

    // When support app is disabled, even owner1 gets no renderedPreview.
    await setWorkspaceAppEnabled(db, orgId, "support", false);
    const disabledAppRow = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: batched1.approvalId },
        owner1,
      ),
    );
    assert.equal(disabledAppRow.renderedPreview, undefined);
    await setWorkspaceAppEnabled(db, orgId, "support", true);

    // batchApprove accepts batched items (with expectedVersions/expectedContentVersions) & refuses unbatched summary item.
    const batchRes = BatchApproveWorkspaceApprovalsResult.parse(
      await runtime.execute(
        "workspace.approval.batchApprove",
        {
          ids: [batched1.approvalId, unbatchedSummary.approvalId],
          expectedVersions: { [batched1.approvalId]: 1 },
          expectedContentVersions: { [batched1.approvalId]: 1 },
        },
        owner1,
        randomUUID(),
      ),
    );
    assert.equal(batchRes.approvedCount, 1);
    assert.equal(batchRes.failedCount, 1);
    assert.equal(batchRes.results[0]?.ok, true);
    assert.equal(batchRes.results[1]?.ok, false);

    // 2. workspace.approval.batchReject with per-item savepoint isolation & expectedVersions check.
    const rejectRes = BatchRejectWorkspaceApprovalsResult.parse(
      await runtime.execute(
        "workspace.approval.batchReject",
        {
          ids: [batched2.approvalId, unbatchedSummary.approvalId],
          expectedVersions: {
            [batched2.approvalId]: 1,
            [unbatchedSummary.approvalId]: 999, // stale!
          },
          note: "Hold wave",
        },
        owner1,
        randomUUID(),
      ),
    );
    assert.equal(rejectRes.rejectedCount, 1);
    assert.equal(rejectRes.failedCount, 1);
    assert.equal(rejectRes.results[0]?.ok, true);
    assert.equal(rejectRes.results[1]?.ok, false);
    if (rejectRes.results[1]?.ok === false) {
      assert.equal(rejectRes.results[1].code, "CONFLICT");
    }

    // 3. workspace.approval.edit re-fingerprints using canonical executionActor (tested for automation too!),
    // bumps contentVersion & version, rejects stale versions, and invalidates stale queued dispatches.
    const autoPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "support.mock.send",
        { to: "auto-lead@example.test", subject: "Original", body: "Draft v1" },
        {
          organizationId: orgId,
          actor: {
            kind: "user",
            id: owner1.actor.id,
            automation: { id: "auto-rule-1", revisionId: randomUUID() },
          },
          permissions: ["support:send", "support:read"],
        },
        randomUUID(),
      ),
    );
    const v1Row = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: autoPending.approvalId },
        owner1,
      ),
    );
    assert.equal(v1Row.requesterKind, "automation");
    assert.equal(v1Row.agentId, "automation:auto-rule-1");
    assert.equal(v1Row.contentVersion, 1);

    const edited = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.edit",
        {
          id: v1Row.id,
          expectedVersion: v1Row.version,
          input: {
            to: "auto-lead@example.test",
            subject: "Edited Subject",
            body: "Edited v2",
          },
        },
        owner1,
        randomUUID(),
      ),
    );
    assert.equal(edited.status, "pending");
    assert.equal(edited.version, 2);
    assert.equal(edited.contentVersion, 2);
    assert.equal(edited.editedBy, owner1.actor.id);
    assert.deepEqual(edited.originalInput, v1Row.input);
    assert.notEqual(edited.fingerprint, v1Row.fingerprint);

    const editedEvents = await db
      .select()
      .from(outbox)
      .where(
        and(
          eq(outbox.organizationId, orgId),
          eq(outbox.type, "workspace.approval.edited"),
        ),
      );
    assert.equal(editedEvents.length, 1);

    // Stale expectedVersion / expectedContentVersion fails batchApprove with CONFLICT.
    const staleBatch = BatchApproveWorkspaceApprovalsResult.parse(
      await runtime.execute(
        "workspace.approval.batchApprove",
        {
          ids: [v1Row.id],
          expectedVersions: { [v1Row.id]: 1 },
          expectedContentVersions: { [v1Row.id]: 1 },
        },
        owner1,
        randomUUID(),
      ),
    );
    assert.equal(staleBatch.approvedCount, 0);
    assert.equal(
      staleBatch.results[0]?.ok === false && staleBatch.results[0].code,
      "CONFLICT",
    );

    // Approve edited row (v2).
    const approvedEdited = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: edited.id, expectedVersion: edited.version },
        owner1,
        randomUUID(),
      ),
    );
    assert.equal(approvedEdited.status, "approved");
    assert.equal(executed.at(-1)?.approvalContext?.contentVersion, 2);
    assert.equal(executed.at(-1)?.approvalContext?.fingerprint, edited.fingerprint);

    // Chokepoint Tx 1 blocks any queued dispatch still holding the stale v1 contentVersion/fingerprint!
    const { ports, bus } = buildApprovalTestPlatform({
      outbound: {
        provider: "agentmail",
        async send({ message }) {
          sentMessages.push(message);
          return {
            status: "sent",
            providerMessageId: `pm_chk_${sentMessages.length}`,
            internetMessageId: null,
            providerThreadId: null,
          };
        },
      },
    });
    const staleDispatch = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "support",
      senderKey: "support:default",
      approvalId: edited.id,
      approvalVersion: approvedEdited.version,
      approvalContentVersion: 1,
      approvalFingerprint: v1Row.fingerprint ?? null,
      credentials: { apiKey: "k" },
      message: {
        from: "support@example.test",
        to: "auto-lead@example.test",
        subject: "Original",
        text: "Draft v1",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `stale-disp:${randomUUID()}`,
      },
    });
    assert.equal(staleDispatch.status, "blocked");
    if (staleDispatch.status === "blocked") {
      assert.equal(staleDispatch.blockReason, "approval_stale");
    }

    // Current contentVersion + fingerprint passes chokepoint Tx 1.
    const freshDispatch = await dispatchOutboundEmail({
      db,
      bus,
      ports,
      organizationId: orgId,
      sourceModule: "support",
      senderKey: "support:default",
      approvalId: edited.id,
      approvalVersion: approvedEdited.version,
      approvalContentVersion: approvedEdited.contentVersion ?? 2,
      approvalFingerprint: edited.fingerprint ?? null,
      credentials: { apiKey: "k" },
      message: {
        from: "support@example.test",
        to: "auto-lead@example.test",
        subject: "Edited Subject",
        text: "Edited v2",
        inReplyTo: null,
        references: [],
        replyToProviderMessageId: null,
        idempotencyKey: `fresh-disp:${randomUUID()}`,
      },
    });
    assert.equal(freshDispatch.status, "accepted");

    // 4. Editing an approval with approvalSummary & approvalPreview preserves/recomputes both!
    const editableSummaryPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "support.mock.summarySend",
        { to: "sum@example.test", subject: "Initial Sum", body: "Initial body" },
        { ...owner1, forceApproval: true },
        randomUUID(),
      ),
    );
    const editedWithSummary = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.edit",
        {
          id: editableSummaryPending.approvalId,
          expectedVersion: 1,
          input: {
            to: "sum-updated@example.test",
            subject: "Updated Sum",
            body: "Updated body",
          },
        },
        owner1,
        randomUUID(),
      ),
    );
    assert.equal(editedWithSummary.summary?.fields[0]?.value, "sum-updated@example.test");
    assert.equal(editedWithSummary.summary?.excerpt, "Updated body");
    assert.equal(editedWithSummary.renderedPreview?.recipient, "sum-updated@example.test");
    assert.equal(editedWithSummary.renderedPreview?.subject, "Updated Sum");
    assert.equal(editedWithSummary.renderedPreview?.body, "Updated body");

    // 5. assertNoTargetIdSwap rejects injecting omitted optional target IDs (audienceId, broadcastSenderId)
    await assert.rejects(
      runtime.execute(
        "workspace.approval.edit",
        {
          id: editableSummaryPending.approvalId,
          expectedVersion: editedWithSummary.version,
          input: {
            to: "sum-updated@example.test",
            subject: "Updated Sum",
            body: "Updated body",
            audienceId: randomUUID(),
          },
        },
        owner1,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );
    await assert.rejects(
      runtime.execute(
        "workspace.approval.approve",
        {
          id: editableSummaryPending.approvalId,
          expectedVersion: editedWithSummary.version,
          input: {
            to: "sum-updated@example.test",
            subject: "Updated Sum",
            body: "Updated body",
            broadcastSenderId: randomUUID(),
          },
        },
        owner1,
        randomUUID(),
      ),
      (err) => err instanceof ActionError && err.code === "CONFLICT",
    );
  },
);
