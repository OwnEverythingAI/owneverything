import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import {
  ApprovalPolicyConfigurationV2,
  ApprovalRedraftRequestedEvent,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  TrustGrantStateView,
  WorkspaceApproval,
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
import { configurationRevisions } from "../configuration/schema.ts";
import { actionReceipts } from "../db/records.ts";
import { outbox } from "../db/schema.ts";
import { managedAgents } from "./agent-schema.ts";
import {
  workspaceApprovalRuntimeState,
  workspaceApprovals,
  workspaceExecutionAuthorizations,
  workspaceGrantReservations,
  workspaceGrantState,
} from "./approval-schema.ts";
import { APPROVAL_MANAGE, APPROVAL_READ } from "./approvals.ts";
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
  await db.delete(workspaceExecutionAuthorizations).where(eq(workspaceExecutionAuthorizations.organizationId, orgId));
  await db.delete(workspaceGrantReservations).where(eq(workspaceGrantReservations.organizationId, orgId));
  await db.delete(workspaceGrantState).where(eq(workspaceGrantState.organizationId, orgId));
  await db.delete(workspaceApprovals).where(eq(workspaceApprovals.organizationId, orgId));
  await db.delete(workspaceApprovalRuntimeState).where(eq(workspaceApprovalRuntimeState.organizationId, orgId));
  await db.delete(personalMcpTokens).where(eq(personalMcpTokens.organizationId, orgId));
  await db.delete(managedAgents).where(eq(managedAgents.organizationId, orgId));
  await db.delete(memberships).where(eq(memberships.organizationId, orgId));
  await db.delete(configurationRevisions).where(eq(configurationRevisions.organizationId, orgId));
  await db.delete(actionReceipts).where(eq(actionReceipts.organizationId, orgId));
  await db.delete(outbox).where(eq(outbox.organizationId, orgId));
  for (const uid of userIds) {
    await db.delete(user).where(eq(user.id, uid));
  }
}

function createHarness() {
  const plugins = new PluginRegistry();
  const configurations = new ConfigurationRegistry();
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db);
  const ports = new PortRegistry(plugins);
  const workers = new WorkerLoopRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);

  const testMod: ServerPlugin = {
    manifest: {
      name: "chalmod",
      version: "0.1.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: "Challenger test plugin",
      entities: [],
      permissions: ["chalmod:write"],
      publishes: [],
      subscribes: [],
      actions: ["chalmod.sendBreaker", "chalmod.sendNoBreaker"],
    },
    install({ actions: reg }) {
      const Input = z.object({ id: z.string(), recipientCount: z.number().int().default(1) });
      const Output = z.object({
        ok: z.boolean().optional(),
        status: z.literal("pending_approval").optional(),
        approvalId: z.string().optional(),
        autoRunsAt: z.string().optional(),
      });
      reg.register("chalmod", {
        name: "chalmod.sendBreaker",
        description: "Send with circuit breaker",
        permission: "chalmod:write",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        agentInvocable: true,
        personalAiCallable: true,
        automationCallable: true,
        allowPolicyGrant: true,
        hasCircuitBreaker: true,
        approvalPolicyFacts: (i) => ({
          recipientCount: i.recipientCount,
          audienceDefinitionHash: "hash-aud-chal-0123456789abcdef",
          senderId: "sender-1",
          targetRecordRef: { module: "chalmod", type: "item", id: i.id },
        }),
        input: Input,
        output: Output,
        handler: async () => ({ ok: true }),
      });
      reg.register("chalmod", {
        name: "chalmod.sendNoBreaker",
        description: "Send without circuit breaker",
        permission: "chalmod:write",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        agentInvocable: true,
        allowPolicyGrant: true,
        hasCircuitBreaker: false,
        approvalPolicyFacts: (i) => ({
          recipientCount: i.recipientCount,
          audienceDefinitionHash: "hash-aud-chal-0123456789abcdef",
          senderId: "sender-1",
          targetRecordRef: { module: "chalmod", type: "item", id: i.id },
        }),
        input: Input,
        output: Output,
        handler: async () => ({ ok: true }),
      });
    },
  };

  plugins.register(workspacePlugin.manifest);
  plugins.register(testMod.manifest);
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
  testMod.install(installCtx);

  return { runtime, actions, ports, workers, bus };
}

test(
  "Challenger Area 1: concurrent Promise.all reject(requestRedraft:true) race & caller/approval boundaries",
  { skip },
  async () => {
    const orgId = randomUUID();
    const ownerId = await seedUser(orgId, "owner", "c1-owner");
    const editorId = await seedUser(orgId, "editor", "c1-editor");
    try {
      const h = createHarness();
      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: ["configuration:publish", APPROVAL_READ, APPROVAL_MANAGE, "agent:manage", "chalmod:write"],
      };
      const editor: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: editorId },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE, "chalmod:write"],
      };
      const tokId = randomUUID();
      await db.insert(personalMcpTokens).values({
        organizationId: orgId,
        id: tokId,
        userId: ownerId,
        name: "Chal PAI",
        secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
      });
      const paiPrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId, personalAi: { tokenId: tokId, name: "Chal PAI", authMethod: "token" } },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE, "chalmod:write"],
      };
      const autoPrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId, automation: { id: randomUUID(), revisionId: randomUUID() } },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE, "chalmod:write"],
      };

      const agentId = `agent:chal1-${randomUUID().slice(0, 6)}`;
      await h.runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Chal Agent",
          responsibleUserId: ownerId,
          autonomyPolicy: { ...DEFAULT_AGENT_AUTONOMY_POLICY, external_effect: "auto" },
        },
        owner,
        randomUUID(),
      );

      // Pending agent approval
      const pendingAgent = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "chalmod.sendBreaker",
          { id: "race-1" },
          { organizationId: orgId, actor: { kind: "agent", id: agentId }, permissions: ["chalmod:write"] },
          randomUUID(),
        ),
      );

      // Automation caller refused
      await assert.rejects(
        () =>
          h.runtime.execute(
            "workspace.approval.reject",
            { id: pendingAgent.approvalId, expectedVersion: 1, requestRedraft: true, redraftFeedback: "auto" },
            autoPrincipal,
            randomUUID(),
          ),
        (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // Personal AI caller refused
      await assert.rejects(
        () =>
          h.runtime.execute(
            "workspace.approval.reject",
            { id: pendingAgent.approvalId, expectedVersion: 1, requestRedraft: true, redraftFeedback: "pai" },
            paiPrincipal,
            randomUUID(),
          ),
        (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // Non-agent (automation-originated) approval refused
      const pendingAuto = PendingApprovalOutcome.parse(
        await h.runtime.execute(
          "chalmod.sendBreaker",
          { id: "auto-approval-1" },
          autoPrincipal,
          randomUUID(),
        ),
      );
      await assert.rejects(
        () =>
          h.runtime.execute(
            "workspace.approval.reject",
            { id: pendingAuto.approvalId, expectedVersion: 1, requestRedraft: true },
            owner,
            randomUUID(),
          ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );

      // Concurrent Promise.all reject({ requestRedraft: true }) WITHOUT expectedVersion (hardest race!)
      const raceCalls = Array.from({ length: 8 }, (_, idx) =>
        h.runtime.execute(
          "workspace.approval.reject",
          {
            id: pendingAgent.approvalId,
            requestRedraft: true,
            redraftFeedback: `PII feedback secret-${idx}@private.test`,
          },
          idx % 2 === 0 ? owner : editor,
          randomUUID(),
        ),
      );
      const settled = await Promise.allSettled(raceCalls);
      const fulfilled = settled.filter((r) => r.status === "fulfilled");
      const rejected = settled.filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 1, `Expected strictly 1 winner, got ${fulfilled.length}`);
      assert.equal(rejected.length, 7);
      for (const r of rejected) {
        assert.ok(r.reason instanceof ActionError && r.reason.code === "CONFLICT");
      }

      const redraftEvents = await db
        .select()
        .from(outbox)
        .where(and(eq(outbox.organizationId, orgId), eq(outbox.type, "workspace.approval.redraft_requested")));
      assert.equal(redraftEvents.length, 1);
      const evPayload = ApprovalRedraftRequestedEvent.parse(redraftEvents[0]!.payload);
      assert.equal(evPayload.approvalId, pendingAgent.approvalId);
      assert.equal(JSON.stringify(evPayload).includes("private.test"), false);
      assert.equal(JSON.stringify(evPayload).includes("PII feedback"), false);
    } finally {
      await cleanupOrg(orgId, [ownerId, editorId]);
    }
  },
);

test(
  "Challenger Area 2: Ongoing Grants, Dormancy Resume Re-expiry, Carryover, and nextWakeAt precision",
  { skip },
  async () => {
    const orgId = randomUUID();
    const ownerId = await seedUser(orgId, "owner", "c2-owner");
    const editorId = await seedUser(orgId, "editor", "c2-editor");
    try {
      const h = createHarness();
      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: ["configuration:publish", APPROVAL_READ, APPROVAL_MANAGE, "agent:manage", "chalmod:write"],
      };
      const editor: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: editorId },
        permissions: ["configuration:publish", APPROVAL_READ, APPROVAL_MANAGE, "chalmod:write"],
      };
      const agentId = `agent:chal2-${randomUUID().slice(0, 6)}`;
      await h.runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Chal2 Agent",
          responsibleUserId: ownerId,
          autonomyPolicy: { ...DEFAULT_AGENT_AUTONOMY_POLICY, external_effect: "auto" },
        },
        owner,
        randomUUID(),
      );

      // 1. Brand-new ongoing grant via policy.publish MUST be refused
      await assert.rejects(
        () =>
          h.runtime.execute(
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
                    id: "g-brand-new-ongoing",
                    name: "Brand New Ongoing",
                    enabled: true,
                    actor: { kind: "agent", agentId },
                    action: "chalmod.sendBreaker",
                    mode: "auto",
                    duration: "ongoing",
                    expiresAt: null,
                    promotedFromDuration: "30d",
                    promotedAt: new Date().toISOString(),
                    budget: { maxExecutionsPerWindow: 10, windowHours: 24 },
                    pinnedScope: {},
                    createdByUserId: ownerId,
                  },
                ],
              },
            },
            owner,
            randomUUID(),
          ),
        (err: unknown) => err instanceof ActionError && err.code === "INVALID_INPUT",
      );

      // Publish 30d bounded grants (one with breaker, one without)
      const expiresAt = new Date(Date.now() + 25 * 86_400_000).toISOString();
      const baseGrant: TrustGrantRule = {
        id: "g-breaker",
        name: "Breaker Grant",
        enabled: true,
        actor: { kind: "agent", agentId },
        action: "chalmod.sendBreaker",
        mode: "auto",
        duration: "30d",
        expiresAt,
        budget: { maxExecutionsPerWindow: 10, windowHours: 24 },
        pinnedScope: {},
        createdByUserId: ownerId,
      };
      const noBreakerGrant: TrustGrantRule = {
        ...baseGrant,
        id: "g-nobreaker",
        name: "No Breaker Grant",
        action: "chalmod.sendNoBreaker",
      };
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          expectedRevision: null,
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [baseGrant, noBreakerGrant],
          },
        },
        owner,
        randomUUID(),
      );

      // Execute both once
      await h.runtime.execute(
        "chalmod.sendBreaker",
        { id: "exec-1" },
        { organizationId: orgId, actor: { kind: "agent", id: agentId }, permissions: ["chalmod:write"] },
        randomUUID(),
      );
      await h.runtime.execute(
        "chalmod.sendNoBreaker",
        { id: "exec-2" },
        { organizationId: orgId, actor: { kind: "agent", id: agentId }, permissions: ["chalmod:write"] },
        randomUUID(),
      );

      // Non-owner promotion refused (even if editor has configuration:publish!)
      await assert.rejects(
        () =>
          h.runtime.execute(
            "workspace.approval.grant.promote",
            { grantId: "g-breaker", expectedRevision: 1 },
            editor,
            randomUUID(),
          ),
        (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
      );
      await assert.rejects(
        () =>
          h.runtime.execute(
            "workspace.approval.policy.publish",
            {
              expectedRevision: 1,
              content: {
                schemaVersion: 2,
                humanConfirmationForAiSends: true,
                fourEyesApproval: false,
                extraChecks: [],
                trustGrants: [
                  {
                    ...baseGrant,
                    duration: "ongoing",
                    expiresAt: null,
                    promotedFromDuration: "30d",
                    promotedAt: new Date().toISOString(),
                  },
                  noBreakerGrant,
                ],
              },
            },
            editor,
            randomUUID(),
          ),
        (err: unknown) => err instanceof ActionError && err.code === "FORBIDDEN",
      );

      // hasCircuitBreaker: false refused
      await assert.rejects(
        () =>
          h.runtime.execute(
            "workspace.approval.grant.promote",
            { grantId: "g-nobreaker", expectedRevision: 1 },
            owner,
            randomUUID(),
          ),
        (err: unknown) => err instanceof ActionError && err.code === "CONFLICT",
      );

      // Owner promotes g-breaker
      await h.runtime.execute(
        "workspace.approval.grant.promote",
        { grantId: "g-breaker", expectedRevision: 1 },
        owner,
        randomUUID(),
      );

      const lifecycleWorker = h.workers.list().find((w) => w.id === "approval-lifecycle")!;

      // Exact nextWakeAt check when idle (with ongoing grant: min(nextCheckInDueAt, max(lastExecutedAt, lastCheckedInAt) + 30d) + 5ms)
      const [gsBefore] = await db
        .select()
        .from(workspaceGrantState)
        .where(and(eq(workspaceGrantState.organizationId, orgId), eq(workspaceGrantState.grantId, "g-breaker")));
      assert.ok(gsBefore?.nextCheckInDueAt);
      assert.ok(gsBefore?.lastExecutedAt);
      const dormancyAnchorMs = Math.max(
        gsBefore.lastExecutedAt.getTime(),
        gsBefore.lastCheckedInAt?.getTime() ?? 0,
      );
      const expectedWakeMs = Math.min(
        gsBefore.nextCheckInDueAt.getTime() + 5,
        dormancyAnchorMs + 30 * 86_400_000 + 5,
      );
      const actualWake = await lifecycleWorker.nextWakeAt!({ db, organizationId: orgId, ports: h.ports });
      assert.ok(actualWake);
      assert.equal(actualWake.getTime(), expectedWakeMs);

      // Carryover: enabled expired bounded grant carried over untouched in unrelated publish succeeds,
      // while creating a new expired enabled grant fails.
      const policyNow = ApprovalPolicyConfigurationV2.parse(
        ((await h.runtime.execute("workspace.approval.policy.get", {}, owner)) as { content: unknown }).content,
      );
      const soonExpired = new Date(Date.now() + 200).toISOString();
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          expectedRevision: 2,
          content: {
            ...policyNow,
            trustGrants: [
              ...policyNow.trustGrants,
              {
                ...baseGrant,
                id: "g-carryover-enabled",
                expiresAt: soonExpired,
              },
            ],
          },
        },
        owner,
        randomUUID(),
      );
      await new Promise((r) => setTimeout(r, 300));
      const policyWithExpired = ApprovalPolicyConfigurationV2.parse(
        ((await h.runtime.execute("workspace.approval.policy.get", {}, owner)) as { content: unknown }).content,
      );
      // Unrelated edit (toggle fourEyesApproval) while enabled expired grant is untouched MUST succeed
      await h.runtime.execute(
        "workspace.approval.policy.publish",
        {
          expectedRevision: 3,
          content: {
            ...policyWithExpired,
            fourEyesApproval: true,
          },
        },
        owner,
        randomUUID(),
      );

      // Probe: 30d dormancy -> owner resumes grant -> should NOT immediately re-expire on next call or sweep!
      const dormantAnchorAt = new Date(Date.now() - 31 * 86_400_000);
      await db
        .update(workspaceGrantState)
        .set({ lastExecutedAt: dormantAnchorAt, lastCheckedInAt: dormantAnchorAt })
        .where(and(eq(workspaceGrantState.organizationId, orgId), eq(workspaceGrantState.grantId, "g-breaker")));
      assert.equal(
        await lifecycleWorker.runOnce({
          db,
          runtime: h.runtime,
          ports: h.ports,
          organizationId: orgId,
          signal: new AbortController().signal,
        }),
        true,
      );
      const [dormantRow] = await db
        .select()
        .from(workspaceGrantState)
        .where(and(eq(workspaceGrantState.organizationId, orgId), eq(workspaceGrantState.grantId, "g-breaker")));
      assert.ok(dormantRow?.dormantExpiredAt);
      assert.equal(dormantRow?.pauseReason, "dormant_30d");

      // Owner explicitly resumes the dormant ongoing grant
      const resumedState = TrustGrantStateView.parse(
        await h.runtime.execute(
          "workspace.approval.grant.resume",
          { grantId: "g-breaker" },
          owner,
          randomUUID(),
        ),
      );
      assert.equal(resumedState.pausedAt, null);
      assert.equal(resumedState.dormantExpiredAt, null);

      // After explicit owner resume, next lifecycle sweep must NOT immediately re-expire it as dormant_30d,
      // and the agent action should succeed under the resumed auto grant!
      const reExpiredSweep = await lifecycleWorker.runOnce({
        db,
        runtime: h.runtime,
        ports: h.ports,
        organizationId: orgId,
        signal: new AbortController().signal,
      });
      assert.equal(reExpiredSweep, false, "Resumed ongoing grant must not immediately re-expire as dormant_30d");
      const postResumeExec = (await h.runtime.execute(
        "chalmod.sendBreaker",
        { id: "post-resume-1" },
        { organizationId: orgId, actor: { kind: "agent", id: agentId }, permissions: ["chalmod:write"] },
        randomUUID(),
      )) as { ok?: boolean };
      assert.equal(postResumeExec.ok, true, "Resumed ongoing grant must allow execution instead of re-expiring");
    } finally {
      await cleanupOrg(orgId, [ownerId, editorId]);
    }
  },
);
