import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ApprovalPolicyConfigurationV2,
  AutomationApprovalPort,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  DEFAULT_APPROVAL_POLICY_V2,
  EmailBulkPort,
  EmailOutboundPort,
  ExecutionAuthorizationPort,
  ListPersonalAiTokensResult,
  ListTrustGrantStatesResult,
  NotificationDeliveryPort,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  ScheduleLineagePort,
  ScheduleStandingPort,
  SimulateApprovalPolicyResult,
  TrustGrantStateView,
  WorkspaceApproval,
  WorkspaceApprovalPage,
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
import { user } from "../auth/schema.ts";
import { configurationRevisions } from "../configuration/schema.ts";
import { actionReceipts } from "../db/records.ts";
import { outbox } from "../db/schema.ts";
import { dispatchBulkEmail, dispatchOutboundEmail } from "../email/chokepoint.ts";
import { emailDispatches, emailSenders } from "./email-dispatch-schema.ts";
import {
  workspaceApprovalRuntimeState,
  workspaceApprovals,
  workspaceExecutionAuthorizations,
  workspaceGrantReservations,
  workspaceGrantState,
} from "./approval-schema.ts";
import { computeGrantContentHash } from "./approval-policy.ts";
import {
  APPROVAL_MANAGE,
  APPROVAL_READ,
  mintExecutionAuthorizationInTx,
} from "./approvals.ts";
import { workspaceConnections } from "./connection-schema.ts";
import { workspaceNotificationDeliveries } from "./notification-delivery-schema.ts";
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

async function seedUser(
  orgId: string,
  role: "owner" | "editor" | "viewer",
  suffix: string,
): Promise<string> {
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
    .delete(workspaceNotificationDeliveries)
    .where(eq(workspaceNotificationDeliveries.organizationId, orgId));
  await db
    .delete(workspaceConnections)
    .where(eq(workspaceConnections.organizationId, orgId));
  await db
    .delete(workspaceApprovals)
    .where(eq(workspaceApprovals.organizationId, orgId));
  await db
    .delete(workspaceApprovalRuntimeState)
    .where(eq(workspaceApprovalRuntimeState.organizationId, orgId));
  await db
    .delete(personalMcpTokens)
    .where(eq(personalMcpTokens.organizationId, orgId));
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

async function seedConfirmedVetoDelivery(
  orgId: string,
  subjectId: string,
  subjectVersion = 1,
  status: "sent" | "queued" = "sent",
  sentAtOverride?: Date,
): Promise<void> {
  const defaultConfirmedAt = sentAtOverride ?? new Date(Date.now() - 20 * 60_000);
  await db.insert(workspaceNotificationDeliveries).values({
    organizationId: orgId,
    id: randomUUID(),
    kind: "approval-veto-window",
    provider: "slack",
    connectionId: randomUUID(),
    subjectId,
    subjectVersion,
    recipientId: null,
    address: `C-${subjectId.slice(0, 8)}`,
    status,
    createdAt: defaultConfirmedAt,
    updatedAt: defaultConfirmedAt,
    ...(status === "sent"
      ? {
          messageId: `ts-${subjectId.slice(0, 8)}`,
          sentAt: defaultConfirmedAt,
        }
      : {}),
  });
}

function makeGrant(overrides: Partial<TrustGrantRule> = {}): TrustGrantRule {
  return {
    id: overrides.id ?? `grant-${randomUUID().slice(0, 8)}`,
    name: overrides.name ?? "Trusted Send Grant",
    enabled: overrides.enabled ?? true,
    actor: overrides.actor ?? {
      kind: "agent",
      agentId: "agent:newsletter",
    },
    action: overrides.action ?? "p2mod.campaignSend",
    mode: overrides.mode ?? "auto",
    ...(overrides.vetoWindowMinutes !== undefined
      ? { vetoWindowMinutes: overrides.vetoWindowMinutes }
      : {}),
    duration: overrides.duration ?? "30d",
    expiresAt:
      overrides.expiresAt ??
      new Date(Date.now() + 29 * 86_400_000).toISOString(),
    budget: overrides.budget ?? { maxExecutionsPerWindow: 20, windowHours: 24 },
    pinnedScope: overrides.pinnedScope ?? {},
    createdByUserId: overrides.createdByUserId ?? randomUUID(),
  };
}

function createHarness(options?: {
  onExecute?: (input: {
    payload: unknown;
    prepared: unknown;
    executionAuthorizationId: string | undefined;
    approvedBy: string | undefined;
  }) => void;
  onPrepare?: (input: unknown) => Promise<unknown>;
  shouldFailOnExecute?: (input: unknown) => boolean;
  resolveRecipientCount?: (input: {
    campaignId: string;
    recipientCount: number;
  }) => number;
  onApprovalPolicyFacts?: (input: { campaignId: string }) => Promise<void>;
  scheduleLineage?: {
    scheduleId: string;
    scheduleRunId?: string;
    scheduleDefinitionHash: string;
    triggerKind: "cron" | "manual" | "resumed";
    responsibleMemberId: string;
  } | null;
  scheduleStanding?: {
    ok: boolean;
    reason?: string;
    responsibleMemberId?: string;
    scheduleDefinitionHash?: string;
    getScheduleDefinitionHash?: () => string;
    checkExpectedDefinitionHash?: boolean;
    onStanding?: (req: { scheduleId: string }) => void;
    lookupScheduledRunLineage?: (input: {
      organizationId: string;
      scheduleRunId: string;
    }) => Promise<{
      scheduleId: string;
      scheduleRunId: string;
      scheduleDefinitionHash: string;
      responsibleMemberId: string;
    } | null>;
    verifyPairedLease?: (input: {
      organizationId: string;
      scheduleRunId: string;
      leaseToken: string;
      callerUserId: string;
    }) => Promise<
      | { ok: true; scheduleId: string; scheduleDefinitionHash: string }
      | { ok: false }
    >;
  };
  automationStanding?: () => {
    ok: boolean;
    reason?: string;
    responsibleMemberId?: string;
    definitionHash?: string;
    permissions?: readonly string[];
  };
  deliveryAdapter?: {
    provider: string;
    deliver: (req: unknown) => Promise<
      | { status: "sent"; messageId: string; conversationId?: string }
      | { status: "rejected"; code: string; retryAfterSeconds?: number }
    >;
  };
  withEmailPorts?: boolean;
}) {
  const plugins = new PluginRegistry();
  const configurations = new ConfigurationRegistry();
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db);
  const ports = new PortRegistry(plugins);
  const workers = new WorkerLoopRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);

  const p2ModPlugin: ServerPlugin = {
    manifest: {
      name: "p2mod",
      version: "0.1.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      description: "Phase 2 governance test plugin",
      entities: [],
      permissions: ["p2mod:write", "p2mod:read"],
      publishes: [],
      subscribes: [],
      actions: ["p2mod.campaignSend"],
      provides: [
        ...(options?.scheduleLineage !== undefined
          ? [ScheduleLineagePort.key]
          : []),
        ...(options?.scheduleStanding !== undefined
          ? [ScheduleStandingPort.key]
          : []),
        ...(options?.automationStanding !== undefined
          ? [AutomationApprovalPort.key]
          : []),
        ...(options?.deliveryAdapter ? [NotificationDeliveryPort.key] : []),
        ...(options?.withEmailPorts
          ? [EmailOutboundPort.key, EmailBulkPort.key]
          : []),
      ],
    },
    install({ actions: reg, ports: portReg }) {
      if (options?.scheduleLineage !== undefined) {
        portReg.provide("p2mod", ScheduleLineagePort, {
          async lookupRunLineage() {
            return options.scheduleLineage ?? null;
          },
        });
      }
      if (options?.scheduleStanding !== undefined) {
        const standingRes = options.scheduleStanding;
        portReg.provide("p2mod", ScheduleStandingPort, {
          async standing(_db, req) {
            standingRes.onStanding?.(req);
            if (!standingRes.ok) {
              return {
                ok: false,
                reason: standingRes.reason ?? "Schedule is paused or disabled",
              };
            }
            const liveScheduleHash =
              standingRes.getScheduleDefinitionHash?.() ??
              standingRes.scheduleDefinitionHash ??
              options?.scheduleLineage?.scheduleDefinitionHash ??
              "hash-sched-v1-0123456789";
            if (
              standingRes.checkExpectedDefinitionHash &&
              req.expectedDefinitionHash !== undefined &&
              req.expectedDefinitionHash !== null &&
              req.expectedDefinitionHash !== liveScheduleHash
            ) {
              return {
                ok: false,
                reason: "Schedule definition changed since approval request",
              };
            }
            return {
              ok: true,
              scheduleId: req.scheduleId,
              scheduleDefinitionHash: liveScheduleHash,
              responsibleMemberId:
                standingRes.responsibleMemberId ??
                options?.scheduleLineage?.responsibleMemberId ??
                "user-1",
              permissions: ["p2mod:write"],
            };
          },
          ...(standingRes.lookupScheduledRunLineage
            ? {
                lookupScheduledRunLineage: (_db: unknown, req) =>
                  standingRes.lookupScheduledRunLineage!(req),
              }
            : {}),
          ...(standingRes.verifyPairedLease
            ? {
                verifyPairedRunLease: (_db: unknown, req) =>
                  standingRes.verifyPairedLease!(req),
              }
            : {}),
        });
      }
      if (options?.automationStanding !== undefined) {
        const getAutoStanding = options.automationStanding;
        portReg.provide("p2mod", AutomationApprovalPort, {
          async standing() {
            const s = getAutoStanding();
            if (!s.ok) {
              return {
                ok: false,
                reason: s.reason ?? "Automation rule disabled or removed",
              };
            }
            return {
              ok: true,
              responsibleMemberId: s.responsibleMemberId ?? "user-1",
              permissions: s.permissions ?? ["p2mod:write"],
              ...(s.definitionHash ? { definitionHash: s.definitionHash } : {}),
            };
          },
        });
      }
      if (options?.deliveryAdapter) {
        const adapter = options.deliveryAdapter;
        portReg.provide("p2mod", NotificationDeliveryPort, {
          provider: adapter.provider,
          approverRoles: ["owner"],
          deliver: (req) => adapter.deliver(req),
        });
      }
      if (options?.withEmailPorts) {
        portReg.provide("p2mod", EmailOutboundPort, {
          provider: "agentmail",
          async send() {
            return {
              status: "sent",
              providerMessageId: `msg_${randomUUID()}`,
              internetMessageId: null,
              providerThreadId: null,
            };
          },
        });
        portReg.provide("p2mod", EmailBulkPort, {
          provider: "resend",
          async sendBatch({ message }) {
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
      }

      reg.register("p2mod", {
        name: "p2mod.campaignSend",
        description: "Send a campaign",
        permission: "p2mod:write",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        allowPolicyGrant: true,
        editableApprovalFields: ["subject"],
        input: z.strictObject({
          campaignId: z.string(),
          subject: z.string(),
          recipientCount: z.number().int().nonnegative().default(10),
          amountMinor: z.number().int().nonnegative().default(0),
          currency: z.string().default("USD"),
          audienceDefinitionHash: z.string().default("aud-hash-1234567890abcdef"),
          senderId: z.string().default("sender-1"),
          scheduledForAt: z.string().optional(),
        }),
        output: z.strictObject({
          sent: z.literal(true),
          authorizationId: z.string().nullable(),
        }),
        touches: (input) => [
          { module: "p2mod", type: "campaign", id: input.campaignId },
        ],
        prepareOutsideTx: async (input) => {
          if (options?.onPrepare) {
            return options.onPrepare(input);
          }
          return { preparedForCampaign: input.campaignId };
        },
        approvalPolicyFacts: async (input) => {
          if (options?.onApprovalPolicyFacts) {
            await options.onApprovalPolicyFacts({ campaignId: input.campaignId });
          }
          return {
            recipientCount: options?.resolveRecipientCount
              ? options.resolveRecipientCount({
                  campaignId: input.campaignId,
                  recipientCount: input.recipientCount,
                })
              : input.recipientCount,
            amountMinor: input.amountMinor,
          currency: input.currency,
          audienceDefinitionHash: input.audienceDefinitionHash,
          senderId: input.senderId,
          targetRecordRef: {
            module: "p2mod",
            type: "campaign",
            id: input.campaignId,
          },
          ...(input.scheduledForAt
            ? { scheduledForAt: input.scheduledForAt }
            : {}),
          };
        },
        authorize: async () => {},
        handler: async (input, ctx) => {
          if (options?.shouldFailOnExecute?.(input)) {
            throw new ActionError("CONFLICT", "Simulated execution failure");
          }
          options?.onExecute?.({
            payload: input,
            prepared: ctx.prepared,
            executionAuthorizationId: ctx.executionAuthorizationId,
            approvedBy: ctx.approvedBy,
          });
          return {
            sent: true as const,
            authorizationId: ctx.executionAuthorizationId ?? null,
          };
        },
      });
    },
  };

  plugins.register(workspacePlugin.manifest);
  plugins.register(p2ModPlugin.manifest);
  const ctx = {
    actions,
    attributes,
    bus,
    configurations,
    ports,
    workers,
    execute: runtime.execute.bind(runtime),
  };
  workspacePlugin.install(ctx);
  p2ModPlugin.install(ctx);

  return { actions, bus, configurations, ports, runtime, workers };
}

test(
  "Phase 2A/2B Gate 1: Trust Grant auto mode, concurrent FOR UPDATE reservation contention, no grant stacking, and scheduled window caps",
  { skip },
  async () => {
    const orgId = randomUUID();
    const ownerId = await seedUser(orgId, "owner", "g1");
    const createdUsers = [ownerId];
    try {
      const executions: Array<{
        payload: unknown;
        executionAuthorizationId: string | undefined;
      }> = [];
      const { runtime } = createHarness({
        onExecute: (info) =>
          executions.push({
            payload: info.payload,
            executionAuthorizationId: info.executionAuthorizationId,
          }),
      });
      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE, "configuration:publish", "agent:manage", "p2mod:write"],
      };
      const agentId = `agent:auto-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Newsletter Agent",
          description: "Sends scheduled newsletters",
          responsibleUserId: ownerId,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        owner,
        randomUUID(),
      );

      // Publish two grants: grant-a (tight cap: 2 executions, 60 recipients/24h, $50/24h)
      // and grant-b (looser cap: 100 executions). Deterministic tie-break picks grant-a
      // and MUST NOT fall back/stack to grant-b when grant-a budget is exhausted!
      const grantA = makeGrant({
        id: "grant-a",
        mode: "auto",
        actor: { kind: "agent", agentId },
        budget: {
          maxExecutionsPerWindow: 2,
          windowHours: 24,
          maxRecipientsPerExecution: 50,
          maxRecipientsPerWindow: 60,
          maxAmountMinorPerWindow: 5000,
          currency: "USD",
        },
        pinnedScope: {
          senderIds: ["sender-1"],
          allowedRecipientScope: "pinned_audience",
        },
        createdByUserId: ownerId,
      });
      const grantB = makeGrant({
        id: "grant-b",
        mode: "auto",
        actor: { kind: "agent", agentId },
        budget: {
          maxExecutionsPerWindow: 100,
          windowHours: 24,
          maxRecipientsPerExecution: 500,
          maxRecipientsPerWindow: 1000,
        },
        createdByUserId: ownerId,
      });

      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [grantB, grantA],
          },
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );

      // Concurrent Promise.all on the very first rows (empty reservation ledger):
      // 3 concurrent calls of 25 recipients each -> at most 2 fit in maxRecipientsPerWindow=60
      // AND maxExecutionsPerWindow=2! The 3rd must fall back to manual pending approval (NO grant-b stacking).
      const agentPrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId },
        permissions: ["p2mod:write"],
      };
      const results = await Promise.all([
        runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "c1", subject: "S1", recipientCount: 25, amountMinor: 1000 },
          agentPrincipal,
          randomUUID(),
        ),
        runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "c2", subject: "S2", recipientCount: 25, amountMinor: 1000 },
          agentPrincipal,
          randomUUID(),
        ),
        runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "c3", subject: "S3", recipientCount: 25, amountMinor: 1000 },
          agentPrincipal,
          randomUUID(),
        ),
      ]);

      const completed = results.filter(
        (r) => (r as { sent?: boolean }).sent === true,
      );
      const pending = results.filter(
        (r) => (r as { status?: string }).status === "pending_approval",
      );
      assert.equal(completed.length, 2, "Exactly 2 concurrent calls should succeed under cap");
      assert.equal(pending.length, 1, "3rd concurrent call must fall back to pending approval");
      assert.equal(executions.length, 2);
      for (const ex of executions) {
        assert.ok(ex.executionAuthorizationId, "Handler must receive executionAuthorizationId");
      }

      const pendingItem = PendingApprovalOutcome.parse(pending[0]);
      const pendingView = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: pendingItem.approvalId },
          owner,
        ),
      );
      assert.equal(pendingView.status, "pending");
      assert.equal(pendingView.policyDecision?.matchedGrantId, null);

      const authRows = await db
        .select()
        .from(workspaceExecutionAuthorizations)
        .where(eq(workspaceExecutionAuthorizations.organizationId, orgId));
      assert.equal(authRows.length, 2);
      assert.ok(authRows.every((r) => r.basis === "policy_grant" && r.grantId === "grant-a"));

      const resRows = await db
        .select()
        .from(workspaceGrantReservations)
        .where(eq(workspaceGrantReservations.organizationId, orgId));
      assert.equal(resRows.length, 2);
      assert.ok(resRows.every((r) => r.status === "consumed"));

      // Scheduled campaign window aggregation: publish a fresh 1-exec/24h grant
      // and schedule 2 campaigns for the future 1h apart (out of order).
      const schedGrant = makeGrant({
        id: "grant-sched",
        mode: "auto",
        actor: { kind: "agent", agentId },
        budget: {
          maxExecutionsPerWindow: 1,
          windowHours: 24,
        },
        createdByUserId: ownerId,
      });
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [schedGrant],
          },
          expectedRevision: 1,
        },
        owner,
        randomUUID(),
      );
      const tFuture2 = new Date(Date.now() + 72 * 3_600_000).toISOString();
      const tFuture1 = new Date(Date.now() + 71 * 3_600_000).toISOString();
      const firstSched = (await runtime.execute(
        "p2mod.campaignSend",
        {
          campaignId: "sched-2",
          subject: "Future 2",
          recipientCount: 10,
          scheduledForAt: tFuture2,
        },
        agentPrincipal,
        randomUUID(),
      )) as { sent?: boolean };
      assert.equal(firstSched.sent, true);
      const secondSched = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          {
            campaignId: "sched-1",
            subject: "Future 1 (within 24h window of Future 2)",
            recipientCount: 10,
            scheduledForAt: tFuture1,
          },
          agentPrincipal,
          randomUUID(),
        ),
      );
      assert.ok(secondSched.approvalId);
    } finally {
      await cleanupOrg(orgId, createdUsers);
    }
  },
);

test(
  "Phase 2A/2B Gate 2: veto_window lifecycle (replay, veto, edit -> pending, runNow, reject/batchReject)",
  { skip },
  async () => {
    const orgId = randomUUID();
    const ownerId = await seedUser(orgId, "owner", "g2");
    const createdUsers = [ownerId];
    try {
      const executions: Array<{
        payload: unknown;
        prepared: unknown;
        executionAuthorizationId: string | undefined;
      }> = [];
      const { runtime } = createHarness({
        onExecute: (info) =>
          executions.push({
            payload: info.payload,
            prepared: info.prepared,
            executionAuthorizationId: info.executionAuthorizationId,
          }),
      });
      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE, "configuration:publish", "agent:manage", "p2mod:write"],
      };
      const personalAiOwner: Principal = {
        organizationId: orgId,
        actor: {
          kind: "user",
          id: ownerId,
          personalAi: {
            tokenId: randomUUID(),
            name: "Personal MCP",
            authMethod: "token",
          },
        },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE],
      };
      const agentId = `agent:veto-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Veto Agent",
          description: "Uses veto window",
          responsibleUserId: ownerId,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        owner,
        randomUUID(),
      );

      const vetoGrant = makeGrant({
        id: "grant-veto",
        mode: "veto_window",
        vetoWindowMinutes: 10,
        actor: { kind: "agent", agentId },
        budget: {
          maxExecutionsPerWindow: 2,
          windowHours: 24,
        },
        createdByUserId: ownerId,
      });
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [vetoGrant],
          },
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );

      const agentPrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId },
        permissions: ["p2mod:write"],
      };

      // 1. Create pending_veto + idempotent replay preserves autoRunsAt.
      const key1 = randomUUID();
      const pending1 = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "vc-1", subject: "Veto Me" },
          agentPrincipal,
          key1,
        ),
      );
      assert.ok(pending1.autoRunsAt);
      const replay1 = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "vc-1", subject: "Veto Me" },
          agentPrincipal,
          key1,
        ),
      );
      assert.equal(replay1.approvalId, pending1.approvalId);
      assert.equal(replay1.autoRunsAt, pending1.autoRunsAt);

      const listedVeto = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { status: "pending_veto", needsMe: true },
          owner,
        ),
      );
      assert.equal(listedVeto.rows.length, 1);
      assert.equal(listedVeto.rows[0]!.id, pending1.approvalId);
      assert.ok(listedVeto.rows[0]!.vetoExpiresAt);

      // Personal AI MUST supply expectedVersion to veto, and succeeds when provided.
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.veto",
            { id: pending1.approvalId, note: "Missing version" },
            personalAiOwner,
            randomUUID(),
          ),
        "INVALID_INPUT",
      );
      const vetoed = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.veto",
          { id: pending1.approvalId, expectedVersion: 1, note: "Hold this send" },
          personalAiOwner,
          randomUUID(),
        ),
      );
      assert.equal(vetoed.status, "vetoed");
      assert.equal(vetoed.vetoExpiresAt, undefined);
      await expectActionError(
        () =>
          runtime.execute(
            "p2mod.campaignSend",
            { campaignId: "vc-1", subject: "Veto Me" },
            agentPrincipal,
            key1,
          ),
        "CONFLICT",
      );
      const [res1] = await db
        .select()
        .from(workspaceGrantReservations)
        .where(
          and(
            eq(workspaceGrantReservations.organizationId, orgId),
            eq(workspaceGrantReservations.reservationId, vetoed.reservationId!),
          ),
        );
      assert.equal(res1?.status, "released");

      // 2. edit on pending_veto -> transitions to pending, clears vetoExpiresAt, releases reservation.
      const pending2 = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "vc-2", subject: "Draft Subject" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      const edited = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.edit",
          {
            id: pending2.approvalId,
            expectedVersion: 1,
            input: {
              campaignId: "vc-2",
              subject: "Edited Subject",
            },
          },
          owner,
          randomUUID(),
        ),
      );
      assert.equal(edited.status, "pending");
      assert.equal(edited.vetoExpiresAt, undefined);
      assert.equal(edited.reservationId, undefined);

      // 3. runNow (Personal AI refused, human succeeds -> consumes reservation & executes with prepareOutsideTx).
      const pending3 = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "vc-3", subject: "Run Now" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.runNow",
            { id: pending3.approvalId, expectedVersion: 1 },
            personalAiOwner,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
      const ranNow = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.runNow",
          { id: pending3.approvalId, expectedVersion: 1 },
          owner,
          randomUUID(),
        ),
      );
      assert.equal(ranNow.status, "approved");
      assert.ok(ranNow.executionAuthorizationId);
      assert.equal(executions.length, 1);
      assert.deepEqual(executions[0]!.prepared, { preparedForCampaign: "vc-3" });
      assert.equal(
        executions[0]!.executionAuthorizationId,
        ranNow.executionAuthorizationId,
      );

      // 4. reject on pending_veto transitions to vetoed and releases reservation.
      const pending4 = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "vc-4", subject: "Reject Veto" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      const rejectedVeto = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.reject",
          { id: pending4.approvalId, expectedVersion: 1 },
          owner,
          randomUUID(),
        ),
      );
      assert.equal(rejectedVeto.status, "vetoed");
      const [res4] = await db
        .select()
        .from(workspaceGrantReservations)
        .where(
          and(
            eq(workspaceGrantReservations.organizationId, orgId),
            eq(
              workspaceGrantReservations.reservationId,
              rejectedVeto.reservationId!,
            ),
          ),
        );
      assert.equal(res4?.status, "released");
      assert.equal(executions.length, 1);
    } finally {
      await cleanupOrg(orgId, createdUsers);
    }
  },
);

test(
  "Phase 2A/2B Gate 3: Single-winner race between veto, runNow, and veto_elapsed sweep",
  { skip },
  async () => {
    const orgId = randomUUID();
    const ownerId = await seedUser(orgId, "owner", "g3");
    const createdUsers = [ownerId];
    try {
      let executeCount = 0;
      const { runtime } = createHarness({
        onExecute: () => {
          executeCount += 1;
        },
      });
      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE, "configuration:publish", "agent:manage", "p2mod:write"],
      };
      const servicePrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "service", id: "workspace:approval-lifecycle" },
        permissions: [APPROVAL_MANAGE],
      };
      const agentId = `agent:race-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Race Agent",
          description: "Races veto vs runNow vs sweep",
          responsibleUserId: ownerId,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        owner,
        randomUUID(),
      );
      const vetoGrant = makeGrant({
        id: "grant-race",
        mode: "veto_window",
        vetoWindowMinutes: 5,
        actor: { kind: "agent", agentId },
        createdByUserId: ownerId,
      });
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [vetoGrant],
          },
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );

      const pending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "race-1", subject: "Race" },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: agentId },
            permissions: ["p2mod:write"],
          },
          randomUUID(),
        ),
      );

      // Move vetoExpiresAt 10 seconds in the past and confirm alert delivery so sweep is eligible to race.
      await seedConfirmedVetoDelivery(orgId, pending.approvalId, 1, "sent");
      await db
        .update(workspaceApprovals)
        .set({ vetoExpiresAt: new Date(Date.now() - 10_000) })
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            eq(workspaceApprovals.id, pending.approvalId),
          ),
        );

      const [vetoSettled, runNowSettled, sweepSettled] =
        await Promise.allSettled([
          runtime.execute(
            "workspace.approval.veto",
            { id: pending.approvalId, expectedVersion: 1 },
            owner,
            randomUUID(),
          ),
          runtime.execute(
            "workspace.approval.runNow",
            { id: pending.approvalId, expectedVersion: 1 },
            owner,
            randomUUID(),
          ),
          runtime.execute(
            "workspace.approval.expireSweep",
            { limit: 10 },
            servicePrincipal,
            randomUUID(),
          ),
        ]);

      const vetoWon = vetoSettled.status === "fulfilled";
      const runNowWon = runNowSettled.status === "fulfilled";
      const sweepWon =
        sweepSettled.status === "fulfilled" &&
        ((sweepSettled.value as { vetoExecutedCount?: number }).vetoExecutedCount ?? 0) === 1;

      assert.equal(
        Number(vetoWon) + Number(runNowWon) + Number(sweepWon),
        1,
        `Exactly one racer must win: veto=${vetoWon}, runNow=${runNowWon}, sweep=${sweepWon}`,
      );

      const finalRow = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: pending.approvalId },
          owner,
        ),
      );
      const [resRow] = await db
        .select()
        .from(workspaceGrantReservations)
        .where(
          and(
            eq(workspaceGrantReservations.organizationId, orgId),
            eq(workspaceGrantReservations.reservationId, finalRow.reservationId!),
          ),
        );

      if (vetoWon) {
        assert.equal(finalRow.status, "vetoed");
        assert.equal(executeCount, 0);
        assert.equal(resRow?.status, "released");
      } else {
        assert.equal(finalRow.status, "approved");
        assert.equal(executeCount, 1);
        assert.equal(resRow?.status, "consumed");
      }
    } finally {
      await cleanupOrg(orgId, createdUsers);
    }
  },
);

test(
  "Phase 2A/2B Gate 4: veto_elapsed sweep, approval:${id} idempotence, 15m max-lateness guard, and poison-row 3-attempt escalation",
  { skip },
  async () => {
    const orgId = randomUUID();
    const ownerId = await seedUser(orgId, "owner", "g4");
    const createdUsers = [ownerId];
    try {
      const executedCampaigns: string[] = [];
      let failCampaign = false;
      const { runtime, workers, ports: hPorts } = createHarness({
        shouldFailOnExecute: (input) =>
          failCampaign && (input as { campaignId: string }).campaignId === "poison",
        onExecute: (info) =>
          executedCampaigns.push((info.payload as { campaignId: string }).campaignId),
      });
      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE, "configuration:publish", "agent:manage", "p2mod:write"],
      };
      const servicePrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "service", id: "workspace:approval-lifecycle" },
        permissions: [APPROVAL_MANAGE],
      };
      const agentId = `agent:sweep-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Sweep Agent",
          description: "Runs veto_elapsed sweeps",
          responsibleUserId: ownerId,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        owner,
        randomUUID(),
      );
      const grant = makeGrant({
        id: "grant-sweep",
        mode: "veto_window",
        vetoWindowMinutes: 10,
        actor: { kind: "agent", agentId },
        createdByUserId: ownerId,
      });
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [grant],
          },
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );

      const agentPrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId },
        permissions: ["p2mod:write"],
      };

      // 1. Happy-path veto_elapsed + worker nextWakeAt + runOnce
      const dueOk = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "ok-due", subject: "Due OK" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      const lifecycle = workers
        .list()
        .find((w) => w.id === "approval-lifecycle")!;
      const wakeFuture = await lifecycle.nextWakeAt!({
        db,
        organizationId: orgId,
        ports: hPorts,
      });
      assert.ok(wakeFuture && wakeFuture.getTime() > Date.now());

      await seedConfirmedVetoDelivery(orgId, dueOk.approvalId, 1, "sent");
      await db
        .update(workspaceApprovals)
        .set({ vetoExpiresAt: new Date(Date.now() - 5_000) })
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            eq(workspaceApprovals.id, dueOk.approvalId),
          ),
        );
      const ran = await lifecycle.runOnce({
        db,
        runtime,
        ports: hPorts,
        organizationId: orgId,
        signal: new AbortController().signal,
      });
      assert.equal(ran, true);
      assert.deepEqual(executedCampaigns, ["ok-due"]);
      const [sweepReceipt] = await db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, orgId),
            eq(actionReceipts.action, "workspace.approval.expireSweep"),
          ),
        );
      assert.ok(
        sweepReceipt?.touched.some(
          (r) => r.module === "p2mod" && r.type === "campaign" && r.id === "ok-due",
        ),
        "expireSweep must forward inner action touched refs for downstream wake routing",
      );
      assert.ok(
        sweepReceipt?.touched.some(
          (r) => r.module === "workspace" && r.type === "approval" && r.id === dueOk.approvalId,
        ),
        "expireSweep must touch workspace.approval record for SSE invalidation",
      );
      const okView = WorkspaceApproval.parse(
        await runtime.execute("workspace.approval.get", { id: dueOk.approvalId }, owner),
      );
      assert.equal(okView.status, "approved");
      assert.equal(okView.executionReceiptKey, `approval:${dueOk.approvalId}`);
      const [grantStateAfterOk] = await db
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, "grant-sweep"),
          ),
        );
      assert.ok(grantStateAfterOk?.lastExecutedAt);

      // 2. Crash/retry idempotence: pre-existing receipt approval:${id} skips duplicate execution.
      const dueCrash = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "crash-replay", subject: "Already Executed Receipt" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      await seedConfirmedVetoDelivery(orgId, dueCrash.approvalId, 1, "sent");
      await db.insert(actionReceipts).values({
        organizationId: orgId,
        key: `approval:${dueCrash.approvalId}`,
        action: "p2mod.campaignSend",
        fingerprint: "pre-existing",
        result: { sent: true, authorizationId: null },
        actor: agentPrincipal.actor,
        touched: [],
      });
      await db
        .update(workspaceApprovals)
        .set({ vetoExpiresAt: new Date(Date.now() - 5_000) })
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            eq(workspaceApprovals.id, dueCrash.approvalId),
          ),
        );
      await runtime.execute(
        "workspace.approval.expireSweep",
        { limit: 10 },
        servicePrincipal,
        randomUUID(),
      );
      assert.deepEqual(executedCampaigns, ["ok-due"], "Handler must NOT re-run when approval:${id} receipt exists");
      const crashView = WorkspaceApproval.parse(
        await runtime.execute("workspace.approval.get", { id: dueCrash.approvalId }, owner),
      );
      assert.equal(crashView.status, "approved");

      // 3. Max-lateness guard (> 15 min overdue) escalates to pending & releases reservation.
      const dueLate = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "too-late", subject: "Late" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      await db
        .update(workspaceApprovals)
        .set({ vetoExpiresAt: new Date(Date.now() - 20 * 60_000) })
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            eq(workspaceApprovals.id, dueLate.approvalId),
          ),
        );
      const lateSweep = (await runtime.execute(
        "workspace.approval.expireSweep",
        { limit: 10 },
        servicePrincipal,
        randomUUID(),
      )) as { vetoEscalatedCount?: number; vetoExecutedCount?: number };
      assert.equal(lateSweep.vetoEscalatedCount, 1);
      assert.equal(lateSweep.vetoExecutedCount, 0);
      const lateView = WorkspaceApproval.parse(
        await runtime.execute("workspace.approval.get", { id: dueLate.approvalId }, owner),
      );
      assert.equal(lateView.status, "pending");
      assert.equal(lateView.vetoExpiresAt, undefined);

      // 4. Poison-row isolation: poison row fails while sibling healthy row executes,
      //    and poison row escalates cleanly to pending after 3 attempts.
      failCampaign = true;
      const poison = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "poison", subject: "Fails" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      const healthy = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "healthy-sibling", subject: "Healthy" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      await seedConfirmedVetoDelivery(orgId, poison.approvalId, 1, "sent");
      await seedConfirmedVetoDelivery(orgId, healthy.approvalId, 1, "sent");
      await db
        .update(workspaceApprovals)
        .set({ vetoExpiresAt: new Date(Date.now() - 5_000) })
        .where(eq(workspaceApprovals.organizationId, orgId));

      await runtime.execute("workspace.approval.expireSweep", { limit: 10 }, servicePrincipal, randomUUID());
      assert.ok(executedCampaigns.includes("healthy-sibling"));
      const [after1] = await db
        .select()
        .from(workspaceApprovals)
        .where(eq(workspaceApprovals.id, poison.approvalId));
      assert.equal(after1?.status, "pending_veto");
      assert.equal(after1?.vetoAttempts, 1);

      await runtime.execute("workspace.approval.expireSweep", { limit: 10 }, servicePrincipal, randomUUID());
      const [after2] = await db
        .select()
        .from(workspaceApprovals)
        .where(eq(workspaceApprovals.id, poison.approvalId));
      assert.equal(after2?.status, "pending_veto");
      assert.equal(after2?.vetoAttempts, 2);

      await runtime.execute("workspace.approval.expireSweep", { limit: 10 }, servicePrincipal, randomUUID());
      const [after3] = await db
        .select()
        .from(workspaceApprovals)
        .where(eq(workspaceApprovals.id, poison.approvalId));
      assert.equal(after3?.status, "pending");
      assert.equal(after3?.vetoAttempts, 3);
      assert.equal(after3?.vetoExpiresAt, null);

      // 5. Unconfirmed (queued / missing 'sent') delivery blocks veto_elapsed auto-execution
      //    and escalates pending_veto -> pending with deliveryEscalationRequired = true.
      const dueUnconfirmed = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "unconfirmed-delivery", subject: "Queued Only" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      await seedConfirmedVetoDelivery(orgId, dueUnconfirmed.approvalId, 1, "queued");
      await db
        .update(workspaceApprovals)
        .set({ vetoExpiresAt: new Date(Date.now() - 5_000) })
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            eq(workspaceApprovals.id, dueUnconfirmed.approvalId),
          ),
        );
      const unconfirmedKey = randomUUID();
      const unconfirmedSweep = (await runtime.execute(
        "workspace.approval.expireSweep",
        { limit: 10 },
        servicePrincipal,
        unconfirmedKey,
      )) as { vetoExecutedCount?: number; vetoEscalatedCount?: number };
      assert.equal(unconfirmedSweep.vetoExecutedCount, 0);
      assert.equal(unconfirmedSweep.vetoEscalatedCount, 1);
      assert.equal(
        executedCampaigns.includes("unconfirmed-delivery"),
        false,
        "Unconfirmed delivery must NEVER auto-execute",
      );
      const unconfirmedView = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: dueUnconfirmed.approvalId },
          owner,
        ),
      );
      assert.equal(unconfirmedView.status, "pending");
      assert.equal(unconfirmedView.deliveryEscalationRequired, true);
      assert.equal(unconfirmedView.vetoExpiresAt, undefined);
      const [unconfirmedSweepReceipt] = await db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, orgId),
            eq(actionReceipts.key, unconfirmedKey),
          ),
        );
      assert.ok(
        unconfirmedSweepReceipt?.touched.some(
          (r) =>
            r.module === "workspace" &&
            r.type === "approval" &&
            r.id === dueUnconfirmed.approvalId,
        ),
      );
    } finally {
      await cleanupOrg(orgId, createdUsers);
    }
  },
);

test(
  "Phase 2A/2B Gate 5: Fail-closed notification delivery escalation for pending_veto",
  { skip },
  async () => {
    const orgId = randomUUID();
    const ownerId = await seedUser(orgId, "owner", "g5");
    const createdUsers = [ownerId];
    try {
      // Subcase A: No NotificationDeliveryPort / 0 destinations -> immediate escalation on enqueue.
      const h1 = createHarness();
      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE, "configuration:publish", "agent:manage", "p2mod:write"],
      };
      const agentId = `agent:notif-${randomUUID().slice(0, 8)}`;
      await h1.runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Notify Agent",
          description: "Requires notification confirmation",
          responsibleUserId: ownerId,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        owner,
        randomUUID(),
      );
      await h1.runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [
              makeGrant({
                id: "grant-notif",
                mode: "veto_window",
                vetoWindowMinutes: 15,
                actor: { kind: "agent", agentId },
                createdByUserId: ownerId,
              }),
            ],
          },
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );
      const pendingNoAdapter = PendingApprovalOutcome.parse(
        await h1.runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "n1", subject: "No Adapter" },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: agentId },
            permissions: ["p2mod:write"],
          },
          randomUUID(),
        ),
      );
      await h1.runtime.execute(
        "workspace.notificationDelivery.enqueue",
        { kind: "approval-veto-window", subjectId: pendingNoAdapter.approvalId },
        {
          organizationId: orgId,
          actor: { kind: "service", id: "notifications.delivery" },
          permissions: ["notification:deliver"],
        },
        randomUUID(),
      );
      const escalatedA = WorkspaceApproval.parse(
        await h1.runtime.execute(
          "workspace.approval.get",
          { id: pendingNoAdapter.approvalId },
          owner,
        ),
      );
      assert.equal(escalatedA.status, "pending");
      assert.equal(escalatedA.deliveryEscalationRequired, true);
      assert.equal(escalatedA.vetoExpiresAt, undefined);

      // Subcase B: Delivery adapter permanently rejects -> escalates pending_veto -> pending & releases reservation.
      const prevKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
      const prevConnKey = process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
      const testEncKey = randomBytes(32).toString("base64");
      process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = testEncKey;
      process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] = testEncKey;
      try {
        const deliverCalls: string[] = [];
        const h2 = createHarness({
          deliveryAdapter: {
            provider: "slack",
            deliver: async (req) => {
              const r = req as { kind: string; approval: { status?: string; vetoExpiresAt?: string | null } };
              deliverCalls.push(`${r.kind}:${r.approval.status}:${Boolean(r.approval.vetoExpiresAt)}`);
              return { status: "rejected", code: "channel_not_found" };
            },
          },
        });
        await h2.runtime.execute(
          "workspace.connection.create",
          {
            provider: "slack",
            scope: "workspace",
            kind: "custom",
            domain: "messaging",
            label: "Slack Alerts",
            metadata: { approvalChannelId: "C123456" },
            secrets: { botToken: "xoxb-test-token" },
          },
          {
            organizationId: orgId,
            actor: { kind: "user", id: ownerId },
            permissions: ["connection:manage", "connection:read"],
          },
          randomUUID(),
        );
        const pendingRejected = PendingApprovalOutcome.parse(
          await h2.runtime.execute(
            "p2mod.campaignSend",
            { campaignId: "n2", subject: "Slack Reject" },
            {
              organizationId: orgId,
              actor: { kind: "agent", id: agentId },
              permissions: ["p2mod:write"],
            },
            randomUUID(),
          ),
        );
        const enqueued = (await h2.runtime.execute(
          "workspace.notificationDelivery.enqueue",
          { kind: "approval-veto-window", subjectId: pendingRejected.approvalId },
          {
            organizationId: orgId,
            actor: { kind: "service", id: "notifications.delivery" },
            permissions: ["notification:deliver"],
          },
          randomUUID(),
        )) as { queued: number };
        assert.equal(enqueued.queued, 1);

        const deliveryLoop = h2.workers
          .list()
          .find((w) => w.id === "notification-delivery")!;
        await deliveryLoop.runOnce({
          db,
          runtime: h2.runtime,
          ports: h2.ports,
          organizationId: orgId,
          signal: new AbortController().signal,
        });
        assert.deepEqual(deliverCalls, ["approval-veto-window:pending_veto:true"]);

        const escalatedB = WorkspaceApproval.parse(
          await h2.runtime.execute(
            "workspace.approval.get",
            { id: pendingRejected.approvalId },
            owner,
          ),
        );
        assert.equal(escalatedB.status, "pending");
        assert.equal(escalatedB.deliveryEscalationRequired, true);
        assert.equal(escalatedB.vetoExpiresAt, undefined);
      } finally {
        if (prevKey === undefined) {
          delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
        } else {
          process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevKey;
        }
        if (prevConnKey === undefined) {
          delete process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
        } else {
          process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] = prevConnKey;
        }
      }
    } finally {
      await cleanupOrg(orgId, createdUsers);
    }
  },
);

test(
  "Phase 2A/2B Gate 6: ExecutionAuthorizationPort verifyInTx, grant pause/resume/breaker, ScheduleLineage+Standing, personalTokens.list, and email chokepoint",
  { skip },
  async () => {
    const orgId = randomUUID();
    const ownerId = await seedUser(orgId, "owner", "g6");
    const createdUsers = [ownerId];
    const schedId = randomUUID();
    const schedHash = "hash-sched-lineage-0123456789";
    let standingOk = true;
    try {
      const { runtime, ports, bus } = createHarness({
        withEmailPorts: true,
        scheduleLineage: {
          scheduleId: schedId,
          scheduleRunId: randomUUID(),
          scheduleDefinitionHash: schedHash,
          triggerKind: "cron",
          responsibleMemberId: ownerId,
        },
        scheduleStanding: {
          get ok() {
            return standingOk;
          },
          reason: "Schedule paused",
        },
      });
      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [
          APPROVAL_READ,
          APPROVAL_MANAGE,
          "configuration:publish",
          "agent:manage",
          "p2mod:write",
          "email:read",
          "email:manage",
        ],
      };

      // Seed Personal AI token and verify personalTokens.list never exposes secretHash.
      const tokId = randomUUID();
      await db.insert(personalMcpTokens).values({
        organizationId: orgId,
        id: tokId,
        userId: ownerId,
        name: "My Cursor Token",
        secretHash: personalTokenHash("oe_user_secret_never_return"),
      });
      const tokList = ListPersonalAiTokensResult.parse(
        await runtime.execute("workspace.approval.personalTokens.list", {}, owner),
      );
      assert.equal(tokList.tokens.length, 1);
      assert.equal(tokList.tokens[0]!.label, "My Cursor Token");
      assert.equal(tokList.tokens[0]!.active, true);
      assert.equal("secretHash" in tokList.tokens[0]!, false);

      // Register agent + schedule-pinned grant
      const agentId = `agent:sched-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Scheduled Agent",
          description: "Pinned to schedule definition hash",
          responsibleUserId: ownerId,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        owner,
        randomUUID(),
      );
      const schedGrant = makeGrant({
        id: "grant-sched-auth",
        mode: "auto",
        actor: {
          kind: "schedule",
          scheduleId: schedId,
          scheduleDefinitionHash: schedHash,
        },
        createdByUserId: ownerId,
      });
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [schedGrant],
          },
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );

      // Run with ScheduleLineagePort + ScheduleStandingPort ok=true -> auto-runs via grant & mints authId!
      const autoRes = (await runtime.execute(
        "p2mod.campaignSend",
        { campaignId: "sched-ok", subject: "Hello" },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: agentId, runId: randomUUID() },
          permissions: ["p2mod:write"],
        },
        randomUUID(),
      )) as { sent: boolean; authorizationId: string | null };
      assert.equal(autoRes.sent, true);
      assert.ok(autoRes.authorizationId);
      const authId = autoRes.authorizationId!;

      // ScheduleStandingPort ok=false prevents Trust Grant bypass.
      standingOk = false;
      const standingBlocked = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "sched-down", subject: "Hello" },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: agentId, runId: randomUUID() },
            permissions: ["p2mod:write"],
          },
          randomUUID(),
        ),
      );
      assert.ok(standingBlocked.approvalId);
      standingOk = true;

      const authPort = ports.get(ExecutionAuthorizationPort)!;
      const verifyOk = await db.transaction((tx) =>
        authPort.verifyInTx(tx, {
          organizationId: orgId,
          executionAuthorizationId: authId,
        }),
      );
      assert.equal(verifyOk.ok, true);

      // Grant pause bumps revocationGeneration; even after resume, prior authId stays revoked!
      const pausedState = TrustGrantStateView.parse(
        await runtime.execute(
          "workspace.approval.grant.pause",
          { grantId: "grant-sched-auth", reason: "Operator check" },
          owner,
          randomUUID(),
        ),
      );
      assert.ok(pausedState.pausedAt);
      const verifyWhilePaused = await db.transaction((tx) =>
        authPort.verifyInTx(tx, {
          organizationId: orgId,
          executionAuthorizationId: authId,
        }),
      );
      assert.equal(verifyWhilePaused.ok, false);
      if (!verifyWhilePaused.ok) assert.equal(verifyWhilePaused.policyRevoked, true);

      const resumedState = TrustGrantStateView.parse(
        await runtime.execute(
          "workspace.approval.grant.resume",
          { grantId: "grant-sched-auth" },
          owner,
          randomUUID(),
        ),
      );
      assert.equal(resumedState.pausedAt, null);
      assert.equal(
        resumedState.revocationGeneration,
        pausedState.revocationGeneration + 1,
      );
      const verifyAfterResume = await db.transaction((tx) =>
        authPort.verifyInTx(tx, {
          organizationId: orgId,
          executionAuthorizationId: authId,
        }),
      );
      assert.equal(verifyAfterResume.ok, false);

      const statesList = ListTrustGrantStatesResult.parse(
        await runtime.execute("workspace.approval.grant.states", {}, owner),
      );
      assert.equal(statesList.states.length, 1);

      // Mint fresh authorization under current policy and verify autoPauseGrantByBreakerInTx
      // pauses grant without writing configurationRevisions.
      const autoRes2 = (await runtime.execute(
        "p2mod.campaignSend",
        { campaignId: "sched-ok-2", subject: "Hello 2" },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: agentId, runId: randomUUID() },
          permissions: ["p2mod:write"],
        },
        randomUUID(),
      )) as { sent: boolean; authorizationId: string | null };
      const authId2 = autoRes2.authorizationId!;

      // Test email chokepoint accepts valid executionAuthorizationId (even with humanConfirmationForAiSends: true)
      const domain = `out.p2-${randomUUID().slice(0, 6)}.test`;
      const outSender = (await runtime.execute(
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

      // Unbound or mismatched-action authorization fails closed in email chokepoint.
      const unboundBlocked = await dispatchOutboundEmail({
        db,
        bus,
        ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: outSender.id,
        requesterKind: "agent",
        executionAuthorizationId: authId2,
        credentials: { apiKey: "k" },
        dnsResolver: {
          resolveMx: async () => [{ exchange: `mx.${domain}`, priority: 10 }],
          resolveTxt: async () => [],
        },
        message: {
          from: `ops@${domain}`,
          to: `recipient@${domain}`,
          subject: "Unbound Blocked",
          text: "Hello world",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `out-${randomUUID()}`,
        },
      });
      assert.equal(unboundBlocked.status, "blocked");
      if (unboundBlocked.status === "blocked") {
        assert.equal(unboundBlocked.blockReason, "authorization_invalid");
      }

      const mismatchActionBlocked = await dispatchOutboundEmail({
        db,
        bus,
        ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: outSender.id,
        requesterKind: "agent",
        executionAuthorizationId: authId2,
        expectedActions: ["outbound.email.send"],
        expectedTargetRecordRef: {
          module: "outbound",
          type: "email",
          id: "em-bound-1",
        },
        credentials: { apiKey: "k" },
        dnsResolver: {
          resolveMx: async () => [{ exchange: `mx.${domain}`, priority: 10 }],
          resolveTxt: async () => [],
        },
        message: {
          from: `ops@${domain}`,
          to: `recipient@${domain}`,
          subject: "Mismatch Blocked",
          text: "Hello world",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `out-${randomUUID()}`,
        },
      });
      assert.equal(mismatchActionBlocked.status, "blocked");
      if (mismatchActionBlocked.status === "blocked") {
        assert.equal(mismatchActionBlocked.blockReason, "authorization_invalid");
      }

      // Matching bound authorization for outbound.email.send succeeds and exposes factsJson.
      const emailAuthId = await db.transaction((tx) =>
        mintExecutionAuthorizationInTx(tx, {
          organizationId: orgId,
          action: "outbound.email.send",
          requesterKind: "agent",
          requesterId: agentId,
          responsibleMemberId: ownerId,
          basis: "policy_grant",
          grantId: "grant-sched-auth",
          grantContentHash: computeGrantContentHash(schedGrant),
          revocationGeneration: resumedState.revocationGeneration,
          targetRecordRef: {
            module: "outbound",
            type: "email",
            id: "em-bound-1",
          },
          contentFingerprint: "fp-email-bound-1",
          factsJson: { recipientCount: 1 },
        }),
      );
      const emailVerify = await db.transaction((tx) =>
        authPort.verifyInTx(tx, {
          organizationId: orgId,
          executionAuthorizationId: emailAuthId,
          action: "outbound.email.send",
          expectedTargetRecordRef: {
            module: "outbound",
            type: "email",
            id: "em-bound-1",
          },
          requireBinding: true,
        }),
      );
      assert.equal(emailVerify.ok, true);
      if (emailVerify.ok) {
        assert.deepEqual(emailVerify.factsJson, { recipientCount: 1 });
      }

      const allowedSend = await dispatchOutboundEmail({
        db,
        bus,
        ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: outSender.id,
        requesterKind: "agent",
        executionAuthorizationId: emailAuthId,
        expectedAction: "outbound.email.send",
        expectedTargetRecordRef: {
          module: "outbound",
          type: "email",
          id: "em-bound-1",
        },
        credentials: { apiKey: "k" },
        dnsResolver: {
          resolveMx: async () => [{ exchange: `mx.${domain}`, priority: 10 }],
          resolveTxt: async () => [],
        },
        message: {
          from: `ops@${domain}`,
          to: `recipient@${domain}`,
          subject: "Grant Authorized",
          text: "Hello world",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `out-${randomUUID()}`,
        },
      });
      assert.equal(allowedSend.status, "accepted", JSON.stringify(allowedSend));

      const revCountBefore = (
        await db
          .select()
          .from(configurationRevisions)
          .where(eq(configurationRevisions.organizationId, orgId))
      ).length;
      const breakerRes = await db.transaction((tx) =>
        authPort.autoPauseGrantByBreakerInTx(tx, {
          organizationId: orgId,
          executionAuthorizationId: emailAuthId,
          reason: "Bounce rate breaker tripped",
        }),
      );
      assert.equal(breakerRes.paused, true);
      assert.equal(breakerRes.grantId, "grant-sched-auth");
      const revCountAfter = (
        await db
          .select()
          .from(configurationRevisions)
          .where(eq(configurationRevisions.organizationId, orgId))
      ).length;
      assert.equal(revCountAfter, revCountBefore);

      // Chokepoint MUST now block emailAuthId with authorization_revoked.
      const blockedAfterBreaker = await dispatchOutboundEmail({
        db,
        bus,
        ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: outSender.id,
        requesterKind: "agent",
        executionAuthorizationId: emailAuthId,
        expectedAction: "outbound.email.send",
        expectedTargetRecordRef: {
          module: "outbound",
          type: "email",
          id: "em-bound-1",
        },
        credentials: { apiKey: "k" },
        dnsResolver: {
          resolveMx: async () => [{ exchange: `mx.${domain}`, priority: 10 }],
          resolveTxt: async () => [],
        },
        message: {
          from: `ops@${domain}`,
          to: `recipient@${domain}`,
          subject: "Grant Revoked",
          text: "Hello world",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `out-${randomUUID()}`,
        },
      });
      assert.equal(blockedAfterBreaker.status, "blocked");
      if (blockedAfterBreaker.status === "blocked") {
        assert.equal(blockedAfterBreaker.blockReason, "authorization_revoked");
      }

      // Direct human authorization still verifies cleanly even under emergency pause.
      await runtime.execute(
        "workspace.approval.emergencyPause.set",
        { paused: true },
        owner,
        randomUUID(),
      );
      const directAuthId = await db.transaction((tx) =>
        mintExecutionAuthorizationInTx(tx, {
          organizationId: orgId,
          action: "p2mod.campaignSend",
          requesterKind: "user",
          requesterId: ownerId,
          responsibleMemberId: ownerId,
          basis: "direct_human",
          contentFingerprint: "fp-human",
        }),
      );
      const directCheck = await db.transaction((tx) =>
        authPort.verifyInTx(tx, {
          organizationId: orgId,
          executionAuthorizationId: directAuthId,
        }),
      );
      assert.equal(directCheck.ok, true);

      // Human-approved (runNow) authorization must NOT inherit grantId: stays valid after
      // Trust Grant is paused & removed, and only stops if workspace Emergency Pause is active.
      const orgIdAuth = randomUUID();
      const owner2Id = await seedUser(orgIdAuth, "owner", "g6-auth");
      const editor2Id = await seedUser(orgIdAuth, "editor", "g6-auth-ed");
      createdUsers.push(owner2Id, editor2Id);
      try {
        const sched2Id = randomUUID();
        const sched2RunId = randomUUID();
        const hAuth = createHarness({
          scheduleLineage: {
            scheduleId: sched2Id,
            scheduleRunId: sched2RunId,
            scheduleDefinitionHash: schedHash,
            triggerKind: "cron",
            responsibleMemberId: editor2Id,
          },
          scheduleStanding: {
            ok: true,
            scheduleDefinitionHash: schedHash,
            responsibleMemberId: editor2Id,
          },
        });
        const owner2: Principal = {
          organizationId: orgIdAuth,
          actor: { kind: "user", id: owner2Id },
          permissions: [
            APPROVAL_READ,
            APPROVAL_MANAGE,
            "configuration:publish",
            "agent:manage",
            "p2mod:write",
          ],
        };
        const editor2: Principal = {
          organizationId: orgIdAuth,
          actor: { kind: "user", id: editor2Id },
          permissions: [APPROVAL_READ, APPROVAL_MANAGE, "p2mod:write"],
        };
        const agent2Id = `agent:runnow-${randomUUID().slice(0, 8)}`;
        await hAuth.runtime.execute(
          "workspace.agent.register",
          {
            agentId: agent2Id,
            name: "RunNow Agent",
            description: "Human approval independence test",
            responsibleUserId: editor2Id,
            autonomyPolicy: {
              ...DEFAULT_AGENT_AUTONOMY_POLICY,
              external_effect: "auto",
            },
          },
          owner2,
          randomUUID(),
        );
        const vetoOnlyGrant = makeGrant({
          id: "grant-runnow-independent",
          mode: "veto_window",
          vetoWindowMinutes: 10,
          actor: { kind: "agent", agentId: agent2Id },
          createdByUserId: owner2Id,
        });
        await hAuth.runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              schemaVersion: 2,
              humanConfirmationForAiSends: true,
              fourEyesApproval: false,
              extraChecks: [],
              trustGrants: [vetoOnlyGrant],
            },
            expectedRevision: null,
          },
          owner2,
          randomUUID(),
        );
        const pendingRunNow = PendingApprovalOutcome.parse(
          await hAuth.runtime.execute(
            "p2mod.campaignSend",
            { campaignId: "runnow-ind", subject: "RunNow" },
            {
              organizationId: orgIdAuth,
              actor: { kind: "agent", id: agent2Id, runId: sched2RunId },
              permissions: ["p2mod:write"],
            },
            randomUUID(),
          ),
        );
        const ranNowApproval = WorkspaceApproval.parse(
          await hAuth.runtime.execute(
            "workspace.approval.runNow",
            { id: pendingRunNow.approvalId, expectedVersion: 1 },
            owner2,
            randomUUID(),
          ),
        );
        assert.ok(ranNowApproval.executionAuthorizationId);

        // Pause and delete the Trust Grant -> runNow authorization MUST remain ok: true!
        await hAuth.runtime.execute(
          "workspace.approval.grant.pause",
          { grantId: "grant-runnow-independent", reason: "Paused after runNow" },
          owner2,
          randomUUID(),
        );
        await hAuth.runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              schemaVersion: 2,
              humanConfirmationForAiSends: true,
              fourEyesApproval: false,
              extraChecks: [
                {
                  id: "ec-sched-owner-only",
                  name: "Schedule requires owner",
                  enabled: true,
                  actors: { scheduleIds: [sched2Id] },
                  effect: "require_approval",
                  approverEligibility: "owner_only",
                },
              ],
              trustGrants: [],
            },
            expectedRevision: 1,
          },
          owner2,
          randomUUID(),
        );

        const hAuthPort = hAuth.ports.get(ExecutionAuthorizationPort)!;
        const stillValidAfterGrantPauseAndRemoval = await db.transaction((tx) =>
          hAuthPort.verifyInTx(tx, {
            organizationId: orgIdAuth,
            executionAuthorizationId: ranNowApproval.executionAuthorizationId!,
          }),
        );
        assert.equal(stillValidAfterGrantPauseAndRemoval.ok, true);
        if (stillValidAfterGrantPauseAndRemoval.ok) {
          assert.equal(stillValidAfterGrantPauseAndRemoval.grantId, null);
        }

        // Needs Me with scheduleIds Extra Check resolves scheduleId via ScheduleLineagePort
        // even when originRefId holds scheduleRunId!
        const heldSchedPending = PendingApprovalOutcome.parse(
          await hAuth.runtime.execute(
            "p2mod.campaignSend",
            { campaignId: "sched-needsme", subject: "NeedsMe Sched" },
            {
              organizationId: orgIdAuth,
              actor: { kind: "agent", id: agent2Id, runId: sched2RunId },
              permissions: ["p2mod:write"],
            },
            randomUUID(),
          ),
        );
        const editorNeedsMe = WorkspaceApprovalPage.parse(
          await hAuth.runtime.execute(
            "workspace.approval.list",
            { needsMe: true },
            editor2,
          ),
        );
        assert.equal(
          editorNeedsMe.rows.some((r) => r.id === heldSchedPending.approvalId),
          false,
          "Editor must not see owner_only schedule Extra Check item in needsMe",
        );
        const ownerNeedsMe = WorkspaceApprovalPage.parse(
          await hAuth.runtime.execute(
            "workspace.approval.list",
            { needsMe: true },
            owner2,
          ),
        );
        assert.equal(
          ownerNeedsMe.rows.some((r) => r.id === heldSchedPending.approvalId),
          true,
          "Owner must see owner_only schedule Extra Check item in needsMe",
        );
      } finally {
        await cleanupOrg(orgIdAuth, []);
      }
    } finally {
      await cleanupOrg(orgId, createdUsers);
    }
  },
);

test(
  "Wave 3B: policy.publish bounds, 3-way overlapping rolling windows, live agent ceiling in sweep, authorization binding, revocationGeneration/revert durability, and delivery lead-time",
  { skip },
  async () => {
    const orgId = randomUUID();
    const ownerId = await seedUser(orgId, "owner", "w3b-owner");
    const editorId = await seedUser(orgId, "editor", "w3b-editor");
    const demotedId = await seedUser(orgId, "editor", "w3b-demoted");
    const createdUsers = [ownerId, editorId, demotedId];
    try {
      let autoStandingState: {
        ok: boolean;
        reason?: string;
        responsibleMemberId?: string;
        definitionHash?: string;
      } = {
        ok: true,
        responsibleMemberId: ownerId,
        definitionHash: "hash-auto-rule-w3b-0123456789",
      };
      const { runtime, bus, ports } = createHarness({
        withEmailPorts: true,
        automationStanding: () => autoStandingState,
      });
      const owner: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: ownerId },
        permissions: [
          "configuration:publish",
          APPROVAL_READ,
          APPROVAL_MANAGE,
          "agent:manage",
          "p2mod:write",
          "email:manage",
          "email:read",
        ],
      };
      const editor: Principal = {
        organizationId: orgId,
        actor: { kind: "user", id: editorId },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE, "p2mod:write"],
      };
      const servicePrincipal: Principal = {
        organizationId: orgId,
        actor: { kind: "service", id: "workspace:approval-lifecycle" },
        permissions: [APPROVAL_MANAGE],
      };

      // personalTokens.list is owner-only (editor gets FORBIDDEN).
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.personalTokens.list",
            {},
            editor,
          ),
        "FORBIDDEN",
      );
      const ownerTokens = ListPersonalAiTokensResult.parse(
        await runtime.execute(
          "workspace.approval.personalTokens.list",
          {},
          owner,
        ),
      );
      assert.equal(ownerTokens.tokens.length, 0);

      // policy.publish rejects duplicate grant IDs, empty budget, expired/excess ceiling, unpinned broadcasts.
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.policy.publish",
            {
              content: {
                schemaVersion: 2,
                humanConfirmationForAiSends: true,
                fourEyesApproval: false,
                extraChecks: [],
                trustGrants: [
                  makeGrant({ id: "dup-grant" }),
                  makeGrant({ id: "dup-grant" }),
                ],
              },
              expectedRevision: null,
            },
            owner,
            randomUUID(),
          ),
        "INVALID_INPUT",
      );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.policy.publish",
            {
              content: {
                schemaVersion: 2,
                humanConfirmationForAiSends: true,
                fourEyesApproval: false,
                extraChecks: [],
                trustGrants: [makeGrant({ id: "empty-budget", budget: {} })],
              },
              expectedRevision: null,
            },
            owner,
            randomUUID(),
          ),
        "INVALID_INPUT",
      );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.policy.publish",
            {
              content: {
                schemaVersion: 2,
                humanConfirmationForAiSends: true,
                fourEyesApproval: false,
                extraChecks: [],
                trustGrants: [
                  makeGrant({
                    id: "far-future",
                    duration: "30d",
                    expiresAt: "2099-01-01T00:00:00.000Z",
                  }),
                ],
              },
              expectedRevision: null,
            },
            owner,
            randomUUID(),
          ),
        "INVALID_INPUT",
      );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.policy.publish",
            {
              content: {
                schemaVersion: 2,
                humanConfirmationForAiSends: true,
                fourEyesApproval: false,
                extraChecks: [],
                trustGrants: [
                  makeGrant({
                    id: "unpinned-broadcast",
                    action: "broadcasts.campaign.schedule",
                    pinnedScope: {},
                  }),
                ],
              },
              expectedRevision: null,
            },
            owner,
            randomUUID(),
          ),
        "INVALID_INPUT",
      );

      // Register agent with external_effect: "auto".
      const agentId = `agent:w3b-${randomUUID().slice(0, 6)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "W3B Agent",
          description: "Wave 3B tests",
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
        permissions: ["p2mod:write"],
      };

      // Server stamps createdByUserId even if client attempts spoofing.
      const windowGrant = makeGrant({
        id: "grant-3way",
        mode: "auto",
        actor: { kind: "agent", agentId },
        budget: { maxExecutionsPerWindow: 2, windowHours: 3 },
        createdByUserId: editorId,
      });
      const rev1 = await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [windowGrant],
          },
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );
      assert.equal(
        (rev1 as { content: { trustGrants: TrustGrantRule[] } }).content
          .trustGrants[0]!.createdByUserId,
        ownerId,
      );

      // 3-way overlapping rolling window (3h cap = 2): schedule 09:00 (+70h) and 11:00 (+72h),
      // then propose 10:00 (+71h) which overlaps BOTH inside [09:00, 12:00] -> MUST intercept!
      const baseMs = Date.now() + 70 * 3_600_000;
      const t09 = new Date(baseMs).toISOString();
      const t11 = new Date(baseMs + 2 * 3_600_000).toISOString();
      const t10 = new Date(baseMs + 1 * 3_600_000).toISOString();

      const res09 = (await runtime.execute(
        "p2mod.campaignSend",
        {
          campaignId: "w3b-09",
          subject: "09:00",
          recipientCount: 5,
          scheduledForAt: t09,
        },
        agentPrincipal,
        randomUUID(),
      )) as { sent?: boolean };
      assert.equal(res09.sent, true);

      const res11 = (await runtime.execute(
        "p2mod.campaignSend",
        {
          campaignId: "w3b-11",
          subject: "11:00",
          recipientCount: 5,
          scheduledForAt: t11,
        },
        agentPrincipal,
        randomUUID(),
      )) as { sent?: boolean };
      assert.equal(res11.sent, true);

      // Age submission timestamps outside the 3h submission window so the test proves
      // the scheduledForAt overlapping-window check itself catches the 3rd reservation at 10:00.
      const agedCreatedAt = new Date(Date.now() - 10 * 3_600_000);
      await db
        .update(workspaceGrantReservations)
        .set({
          createdAt: agedCreatedAt,
          windowStartAt: new Date(agedCreatedAt.getTime() - 3 * 3_600_000),
          windowEndAt: agedCreatedAt,
        })
        .where(
          and(
            eq(workspaceGrantReservations.organizationId, orgId),
            eq(workspaceGrantReservations.grantId, "grant-3way"),
          ),
        );

      const res10 = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          {
            campaignId: "w3b-10",
            subject: "10:00 blocked by overlapping window",
            recipientCount: 5,
            scheduledForAt: t10,
          },
          agentPrincipal,
          randomUUID(),
        ),
      );
      assert.ok(res10.approvalId);

      // Pre-pause reservation revocationGeneration check + late-delivery escalation + live agent ceiling check in expireSweep.
      const vetoGrant = makeGrant({
        id: "grant-veto-w3b",
        mode: "veto_window",
        vetoWindowMinutes: 10,
        actor: { kind: "agent", agentId },
        budget: { maxExecutionsPerWindow: 10, windowHours: 24 },
      });
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [vetoGrant],
          },
          expectedRevision: 1,
        },
        owner,
        randomUUID(),
      );

      // (a) Pre-pause veto reservation cannot execute after grant.pause + grant.resume!
      const prePausePending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "pre-pause-veto", subject: "PrePause" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      await seedConfirmedVetoDelivery(orgId, prePausePending.approvalId, 1, "sent");
      await runtime.execute(
        "workspace.approval.grant.pause",
        { grantId: "grant-veto-w3b", reason: "Check" },
        owner,
        randomUUID(),
      );
      await runtime.execute(
        "workspace.approval.grant.resume",
        { grantId: "grant-veto-w3b" },
        owner,
        randomUUID(),
      );
      await db
        .update(workspaceApprovals)
        .set({ vetoExpiresAt: new Date(Date.now() - 5_000) })
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            eq(workspaceApprovals.id, prePausePending.approvalId),
          ),
        );
      const sweepPrePause = (await runtime.execute(
        "workspace.approval.expireSweep",
        { limit: 10 },
        servicePrincipal,
        randomUUID(),
      )) as { vetoEscalatedCount?: number; vetoExecutedCount?: number };
      assert.equal(sweepPrePause.vetoExecutedCount, 0);
      assert.equal(sweepPrePause.vetoEscalatedCount, 1);

      // (b) Late-delivered 'sent' alert (< min(5m, 50% window) lead time) escalates instead of executing.
      const lateAlertPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "late-alert", subject: "Late Alert" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      await db
        .update(workspaceApprovals)
        .set({
          requestedAt: new Date(Date.now() - 10 * 60_000),
          vetoExpiresAt: new Date(Date.now() - 5_000),
        })
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            eq(workspaceApprovals.id, lateAlertPending.approvalId),
          ),
        );
      await seedConfirmedVetoDelivery(
        orgId,
        lateAlertPending.approvalId,
        1,
        "sent",
        new Date(Date.now() - 60_000), // only 55s lead before vetoExpiresAt (< 5m)
      );
      const sweepLateAlert = (await runtime.execute(
        "workspace.approval.expireSweep",
        { limit: 10 },
        servicePrincipal,
        randomUUID(),
      )) as { vetoEscalatedCount?: number; vetoExecutedCount?: number };
      assert.equal(sweepLateAlert.vetoExecutedCount, 0);
      assert.equal(sweepLateAlert.vetoEscalatedCount, 1);

      // (c) Live agent autonomy ceiling lowered to "approve" before sweep escalates pending_veto -> pending.
      const ceilingPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "ceiling-drop", subject: "Ceiling" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      await seedConfirmedVetoDelivery(orgId, ceilingPending.approvalId, 1, "sent");
      await runtime.execute(
        "workspace.agent.update",
        {
          agentId,
          expectedVersion: 1,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "approve",
          },
        },
        owner,
        randomUUID(),
      );
      await db
        .update(workspaceApprovals)
        .set({ vetoExpiresAt: new Date(Date.now() - 5_000) })
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            eq(workspaceApprovals.id, ceilingPending.approvalId),
          ),
        );
      const sweepCeiling = (await runtime.execute(
        "workspace.approval.expireSweep",
        { limit: 10 },
        servicePrincipal,
        randomUUID(),
      )) as { vetoEscalatedCount?: number; vetoExecutedCount?: number };
      assert.equal(sweepCeiling.vetoExecutedCount, 0);
      assert.equal(sweepCeiling.vetoEscalatedCount, 1);

      // Durable revokedAt across policy.revert:
      // Rev 2 had grant-veto-w3b; publish Rev 3 removing grants, then policy.revert to Rev 2 -> stays paused until grant.resume!
      await runtime.execute(
        "workspace.agent.update",
        {
          agentId,
          expectedVersion: 2,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        owner,
        randomUUID(),
      );
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [],
          },
          expectedRevision: 2,
        },
        owner,
        randomUUID(),
      );
      await runtime.execute(
        "workspace.approval.policy.revert",
        { targetRevision: 2, expectedRevision: 3 },
        owner,
        randomUUID(),
      );
      // Even after an unrelated publish on rev 4, grant-veto-w3b remains paused with revokedAt!
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [
              {
                id: "ec-unrelated",
                name: "Unrelated Check",
                enabled: true,
                effect: "require_approval",
                actions: ["other.action"],
                requireFourEyes: true,
              },
            ],
            trustGrants: [vetoGrant],
          },
          expectedRevision: 4,
        },
        owner,
        randomUUID(),
      );
      const revertedBlocked = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "reverted-paused", subject: "Still Paused" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      const revertedView = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: revertedBlocked.approvalId },
          owner,
        ),
      );
      assert.equal(revertedView.status, "pending");
      assert.equal(revertedView.policyDecision?.matchedGrantId, null);

      // Explicit grant.resume reactivates grant-veto-w3b!
      await runtime.execute(
        "workspace.approval.grant.resume",
        { grantId: "grant-veto-w3b" },
        owner,
        randomUUID(),
      );
      const resumedVeto = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "resumed-veto", subject: "Veto Active" },
          agentPrincipal,
          randomUUID(),
        ),
      );
      assert.ok(resumedVeto.autoRunsAt);

      // AutomationApprovalPort standing fail-closed + requesterAutomationDefinitionHash propagation.
      const autoRuleGrant = makeGrant({
        id: "grant-auto-rule-w3b",
        mode: "auto",
        actor: {
          kind: "automation_rule",
          ruleId: "auto-rule-w3b",
          definitionHash: "hash-auto-rule-w3b-0123456789",
        },
        budget: { maxExecutionsPerWindow: 10, windowHours: 24 },
      });
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [autoRuleGrant],
          },
          expectedRevision: 5,
        },
        owner,
        randomUUID(),
      );
      const autoDeniedPrincipal: Principal = {
        organizationId: orgId,
        actor: {
          kind: "user",
          id: ownerId,
          automation: { id: "auto-rule-w3b", revisionId: randomUUID() },
        },
        permissions: ["p2mod:write"],
      };
      autoStandingState = { ok: false, reason: "Rule was disabled" };
      const autoStandingBlocked = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p2mod.campaignSend",
          { campaignId: "auto-disabled", subject: "Fail" },
          autoDeniedPrincipal,
          randomUUID(),
        ),
      );
      const autoStandingBlockedView = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: autoStandingBlocked.approvalId },
          owner,
        ),
      );
      assert.equal(autoStandingBlockedView.policyDecision?.matchedGrantId, null);

      autoStandingState = {
        ok: true,
        responsibleMemberId: ownerId,
        definitionHash: "hash-auto-rule-w3b-0123456789",
      };
      const simAuto = SimulateApprovalPolicyResult.parse(
        await runtime.execute(
          "workspace.approval.policy.simulate",
          {
            action: "p2mod.campaignSend",
            requesterKind: "automation",
            automationRuleId: "auto-rule-w3b",
          },
          owner,
        ),
      );
      assert.equal(
        simAuto.decision.requesterAutomationDefinitionHash,
        "hash-auto-rule-w3b-0123456789",
      );
      assert.equal(simAuto.decision.matchedGrantId, "grant-auto-rule-w3b");

      // verifyInTx action/targetRecordRef/member-demotion binding & chokepoint enforcement.
      const authPort = ports.get(ExecutionAuthorizationPort)!;
      const boundAuthId = await db.transaction((tx) =>
        mintExecutionAuthorizationInTx(tx, {
          organizationId: orgId,
          action: "p2mod.campaignSend",
          requesterKind: "user",
          requesterId: demotedId,
          responsibleMemberId: demotedId,
          basis: "direct_human",
          targetRecordRef: {
            module: "p2mod",
            type: "campaign",
            id: "camp-bound-1",
          },
          contentFingerprint: "fp-bound-1",
        }),
      );
      const mismatchAction = await db.transaction((tx) =>
        authPort.verifyInTx(tx, {
          organizationId: orgId,
          executionAuthorizationId: boundAuthId,
          expectedActions: ["outbound.email.send"],
        }),
      );
      assert.equal(mismatchAction.ok, false);
      const mismatchTarget = await db.transaction((tx) =>
        authPort.verifyInTx(tx, {
          organizationId: orgId,
          executionAuthorizationId: boundAuthId,
          expectedTargetRecordRef: {
            module: "p2mod",
            type: "campaign",
            id: "camp-other",
          },
        }),
      );
      assert.equal(mismatchTarget.ok, false);

      // Demote responsibleMemberId to viewer -> verifyInTx & chokepoint fail closed!
      await setMembership(db, orgId, demotedId, "viewer");
      const demotedVerify = await db.transaction((tx) =>
        authPort.verifyInTx(tx, {
          organizationId: orgId,
          executionAuthorizationId: boundAuthId,
        }),
      );
      assert.equal(demotedVerify.ok, false);
      if (!demotedVerify.ok) {
        assert.equal(demotedVerify.policyRevoked, true);
      }

      const domain = `w3b.${randomUUID().slice(0, 6)}.test`;
      const sender = (await runtime.execute(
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

      const blockedDemotedSend = await dispatchOutboundEmail({
        db,
        bus,
        ports,
        organizationId: orgId,
        sourceModule: "outbound",
        senderId: sender.id,
        requesterKind: "user",
        executionAuthorizationId: boundAuthId,
        expectedAction: "p2mod.campaignSend",
        expectedTargetRecordRef: {
          module: "p2mod",
          type: "campaign",
          id: "camp-bound-1",
        },
        credentials: { apiKey: "k" },
        dnsResolver: {
          resolveMx: async () => [{ exchange: `mx.${domain}`, priority: 10 }],
          resolveTxt: async () => [],
        },
        message: {
          from: `ops@${domain}`,
          to: `target@${domain}`,
          subject: "Demoted",
          text: "Blocked",
          inReplyTo: null,
          references: [],
          replyToProviderMessageId: null,
          idempotencyKey: `out-${randomUUID()}`,
        },
      });
      assert.equal(blockedDemotedSend.status, "blocked");
      if (blockedDemotedSend.status === "blocked") {
        assert.equal(blockedDemotedSend.blockReason, "authorization_revoked");
      }

      // Dynamic recipient growth during veto window escalates instead of overspending reservation.
      const orgIdGrowth = randomUUID();
      const ownerGrowthId = await seedUser(orgIdGrowth, "owner", "growth");
      createdUsers.push(ownerGrowthId);
      try {
        let grown = false;
        const hGrowth = createHarness({
          resolveRecipientCount: ({ campaignId, recipientCount }) =>
            grown && campaignId === "veto-grow" ? 20 : recipientCount,
        });
        const ownerGrowth: Principal = {
          organizationId: orgIdGrowth,
          actor: { kind: "user", id: ownerGrowthId },
          permissions: [
            "configuration:publish",
            APPROVAL_READ,
            APPROVAL_MANAGE,
            "agent:manage",
            "p2mod:write",
          ],
        };
        const gAgentId = `agent:grow-${randomUUID().slice(0, 6)}`;
        await hGrowth.runtime.execute(
          "workspace.agent.register",
          {
            agentId: gAgentId,
            name: "Growth Agent",
            description: "Recipient growth test",
            responsibleUserId: ownerGrowthId,
            autonomyPolicy: {
              ...DEFAULT_AGENT_AUTONOMY_POLICY,
              external_effect: "auto",
            },
          },
          ownerGrowth,
          randomUUID(),
        );
        await hGrowth.runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              schemaVersion: 2,
              humanConfirmationForAiSends: true,
              fourEyesApproval: false,
              extraChecks: [],
              trustGrants: [
                makeGrant({
                  id: "grant-grow-cap",
                  mode: "veto_window",
                  vetoWindowMinutes: 10,
                  actor: { kind: "agent", agentId: gAgentId },
                  budget: { maxRecipientsPerWindow: 100, windowHours: 24 },
                }),
              ],
            },
            expectedRevision: null,
          },
          ownerGrowth,
          randomUUID(),
        );
        const gAgentPrincipal: Principal = {
          organizationId: orgIdGrowth,
          actor: { kind: "agent", id: gAgentId },
          permissions: ["p2mod:write"],
        };
        // Seed a 90-recipient consumed reservation so 10 remain under the 100 cap.
        await db.insert(workspaceGrantReservations).values({
          organizationId: orgIdGrowth,
          reservationId: randomUUID(),
          grantId: "grant-grow-cap",
          grantContentHash: "seed-hash",
          revocationGeneration: 2,
          status: "consumed",
          windowStartAt: new Date(Date.now() - 3_600_000),
          windowEndAt: new Date(),
          executionsCount: 1,
          recipientsCount: 90,
          amountMinor: 0,
        });
        const growPending = PendingApprovalOutcome.parse(
          await hGrowth.runtime.execute(
            "p2mod.campaignSend",
            {
              campaignId: "veto-grow",
              subject: "Grows later",
              recipientCount: 10,
            },
            gAgentPrincipal,
            randomUUID(),
          ),
        );
        await seedConfirmedVetoDelivery(
          orgIdGrowth,
          growPending.approvalId,
          1,
          "sent",
        );
        grown = true;
        await db
          .update(workspaceApprovals)
          .set({ vetoExpiresAt: new Date(Date.now() - 5_000) })
          .where(
            and(
              eq(workspaceApprovals.organizationId, orgIdGrowth),
              eq(workspaceApprovals.id, growPending.approvalId),
            ),
          );
        const sweepGrow = (await hGrowth.runtime.execute(
          "workspace.approval.expireSweep",
          { limit: 10 },
          {
            organizationId: orgIdGrowth,
            actor: { kind: "service", id: "workspace:approval-lifecycle" },
            permissions: [APPROVAL_MANAGE],
          },
          randomUUID(),
        )) as { vetoExecutedCount?: number; vetoEscalatedCount?: number };
        assert.equal(sweepGrow.vetoExecutedCount, 0);
        assert.equal(sweepGrow.vetoEscalatedCount, 1);
        const growApprovalView = WorkspaceApproval.parse(
          await hGrowth.runtime.execute(
            "workspace.approval.get",
            { id: growPending.approvalId },
            ownerGrowth,
          ),
        );
        assert.equal(growApprovalView.status, "pending");
      } finally {
        await cleanupOrg(orgIdGrowth, []);
      }

      // policy.revert force-pauses overlong/invalid historical grants & pairedScheduleLease stamps user approvals.
      const orgIdRev = randomUUID();
      const ownerRevId = await seedUser(orgIdRev, "owner", "rev-overlong");
      createdUsers.push(ownerRevId);
      try {
        const pairedSchedId = randomUUID();
        const pairedRunId = randomUUID();
        const pairedLeaseToken = "lease-tok-secret";
        const hRev = createHarness({
          scheduleStanding: {
            ok: true,
            responsibleMemberId: ownerRevId,
            scheduleDefinitionHash: "hash-paired-0123456789abcdef",
            verifyPairedLease: async (req) => {
              if (
                req.scheduleRunId === pairedRunId &&
                req.leaseToken === pairedLeaseToken &&
                req.callerUserId === ownerRevId
              ) {
                return {
                  ok: true,
                  scheduleId: pairedSchedId,
                  scheduleDefinitionHash: "hash-paired-0123456789abcdef",
                };
              }
              return { ok: false };
            },
          },
        });
        const ownerRev: Principal = {
          organizationId: orgIdRev,
          actor: { kind: "user", id: ownerRevId },
          permissions: [
            "configuration:publish",
            APPROVAL_READ,
            APPROVAL_MANAGE,
            "agent:manage",
            "p2mod:write",
          ],
        };
        const rAgentId = `agent:rev-${randomUUID().slice(0, 6)}`;
        await hRev.runtime.execute(
          "workspace.agent.register",
          {
            agentId: rAgentId,
            name: "Revert Agent",
            description: "Overlong grant test",
            responsibleUserId: ownerRevId,
            autonomyPolicy: {
              ...DEFAULT_AGENT_AUTONOMY_POLICY,
              external_effect: "auto",
            },
          },
          ownerRev,
          randomUUID(),
        );
        // Seed revision 1 directly with an overlong 2099 30d grant, then publish rev 2 cleanly.
        const overlongGrant = makeGrant({
          id: "grant-overlong-rev1",
          mode: "auto",
          duration: "30d",
          expiresAt: "2099-01-01T00:00:00.000Z",
          actor: { kind: "agent", agentId: rAgentId },
        });
        await db.insert(configurationRevisions).values({
          id: randomUUID(),
          organizationId: orgIdRev,
          key: "workspace.approval.policy",
          revision: 1,
          schemaVersion: 2,
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [],
            trustGrants: [overlongGrant],
          },
          actor: ownerRev.actor,
          receiptKey: randomUUID(),
        });
        await hRev.runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              schemaVersion: 2,
              humanConfirmationForAiSends: true,
              fourEyesApproval: false,
              extraChecks: [],
              trustGrants: [],
            },
            expectedRevision: 1,
          },
          ownerRev,
          randomUUID(),
        );
        await hRev.runtime.execute(
          "workspace.approval.policy.revert",
          { targetRevision: 1, expectedRevision: 2 },
          ownerRev,
          randomUUID(),
        );
        const [overlongState] = await db
          .select()
          .from(workspaceGrantState)
          .where(
            and(
              eq(workspaceGrantState.organizationId, orgIdRev),
              eq(workspaceGrantState.grantId, "grant-overlong-rev1"),
            ),
          );
        assert.ok(overlongState?.pausedAt);
        assert.ok(overlongState?.revokedAt);

        const overlongAttempt = PendingApprovalOutcome.parse(
          await hRev.runtime.execute(
            "p2mod.campaignSend",
            { campaignId: "overlong-blocked", subject: "Blocked" },
            {
              organizationId: orgIdRev,
              actor: { kind: "agent", id: rAgentId },
              permissions: ["p2mod:write"],
            },
            randomUUID(),
          ),
        );
        const overlongAttemptView = WorkspaceApproval.parse(
          await hRev.runtime.execute(
            "workspace.approval.get",
            { id: overlongAttempt.approvalId },
            ownerRev,
          ),
        );
        assert.equal(overlongAttemptView.policyDecision?.matchedGrantId, null);

        // Paired schedule lease validation & provenance stamping for user callers.
        await expectActionError(
          () =>
            hRev.runtime.execute(
              "p2mod.campaignSend",
              { campaignId: "paired-bad", subject: "Bad Lease" },
              ownerRev,
              randomUUID(),
              {
                pairedScheduleLease: {
                  scheduleRunId: pairedRunId,
                  leaseToken: "wrong-token",
                },
              },
            ),
          "CONFLICT",
        );

        const pairedPending = PendingApprovalOutcome.parse(
          await hRev.runtime.execute(
            "p2mod.campaignSend",
            { campaignId: "paired-ok", subject: "Valid Lease" },
            { ...ownerRev, forceApproval: true },
            randomUUID(),
            {
              pairedScheduleLease: {
                scheduleRunId: pairedRunId,
                leaseToken: pairedLeaseToken,
              },
            },
          ),
        );
        const [pairedApprovalRow] = await db
          .select()
          .from(workspaceApprovals)
          .where(
            and(
              eq(workspaceApprovals.organizationId, orgIdRev),
              eq(workspaceApprovals.id, pairedPending.approvalId),
            ),
          );
        assert.equal(pairedApprovalRow?.runId, pairedRunId);
        assert.equal(pairedApprovalRow?.originKind, "schedule");
        assert.equal(pairedApprovalRow?.originRefId, pairedRunId);

        // Personal AI (oe_user_ token) with pairedScheduleLease preserves personal_ai floor & stamps schedule provenance.
        const desktopTokId = randomUUID();
        await db.insert(personalMcpTokens).values({
          organizationId: orgIdRev,
          id: desktopTokId,
          userId: ownerRevId,
          name: "Paired Desktop Token",
          secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
        });
        const schedOnlyGrant = makeGrant({
          id: "grant-sched-only-no-pai",
          mode: "auto",
          actor: {
            kind: "schedule",
            scheduleId: pairedSchedId,
            scheduleDefinitionHash: "hash-paired-0123456789abcdef",
          },
          budget: { maxExecutionsPerWindow: 5, windowHours: 24 },
        });
        await hRev.runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              schemaVersion: 2,
              humanConfirmationForAiSends: true,
              fourEyesApproval: false,
              extraChecks: [],
              trustGrants: [schedOnlyGrant],
            },
            expectedRevision: 3,
          },
          ownerRev,
          randomUUID(),
        );
        const personalAiPairedPrincipal: Principal = {
          organizationId: orgIdRev,
          actor: {
            kind: "user",
            id: ownerRevId,
            personalAi: {
              tokenId: desktopTokId,
              name: "Paired Desktop Token",
              authMethod: "token",
            },
          },
          permissions: ["p2mod:write"],
        };
        await expectActionError(
          () =>
            hRev.runtime.execute(
              "p2mod.campaignSend",
              { campaignId: "pai-paired-bad", subject: "Bad PAI Lease" },
              personalAiPairedPrincipal,
              randomUUID(),
              {
                pairedScheduleLease: {
                  scheduleRunId: pairedRunId,
                  leaseToken: "wrong-lease-token",
                },
              },
            ),
          "CONFLICT",
        );
        const paiPairedPending = PendingApprovalOutcome.parse(
          await hRev.runtime.execute(
            "p2mod.campaignSend",
            { campaignId: "pai-paired-ok", subject: "Valid PAI Lease" },
            personalAiPairedPrincipal,
            randomUUID(),
            {
              pairedScheduleLease: {
                scheduleRunId: pairedRunId,
                leaseToken: pairedLeaseToken,
              },
            },
          ),
        );
        const [paiApprovalRow] = await db
          .select()
          .from(workspaceApprovals)
          .where(
            and(
              eq(workspaceApprovals.organizationId, orgIdRev),
              eq(workspaceApprovals.id, paiPairedPending.approvalId),
            ),
          );
        assert.equal(paiApprovalRow?.requesterKind, "personal_ai");
        assert.equal(paiApprovalRow?.runId, pairedRunId);
        assert.equal(paiApprovalRow?.originKind, "schedule");
        assert.equal(paiApprovalRow?.originRefId, pairedRunId);
        assert.equal(
          paiApprovalRow?.policyDecision?.requesterScheduleId,
          pairedSchedId,
        );
        assert.equal(
          paiApprovalRow?.policyDecision?.matchedGrantId,
          null,
          "personal_ai must never match schedule Trust Grants",
        );

        // Backdated scheduledForAt (now - 72h) clamps to effectiveNow and collides with current delivery window.
        // First reservation is submitted well outside the 3h submission window (now - 10h) but scheduled at now + 30m,
        // proving the scheduledForAt clamping check itself blocks the backdated second request.
        const dailyCapGrant = makeGrant({
          id: "grant-clamp-backdate",
          mode: "auto",
          actor: { kind: "agent", agentId: rAgentId },
          budget: { maxExecutionsPerWindow: 1, windowHours: 3 },
        });
        await hRev.runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              schemaVersion: 2,
              humanConfirmationForAiSends: true,
              fourEyesApproval: false,
              extraChecks: [],
              trustGrants: [dailyCapGrant],
            },
            expectedRevision: 4,
          },
          ownerRev,
          randomUUID(),
        );
        const rAgentPrincipal: Principal = {
          organizationId: orgIdRev,
          actor: { kind: "agent", id: rAgentId },
          permissions: ["p2mod:write"],
        };
        const todayOk = (await hRev.runtime.execute(
          "p2mod.campaignSend",
          {
            campaignId: "today-1",
            subject: "Today",
            scheduledForAt: new Date(Date.now() + 30 * 60_000).toISOString(),
          },
          rAgentPrincipal,
          randomUUID(),
        )) as { sent?: boolean };
        assert.equal(todayOk.sent, true);
        const outsideSubmissionWindow = new Date(Date.now() - 10 * 3_600_000);
        await db
          .update(workspaceGrantReservations)
          .set({
            createdAt: outsideSubmissionWindow,
            windowStartAt: new Date(outsideSubmissionWindow.getTime() - 3 * 3_600_000),
            windowEndAt: outsideSubmissionWindow,
          })
          .where(
            and(
              eq(workspaceGrantReservations.organizationId, orgIdRev),
              eq(workspaceGrantReservations.grantId, dailyCapGrant.id),
            ),
          );
        const backdatedBlocked = PendingApprovalOutcome.parse(
          await hRev.runtime.execute(
            "p2mod.campaignSend",
            {
              campaignId: "backdated-bypass",
              subject: "Past Attempt",
              scheduledForAt: new Date(Date.now() - 72 * 3_600_000).toISOString(),
            },
            rAgentPrincipal,
            randomUUID(),
          ),
        );
        const backdatedView = WorkspaceApproval.parse(
          await hRev.runtime.execute(
            "workspace.approval.get",
            { id: backdatedBlocked.approvalId },
            ownerRev,
          ),
        );
        assert.equal(backdatedView.policyDecision?.matchedGrantId, null);
      } finally {
        await cleanupOrg(orgIdRev, []);
      }

      // Paired Desktop schedule identity is preserved across needsMe, approve, and ScheduleStandingPort checks
      // even when no agents_runs lineage row exists.
      const orgIdPaired = randomUUID();
      const pairedOwnerId = await seedUser(orgIdPaired, "owner", "paired-owner");
      createdUsers.push(pairedOwnerId);
      const pairedEditorId = await seedUser(orgIdPaired, "editor", "paired-editor");
      createdUsers.push(pairedEditorId);
      const trueScheduleId = randomUUID();
      const pairedScheduleRunId = randomUUID();
      const pairedScheduleHash = "hash-paired-desktop-0123456789abcdef";
      const pairedScheduleLease = "lease-paired-desktop-secret";
      const standingCalls: string[] = [];
      try {
        const pairedTokId = randomUUID();
        await db.insert(personalMcpTokens).values({
          organizationId: orgIdPaired,
          id: pairedTokId,
          userId: pairedOwnerId,
          name: "Paired Desktop Token",
          secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
        });
        const hPaired = createHarness({
          // Intentionally omit scheduleLineage (simulating paired Desktop runs with no agents_runs row).
          scheduleStanding: {
            ok: true,
            responsibleMemberId: pairedOwnerId,
            scheduleDefinitionHash: pairedScheduleHash,
            onStanding(req) {
              standingCalls.push(req.scheduleId);
            },
            async lookupScheduledRunLineage(req) {
              if (req.scheduleRunId !== pairedScheduleRunId) return null;
              return {
                scheduleId: trueScheduleId,
                scheduleRunId: pairedScheduleRunId,
                scheduleDefinitionHash: pairedScheduleHash,
                responsibleMemberId: pairedOwnerId,
              };
            },
            async verifyPairedLease(req) {
              if (
                req.scheduleRunId === pairedScheduleRunId &&
                req.leaseToken === pairedScheduleLease
              ) {
                return {
                  ok: true,
                  scheduleId: trueScheduleId,
                  scheduleDefinitionHash: pairedScheduleHash,
                };
              }
              return { ok: false };
            },
          },
        });
        const pairedOwnerPrincipal: Principal = {
          organizationId: orgIdPaired,
          actor: { kind: "user", id: pairedOwnerId },
          permissions: [
            "configuration:publish",
            APPROVAL_READ,
            APPROVAL_MANAGE,
            "p2mod:write",
          ],
        };
        const pairedEditorPrincipal: Principal = {
          organizationId: orgIdPaired,
          actor: { kind: "user", id: pairedEditorId },
          permissions: [APPROVAL_READ, APPROVAL_MANAGE, "p2mod:write"],
        };
        const pairedDesktopPrincipal: Principal = {
          organizationId: orgIdPaired,
          actor: {
            kind: "user",
            id: pairedOwnerId,
            personalAi: {
              tokenId: pairedTokId,
              name: "Paired Desktop Token",
              authMethod: "token",
            },
          },
          permissions: ["p2mod:write"],
        };
        const pairedPending = PendingApprovalOutcome.parse(
          await hPaired.runtime.execute(
            "p2mod.campaignSend",
            { campaignId: "paired-recheck-1", subject: "Paired Schedule Check" },
            pairedDesktopPrincipal,
            randomUUID(),
            {
              pairedScheduleLease: {
                scheduleRunId: pairedScheduleRunId,
                leaseToken: pairedScheduleLease,
              },
            },
          ),
        );

        // Publish a block Extra Check targeting the true scheduleId (NOT scheduleRunId).
        await hPaired.runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              schemaVersion: 2,
              humanConfirmationForAiSends: true,
              fourEyesApproval: false,
              extraChecks: [
                {
                  id: "ec-block-paired-schedule",
                  enabled: true,
                  name: "Block paired schedule",
                  effect: "block",
                  actors: { scheduleIds: [trueScheduleId] },
                },
              ],
              trustGrants: [],
            },
            expectedRevision: null,
          },
          pairedOwnerPrincipal,
          randomUUID(),
        );

        const needsMeBlocked = WorkspaceApprovalPage.parse(
          await hPaired.runtime.execute(
            "workspace.approval.list",
            { needsMe: true, limit: 20 },
            pairedEditorPrincipal,
          ),
        );
        assert.equal(
          needsMeBlocked.rows.some((item) => item.id === pairedPending.approvalId),
          false,
          "needsMe must filter out paired schedule approvals matched by a scheduleId block rule",
        );
        await expectActionError(
          () =>
            hPaired.runtime.execute(
              "workspace.approval.approve",
              { id: pairedPending.approvalId },
              pairedEditorPrincipal,
              randomUUID(),
            ),
          "CONFLICT",
        );

        // Replace block with Four-Eyes enabled: ScheduleStandingPort.standing must receive trueScheduleId (never scheduleRunId),
        // and the responsible owner cannot self-approve.
        await hPaired.runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              schemaVersion: 2,
              humanConfirmationForAiSends: true,
              fourEyesApproval: true,
              extraChecks: [],
              trustGrants: [],
            },
            expectedRevision: 1,
          },
          pairedOwnerPrincipal,
          randomUUID(),
        );
        await expectActionError(
          () =>
            hPaired.runtime.execute(
              "workspace.approval.approve",
              { id: pairedPending.approvalId },
              pairedOwnerPrincipal,
              randomUUID(),
            ),
          "FORBIDDEN",
        );
        assert.ok(
          standingCalls.includes(trueScheduleId),
          "ScheduleStandingPort.standing must be called with true scheduleId",
        );
        assert.equal(
          standingCalls.includes(pairedScheduleRunId),
          false,
          "ScheduleStandingPort.standing must never receive scheduleRunId",
        );

        const approvedByEditor = WorkspaceApproval.parse(
          await hPaired.runtime.execute(
            "workspace.approval.approve",
            { id: pairedPending.approvalId },
            pairedEditorPrincipal,
            randomUUID(),
          ),
        );
        assert.equal(approvedByEditor.status, "approved");
      } finally {
        await cleanupOrg(orgIdPaired, []);
      }

      // Schedule definition edit during pending_veto window escalates instead of masking hash mismatch.
      const orgIdSchedEdit = randomUUID();
      const editOwnerId = await seedUser(orgIdSchedEdit, "owner", "sched-edit");
      createdUsers.push(editOwnerId);
      const editScheduleId = randomUUID();
      const editScheduleRunId = randomUUID();
      const editLease = "lease-sched-edit-secret";
      let liveSchedHash = "hash_v1_0123456789abcdef";
      try {
        const editTokId = randomUUID();
        await db.insert(personalMcpTokens).values({
          organizationId: orgIdSchedEdit,
          id: editTokId,
          userId: editOwnerId,
          name: "Paired Edit Token",
          secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
        });
        const hSchedEdit = createHarness({
          scheduleStanding: {
            ok: true,
            responsibleMemberId: editOwnerId,
            getScheduleDefinitionHash: () => liveSchedHash,
            checkExpectedDefinitionHash: true,
            async lookupScheduledRunLineage(req) {
              if (req.scheduleRunId !== editScheduleRunId) return null;
              return {
                scheduleId: editScheduleId,
                scheduleRunId: editScheduleRunId,
                scheduleDefinitionHash: liveSchedHash,
                responsibleMemberId: editOwnerId,
              };
            },
            async verifyPairedLease(req) {
              if (
                req.scheduleRunId === editScheduleRunId &&
                req.leaseToken === editLease
              ) {
                return {
                  ok: true,
                  scheduleId: editScheduleId,
                  scheduleDefinitionHash: liveSchedHash,
                };
              }
              return { ok: false };
            },
          },
        });
        const editOwnerPrincipal: Principal = {
          organizationId: orgIdSchedEdit,
          actor: { kind: "user", id: editOwnerId },
          permissions: [
            "configuration:publish",
            APPROVAL_READ,
            APPROVAL_MANAGE,
            "p2mod:write",
          ],
        };
        await hSchedEdit.runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              schemaVersion: 2,
              humanConfirmationForAiSends: true,
              fourEyesApproval: false,
              extraChecks: [],
              trustGrants: [
                makeGrant({
                  id: "grant-pai-veto-sched-edit",
                  mode: "veto_window",
                  vetoWindowMinutes: 10,
                  actor: { kind: "personal_ai", tokenId: editTokId },
                  budget: { maxExecutionsPerWindow: 5, windowHours: 24 },
                }),
              ],
            },
            expectedRevision: null,
          },
          editOwnerPrincipal,
          randomUUID(),
        );
        const editPending = PendingApprovalOutcome.parse(
          await hSchedEdit.runtime.execute(
            "p2mod.campaignSend",
            { campaignId: "sched-edit-1", subject: "Edit Mid-Veto" },
            {
              organizationId: orgIdSchedEdit,
              actor: {
                kind: "user",
                id: editOwnerId,
                personalAi: {
                  tokenId: editTokId,
                  name: "Paired Edit Token",
                  authMethod: "token",
                },
              },
              permissions: ["p2mod:write"],
            },
            randomUUID(),
            {
              pairedScheduleLease: {
                scheduleRunId: editScheduleRunId,
                leaseToken: editLease,
              },
            },
          ),
        );
        const beforeEditView = WorkspaceApproval.parse(
          await hSchedEdit.runtime.execute(
            "workspace.approval.get",
            { id: editPending.approvalId },
            editOwnerPrincipal,
          ),
        );
        assert.equal(beforeEditView.status, "pending_veto");
        assert.equal(
          beforeEditView.policyDecision?.requesterScheduleDefinitionHash,
          "hash_v1_0123456789abcdef",
        );

        await seedConfirmedVetoDelivery(
          orgIdSchedEdit,
          editPending.approvalId,
          1,
          "sent",
          new Date(Date.now() - 25 * 60_000),
        );
        await db
          .update(workspaceApprovals)
          .set({
            requestedAt: new Date(Date.now() - 26 * 60_000),
            vetoExpiresAt: new Date(Date.now() - 5_000),
          })
          .where(
            and(
              eq(workspaceApprovals.organizationId, orgIdSchedEdit),
              eq(workspaceApprovals.id, editPending.approvalId),
            ),
          );

        // Mutate the schedule definition hash before sweep runs.
        liveSchedHash = "hash_v2_fedcba9876543210";

        const sweepEdited = (await hSchedEdit.runtime.execute(
          "workspace.approval.expireSweep",
          { limit: 10 },
          {
            organizationId: orgIdSchedEdit,
            actor: { kind: "service", id: "workspace:approval-lifecycle" },
            permissions: [APPROVAL_MANAGE],
          },
          randomUUID(),
        )) as { vetoExecutedCount?: number; vetoEscalatedCount?: number };
        assert.equal(sweepEdited.vetoExecutedCount, 0);
        assert.equal(sweepEdited.vetoEscalatedCount, 1);

        const afterEditView = WorkspaceApproval.parse(
          await hSchedEdit.runtime.execute(
            "workspace.approval.get",
            { id: editPending.approvalId },
            editOwnerPrincipal,
          ),
        );
        assert.equal(afterEditView.status, "pending");
      } finally {
        await cleanupOrg(orgIdSchedEdit, []);
      }

      // Final post-lock finalDbNow check before consumeGrantReservationInTx catches lock-wait drift past 15m.
      const orgIdDrift = randomUUID();
      const ownerDriftId = await seedUser(orgIdDrift, "owner", "drift");
      createdUsers.push(ownerDriftId);
      try {
        const hDrift = createHarness({
          onApprovalPolicyFacts: async ({ campaignId }) => {
            if (campaignId === "final-drift") {
              await new Promise((r) => setTimeout(r, 120));
            }
          },
        });
        const ownerDrift: Principal = {
          organizationId: orgIdDrift,
          actor: { kind: "user", id: ownerDriftId },
          permissions: [
            "configuration:publish",
            APPROVAL_READ,
            APPROVAL_MANAGE,
            "agent:manage",
            "p2mod:write",
          ],
        };
        const dAgentId = `agent:drift-${randomUUID().slice(0, 6)}`;
        await hDrift.runtime.execute(
          "workspace.agent.register",
          {
            agentId: dAgentId,
            name: "Drift Agent",
            description: "Post-lock finalDbNow check",
            responsibleUserId: ownerDriftId,
            autonomyPolicy: {
              ...DEFAULT_AGENT_AUTONOMY_POLICY,
              external_effect: "auto",
            },
          },
          ownerDrift,
          randomUUID(),
        );
        await hDrift.runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              schemaVersion: 2,
              humanConfirmationForAiSends: true,
              fourEyesApproval: false,
              extraChecks: [],
              trustGrants: [
                makeGrant({
                  id: "grant-drift-veto",
                  mode: "veto_window",
                  vetoWindowMinutes: 10,
                  actor: { kind: "agent", agentId: dAgentId },
                  budget: { maxExecutionsPerWindow: 5, windowHours: 24 },
                }),
              ],
            },
            expectedRevision: null,
          },
          ownerDrift,
          randomUUID(),
        );
        const driftPending = PendingApprovalOutcome.parse(
          await hDrift.runtime.execute(
            "p2mod.campaignSend",
            { campaignId: "final-drift", subject: "Lock Wait Drift" },
            {
              organizationId: orgIdDrift,
              actor: { kind: "agent", id: dAgentId },
              permissions: ["p2mod:write"],
            },
            randomUUID(),
          ),
        );
        await seedConfirmedVetoDelivery(
          orgIdDrift,
          driftPending.approvalId,
          1,
          "sent",
          new Date(Date.now() - 25 * 60_000),
        );
        await db
          .update(workspaceApprovals)
          .set({
            requestedAt: new Date(Date.now() - 26 * 60_000),
            // Just under 15m late at start of sp, then crosses 15m during 120ms facts delay.
            vetoExpiresAt: new Date(Date.now() - (15 * 60_000 - 40)),
          })
          .where(
            and(
              eq(workspaceApprovals.organizationId, orgIdDrift),
              eq(workspaceApprovals.id, driftPending.approvalId),
            ),
          );
        const sweepDrift = (await hDrift.runtime.execute(
          "workspace.approval.expireSweep",
          { limit: 10 },
          {
            organizationId: orgIdDrift,
            actor: { kind: "service", id: "workspace:approval-lifecycle" },
            permissions: [APPROVAL_MANAGE],
          },
          randomUUID(),
        )) as { vetoExecutedCount?: number; vetoEscalatedCount?: number };
        assert.equal(sweepDrift.vetoExecutedCount, 0);
        assert.equal(sweepDrift.vetoEscalatedCount, 1);
        const driftView = WorkspaceApproval.parse(
          await hDrift.runtime.execute(
            "workspace.approval.get",
            { id: driftPending.approvalId },
            ownerDrift,
          ),
        );
        assert.equal(driftView.status, "pending");
      } finally {
        await cleanupOrg(orgIdDrift, []);
      }
    } finally {
      await cleanupOrg(orgId, createdUsers);
    }
  },
);
