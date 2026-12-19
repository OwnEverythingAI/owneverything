import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  AgentRunTriggererPort,
  ApprovalConsequenceReplayResult,
  ApprovalGrantSuggestionsResult,
  ApprovalPolicyConfigurationV2,
  ApprovalRedraftRequestedEvent,
  ApprovalTrustDigestResult,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  EmailOutboundPort,
  ExecutionAuthorizationPort,
  ExternalToolPort,
  NotificationDeliveryPort,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  TrustGrantStateView,
  WorkspaceApproval,
  type ExternalToolDescriptor,
  type TrustGrantRule,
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
  createDb,
  migrateCore,
  type Db,
  type Principal,
  type ServerPlugin,
} from "../index.ts";
import { setMembership } from "../auth/admin.ts";
import { memberships, user } from "../auth/schema.ts";
import { teamPlugin } from "../auth/team.ts";
import { configurationRevisions } from "../configuration/schema.ts";
import { actionReceipts } from "../db/records.ts";
import { outbox } from "../db/schema.ts";
import { dispatchOutboundEmail } from "../email/chokepoint.ts";
import { managedAgents } from "./agent-schema.ts";
import { emailDispatches, emailSenders } from "./email-dispatch-schema.ts";
import {
  workspaceApprovalRuntimeState,
  workspaceApprovals,
  workspaceExecutionAuthorizations,
  workspaceGrantReservations,
  workspaceGrantState,
} from "./approval-schema.ts";
import { workspaceCustomModules } from "./custom-module-schema.ts";
import {
  APPROVAL_CHECKPOINT,
  APPROVAL_MANAGE,
  APPROVAL_READ,
  mintExecutionAuthorizationInTx,
  reserveGrantBudgetInTx,
} from "./approvals.ts";
import { workspaceConnections } from "./connection-schema.ts";
import { workspaceNotificationDeliveries } from "./notification-delivery-schema.ts";
import {
  formatBudgetSummary,
  notificationDeliveryPrincipal,
} from "./notification-deliveries.ts";
import { personalMcpTokens } from "./personal-token-schema.ts";
import { personalTokenHash } from "./personal-tokens.ts";
import { workspacePlugin } from "./plugin.ts";

const connectionString = process.env["DATABASE_URL"];
const skip = !connectionString;

let db: Db;
let closeDb: (() => Promise<void>) | undefined;

before(async () => {
  if (!connectionString) return;
  ({ db, close: closeDb } = createDb(connectionString));
  await migrateCore(db);
});

after(async () => {
  await closeDb?.();
});

async function seedUser(orgId: string, role: "owner" | "editor" | "viewer", suffix: string) {
  const userId = randomUUID();
  const now = new Date();
  await db.insert(user).values({
    id: userId,
    name: `${role}-${suffix}`,
    email: `${role}-${suffix}-${userId.slice(0, 6)}@example.test`,
    emailVerified: true,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(db, orgId, userId, role);
  return userId;
}

async function cleanupOrg(orgId: string, userIds: readonly string[]) {
  await db
    .delete(workspaceExecutionAuthorizations)
    .where(eq(workspaceExecutionAuthorizations.organizationId, orgId));
  await db
    .delete(workspaceGrantReservations)
    .where(eq(workspaceGrantReservations.organizationId, orgId));
  await db
    .delete(workspaceGrantState)
    .where(eq(workspaceGrantState.organizationId, orgId));
  await db
    .delete(workspaceApprovals)
    .where(eq(workspaceApprovals.organizationId, orgId));
  await db
    .delete(workspaceCustomModules)
    .where(eq(workspaceCustomModules.organizationId, orgId));
  await db
    .delete(workspaceApprovalRuntimeState)
    .where(eq(workspaceApprovalRuntimeState.organizationId, orgId));
  await db
    .delete(personalMcpTokens)
    .where(eq(personalMcpTokens.organizationId, orgId));
  await db
    .delete(managedAgents)
    .where(eq(managedAgents.organizationId, orgId));
  await db
    .delete(memberships)
    .where(eq(memberships.organizationId, orgId));
  await db
    .delete(emailDispatches)
    .where(eq(emailDispatches.organizationId, orgId));
  await db
    .delete(emailSenders)
    .where(eq(emailSenders.organizationId, orgId));
  await db
    .delete(configurationRevisions)
    .where(eq(configurationRevisions.organizationId, orgId));
  await db.delete(actionReceipts).where(eq(actionReceipts.organizationId, orgId));
  await db.delete(outbox).where(eq(outbox.organizationId, orgId));
  for (const uid of userIds) {
    await db.delete(user).where(eq(user.id, uid));
  }
}

async function expectActionError(
  fn: () => Promise<unknown>,
  code: string,
): Promise<ActionError> {
  try {
    await fn();
  } catch (err) {
    assert.ok(
      err instanceof ActionError,
      `Expected ActionError(${code}), got ${String(err)}`,
    );
    assert.equal(err.code, code);
    return err;
  }
  assert.fail(`Expected ActionError(${code}) but succeeded`);
}

function makeBoundedGrant(overrides: Partial<TrustGrantRule> = {}): TrustGrantRule {
  return {
    id: "grant-p3-default",
    name: "Phase 3 Grant",
    enabled: true,
    actor: { kind: "agent", agentId: "agent:p3" },
    action: "p3mod.circuitSend",
    mode: "auto",
    duration: "30d",
    expiresAt: new Date(Date.now() + 25 * 86_400_000).toISOString(),
    budget: {
      maxExecutionsPerWindow: 20,
      maxRecipientsPerExecution: 100,
      windowHours: 24,
    },
    pinnedScope: {
      audienceDefinitionHash: "hash-aud-p3-0123456789abcdef",
      senderIds: ["sender-1"],
      allowedRecipientScope: "pinned_audience",
    },
    createdByUserId: "user-owner",
    ...overrides,
  };
}

function createHarness(options?: {
  redraftLineageByRunId?: Map<
    string,
    { redraftAttempt: number; redraftedFromApprovalId: string }
  >;
  withOutboundEmailPort?: boolean;
  extraPlugins?: ServerPlugin[];
}) {
  const plugins = new PluginRegistry();
  const configurations = new ConfigurationRegistry();
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db);
  const ports = new PortRegistry(plugins);
  const workers = new WorkerLoopRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);

  const executions: Array<{ action: string; campaignId: string }> = [];

  const p3ModPlugin: ServerPlugin = {
    manifest: {
      name: "p3mod",
      version: "0.1.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: "Phase 3 governance test plugin",
      entities: [],
      permissions: ["p3mod:write"],
      publishes: [],
      subscribes: [],
      actions: ["p3mod.circuitSend", "p3mod.noBreakerSend"],
      provides: [
        ...(options?.redraftLineageByRunId ? [AgentRunTriggererPort.key] : []),
        ...(options?.withOutboundEmailPort ? [EmailOutboundPort.key] : []),
      ],
    },
    install({ actions: reg, ports: portReg }) {
      if (options?.redraftLineageByRunId) {
        const map = options.redraftLineageByRunId;
        portReg.provide("p3mod", AgentRunTriggererPort, {
          async lookupTriggererUserId() {
            return null;
          },
          async lookupRedraftLineage(_db, req) {
            return map.get(req.runId) ?? null;
          },
        });
      }
      if (options?.withOutboundEmailPort) {
        portReg.provide("p3mod", EmailOutboundPort, {
          provider: "agentmail",
          async send({ message }) {
            return {
              status: "sent",
              providerMessageId: `msg-${message.idempotencyKey}`,
              internetMessageId: null,
              providerThreadId: null,
            };
          },
        });
      }

      const SendInput = z.object({
        campaignId: z.string(),
        subject: z.string(),
        recipientCount: z.number().int().nonnegative().default(5),
      });
      const SendOutput = z.object({
        sent: z.boolean().optional(),
        status: z.literal("pending_approval").optional(),
        approvalId: z.string().optional(),
        autoRunsAt: z.string().optional(),
      });

      reg.register("p3mod", {
        name: "p3mod.circuitSend",
        description: "Circuit-breaker protected grantable send",
        permission: "p3mod:write",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        agentInvocable: true,
        personalAiCallable: true,
        allowPolicyGrant: true,
        hasCircuitBreaker: true,
        approvalPolicyFacts: (input) => ({
          recipientCount: input.recipientCount,
          audienceDefinitionHash: "hash-aud-p3-0123456789abcdef",
          senderId: "sender-1",
          targetRecordRef: {
            module: "p3mod",
            type: "campaign",
            id: input.campaignId,
          },
        }),
        input: SendInput,
        output: SendOutput,
        handler: async (input) => {
          executions.push({ action: "p3mod.circuitSend", campaignId: input.campaignId });
          return { sent: true };
        },
      });

      reg.register("p3mod", {
        name: "p3mod.noBreakerSend",
        description: "Grantable send without circuit breaker",
        permission: "p3mod:write",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        agentInvocable: true,
        personalAiCallable: true,
        allowPolicyGrant: true,
        hasCircuitBreaker: false,
        approvalPolicyFacts: (input) => ({
          recipientCount: input.recipientCount,
          audienceDefinitionHash: "hash-aud-p3-0123456789abcdef",
          senderId: "sender-1",
          targetRecordRef: {
            module: "p3mod",
            type: "campaign",
            id: input.campaignId,
          },
        }),
        input: SendInput,
        output: SendOutput,
        handler: async (input) => {
          executions.push({ action: "p3mod.noBreakerSend", campaignId: input.campaignId });
          return { sent: true };
        },
      });
    },
  };

  plugins.register(workspacePlugin.manifest);
  plugins.register(p3ModPlugin.manifest);
  for (const extra of options?.extraPlugins ?? []) {
    plugins.register(extra.manifest);
  }
  const execute = (
    name: string,
    input: unknown,
    principal: Principal,
    idempotencyKey?: string,
  ) => runtime.execute(name, input, principal, idempotencyKey);
  const installCtx = {
    actions,
    attributes,
    configurations,
    bus,
    ports,
    workers,
    execute,
  };
  workspacePlugin.install(installCtx);
  p3ModPlugin.install(installCtx);
  for (const extra of options?.extraPlugins ?? []) {
    extra.install(installCtx);
  }

  return { runtime, actions, ports, workers, bus, executions };
}

test(
  "Phase 3: Reject & Redraft, ongoing grant promotion, 90d check-in, 30d dormancy, grantor standing, replay/digest/suggestions, and chokepoint binding",
  { skip },
  async () => {
    const orgId = randomUUID();
    const createdUsers: string[] = [];
    const ownerId = await seedUser(orgId, "owner", "p3-owner");
    createdUsers.push(ownerId);
    const editorId = await seedUser(orgId, "editor", "p3-editor");
    createdUsers.push(editorId);

    try {
      const redraftLineageByRunId = new Map<
        string,
        { redraftAttempt: number; redraftedFromApprovalId: string }
      >();
      const h = createHarness({
        redraftLineageByRunId,
        withOutboundEmailPort: true,
      });

      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [
          "configuration:publish",
          APPROVAL_READ,
          APPROVAL_MANAGE,
          "agent:manage",
          "email:manage",
          "p3mod:write",
        ],
      };
      const editor: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: editorId },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE, "p3mod:write"],
      };

      const tokId = randomUUID();
      await db.insert(personalMcpTokens).values({
        organizationId: orgId,
        id: tokId,
        userId: ownerId,
        name: "P3 Personal AI",
        secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
      });
      const personalAiPrincipal: Principal = {
        organizationId: orgId,
        actor: {
          kind: "user",
          id: ownerId,
          personalAi: { tokenId: tokId, name: "P3 Personal AI", authMethod: "token" },
        },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE, "p3mod:write"],
      };

      const agentId = `agent:p3-${randomUUID().slice(0, 6)}`;
      await h.runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Phase 3 Agent",
          description: "Phase 3 redraft and ongoing grant test agent",
          responsibleUserId: ownerId,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        owner,
        randomUUID(),
      );

      // 1. Reject & Redraft: human-only, agent-only, ID-only event, redraftAttempt<=2, bypasses Trust Grants.
      const agentPending = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "p3mod.circuitSend",
          { campaignId: "redraft-0", subject: "Initial Draft", recipientCount: 5 },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: agentId },
            permissions: ["p3mod:write"],
          },
          randomUUID(),
        ),
      );
      const userPending = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "p3mod.circuitSend",
          { campaignId: "user-not-redraftable", subject: "PAI Draft", recipientCount: 5 },
          personalAiPrincipal,
          randomUUID(),
        ),
      );

      // Personal AI cannot request redraft.
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.reject",
            {
              id: agentPending.approvalId,
              expectedVersion: 1,
              requestRedraft: true,
              redraftFeedback: "Should fail",
            },
            personalAiPrincipal,
            randomUUID(),
          ),
        "FORBIDDEN",
      );

      // Non-agent approval cannot request redraft.
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.reject",
            {
              id: userPending.approvalId,
              expectedVersion: 1,
              requestRedraft: true,
              redraftFeedback: "Not an agent",
            },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );

      const secretFeedback = "Shorten subject line and exclude VIP list PII@secret.test";
      const redraftRejected = WorkspaceApproval.parse(
        await h.runtime.execute(
          "workspace.approval.reject",
          {
            id: agentPending.approvalId,
            expectedVersion: 1,
            requestRedraft: true,
            redraftFeedback: secretFeedback,
          },
          owner,
          randomUUID(),
        ),
      );
      assert.equal(redraftRejected.status, "rejected");
      assert.equal(redraftRejected.redraftFeedback, secretFeedback);

      // workspace.approval.get returns feedback to authorized reviewers.
      const gotRejected = WorkspaceApproval.parse(
        await h.runtime.execute(
          "workspace.approval.get",
          { id: agentPending.approvalId },
          editor,
        ),
      );
      assert.equal(gotRejected.redraftFeedback, secretFeedback);

      // Outbox event workspace.approval.redraft_requested is ID-only with zero raw feedback/PII.
      const redraftEvents = await db
        .select()
        .from(outbox)
        .where(
          and(
            eq(outbox.organizationId, orgId),
            eq(outbox.type, "workspace.approval.redraft_requested"),
          ),
        );
      assert.equal(redraftEvents.length, 1);
      const parsedRedraftEv = ApprovalRedraftRequestedEvent.parse(
        redraftEvents[0]!.payload,
      );
      assert.equal(parsedRedraftEv.approvalId, agentPending.approvalId);
      assert.equal(parsedRedraftEv.redraftAttempt, 1);
      assert.equal(
        JSON.stringify(redraftEvents[0]!.payload).includes("VIP list"),
        false,
      );

      // Publish active "auto" Trust Grant for agentId, then submit redraftAttempt=1 and redraftAttempt=2 runs.
      const boundedGrant = makeBoundedGrant({
        id: "grant-p3-promo",
        actor: { kind: "agent", agentId },
        action: "p3mod.circuitSend",
        createdByUserId: ownerId,
      });
      const noBreakerGrant = makeBoundedGrant({
        id: "grant-p3-nobreaker",
        actor: { kind: "agent", agentId },
        action: "p3mod.noBreakerSend",
        createdByUserId: ownerId,
      });
      const expiredCarryoverGrant = makeBoundedGrant({
        id: "grant-p3-expired-disabled",
        enabled: false,
        actor: { kind: "agent", agentId },
        action: "p3mod.circuitSend",
        expiresAt: new Date(Date.now() - 86_400_000).toISOString(),
        createdByUserId: ownerId,
      });
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [boundedGrant, noBreakerGrant, expiredCarryoverGrant],
          },
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );

      // Carryover fix: publishing an unrelated policy edit while an untouched/disabled expired grant remains must succeed.
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [boundedGrant, noBreakerGrant, expiredCarryoverGrant],
          },
          expectedRevision: 1,
        },
        owner,
        randomUUID(),
      );

      // Resubmitting redraftAttempt=1 STILL lands pending (Trust Grant bypassed on redraft floor).
      const redraftRun1 = randomUUID();
      redraftLineageByRunId.set(redraftRun1, {
        redraftAttempt: 1,
        redraftedFromApprovalId: agentPending.approvalId,
      });
      const redraft1Outcome = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "p3mod.circuitSend",
          { campaignId: "redraft-1", subject: "Redraft v1", recipientCount: 5 },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: agentId, runId: redraftRun1 },
            permissions: ["p3mod:write"],
          },
          randomUUID(),
        ),
      );
      const redraft1View = WorkspaceApproval.parse(
        await h.runtime.execute(
          "workspace.approval.get",
          { id: redraft1Outcome.approvalId },
          owner,
        ),
      );
      assert.equal(redraft1View.status, "pending");
      assert.equal(redraft1View.redraftAttempt, 1);
      assert.equal(redraft1View.redraftedFromApprovalId, agentPending.approvalId);
      assert.equal(redraft1View.policyDecision?.matchedGrantId, null);

      // Reject attempt 1 -> attempt 2 allowed; attempt 2 cannot request a 3rd redraft.
      await h.runtime.execute(
        "workspace.approval.reject",
        {
          id: redraft1Outcome.approvalId,
          expectedVersion: 1,
          requestRedraft: true,
          redraftFeedback: "Second revision",
        },
        owner,
        randomUUID(),
      );
      const redraftRun2 = randomUUID();
      redraftLineageByRunId.set(redraftRun2, {
        redraftAttempt: 2,
        redraftedFromApprovalId: redraft1Outcome.approvalId,
      });
      const redraft2Outcome = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "p3mod.circuitSend",
          { campaignId: "redraft-2", subject: "Redraft v2", recipientCount: 5 },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: agentId, runId: redraftRun2 },
            permissions: ["p3mod:write"],
          },
          randomUUID(),
        ),
      );
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.reject",
            {
              id: redraft2Outcome.approvalId,
              expectedVersion: 1,
              requestRedraft: true,
              redraftFeedback: "Third time should fail",
            },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );

      // 2. Ongoing Grant Promotion guards:
      // 2a. Fails without consumed execution history.
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.grant.promote",
            { grantId: boundedGrant.id, expectedRevision: 2 },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );

      // 2b. Execute both grants once, then test hasCircuitBreaker requirement + owner-only + promotion!
      await h.runtime.execute(
        "p3mod.circuitSend",
        { campaignId: "grant-exec-1", subject: "Proven Run", recipientCount: 5 },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: agentId },
          permissions: ["p3mod:write"],
        },
        randomUUID(),
      );
      await h.runtime.execute(
        "p3mod.noBreakerSend",
        { campaignId: "nobreaker-exec-1", subject: "No Breaker", recipientCount: 5 },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: agentId },
          permissions: ["p3mod:write"],
        },
        randomUUID(),
      );

      // No circuit breaker -> CONFLICT.
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.grant.promote",
            { grantId: noBreakerGrant.id, expectedRevision: 2 },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );
      // Editor cannot promote -> FORBIDDEN.
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.grant.promote",
            { grantId: boundedGrant.id, expectedRevision: 2 },
            editor,
            randomUUID(),
          ),
        "FORBIDDEN",
      );

      // Owner promotes boundedGrant -> ongoing!
      await h.runtime.execute(
        "workspace.approval.grant.promote",
        { grantId: boundedGrant.id, expectedRevision: 2 },
        owner,
        randomUUID(),
      );
      const policyAfterPromote = ApprovalPolicyConfigurationV2.parse(
        (
          (await h.runtime.execute(
            "workspace.approval.policy.get",
            {},
            owner,
          )) as { content: unknown }
        ).content,
      );
      const promotedGrant = policyAfterPromote.trustGrants.find(
        (g) => g.id === boundedGrant.id,
      )!;
      assert.equal(promotedGrant.duration, "ongoing");
      assert.equal(promotedGrant.expiresAt, null);
      assert.equal(promotedGrant.promotedFromDuration, "30d");
      assert.ok(promotedGrant.promotedAt);

      // Catalog exposes hasCircuitBreaker.
      const catalogRes = (await h.runtime.execute(
        "workspace.approval.policy.catalog",
        {},
        owner,
      )) as { actions: Array<{ name: string; hasCircuitBreaker?: boolean }> };
      assert.equal(
        catalogRes.actions.find((a) => a.name === "p3mod.circuitSend")
          ?.hasCircuitBreaker,
        true,
      );
      assert.equal(
        catalogRes.actions.find((a) => a.name === "p3mod.noBreakerSend")
          ?.hasCircuitBreaker,
        false,
      );

      // 3. 90-day check-in degradation -> worker sweep -> grant.checkIn recovery.
      const lifecycleWorker = h.workers.list().find(
        (w) => w.id === "approval-lifecycle",
      )!;
      // Initially nextWakeAt is ~90d out and runOnce does NOT run sweep prematurely.
      const initialWake = await lifecycleWorker.nextWakeAt!({
        db,
        organizationId: orgId,
        ports: h.ports,
      });
      assert.ok(initialWake instanceof Date);

      // Backdate nextCheckInDueAt into the past -> approval-lifecycle degrades to veto_window!
      await db
        .update(workspaceGrantState)
        .set({
          nextCheckInDueAt: new Date(Date.now() - 60_000),
          lastExecutedAt: new Date(Date.now() - 3 * 86_400_000),
        })
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, boundedGrant.id),
          ),
        );
      const ranDegrade = await lifecycleWorker.runOnce({
        db,
        runtime: h.runtime,
        ports: h.ports,
        organizationId: orgId,
        signal: new AbortController().signal,
      });
      assert.equal(ranDegrade, true);

      const degradedOutcome = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "p3mod.circuitSend",
          { campaignId: "degraded-veto-1", subject: "Degraded Auto->Veto", recipientCount: 5 },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: agentId },
            permissions: ["p3mod:write"],
          },
          randomUUID(),
        ),
      );
      assert.ok(degradedOutcome.autoRunsAt);
      await h.runtime.execute(
        "workspace.approval.veto",
        { id: degradedOutcome.approvalId, expectedVersion: 1 },
        owner,
        randomUUID(),
      );

      // Owner check-in restores auto mode.
      const checkedInState = TrustGrantStateView.parse(
        await h.runtime.execute(
          "workspace.approval.grant.checkIn",
          { grantId: boundedGrant.id },
          owner,
          randomUUID(),
        ),
      );
      assert.equal(checkedInState.degradedToVetoAt, null);
      assert.ok(checkedInState.nextCheckInDueAt);

      const restoredAuto = (await h.runtime.execute(
        "p3mod.circuitSend",
        { campaignId: "restored-auto-1", subject: "CheckIn Restored Auto", recipientCount: 5 },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: agentId },
          permissions: ["p3mod:write"],
        },
        randomUUID(),
      )) as { sent?: boolean };
      assert.equal(restoredAuto.sent, true);

      // 4. 30-day dormancy suspension.
      const dormantStamp = new Date(Date.now() - 31 * 86_400_000);
      await db
        .update(workspaceGrantState)
        .set({
          lastExecutedAt: dormantStamp,
          lastCheckedInAt: dormantStamp,
        })
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, boundedGrant.id),
          ),
        );
      const ranDormancy = await lifecycleWorker.runOnce({
        db,
        runtime: h.runtime,
        ports: h.ports,
        organizationId: orgId,
        signal: new AbortController().signal,
      });
      assert.equal(ranDormancy, true);

      const dormantPending = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "p3mod.circuitSend",
          { campaignId: "dormant-manual-1", subject: "Dormant Manual", recipientCount: 5 },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: agentId },
            permissions: ["p3mod:write"],
          },
          randomUUID(),
        ),
      );
      const dormantApprovalView = WorkspaceApproval.parse(
        await h.runtime.execute(
          "workspace.approval.get",
          { id: dormantPending.approvalId },
          owner,
        ),
      );
      assert.equal(dormantApprovalView.status, "pending");
      assert.equal(dormantApprovalView.policyDecision?.matchedGrantId, null);
      const digestDuringDormancy = ApprovalTrustDigestResult.parse(
        await h.runtime.execute(
          "workspace.approval.digest",
          { lookbackDays: 7 },
          owner,
        ),
      );
      assert.equal(digestDuringDormancy.dormantExpired, 1);
      // With all ongoing grants paused and no due approvals, approval-lifecycle stays 100% idle.
      assert.equal(
        await lifecycleWorker.nextWakeAt!({
          db,
          organizationId: orgId,
          ports: h.ports,
        }),
        null,
      );
      assert.equal(
        await lifecycleWorker.runOnce({
          db,
          runtime: h.runtime,
          ports: h.ports,
          organizationId: orgId,
          signal: new AbortController().signal,
        }),
        false,
      );

      // 5. Grantor standing loss suspends active grant when creator is demoted to viewer.
      await h.runtime.execute(
        "workspace.approval.grant.resume",
        { grantId: boundedGrant.id },
        owner,
        randomUUID(),
      );
      await setMembership(db, orgId, ownerId, "viewer");
      const standingLostPending = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "p3mod.circuitSend",
          { campaignId: "grantor-demoted", subject: "Demoted Grantor", recipientCount: 5 },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: agentId },
            permissions: ["p3mod:write"],
          },
          randomUUID(),
        ),
      );
      // Restore owner membership for remaining assertions.
      await setMembership(db, orgId, ownerId, "owner");
      const standingLostView = WorkspaceApproval.parse(
        await h.runtime.execute(
          "workspace.approval.get",
          { id: standingLostPending.approvalId },
          owner,
        ),
      );
      assert.equal(standingLostView.status, "pending");
      assert.equal(standingLostView.policyDecision?.matchedGrantId, null);

      // 6. Behavioral Suggestions, Consequence Replay & Weekly Digest:
      // Approve 3 repeated requests for a separate agent on noBreakerSend (uncovered after disabling noBreakerGrant).
      const suggestAgentId = `agent:suggest-${randomUUID().slice(0, 6)}`;
      await h.runtime.execute(
        "workspace.agent.register",
        {
          agentId: suggestAgentId,
          name: "Suggest Agent",
          description: "Triggers repeated manual approvals",
          responsibleUserId: ownerId,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        owner,
        randomUUID(),
      );
      for (let i = 0; i < 3; i++) {
        const p = PendingApprovalOutcome.parse(
          await h.runtime.execute(
            "p3mod.noBreakerSend",
            { campaignId: `sug-${i}`, subject: `Sug ${i}`, recipientCount: 12 },
            {
              organizationId: orgId,
              actor: { kind: "agent", id: suggestAgentId },
              permissions: ["p3mod:write"],
            },
            randomUUID(),
          ),
        );
        await h.runtime.execute(
          "workspace.approval.approve",
          { id: p.approvalId },
          owner,
          randomUUID(),
        );
      }
      const suggestionsRes = ApprovalGrantSuggestionsResult.parse(
        await h.runtime.execute(
          "workspace.approval.suggestions",
          { lookbackDays: 30, minApprovals: 3 },
          owner,
        ),
      );
      const sug = suggestionsRes.suggestions.find(
        (s) =>
          s.action === "p3mod.noBreakerSend" &&
          s.actor.kind === "agent" &&
          s.actor.agentId === suggestAgentId,
      );
      assert.ok(sug, "Expected grant suggestion for 3 repeated manual approvals");
      assert.equal(sug.approvedCount, 3);
      assert.equal(
        sug.pinnedScope.audienceDefinitionHash,
        "hash-aud-p3-0123456789abcdef",
      );
      assert.equal(sug.suggestedBudget.maxRecipientsPerExecution, 12);

      const replayRes = ApprovalConsequenceReplayResult.parse(
        await h.runtime.execute(
          "workspace.approval.replay",
          { lookbackDays: 30 },
          owner,
        ),
      );
      assert.ok(replayRes.counts.autoExecuted >= 3);
      assert.ok(replayRes.counts.manualApproved >= 3);
      assert.ok(replayRes.counts.vetoed >= 1);
      assert.ok(replayRes.counts.redrafted >= 2);
      assert.ok(replayRes.byAction.length >= 2);

      const digestRes = ApprovalTrustDigestResult.parse(
        await h.runtime.execute(
          "workspace.approval.digest",
          { lookbackDays: 7 },
          owner,
        ),
      );
      assert.ok(digestRes.autoExecuted >= 3);
      assert.ok(digestRes.topGrantedActions.length >= 1);

      // 7. Email chokepoint strictly requires expectedTargetRecordRef when executionAuthorizationId is supplied.
      const domain = `out.p3-${randomUUID().slice(0, 6)}.test`;
      const senderRes = (await h.runtime.execute(
        "workspace.email.sender.register",
        {
          senderKey: `out:${domain}`,
          fromAddress: `ops@${domain}`,
          providerKind: "agentmail",
          mailLane: "outbound_1to1",
          transport: "email.outbound",
          module: "outbound",
        },
        owner,
        randomUUID(),
      )) as { id: string };
      await db
        .update(emailSenders)
        .set({
          status: "active",
          dnsStatusJson: {
            ok: true,
            domain,
            checkedAt: new Date().toISOString(),
            spf: { ok: true, records: [], detail: null },
            dkim: { ok: true, records: [], detail: null },
            dmarc: { ok: true, records: [], detail: null },
            mx: { ok: true, records: [], detail: null },
            errors: [],
          },
        })
        .where(eq(emailSenders.organizationId, orgId));
      const boundAuthId = await db.transaction((tx) =>
        mintExecutionAuthorizationInTx(tx, {
          organizationId: orgId,
          action: "outbound.email.send",
          requesterKind: "agent",
          requesterId: agentId,
          responsibleMemberId: ownerId,
          basis: "approval",
          targetRecordRef: { module: "outbound", type: "email", id: "em-p3-1" },
          contentFingerprint: "fp-p3-1",
        }),
      );
      // Fingerprint-only without expectedTargetRecordRef MUST fail closed in email chokepoint.
      const missingRefBlocked = await dispatchOutboundEmail({
        db,
        bus: h.bus,
        ports: h.ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: senderRes.id,
        requesterKind: "agent",
        executionAuthorizationId: boundAuthId,
        expectedAction: "outbound.email.send",
        expectedContentFingerprint: "fp-p3-1",
        credentials: { apiKey: "k" },
        dnsResolver: {
          resolveMx: async () => [{ exchange: `mx.${domain}`, priority: 10 }],
          resolveTxt: async () => [],
        },
        message: {
          from: `ops@${domain}`,
          to: `target@${domain}`,
          subject: "No target ref",
          text: "Body",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `p3-${randomUUID()}`,
        },
      });
      assert.equal(missingRefBlocked.status, "blocked");
      if (missingRefBlocked.status === "blocked") {
        assert.equal(missingRefBlocked.blockReason, "authorization_invalid");
      }
    } finally {
      await cleanupOrg(orgId, createdUsers);
    }
  },
);

test(
  "Phase 3 completion: externalTool.invoke pins installedExternalTool facts & external_send category, and customModule schema mutations emit customModuleId facts",
  { skip },
  async () => {
    const orgId = randomUUID();
    const createdUsers: string[] = [];
    const ownerId = await seedUser(orgId, "owner", "p3-ext");
    createdUsers.push(ownerId);

    try {
      const plugins = new PluginRegistry();
      const configurations = new ConfigurationRegistry();
      const actions = new ActionRegistry(plugins);
      const attributes = new AttributeRegistry(plugins);
      const bus = new PostgresOutboxEventBus(db);
      const ports = new PortRegistry(plugins);
      const workers = new WorkerLoopRegistry(plugins);
      const runtime = new ActionRuntime(db, actions, bus, ports);

      const extAppId = randomUUID();
      const pinnedHash = "sha256:ext-p3-tool-v1";
      const descriptor: ExternalToolDescriptor = {
        appId: extAppId,
        appSlug: "slack-p3",
        appName: "Slack P3",
        toolName: "post_message",
        canonicalName: "ext.slack-p3.post_message",
        mcpName: "slack_p3_post_message",
        description: "Send Slack message",
        source: "mcp",
        riskTier: "external_effect",
        defaultApproval: "auto",
        inputSchema: { type: "object" },
        pinnedHash,
        requiresReconfirmation: false,
      };
      const extProvider: ServerPlugin = {
        manifest: {
          name: "p3ext",
          version: "0.1.0",
          apiVersion: `^${PLUGIN_API_VERSION}`,
          description: "External tool port test provider",
          entities: [],
          permissions: [],
          publishes: [],
          subscribes: [],
          actions: [],
          provides: [ExternalToolPort.key],
        },
        install({ ports: portReg }) {
          portReg.provide("p3ext", ExternalToolPort, {
            async listEnabledTools() {
              return [descriptor];
            },
            async findTool(_db, _orgId, appSlug, toolName) {
              return appSlug === descriptor.appSlug &&
                toolName === descriptor.toolName
                ? descriptor
                : null;
            },
            async enqueueWriteExecutionInTx() {
              const ts = new Date().toISOString();
              return {
                id: randomUUID(),
                organizationId: orgId,
                appId: extAppId,
                appSlug: descriptor.appSlug,
                toolName: descriptor.toolName,
                canonicalName: descriptor.canonicalName,
                source: "mcp" as const,
                status: "queued" as const,
                attempts: 0,
                input: {},
                result: null,
                error: null,
                approvalId: null,
                idempotencyKey: randomUUID(),
                externalLinkId: null,
                startedAt: null,
                completedAt: null,
                createdAt: ts,
                updatedAt: ts,
              };
            },
            async executeReadTool() {
              return { ok: true as const, result: {} };
            },
            async getExecutionStatus() {
              return null;
            },
            async listDynamicAutomationEvents() {
              return [];
            },
          });
        },
      };

      plugins.register(workspacePlugin.manifest);
      plugins.register(extProvider.manifest);
      const installCtx = {
        actions,
        attributes,
        configurations,
        bus,
        ports,
        workers,
        execute: runtime.execute.bind(runtime),
      };
      workspacePlugin.install(installCtx);
      extProvider.install(installCtx);

      assert.deepEqual(
        actions.get("workspace.externalTool.invoke").governanceCategories,
        ["external_send"],
      );
      assert.deepEqual(
        actions.get("workspace.externalApp.remove").governanceCategories,
        ["destructive"],
      );

      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [
          "configuration:publish",
          "app:manage",
          "custom-module:read",
          "custom-module:write",
          "connection:read",
          "connection:manage",
          APPROVAL_READ,
          APPROVAL_MANAGE,
        ],
      };

      const createdMod = (await runtime.execute(
        "workspace.customModule.create",
        {
          slug: "deals-p3",
          name: "Deals P3",
          singularName: "Deal P3",
          description: "Custom deals",
          icon: "briefcase",
          enabled: true,
          defaultLayout: "table",
          fields: [{ key: "stage", label: "Stage", type: "text" }],
        },
        owner,
        randomUUID(),
      )) as { id: string; slug: string };

      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: false,
            fourEyesApproval: false,
            extraChecks: [
              {
                id: "ec-ext-category",
                name: "Hold external_send external tools",
                enabled: true,
                governanceCategories: ["external_send"],
                installedExternalTools: [
                  {
                    installationId: extAppId,
                    toolName: "post_message",
                    schemaHash: pinnedHash,
                  },
                ],
                effect: "require_approval",
              },
              {
                id: "ec-custom-module-id",
                name: "Hold changes on custom module by id",
                enabled: true,
                modules: [createdMod.id],
                effect: "require_approval",
              },
            ],
            trustGrants: [],
          },
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );

      // 1. workspace.externalTool.invoke matches external_send + pinned hash and records installedExternalTool facts.
      const extPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "workspace.externalTool.invoke",
          {
            appSlug: "slack-p3",
            toolName: "post_message",
            input: { text: "hello" },
          },
          owner,
          randomUUID(),
        ),
      );
      const extView = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: extPending.approvalId },
          owner,
        ),
      );
      assert.deepEqual(extView.policyDecision?.matchedExtraCheckIds, [
        "ec-ext-category",
      ]);
      assert.deepEqual(extView.policyDecision?.factsSnapshot["installedExternalTool"], {
        installationId: extAppId,
        appSlug: "slack-p3",
        toolName: "post_message",
        schemaHash: pinnedHash,
      });

      // 2. workspace.customModule.update & setEnabled emit customModuleId facts and match Extra Checks targeting modules: [createdMod.id].
      const modUpdatePending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "workspace.customModule.update",
          {
            slug: "deals-p3",
            expectedVersion: 1,
            name: "Deals P3 Updated",
          },
          owner,
          randomUUID(),
        ),
      );
      const modUpdateView = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: modUpdatePending.approvalId },
          owner,
        ),
      );
      assert.deepEqual(modUpdateView.policyDecision?.matchedExtraCheckIds, [
        "ec-custom-module-id",
      ]);
      assert.equal(
        modUpdateView.policyDecision?.factsSnapshot["customModuleId"],
        createdMod.id,
      );
      assert.equal(
        modUpdateView.policyDecision?.factsSnapshot["customModuleSlug"],
        "deals-p3",
      );
    } finally {
      await cleanupOrg(orgId, createdUsers);
    }
  },
);

test(
  "Phase 3 hardening: policy.publish ongoing preconditions, demotion/revert lifecycle cleanup, and dormant resume anchor",
  { skip },
  async () => {
    const orgId = randomUUID();
    const createdUsers: string[] = [];
    const ownerId = await seedUser(orgId, "owner", "p3-hardening-owner");
    createdUsers.push(ownerId);

    try {
      const h = createHarness();
      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [
          APPROVAL_MANAGE,
          APPROVAL_READ,
          "configuration:publish",
          "agent:manage",
          "p3mod:write",
        ],
      };
      const agentId = `agent:p3-hardening-${randomUUID().slice(0, 6)}`;
      await h.runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Hardening Agent",
          responsibleUserId: ownerId,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        owner,
        randomUUID(),
      );
      const agentPrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId },
        permissions: ["p3mod:write"],
      };

      const boundedGrant = makeBoundedGrant({
        id: "grant-hardening",
        actor: { kind: "agent", agentId },
        createdByUserId: ownerId,
      });
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [boundedGrant],
          },
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );
      // Record one execution under the 30d grant so promotion eligibility is satisfied.
      await h.runtime.execute(
        "p3mod.circuitSend",
        { campaignId: randomUUID(), subject: "Hardening Send", recipientCount: 5 },
        agentPrincipal,
        randomUUID(),
      );

      // 1a. Paused grant cannot be promoted to ongoing via policy.publish.
      await h.runtime.execute(
        "workspace.approval.grant.pause",
        { grantId: "grant-hardening", reason: "Hold before promotion" },
        owner,
        randomUUID(),
      );
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.policy.publish",
            {
              content: {
                schemaVersion: 2,
                humanConfirmationForAiSends: true,
                fourEyesApproval: false,
                extraChecks: [],
                trustGrants: [
                  {
                    ...boundedGrant,
                    duration: "ongoing",
                    expiresAt: null,
                    promotedFromDuration: "30d",
                    promotedAt: new Date().toISOString(),
                  },
                ],
              },
              expectedRevision: 1,
            },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );
      await h.runtime.execute(
        "workspace.approval.grant.resume",
        { grantId: "grant-hardening" },
        owner,
        randomUUID(),
      );

      // 1b. Disabled grant cannot be promoted to ongoing via policy.publish.
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [{ ...boundedGrant, enabled: false }],
          },
          expectedRevision: 1,
        },
        owner,
        randomUUID(),
      );
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.policy.publish",
            {
              content: {
                schemaVersion: 2,
                humanConfirmationForAiSends: true,
                fourEyesApproval: false,
                extraChecks: [],
                trustGrants: [
                  {
                    ...boundedGrant,
                    enabled: true,
                    duration: "ongoing",
                    expiresAt: null,
                    promotedFromDuration: "30d",
                    promotedAt: new Date().toISOString(),
                  },
                ],
              },
              expectedRevision: 2,
            },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );

      // Re-enable bounded grant, then test expired grant promotion failure via DB row backfill.
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [{ ...boundedGrant, enabled: true }],
          },
          expectedRevision: 2,
        },
        owner,
        randomUUID(),
      );
      await h.runtime.execute(
        "workspace.approval.grant.resume",
        { grantId: "grant-hardening" },
        owner,
        randomUUID(),
      );
      // Publish a short-lived bounded grant, wait for it to expire, then confirm promotion fails.
      const soonExpiredIso = new Date(Date.now() + 150).toISOString();
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [{ ...boundedGrant, expiresAt: soonExpiredIso }],
          },
          expectedRevision: 3,
        },
        owner,
        randomUUID(),
      );
      await new Promise((r) => setTimeout(r, 250));
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.policy.publish",
            {
              content: {
                schemaVersion: 2,
                humanConfirmationForAiSends: true,
                fourEyesApproval: false,
                extraChecks: [],
                trustGrants: [
                  {
                    ...boundedGrant,
                    duration: "ongoing",
                    expiresAt: null,
                    promotedFromDuration: "30d",
                    promotedAt: new Date().toISOString(),
                  },
                ],
              },
              expectedRevision: 4,
            },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );

      // Restore valid expiry and promote cleanly via policy.publish.
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [boundedGrant],
          },
          expectedRevision: 4,
        },
        owner,
        randomUUID(),
      );
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [
              {
                ...boundedGrant,
                duration: "ongoing",
                expiresAt: null,
                promotedFromDuration: "30d",
                promotedAt: new Date().toISOString(),
              },
            ],
          },
          expectedRevision: 5,
        },
        owner,
        randomUUID(),
      );

      // Verify promoted state initialized check-in and lastExecutedAt.
      const [promotedState] = await db
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-hardening"),
          ),
        );
      assert.ok(promotedState?.nextCheckInDueAt);
      assert.ok(promotedState?.lastCheckedInAt);
      assert.ok(promotedState?.lastExecutedAt);

      // 2. Resume after dormant_30d keeps grant active and refreshes dormancy anchors.
      const staleAt = new Date(Date.now() - 40 * 86_400_000);
      await db
        .update(workspaceGrantState)
        .set({
          lastExecutedAt: staleAt,
          lastCheckedInAt: staleAt,
          nextCheckInDueAt: staleAt,
        })
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-hardening"),
          ),
        );
      const lifecycleWorker = h.workers
        .list()
        .find((loop) => loop.id === "approval-lifecycle")!;
      assert.ok(lifecycleWorker);
      const ranDormant = await lifecycleWorker.runOnce({
        db,
        runtime: h.runtime,
        organizationId: orgId,
        ports: h.ports,
        signal: new AbortController().signal,
      });
      assert.equal(ranDormant, true);
      const [dormantRow] = await db
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-hardening"),
          ),
        );
      assert.ok(dormantRow?.dormantExpiredAt);
      assert.equal(dormantRow?.pauseReason, "dormant_30d");

      // Resume refreshes lastExecutedAt + lastCheckedInAt + nextCheckInDueAt so grant stays active.
      const resumedView = TrustGrantStateView.parse(
        await h.runtime.execute(
          "workspace.approval.grant.resume",
          { grantId: "grant-hardening" },
          owner,
          randomUUID(),
        ),
      );
      assert.equal(resumedView.pausedAt, null);
      assert.equal(resumedView.dormantExpiredAt, null);
      assert.ok(
        resumedView.lastExecutedAt &&
          Date.parse(resumedView.lastExecutedAt) > staleAt.getTime(),
      );
      const ranAfterResume = await lifecycleWorker.runOnce({
        db,
        runtime: h.runtime,
        organizationId: orgId,
        ports: h.ports,
        signal: new AbortController().signal,
      });
      assert.equal(ranAfterResume, false);
      await h.runtime.execute(
        "p3mod.circuitSend",
        { campaignId: randomUUID(), subject: "Hardening Send", recipientCount: 5 },
        agentPrincipal,
        randomUUID(),
      );

      // 3. Demotion back to 30d clears ongoing lifecycle columns so nextWakeAt does not spin.
      await db
        .update(workspaceGrantState)
        .set({
          nextCheckInDueAt: staleAt,
          degradedToVetoAt: staleAt,
          degradedReason: "checkin_overdue_90d",
        })
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-hardening"),
          ),
        );
      await h.runtime.execute(
        "workspace.approval.policy.revert",
        { targetRevision: 5, expectedRevision: 6 },
        owner,
        randomUUID(),
      );
      const [demotedRow] = await db
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-hardening"),
          ),
        );
      assert.equal(demotedRow?.nextCheckInDueAt, null);
      assert.equal(demotedRow?.degradedToVetoAt, null);
      assert.equal(demotedRow?.degradedReason, null);
      assert.equal(demotedRow?.dormantExpiredAt, null);
      const wakeAfterRevert = await lifecycleWorker.nextWakeAt!({
        db,
        organizationId: orgId,
        ports: h.ports,
      });
      assert.equal(wakeAfterRevert, null);
      const ranAfterRevert = await lifecycleWorker.runOnce({
        db,
        runtime: h.runtime,
        organizationId: orgId,
        ports: h.ports,
        signal: new AbortController().signal,
      });
      assert.equal(ranAfterRevert, false);
    } finally {
      await cleanupOrg(orgId, createdUsers);
    }
  },
);

test(
  "Phase 3 security invariants: concurrent checkedMigrate, promotion lock/hash parity, owner-only standing persistence, veto facts actor, redraft checkpoint lineage, and delivery metadata",
  { skip },
  async () => {
    // 1. Concurrent migrateCore calls across independent pools and shared max: 2 pool serialize cleanly.
    const pools = Array.from({ length: 4 }, () => createDb(connectionString!));
    try {
      await Promise.all(pools.map((p) => migrateCore(p.db)));
    } finally {
      await Promise.all(pools.map((p) => p.close()));
    }
    const sharedPool = createDb(connectionString!, { max: 2 });
    try {
      await Promise.all([
        migrateCore(sharedPool.db),
        migrateCore(sharedPool.db),
        migrateCore(sharedPool.db),
      ]);
    } finally {
      await sharedPool.close();
    }

    const orgId = randomUUID();
    const createdUsers: string[] = [];
    const ownerId = await seedUser(orgId, "owner", "p3-sec-owner");
    const secondOwnerId = await seedUser(orgId, "owner", "p3-sec-owner2");
    createdUsers.push(ownerId, secondOwnerId);

    try {
      const redraftRunId = randomUUID();
      const priorApprovalId = randomUUID();
      const redraftLineageByRunId = new Map([
        [redraftRunId, { redraftAttempt: 1, redraftedFromApprovalId: priorApprovalId }],
      ]);

      // Register a veto-window-testable action whose approvalPolicyFacts checks ctx.actor !== service.
      let factsSawActorKind: string | null = null;
      const actorFactsPlugin: ServerPlugin = {
        manifest: {
          name: "p3facts",
          version: "0.1.0",
          apiVersion: `^${PLUGIN_API_VERSION}`,
          description: "Test plugin verifying veto expiry facts actor",
          entities: [],
          permissions: ["p3facts:write"],
          publishes: [],
          subscribes: [],
          actions: ["p3facts.send"],
          provides: [NotificationDeliveryPort.key],
        },
        install({ actions, ports: pPorts }) {
          pPorts.provide("p3facts", NotificationDeliveryPort, {
            provider: "slack",
            approverRoles: ["owner", "editor"],
            async deliver() {
              return { status: "sent", messageId: "1800000000.000001" };
            },
          });
          actions.register("p3facts", {
            name: "p3facts.send",
            description: "Send requiring non-service actor in facts",
            permission: "p3facts:write",
            mutation: true,
            riskTier: "external_effect",
            externalSend: true,
            agentInvocable: true,
            personalAiCallable: true,
            allowPolicyGrant: true,
            hasCircuitBreaker: true,
            governanceCategories: ["external_send"],
            approvalPolicyFacts: (input, ctx) => {
              factsSawActorKind = ctx.actor.kind;
              if (ctx.actor.kind === "service") {
                throw new ActionError("FORBIDDEN", "Service actor not permitted in facts");
              }
              return {
                recipientCount: (input as { recipientCount: number }).recipientCount,
                audienceDefinitionHash: "hash-aud-p3-0123456789abcdef",
                senderId: "sender-1",
              };
            },
            input: z.object({ recipientCount: z.number().int().positive() }),
            output: z.object({
              ok: z.boolean().optional(),
              status: z.literal("pending_approval").optional(),
              approvalId: z.string().optional(),
              autoRunsAt: z.string().optional(),
            }),
            handler: async () => ({ ok: true }),
          });
        },
      };
      const h = createHarness({
        redraftLineageByRunId,
        extraPlugins: [actorFactsPlugin, teamPlugin],
      });

      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [
          APPROVAL_MANAGE,
          APPROVAL_READ,
          APPROVAL_CHECKPOINT,
          "configuration:publish",
          "agent:manage",
          "p3mod:write",
          "p3facts:write",
          "connection:manage",
          "notification:deliver",
        ],
      };
      const secondOwner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: secondOwnerId },
        permissions: [APPROVAL_MANAGE, APPROVAL_READ, "configuration:publish"],
      };
      const agentId = `agent:p3-sec-${randomUUID().slice(0, 6)}`;
      await h.runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Sec Agent",
          responsibleUserId: secondOwnerId,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        owner,
        randomUUID(),
      );
      const agentPrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId },
        permissions: ["p3mod:write", "p3facts:write", APPROVAL_CHECKPOINT],
      };

      const boundedGrant = makeBoundedGrant({
        id: "grant-sec-promo",
        actor: { kind: "agent", agentId },
        createdByUserId: ownerId,
      });
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [
              {
                id: "ec-sec-review",
                name: "High Recipient Review",
                enabled: true,
                actions: ["p3facts.send"],
                conditions: { minRecipients: 500 },
                effect: "require_approval",
              },
            ],
            trustGrants: [
              boundedGrant,
              makeBoundedGrant({
                id: "grant-sec-facts-veto",
                actor: { kind: "agent", agentId },
                action: "p3facts.send",
                mode: "veto_window",
                vetoWindowMinutes: 15,
                createdByUserId: secondOwnerId,
              }),
            ],
          },
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );

      // Execute once under bounded grant (revision 1).
      await h.runtime.execute(
        "p3mod.circuitSend",
        { campaignId: randomUUID(), subject: "Sec Warmup", recipientCount: 5 },
        agentPrincipal,
        randomUUID(),
      );

      // 2a. Widen bounded grant budget in rev 2 -> promoting in same publish OR before re-executing under new hash fails.
      const policyR1 = ApprovalPolicyConfigurationV2.parse(
        ((await h.runtime.execute("workspace.approval.policy.get", {}, owner)) as { content: unknown }).content,
      );
      const widenedGrant: TrustGrantRule = {
        ...boundedGrant,
        budget: { ...boundedGrant.budget, maxExecutionsPerWindow: 50 },
      };
      // Simultaneous widen + promote in policy.publish fails with CONFLICT.
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.policy.publish",
            {
              content: {
                ...policyR1,
                trustGrants: [
                  {
                    ...widenedGrant,
                    duration: "ongoing",
                    expiresAt: null,
                    promotedFromDuration: "30d",
                    promotedAt: new Date().toISOString(),
                  },
                  policyR1.trustGrants[1]!,
                ],
              },
              expectedRevision: 1,
            },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );
      // Publish widened bounded grant first (rev 2), then try grant.promote before executing under new hash -> CONFLICT.
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            ...policyR1,
            trustGrants: [widenedGrant, policyR1.trustGrants[1]!],
          },
          expectedRevision: 1,
        },
        owner,
        randomUUID(),
      );
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.grant.promote",
            { grantId: "grant-sec-promo", expectedRevision: 2 },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );

      // Execute under the widened bounded hash -> now promotion succeeds cleanly (rev 3).
      await h.runtime.execute(
        "p3mod.circuitSend",
        { campaignId: randomUUID(), subject: "Widened Warmup", recipientCount: 5 },
        agentPrincipal,
        randomUUID(),
      );
      await h.runtime.execute(
        "workspace.approval.grant.promote",
        { grantId: "grant-sec-promo", expectedRevision: 2 },
        owner,
        randomUUID(),
      );

      // 2b. Modifying budget/scope/mode on an already-ongoing grant is refused.
      const policyR3 = ApprovalPolicyConfigurationV2.parse(
        ((await h.runtime.execute("workspace.approval.policy.get", {}, owner)) as { content: unknown }).content,
      );
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.policy.publish",
            {
              content: {
                ...policyR3,
                trustGrants: [
                  {
                    ...policyR3.trustGrants[0]!,
                    budget: { ...widenedGrant.budget, maxExecutionsPerWindow: 99 },
                  },
                  policyR3.trustGrants[1]!,
                ],
              },
              expectedRevision: 3,
            },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );

      // 3. Live 30d dormancy verified directly inside ExecutionAuthorizationPort.verifyInTx before sweep.
      const authPort = h.ports.get(ExecutionAuthorizationPort)!;
      const [curGrantState] = await db
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sec-promo"),
          ),
        );
      assert.ok(curGrantState);

      // Verify post-lock reserveGrantBudgetInTx check-in degradation & missing deadline fail-closed.
      const overdueCheckInAt = new Date(Date.now() - 60_000);
      await db
        .update(workspaceGrantState)
        .set({ nextCheckInDueAt: overdueCheckInAt })
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sec-promo"),
          ),
        );
      const postLockDegraded = await db.transaction((tx) =>
        reserveGrantBudgetInTx(tx, {
          organizationId: orgId,
          grant: policyR3.trustGrants[0]!,
          facts: { recipientCount: 5 },
          dbNow: new Date(),
        }),
      );
      assert.equal(postLockDegraded.ok, true);
      if (postLockDegraded.ok) {
        assert.equal(postLockDegraded.degradedToVeto, true);
        assert.equal(postLockDegraded.effectiveMode, "veto_window");
      }
      await db
        .update(workspaceGrantState)
        .set({ nextCheckInDueAt: null, degradedToVetoAt: null, degradedReason: null })
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sec-promo"),
          ),
        );
      const missingDeadlineRes = await db.transaction((tx) =>
        reserveGrantBudgetInTx(tx, {
          organizationId: orgId,
          grant: policyR3.trustGrants[0]!,
          facts: { recipientCount: 5 },
          dbNow: new Date(),
        }),
      );
      assert.equal(missingDeadlineRes.ok, false);
      await db
        .update(workspaceGrantState)
        .set({ nextCheckInDueAt: curGrantState.nextCheckInDueAt })
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sec-promo"),
          ),
        );

      const mintedAuthId = await db.transaction((tx) =>
        mintExecutionAuthorizationInTx(tx, {
          organizationId: orgId,
          action: "p3mod.circuitSend",
          requesterKind: "agent",
          requesterId: agentId,
          responsibleMemberId: ownerId,
          basis: "policy_grant",
          grantId: "grant-sec-promo",
          grantContentHash: null,
          revocationGeneration: curGrantState.revocationGeneration,
          contentFingerprint: "fp-dormant-verify",
        }),
      );
      const staleDormant = new Date(Date.now() - 35 * 86_400_000);
      await db
        .update(workspaceGrantState)
        .set({ lastExecutedAt: staleDormant, lastCheckedInAt: staleDormant })
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sec-promo"),
          ),
        );
      const dormantVerify = await db.transaction((tx) =>
        authPort.verifyInTx(tx, {
          organizationId: orgId,
          executionAuthorizationId: mintedAuthId,
          action: "p3mod.circuitSend",
        }),
      );
      assert.equal(dormantVerify.ok, false);
      if (!dormantVerify.ok) {
        assert.equal(dormantVerify.policyRevoked, true);
        assert.match(dormantVerify.reason, /dormancy/i);
      }

      // Check grant.checkIn fails closed and bumps revocationGeneration on unswept 30d dormancy,
      // and grant.resume bumps revocationGeneration so the prior dormant authorization stays invalid.
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.grant.checkIn",
            { grantId: "grant-sec-promo" },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );
      const [postCheckInDormant] = await db
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sec-promo"),
          ),
        );
      assert.ok(postCheckInDormant?.dormantExpiredAt);
      assert.equal(
        postCheckInDormant?.revocationGeneration,
        curGrantState.revocationGeneration + 1,
      );

      // Reset anchors & grant state, then test resume generation bump + disabled grant resume refusal.
      const resumedAfterDormancy = TrustGrantStateView.parse(
        await h.runtime.execute(
          "workspace.approval.grant.resume",
          { grantId: "grant-sec-promo" },
          secondOwner,
          randomUUID(),
        ),
      );
      assert.equal(
        resumedAfterDormancy.revocationGeneration,
        (postCheckInDormant?.revocationGeneration ?? 1) + 1,
      );
      const postResumeOldAuth = await db.transaction((tx) =>
        authPort.verifyInTx(tx, {
          organizationId: orgId,
          executionAuthorizationId: mintedAuthId,
          action: "p3mod.circuitSend",
        }),
      );
      assert.equal(postResumeOldAuth.ok, false);
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.grant.resume",
            { grantId: "grant-does-not-exist" },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );

      await setMembership(db, orgId, ownerId, "editor");
      const [suspendedAfterDemote] = await db
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sec-promo"),
          ),
        );
      assert.ok(suspendedAfterDemote?.pausedAt);
      assert.equal(suspendedAfterDemote?.pauseReason, "grantor_standing_lost");

      // Re-promoting owner back to "owner" MUST NOT silently resurrect the suspended grant.
      await setMembership(db, orgId, ownerId, "owner");
      const [stillPausedAfterRePromote] = await db
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sec-promo"),
          ),
        );
      assert.ok(stillPausedAfterRePromote?.pausedAt);

      // 4. Explicit grant.resume restores grant-sec-facts-veto, reject({ requestRedraft: true }) refuses pending_veto, and expireSweep resolves facts as non-service actor.
      await h.runtime.execute(
        "workspace.approval.grant.resume",
        { grantId: "grant-sec-facts-veto" },
        owner,
        randomUUID(),
      );
      const vetoPending = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "p3facts.send",
          { recipientCount: 5 },
          agentPrincipal,
          randomUUID(),
        ),
      );
      await expectActionError(
        () =>
          h.runtime.execute(
            "workspace.approval.reject",
            {
              id: vetoPending.approvalId,
              requestRedraft: true,
              redraftFeedback: "Should fail on pending_veto",
            },
            secondOwner,
            randomUUID(),
          ),
        "CONFLICT",
      );

      // Seed confirmed veto delivery & backdate vetoExpiresAt -> expireSweep runs approvalPolicyFacts with agent actor!
      const connId = randomUUID();
      await db.insert(workspaceConnections).values({
        organizationId: orgId,
        id: connId,
        domain: "notifications",
        kind: "custom",
        provider: "slack",
        scope: "workspace",
        label: "Test Slack",
        status: "active",
        encryptedSecrets: "placeholder-sealed",
        secretKeys: ["botToken"],
        metadataJson: { approvalChannelId: "C123456" },
      });
      await db.insert(workspaceNotificationDeliveries).values({
        organizationId: orgId,
        id: randomUUID(),
        kind: "approval-veto-window",
        provider: "slack",
        connectionId: connId,
        subjectId: vetoPending.approvalId,
        subjectVersion: 1,
        recipientId: null,
        address: "C123456",
        status: "sent",
        sentAt: new Date(Date.now() - 10 * 60_000),
        createdAt: new Date(Date.now() - 10 * 60_000),
        updatedAt: new Date(Date.now() - 10 * 60_000),
      });
      await db
        .update(workspaceApprovals)
        .set({ vetoExpiresAt: new Date(Date.now() - 60_000) })
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            eq(workspaceApprovals.id, vetoPending.approvalId),
          ),
        );
      factsSawActorKind = null;
      const sweepRes = (await h.runtime.execute(
        "workspace.approval.expireSweep",
        { limit: 10 },
        {
          organizationId: orgId,
          actor: { kind: "service", id: "workspace:approval-lifecycle" },
          permissions: [APPROVAL_MANAGE],
        },
        randomUUID(),
      )) as { vetoExecutedCount: number };
      assert.equal(sweepRes.vetoExecutedCount, 1);
      assert.equal(factsSawActorKind, "agent");

      // 5. Notification delivery authorize includes non-PII governanceCategories, numeric matchedExtraCheckCount (never rule names),
      // and effective grantSummary.mode = "veto_window" for degraded ongoing grants.
      const highRecipPending = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "p3facts.send",
          { recipientCount: 600 },
          agentPrincipal,
          randomUUID(),
        ),
      );
      const deliveryWorker = notificationDeliveryPrincipal(orgId);
      await h.runtime.execute(
        "workspace.notificationDelivery.enqueue",
        { kind: "approval-requested", subjectId: highRecipPending.approvalId },
        deliveryWorker,
        randomUUID(),
      );
      const claimed = (await h.runtime.execute(
        "workspace.notificationDelivery.claim",
        {},
        deliveryWorker,
        randomUUID(),
      )) as { claim: { id: string; leaseToken: string; version: number } | null };
      assert.ok(claimed.claim);
      const authorizedPayload = (await h.runtime.execute(
        "workspace.notificationDelivery.authorize",
        claimed.claim,
        deliveryWorker,
      )) as {
        approval: {
          governanceCategories?: string[];
          matchedExtraCheckCount?: number;
        };
      } | null;
      assert.deepEqual(authorizedPayload?.approval.governanceCategories, ["external_send"]);
      assert.equal(authorizedPayload?.approval.matchedExtraCheckCount, 1);
      assert.ok(!JSON.stringify(authorizedPayload).includes("High Recipient Review"));
      assert.ok(!JSON.stringify(authorizedPayload).includes("matchedExtraCheckIds"));
      assert.ok(!JSON.stringify(authorizedPayload).includes("matchedGrantId"));
      await h.runtime.execute(
        "workspace.notificationDelivery.finish",
        { ...claimed.claim, outcome: "sent", messageId: "1800000000.000002" },
        deliveryWorker,
        randomUUID(),
      );

      // Degraded ongoing grant (mode="auto" -> pending_veto) must report grantSummary.mode="veto_window"
      // and implicit external_send category (even when governanceCategories=[] on p3mod.circuitSend).
      await h.runtime.execute(
        "workspace.approval.grant.resume",
        { grantId: "grant-sec-promo" },
        owner,
        randomUUID(),
      );
      const degradedPast = new Date(Date.now() - 60_000);
      await db
        .update(workspaceGrantState)
        .set({ nextCheckInDueAt: degradedPast, degradedToVetoAt: null })
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sec-promo"),
          ),
        );
      const degradedPending = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "p3mod.circuitSend",
          { campaignId: randomUUID(), subject: "Degraded Veto Delivery", recipientCount: 5 },
          agentPrincipal,
          randomUUID(),
        ),
      );
      await h.runtime.execute(
        "workspace.notificationDelivery.enqueue",
        { kind: "approval-veto-window", subjectId: degradedPending.approvalId },
        deliveryWorker,
        randomUUID(),
      );
      const claimedDegraded = (await h.runtime.execute(
        "workspace.notificationDelivery.claim",
        {},
        deliveryWorker,
        randomUUID(),
      )) as { claim: { id: string; leaseToken: string; version: number } | null };
      assert.ok(claimedDegraded.claim);
      const authorizedDegraded = (await h.runtime.execute(
        "workspace.notificationDelivery.authorize",
        claimedDegraded.claim,
        deliveryWorker,
      )) as {
        approval: {
          governanceCategories?: string[];
          grantSummary?: { mode?: string };
        };
      } | null;
      assert.deepEqual(authorizedDegraded?.approval.governanceCategories, ["external_send"]);
      assert.equal(authorizedDegraded?.approval.grantSummary?.mode, "veto_window");
      assert.ok(!JSON.stringify(authorizedDegraded).includes("matchedExtraCheckIds"));
      assert.ok(!JSON.stringify(authorizedDegraded).includes("matchedGrantId"));
      assert.ok(!JSON.stringify(authorizedDegraded).includes("grant-sec-promo"));

      // formatBudgetSummary omits undefinedh for lifetime caps and drops non-ISO currencies.
      assert.equal(
        formatBudgetSummary({
          maxExecutionsPerWindow: 10,
          maxRecipientsPerWindow: 25,
          maxAmountMinorPerWindow: 100,
          currency: "USD",
        }),
        "10 runs, 25 recipients, 100 USD",
      );
      assert.equal(
        formatBudgetSummary({
          maxAmountMinorPerWindow: 100,
          currency: "Jane Doe",
          windowHours: 24,
        }),
        "100/24h",
      );

      // 6. team.member.update({ role: null }) (removal) immediately suspends removed owner's grants.
      await h.runtime.execute(
        "workspace.approval.grant.resume",
        { grantId: "grant-sec-promo" },
        owner,
        randomUUID(),
      );
      const [beforeRemoval] = await db
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sec-promo"),
          ),
        );
      const [ownerMemberRow] = await db
        .select({ version: memberships.version })
        .from(memberships)
        .where(
          and(
            eq(memberships.organizationId, orgId),
            eq(memberships.userId, ownerId),
          ),
        );
      await h.runtime.execute(
        "team.member.update",
        {
          id: ownerId,
          role: null,
          expectedVersion: ownerMemberRow!.version,
        },
        { ...secondOwner, permissions: [...secondOwner.permissions, "team:manage"] },
        randomUUID(),
      );
      const [afterRemoval] = await db
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sec-promo"),
          ),
        );
      assert.ok(afterRemoval?.pausedAt);
      assert.equal(afterRemoval?.pauseReason, "grantor_standing_lost");
      assert.equal(
        afterRemoval?.revocationGeneration,
        (beforeRemoval?.revocationGeneration ?? 1) + 1,
      );

      // 6. requestCheckpoint propagates redraft lineage from AgentRunTriggererPort.
      const cpRes = (await h.runtime.execute(
        "workspace.approval.requestCheckpoint",
        {
          reason: "Redrafted checkpoint",
          checkpoint: {
            pipelineId: "pipe-1",
            commandPreview: "echo hi",
            stepTitle: "Step 1",
            stepIndex: 0,
            totalSteps: 1,
            remainingSteps: [],
          },
        },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: agentId, runId: redraftRunId },
          permissions: [APPROVAL_CHECKPOINT],
        },
        randomUUID(),
      )) as { approvalId: string };
      const cpView = WorkspaceApproval.parse(
        await h.runtime.execute(
          "workspace.approval.get",
          { id: cpRes.approvalId },
          secondOwner,
        ),
      );
      assert.equal(cpView.redraftAttempt, 1);
      assert.equal(cpView.redraftedFromApprovalId, priorApprovalId);
    } finally {
      await db
        .delete(workspaceNotificationDeliveries)
        .where(eq(workspaceNotificationDeliveries.organizationId, orgId));
      await db
        .delete(workspaceConnections)
        .where(eq(workspaceConnections.organizationId, orgId));
      await cleanupOrg(orgId, createdUsers);
    }
  },
);
