import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { and, eq, sql } from "drizzle-orm";
import { z } from "zod";
import {
  ApprovalPolicyCatalogResult,
  ApprovalPolicyConfigurationV2,
  ApprovalPolicyHistoryPage,
  ApprovalPolicyState,
  AutomationApprovalPort,
  BatchApproveWorkspaceApprovalsResult,
  BatchRejectWorkspaceApprovalsResult,
  ConfigurationRevision,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  DEFAULT_APPROVAL_POLICY_V2,
  EmailConnectionAgentMailPort,
  EmergencyPauseState,
  ExternalToolPort,
  NotificationDeliveryPort,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  RequestApprovalCheckpointResult,
  SimulateApprovalPolicyResult,
  WorkspaceApproval,
  WorkspaceApprovalPage,
  WorkspaceApprovalPendingCount,
  type EmailConnectionProvider,
  type ExternalToolDescriptor,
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
  agentCallableActions,
  createDb,
  migrateCore,
  type Db,
  type Principal,
  type ServerPlugin,
} from "../index.ts";
import { setMembership } from "../auth/admin.ts";
import type { RolePermissions } from "../auth/index.ts";
import { user } from "../auth/schema.ts";
import { configurationRevisions } from "../configuration/schema.ts";
import { actionReceipts } from "../db/records.ts";
import {
  formatDateTime,
  formatPendingApprovalNotice,
  isPendingApprovalOutcome,
  parsePendingApprovalOutcome,
} from "../plugins/web.ts";
import { APPROVAL_POLICY_KEY } from "./approval-policy.ts";
import {
  workspaceApprovalRuntimeState,
  workspaceApprovals,
  workspaceGrantState,
} from "./approval-schema.ts";
import {
  APPROVAL_CHECKPOINT,
  APPROVAL_MANAGE,
  APPROVAL_READ,
} from "./approvals.ts";
import { canonical } from "../actions/runtime.ts";
import { personalMcpTokens } from "./personal-token-schema.ts";
import { personalTokenHash } from "./personal-tokens.ts";
import { createWorkspacePlugin, workspacePlugin } from "./plugin.ts";

test("@owneverything/core/web pending-outcome helpers parse, format autoRunsAt, and reject non-pending payloads", () => {
  const approvalId = randomUUID();
  const plainOutcome = {
    status: "pending_approval" as const,
    approvalId,
  };
  assert.equal(isPendingApprovalOutcome(plainOutcome), true);
  assert.equal(isPendingApprovalOutcome(null), false);
  assert.equal(isPendingApprovalOutcome({ status: "ok" }), false);
  assert.equal(
    isPendingApprovalOutcome({ status: "pending_approval", approvalId: "bad" }),
    false,
  );

  const plainDescriptor = parsePendingApprovalOutcome(plainOutcome);
  assert.ok(plainDescriptor);
  assert.equal(plainDescriptor.status, "pending_approval");
  assert.equal(plainDescriptor.approvalId, approvalId);
  assert.equal(plainDescriptor.approvalUrl, `/approvals?id=${approvalId}`);
  assert.equal(plainDescriptor.autoRunsAt, undefined);
  assert.match(plainDescriptor.message, /Submitted for approval/);
  assert.equal(
    formatPendingApprovalNotice(plainDescriptor),
    `${plainDescriptor.message} Review in Approvals: /approvals?id=${approvalId}`,
  );

  const autoRunsAt = "2026-12-19T15:30:00.000Z";
  const vetoOutcome = {
    status: "pending_approval" as const,
    approvalId,
    autoRunsAt,
  };
  assert.equal(isPendingApprovalOutcome(vetoOutcome), true);
  const vetoDescriptor = parsePendingApprovalOutcome(vetoOutcome);
  assert.ok(vetoDescriptor);
  assert.equal(vetoDescriptor.approvalUrl, `/approvals?id=${approvalId}`);
  assert.equal(vetoDescriptor.autoRunsAt, autoRunsAt);
  assert.ok(vetoDescriptor.message.includes(formatDateTime(autoRunsAt)));
  assert.match(vetoDescriptor.message, /unless vetoed/);
  assert.equal(
    formatPendingApprovalNotice(vetoDescriptor),
    `${vetoDescriptor.message} Review in Approvals: /approvals?id=${approvalId}`,
  );
  assert.equal(parsePendingApprovalOutcome({ status: "approved" }), null);
});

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

async function seedMember(
  organizationId: string,
  role: "owner" | "editor" | "viewer",
  permissions: readonly string[],
  name = `${role}-${randomUUID().slice(0, 6)}`,
): Promise<Principal> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(user).values({
    id,
    name,
    email: `${id}@example.test`,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(db, organizationId, id, role);
  return {
    organizationId,
    actor: { kind: "user", id },
    permissions: [...permissions],
  };
}

async function expectActionError(
  fn: () => Promise<unknown>,
  code: ActionError["code"],
): Promise<ActionError> {
  let caught: unknown;
  try {
    await fn();
  } catch (err) {
    caught = err;
  }
  assert.ok(
    caught instanceof ActionError,
    `Expected ActionError(${code}), got ${String(caught)}`,
  );
  assert.equal(caught.code, code);
  return caught;
}

function buildPhase1Platform(options: {
  externalTools?: ExternalToolDescriptor[];
  approverRoles?: readonly ("owner" | "editor")[];
} = {}) {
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
      name: "p1mod",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["p1mod:write", "p1mod:admin"],
      publishes: [],
      subscribes: [],
      actions: ["p1mod.extSend", "p1mod.ownerOnlyExt"],
      provides: [
        ...(options.externalTools ? [ExternalToolPort.key] : []),
        ...(options.approverRoles ? [NotificationDeliveryPort.key] : []),
      ],
    },
    install({ actions: reg, ports: portReg }) {
      if (options.externalTools) {
        const tools = options.externalTools;
        portReg.provide("p1mod", ExternalToolPort, {
          listEnabledTools: async () => tools,
          findTool: async (_db, _org, slug, name) =>
            tools.find((t) => t.appSlug === slug && t.toolName === name) ?? null,
          executeReadTool: async () => ({ ok: true, result: {} }),
          enqueueWriteExecutionInTx: async (ctx, input) => {
            const tool = tools.find(
              (t) => t.appSlug === input.appSlug && t.toolName === input.toolName,
            )!;
            return {
              id: randomUUID(),
              organizationId: ctx.organizationId,
              appId: tool.appId,
              appSlug: input.appSlug,
              toolName: input.toolName,
              canonicalName: tool.canonicalName,
              source: tool.source,
              status: "queued",
              approvalId: input.approvalId ?? null,
              idempotencyKey: input.idempotencyKey,
              attempts: 0,
              result: null,
              error: null,
              externalLinkId: null,
              startedAt: null,
              completedAt: null,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            };
          },
          getExecutionStatus: async () => null,
          listDynamicAutomationEvents: async () => [],
        });
      }
      if (options.approverRoles) {
        const approverRoles = options.approverRoles;
        portReg.provide("p1mod", NotificationDeliveryPort, {
          provider: "slack",
          approverRoles,
          deliver: async () => ({ status: "sent", messageId: randomUUID() }),
        });
      }

      reg.register("p1mod", {
        name: "p1mod.extSend",
        description: "Send external communication",
        permission: "p1mod:write",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        governanceCategories: ["external_send", "money_movement"],
        editableApprovalFields: ["subject", "body"],
        agentInvocable: true,
        personalAiCallable: true,
        automationCallable: true,
        input: z.strictObject({
          to: z.string().min(1),
          subject: z.string().min(1),
          body: z.string().min(1),
        }),
        output: z.strictObject({ ok: z.literal(true) }),
        handler: async () => ({ ok: true as const }),
      });

      reg.register("p1mod", {
        name: "p1mod.ownerOnlyExt",
        description: "Owner-only external action",
        permission: "p1mod:write",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        governanceCategories: ["external_send"],
        agentInvocable: true,
        personalAiCallable: true,
        input: z.strictObject({ target: z.string().min(1) }),
        output: z.strictObject({ ok: z.literal(true) }),
        handler: async () => ({ ok: true as const }),
      });
    },
  };

  for (const plugin of [workspacePlugin, testMod]) {
    plugins.register(plugin.manifest);
    plugin.install({
      configurations,
      actions,
      attributes,
      bus,
      execute: runtime.execute.bind(runtime),
      ports,
      workers,
    });
  }

  return { actions, bus, ports, runtime, workers };
}

test(
  "Phase 1 policy.{history,revert,simulate,catalog} & emergencyPause.set enforce RBAC, preserve pause/grant state on revert, upgrade V1->V2, and return accurate catalog",
  { skip },
  async () => {
    const orgId = `p1-policy-${randomUUID()}`;
    const extToolAppId = randomUUID();
    const installedTool: ExternalToolDescriptor = {
      appId: extToolAppId,
      appSlug: "stripe-ext",
      appName: "Stripe External",
      toolName: "create_payout",
      canonicalName: "ext.stripe-ext.create_payout",
      mcpName: "ext_stripe_ext_create_payout",
      description: "Create payout",
      source: "mcp",
      riskTier: "external_effect",
      defaultApproval: "always_approve",
      inputSchema: { type: "object" },
      pinnedHash: "sha256:pinned-tool-hash",
      requiresReconfirmation: false,
    };
    const { bus, runtime } = buildPhase1Platform({
      externalTools: [installedTool],
      approverRoles: ["owner", "editor"],
    });

    try {
      const fullPerms = [
        APPROVAL_READ,
        APPROVAL_MANAGE,
        "configuration:publish",
        "agent:manage",
        "p1mod:write",
      ];
      const owner1 = await seedMember(orgId, "owner", fullPerms);
      const owner2 = await seedMember(orgId, "owner", fullPerms);
      const editor1 = await seedMember(orgId, "editor", fullPerms);
      const editor2 = await seedMember(orgId, "editor", fullPerms);
      const viewer = await seedMember(orgId, "viewer", fullPerms);

      const tokenId = randomUUID();
      await db.insert(personalMcpTokens).values({
        organizationId: orgId,
        id: tokenId,
        userId: owner1.actor.id,
        name: "Owner PAI",
        authMethod: "token",
        secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
      });
      const personalAiP: Principal = {
        organizationId: orgId,
        actor: {
          kind: "user",
          id: owner1.actor.id,
          personalAi: { tokenId, name: "Owner PAI", authMethod: "token" },
        },
        permissions: fullPerms,
      };
      const automationP: Principal = {
        organizationId: orgId,
        actor: {
          kind: "user",
          id: owner1.actor.id,
          automation: { id: randomUUID(), revisionId: randomUUID() },
        },
        permissions: fullPerms,
      };
      const agentId = `agent:p1-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Phase 1 Agent",
          description: "Catalog & simulate test agent",
          responsibleUserId: owner1.actor.id,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            external_effect: "auto",
          },
        },
        owner1,
        randomUUID(),
      );
      const agentP: Principal = {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId },
        permissions: fullPerms,
      };

      // 1. RBAC on simulate, catalog & history: refuse personal_ai, agent, automation, and viewers.
      for (const denied of [personalAiP, agentP, automationP, viewer]) {
        await expectActionError(
          () =>
            runtime.execute(
              "workspace.approval.policy.simulate",
              { action: "p1mod.extSend", requesterKind: "agent", agentId },
              denied,
            ),
          "FORBIDDEN",
        );
        await expectActionError(
          () => runtime.execute("workspace.approval.policy.catalog", {}, denied),
          "FORBIDDEN",
        );
        await expectActionError(
          () =>
            runtime.execute(
              "workspace.approval.policy.history",
              { limit: 10 },
              denied,
            ),
          "FORBIDDEN",
        );
      }

      // Owners and editors succeed on simulate & catalog.
      const editorCatalog = ApprovalPolicyCatalogResult.parse(
        await runtime.execute("workspace.approval.policy.catalog", {}, editor1),
      );
      assert.deepEqual(editorCatalog.approverCounts, {
        owners: 2,
        eligibleEditors: 2,
      });
      const extSendMeta = editorCatalog.actions.find(
        (a) => a.name === "p1mod.extSend",
      );
      assert.ok(extSendMeta);
      assert.deepEqual(extSendMeta.governanceCategories, [
        "external_send",
        "money_movement",
      ]);
      assert.deepEqual(extSendMeta.editableApprovalFields, ["subject", "body"]);
      assert.equal(editorCatalog.installedExternalTools.length, 1);
      assert.equal(editorCatalog.installedExternalTools[0]?.appId, extToolAppId);
      assert.equal(
        editorCatalog.installedExternalTools[0]?.pinnedHash,
        "sha256:pinned-tool-hash",
      );
      assert.equal(editorCatalog.managedAgents.length, 1);
      assert.equal(editorCatalog.managedAgents[0]?.agentId, agentId);

      // 2. RBAC on revert & emergencyPause.set: refuse non-owners (editor, personal_ai, automation, agent, viewer).
      for (const nonOwner of [editor1, personalAiP, automationP, agentP, viewer]) {
        await expectActionError(
          () =>
            runtime.execute(
              "workspace.approval.policy.revert",
              { targetRevision: 1, expectedRevision: null },
              nonOwner,
              randomUUID(),
            ),
          "FORBIDDEN",
        );
        await expectActionError(
          () =>
            runtime.execute(
              "workspace.approval.emergencyPause.set",
              { paused: true },
              nonOwner,
              randomUUID(),
            ),
          "FORBIDDEN",
        );
      }

      // 3. Seed historical V1 policy revision (rev 1), publish V2 revision (rev 2),
      //    enable emergency pause + insert workspace_grant_state pause/breaker state,
      //    verify history pagination & revert (rev 1 -> rev 3 V2) NEVER clears runtime/grant state.
      await db.insert(configurationRevisions).values({
        id: randomUUID(),
        organizationId: orgId,
        key: APPROVAL_POLICY_KEY,
        revision: 1,
        schemaVersion: 1,
        content: {
          humanConfirmationForAiSends: false,
          fourEyesApproval: true,
        },
        actor: owner1.actor,
        receiptKey: `seed-v1:${randomUUID()}`,
      });

      const rev2 = ConfigurationRevision.parse(
        await runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: ApprovalPolicyConfigurationV2.parse({
              ...DEFAULT_APPROVAL_POLICY_V2,
              humanConfirmationForAiSends: true,
              fourEyesApproval: false,
              extraChecks: [
                {
                  id: "owner-only-send",
                  name: "Owner only external send",
                  enabled: true,
                  actions: ["p1mod.extSend"],
                  effect: "require_approval",
                  approverEligibility: "owner_only",
                  expiresAfterHours: 6,
                },
              ],
            }),
            expectedRevision: 1,
          },
          owner1,
          randomUUID(),
        ),
      );
      assert.equal(rev2.revision, 2);

      // Simulate before emergency pause: owner_only check makes eligibleApproversCount = 2 (owners only).
      const simBeforePause = SimulateApprovalPolicyResult.parse(
        await runtime.execute(
          "workspace.approval.policy.simulate",
          { action: "p1mod.extSend", requesterKind: "agent", agentId },
          editor2,
        ),
      );
      assert.equal(simBeforePause.decision.outcome, "require_approval");
      assert.equal(simBeforePause.decision.requiredApproverRole, "owner_only");
      assert.equal(simBeforePause.decision.expiresAfterHours, 6);
      assert.equal(simBeforePause.eligibleApproversCount, 2);
      assert.equal(simBeforePause.effectiveRole, "editor");

      // Paginated history newest-first.
      const histPage1 = ApprovalPolicyHistoryPage.parse(
        await runtime.execute(
          "workspace.approval.policy.history",
          { limit: 1 },
          editor1,
        ),
      );
      assert.equal(histPage1.revisions.length, 1);
      assert.equal(histPage1.revisions[0]?.revision, 2);
      assert.equal(histPage1.nextBefore, 2);

      const histPage2 = ApprovalPolicyHistoryPage.parse(
        await runtime.execute(
          "workspace.approval.policy.history",
          { limit: 1, before: histPage1.nextBefore! },
          editor1,
        ),
      );
      assert.equal(histPage2.revisions.length, 1);
      assert.equal(histPage2.revisions[0]?.revision, 1);
      assert.equal(histPage2.nextBefore, null);

      // Enable emergency pause and persist a paused/breaker-tripped grant state row.
      const pauseOn = EmergencyPauseState.parse(
        await runtime.execute(
          "workspace.approval.emergencyPause.set",
          { paused: true },
          owner1,
          randomUUID(),
        ),
      );
      assert.equal(pauseOn.paused, true);
      assert.ok(pauseOn.emergencyPausedAt);
      assert.equal(pauseOn.emergencyPausedBy, owner1.actor.id);

      const pausedGrantId = `grant-${randomUUID()}`;
      const grantPausedAt = new Date("2026-12-18T10:00:00.000Z");
      await db.insert(workspaceGrantState).values({
        organizationId: orgId,
        grantId: pausedGrantId,
        pausedAt: grantPausedAt,
        pauseReason: "Bounce threshold exceeded",
        autoPausedByBreaker: true,
        revocationGeneration: 4,
      });

      const simDuringPause = SimulateApprovalPolicyResult.parse(
        await runtime.execute(
          "workspace.approval.policy.simulate",
          { action: "p1mod.extSend", requesterKind: "agent", agentId },
          owner2,
        ),
      );
      assert.equal(simDuringPause.decision.outcome, "block");
      assert.equal(simDuringPause.decision.decidingLayer, "emergency_pause");
      assert.equal(simDuringPause.eligibleApproversCount, 0);
      assert.equal(simDuringPause.effectiveRole, "owner");

      // Revert to historical V1 revision 1 -> upgrades safely to V2 as revision 3.
      const reverted = ConfigurationRevision.parse(
        await runtime.execute(
          "workspace.approval.policy.revert",
          { targetRevision: 1, expectedRevision: 2 },
          owner2,
          randomUUID(),
        ),
      );
      assert.equal(reverted.revision, 3);
      assert.equal(reverted.schemaVersion, 2);
      assert.deepEqual(reverted.content, {
        schemaVersion: 2,
        humanConfirmationForAiSends: false,
        fourEyesApproval: true,
        extraChecks: [],
        trustGrants: [],
      });

      const policyAfterRevert = ApprovalPolicyState.parse(
        await runtime.execute("workspace.approval.policy.get", {}, owner1),
      );
      assert.equal(policyAfterRevert.revision, 3);
      assert.equal(policyAfterRevert.content.fourEyesApproval, true);
      assert.equal(policyAfterRevert.content.humanConfirmationForAiSends, false);
      assert.equal(policyAfterRevert.emergencyPause?.paused, true);
      assert.equal(
        policyAfterRevert.emergencyPause?.emergencyPausedAt,
        pauseOn.emergencyPausedAt,
      );

      // Direct DB verification: runtime emergency pause and grant breaker state are untouched.
      const [runtimeRow] = await db
        .select()
        .from(workspaceApprovalRuntimeState)
        .where(eq(workspaceApprovalRuntimeState.organizationId, orgId));
      assert.ok(runtimeRow?.emergencyPausedAt);
      assert.equal(runtimeRow.emergencyPausedBy, owner1.actor.id);

      const [grantRow] = await db
        .select()
        .from(workspaceGrantState)
        .where(
          and(
            eq(workspaceGrantState.organizationId, orgId),
            eq(workspaceGrantState.grantId, pausedGrantId),
          ),
        );
      assert.equal(
        grantRow?.pausedAt?.toISOString(),
        grantPausedAt.toISOString(),
      );
      assert.equal(grantRow?.pauseReason, "Bounce threshold exceeded");
      assert.equal(grantRow?.autoPausedByBreaker, true);
      assert.equal(grantRow?.revocationGeneration, 4);

      const pauseOff = EmergencyPauseState.parse(
        await runtime.execute(
          "workspace.approval.emergencyPause.set",
          { paused: false },
          owner1,
          randomUUID(),
        ),
      );
      assert.equal(pauseOff.paused, false);
      assert.equal(pauseOff.emergencyPausedAt, null);
      assert.equal(pauseOff.emergencyPausedBy, null);
    } finally {
      await bus.stop();
    }
  },
);

test(
  "Phase 1 idle-safe approval-lifecycle worker & workspace.approval.expireSweep transition due pending rows, emit resolved(expired), and refuse approve/reject/edit with CONFLICT",
  { skip },
  async () => {
    const orgId = `p1-expiry-${randomUUID()}`;
    const { bus, ports, runtime, workers } = buildPhase1Platform();
    const resolvedEvents: Array<{
      approvalId: string;
      status: string;
      resolution?: string;
    }> = [];
    bus.subscribe("workspace.approval.resolved", async (event) => {
      resolvedEvents.push(
        event.payload as {
          approvalId: string;
          status: string;
          resolution?: string;
        },
      );
    });

    try {
      const perms = [
        APPROVAL_READ,
        APPROVAL_MANAGE,
        "configuration:publish",
        "agent:manage",
        "p1mod:write",
      ];
      const owner = await seedMember(orgId, "owner", perms);
      const agentId = `agent:ttl-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "TTL Agent",
          description: "Creates timed approvals",
          responsibleUserId: owner.actor.id,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        owner,
        randomUUID(),
      );
      const agentP: Principal = {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId },
        permissions: ["p1mod:write"],
      };

      const lifecycleLoop = workers
        .list()
        .find((loop) => loop.id === "approval-lifecycle");
      assert.ok(lifecycleLoop);

      // 1. Zero timed pending rows -> nextWakeAt returns null (idle-safe).
      assert.equal(
        await lifecycleLoop.nextWakeAt!({ db, organizationId: orgId, ports }),
        null,
      );

      // Untimed pending row (expiresAt = null) still keeps nextWakeAt null.
      const untimedPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p1mod.extSend",
          { to: "untimed@example.test", subject: "Untimed", body: "Body" },
          agentP,
          randomUUID(),
        ),
      );
      assert.equal(
        await lifecycleLoop.nextWakeAt!({ db, organizationId: orgId, ports }),
        null,
      );

      // 2. Publish ExtraCheck with expiresAfterHours=2 -> new approvals persist expiresAt
      //    and nextWakeAt returns earliest expiresAt + 5ms.
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            extraChecks: [
              {
                id: "ttl-2h",
                name: "Two-hour TTL",
                enabled: true,
                actions: ["p1mod.extSend"],
                effect: "require_approval",
                expiresAfterHours: 2,
              },
            ],
          }),
          expectedRevision: null,
        },
        owner,
        randomUUID(),
      );

      const duePending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p1mod.extSend",
          { to: "due@example.test", subject: "Due", body: "Body" },
          agentP,
          randomUUID(),
        ),
      );
      const futurePending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p1mod.extSend",
          { to: "future@example.test", subject: "Future", body: "Body" },
          agentP,
          randomUUID(),
        ),
      );

      const dueView = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: duePending.approvalId },
          owner,
        ),
      );
      assert.ok(dueView.expiresAt);
      const wakeAt = await lifecycleLoop.nextWakeAt!({
        db,
        organizationId: orgId,
        ports,
      });
      assert.ok(wakeAt instanceof Date);
      assert.equal(wakeAt.getTime(), Date.parse(dueView.expiresAt) + 5);

      // Backdate only duePending so it is overdue; leave futurePending in the future.
      await db.execute(
        sql`update "workspace_approvals" set "expires_at" = clock_timestamp() - interval '5 minutes' where "organization_id" = ${orgId} and "id" = ${duePending.approvalId}`,
      );

      // Overdue pending rows are rejected BEFORE sweep by reject, batchReject, and batchApprove with CONFLICT.
      const rejectExpiredErr = await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.reject",
            { id: duePending.approvalId, expectedVersion: 1 },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );
      assert.match(rejectExpiredErr.message, /expired/);

      const batchRejectExpired = BatchRejectWorkspaceApprovalsResult.parse(
        await runtime.execute(
          "workspace.approval.batchReject",
          {
            ids: [duePending.approvalId],
            expectedVersions: { [duePending.approvalId]: 1 },
          },
          owner,
          randomUUID(),
        ),
      );
      assert.equal(batchRejectExpired.rejectedCount, 0);
      assert.equal(batchRejectExpired.failedCount, 1);
      assert.equal(batchRejectExpired.results[0]?.ok, false);
      if (batchRejectExpired.results[0] && !batchRejectExpired.results[0].ok) {
        assert.equal(batchRejectExpired.results[0].code, "CONFLICT");
        assert.match(batchRejectExpired.results[0].message, /expired/);
      }

      const batchApproveExpired = BatchApproveWorkspaceApprovalsResult.parse(
        await runtime.execute(
          "workspace.approval.batchApprove",
          {
            ids: [duePending.approvalId],
            expectedVersions: { [duePending.approvalId]: 1 },
          },
          owner,
          randomUUID(),
        ),
      );
      assert.equal(batchApproveExpired.approvedCount, 0);
      assert.equal(batchApproveExpired.failedCount, 1);
      assert.equal(batchApproveExpired.results[0]?.ok, false);
      if (batchApproveExpired.results[0] && !batchApproveExpired.results[0].ok) {
        assert.equal(batchApproveExpired.results[0].code, "CONFLICT");
        assert.match(batchApproveExpired.results[0].message, /expired/);
      }

      // Non-service callers are refused on expireSweep.
      for (const nonService of [owner, agentP]) {
        await expectActionError(
          () =>
            runtime.execute(
              "workspace.approval.expireSweep",
              { limit: 100 },
              nonService,
              randomUUID(),
            ),
          "FORBIDDEN",
        );
      }

      // Run sweep as internal service worker.
      const sweepResult = (await runtime.execute(
        "workspace.approval.expireSweep",
        { limit: 100 },
        {
          organizationId: orgId,
          actor: { kind: "service", id: "workspace:approval-lifecycle" },
          permissions: [APPROVAL_MANAGE],
        },
        randomUUID(),
      )) as { expiredCount: number };
      assert.equal(sweepResult.expiredCount, 1);

      await bus.drain();
      const expiredEvent = resolvedEvents.find(
        (e) => e.approvalId === duePending.approvalId,
      );
      assert.ok(expiredEvent);
      assert.equal(expiredEvent.status, "rejected");
      assert.equal(expiredEvent.resolution, "expired");

      const dueAfterSweep = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: duePending.approvalId },
          owner,
        ),
      );
      assert.equal(dueAfterSweep.status, "expired");
      assert.equal(dueAfterSweep.resolvedBy, "system:expiry");
      assert.ok(dueAfterSweep.resolvedAt);

      // Unexpired timed row and untimed row remain pending.
      for (const stillPendingId of [
        futurePending.approvalId,
        untimedPending.approvalId,
      ]) {
        const view = WorkspaceApproval.parse(
          await runtime.execute(
            "workspace.approval.get",
            { id: stillPendingId },
            owner,
          ),
        );
        assert.equal(view.status, "pending");
      }

      // approve, reject, and edit refuse "expired" rows with CONFLICT.
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: duePending.approvalId, expectedVersion: dueAfterSweep.version },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.reject",
            { id: duePending.approvalId, expectedVersion: dueAfterSweep.version },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.edit",
            {
              id: duePending.approvalId,
              expectedVersion: dueAfterSweep.version,
              input: {
                to: "due@example.test",
                subject: "Edited",
                body: "Body",
              },
            },
            owner,
            randomUUID(),
          ),
        "CONFLICT",
      );

      // runOnce skips expireSweep receipt writes when nothing is due, and writes one when an overdue row is swept.
      const sweepReceiptsBefore = await db
        .select({ key: actionReceipts.key })
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, orgId),
            eq(actionReceipts.action, "workspace.approval.expireSweep"),
          ),
        );
      assert.equal(sweepReceiptsBefore.length, 1);

      const abort = new AbortController();
      assert.equal(
        await lifecycleLoop.runOnce({
          db,
          runtime,
          ports,
          organizationId: orgId,
          signal: abort.signal,
        }),
        false,
      );

      const sweepReceiptsWhenIdle = await db
        .select({ key: actionReceipts.key })
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, orgId),
            eq(actionReceipts.action, "workspace.approval.expireSweep"),
          ),
        );
      assert.equal(sweepReceiptsWhenIdle.length, sweepReceiptsBefore.length);

      await db.execute(
        sql`update "workspace_approvals" set "expires_at" = clock_timestamp() - interval '1 minute' where "organization_id" = ${orgId} and "id" = ${futurePending.approvalId}`,
      );
      assert.equal(
        await lifecycleLoop.runOnce({
          db,
          runtime,
          ports,
          organizationId: orgId,
          signal: abort.signal,
        }),
        true,
      );
      const sweepReceiptsAfterDue = await db
        .select({ key: actionReceipts.key })
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, orgId),
            eq(actionReceipts.action, "workspace.approval.expireSweep"),
          ),
        );
      assert.equal(sweepReceiptsAfterDue.length, sweepReceiptsBefore.length + 1);
      assert.equal(
        await lifecycleLoop.nextWakeAt!({ db, organizationId: orgId, ports }),
        null,
      );
    } finally {
      await bus.stop();
    }
  },
);

test(
  "Phase 1 server-enforced needsMe filters ineligible owner_only, Four-Eyes self, and personal_ai self rows before pagination",
  { skip },
  async () => {
    const orgId = `p1-needsme-${randomUUID()}`;
    const { bus, runtime } = buildPhase1Platform();

    try {
      const perms = [
        APPROVAL_READ,
        APPROVAL_MANAGE,
        "configuration:publish",
        "p1mod:write",
      ];
      const owner1 = await seedMember(orgId, "owner", perms);
      const editor1 = await seedMember(orgId, "editor", perms);
      const editor2 = await seedMember(orgId, "editor", perms);

      const editor1TokenId = randomUUID();
      await db.insert(personalMcpTokens).values({
        organizationId: orgId,
        id: editor1TokenId,
        userId: editor1.actor.id,
        name: "Editor1 PAI",
        authMethod: "token",
        secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
      });
      const editor1Pai: Principal = {
        organizationId: orgId,
        actor: {
          kind: "user",
          id: editor1.actor.id,
          personalAi: {
            tokenId: editor1TokenId,
            name: "Editor1 PAI",
            authMethod: "token",
          },
        },
        permissions: perms,
      };

      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: true,
            extraChecks: [
              {
                id: "owner-only-check",
                name: "Owner only action",
                enabled: true,
                actions: ["p1mod.ownerOnlyExt"],
                effect: "require_approval",
                approverEligibility: "owner_only",
              },
            ],
          }),
          expectedRevision: null,
        },
        owner1,
        randomUUID(),
      );

      // 2 eligible rows for editor1 (older timestamps).
      const eligible1 = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p1mod.extSend",
          { to: "ok1@example.test", subject: "OK 1", body: "Body 1" },
          { ...owner1, forceApproval: true },
          randomUUID(),
        ),
      );
      const eligible2 = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p1mod.extSend",
          { to: "ok2@example.test", subject: "OK 2", body: "Body 2" },
          { ...editor2, forceApproval: true },
          randomUUID(),
        ),
      );

      // 3 ineligible rows for editor1 (newest timestamps, so post-limit filtering would return []).
      const ineligibleOwnerOnly = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p1mod.ownerOnlyExt",
          { target: "owner-only" },
          { ...owner1, forceApproval: true },
          randomUUID(),
        ),
      );
      const ineligibleFourEyesSelf = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p1mod.extSend",
          { to: "self@example.test", subject: "Self", body: "Body" },
          { ...editor1, forceApproval: true },
          randomUUID(),
        ),
      );
      const ineligiblePaiSelf = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p1mod.extSend",
          { to: "paiself@example.test", subject: "PAI Self", body: "Body" },
          editor1Pai,
          randomUUID(),
        ),
      );

      // Enforce deterministic newest-first ordering: 3 ineligible rows newest, 2 eligible oldest.
      const orderedIds = [
        eligible2.approvalId,
        eligible1.approvalId,
        ineligibleOwnerOnly.approvalId,
        ineligibleFourEyesSelf.approvalId,
        ineligiblePaiSelf.approvalId,
      ];
      const baseMs = Date.parse("2026-12-18T12:00:00.000Z");
      for (const [idx, approvalId] of orderedIds.entries()) {
        await db
          .update(workspaceApprovals)
          .set({ requestedAt: new Date(baseMs + idx * 1_000) })
          .where(
            and(
              eq(workspaceApprovals.organizationId, orgId),
              eq(workspaceApprovals.id, approvalId),
            ),
          );
      }

      const needsMeList = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 2 },
          editor1,
        ),
      );
      assert.deepEqual(
        needsMeList.rows.map((r) => r.id),
        [eligible1.approvalId, eligible2.approvalId],
      );
      assert.equal(needsMeList.nextAfter, null);

      const page1 = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 1 },
          editor1,
        ),
      );
      assert.deepEqual(
        page1.rows.map((r) => r.id),
        [eligible1.approvalId],
      );
      assert.ok(page1.nextAfter);

      const page2 = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 1, after: page1.nextAfter },
          editor1,
        ),
      );
      assert.deepEqual(
        page2.rows.map((r) => r.id),
        [eligible2.approvalId],
      );
      assert.equal(page2.nextAfter, null);

      const needsMeCount = WorkspaceApprovalPendingCount.parse(
        await runtime.execute(
          "workspace.approval.count",
          { needsMe: true },
          editor1,
        ),
      );
      assert.deepEqual(needsMeCount, { pending: 2, more: false });

      // Sanity check: owner1 sees 3 pending (eligible2 + ownerOnly + fourEyesSelf + paiSelf, excluding owner1's own).
      const ownerNeedsMeCount = WorkspaceApprovalPendingCount.parse(
        await runtime.execute(
          "workspace.approval.count",
          { needsMe: true },
          owner1,
        ),
      );
      assert.deepEqual(ownerNeedsMeCount, { pending: 3, more: false });
    } finally {
      await bus.stop();
    }
  },
);

test(
  "Phase 1 needsMe excludes rows when caller lacks approval:manage or required execution/checkpoint permission before pagination",
  { skip },
  async () => {
    const orgId = `p1-needsme-perms-${randomUUID()}`;
    const { bus, runtime } = buildPhase1Platform();

    try {
      const owner = await seedMember(orgId, "owner", [
        APPROVAL_READ,
        APPROVAL_MANAGE,
        APPROVAL_CHECKPOINT,
        "p1mod:write",
      ]);
      const editorReadOnly = await seedMember(orgId, "editor", [
        APPROVAL_READ,
        APPROVAL_CHECKPOINT,
        "p1mod:write",
      ]);
      const editorManageNoExec = await seedMember(orgId, "editor", [
        APPROVAL_READ,
        APPROVAL_MANAGE,
      ]);
      const editorManageWriteOnly = await seedMember(orgId, "editor", [
        APPROVAL_READ,
        APPROVAL_MANAGE,
        "p1mod:write",
      ]);
      const editorManageCheckpointOnly = await seedMember(orgId, "editor", [
        APPROVAL_READ,
        APPROVAL_MANAGE,
        APPROVAL_CHECKPOINT,
      ]);

      const extPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p1mod.extSend",
          { to: "perm@example.test", subject: "Perm", body: "Body" },
          { ...owner, forceApproval: true },
          randomUUID(),
        ),
      );
      const cpPending = RequestApprovalCheckpointResult.parse(
        await runtime.execute(
          "workspace.approval.requestCheckpoint",
          {
            checkpoint: {
              pipelineId: "perm-pipeline",
              stepIndex: 0,
              totalSteps: 2,
              stepTitle: "Step 1",
              commandPreview: "echo perm",
              workingDir: "/tmp",
              remainingSteps: [],
            },
          },
          owner,
          randomUUID(),
        ),
      );

      // Make the checkpoint newest so post-limit filtering would return [] for editorManageWriteOnly.
      const baseMs = Date.parse("2026-12-18T13:00:00.000Z");
      await db
        .update(workspaceApprovals)
        .set({ requestedAt: new Date(baseMs) })
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            eq(workspaceApprovals.id, extPending.approvalId),
          ),
        );
      await db
        .update(workspaceApprovals)
        .set({ requestedAt: new Date(baseMs + 1_000) })
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            eq(workspaceApprovals.id, cpPending.approvalId),
          ),
        );

      // Editor with approval:read only (no approval:manage) -> 0 items in list & count.
      assert.deepEqual(
        WorkspaceApprovalPage.parse(
          await runtime.execute(
            "workspace.approval.list",
            { needsMe: true, limit: 10 },
            editorReadOnly,
          ),
        ),
        { rows: [], nextAfter: null },
      );
      assert.deepEqual(
        WorkspaceApprovalPendingCount.parse(
          await runtime.execute(
            "workspace.approval.count",
            { needsMe: true },
            editorReadOnly,
          ),
        ),
        { pending: 0, more: false },
      );

      // Editor with approval:read + approval:manage but missing execution/checkpoint perms -> 0 items.
      assert.deepEqual(
        WorkspaceApprovalPage.parse(
          await runtime.execute(
            "workspace.approval.list",
            { needsMe: true, limit: 10 },
            editorManageNoExec,
          ),
        ),
        { rows: [], nextAfter: null },
      );
      assert.deepEqual(
        WorkspaceApprovalPendingCount.parse(
          await runtime.execute(
            "workspace.approval.count",
            { needsMe: true },
            editorManageNoExec,
          ),
        ),
        { pending: 0, more: false },
      );

      // Editor with p1mod:write (no approval:checkpoint) sees only extPending even with limit=1 and newest checkpoint.
      const writeOnlyList = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 1 },
          editorManageWriteOnly,
        ),
      );
      assert.deepEqual(
        writeOnlyList.rows.map((r) => r.id),
        [extPending.approvalId],
      );
      assert.equal(writeOnlyList.nextAfter, null);
      assert.deepEqual(
        WorkspaceApprovalPendingCount.parse(
          await runtime.execute(
            "workspace.approval.count",
            { needsMe: true },
            editorManageWriteOnly,
          ),
        ),
        { pending: 1, more: false },
      );

      // Editor with approval:checkpoint (no p1mod:write) sees only cpPending.
      const cpOnlyList = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 1 },
          editorManageCheckpointOnly,
        ),
      );
      assert.deepEqual(
        cpOnlyList.rows.map((r) => r.id),
        [cpPending.approvalId],
      );
      assert.equal(cpOnlyList.nextAfter, null);
      assert.deepEqual(
        WorkspaceApprovalPendingCount.parse(
          await runtime.execute(
            "workspace.approval.count",
            { needsMe: true },
            editorManageCheckpointOnly,
          ),
        ),
        { pending: 1, more: false },
      );
    } finally {
      await bus.stop();
    }
  },
);

test(
  "Phase 1 agentCallableActions and ActionRuntime exclude and reject agentInvocable: false read and mutation actions",
  { skip },
  async () => {
    const orgId = `p1-agent-invocable-${randomUUID()}`;
    const { actions, bus, runtime } = buildPhase1Platform();

    try {
      const callableNames = new Set(
        agentCallableActions(actions).map((a) => a.name),
      );
      for (const excluded of [
        "workspace.approval.policy.simulate",
        "workspace.approval.policy.catalog",
        "workspace.approval.policy.history",
        "workspace.approval.list",
        "workspace.approval.get",
        "workspace.approval.count",
        "workspace.approval.approve",
      ]) {
        assert.equal(
          callableNames.has(excluded),
          false,
          `${excluded} must be excluded from agentCallableActions`,
        );
      }

      const owner = await seedMember(orgId, "owner", [
        APPROVAL_READ,
        APPROVAL_MANAGE,
        "agent:manage",
      ]);
      const agentId = `agent:invocable-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Agent Invocable Guard",
          description: "Verifies ActionRuntime refuses agentInvocable: false",
          responsibleUserId: owner.actor.id,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        owner,
        randomUUID(),
      );
      const agentP: Principal = {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId, runId: "run-guard-1" },
        permissions: [APPROVAL_READ, APPROVAL_MANAGE],
      };

      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.policy.simulate",
            { action: "p1mod.extSend", requesterKind: "agent", agentId },
            agentP,
          ),
        "FORBIDDEN",
      );
      await expectActionError(
        () =>
          runtime.execute("workspace.approval.policy.catalog", {}, agentP),
        "FORBIDDEN",
      );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.policy.history",
            { limit: 10 },
            agentP,
          ),
        "FORBIDDEN",
      );
      await expectActionError(
        () => runtime.execute("workspace.approval.list", {}, agentP),
        "FORBIDDEN",
      );
    } finally {
      await bus.stop();
    }
  },
);

test(
  "Phase 1 repairs: customModuleId Extra Check, governanceCategories, fail-closed needsMe, countEligibleApproversInTx consistency + Four-Eyes simulate, resolved resolution field, email connection exclusion, and bindApprovalInput prepared",
  { skip },
  async () => {
    const orgId = `p1-repairs-${randomUUID()}`;
    const prevConnKey = process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
    process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] =
      randomBytes(32).toString("base64");

    const plugins = new PluginRegistry();
    const configurations = new ConfigurationRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const ports = new PortRegistry(plugins);
    const workers = new WorkerLoopRegistry(plugins);
    const runtime = new ActionRuntime(db, actions, bus, ports);

    const resolvedEvents: Array<{
      approvalId: string;
      status: string;
      resolution?: string;
    }> = [];
    bus.subscribe("workspace.approval.resolved", async (event) => {
      resolvedEvents.push(
        event.payload as {
          approvalId: string;
          status: string;
          resolution?: string;
        },
      );
    });

    const fakeEmailProvider: EmailConnectionProvider = {
      provider: "agentmail",
      discover: async () => ({
        ok: true,
        inboxes: {
          status: "ok",
          code: null,
          items: [
            {
              inboxId: "inbox_1",
              email: "team@example.test",
              displayName: "Team",
            },
          ],
          truncated: false,
        },
        domains: {
          status: "ok",
          code: null,
          items: [
            {
              domainId: "dom_1",
              domain: "example.test",
              status: "verified",
              missingRecords: 0,
            },
          ],
          truncated: false,
        },
      }),
      ensureWebhook: async () => ({
        ok: true,
        outcome: "created",
        webhookId: "wh_1",
        secret: `whsec_${randomBytes(16).toString("hex")}`,
        eventTypes: ["message.received"],
      }),
      removeWebhook: async () => ({ ok: true }),
    };

    const repairMod: ServerPlugin = {
      manifest: {
        name: "rep1mod",
        version: "0.5.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["rep1mod:write"],
        publishes: [],
        subscribes: [],
        actions: ["rep1mod.preparedWrite", "rep1mod.extSend"],
        provides: [EmailConnectionAgentMailPort.key],
      },
      install({ actions: reg, ports: portReg }) {
        portReg.provide("rep1mod", EmailConnectionAgentMailPort, fakeEmailProvider);
        reg.register("rep1mod", {
          name: "rep1mod.preparedWrite",
          description: "Test action forwarding ctx.prepared to bindApprovalInput",
          permission: "rep1mod:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: true,
          agentInvocable: true,
          input: z.strictObject({
            body: z.string().min(1),
            boundTag: z.string().optional(),
          }),
          output: z.strictObject({ ok: z.literal(true), boundTag: z.string().nullable() }),
          prepareOutsideTx: async () => ({ tagFromPrepare: "prep-123" }),
          bindApprovalInput: async (input, ctx) => {
            const prep = ctx.prepared as { tagFromPrepare?: string } | undefined;
            return {
              ...input,
              ...(prep?.tagFromPrepare ? { boundTag: prep.tagFromPrepare } : {}),
            };
          },
          handler: async (input) => ({
            ok: true as const,
            boundTag: input.boundTag ?? null,
          }),
        });
        reg.register("rep1mod", {
          name: "rep1mod.extSend",
          description: "External send for repairs test",
          permission: "rep1mod:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: true,
          agentInvocable: true,
          input: z.strictObject({ to: z.string().min(1) }),
          output: z.strictObject({ ok: z.literal(true) }),
          handler: async () => ({ ok: true as const }),
        });
      },
    };

    for (const plugin of [workspacePlugin, repairMod]) {
      plugins.register(plugin.manifest);
      plugin.install({
        configurations,
        actions,
        attributes,
        bus,
        execute: runtime.execute.bind(runtime),
        ports,
        workers,
      });
    }

    try {
      const fullPerms = [
        APPROVAL_READ,
        APPROVAL_MANAGE,
        "configuration:publish",
        "agent:manage",
        "app:manage",
        "custom-module:read",
        "custom-module:write",
        "email:read",
        "email:manage",
        "rep1mod:write",
      ];
      const owner1 = await seedMember(orgId, "owner", fullPerms);
      const editor1 = await seedMember(orgId, "editor", fullPerms);

      // 1. Governance categories on suppressions and customModule deletes.
      assert.deepEqual(
        actions.get("workspace.suppression.add").governanceCategories,
        ["compliance"],
      );
      assert.deepEqual(
        actions.get("workspace.suppression.revoke").governanceCategories,
        ["compliance"],
      );
      assert.deepEqual(
        actions.get("workspace.customModule.delete").governanceCategories,
        ["destructive"],
      );
      assert.deepEqual(
        actions.get("workspace.customModule.record.delete").governanceCategories,
        ["destructive"],
      );

      // 2. countEligibleApproversInTx consistency (WITHOUT NotificationDeliveryPort):
      //    both owner and editor get the exact same approverCounts & eligibleApproversCount.
      const ownerCatalog = ApprovalPolicyCatalogResult.parse(
        await runtime.execute("workspace.approval.policy.catalog", {}, owner1),
      );
      const editorCatalog = ApprovalPolicyCatalogResult.parse(
        await runtime.execute("workspace.approval.policy.catalog", {}, editor1),
      );
      assert.deepEqual(ownerCatalog.approverCounts, {
        owners: 1,
        eligibleEditors: 0,
      });
      assert.deepEqual(editorCatalog.approverCounts, ownerCatalog.approverCounts);

      const ownerSim = SimulateApprovalPolicyResult.parse(
        await runtime.execute(
          "workspace.approval.policy.simulate",
          { action: "rep1mod.extSend", requesterKind: "agent" },
          owner1,
        ),
      );
      const editorSim = SimulateApprovalPolicyResult.parse(
        await runtime.execute(
          "workspace.approval.policy.simulate",
          { action: "rep1mod.extSend", requesterKind: "agent" },
          editor1,
        ),
      );
      assert.equal(ownerSim.eligibleApproversCount, 1);
      assert.equal(editorSim.eligibleApproversCount, ownerSim.eligibleApproversCount);

      // 3. policy.simulate Four-Eyes zero-approver warning in solo-owner workspace:
      //    when fourEyesApproval=true and owner1 owns the agent or acts directly,
      //    eligibleApproversCount excludes owner1 -> 0!
      const soloAgentId = `agent:solo-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId: soloAgentId,
          name: "Solo Agent",
          description: "Owned by sole owner1",
          responsibleUserId: owner1.actor.id,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        owner1,
        randomUUID(),
      );

      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: true,
          }),
          expectedRevision: null,
        },
        owner1,
        randomUUID(),
      );

      const simFourEyesUser = SimulateApprovalPolicyResult.parse(
        await runtime.execute(
          "workspace.approval.policy.simulate",
          { action: "rep1mod.extSend", requesterKind: "user" },
          owner1,
        ),
      );
      assert.equal(simFourEyesUser.decision.requireFourEyes, true);
      assert.equal(simFourEyesUser.eligibleApproversCount, 0);

      const simFourEyesAgent = SimulateApprovalPolicyResult.parse(
        await runtime.execute(
          "workspace.approval.policy.simulate",
          {
            action: "rep1mod.extSend",
            requesterKind: "agent",
            agentId: soloAgentId,
          },
          owner1,
        ),
      );
      assert.equal(simFourEyesAgent.decision.outcome, "require_approval");
      assert.equal(simFourEyesAgent.decision.requireFourEyes, true);
      assert.equal(simFourEyesAgent.eligibleApproversCount, 0);

      // Adding a second owner makes eligibleApproversCount = 1 (still excluding owner1).
      const owner2 = await seedMember(orgId, "owner", fullPerms);
      const simFourEyesTwoOwners = SimulateApprovalPolicyResult.parse(
        await runtime.execute(
          "workspace.approval.policy.simulate",
          {
            action: "rep1mod.extSend",
            requesterKind: "agent",
            agentId: soloAgentId,
          },
          owner1,
        ),
      );
      assert.equal(simFourEyesTwoOwners.eligibleApproversCount, 1);

      // 4. Custom module record.create matches Extra Check targeting customModuleId.
      const createdModule = (await runtime.execute(
        "workspace.customModule.create",
        {
          slug: "deals-custom",
          name: "Custom Deals",
          singularName: "Deal",
          description: "Custom deals module",
          icon: "briefcase",
          enabled: true,
          defaultLayout: "cards",
          fields: [
            {
              key: "amount",
              label: "Amount",
              type: "number",
              required: false,
            },
          ],
          agentActions: [],
        },
        owner1,
        randomUUID(),
      )) as { id: string; slug: string };

      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            humanConfirmationForAiSends: true,
            fourEyesApproval: false,
            extraChecks: [
              {
                id: "custom-mod-id-check",
                name: "Gate specific custom module by ID",
                enabled: true,
                modules: [createdModule.id],
                effect: "require_approval",
                approverEligibility: "owner_only",
              },
              {
                id: "broad-workspace-block",
                name: "Block broad workspace actions except excluded",
                enabled: true,
                modules: ["workspace"],
                actions: [
                  "workspace.email.connection.connect",
                  "workspace.email.connection.setWebhookSecret",
                ],
                effect: "block",
              },
            ],
          }),
          expectedRevision: 1,
        },
        owner1,
        randomUUID(),
      );

      const customRecordPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "workspace.customModule.record.create",
          {
            moduleSlug: createdModule.slug,
            title: "Big Deal",
            description: "Needs review",
            data: { amount: 500 },
          },
          owner1,
          randomUUID(),
        ),
      );
      const customRecordApproval = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: customRecordPending.approvalId },
          owner1,
        ),
      );
      assert.equal(
        customRecordApproval.policyDecision?.decidingLayer,
        "extra_check_approval",
      );
      assert.deepEqual(
        customRecordApproval.policyDecision?.matchedExtraCheckIds,
        ["custom-mod-id-check"],
      );
      assert.equal(
        customRecordApproval.policyDecision?.factsSnapshot["customModuleId"],
        createdModule.id,
      );
      assert.equal(
        customRecordApproval.policyDecision?.factsSnapshot["customModuleSlug"],
        createdModule.slug,
      );

      // 5. Email connection connect & setWebhookSecret are governanceExcluded & automationCallable: false,
      //    bypass the broad Extra Check above, and never store raw secrets in workspace_approvals.
      const connectDef = actions.get("workspace.email.connection.connect");
      const webhookSecretDef = actions.get(
        "workspace.email.connection.setWebhookSecret",
      );
      assert.equal(connectDef.governanceExcluded, true);
      assert.equal(connectDef.automationCallable, false);
      assert.equal(webhookSecretDef.governanceExcluded, true);
      assert.equal(webhookSecretDef.automationCallable, false);

      const connectedEmail = (await runtime.execute(
        "workspace.email.connection.connect",
        {
          provider: "agentmail",
          apiKey: "am_live_secret_key_should_never_enter_approvals",
          label: "Main Mail",
        },
        owner1,
        randomUUID(),
      )) as { id: string; version: number };
      assert.ok(connectedEmail.id);

      const setSecretResult = (await runtime.execute(
        "workspace.email.connection.setWebhookSecret",
        {
          id: connectedEmail.id,
          expectedVersion: connectedEmail.version,
          webhookSecret: `whsec_${Buffer.from("raw-signing-secret-never-in-approvals").toString("base64")}`,
        },
        owner1,
        randomUUID(),
      )) as { id: string };
      assert.equal(setSecretResult.id, connectedEmail.id);

      const emailConnectionApprovals = await db
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            sql`${workspaceApprovals.action} like 'workspace.email.connection.%'`,
          ),
        );
      assert.equal(emailConnectionApprovals.length, 0);

      // 6. ActionRuntime forwards ctx.prepared to bindApprovalInput.
      const preparedPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "rep1mod.preparedWrite",
          { body: "hello" },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: soloAgentId },
            permissions: ["rep1mod:write"],
          },
          randomUUID(),
        ),
      );
      const preparedView = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: preparedPending.approvalId },
          owner1,
        ),
      );
      assert.deepEqual(preparedView.input, {
        body: "hello",
        boundTag: "prep-123",
      });

      // 7. Needs Me hides unknown / unregistered actions (fail-closed).
      const unknownApprovalId = randomUUID();
      await db.insert(workspaceApprovals).values({
        organizationId: orgId,
        id: unknownApprovalId,
        agentId: soloAgentId,
        action: "retiredPlugin.unknownAction",
        riskTier: "external_effect",
        input: { anything: true },
        permissions: ["rep1mod:write"],
        fingerprint: `fp-${unknownApprovalId}`,
        status: "pending",
        requesterKind: "agent",
        requesterId: soloAgentId,
      });
      const needsMeWithUnknown = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 50 },
          owner2,
        ),
      );
      assert.equal(
        needsMeWithUnknown.rows.some((r) => r.id === unknownApprovalId),
        false,
      );
      const needsMeCountWithUnknown = WorkspaceApprovalPendingCount.parse(
        await runtime.execute(
          "workspace.approval.count",
          { needsMe: true },
          owner2,
        ),
      );
      // Should only count customRecordPending + preparedPending (2), NOT unknownApprovalId.
      assert.equal(needsMeCountWithUnknown.pending, 2);

      // 8. Manual approve / batchApprove / reject / batchReject emit additive resolution field.
      const batchApproveItem = PendingApprovalOutcome.parse(
        await runtime.execute(
          "rep1mod.extSend",
          { to: "ba@example.test" },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: soloAgentId },
            permissions: ["rep1mod:write"],
          },
          randomUUID(),
        ),
      );
      const rejectItem = PendingApprovalOutcome.parse(
        await runtime.execute(
          "rep1mod.extSend",
          { to: "rj@example.test" },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: soloAgentId },
            permissions: ["rep1mod:write"],
          },
          randomUUID(),
        ),
      );
      const batchRejectItem = PendingApprovalOutcome.parse(
        await runtime.execute(
          "rep1mod.extSend",
          { to: "br@example.test" },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: soloAgentId },
            permissions: ["rep1mod:write"],
          },
          randomUUID(),
        ),
      );

      await runtime.execute(
        "workspace.approval.approve",
        { id: preparedPending.approvalId, expectedVersion: 1 },
        owner2,
        randomUUID(),
      );
      await runtime.execute(
        "workspace.approval.batchApprove",
        {
          ids: [batchApproveItem.approvalId],
          expectedVersions: { [batchApproveItem.approvalId]: 1 },
        },
        owner2,
        randomUUID(),
      );
      await runtime.execute(
        "workspace.approval.reject",
        { id: rejectItem.approvalId, expectedVersion: 1 },
        owner2,
        randomUUID(),
      );
      await runtime.execute(
        "workspace.approval.batchReject",
        {
          ids: [batchRejectItem.approvalId],
          expectedVersions: { [batchRejectItem.approvalId]: 1 },
        },
        owner2,
        randomUUID(),
      );

      await bus.drain();
      assert.equal(
        resolvedEvents.find((e) => e.approvalId === preparedPending.approvalId)
          ?.resolution,
        "approved",
      );
      assert.equal(
        resolvedEvents.find((e) => e.approvalId === batchApproveItem.approvalId)
          ?.resolution,
        "approved",
      );
      assert.equal(
        resolvedEvents.find((e) => e.approvalId === rejectItem.approvalId)
          ?.resolution,
        "rejected",
      );
      assert.equal(
        resolvedEvents.find((e) => e.approvalId === batchRejectItem.approvalId)
          ?.resolution,
        "rejected",
      );
    } finally {
      if (prevConnKey === undefined) {
        delete process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
      } else {
        process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] = prevConnKey;
      }
      await bus.stop();
    }
  },
);

test(
  "Phase 1 approval-time prepareOutsideTx & live policy re-evaluation forward prepared to facts/handler and fail closed on block, owner_only, and fourEyes escalation",
  { skip },
  async () => {
    const orgId = `p1-approve-prep-${randomUUID()}`;
    const plugins = new PluginRegistry();
    const configurations = new ConfigurationRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const ports = new PortRegistry(plugins);
    const workers = new WorkerLoopRegistry(plugins);
    const runtime = new ActionRuntime(db, actions, bus, ports);

    let liveRecipientCount = 2;
    let throwPrepareForCampaign = "";
    const prepareCalls: string[] = [];
    const factsSawPrepared: Array<{ campaign: string; prepared: unknown }> = [];
    const handlerCalls: Array<{ campaign: string; prepared: unknown }> = [];

    const prepMod: ServerPlugin = {
      manifest: {
        name: "prepmod",
        version: "0.5.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["prepmod:write"],
        publishes: [],
        subscribes: [],
        actions: ["prepmod.segmentedSend"],
      },
      install({ actions: reg }) {
        reg.register("prepmod", {
          name: "prepmod.segmentedSend",
          description: "Segmented send reading live prepared snapshot outside tx",
          permission: "prepmod:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: true,
          governanceCategories: ["external_send"],
          agentInvocable: true,
          input: z.strictObject({ campaign: z.string().min(1) }),
          output: z.strictObject({
            ok: z.literal(true),
            recipientCount: z.number().int().nonnegative(),
          }),
          prepareOutsideTx: async (input) => {
            prepareCalls.push(input.campaign);
            if (throwPrepareForCampaign === input.campaign) {
              throw new ActionError(
                "CONFLICT",
                "Upstream audience computation failed",
              );
            }
            return { recipientCount: liveRecipientCount };
          },
          approvalPolicyFacts: (input, ctx) => {
            factsSawPrepared.push({
              campaign: input.campaign,
              prepared: ctx.prepared,
            });
            const prep = ctx.prepared as { recipientCount?: number } | undefined;
            return prep?.recipientCount !== undefined
              ? { recipientCount: prep.recipientCount }
              : {};
          },
          handler: async (input, ctx) => {
            handlerCalls.push({
              campaign: input.campaign,
              prepared: ctx.prepared,
            });
            const prep = ctx.prepared as { recipientCount?: number } | undefined;
            return {
              ok: true as const,
              recipientCount: prep?.recipientCount ?? 0,
            };
          },
        });
      },
    };

    for (const plugin of [workspacePlugin, prepMod]) {
      plugins.register(plugin.manifest);
      plugin.install({
        configurations,
        actions,
        attributes,
        bus,
        execute: runtime.execute.bind(runtime),
        ports,
        workers,
      });
    }

    try {
      const perms = [
        APPROVAL_READ,
        APPROVAL_MANAGE,
        "configuration:publish",
        "agent:manage",
        "prepmod:write",
      ];
      const owner1 = await seedMember(orgId, "owner", perms);
      const owner2 = await seedMember(orgId, "owner", perms);
      const editor1 = await seedMember(orgId, "editor", perms);

      const agentId = `agent:prep-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "Prep Agent",
          description: "Tests approval-time prepareOutsideTx",
          responsibleUserId: owner1.actor.id,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        owner1,
        randomUUID(),
      );
      const agentP: Principal = {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId },
        permissions: ["prepmod:write"],
      };

      // (a) Single approve & batchApprove invoke prepareOutsideTx outside tx and forward prepared to facts & handler.
      const singlePending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "prepmod.segmentedSend",
          { campaign: "single-ok" },
          agentP,
          randomUUID(),
        ),
      );
      const batchOkPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "prepmod.segmentedSend",
          { campaign: "batch-ok" },
          agentP,
          randomUUID(),
        ),
      );
      const batchFailPrepPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "prepmod.segmentedSend",
          { campaign: "batch-prep-fail" },
          agentP,
          randomUUID(),
        ),
      );

      // Simulate segment growth between request (2) and approval (5).
      liveRecipientCount = 5;
      prepareCalls.length = 0;
      factsSawPrepared.length = 0;
      handlerCalls.length = 0;

      const singleApproved = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.approve",
          { id: singlePending.approvalId, expectedVersion: 1 },
          editor1,
          randomUUID(),
        ),
      );
      assert.equal(singleApproved.status, "approved");
      assert.deepEqual(prepareCalls, ["single-ok"]);
      assert.deepEqual(factsSawPrepared, [
        { campaign: "single-ok", prepared: { recipientCount: 5 } },
      ]);
      assert.deepEqual(handlerCalls, [
        { campaign: "single-ok", prepared: { recipientCount: 5 } },
      ]);

      // batchApprove runs prepareOutsideTx for each item, isolates a failure on batch-prep-fail,
      // and succeeds on batch-ok with the fresh prepared value.
      liveRecipientCount = 7;
      throwPrepareForCampaign = "batch-prep-fail";
      prepareCalls.length = 0;
      factsSawPrepared.length = 0;
      handlerCalls.length = 0;

      const batchResult = BatchApproveWorkspaceApprovalsResult.parse(
        await runtime.execute(
          "workspace.approval.batchApprove",
          {
            ids: [batchOkPending.approvalId, batchFailPrepPending.approvalId],
            expectedVersions: {
              [batchOkPending.approvalId]: 1,
              [batchFailPrepPending.approvalId]: 1,
            },
          },
          editor1,
          randomUUID(),
        ),
      );
      assert.equal(batchResult.approvedCount, 1);
      assert.equal(batchResult.failedCount, 1);
      assert.equal(batchResult.results[0]?.ok, true);
      assert.equal(batchResult.results[1]?.ok, false);
      if (batchResult.results[1] && !batchResult.results[1].ok) {
        assert.equal(batchResult.results[1].code, "CONFLICT");
        assert.match(batchResult.results[1].message, /Upstream audience/);
      }
      assert.deepEqual(factsSawPrepared, [
        { campaign: "batch-ok", prepared: { recipientCount: 7 } },
      ]);
      assert.deepEqual(handlerCalls, [
        { campaign: "batch-ok", prepared: { recipientCount: 7 } },
      ]);

      // (b) Live policy re-evaluation at approve time fails closed when:
      // 1. prepared facts cross a block Extra Check threshold (minRecipients >= 10)
      // 2. prepared facts / policy escalate to owner_only -> editor1 gets FORBIDDEN
      // 3. prepared facts / policy escalate to requireFourEyes -> owner1 (agent owner) gets FORBIDDEN, owner2 succeeds!
      throwPrepareForCampaign = "";
      liveRecipientCount = 2;

      const gatedPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "prepmod.segmentedSend",
          { campaign: "escalate-me" },
          agentP,
          randomUUID(),
        ),
      );

      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            extraChecks: [
              {
                id: "block-large-segment",
                name: "Block sends >= 10 recipients",
                enabled: true,
                actions: ["prepmod.segmentedSend"],
                conditions: { minRecipients: 10 },
                effect: "block",
              },
              {
                id: "owner-and-4eyes-medium",
                name: "Owner + 4-eyes for >= 5 recipients",
                enabled: true,
                actions: ["prepmod.segmentedSend"],
                conditions: { minRecipients: 5 },
                effect: "require_approval",
                approverEligibility: "owner_only",
                requireFourEyes: true,
              },
            ],
          }),
          expectedRevision: null,
        },
        owner1,
        randomUUID(),
      );

      // Case 1: Segment grew to 12 -> hits block rule at approve time -> CONFLICT, handler never called.
      liveRecipientCount = 12;
      handlerCalls.length = 0;
      const blockedErr = await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: gatedPending.approvalId, expectedVersion: 1 },
            owner2,
            randomUUID(),
          ),
        "CONFLICT",
      );
      assert.match(blockedErr.message, /blocked by current workspace approval policy/i);
      assert.equal(handlerCalls.length, 0);

      // Case 2: Segment is 6 -> hits owner_only + requireFourEyes -> editor1 gets FORBIDDEN, handler never called.
      liveRecipientCount = 6;
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: gatedPending.approvalId, expectedVersion: 1 },
            editor1,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
      assert.equal(handlerCalls.length, 0);

      // Case 3: owner1 (agent's responsibleUserId) gets FORBIDDEN under live requireFourEyes, handler never called.
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: gatedPending.approvalId, expectedVersion: 1 },
            owner1,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
      assert.equal(handlerCalls.length, 0);

      // Independent owner2 succeeds and handler receives fresh prepared { recipientCount: 6 }.
      const escalatedApproved = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.approve",
          { id: gatedPending.approvalId, expectedVersion: 1 },
          owner2,
          randomUUID(),
        ),
      );
      assert.equal(escalatedApproved.status, "approved");
      assert.deepEqual(handlerCalls, [
        { campaign: "escalate-me", prepared: { recipientCount: 6 } },
      ]);
    } finally {
      await bus.stop();
    }
  },
);

test(
  "Round 2 repairs: Personal AI blocked by newly imposed Extra Check/floor, provisionWebhook governanceExcluded, and createWorkspacePlugin({ rolePermissions }) + automation allowMissingRetryKey simulate",
  { skip },
  async () => {
    const orgId = `p1-round2-${randomUUID()}`;
    const prevConnKey = process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
    const prevPublicUrl = process.env["OWNEVERYTHING_PUBLIC_URL"];
    process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] =
      randomBytes(32).toString("base64");
    process.env["OWNEVERYTHING_PUBLIC_URL"] = "https://app.example.test";

    const plugins = new PluginRegistry();
    const configurations = new ConfigurationRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const ports = new PortRegistry(plugins);
    const workers = new WorkerLoopRegistry(plugins);
    const runtime = new ActionRuntime(db, actions, bus, ports);

    const rolePermissions: RolePermissions = {
      owner: [
        APPROVAL_READ,
        APPROVAL_MANAGE,
        "configuration:publish",
        "agent:manage",
        "email:read",
        "email:manage",
        "r2mod:write",
        "r2mod:restricted",
      ],
      editor: [APPROVAL_READ, APPROVAL_MANAGE, "r2mod:write"],
      viewer: [],
    };

    const handlerCalls: string[] = [];
    let ensureWebhookCalls = 0;
    const standingRequests: Array<{
      automationId: string;
      retryKey: string | null;
      allowMissingRetryKey?: boolean;
    }> = [];
    const automationRuleId = randomUUID();
    let owner1IdForStanding = "";

    const r2Mod: ServerPlugin = {
      manifest: {
        name: "r2mod",
        version: "0.5.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["r2mod:write", "r2mod:restricted"],
        publishes: [],
        subscribes: [],
        actions: ["r2mod.effectWrite", "r2mod.restrictedWrite"],
        provides: [
          EmailConnectionAgentMailPort.key,
          AutomationApprovalPort.key,
        ],
      },
      install({ actions: reg, ports: portReg }) {
        portReg.provide("r2mod", EmailConnectionAgentMailPort, {
          provider: "agentmail",
          discover: async () => ({
            ok: true,
            inboxes: {
              status: "ok",
              code: null,
              items: [
                {
                  inboxId: "inbox_r2",
                  email: "r2@example.test",
                  displayName: "R2",
                },
              ],
              truncated: false,
            },
            domains: {
              status: "ok",
              code: null,
              items: [
                {
                  domainId: "dom_r2",
                  domain: "example.test",
                  status: "verified",
                  missingRecords: 0,
                },
              ],
              truncated: false,
            },
          }),
          ensureWebhook: async (input) => {
            ensureWebhookCalls += 1;
            return {
              ok: true,
              outcome: "created",
              webhookId: "wh_r2",
              secret: `whsec_${Buffer.from("round2-webhook-secret-key").toString("base64")}`,
              eventTypes: [...input.eventTypes],
            };
          },
          removeWebhook: async () => ({ ok: true }),
        });

        portReg.provide("r2mod", AutomationApprovalPort, {
          standing: async (_db, req) => {
            standingRequests.push({
              automationId: req.automationId,
              retryKey: req.retryKey,
              ...(req.allowMissingRetryKey !== undefined
                ? { allowMissingRetryKey: req.allowMissingRetryKey }
                : {}),
            });
            if (!req.allowMissingRetryKey && req.retryKey === null) {
              return { ok: false, reason: "Missing retryKey" };
            }
            return {
              ok: true,
              responsibleMemberId: owner1IdForStanding,
              permissions: rolePermissions.owner,
            };
          },
        });

        reg.register("r2mod", {
          name: "r2mod.effectWrite",
          description: "External effect allowing Personal AI unless gated by Extra Check",
          permission: "r2mod:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: false,
          agentInvocable: true,
          personalAiCallable: true,
          input: z.strictObject({ label: z.string().min(1) }),
          output: z.strictObject({ ok: z.literal(true) }),
          handler: async (input) => {
            handlerCalls.push(input.label);
            return { ok: true as const };
          },
        });

        reg.register("r2mod", {
          name: "r2mod.restrictedWrite",
          description: "Restricted write requiring owner-only permission",
          permission: "r2mod:restricted",
          mutation: true,
          riskTier: "external_effect",
          externalSend: false,
          agentInvocable: true,
          input: z.strictObject({ label: z.string().min(1) }),
          output: z.strictObject({ ok: z.literal(true) }),
          handler: async () => ({ ok: true as const }),
        });
      },
    };

    const customWorkspace = createWorkspacePlugin({ rolePermissions });
    for (const plugin of [customWorkspace, r2Mod]) {
      plugins.register(plugin.manifest);
      plugin.install({
        configurations,
        actions,
        attributes,
        bus,
        execute: runtime.execute.bind(runtime),
        ports,
        workers,
      });
    }

    try {
      const owner1 = await seedMember(orgId, "owner", rolePermissions.owner);
      owner1IdForStanding = owner1.actor.id;
      const owner2 = await seedMember(orgId, "owner", rolePermissions.owner);
      const editor1 = await seedMember(orgId, "editor", rolePermissions.editor);

      const paiTokenId = randomUUID();
      await db.insert(personalMcpTokens).values({
        organizationId: orgId,
        id: paiTokenId,
        userId: owner2.actor.id,
        name: "Owner2 PAI",
        authMethod: "token",
        secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
      });
      const owner2Pai: Principal = {
        organizationId: orgId,
        actor: {
          kind: "user",
          id: owner2.actor.id,
          personalAi: {
            tokenId: paiTokenId,
            name: "Owner2 PAI",
            authMethod: "token",
          },
        },
        permissions: owner2.permissions,
      };

      const agentId = `agent:r2-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "R2 Agent",
          description: "Round 2 test agent",
          responsibleUserId: owner1.actor.id,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        owner1,
        randomUUID(),
      );
      const agentP: Principal = {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId },
        permissions: ["r2mod:write"],
      };

      // 1. Live Extra Check tightening: agent_ceiling approval initially allows Personal AI confirmation,
      //    then becomes FORBIDDEN for Personal AI (approve, batchApprove, and needsMe) once an Extra Check is published.
      const baselinePending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "r2mod.effectWrite",
          { label: "baseline-pai-ok" },
          agentP,
          randomUUID(),
        ),
      );
      const gatedSinglePending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "r2mod.effectWrite",
          { label: "escalated-single" },
          agentP,
          randomUUID(),
        ),
      );
      const gatedBatchPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "r2mod.effectWrite",
          { label: "escalated-batch" },
          agentP,
          randomUUID(),
        ),
      );

      // Baseline succeeds via Personal AI before the Extra Check is published.
      const baselineApproved = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.approve",
          { id: baselinePending.approvalId, expectedVersion: 1 },
          owner2Pai,
          randomUUID(),
        ),
      );
      assert.equal(baselineApproved.status, "approved");
      assert.deepEqual(handlerCalls, ["baseline-pai-ok"]);

      // Owner publishes an Extra Check (even with any_approver & requireFourEyes: false) AND blocks provisionWebhook in selector.
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            extraChecks: [
              {
                id: "r2-extra-check",
                name: "Require human confirmation on r2mod.effectWrite",
                enabled: true,
                actions: ["r2mod.effectWrite"],
                effect: "require_approval",
              },
              {
                id: "r2-block-webhook",
                name: "Broad rule targeting provisionWebhook",
                enabled: true,
                modules: ["workspace", "email"],
                actions: ["workspace.email.connection.provisionWebhook"],
                effect: "block",
              },
            ],
          }),
          expectedRevision: null,
        },
        owner1,
        randomUUID(),
      );

      handlerCalls.length = 0;

      // Personal AI needsMe hides both pending rows once the live Extra Check matches.
      const paiNeedsMe = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 20 },
          owner2Pai,
        ),
      );
      assert.equal(paiNeedsMe.rows.length, 0);

      // Personal AI approve & batchApprove both fail with FORBIDDEN without executing handler.
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: gatedSinglePending.approvalId, expectedVersion: 1 },
            owner2Pai,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
      assert.equal(handlerCalls.length, 0);

      const paiBatchResult = BatchApproveWorkspaceApprovalsResult.parse(
        await runtime.execute(
          "workspace.approval.batchApprove",
          {
            ids: [gatedBatchPending.approvalId],
            expectedVersions: { [gatedBatchPending.approvalId]: 1 },
          },
          owner2Pai,
          randomUUID(),
        ),
      );
      assert.equal(paiBatchResult.approvedCount, 0);
      assert.equal(paiBatchResult.failedCount, 1);
      assert.equal(paiBatchResult.results[0]?.ok, false);
      if (paiBatchResult.results[0] && !paiBatchResult.results[0].ok) {
        assert.equal(paiBatchResult.results[0].code, "FORBIDDEN");
      }
      assert.equal(handlerCalls.length, 0);

      // Direct human session still approves cleanly.
      const humanApproved = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.approve",
          { id: gatedSinglePending.approvalId, expectedVersion: 1 },
          owner2,
          randomUUID(),
        ),
      );
      assert.equal(humanApproved.status, "approved");
      assert.deepEqual(handlerCalls, ["escalated-single"]);

      // 2. Side-effectful webhook provisioning excluded from governance: provisionWebhook is governanceExcluded: true and automationCallable: false,
      //    so the Extra Check above never intercepts it into workspace_approvals.
      const provisionDef = actions.get(
        "workspace.email.connection.provisionWebhook",
      );
      assert.equal(provisionDef.governanceExcluded, true);
      assert.equal(provisionDef.automationCallable, false);

      const conn = (await runtime.execute(
        "workspace.email.connection.connect",
        {
          provider: "agentmail",
          apiKey: "am_live_round2_key_never_intercepted",
          label: "R2 Mail",
        },
        owner1,
        randomUUID(),
      )) as { id: string; version: number };

      const provisioned = (await runtime.execute(
        "workspace.email.connection.provisionWebhook",
        { id: conn.id, expectedVersion: conn.version },
        owner1,
        randomUUID(),
      )) as { outcome: string; connection: { webhookMode: string | null } };
      assert.equal(provisioned.outcome, "created");
      assert.equal(provisioned.connection.webhookMode, "auto");
      assert.equal(ensureWebhookCalls, 1);

      const emailApprovals = await db
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            sql`${workspaceApprovals.action} like 'workspace.email.connection.%'`,
          ),
        );
      assert.equal(emailApprovals.length, 0);

      // 3. Simulator role-permission filtering and automation standing: createWorkspacePlugin({ rolePermissions }) filters eligibleEditors in policy.simulate
      //    by action permission, and policy.simulate passes allowMissingRetryKey: true for automations.
      const simEditorAllowed = SimulateApprovalPolicyResult.parse(
        await runtime.execute(
          "workspace.approval.policy.simulate",
          { action: "r2mod.effectWrite", requesterKind: "agent" },
          editor1,
        ),
      );
      // 2 owners + 1 editor (editor has r2mod:write) = 3.
      assert.equal(simEditorAllowed.eligibleApproversCount, 3);

      const simEditorExcluded = SimulateApprovalPolicyResult.parse(
        await runtime.execute(
          "workspace.approval.policy.simulate",
          { action: "r2mod.restrictedWrite", requesterKind: "agent" },
          editor1,
        ),
      );
      // 2 owners only (editor lacks r2mod:restricted) = 2.
      assert.equal(simEditorExcluded.eligibleApproversCount, 2);

      // Enable Four-Eyes and simulate an automation owned by owner1 -> passes allowMissingRetryKey: true
      // and excludes owner1 from eligibleApproversCount (2 -> 1).
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            fourEyesApproval: true,
          }),
          expectedRevision: 1,
        },
        owner1,
        randomUUID(),
      );

      standingRequests.length = 0;
      const simAutomationFourEyes = SimulateApprovalPolicyResult.parse(
        await runtime.execute(
          "workspace.approval.policy.simulate",
          {
            action: "r2mod.restrictedWrite",
            requesterKind: "automation",
            automationRuleId,
          },
          owner1,
        ),
      );
      assert.equal(simAutomationFourEyes.decision.requireFourEyes, true);
      assert.equal(simAutomationFourEyes.eligibleApproversCount, 1);
      assert.deepEqual(standingRequests, [
        {
          automationId: automationRuleId,
          retryKey: null,
          allowMissingRetryKey: true,
        },
      ]);
    } finally {
      if (prevConnKey === undefined) {
        delete process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"];
      } else {
        process.env["OWNEVERYTHING_CONNECTION_ENCRYPTION_KEY"] = prevConnKey;
      }
      if (prevPublicUrl === undefined) {
        delete process.env["OWNEVERYTHING_PUBLIC_URL"];
      } else {
        process.env["OWNEVERYTHING_PUBLIC_URL"] = prevPublicUrl;
      }
      await bus.stop();
    }
  },
);

test(
  "Legacy excluded secret-bearing approvals are redacted on read, rejected on approve/batchApprove without prepareOutsideTx, scrubbed by 0030 migration, and needsMe respects pinned external-tool Extra Checks",
  { skip },
  async () => {
    const orgId = `p1-round3-${randomUUID()}`;
    const extAppId = randomUUID();
    const pinnedTool: ExternalToolDescriptor = {
      appId: extAppId,
      appSlug: "stripe-ext",
      appName: "Stripe External",
      toolName: "create_payout",
      canonicalName: "ext.stripe-ext.create_payout",
      mcpName: "ext_stripe_ext_create_payout",
      description: "Create payout",
      source: "mcp",
      riskTier: "external_effect",
      defaultApproval: "always_approve",
      inputSchema: { type: "object" },
      pinnedHash: "sha256:pin-round3",
      requiresReconfirmation: false,
    };

    const plugins = new PluginRegistry();
    const configurations = new ConfigurationRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const ports = new PortRegistry(plugins);
    const workers = new WorkerLoopRegistry(plugins);
    const runtime = new ActionRuntime(db, actions, bus, ports);

    let discoverCalls = 0;
    let ensureWebhookCalls = 0;

    const r3Mod: ServerPlugin = {
      manifest: {
        name: "r3mod",
        version: "0.5.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["r3mod:write"],
        publishes: [],
        subscribes: [],
        actions: ["r3mod.benign"],
        provides: [EmailConnectionAgentMailPort.key, ExternalToolPort.key],
      },
      install({ actions: reg, ports: portReg }) {
        portReg.provide("r3mod", EmailConnectionAgentMailPort, {
          provider: "agentmail",
          discover: async () => {
            discoverCalls += 1;
            return {
              ok: true,
              inboxes: { status: "ok", code: null, items: [], truncated: false },
              domains: { status: "ok", code: null, items: [], truncated: false },
            };
          },
          ensureWebhook: async (input) => {
            ensureWebhookCalls += 1;
            return {
              ok: true,
              outcome: "created",
              webhookId: "wh_r3",
              secret: `whsec_${Buffer.from("r3-secret-value-123456").toString("base64")}`,
              eventTypes: [...input.eventTypes],
            };
          },
          removeWebhook: async () => ({ ok: true }),
        });

        portReg.provide("r3mod", ExternalToolPort, {
          listEnabledTools: async () => [pinnedTool],
          findTool: async (_db, _org, slug, name) =>
            slug === pinnedTool.appSlug && name === pinnedTool.toolName
              ? pinnedTool
              : null,
          executeReadTool: async () => ({ ok: true, result: {} }),
          enqueueWriteExecutionInTx: async (ctx, input) => ({
            id: randomUUID(),
            organizationId: ctx.organizationId,
            appId: pinnedTool.appId,
            appSlug: input.appSlug,
            toolName: input.toolName,
            canonicalName: pinnedTool.canonicalName,
            source: pinnedTool.source,
            status: "queued",
            approvalId: input.approvalId ?? null,
            idempotencyKey: input.idempotencyKey,
            attempts: 0,
            result: null,
            error: null,
            externalLinkId: null,
            startedAt: null,
            completedAt: null,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          }),
          getExecutionStatus: async () => null,
          listDynamicAutomationEvents: async () => [],
        });

        reg.register("r3mod", {
          name: "r3mod.benign",
          description: "Benign action unaffected by 0030 migration",
          permission: "r3mod:write",
          mutation: true,
          riskTier: "external_effect",
          agentInvocable: true,
          input: z.strictObject({ note: z.string().min(1) }),
          output: z.strictObject({ ok: z.literal(true) }),
          handler: async () => ({ ok: true as const }),
        });
      },
    };

    for (const plugin of [workspacePlugin, r3Mod]) {
      plugins.register(plugin.manifest);
      plugin.install({
        configurations,
        actions,
        attributes,
        bus,
        execute: runtime.execute.bind(runtime),
        ports,
        workers,
      });
    }

    try {
      const fullPerms = [
        APPROVAL_READ,
        APPROVAL_MANAGE,
        "configuration:publish",
        "agent:manage",
        "connection:read",
        "connection:manage",
        "email:read",
        "email:manage",
        "r3mod:write",
      ];
      const owner1 = await seedMember(orgId, "owner", fullPerms);
      const owner2 = await seedMember(orgId, "owner", fullPerms);
      const editor1 = await seedMember(orgId, "editor", fullPerms);

      const agentId = `agent:r3-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId,
          name: "R3 Agent",
          description: "Round 3 test agent",
          responsibleUserId: owner1.actor.id,
          autonomyPolicy: DEFAULT_AGENT_AUTONOMY_POLICY,
        },
        owner1,
        randomUUID(),
      );
      const agentP: Principal = {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId },
        permissions: ["connection:manage", "r3mod:write"],
      };

      // (a) Seed legacy secret-bearing pending rows for connect, setWebhookSecret, and provisionWebhook.
      const fakeConnId = randomUUID();
      const legacyConnectId = randomUUID();
      const legacySetSecretId = randomUUID();
      const legacyProvisionId = randomUUID();
      await db.insert(workspaceApprovals).values([
        {
          organizationId: orgId,
          id: legacyConnectId,
          agentId: `user:${owner1.actor.id}`,
          action: "workspace.email.connection.connect",
          riskTier: "admin",
          input: {
            provider: "agentmail",
            apiKey: "am_live_legacy_leaked_key",
            label: "Legacy Mail",
          },
          originalInput: {
            provider: "agentmail",
            apiKey: "am_live_legacy_orig_key",
            label: "Legacy Mail",
          },
          permissions: fullPerms,
          fingerprint: `fp-${legacyConnectId}`,
          status: "pending",
          requesterKind: "user",
          requesterId: owner1.actor.id,
          requestedByMemberId: owner1.actor.id,
        },
        {
          organizationId: orgId,
          id: legacySetSecretId,
          agentId: `user:${owner1.actor.id}`,
          action: "workspace.email.connection.setWebhookSecret",
          riskTier: "admin",
          input: {
            id: fakeConnId,
            expectedVersion: 1,
            webhookSecret: "whsec_legacy_leaked_secret_123456",
          },
          originalInput: {
            id: fakeConnId,
            expectedVersion: 1,
            webhookSecret: "whsec_legacy_orig_secret_123456",
          },
          permissions: fullPerms,
          fingerprint: `fp-${legacySetSecretId}`,
          status: "pending",
          requesterKind: "user",
          requesterId: owner1.actor.id,
          requestedByMemberId: owner1.actor.id,
        },
        {
          organizationId: orgId,
          id: legacyProvisionId,
          agentId: `user:${owner1.actor.id}`,
          action: "workspace.email.connection.provisionWebhook",
          riskTier: "admin",
          input: { id: fakeConnId, expectedVersion: 1 },
          originalInput: { id: fakeConnId, expectedVersion: 1 },
          permissions: fullPerms,
          fingerprint: `fp-${legacyProvisionId}`,
          status: "pending",
          requesterKind: "user",
          requesterId: owner1.actor.id,
          requestedByMemberId: owner1.actor.id,
        },
      ]);

      // Unrelated pending row remains untouched by 0030 migration.
      const benignPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "r3mod.benign",
          { note: "keep-pending" },
          agentP,
          randomUUID(),
        ),
      );

      // View/list redacts apiKey & webhookSecret even before migration runs.
      const gotConnect = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: legacyConnectId },
          owner1,
        ),
      );
      assert.deepEqual(gotConnect.input, {
        provider: "agentmail",
        label: "Legacy Mail",
      });
      assert.deepEqual(gotConnect.originalInput, {
        provider: "agentmail",
        label: "Legacy Mail",
      });

      const gotSetSecret = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: legacySetSecretId },
          owner1,
        ),
      );
      assert.deepEqual(gotSetSecret.input, {
        id: fakeConnId,
        expectedVersion: 1,
      });
      assert.deepEqual(gotSetSecret.originalInput, {
        id: fakeConnId,
        expectedVersion: 1,
      });

      const listed = WorkspaceApprovalPage.parse(
        await runtime.execute("workspace.approval.list", { limit: 50 }, owner1),
      );
      for (const row of listed.rows) {
        const inp = row.input as Record<string, unknown>;
        assert.equal("apiKey" in inp, false);
        assert.equal("webhookSecret" in inp, false);
        if (row.originalInput && typeof row.originalInput === "object") {
          const orig = row.originalInput as Record<string, unknown>;
          assert.equal("apiKey" in orig, false);
          assert.equal("webhookSecret" in orig, false);
        }
      }

      // needsMe hides legacy excluded rows.
      const needsMeBefore = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 50 },
          owner1,
        ),
      );
      assert.deepEqual(
        needsMeBefore.rows.map((r) => r.id),
        [benignPending.approvalId],
      );

      // approve & batchApprove never invoke prepareOutsideTx on excluded actions and fail closed with CONFLICT.
      for (const legacyId of [
        legacyConnectId,
        legacySetSecretId,
        legacyProvisionId,
      ]) {
        const err = await expectActionError(
          () =>
            runtime.execute(
              "workspace.approval.approve",
              { id: legacyId, expectedVersion: 1 },
              owner2,
              randomUUID(),
            ),
          "CONFLICT",
        );
        assert.match(err.message, /excluded from approval governance/i);
      }

      const batchExcluded = BatchApproveWorkspaceApprovalsResult.parse(
        await runtime.execute(
          "workspace.approval.batchApprove",
          {
            ids: [legacyConnectId, legacySetSecretId, legacyProvisionId],
            expectedVersions: {
              [legacyConnectId]: 1,
              [legacySetSecretId]: 1,
              [legacyProvisionId]: 1,
            },
          },
          owner2,
          randomUUID(),
        ),
      );
      assert.equal(batchExcluded.approvedCount, 0);
      assert.equal(batchExcluded.failedCount, 3);
      for (const item of batchExcluded.results) {
        assert.equal(item.ok, false);
        if (!item.ok) {
          assert.equal(item.code, "CONFLICT");
          assert.match(item.message, /excluded from approval governance/i);
        }
      }
      assert.equal(discoverCalls, 0);
      assert.equal(ensureWebhookCalls, 0);

      // Seed historical action_receipts for single workspace.approval.reject and batch workspace.approval.batchReject
      // containing raw secrets in result.input / result.originalInput (and nested inside batch results).
      const singleRejectReceiptKey = `hist-reject-${randomUUID()}`;
      const singleRejectInput = {
        id: legacyConnectId,
        expectedVersion: 1,
        note: "stale",
      };
      const singleRejectFingerprint = createHash("sha256")
        .update(
          canonical({
            action: "workspace.approval.reject",
            input: singleRejectInput,
            actor: owner2.actor,
          }),
        )
        .digest("hex");
      const nowIso = new Date().toISOString();
      await db.insert(actionReceipts).values({
        organizationId: orgId,
        key: singleRejectReceiptKey,
        action: "workspace.approval.reject",
        fingerprint: singleRejectFingerprint,
        actor: owner2.actor,
        touched: [],
        result: {
          id: legacyConnectId,
          agentId: `user:${owner1.actor.id}`,
          runId: null,
          action: "workspace.email.connection.connect",
          riskTier: "admin",
          input: {
            provider: "agentmail",
            apiKey: "am_live_receipt_leaked_key",
            label: "Legacy Mail",
          },
          originalInput: {
            provider: "agentmail",
            apiKey: "am_live_receipt_orig_key",
            label: "Legacy Mail",
          },
          reason: null,
          status: "rejected",
          version: 2,
          requestedAt: nowIso,
          resolvedBy: owner2.actor.id,
          resolvedAt: nowIso,
          resolutionNote: "stale",
          executionReceiptKey: null,
          requesterKind: "user",
          requesterId: owner1.actor.id,
          batchId: null,
          batchLabel: null,
          contentVersion: 1,
          fingerprint: `fp-${legacyConnectId}`,
        },
      });

      const batchRejectReceiptKey = `hist-batch-reject-${randomUUID()}`;
      const batchRejectInput = {
        ids: [benignPending.approvalId, legacySetSecretId, legacyConnectId],
        note: "batch stale",
      };
      const batchRejectFingerprint = createHash("sha256")
        .update(
          canonical({
            action: "workspace.approval.batchReject",
            input: batchRejectInput,
            actor: owner2.actor,
          }),
        )
        .digest("hex");
      await db.insert(actionReceipts).values({
        organizationId: orgId,
        key: batchRejectReceiptKey,
        action: "workspace.approval.batchReject",
        fingerprint: batchRejectFingerprint,
        actor: owner2.actor,
        touched: [],
        result: {
          rejectedCount: 3,
          failedCount: 0,
          results: [
            {
              id: benignPending.approvalId,
              ok: true,
              approval: {
                id: benignPending.approvalId,
                agentId,
                runId: null,
                action: "r3mod.benign",
                riskTier: "external_effect",
                input: { note: "keep-pending", secret: "user-benign-field-stays" },
                reason: null,
                status: "rejected",
                version: 2,
                requestedAt: nowIso,
                resolvedBy: owner2.actor.id,
                resolvedAt: nowIso,
                resolutionNote: "batch stale",
                executionReceiptKey: null,
              },
            },
            {
              id: legacySetSecretId,
              ok: true,
              approval: {
                id: legacySetSecretId,
                agentId: `user:${owner1.actor.id}`,
                runId: null,
                action: "workspace.email.connection.setWebhookSecret",
                riskTier: "admin",
                input: {
                  id: fakeConnId,
                  expectedVersion: 1,
                  webhookSecret: "whsec_receipt_leaked_secret_123456",
                },
                originalInput: {
                  id: fakeConnId,
                  expectedVersion: 1,
                  webhookSecret: "whsec_receipt_orig_secret_123456",
                },
                reason: null,
                status: "rejected",
                version: 2,
                requestedAt: nowIso,
                resolvedBy: owner2.actor.id,
                resolvedAt: nowIso,
                resolutionNote: "batch stale",
                executionReceiptKey: null,
              },
            },
            {
              id: legacyConnectId,
              ok: true,
              approval: {
                id: legacyConnectId,
                agentId: `user:${owner1.actor.id}`,
                runId: null,
                action: "workspace.email.connection.connect",
                riskTier: "admin",
                input: {
                  provider: "agentmail",
                  apiKey: "am_live_batch_leaked_key",
                  label: "Legacy Batch Mail",
                },
                reason: null,
                status: "rejected",
                version: 2,
                requestedAt: nowIso,
                resolvedBy: owner2.actor.id,
                resolvedAt: nowIso,
                resolutionNote: "batch stale",
                executionReceiptKey: null,
              },
            },
          ],
        },
      });

      // Execute 0030 migration SQL twice to confirm scrubbing, expiry, and idempotency.
      const migrationSql = readFileSync(
        new URL(
          "../../drizzle/0030_scrub_excluded_secret_approvals.sql",
          import.meta.url,
        ),
        "utf8",
      );
      for (let pass = 0; pass < 2; pass++) {
        for (const stmt of migrationSql.split("--> statement-breakpoint")) {
          if (stmt.trim()) {
            await db.execute(sql.raw(stmt));
          }
        }
      }

      const migratedRows = await db
        .select()
        .from(workspaceApprovals)
        .where(eq(workspaceApprovals.organizationId, orgId));
      for (const id of [
        legacyConnectId,
        legacySetSecretId,
        legacyProvisionId,
      ]) {
        const row = migratedRows.find((r) => r.id === id);
        assert.ok(row);
        assert.equal(row.status, "expired");
        assert.equal(row.version, 2);
        assert.equal(row.resolvedBy, "system:migration");
        assert.equal(row.reason, "Excluded from approval governance on upgrade");
        const inp = row.input as Record<string, unknown>;
        assert.equal("apiKey" in inp, false);
        assert.equal("webhookSecret" in inp, false);
        const orig = row.originalInput as Record<string, unknown>;
        assert.equal("apiKey" in orig, false);
        assert.equal("webhookSecret" in orig, false);
      }
      const benignRow = migratedRows.find(
        (r) => r.id === benignPending.approvalId,
      );
      assert.equal(benignRow?.status, "pending");

      // Verify action_receipts.result is scrubbed in DB and on idempotent replay.
      const [singleReceiptRow] = await db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, orgId),
            eq(actionReceipts.key, singleRejectReceiptKey),
          ),
        );
      assert.ok(singleReceiptRow);
      const singleReceiptRes = singleReceiptRow.result as {
        input: Record<string, unknown>;
        originalInput: Record<string, unknown>;
      };
      assert.deepEqual(singleReceiptRes.input, {
        provider: "agentmail",
        label: "Legacy Mail",
      });
      assert.deepEqual(singleReceiptRes.originalInput, {
        provider: "agentmail",
        label: "Legacy Mail",
      });

      const [batchReceiptRow] = await db
        .select()
        .from(actionReceipts)
        .where(
          and(
            eq(actionReceipts.organizationId, orgId),
            eq(actionReceipts.key, batchRejectReceiptKey),
          ),
        );
      assert.ok(batchReceiptRow);
      const batchReceiptRes = batchReceiptRow.result as {
        results: Array<{
          id: string;
          ok: boolean;
          approval: {
            input: Record<string, unknown>;
            originalInput?: Record<string, unknown>;
          };
        }>;
      };
      assert.deepEqual(
        batchReceiptRes.results.map((r) => r.id),
        [benignPending.approvalId, legacySetSecretId, legacyConnectId],
      );
      assert.deepEqual(batchReceiptRes.results[0]?.approval.input, {
        note: "keep-pending",
        secret: "user-benign-field-stays",
      });
      assert.deepEqual(batchReceiptRes.results[1]?.approval.input, {
        id: fakeConnId,
        expectedVersion: 1,
      });
      assert.deepEqual(batchReceiptRes.results[1]?.approval.originalInput, {
        id: fakeConnId,
        expectedVersion: 1,
      });
      assert.deepEqual(batchReceiptRes.results[2]?.approval.input, {
        provider: "agentmail",
        label: "Legacy Batch Mail",
      });

      // Idempotent replay via runtime.execute returns scrubbed payloads without credentials.
      const replayedReject = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.reject",
          singleRejectInput,
          owner2,
          singleRejectReceiptKey,
        ),
      );
      assert.deepEqual(replayedReject.input, {
        provider: "agentmail",
        label: "Legacy Mail",
      });
      assert.deepEqual(replayedReject.originalInput, {
        provider: "agentmail",
        label: "Legacy Mail",
      });

      const replayedBatchReject = BatchRejectWorkspaceApprovalsResult.parse(
        await runtime.execute(
          "workspace.approval.batchReject",
          batchRejectInput,
          owner2,
          batchRejectReceiptKey,
        ),
      );
      assert.equal(replayedBatchReject.rejectedCount, 3);
      assert.deepEqual(
        replayedBatchReject.results.map((r) => r.id),
        [benignPending.approvalId, legacySetSecretId, legacyConnectId],
      );
      if (replayedBatchReject.results[1]?.ok) {
        assert.deepEqual(replayedBatchReject.results[1].approval.input, {
          id: fakeConnId,
          expectedVersion: 1,
        });
        assert.deepEqual(
          replayedBatchReject.results[1].approval.originalInput,
          { id: fakeConnId, expectedVersion: 1 },
        );
      }
      if (replayedBatchReject.results[2]?.ok) {
        assert.deepEqual(replayedBatchReject.results[2].approval.input, {
          provider: "agentmail",
          label: "Legacy Batch Mail",
        });
      }

      // (b) needsMe respects pinned external-tool Extra Checks (owner_only, requireFourEyes, block).
      const extPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "workspace.externalTool.invoke",
          {
            appSlug: "stripe-ext",
            toolName: "create_payout",
            input: { amount: 100 },
          },
          agentP,
          randomUUID(),
        ),
      );

      // Initially editor1 sees both benignPending and extPending.
      const editorBefore = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 50 },
          editor1,
        ),
      );
      assert.equal(
        editorBefore.rows.some((r) => r.id === extPending.approvalId),
        true,
      );

      // Publish Extra Check targeting the pinned external tool as owner_only + requireFourEyes.
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            extraChecks: [
              {
                id: "pin-payout-owner-4eyes",
                name: "Owner + 4-eyes for pinned payout tool",
                enabled: true,
                installedExternalTools: [
                  {
                    installationId: extAppId,
                    toolName: "create_payout",
                    schemaHash: "sha256:pin-round3",
                  },
                ],
                effect: "require_approval",
                approverEligibility: "owner_only",
                requireFourEyes: true,
              },
            ],
          }),
          expectedRevision: null,
        },
        owner1,
        randomUUID(),
      );

      // editor1 no longer sees extPending in needsMe list or count (only benignPending remains).
      const editorAfterList = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 50 },
          editor1,
        ),
      );
      assert.deepEqual(
        editorAfterList.rows.map((r) => r.id),
        [benignPending.approvalId],
      );
      const editorAfterCount = WorkspaceApprovalPendingCount.parse(
        await runtime.execute(
          "workspace.approval.count",
          { needsMe: true },
          editor1,
        ),
      );
      assert.equal(editorAfterCount.pending, 1);

      // owner1 (agent owner) is excluded by requireFourEyes on the pinned tool.
      const owner1AfterList = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 50 },
          owner1,
        ),
      );
      assert.equal(
        owner1AfterList.rows.some((r) => r.id === extPending.approvalId),
        false,
      );

      // owner2 sees both extPending and benignPending.
      const owner2AfterList = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 50 },
          owner2,
        ),
      );
      assert.equal(
        owner2AfterList.rows.some((r) => r.id === extPending.approvalId),
        true,
      );

      // Switching the pinned external-tool Extra Check to block hides extPending from owner2 too.
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            extraChecks: [
              {
                id: "pin-payout-block",
                name: "Block pinned payout tool",
                enabled: true,
                installedExternalTools: [
                  {
                    installationId: extAppId,
                    toolName: "create_payout",
                    schemaHash: "sha256:pin-round3",
                  },
                ],
                effect: "block",
              },
            ],
          }),
          expectedRevision: 1,
        },
        owner1,
        randomUUID(),
      );

      const owner2BlockedList = WorkspaceApprovalPage.parse(
        await runtime.execute(
          "workspace.approval.list",
          { needsMe: true, limit: 50 },
          owner2,
        ),
      );
      assert.deepEqual(
        owner2BlockedList.rows.map((r) => r.id),
        [benignPending.approvalId],
      );
    } finally {
      await bus.stop();
    }
  },
);
