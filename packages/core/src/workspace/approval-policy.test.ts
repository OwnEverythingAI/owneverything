import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { z } from "zod";
import {
  AgentRunTriggererPort,
  ApprovalPolicyConfigurationV2,
  AutomationApprovalPort,
  BatchApproveWorkspaceApprovalsResult,
  BatchRejectWorkspaceApprovalsResult,
  ConfigurationRevision,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  DEFAULT_APPROVAL_POLICY_V2,
  ExternalToolPort,
  PLUGIN_API_VERSION,
  PendingApprovalOutcome,
  ScheduleLineagePort,
  WorkspaceApproval,
  type ExternalToolDescriptor,
  type ExtraCheckRule,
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
import {
  APPROVAL_CHECKPOINT,
  APPROVAL_MANAGE,
  APPROVAL_READ,
  liveApprover,
} from "./approvals.ts";
import {
  APPROVAL_POLICY_KEY,
  clearApprovalPolicyCacheForTests,
  computeGrantContentHash,
  evaluateApprovalPolicy,
  loadApprovalPolicyStrict,
  migrateApprovalPolicyV1ToV2,
  type PolicyEvalInput,
  validateTrustGrantRule,
} from "./approval-policy.ts";
import {
  workspaceApprovalRuntimeState,
  workspaceApprovals,
} from "./approval-schema.ts";
import { personalMcpTokens } from "./personal-token-schema.ts";
import { personalTokenHash } from "./personal-tokens.ts";
import { workspacePlugin } from "./plugin.ts";

function baseEvalInput(
  overrides: Partial<PolicyEvalInput> = {},
): PolicyEvalInput {
  return {
    policy: ApprovalPolicyConfigurationV2.parse(DEFAULT_APPROVAL_POLICY_V2),
    now: new Date("2026-12-18T12:00:00.000Z"),
    action: {
      name: "broadcasts.campaign.schedule",
      plugin: "broadcasts",
      mutation: true,
      riskTier: "external_effect",
      externalSend: true,
      alwaysRequireAgentApproval: false,
      governanceExcluded: false,
      governanceCategories: ["external_send"],
      allowPolicyGrant: true,
      ...overrides.action,
    },
    actor: {
      requesterKind: "agent",
      requesterId: "agent:newsletter",
      userId: "user-1",
      agentId: "agent:newsletter",
      identityEnabled: true,
      hasApprovedBy: false,
      forceApproval: false,
      ...overrides.actor,
    },
    agentAutonomyDecision: "auto",
    agentActionOverride: null,
    externalTool: null,
    runtimeState: null,
    grantStates: new Map(),
    facts: {},
    ...Object.fromEntries(
      Object.entries(overrides).filter(
        ([k]) => k !== "action" && k !== "actor",
      ),
    ),
  };
}

function makeGrant(overrides: Partial<TrustGrantRule> = {}): TrustGrantRule {
  return {
    id: "grant-1",
    name: "Trusted Newsletter Grant",
    enabled: true,
    actor: { kind: "agent", agentId: "agent:newsletter" },
    action: "broadcasts.campaign.schedule",
    mode: "auto",
    duration: "30d",
    expiresAt: "2027-01-17T12:00:00.000Z",
    budget: {
      maxExecutionsPerWindow: 5,
      windowHours: 24,
      maxRecipientsPerExecution: 500,
    },
    pinnedScope: {
      allowedRecipientScope: "pinned_audience",
      audienceDefinitionHash: "hash-audience-default-0123456789",
      senderIds: ["sender-1"],
    },
    createdByUserId: "owner-1",
    ...overrides,
  };
}

function makeExtraCheck(
  overrides: Partial<ExtraCheckRule> = {},
): ExtraCheckRule {
  return {
    id: "check-1",
    name: "Extra Review",
    enabled: true,
    effect: "require_approval",
    ...overrides,
  };
}

test("evaluateApprovalPolicy: read-only & governanceExcluded skip policy interception even under emergency pause and block rules", () => {
  const blockingPolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    fourEyesApproval: true,
    extraChecks: [makeExtraCheck({ id: "block-all", effect: "block" })],
  });

  const readTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: blockingPolicy,
      action: {
        name: "crm.company.list",
        plugin: "crm",
        mutation: false,
        riskTier: "read",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: [],
        allowPolicyGrant: false,
      },
      runtimeState: { emergencyPausedAt: new Date(), emergencyPausedBy: "u1" },
    }),
  );
  assert.equal(readTrace.outcome, "allow");
  assert.equal(readTrace.decidingLayer, "read_only");

  const excludedTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: blockingPolicy,
      action: {
        name: "workspace.approval.approve",
        plugin: "workspace",
        mutation: true,
        riskTier: "admin",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        governanceExcluded: true,
        governanceCategories: [],
        allowPolicyGrant: false,
      },
      runtimeState: { emergencyPausedAt: new Date(), emergencyPausedBy: "u1" },
    }),
  );
  assert.equal(excludedTrace.outcome, "allow");
  assert.equal(excludedTrace.decidingLayer, "excluded");
});

test("evaluateApprovalPolicy: Layer 2 blocks disabled identity, explicit deny, MCP schema drift, and Emergency Pause for non-user actors", () => {
  const disabledTrace = evaluateApprovalPolicy(
    baseEvalInput({
      actor: {
        requesterKind: "agent",
        requesterId: "agent:newsletter",
        identityEnabled: false,
      },
    }),
  );
  assert.equal(disabledTrace.outcome, "block");
  assert.equal(disabledTrace.decidingLayer, "disabled_identity");

  const denyTrace = evaluateApprovalPolicy(
    baseEvalInput({ agentAutonomyDecision: "deny" }),
  );
  assert.equal(denyTrace.outcome, "block");
  assert.equal(denyTrace.decidingLayer, "explicit_deny");

  const driftTrace = evaluateApprovalPolicy(
    baseEvalInput({
      externalTool: {
        installationId: "inst-1",
        toolName: "send_mail",
        schemaHash: "sha-1",
        requiresReconfirmation: true,
      },
    }),
  );
  assert.equal(driftTrace.outcome, "block");
  assert.equal(driftTrace.decidingLayer, "schema_drift");

  // Emergency pause blocks agent, personal_ai, and automation, even with a matching Trust Grant.
  for (const kind of ["agent", "personal_ai", "automation"] as const) {
    const pausedTrace = evaluateApprovalPolicy(
      baseEvalInput({
        policy: ApprovalPolicyConfigurationV2.parse({
          ...DEFAULT_APPROVAL_POLICY_V2,
          trustGrants: [makeGrant()],
        }),
        actor: {
          requesterKind: kind,
          requesterId: kind === "agent" ? "agent:newsletter" : "actor-1",
          agentId: kind === "agent" ? "agent:newsletter" : null,
          hasApprovedBy: false,
        },
        runtimeState: {
          emergencyPausedAt: new Date("2026-12-18T11:00:00.000Z"),
          emergencyPausedBy: "owner-1",
        },
      }),
    );
    assert.equal(pausedTrace.outcome, "block", kind);
    assert.equal(pausedTrace.decidingLayer, "emergency_pause", kind);
    assert.equal(pausedTrace.requiredApproverRole, "owner_only", kind);
    assert.equal(pausedTrace.requireFourEyes, true, kind);
  }

  // Interactive user without forceApproval is not blocked by Emergency Pause.
  const userTrace = evaluateApprovalPolicy(
    baseEvalInput({
      action: {
        name: "crm.company.create",
        plugin: "crm",
        mutation: true,
        riskTier: "internal_write",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: [],
        allowPolicyGrant: false,
      },
      actor: {
        requesterKind: "user",
        requesterId: "owner-1",
        userId: "owner-1",
        hasApprovedBy: false,
      },
      runtimeState: {
        emergencyPausedAt: new Date("2026-12-18T11:00:00.000Z"),
        emergencyPausedBy: "owner-1",
      },
    }),
  );
  assert.equal(userTrace.outcome, "allow");
  assert.equal(userTrace.decidingLayer, "default_allow");
});

test("evaluateApprovalPolicy: Locked Security Floor (admin, alwaysRequireAgentApproval && !allowPolicyGrant, forceApproval) cannot be relaxed by Trust Grants", () => {
  const adminGrant = makeGrant({ action: "workspace.member.remove" });
  const adminTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ApprovalPolicyConfigurationV2.parse({
        ...DEFAULT_APPROVAL_POLICY_V2,
        trustGrants: [adminGrant],
      }),
      action: {
        name: "workspace.member.remove",
        plugin: "workspace",
        mutation: true,
        riskTier: "admin",
        externalSend: false,
        alwaysRequireAgentApproval: true,
        governanceExcluded: false,
        governanceCategories: ["destructive"],
        allowPolicyGrant: false,
      },
      agentAutonomyDecision: "approve",
    }),
  );
  assert.equal(adminTrace.outcome, "require_approval");
  assert.equal(adminTrace.decidingLayer, "locked_floor");
  assert.equal(adminTrace.matchedGrantId, null);

  // alwaysRequireAgentApproval=true WITHOUT allowPolicyGrant=true stays on locked floor.
  const mandatoryGrant = makeGrant({ action: "billing.invoice.void" });
  const mandatoryTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ApprovalPolicyConfigurationV2.parse({
        ...DEFAULT_APPROVAL_POLICY_V2,
        trustGrants: [mandatoryGrant],
      }),
      action: {
        name: "billing.invoice.void",
        plugin: "billing",
        mutation: true,
        riskTier: "external_effect",
        externalSend: false,
        alwaysRequireAgentApproval: true,
        governanceExcluded: false,
        governanceCategories: ["money_movement"],
        allowPolicyGrant: false,
      },
    }),
  );
  assert.equal(mandatoryTrace.outcome, "require_approval");
  assert.equal(mandatoryTrace.decidingLayer, "locked_floor");
  assert.equal(mandatoryTrace.matchedGrantId, null);

  // forceApproval=true cannot be relaxed by Trust Grants (for both user and agent).
  const forcedUserTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ApprovalPolicyConfigurationV2.parse({
        ...DEFAULT_APPROVAL_POLICY_V2,
        trustGrants: [makeGrant()],
      }),
      actor: {
        requesterKind: "user",
        requesterId: "owner-1",
        userId: "owner-1",
        forceApproval: true,
      },
    }),
  );
  assert.equal(forcedUserTrace.outcome, "require_approval");
  assert.equal(forcedUserTrace.decidingLayer, "locked_floor");
  assert.equal(forcedUserTrace.matchedGrantId, null);

  const forcedAgentTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ApprovalPolicyConfigurationV2.parse({
        ...DEFAULT_APPROVAL_POLICY_V2,
        humanConfirmationForAiSends: false,
        trustGrants: [makeGrant({ action: "p0mod.internalAutoOnly" })],
      }),
      action: {
        name: "p0mod.internalAutoOnly",
        plugin: "p0mod",
        mutation: true,
        riskTier: "internal_write",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: [],
        allowPolicyGrant: true,
      },
      actor: {
        requesterKind: "agent",
        requesterId: "agent:newsletter",
        agentId: "agent:newsletter",
        forceApproval: true,
      },
      agentAutonomyDecision: "auto",
    }),
  );
  assert.equal(forcedAgentTrace.outcome, "require_approval");
  assert.equal(forcedAgentTrace.decidingLayer, "locked_floor");
  assert.equal(forcedAgentTrace.matchedGrantId, null);

  for (const kind of ["personal_ai", "automation"] as const) {
    const forcedNonUser = evaluateApprovalPolicy(
      baseEvalInput({
        policy: ApprovalPolicyConfigurationV2.parse({
          ...DEFAULT_APPROVAL_POLICY_V2,
          humanConfirmationForAiSends: false,
          trustGrants: [makeGrant({ action: "p0mod.internalAutoOnly" })],
        }),
        action: {
          name: "p0mod.internalAutoOnly",
          plugin: "p0mod",
          mutation: true,
          riskTier: "internal_write",
          externalSend: false,
          alwaysRequireAgentApproval: false,
          governanceExcluded: false,
          governanceCategories: [],
          allowPolicyGrant: true,
        },
        actor: {
          requesterKind: kind,
          requesterId: `${kind}-1`,
          personalTokenId: kind === "personal_ai" ? "tok-1" : null,
          automationRuleId: kind === "automation" ? "rule-1" : null,
          forceApproval: true,
        },
      }),
    );
    assert.equal(forcedNonUser.outcome, "require_approval", kind);
    assert.equal(forcedNonUser.decidingLayer, "locked_floor", kind);
    assert.equal(forcedNonUser.matchedGrantId, null, kind);
  }

  // riskTier === "admin" with alwaysRequireAgentApproval: false classifies as "locked_floor"
  // for agent and automation requesters across both "auto" and "approve" agent policies
  // even with humanConfirmationForAiSends=false, whereas personal_ai executes directly
  // (ADR 0075) unless gated by ExtraChecks or forceApproval.
  for (const agentDecision of ["auto", "approve"] as const) {
    const adminAgentTrace = evaluateApprovalPolicy(
      baseEvalInput({
        policy: ApprovalPolicyConfigurationV2.parse({
          ...DEFAULT_APPROVAL_POLICY_V2,
          humanConfirmationForAiSends: false,
          trustGrants: [makeGrant({ action: "p0mod.adminOp" })],
        }),
        action: {
          name: "p0mod.adminOp",
          plugin: "p0mod",
          mutation: true,
          riskTier: "admin",
          externalSend: false,
          alwaysRequireAgentApproval: false,
          governanceExcluded: false,
          governanceCategories: [],
          allowPolicyGrant: true,
        },
        actor: {
          requesterKind: "agent",
          requesterId: "agent:newsletter",
          agentId: "agent:newsletter",
        },
        agentAutonomyDecision: agentDecision,
      }),
    );
    assert.equal(adminAgentTrace.outcome, "require_approval", agentDecision);
    assert.equal(adminAgentTrace.decidingLayer, "locked_floor", agentDecision);
    assert.equal(adminAgentTrace.matchedGrantId, null, agentDecision);
  }

  const adminAutomationTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ApprovalPolicyConfigurationV2.parse({
        ...DEFAULT_APPROVAL_POLICY_V2,
        humanConfirmationForAiSends: false,
      }),
      action: {
        name: "p0mod.adminOp",
        plugin: "p0mod",
        mutation: true,
        riskTier: "admin",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: [],
        allowPolicyGrant: false,
      },
      actor: {
        requesterKind: "automation",
        requesterId: "automation-1",
      },
    }),
  );
  assert.equal(adminAutomationTrace.outcome, "require_approval");
  assert.equal(adminAutomationTrace.decidingLayer, "locked_floor");

  const adminPersonalAiTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ApprovalPolicyConfigurationV2.parse({
        ...DEFAULT_APPROVAL_POLICY_V2,
        humanConfirmationForAiSends: false,
      }),
      action: {
        name: "p0mod.adminOp",
        plugin: "p0mod",
        mutation: true,
        riskTier: "admin",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: [],
        allowPolicyGrant: false,
      },
      actor: {
        requesterKind: "personal_ai",
        requesterId: "personal_ai-1",
        personalTokenId: "tok-1",
      },
    }),
  );
  assert.equal(adminPersonalAiTrace.outcome, "allow");
  assert.equal(adminPersonalAiTrace.decidingLayer, "default_allow");

  const adminPersonalAiForcedTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ApprovalPolicyConfigurationV2.parse({
        ...DEFAULT_APPROVAL_POLICY_V2,
        humanConfirmationForAiSends: false,
      }),
      action: {
        name: "p0mod.adminOp",
        plugin: "p0mod",
        mutation: true,
        riskTier: "admin",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: [],
        allowPolicyGrant: false,
      },
      actor: {
        requesterKind: "personal_ai",
        requesterId: "personal_ai-1",
        personalTokenId: "tok-1",
        forceApproval: true,
      },
    }),
  );
  assert.equal(adminPersonalAiForcedTrace.outcome, "require_approval");
  assert.equal(adminPersonalAiForcedTrace.decidingLayer, "locked_floor");

  const adminPersonalAiExtraCheckTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ApprovalPolicyConfigurationV2.parse({
        ...DEFAULT_APPROVAL_POLICY_V2,
        humanConfirmationForAiSends: false,
        extraChecks: [
          makeExtraCheck({
            id: "pai-admin-check",
            actions: ["p0mod.adminOp"],
            effect: "require_approval",
          }),
        ],
      }),
      action: {
        name: "p0mod.adminOp",
        plugin: "p0mod",
        mutation: true,
        riskTier: "admin",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: [],
        allowPolicyGrant: false,
      },
      actor: {
        requesterKind: "personal_ai",
        requesterId: "personal_ai-1",
        personalTokenId: "tok-1",
      },
    }),
  );
  assert.equal(adminPersonalAiExtraCheckTrace.outcome, "require_approval");
  assert.equal(
    adminPersonalAiExtraCheckTrace.decidingLayer,
    "extra_check_approval",
  );
});

test("evaluateApprovalPolicy: Extra Checks compose mathematically (block > require, OR fourEyes, intersection approverRole, min TTL) and override Trust Grants", () => {
  const policy = ApprovalPolicyConfigurationV2.parse({
    schemaVersion: 2,
    humanConfirmationForAiSends: false,
    fourEyesApproval: false,
    extraChecks: [
      makeExtraCheck({
        id: "rule-spend-ttl",
        name: "High spend review",
        governanceCategories: ["spend"],
        conditions: { minAmountMinor: 100_00, currency: "usd" },
        effect: "require_approval",
        approverEligibility: "any_approver",
        requireFourEyes: false,
        expiresAfterHours: 48,
      }),
      makeExtraCheck({
        id: "rule-owner-4eyes",
        name: "Owner + 4-eyes for billing",
        modules: ["billing"],
        effect: "require_approval",
        approverEligibility: "owner_only",
        requireFourEyes: true,
        expiresAfterHours: 12,
      }),
      makeExtraCheck({
        id: "rule-disabled",
        name: "Disabled block",
        enabled: false,
        effect: "block",
      }),
      makeExtraCheck({
        id: "rule-block-huge",
        name: "Block huge spend",
        governanceCategories: ["spend"],
        conditions: { minAmountMinor: 1_000_000 },
        effect: "block",
      }),
    ],
    trustGrants: [makeGrant({ action: "billing.invoice.send" })],
  });

  // Composition across rule-spend-ttl and rule-owner-4eyes:
  // - Extra check blocks Trust Grant relaxation
  // - requireFourEyes = false || true => true
  // - requiredApproverRole = any_approver ∩ owner_only => owner_only
  // - expiresAfterHours = min(48, 12) => 12
  const composedTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy,
      action: {
        name: "billing.invoice.send",
        plugin: "billing",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: ["spend", "external_send"],
        allowPolicyGrant: true,
      },
      facts: { amountMinor: 250_00, currency: "USD" },
    }),
  );
  assert.equal(composedTrace.outcome, "require_approval");
  assert.equal(composedTrace.decidingLayer, "extra_check_approval");
  assert.deepEqual(composedTrace.matchedExtraCheckIds, [
    "rule-spend-ttl",
    "rule-owner-4eyes",
  ]);
  assert.equal(composedTrace.matchedGrantId, null);
  assert.equal(composedTrace.requireFourEyes, true);
  assert.equal(composedTrace.requiredApproverRole, "owner_only");
  assert.equal(composedTrace.expiresAfterHours, 12);

  // Matching block rule overrides require_approval and grants.
  const blockedTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy,
      action: {
        name: "billing.invoice.send",
        plugin: "billing",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: ["spend"],
        allowPolicyGrant: true,
      },
      facts: { amountMinor: 2_000_000, currency: "USD" },
    }),
  );
  assert.equal(blockedTrace.outcome, "block");
  assert.equal(blockedTrace.decidingLayer, "extra_check_block");
  assert.equal(blockedTrace.requiredApproverRole, "owner_only");
  assert.equal(blockedTrace.requireFourEyes, true);

  // Pinned installedExternalTools matches only exact (installationId, toolName, schemaHash).
  const extPolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    humanConfirmationForAiSends: false,
    extraChecks: [
      makeExtraCheck({
        id: "ext-pin",
        name: "Pinned external tool",
        installedExternalTools: [
          {
            installationId: "inst-1",
            toolName: "post_message",
            schemaHash: "hash-v1",
          },
        ],
        effect: "require_approval",
        approverEligibility: "owner_only",
      }),
    ],
  });
  const extMatch = evaluateApprovalPolicy(
    baseEvalInput({
      policy: extPolicy,
      action: {
        name: "workspace.externalTool.invoke",
        plugin: "workspace",
        mutation: true,
        riskTier: "external_effect",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: [],
        allowPolicyGrant: false,
      },
      externalTool: {
        installationId: "inst-1",
        toolName: "post_message",
        schemaHash: "hash-v1",
        defaultApproval: "auto",
      },
    }),
  );
  assert.equal(extMatch.outcome, "require_approval");
  assert.equal(extMatch.decidingLayer, "extra_check_approval");
  assert.deepEqual(extMatch.matchedExtraCheckIds, ["ext-pin"]);

  const extMismatch = evaluateApprovalPolicy(
    baseEvalInput({
      policy: extPolicy,
      action: {
        name: "workspace.externalTool.invoke",
        plugin: "workspace",
        mutation: true,
        riskTier: "external_effect",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: [],
        allowPolicyGrant: false,
      },
      externalTool: {
        installationId: "inst-1",
        toolName: "post_message",
        schemaHash: "hash-v2",
        defaultApproval: "auto",
      },
    }),
  );
  assert.equal(extMismatch.outcome, "allow");
  assert.deepEqual(extMismatch.matchedExtraCheckIds, []);
});

test("evaluateApprovalPolicy: Agent actionOverride and External Tool defaultApproval remain un-relaxable ceilings over Trust Grants", () => {
  const policyWithGrant = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [
      makeGrant({ action: "workspace.externalTool.invoke" }),
      makeGrant({ id: "grant-2", action: "broadcasts.campaign.schedule" }),
    ],
  });

  // External tool defaultApproval="always_approve" cannot be relaxed by a grant.
  const extCeiling = evaluateApprovalPolicy(
    baseEvalInput({
      policy: policyWithGrant,
      action: {
        name: "workspace.externalTool.invoke",
        plugin: "workspace",
        mutation: true,
        riskTier: "external_effect",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: [],
        allowPolicyGrant: true,
      },
      externalTool: {
        installationId: "inst-1",
        toolName: "wire_funds",
        schemaHash: "h1",
        defaultApproval: "always_approve",
      },
    }),
  );
  assert.equal(extCeiling.outcome, "require_approval");
  assert.equal(extCeiling.decidingLayer, "external_tool_ceiling");
  assert.equal(extCeiling.matchedGrantId, null);

  // Per-agent action override="approve" cannot be relaxed by a grant.
  const agentCeiling = evaluateApprovalPolicy(
    baseEvalInput({
      policy: policyWithGrant,
      agentAutonomyDecision: "approve",
      agentActionOverride: "approve",
    }),
  );
  assert.equal(agentCeiling.outcome, "require_approval");
  assert.equal(agentCeiling.decidingLayer, "agent_ceiling");
  assert.equal(agentCeiling.matchedGrantId, null);
});

test("evaluateApprovalPolicy: Trust Grants enforce allowPolicyGrant, grantStates pause/breaker, expiry, schedule/trigger/pinnedScope/budget isolation, and deterministic tie-break", () => {
  const schedId = randomUUID();
  const defHash = "hash-sched-v1-0123456789";
  const audHash = "hash-audience-a-0123456789";

  const grantAuto = makeGrant({
    id: "grant-b",
    mode: "auto",
    actor: {
      kind: "schedule",
      scheduleId: schedId,
      scheduleDefinitionHash: defHash,
    },
    pinnedScope: {
      audienceDefinitionHash: audHash,
      senderIds: ["sender-1"],
      allowedRecipientScope: "pinned_audience",
    },
    budget: { maxRecipientsPerExecution: 500 },
  });
  const grantVeto = makeGrant({
    id: "grant-a",
    mode: "veto_window",
    vetoWindowMinutes: 30,
    actor: {
      kind: "schedule",
      scheduleId: schedId,
      scheduleDefinitionHash: defHash,
    },
    pinnedScope: {
      audienceDefinitionHash: audHash,
      senderIds: ["sender-1"],
      allowedRecipientScope: "pinned_audience",
    },
    budget: { maxRecipientsPerExecution: 500 },
  });

  const policy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    humanConfirmationForAiSends: true,
    fourEyesApproval: true,
    trustGrants: [grantAuto, grantVeto],
  });

  const matchingInput = baseEvalInput({
    policy,
    actor: {
      requesterKind: "agent",
      requesterId: "agent:newsletter",
      agentId: "agent:newsletter",
      scheduleId: schedId,
      scheduleDefinitionHash: defHash,
      triggerKind: "cron",
    },
    facts: {
      audienceDefinitionHash: audHash,
      senderId: "sender-1",
      recipientCount: 120,
    },
  });

  // Deterministic tie-break picks grant-a (< grant-b) => veto_window.
  const vetoRes = evaluateApprovalPolicy(matchingInput);
  assert.equal(vetoRes.outcome, "veto_window");
  assert.equal(vetoRes.decidingLayer, "trust_grant");
  assert.equal(vetoRes.matchedGrantId, "grant-a");
  assert.equal(vetoRes.vetoWindowMinutes, 30);

  // Pausing grant-a in workspace_grant_state skips it and falls through to grant-b (auto).
  const grantStates = new Map<
    string,
    { pausedAt?: Date | null; autoPausedByBreaker?: boolean }
  >([["grant-a", { pausedAt: new Date("2026-12-18T11:30:00.000Z") }]]);
  const autoRes = evaluateApprovalPolicy({ ...matchingInput, grantStates });
  assert.equal(autoRes.outcome, "allow");
  assert.equal(autoRes.decidingLayer, "trust_grant");
  assert.equal(autoRes.matchedGrantId, "grant-b");
  assert.equal(autoRes.requireFourEyes, false);

  // Circuit breaker on grant-b also pauses it -> falls back to require_approval.
  grantStates.set("grant-b", { autoPausedByBreaker: true });
  const bothPaused = evaluateApprovalPolicy({ ...matchingInput, grantStates });
  assert.equal(bothPaused.outcome, "require_approval");
  assert.equal(bothPaused.decidingLayer, "workspace_guardrail");
  assert.equal(bothPaused.matchedGrantId, null);

  // Wrong scheduleDefinitionHash, wrong audienceDefinitionHash, wrong senderId, or exceeded maxRecipientsPerExecution -> require_approval.
  for (const [label, mutated] of [
    [
      "edited schedule prompt",
      {
        actor: {
          ...matchingInput.actor,
          scheduleDefinitionHash: "hash-edited-prompt-0123456789",
        },
      },
    ],
    [
      "audience B",
      {
        facts: {
          ...matchingInput.facts,
          audienceDefinitionHash: "hash-audience-b-0123456789",
        },
      },
    ],
    [
      "other sender",
      { facts: { ...matchingInput.facts, senderId: "sender-other" } },
    ],
    [
      "over recipient cap",
      { facts: { ...matchingInput.facts, recipientCount: 501 } },
    ],
    [
      "expired grant",
      { now: new Date("2027-02-01T00:00:00.000Z") },
    ],
    [
      "allowPolicyGrant=false",
      { action: { ...matchingInput.action, allowPolicyGrant: false } },
    ],
  ] as const) {
    const res = evaluateApprovalPolicy({ ...matchingInput, ...mutated });
    assert.equal(res.outcome, "require_approval", label);
    assert.equal(res.matchedGrantId, null, label);
  }

  // automation_rule grant must NOT match a scheduled execution even with same ruleId.
  const ruleOnlyPolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [
      makeGrant({
        id: "rule-only",
        actor: {
          kind: "automation_rule",
          ruleId: "rule-1",
          definitionHash: "hash-auto-rule-v1-0123456789",
        },
      }),
    ],
  });
  const scheduledAutomationAttempt = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ruleOnlyPolicy,
      actor: {
        requesterKind: "automation",
        requesterId: "rule-1",
        automationRuleId: "rule-1",
        scheduleId: schedId,
      },
    }),
  );
  assert.equal(scheduledAutomationAttempt.outcome, "require_approval");
  assert.equal(scheduledAutomationAttempt.matchedGrantId, null);

  // agent grant pinned to triggerKind="cron" must NOT match triggerKind="manual".
  const cronAgentPolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [
      makeGrant({
        id: "cron-agent",
        actor: {
          kind: "agent",
          agentId: "agent:newsletter",
          triggerKind: "cron",
        },
      }),
    ],
  });
  const manualRunAttempt = evaluateApprovalPolicy(
    baseEvalInput({
      policy: cronAgentPolicy,
      actor: {
        requesterKind: "agent",
        requesterId: "agent:newsletter",
        agentId: "agent:newsletter",
        triggerKind: "manual",
      },
    }),
  );
  assert.equal(manualRunAttempt.outcome, "require_approval");
  assert.equal(manualRunAttempt.matchedGrantId, null);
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
): Promise<Principal> {
  const id = randomUUID();
  const now = new Date();
  await db.insert(user).values({
    id,
    name: `P0 ${role}`,
    email: `${id}@example.test`,
    createdAt: now,
    updatedAt: now,
  });
  await setMembership(db, organizationId, id, role);
  return { organizationId, actor: { kind: "user", id }, permissions };
}

async function expectActionError(
  fn: () => Promise<unknown>,
  code: ActionError["code"],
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

function buildPhase0Platform(options: {
  automationStandingMemberId?: string;
  runLineage?: {
    scheduleId: string;
    scheduleRunId?: string;
    scheduleDefinitionHash: string;
    triggerKind: "cron" | "manual" | "resumed";
    responsibleMemberId: string;
  };
  runTriggererUserId?: string | null;
  externalTool?: ExternalToolDescriptor;
} = {}) {
  const plugins = new PluginRegistry();
  const configurations = new ConfigurationRegistry();
  const actions = new ActionRegistry(plugins);
  const attributes = new AttributeRegistry(plugins);
  const bus = new PostgresOutboxEventBus(db);
  const ports = new PortRegistry(plugins);
  const runtime = new ActionRuntime(db, actions, bus, ports);

  const testMod: ServerPlugin = {
    manifest: {
      name: "p0mod",
      version: "0.5.0",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["p0mod:write", "p0mod:admin"],
      publishes: [],
      subscribes: [],
      actions: [
        "p0mod.extSend",
        "p0mod.alwaysApprove",
        "p0mod.plainExt",
        "p0mod.internalAutoOnly",
        "p0mod.noAutoAction",
        "p0mod.noPaiAction",
        "p0mod.adminOp",
        "p0mod.adminPaiOp",
      ],
      provides: [
        ...(options.automationStandingMemberId ? [AutomationApprovalPort.key] : []),
        ...(options.runLineage ? [ScheduleLineagePort.key] : []),
        ...(options.runTriggererUserId !== undefined ? [AgentRunTriggererPort.key] : []),
        ...(options.externalTool ? [ExternalToolPort.key] : []),
      ],
    },
    install({ actions: reg, ports: portReg }) {
      if (options.automationStandingMemberId) {
        const memberId = options.automationStandingMemberId;
        portReg.provide("p0mod", AutomationApprovalPort, {
          standing: async () => ({
            ok: true,
            responsibleMemberId: memberId,
            permissions: ["p0mod:write", "connection:manage"],
          }),
        });
      }
      if (options.runLineage) {
        const lineage = options.runLineage;
        portReg.provide("p0mod", ScheduleLineagePort, {
          lookupRunLineage: async () => lineage,
        });
      }
      if (options.runTriggererUserId !== undefined) {
        const triggererUserId = options.runTriggererUserId;
        portReg.provide("p0mod", AgentRunTriggererPort, {
          lookupTriggererUserId: async () => triggererUserId,
        });
      }
      if (options.externalTool) {
        const tool = options.externalTool;
        portReg.provide("p0mod", ExternalToolPort, {
          listEnabledTools: async () => [tool],
          findTool: async (_db, _org, slug, name) =>
            slug === tool.appSlug && name === tool.toolName ? tool : null,
          executeReadTool: async () => ({ ok: true, result: {} }),
          enqueueWriteExecutionInTx: async (ctx, input) => ({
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
          }),
          getExecutionStatus: async () => null,
          listDynamicAutomationEvents: async () => [],
        });
      }

      reg.register("p0mod", {
        name: "p0mod.extSend",
        description: "External send with editable subject/body",
        permission: "p0mod:write",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        agentInvocable: true,
        personalAiCallable: true,
        automationCallable: true,
        editableApprovalFields: ["subject", "body"],
        input: z.strictObject({
          to: z.string().min(1),
          subject: z.string().min(1),
          body: z.string().min(1),
          internalFlag: z.boolean().optional(),
        }),
        output: z.strictObject({ ok: z.literal(true) }),
        handler: async () => ({ ok: true as const }),
      });

      reg.register("p0mod", {
        name: "p0mod.alwaysApprove",
        description: "Always requires direct human approval",
        permission: "p0mod:write",
        mutation: true,
        riskTier: "external_effect",
        externalSend: false,
        alwaysRequireAgentApproval: true,
        agentInvocable: true,
        personalAiCallable: true,
        input: z.strictObject({ target: z.string().min(1) }),
        output: z.strictObject({ ok: z.literal(true) }),
        handler: async () => ({ ok: true as const }),
      });

      reg.register("p0mod", {
        name: "p0mod.plainExt",
        description: "External effect without externalSend or alwaysRequireAgentApproval",
        permission: "p0mod:write",
        mutation: true,
        riskTier: "external_effect",
        externalSend: false,
        alwaysRequireAgentApproval: false,
        agentInvocable: true,
        personalAiCallable: true,
        input: z.strictObject({ target: z.string().min(1) }),
        output: z.strictObject({ ok: z.literal(true) }),
        handler: async () => ({ ok: true as const }),
      });

      reg.register("p0mod", {
        name: "p0mod.internalAutoOnly",
        description: "Internal write callable by automation",
        permission: "p0mod:write",
        mutation: true,
        riskTier: "internal_write",
        automationCallable: true,
        agentInvocable: true,
        input: z.strictObject({ note: z.string().min(1) }),
        output: z.strictObject({ ok: z.literal(true) }),
        handler: async () => ({ ok: true as const }),
      });

      reg.register("p0mod", {
        name: "p0mod.noAutoAction",
        description: "Explicitly not callable by automations",
        permission: "p0mod:write",
        mutation: true,
        riskTier: "internal_write",
        automationCallable: false,
        input: z.strictObject({ note: z.string().min(1) }),
        output: z.strictObject({ ok: z.literal(true) }),
        handler: async () => ({ ok: true as const }),
      });

      reg.register("p0mod", {
        name: "p0mod.noPaiAction",
        description: "Explicitly not callable or resolvable by Personal AI",
        permission: "p0mod:write",
        mutation: true,
        riskTier: "internal_write",
        personalAiCallable: false,
        input: z.strictObject({ note: z.string().min(1) }),
        output: z.strictObject({ ok: z.literal(true) }),
        handler: async () => ({ ok: true as const }),
      });

      reg.register("p0mod", {
        name: "p0mod.adminOp",
        description: "Admin action defaulting automationCallable=false",
        permission: "p0mod:admin",
        mutation: true,
        riskTier: "admin",
        input: z.strictObject({ note: z.string().min(1) }),
        output: z.strictObject({ ok: z.literal(true) }),
        handler: async () => ({ ok: true as const }),
      });

      reg.register("p0mod", {
        name: "p0mod.adminPaiOp",
        description: "Explicitly personalAiCallable admin action (ADR 0075)",
        permission: "p0mod:admin",
        mutation: true,
        riskTier: "admin",
        personalAiCallable: true,
        alwaysRequireAgentApproval: false,
        input: z.strictObject({ note: z.string().min(1) }),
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
    });
  }

  return { actions, configurations, bus, ports, runtime };
}

test(
  "P0 #1: automationCallable blocks automations from resolving approvals, publishing policy, and calling non-automationCallable actions",
  { skip },
  async () => {
    const orgId = randomUUID();
    const { actions, runtime } = buildPhase0Platform();
    const owner = await seedMember(orgId, "owner", [
      "agent:manage",
      "configuration:publish",
      "p0mod:write",
      "p0mod:admin",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);

    const pending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.extSend",
        { to: "a@example.test", subject: "Hello", body: "World" },
        { ...owner, forceApproval: true },
        randomUUID(),
      ),
    );

    const automationPrincipal: Principal = {
      organizationId: orgId,
      actor: {
        kind: "user",
        id: owner.actor.id,
        automation: { id: randomUUID(), revisionId: randomUUID() },
      },
      permissions: owner.permissions,
    };

    for (const [action, input] of [
      ["workspace.approval.approve", { id: pending.approvalId, expectedVersion: 1 }],
      ["workspace.approval.reject", { id: pending.approvalId, expectedVersion: 1 }],
      [
        "workspace.approval.edit",
        {
          id: pending.approvalId,
          expectedVersion: 1,
          input: { to: "a@example.test", subject: "Hi", body: "Edited" },
        },
      ],
      ["workspace.approval.batchApprove", { ids: [pending.approvalId] }],
      ["workspace.approval.batchReject", { ids: [pending.approvalId] }],
      [
        "workspace.approval.policy.publish",
        {
          content: {
            humanConfirmationForAiSends: false,
            fourEyesApproval: false,
          },
          expectedRevision: null,
        },
      ],
      ["p0mod.noAutoAction", { note: "blocked" }],
      ["p0mod.adminOp", { note: "blocked" }],
    ] as const) {
      await expectActionError(
        () => runtime.execute(action, input, automationPrincipal, randomUUID()),
        "FORBIDDEN",
      );
    }

    // Even direct liveApprover check inside a transaction refuses automation actors.
    await db.transaction(async (tx) => {
      await expectActionError(
        () =>
          liveApprover(
            {},
            {
              ...automationPrincipal,
              tx,
            },
          ),
        "FORBIDDEN",
      );
    });

    // Actions explicitly marked automationCallable: true succeed for automations.
    const autoOk = (await runtime.execute(
      "p0mod.internalAutoOnly",
      { note: "allowed" },
      automationPrincipal,
      randomUUID(),
    )) as { ok: boolean };
    assert.equal(autoOk.ok, true);

    void actions;
  },
);

test(
  "P0 #2: assertFourEyes blocks responsible-human self-approval across user, personal_ai, agent, automation, and runner checkpoints before checkpoint branch",
  { skip },
  async () => {
    const orgId = randomUUID();
    const ownerA = await seedMember(orgId, "owner", [
      "agent:manage",
      "configuration:publish",
      "p0mod:write",
      APPROVAL_READ,
      APPROVAL_MANAGE,
      APPROVAL_CHECKPOINT,
    ]);
    const ownerB = await seedMember(orgId, "owner", [
      "p0mod:write",
      APPROVAL_READ,
      APPROVAL_MANAGE,
      APPROVAL_CHECKPOINT,
    ]);
    const editorA = await seedMember(orgId, "editor", [
      "p0mod:write",
      APPROVAL_READ,
      APPROVAL_MANAGE,
      APPROVAL_CHECKPOINT,
    ]);

    const scheduleId = randomUUID();
    const { runtime } = buildPhase0Platform({
      automationStandingMemberId: ownerA.actor.id,
      runLineage: {
        scheduleId,
        scheduleRunId: randomUUID(),
        scheduleDefinitionHash: "sched-hash-0123456789",
        triggerKind: "cron",
        responsibleMemberId: editorA.actor.id,
      },
    });

    await runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: true,
          extraChecks: [],
          trustGrants: [],
        },
        expectedRevision: null,
      },
      ownerA,
      randomUUID(),
    );

    const agentId = `agent:four-eyes-${randomUUID().slice(0, 8)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Four Eyes Agent",
        description: "Owned by ownerA",
        responsibleUserId: ownerA.actor.id,
      },
      ownerA,
      randomUUID(),
    );

    // 1. User requester: ownerA cannot approve own request; ownerB can.
    const userPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.extSend",
        { to: "u@example.test", subject: "User", body: "Body" },
        ownerA,
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: userPending.approvalId, expectedVersion: 1 },
          ownerA,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    const ownerBPersonalAi: Principal = {
      organizationId: orgId,
      actor: {
        kind: "user",
        id: ownerB.actor.id,
        personalAi: { tokenId: "tok-b", name: "PAI B", authMethod: "token" },
      },
      permissions: ownerB.permissions,
    };
    // Personal AI can never satisfy Four-Eyes even for a different user.
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: userPending.approvalId, expectedVersion: 1 },
          ownerBPersonalAi,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    const userApproved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: userPending.approvalId, expectedVersion: 1 },
        ownerB,
        randomUUID(),
      ),
    );
    assert.equal(userApproved.status, "approved");

    // 2. Personal AI requester (ownerA): ownerA cannot self-approve; ownerB can.
    const tokAId = "tok-a";
    await db.insert(personalMcpTokens).values({
      organizationId: orgId,
      id: tokAId,
      userId: ownerA.actor.id,
      name: "PAI A",
      authMethod: "token",
      secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
    });
    const ownerAPersonalAi: Principal = {
      organizationId: orgId,
      actor: {
        kind: "user",
        id: ownerA.actor.id,
        personalAi: { tokenId: tokAId, name: "PAI A", authMethod: "token" },
      },
      permissions: ownerA.permissions,
    };
    const paiPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.extSend",
        { to: "p@example.test", subject: "PAI", body: "Body" },
        ownerAPersonalAi,
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: paiPending.approvalId, expectedVersion: 1 },
          ownerA,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    await runtime.execute(
      "workspace.approval.approve",
      { id: paiPending.approvalId, expectedVersion: 1 },
      ownerB,
      randomUUID(),
    );

    // 3. Agent requester (run without schedule -> ownerUserId is ownerA; run with schedule lineage -> editorA).
    const agentRunPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.extSend",
        { to: "ag@example.test", subject: "Agent", body: "Body" },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: agentId, runId: "run-scheduled-1" },
          permissions: ["p0mod:write"],
        },
        randomUUID(),
      ),
    );
    // Lineage says editorA triggered/owns the schedule, and agent owner is ownerA: BOTH are blocked!
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: agentRunPending.approvalId, expectedVersion: 1 },
          editorA,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: agentRunPending.approvalId, expectedVersion: 1 },
          ownerA,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    await runtime.execute(
      "workspace.approval.approve",
      { id: agentRunPending.approvalId, expectedVersion: 1 },
      ownerB,
      randomUUID(),
    );

    // 4. Automation requester (AutomationApprovalPort responsibleMemberId = ownerA): ownerA cannot self-approve.
    const autoPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.extSend",
        { to: "au@example.test", subject: "Auto", body: "Body" },
        {
          organizationId: orgId,
          actor: {
            kind: "user",
            id: ownerB.actor.id,
            automation: { id: randomUUID(), revisionId: randomUUID() },
          },
          permissions: ["p0mod:write"],
        },
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: autoPending.approvalId, expectedVersion: 1 },
          ownerA,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    await runtime.execute(
      "workspace.approval.approve",
      { id: autoPending.approvalId, expectedVersion: 1 },
      ownerB,
      randomUUID(),
    );

    // 5. Runner step checkpoint: assertFourEyes MUST run BEFORE the checkpoint branch!
    const checkpoint = {
      pipelineId: "p0-pipeline",
      stepIndex: 0,
      totalSteps: 2,
      stepTitle: "Deploy",
      commandPreview: "echo deploy",
      remainingSteps: [],
      resumeContext: {},
    };
    const editorCp = (await runtime.execute(
      "workspace.approval.requestCheckpoint",
      { checkpoint },
      editorA,
      randomUUID(),
    )) as { approvalId: string };
    // editorA cannot self-approve their own checkpoint under Four-Eyes.
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: editorCp.approvalId, expectedVersion: 1 },
          editorA,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    // Personal AI of ownerB cannot approve checkpoint.
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: editorCp.approvalId, expectedVersion: 1 },
          ownerBPersonalAi,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    const cpApproved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: editorCp.approvalId, expectedVersion: 1 },
        ownerB,
        randomUUID(),
      ),
    );
    assert.equal(cpApproved.checkpointState, "ready_to_resume");

    // Agent-requested checkpoint: ownerUserId (ownerA) cannot self-approve.
    const agentCp = (await runtime.execute(
      "workspace.approval.requestCheckpoint",
      { checkpoint },
      {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId, runId: "run-cp" },
        permissions: [APPROVAL_CHECKPOINT],
      },
      randomUUID(),
    )) as { approvalId: string };
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: agentCp.approvalId, expectedVersion: 1 },
          ownerA,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    await runtime.execute(
      "workspace.approval.approve",
      { id: agentCp.approvalId, expectedVersion: 1 },
      ownerB,
      randomUUID(),
    );
  },
);

test(
  "P0 #3: Personal AI hard floor refuses direct human confirmation gates (externalSend, alwaysRequireAgentApproval, owner_only, fourEyes, extraCheck, lockedFloor, externalToolCeiling, checkpoint, policy publish)",
  { skip },
  async () => {
    const orgId = randomUUID();
    const { runtime } = buildPhase0Platform({
      externalTool: {
        appId: randomUUID(),
        appSlug: "slack",
        appName: "Slack",
        toolName: "post_msg",
        canonicalName: "ext.slack.post_msg",
        mcpName: "slack_post_msg",
        description: "Post message",
        source: "mcp",
        riskTier: "external_effect",
        defaultApproval: "always_approve",
        inputSchema: { type: "object" },
        requiresReconfirmation: false,
      },
    });
    const owner = await seedMember(orgId, "owner", [
      "agent:manage",
      "configuration:publish",
      "p0mod:write",
      "connection:manage",
      APPROVAL_READ,
      APPROVAL_MANAGE,
      APPROVAL_CHECKPOINT,
    ]);
    const personalAiOwner: Principal = {
      organizationId: orgId,
      actor: {
        kind: "user",
        id: owner.actor.id,
        personalAi: { tokenId: "tok-floor", name: "Floor PAI", authMethod: "token" },
      },
      permissions: owner.permissions,
    };

    const agentId = `agent:floor-${randomUUID().slice(0, 8)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Floor Agent",
        description: "Tests PAI hard floor",
        responsibleUserId: owner.actor.id,
      },
      owner,
      randomUUID(),
    );
    const agentPrincipal: Principal = {
      organizationId: orgId,
      actor: { kind: "agent", id: agentId },
      permissions: ["p0mod:write", "connection:manage"],
    };

    // Policy publish is refused for Personal AI (personalAiCallable: false).
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.policy.publish",
          {
            content: {
              humanConfirmationForAiSends: true,
              fourEyesApproval: false,
            },
            expectedRevision: null,
          },
          personalAiOwner,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // Case 1: externalSend + humanConfirmationForAiSends=true
    const extSendPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.extSend",
        { to: "x@example.test", subject: "S", body: "B" },
        agentPrincipal,
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: extSendPending.approvalId, expectedVersion: 1 },
          personalAiOwner,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // Case 2: external_tool_ceiling (workspace.externalTool.invoke with defaultApproval="always_approve")
    const extToolPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "workspace.externalTool.invoke",
        { appSlug: "slack", toolName: "post_msg", input: { text: "hi" } },
        agentPrincipal,
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: extToolPending.approvalId, expectedVersion: 1 },
          personalAiOwner,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // Turn off humanConfirmationForAiSends, add Extra Checks for owner_only, requireFourEyes, and extra_check_approval.
    await runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: false,
          fourEyesApproval: false,
          extraChecks: [
            makeExtraCheck({
              id: "ec-owner",
              name: "Owner only",
              actions: ["p0mod.extSend"],
              effect: "require_approval",
              approverEligibility: "owner_only",
            }),
          ],
          trustGrants: [],
        },
        expectedRevision: null,
      },
      owner,
      randomUUID(),
    );

    // Case 3: alwaysRequireAgentApproval (even with externalSend=false and humanConfirmation=false)
    const alwaysApprovePending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.alwaysApprove",
        { target: "prod" },
        agentPrincipal,
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: alwaysApprovePending.approvalId, expectedVersion: 1 },
          personalAiOwner,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // Case 4: owner_only + extra_check_approval (even when PAI caller is workspace owner!)
    const ownerOnlyPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.extSend",
        { to: "y@example.test", subject: "OwnerOnly", body: "B" },
        agentPrincipal,
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: ownerOnlyPending.approvalId, expectedVersion: 1 },
          personalAiOwner,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // Case 5: locked_floor (forceApproval=true on non-externalSend action)
    const lockedPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.plainExt",
        { target: "locked" },
        { ...owner, forceApproval: true },
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: lockedPending.approvalId, expectedVersion: 1 },
          personalAiOwner,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // Case 6: runner checkpoint is always blocked for Personal AI even with fourEyes=false & humanConfirmation=false
    const cpPending = (await runtime.execute(
      "workspace.approval.requestCheckpoint",
      {
        checkpoint: {
          pipelineId: "p-pai",
          stepIndex: 0,
          totalSteps: 1,
          stepTitle: "Step",
          commandPreview: "ls",
          remainingSteps: [],
          resumeContext: {},
        },
      },
      owner,
      randomUUID(),
    )) as { approvalId: string };
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: cpPending.approvalId, expectedVersion: 1 },
          personalAiOwner,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // Case 7: Plain external_effect (decidingLayer="agent_ceiling", no floor/extraCheck/externalSend/fourEyes) CAN be resolved by Personal AI!
    const plainPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.plainExt",
        { target: "ok" },
        agentPrincipal,
        randomUUID(),
      ),
    );
    const plainApproved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: plainPending.approvalId, expectedVersion: 1 },
        personalAiOwner,
        randomUUID(),
      ),
    );
    assert.equal(plainApproved.status, "approved");
    assert.equal(plainApproved.policyDecision?.decidingLayer, "agent_ceiling");
  },
);

test(
  "P0 #4: ConfigurationRegistry v1->v2 migration, loadApprovalPolicyStrict fail-closed behavior, revision cache isolation, and Emergency Pause durability",
  { skip },
  async () => {
    clearApprovalPolicyCacheForTests();
    const orgId = randomUUID();
    const { configurations, runtime } = buildPhase0Platform();
    const owner = await seedMember(orgId, "owner", [
      "configuration:publish",
      "p0mod:write",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);

    // 1. 0 revisions returns V2 default cleanly.
    const initial = await db.transaction((tx) =>
      loadApprovalPolicyStrict(tx, orgId),
    );
    assert.equal(initial.revision, null);
    assert.deepEqual(initial.content, DEFAULT_APPROVAL_POLICY_V2);

    // 2. Insert a legacy V1 revision and verify deterministic v1 -> v2 upgrade + ConfigurationRegistry.plan().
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
      actor: owner.actor,
      receiptKey: `legacy-v1-${randomUUID()}`,
    });

    const upgraded = await db.transaction((tx) =>
      loadApprovalPolicyStrict(tx, orgId),
    );
    assert.equal(upgraded.revision, 1);
    assert.deepEqual(upgraded.content, {
      schemaVersion: 2,
      humanConfirmationForAiSends: false,
      fourEyesApproval: true,
      extraChecks: [],
      trustGrants: [],
    });

    const planned = await configurations.plan(db, ["workspace"]);
    const orgPlan = planned.find(
      (p) => p.organizationId === orgId && p.key === APPROVAL_POLICY_KEY,
    );
    assert.ok(orgPlan);
    assert.equal(orgPlan.expectedRevision, 1);
    assert.equal(orgPlan.schemaVersion, 2);
    assert.deepEqual(orgPlan.content, upgraded.content);

    assert.throws(
      () => migrateApprovalPolicyV1ToV2({}, 3),
      /Unsupported workspace\.approval\.policy schemaVersion/,
    );

    // 3. Publishing revision 2 updates the active policy immediately (no stale cache leak across revisions).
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
        expectedRevision: 1,
      },
      owner,
      randomUUID(),
    );
    const rev2 = await db.transaction((tx) =>
      loadApprovalPolicyStrict(tx, orgId),
    );
    assert.equal(rev2.revision, 2);
    assert.equal(rev2.content.humanConfirmationForAiSends, true);
    assert.equal(rev2.content.fourEyesApproval, false);

    // 4. Emergency pause in workspace_approval_runtime_state blocks non-user mutations
    //    and is NOT cleared by publishing a new policy revision!
    await db.insert(workspaceApprovalRuntimeState).values({
      organizationId: orgId,
      emergencyPausedAt: new Date(),
      emergencyPausedBy: owner.actor.id,
    });
    await runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: false,
          fourEyesApproval: false,
          extraChecks: [],
          trustGrants: [],
        },
        expectedRevision: 2,
      },
      owner,
      randomUUID(),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "p0mod.internalAutoOnly",
          { note: "paused" },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: "agent:unreg-paused" },
            permissions: ["p0mod:write"],
          },
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // 5. Malformed policy row in Postgres fails closed on both loadApprovalPolicyStrict and ActionRuntime.execute.
    try {
      await db.insert(configurationRevisions).values({
        id: randomUUID(),
        organizationId: orgId,
        key: APPROVAL_POLICY_KEY,
        revision: 4,
        schemaVersion: 2,
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: "corrupted-value",
        },
        actor: owner.actor,
        receiptKey: `corrupt-v2-${randomUUID()}`,
      });

      await assert.rejects(() =>
        db.transaction((tx) => loadApprovalPolicyStrict(tx, orgId)),
      );
      await assert.rejects(() =>
        runtime.execute(
          "p0mod.extSend",
          { to: "z@example.test", subject: "Blocked", body: "Fail closed" },
          owner,
          randomUUID(),
        ),
      );
    } finally {
      await db
        .delete(configurationRevisions)
        .where(eq(configurationRevisions.organizationId, orgId));
    }
  },
);

test(
  "P0 #5: editableApprovalFields rejects un-allowlisted edits on externalTool.invoke and unannotated actions with INVALID_INPUT",
  { skip },
  async () => {
    const orgId = randomUUID();
    const { runtime } = buildPhase0Platform({
      externalTool: {
        appId: randomUUID(),
        appSlug: "hubspot",
        appName: "HubSpot",
        toolName: "create_deal",
        canonicalName: "ext.hubspot.create_deal",
        mcpName: "hubspot_create_deal",
        description: "Create deal",
        source: "mcp",
        riskTier: "external_effect",
        defaultApproval: "always_approve",
        inputSchema: { type: "object" },
        requiresReconfirmation: false,
      },
    });
    const owner = await seedMember(orgId, "owner", [
      "agent:manage",
      "p0mod:write",
      "connection:manage",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const agentId = `agent:edit-${randomUUID().slice(0, 8)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Edit Guard Agent",
        description: "Tests editableApprovalFields",
        responsibleUserId: owner.actor.id,
      },
      owner,
      randomUUID(),
    );
    const agentPrincipal: Principal = {
      organizationId: orgId,
      actor: { kind: "agent", id: agentId },
      permissions: ["p0mod:write", "connection:manage"],
    };

    // 1. workspace.externalTool.invoke has no editableApprovalFields (defaults to []) ->
    //    rejects any edit/approve-with-input trying to swap appSlug/toolName/input/reason with ActionError(INVALID_INPUT),
    //    and rejects unknown keys like externalToolId/organizationId via strict schema validation.
    const extPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "workspace.externalTool.invoke",
        {
          appSlug: "hubspot",
          toolName: "create_deal",
          input: { dealName: "Acme" },
        },
        agentPrincipal,
        randomUUID(),
      ),
    );
    for (const badInput of [
      { appSlug: "evil", toolName: "create_deal", input: { dealName: "Acme" } },
      { appSlug: "hubspot", toolName: "delete_all", input: { dealName: "Acme" } },
      { appSlug: "hubspot", toolName: "create_deal", input: { dealName: "Tampered" } },
      {
        appSlug: "hubspot",
        toolName: "create_deal",
        input: { dealName: "Acme" },
        reason: "Swapped reason",
      },
    ]) {
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.edit",
            { id: extPending.approvalId, expectedVersion: 1, input: badInput },
            owner,
            randomUUID(),
          ),
        "INVALID_INPUT",
      );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: extPending.approvalId, expectedVersion: 1, input: badInput },
            owner,
            randomUUID(),
          ),
        "INVALID_INPUT",
      );
    }
    for (const extraKeyInput of [
      {
        appSlug: "hubspot",
        toolName: "create_deal",
        input: { dealName: "Acme" },
        externalToolId: randomUUID(),
      },
      {
        appSlug: "hubspot",
        toolName: "create_deal",
        input: { dealName: "Acme" },
        organizationId: randomUUID(),
      },
    ]) {
      await assert.rejects(
        () =>
          runtime.execute(
            "workspace.approval.edit",
            { id: extPending.approvalId, expectedVersion: 1, input: extraKeyInput },
            owner,
            randomUUID(),
          ),
        (err) => err instanceof z.ZodError,
      );
    }

    // 2. Unannotated action (p0mod.plainExt) also refuses edits with INVALID_INPUT.
    const plainPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.plainExt",
        { target: "initial" },
        agentPrincipal,
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.edit",
          {
            id: plainPending.approvalId,
            expectedVersion: 1,
            input: { target: "modified" },
          },
          owner,
          randomUUID(),
        ),
      "INVALID_INPUT",
    );

    // 3. Annotated action (p0mod.extSend, editableApprovalFields: ["subject", "body"]) allows
    //    editing subject/body while rejecting edits to un-allowlisted fields (to, internalFlag).
    const extSendPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.extSend",
        { to: "lead@example.test", subject: "Draft", body: "Hello" },
        agentPrincipal,
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.edit",
          {
            id: extSendPending.approvalId,
            expectedVersion: 1,
            input: { to: "hijack@example.test", subject: "Draft", body: "Hello" },
          },
          owner,
          randomUUID(),
        ),
      "INVALID_INPUT",
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          {
            id: extSendPending.approvalId,
            expectedVersion: 1,
            input: {
              to: "lead@example.test",
              subject: "Draft",
              body: "Hello",
              internalFlag: true,
            },
          },
          owner,
          randomUUID(),
        ),
      "INVALID_INPUT",
    );

    const allowedEdit = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.edit",
        {
          id: extSendPending.approvalId,
          expectedVersion: 1,
          input: {
            to: "lead@example.test",
            subject: "Updated Subject",
            body: "Updated Body",
          },
        },
        owner,
        randomUUID(),
      ),
    );
    assert.equal(allowedEdit.version, 2);
    assert.equal(allowedEdit.contentVersion, 2);
  },
);

test(
  "P0 #6: Gate 1/2 repairs — admin riskTier (alwaysRequireAgentApproval=false) locks to locked_floor, Personal AI rejects admin/non-callable/legacy-externalTool, and policy cache clones entries",
  { skip },
  async () => {
    clearApprovalPolicyCacheForTests();
    const orgId = randomUUID();
    const { runtime } = buildPhase0Platform();
    const owner = await seedMember(orgId, "owner", [
      "agent:manage",
      "configuration:publish",
      "p0mod:write",
      "p0mod:admin",
      "connection:manage",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const personalAiOwner: Principal = {
      organizationId: orgId,
      actor: {
        kind: "user",
        id: owner.actor.id,
        personalAi: { tokenId: "tok-admin-floor", name: "Admin PAI", authMethod: "token" },
      },
      permissions: owner.permissions,
    };

    // Disable humanConfirmationForAiSends to prove admin locked floor still holds.
    await runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: false,
          fourEyesApproval: false,
          extraChecks: [],
          trustGrants: [],
        },
        expectedRevision: null,
      },
      owner,
      randomUUID(),
    );

    // Mutating returned policy must not mutate cached entry in policyCache.
    const cached1 = await db.transaction((tx) =>
      loadApprovalPolicyStrict(tx, orgId),
    );
    cached1.content.humanConfirmationForAiSends = true;
    cached1.content.extraChecks.push(makeExtraCheck({ id: "poison" }));
    const cached2 = await db.transaction((tx) =>
      loadApprovalPolicyStrict(tx, orgId),
    );
    assert.equal(cached2.content.humanConfirmationForAiSends, false);
    assert.equal(cached2.content.extraChecks.length, 0);

    const agentId = `agent:admin-floor-${randomUUID().slice(0, 8)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Admin Floor Agent",
        description: "Tests admin locked floor",
        responsibleUserId: owner.actor.id,
      },
      owner,
      randomUUID(),
    );

    // Both admin="auto" and admin="approve" policies land in locked_floor and refuse Personal AI resolution.
    let agentVersion = 1;
    for (const adminDecision of ["auto", "approve"] as const) {
      await runtime.execute(
        "workspace.agent.setPolicy",
        {
          agentId,
          expectedVersion: agentVersion,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            internal_write: "auto",
            admin: adminDecision,
          },
        },
        owner,
        randomUUID(),
      );
      agentVersion += 1;
      const pending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "p0mod.adminOp",
          { note: `admin-${adminDecision}` },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: agentId },
            permissions: ["p0mod:admin"],
          },
          randomUUID(),
        ),
      );
      const row = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: pending.approvalId },
          owner,
        ),
      );
      assert.equal(row.policyDecision?.decidingLayer, "locked_floor", adminDecision);

      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: pending.approvalId, expectedVersion: 1 },
            personalAiOwner,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
    }

    // Personal AI executing an explicit personalAiCallable admin action without alwaysRequireAgentApproval
    // (ADR 0075 single-rule automation publish case) runs directly, while still blocked from approving admin approvals.
    const paiAdminResult = (await runtime.execute(
      "p0mod.adminPaiOp",
      { note: "pai-admin-direct" },
      personalAiOwner,
      randomUUID(),
    )) as { ok: boolean };
    assert.equal(paiAdminResult.ok, true);

    // Personal AI is still blocked from calling an admin action without personalAiCallable: true.
    await expectActionError(
      () =>
        runtime.execute(
          "p0mod.adminOp",
          { note: "pai-admin-blocked" },
          personalAiOwner,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // forceApproval=true on agent, personal_ai, and automation produces locked_floor require_approval.
    const forcedAgent = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.internalAutoOnly",
        { note: "forced-agent" },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: agentId },
          permissions: ["p0mod:write"],
          autonomyPolicy: { ...DEFAULT_AGENT_AUTONOMY_POLICY, internal_write: "auto" },
          forceApproval: true,
        },
        randomUUID(),
      ),
    );
    const forcedPai = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.internalAutoOnly",
        { note: "forced-pai" },
        { ...personalAiOwner, forceApproval: true },
        randomUUID(),
      ),
    );
    const forcedAuto = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.internalAutoOnly",
        { note: "forced-auto" },
        {
          organizationId: orgId,
          actor: {
            kind: "user",
            id: owner.actor.id,
            automation: { id: randomUUID(), revisionId: randomUUID() },
          },
          permissions: ["p0mod:write"],
          forceApproval: true,
        },
        randomUUID(),
      ),
    );
    for (const pending of [forcedAgent, forcedPai, forcedAuto]) {
      const view = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: pending.approvalId },
          owner,
        ),
      );
      assert.equal(view.policyDecision?.decidingLayer, "locked_floor");
    }

    // Personal AI refuses resolving an action with personalAiCallable=false.
    const noPaiPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.noPaiAction",
        { note: "human-only" },
        { ...owner, forceApproval: true },
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: noPaiPending.approvalId, expectedVersion: 1 },
          personalAiOwner,
          randomUUID(),
        ),
      "FORBIDDEN",
    );

    // Personal AI fails closed on legacy pre-0028 externalTool.invoke approvals (policyDecision === null).
    const legacyExtId = randomUUID();
    await db.insert(workspaceApprovals).values({
      organizationId: orgId,
      id: legacyExtId,
      agentId,
      runId: null,
      action: "workspace.externalTool.invoke",
      riskTier: "external_effect",
      input: { appSlug: "slack", toolName: "post_msg", input: { text: "hi" } },
      permissions: ["connection:manage"],
      allowedActions: null,
      reason: "legacy",
      idempotencyKey: null,
      fingerprint: `legacy-${legacyExtId}`,
      status: "pending",
      version: 1,
      requestedAt: new Date(),
      requesterKind: "agent",
      requesterId: agentId,
      policyDecision: null,
    });
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: legacyExtId, expectedVersion: 1 },
          personalAiOwner,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
  },
);

test(
  "P0 #7: ActionRuntime passes schemaHash=pinnedHash and resolves txExternalTool for both human and AI callers so installedExternalTools Extra Checks fire",
  { skip },
  async () => {
    const orgId = randomUUID();
    const appId = randomUUID();
    const pinnedHash = "sha256:pinned-tool-schema-v1";
    const { runtime } = buildPhase0Platform({
      externalTool: {
        appId,
        appSlug: "slack",
        appName: "Slack",
        toolName: "post_msg",
        canonicalName: "ext.slack.post_msg",
        mcpName: "slack_post_msg",
        description: "Post message",
        source: "mcp",
        riskTier: "external_effect",
        defaultApproval: "auto",
        pinnedHash,
        inputSchema: { type: "object" },
        requiresReconfirmation: false,
      },
    });
    const owner = await seedMember(orgId, "owner", [
      "agent:manage",
      "configuration:publish",
      "connection:manage",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const agentId = `agent:ext-pin-${randomUUID().slice(0, 8)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Ext Pin Agent",
        description: "Tests schemaHash pinning",
        responsibleUserId: owner.actor.id,
      },
      owner,
      randomUUID(),
    );
    await runtime.execute(
      "workspace.agent.setPolicy",
      {
        agentId,
        expectedVersion: 1,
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
      permissions: ["connection:manage"],
    };

    // 1. Extra Check require_approval pinned to (appId, "post_msg", pinnedHash) intercepts BOTH human and AI callers!
    await runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: false,
          fourEyesApproval: false,
          extraChecks: [
            makeExtraCheck({
              id: "pin-require",
              name: "Require approval for pinned Slack tool",
              installedExternalTools: [
                {
                  installationId: appId,
                  toolName: "post_msg",
                  schemaHash: pinnedHash,
                },
              ],
              effect: "require_approval",
            }),
          ],
          trustGrants: [],
        },
        expectedRevision: null,
      },
      owner,
      randomUUID(),
    );

    const humanPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "workspace.externalTool.invoke",
        { appSlug: "slack", toolName: "post_msg", input: { text: "human" } },
        owner,
        randomUUID(),
      ),
    );
    const humanView = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: humanPending.approvalId },
        owner,
      ),
    );
    assert.equal(humanView.policyDecision?.decidingLayer, "extra_check_approval");
    assert.deepEqual(humanView.policyDecision?.matchedExtraCheckIds, ["pin-require"]);

    const aiPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "workspace.externalTool.invoke",
        { appSlug: "slack", toolName: "post_msg", input: { text: "ai" } },
        agentPrincipal,
        randomUUID(),
      ),
    );
    const aiView = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: aiPending.approvalId },
        owner,
      ),
    );
    assert.equal(aiView.policyDecision?.decidingLayer, "extra_check_approval");
    assert.deepEqual(aiView.policyDecision?.matchedExtraCheckIds, ["pin-require"]);

    // 2. Extra Check block pinned to (appId, "post_msg", pinnedHash) blocks BOTH human and AI callers!
    await runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: false,
          fourEyesApproval: false,
          extraChecks: [
            makeExtraCheck({
              id: "pin-block",
              name: "Block pinned Slack tool",
              installedExternalTools: [
                {
                  installationId: appId,
                  toolName: "post_msg",
                  schemaHash: pinnedHash,
                },
              ],
              effect: "block",
            }),
          ],
          trustGrants: [],
        },
        expectedRevision: 1,
      },
      owner,
      randomUUID(),
    );

    await expectActionError(
      () =>
        runtime.execute(
          "workspace.externalTool.invoke",
          { appSlug: "slack", toolName: "post_msg", input: { text: "blocked-human" } },
          owner,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.externalTool.invoke",
          { appSlug: "slack", toolName: "post_msg", input: { text: "blocked-ai" } },
          agentPrincipal,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
  },
);

test(
  "P0 #8: Four-Eyes blocks BOTH Owner B (who triggered Owner A's managed agent run via AgentRunTriggererPort) and Owner A",
  { skip },
  async () => {
    const orgId = randomUUID();
    const ownerA = await seedMember(orgId, "owner", [
      "agent:manage",
      "configuration:publish",
      "p0mod:write",
      APPROVAL_READ,
      APPROVAL_MANAGE,
      APPROVAL_CHECKPOINT,
    ]);
    const ownerB = await seedMember(orgId, "owner", [
      "p0mod:write",
      APPROVAL_READ,
      APPROVAL_MANAGE,
      APPROVAL_CHECKPOINT,
    ]);
    const ownerC = await seedMember(orgId, "owner", [
      "p0mod:write",
      APPROVAL_READ,
      APPROVAL_MANAGE,
      APPROVAL_CHECKPOINT,
    ]);

    const { runtime } = buildPhase0Platform({
      runTriggererUserId: ownerB.actor.id,
    });

    await runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: true,
          fourEyesApproval: true,
          extraChecks: [],
          trustGrants: [],
        },
        expectedRevision: null,
      },
      ownerA,
      randomUUID(),
    );

    const agentId = `agent:triggerer-4eyes-${randomUUID().slice(0, 8)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Owner A Agent",
        description: "Triggered by Owner B",
        responsibleUserId: ownerA.actor.id,
      },
      ownerA,
      randomUUID(),
    );

    // Non-scheduled agent run triggered by Owner B: requestedByMemberId=ownerB, managedAgents.ownerUserId=ownerA.
    const runId = randomUUID();
    const pending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "p0mod.extSend",
        { to: "ext@example.test", subject: "Triggered by B", body: "Hello" },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: agentId, runId },
          permissions: ["p0mod:write"],
        },
        randomUUID(),
      ),
    );
    const view = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: pending.approvalId },
        ownerC,
      ),
    );
    assert.equal(view.requestedByMemberId, ownerB.actor.id);

    // Neither Owner B (triggerer) nor Owner A (agent owner) may approve under Four-Eyes.
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: pending.approvalId, expectedVersion: 1 },
          ownerB,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: pending.approvalId, expectedVersion: 1 },
          ownerA,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    // Independent Owner C CAN approve.
    const approved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: pending.approvalId, expectedVersion: 1 },
        ownerC,
        randomUUID(),
      ),
    );
    assert.equal(approved.status, "approved");

    // Same for runner-step checkpoint requested during Owner B's run on Owner A's agent.
    const cpPending = (await runtime.execute(
      "workspace.approval.requestCheckpoint",
      {
        checkpoint: {
          pipelineId: "p0-triggerer-cp",
          stepIndex: 0,
          totalSteps: 1,
          stepTitle: "Step 1",
          commandPreview: "echo hi",
          remainingSteps: [],
          resumeContext: {},
        },
      },
      {
        organizationId: orgId,
        actor: { kind: "agent", id: agentId, runId: randomUUID() },
        permissions: [APPROVAL_CHECKPOINT],
      },
      randomUUID(),
    )) as { approvalId: string };
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: cpPending.approvalId, expectedVersion: 1 },
          ownerB,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: cpPending.approvalId, expectedVersion: 1 },
          ownerA,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    const cpApproved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: cpPending.approvalId, expectedVersion: 1 },
        ownerC,
        randomUUID(),
      ),
    );
    assert.equal(cpApproved.checkpointState, "ready_to_resume");
  },
);

test("Phase 0 repairs (pure): P0-3 Four-Eyes across all requesters, P1-4 agentAutonomyDecision approve ceiling, P1-5 grant selection before budget & reservationLedgerReady", () => {
  // P0-3: fourEyesApproval: true with humanConfirmationForAiSends: false requires approval across ALL requester kinds.
  const fourEyesOnlyPolicy = ApprovalPolicyConfigurationV2.parse({
    schemaVersion: 2,
    humanConfirmationForAiSends: false,
    fourEyesApproval: true,
    extraChecks: [],
    trustGrants: [],
  });
  for (const kind of ["user", "personal_ai", "automation", "agent"] as const) {
    const trace = evaluateApprovalPolicy(
      baseEvalInput({
        policy: fourEyesOnlyPolicy,
        actor: {
          requesterKind: kind,
          requesterId: `${kind}-1`,
          userId: "user-1",
          agentId: kind === "agent" ? "agent:newsletter" : null,
          personalTokenId: kind === "personal_ai" ? "tok-1" : null,
          automationRuleId: kind === "automation" ? "rule-1" : null,
        },
        agentAutonomyDecision: "auto",
      }),
    );
    assert.equal(trace.outcome, "require_approval", kind);
    assert.equal(trace.decidingLayer, "workspace_guardrail", kind);
    assert.equal(trace.requireFourEyes, true, kind);
  }

  // P0-3: Relaxable ONLY by an eligible Trust Grant when canEvaluateTrustGrants is true.
  const fourEyesWithGrant = ApprovalPolicyConfigurationV2.parse({
    ...fourEyesOnlyPolicy,
    trustGrants: [
      makeGrant({
        id: "grant-4eyes",
        mode: "auto",
        budget: { maxRecipientsPerExecution: 100 },
      }),
    ],
  });
  const relaxedByGrant = evaluateApprovalPolicy(
    baseEvalInput({
      policy: fourEyesWithGrant,
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      agentAutonomyDecision: "auto",
    }),
  );
  assert.equal(relaxedByGrant.outcome, "allow");
  assert.equal(relaxedByGrant.decidingLayer, "trust_grant");
  assert.equal(relaxedByGrant.matchedGrantId, "grant-4eyes");

  // P1-4: Tier-level agentAutonomyDecision: "approve" (even with agentActionOverride: null) is NOT relaxed by Trust Grants.
  const tierApproveTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: fourEyesWithGrant,
      facts: { recipientCount: 10 },
      agentAutonomyDecision: "approve",
      agentActionOverride: null,
    }),
  );
  assert.equal(tierApproveTrace.outcome, "require_approval");
  assert.equal(tierApproveTrace.decidingLayer, "agent_ceiling");
  assert.equal(tierApproveTrace.matchedGrantId, null);

  // P1-4: alwaysRequireAgentApproval: true + allowPolicyGrant: true with raw agentAutonomyDecision: "auto" CAN still evaluate Trust Grants.
  const mandatoryAllowGrant = evaluateApprovalPolicy(
    baseEvalInput({
      policy: fourEyesWithGrant,
      action: {
        name: "broadcasts.campaign.schedule",
        plugin: "broadcasts",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        alwaysRequireAgentApproval: true,
        governanceExcluded: false,
        governanceCategories: ["external_send"],
        allowPolicyGrant: true,
      },
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      agentAutonomyDecision: "auto",
      agentActionOverride: null,
    }),
  );
  assert.equal(mandatoryAllowGrant.outcome, "allow");
  assert.equal(mandatoryAllowGrant.decidingLayer, "trust_grant");
  assert.equal(mandatoryAllowGrant.matchedGrantId, "grant-4eyes");

  // P1-5: Grant selection happens BEFORE budget check; failing budget on grant-a must NOT fall back to grant-b.
  const noFallbackPolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [
      makeGrant({
        id: "grant-b",
        mode: "auto",
        budget: { maxRecipientsPerExecution: 500 },
      }),
      makeGrant({
        id: "grant-a",
        mode: "auto",
        budget: { maxRecipientsPerExecution: 50 },
      }),
    ],
  });
  const noFallbackTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: noFallbackPolicy,
      facts: {
        recipientCount: 100,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
    }),
  );
  assert.equal(noFallbackTrace.outcome, "require_approval");
  assert.equal(noFallbackTrace.decidingLayer, "workspace_guardrail");
  assert.equal(noFallbackTrace.matchedGrantId, null);

  // P1-5: Window/total budget cap fails closed unless reservationLedgerReady: true.
  for (const [label, budget] of [
    [
      "maxExecutionsPerWindow",
      { maxExecutionsPerWindow: 5, windowHours: 24, maxRecipientsPerExecution: 500 },
    ],
    [
      "maxRecipientsPerWindow",
      { maxRecipientsPerWindow: 100, windowHours: 24, maxRecipientsPerExecution: 500 },
    ],
    [
      "maxAmountMinorPerWindow",
      { maxAmountMinorPerWindow: 5000, currency: "USD", maxRecipientsPerExecution: 500 },
    ],
  ] as const) {
    const windowPolicy = ApprovalPolicyConfigurationV2.parse({
      ...DEFAULT_APPROVAL_POLICY_V2,
      trustGrants: [makeGrant({ id: `grant-${label}`, budget })],
    });
    const closedTrace = evaluateApprovalPolicy(
      baseEvalInput({
        policy: windowPolicy,
        facts: {
          recipientCount: 10,
          audienceDefinitionHash: "hash-audience-default-0123456789",
          senderId: "sender-1",
        },
        reservationLedgerReady: false,
      }),
    );
    assert.equal(closedTrace.outcome, "require_approval", `${label} closed`);
    assert.equal(closedTrace.matchedGrantId, null, `${label} closed`);

    const defaultClosedTrace = evaluateApprovalPolicy(
      baseEvalInput({
        policy: windowPolicy,
        facts: {
          recipientCount: 10,
          audienceDefinitionHash: "hash-audience-default-0123456789",
          senderId: "sender-1",
        },
      }),
    );
    assert.equal(defaultClosedTrace.outcome, "require_approval", `${label} default`);

    const readyTrace = evaluateApprovalPolicy(
      baseEvalInput({
        policy: windowPolicy,
        facts: {
          recipientCount: 10,
          audienceDefinitionHash: "hash-audience-default-0123456789",
          senderId: "sender-1",
        },
        reservationLedgerReady: true,
      }),
    );
    assert.equal(readyTrace.outcome, "allow", `${label} ready`);
    assert.equal(readyTrace.matchedGrantId, `grant-${label}`, `${label} ready`);
  }

  // windowHours-only budget (no numeric cap) is invalid and fails closed even with reservationLedgerReady.
  const windowHoursOnlyPolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [makeGrant({ id: "grant-windowHoursOnly", budget: { windowHours: 24 } })],
  });
  const windowHoursOnlyTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: windowHoursOnlyPolicy,
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      reservationLedgerReady: true,
    }),
  );
  assert.equal(windowHoursOnlyTrace.outcome, "require_approval");
  assert.equal(windowHoursOnlyTrace.matchedGrantId, null);
});

test(
  "Phase 0 repairs (DB): P0-1 workspace.app.configure governanceExcluded, P0-2 expectedVersion immutability, P1-1 token standing, P1-2 reassignment Four-Eyes, P1-3 null revision, P1-4 runtime rawDecision, P1-5 policy.publish, P1-6 service actor, P1 expiresAt",
  { skip },
  async () => {
    const prevAppKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] =
      randomBytes(32).toString("base64");
    try {
      clearApprovalPolicyCacheForTests();
    const orgId = randomUUID();
    const ownerA = await seedMember(orgId, "owner", [
      "agent:manage",
      "app:manage",
      "connection:manage",
      "configuration:publish",
      "p0mod:write",
      "repmod:write",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const ownerB = await seedMember(orgId, "owner", [
      "agent:manage",
      "p0mod:write",
      "repmod:write",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);
    const ownerC = await seedMember(orgId, "owner", [
      "p0mod:write",
      "repmod:write",
      APPROVAL_READ,
      APPROVAL_MANAGE,
    ]);

    const plugins = new PluginRegistry();
    const configurations = new ConfigurationRegistry();
    const actions = new ActionRegistry(plugins);
    const attributes = new AttributeRegistry(plugins);
    const bus = new PostgresOutboxEventBus(db);
    const ports = new PortRegistry(plugins);
    const runtime = new ActionRuntime(db, actions, bus, ports);

    const repairMod: ServerPlugin = {
      manifest: {
        name: "repmod",
        version: "0.5.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: ["repmod:write"],
        publishes: [],
        subscribes: [],
        actions: [
          "repmod.versionedEdit",
          "repmod.extSend",
          "repmod.mandatoryGrant",
        ],
      },
      install({ actions: reg }) {
        reg.register("repmod", {
          name: "repmod.versionedEdit",
          description: "Unbound action with expectedVersion field",
          permission: "repmod:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: true,
          agentInvocable: true,
          // Intentionally list expectedVersion in editableApprovalFields to verify central immutability enforcement.
          editableApprovalFields: ["body", "expectedVersion"],
          input: z.strictObject({
            id: z.string().min(1),
            expectedVersion: z.number().int().positive(),
            body: z.string().min(1),
          }),
          output: z.strictObject({ ok: z.literal(true) }),
          handler: async () => ({ ok: true as const }),
        });

        reg.register("repmod", {
          name: "repmod.extSend",
          description: "External send for runtime tests",
          permission: "repmod:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: true,
          agentInvocable: true,
          personalAiCallable: true,
          automationCallable: true,
          input: z.strictObject({ to: z.string().min(1) }),
          output: z.strictObject({ ok: z.literal(true) }),
          handler: async () => ({ ok: true as const }),
        });

        reg.register("repmod", {
          name: "repmod.mandatoryGrant",
          description: "Mandatory approval with allowPolicyGrant",
          permission: "repmod:write",
          mutation: true,
          riskTier: "external_effect",
          externalSend: false,
          alwaysRequireAgentApproval: true,
          allowPolicyGrant: true,
          agentInvocable: true,
          input: z.strictObject({ target: z.string().min(1) }),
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
      });
    }

    // P0-1: workspace.app.configure, workspace.connection.create/update, and workspace.externalApp.configure
    // are marked governanceExcluded=true and automationCallable=false,
    // so an Extra Check targeting them never intercepts secrets into workspace_approvals.
    for (const secretActionName of [
      "workspace.app.configure",
      "workspace.connection.create",
      "workspace.connection.update",
      "workspace.externalApp.configure",
    ]) {
      const secretAction = actions.get(secretActionName);
      assert.equal(secretAction.governanceExcluded, true, secretActionName);
      assert.equal(secretAction.automationCallable, false, secretActionName);
    }

    await runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: false,
          fourEyesApproval: true,
          extraChecks: [
            makeExtraCheck({
              id: "catch-app-configure",
              name: "Attempt to intercept secret-bearing actions",
              modules: ["workspace"],
              actions: [
                "workspace.app.configure",
                "workspace.connection.create",
                "workspace.connection.update",
                "workspace.externalApp.configure",
              ],
              effect: "require_approval",
            }),
          ],
          trustGrants: [],
        },
        expectedRevision: null,
      },
      ownerA,
      randomUUID(),
    );

    const configuredApp = (await runtime.execute(
      "workspace.app.configure",
      {
        appId: "capture",
        secrets: { emailApiKey: "secret_never_in_approvals" },
      },
      ownerA,
      randomUUID(),
    )) as { id: string; secretKeys: string[] };
    assert.equal(configuredApp.id, "capture");
    assert.deepEqual(configuredApp.secretKeys, ["emailApiKey"]);

    const createdConn = (await runtime.execute(
      "workspace.connection.create",
      {
        domain: "mail",
        provider: "resend",
        label: "Secret Connection",
        kind: "api_key",
        secrets: { apiKey: "conn_secret_never_in_approvals" },
      },
      ownerA,
      randomUUID(),
    )) as { id: string; version: number; secretKeys: string[] };
    assert.deepEqual(createdConn.secretKeys, ["apiKey"]);

    const updatedConn = (await runtime.execute(
      "workspace.connection.update",
      {
        id: createdConn.id,
        expectedVersion: createdConn.version,
        secrets: { apiKey: "conn_secret_rotated_never_in_approvals" },
      },
      ownerA,
      randomUUID(),
    )) as { id: string; version: number; secretKeys: string[] };
    assert.equal(updatedConn.version, 2);

    const configureApprovals = await db
      .select()
      .from(workspaceApprovals)
      .where(
        and(
          eq(workspaceApprovals.organizationId, orgId),
          inArray(workspaceApprovals.action, [
            "workspace.app.configure",
            "workspace.connection.create",
            "workspace.connection.update",
            "workspace.externalApp.configure",
          ]),
        ),
      );
    assert.equal(configureApprovals.length, 0);

    // Verify evaluateApprovalPolicy excludes workspace.externalApp.configure even under block extraCheck.
    const extAppPolicyTrace = evaluateApprovalPolicy(
      baseEvalInput({
        policy: ApprovalPolicyConfigurationV2.parse({
          ...DEFAULT_APPROVAL_POLICY_V2,
          fourEyesApproval: true,
          extraChecks: [
            makeExtraCheck({
              id: "catch-ext-app",
              modules: ["workspace"],
              actions: ["workspace.externalApp.configure"],
              effect: "block",
            }),
          ],
        }),
        action: {
          name: "workspace.externalApp.configure",
          plugin: "workspace",
          mutation: true,
          riskTier: "admin",
          externalSend: false,
          alwaysRequireAgentApproval: false,
          governanceExcluded: true,
          governanceCategories: [],
          allowPolicyGrant: false,
        },
      }),
    );
    assert.equal(extAppPolicyTrace.outcome, "allow");
    assert.equal(extAppPolicyTrace.decidingLayer, "excluded");

    // Phase 2A: workspace.approval.policy.publish accepts Trust Grants and tracks revisions cleanly.
    const grantPublished = ConfigurationRevision.parse(
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: false,
            fourEyesApproval: true,
            extraChecks: [],
            trustGrants: [
              makeGrant({
                expiresAt: new Date(Date.now() + 25 * 86_400_000).toISOString(),
              }),
            ],
          },
          expectedRevision: 1,
        },
        ownerA,
        randomUUID(),
      ),
    );
    assert.equal(grantPublished.revision, 2);
    await runtime.execute(
      "workspace.approval.policy.publish",
      {
        content: {
          schemaVersion: 2,
          humanConfirmationForAiSends: false,
          fourEyesApproval: true,
          extraChecks: [],
          trustGrants: [],
        },
        expectedRevision: 2,
      },
      ownerA,
      randomUUID(),
    );

    // P1-6: service actor is never misclassified as "user" and never intercepted by fourEyes/Extra Checks/forceApproval.
    const serviceResult = (await runtime.execute(
      "repmod.extSend",
      { to: "svc@example.test" },
      {
        organizationId: orgId,
        actor: { kind: "service", id: "internal-worker" },
        permissions: ["repmod:write"],
        forceApproval: true,
      },
      randomUUID(),
    )) as { ok: boolean };
    assert.equal(serviceResult.ok, true);

    // P0-3: With humanConfirmationForAiSends: false and fourEyesApproval: true, AI agent with external_effect="auto" is still intercepted.
    const agentId = `agent:repair-${randomUUID().slice(0, 8)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId,
        name: "Repair Agent",
        description: "Owned by ownerA",
        responsibleUserId: ownerA.actor.id,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          external_effect: "auto",
        },
      },
      ownerA,
      randomUUID(),
    );
    const agentExtPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "repmod.extSend",
        { to: "ext@example.test" },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: agentId },
          permissions: ["repmod:write"],
        },
        randomUUID(),
      ),
    );
    const agentExtView = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: agentExtPending.approvalId },
        ownerC,
      ),
    );
    assert.equal(agentExtView.requireFourEyes, true);
    assert.equal(agentExtView.policyDecision?.decidingLayer, "workspace_guardrail");

    // P1-2: Reassign agent owner from ownerA to ownerC while approval is pending;
    // original ownerA MUST still be blocked from approving under Four-Eyes!
    await runtime.execute(
      "workspace.agent.reassign",
      {
        agentId,
        expectedVersion: 1,
        responsibleUserId: ownerC.actor.id,
      },
      ownerA,
      randomUUID(),
    );
    assert.ok(
      agentExtView.policyDecision?.originalResponsibleUserIds?.includes(
        ownerA.actor.id,
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: agentExtPending.approvalId, expectedVersion: 1 },
          ownerA,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    // Current owner ownerC is also blocked; unrelated ownerB can approve.
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: agentExtPending.approvalId, expectedVersion: 1 },
          ownerC,
          randomUUID(),
        ),
      "FORBIDDEN",
    );
    const reassignedApproved = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.approve",
        { id: agentExtPending.approvalId, expectedVersion: 1 },
        ownerB,
        randomUUID(),
      ),
    );
    assert.equal(reassignedApproved.status, "approved");

    // P0-2: expectedVersion cannot be mutated during edit even when !bindApprovalInput and "expectedVersion" is in editableApprovalFields.
    const editPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "repmod.versionedEdit",
        { id: "rec-1", expectedVersion: 3, body: "Initial" },
        ownerA,
        randomUUID(),
      ),
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.edit",
          {
            id: editPending.approvalId,
            expectedVersion: 1,
            input: { id: "rec-1", expectedVersion: 4, body: "Edited" },
          },
          ownerA,
          randomUUID(),
        ),
      "CONFLICT",
    );
    await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          {
            id: editPending.approvalId,
            expectedVersion: 1,
            input: { id: "rec-1", expectedVersion: 4, body: "Edited" },
          },
          ownerB,
          randomUUID(),
        ),
      "CONFLICT",
    );
    const validEdit = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.edit",
        {
          id: editPending.approvalId,
          expectedVersion: 1,
          input: { id: "rec-1", expectedVersion: 3, body: "Edited cleanly" },
        },
        ownerA,
        randomUUID(),
      ),
    );
    assert.equal(validEdit.version, 2);

    // P1-1: Revoked, expired, and missing Personal AI tokens are blocked at approveOne.
    const revokedTokenId = randomUUID();
    const expiredTokenId = randomUUID();
    const missingTokenId = randomUUID();
    await db.insert(personalMcpTokens).values([
      {
        organizationId: orgId,
        id: revokedTokenId,
        userId: ownerA.actor.id,
        name: "Revoked PAI",
        authMethod: "token",
        secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
      },
      {
        organizationId: orgId,
        id: expiredTokenId,
        userId: ownerA.actor.id,
        name: "Expired PAI",
        authMethod: "token",
        secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
        expiresAt: new Date(Date.now() + 3_600_000),
      },
    ]);
    const revokedPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "repmod.extSend",
        { to: "revoked@example.test" },
        {
          organizationId: orgId,
          actor: {
            kind: "user",
            id: ownerA.actor.id,
            personalAi: {
              tokenId: revokedTokenId,
              name: "Revoked PAI",
              authMethod: "token",
            },
          },
          permissions: ownerA.permissions,
        },
        randomUUID(),
      ),
    );
    const expiredPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "repmod.extSend",
        { to: "expired@example.test" },
        {
          organizationId: orgId,
          actor: {
            kind: "user",
            id: ownerA.actor.id,
            personalAi: {
              tokenId: expiredTokenId,
              name: "Expired PAI",
              authMethod: "token",
            },
          },
          permissions: ownerA.permissions,
        },
        randomUUID(),
      ),
    );
    const missingPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "repmod.extSend",
        { to: "missing@example.test" },
        {
          organizationId: orgId,
          actor: {
            kind: "user",
            id: ownerA.actor.id,
            personalAi: {
              tokenId: missingTokenId,
              name: "Missing PAI",
              authMethod: "token",
            },
          },
          permissions: ownerA.permissions,
        },
        randomUUID(),
      ),
    );
    // Revoke the first token and backdate expiry on the second token before peer ownerB approves.
    await db
      .update(personalMcpTokens)
      .set({ revokedAt: new Date(), secretHash: null })
      .where(
        and(
          eq(personalMcpTokens.organizationId, orgId),
          eq(personalMcpTokens.id, revokedTokenId),
        ),
      );
    await db
      .update(personalMcpTokens)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(
        and(
          eq(personalMcpTokens.organizationId, orgId),
          eq(personalMcpTokens.id, expiredTokenId),
        ),
      );
    for (const approvalId of [
      revokedPending.approvalId,
      expiredPending.approvalId,
      missingPending.approvalId,
    ]) {
      const err = await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: approvalId, expectedVersion: 1 },
            ownerB,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
      assert.match(err.message, /revoked or expired/);
    }

    // P1: Expired approval row (expiresAt <= DB clock_timestamp()) is rejected in approveOne with CONFLICT.
    const expiringPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "repmod.extSend",
        { to: "ttl@example.test" },
        ownerA,
        randomUUID(),
      ),
    );
    await db
      .update(workspaceApprovals)
      .set({ expiresAt: new Date(Date.now() - 5_000) })
      .where(
        and(
          eq(workspaceApprovals.organizationId, orgId),
          eq(workspaceApprovals.id, expiringPending.approvalId),
        ),
      );
    const expiredErr = await expectActionError(
      () =>
        runtime.execute(
          "workspace.approval.approve",
          { id: expiringPending.approvalId, expectedVersion: 1 },
          ownerB,
          randomUUID(),
        ),
      "CONFLICT",
    );
    assert.match(expiredErr.message, /expired/);

    // P1-4 in ActionRuntime: repmod.mandatoryGrant (alwaysRequireAgentApproval: true, allowPolicyGrant: true)
    // with agent external_effect="auto" passes rawDecision="auto" to evaluateApprovalPolicy -> workspace_guardrail,
    // whereas external_effect="approve" passes rawDecision="approve" -> agent_ceiling.
    const grantAgentId = `agent:raw-decision-${randomUUID().slice(0, 8)}`;
    await runtime.execute(
      "workspace.agent.register",
      {
        agentId: grantAgentId,
        name: "Raw Decision Agent",
        description: "Tests rawDecision vs promoted decision",
        responsibleUserId: ownerA.actor.id,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          external_effect: "auto",
        },
      },
      ownerA,
      randomUUID(),
    );
    const autoMandatoryPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "repmod.mandatoryGrant",
        { target: "auto-tier" },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: grantAgentId },
          permissions: ["repmod:write"],
        },
        randomUUID(),
      ),
    );
    const autoMandatoryView = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: autoMandatoryPending.approvalId },
        ownerA,
      ),
    );
    assert.equal(
      autoMandatoryView.policyDecision?.decidingLayer,
      "workspace_guardrail",
    );

    await runtime.execute(
      "workspace.agent.setPolicy",
      {
        agentId: grantAgentId,
        expectedVersion: 1,
        autonomyPolicy: {
          ...DEFAULT_AGENT_AUTONOMY_POLICY,
          external_effect: "approve",
        },
      },
      ownerA,
      randomUUID(),
    );
    const approveMandatoryPending = PendingApprovalOutcome.parse(
      await runtime.execute(
        "repmod.mandatoryGrant",
        { target: "approve-tier" },
        {
          organizationId: orgId,
          actor: { kind: "agent", id: grantAgentId },
          permissions: ["repmod:write"],
        },
        randomUUID(),
      ),
    );
    const approveMandatoryView = WorkspaceApproval.parse(
      await runtime.execute(
        "workspace.approval.get",
        { id: approveMandatoryPending.approvalId },
        ownerA,
      ),
    );
    assert.equal(
      approveMandatoryView.policyDecision?.decidingLayer,
      "agent_ceiling",
    );

    // P1-3: null/array content revision in configuration_revisions throws fail-closed for both V1 and V2.
    try {
      await db.execute(
        sql`insert into "configuration_revisions" ("id", "organization_id", "key", "revision", "schema_version", "content", "actor", "receipt_key") values (${randomUUID()}, ${orgId}, ${APPROVAL_POLICY_KEY}, 99, 1, 'null'::jsonb, ${JSON.stringify(ownerA.actor)}::jsonb, ${`null-v1-${randomUUID()}`})`,
      );
      await assert.rejects(() =>
        db.transaction((tx) => loadApprovalPolicyStrict(tx, orgId)),
      );
      await assert.rejects(() =>
        runtime.execute(
          "repmod.extSend",
          { to: "null-v1@example.test" },
          ownerA,
          randomUUID(),
        ),
      );

      await db.execute(
        sql`insert into "configuration_revisions" ("id", "organization_id", "key", "revision", "schema_version", "content", "actor", "receipt_key") values (${randomUUID()}, ${orgId}, ${APPROVAL_POLICY_KEY}, 100, 2, 'null'::jsonb, ${JSON.stringify(ownerA.actor)}::jsonb, ${`null-v2-${randomUUID()}`})`,
      );
      await assert.rejects(() =>
        db.transaction((tx) => loadApprovalPolicyStrict(tx, orgId)),
      );

      await db.execute(
        sql`insert into "configuration_revisions" ("id", "organization_id", "key", "revision", "schema_version", "content", "actor", "receipt_key") values (${randomUUID()}, ${orgId}, ${APPROVAL_POLICY_KEY}, 101, 1, '[]'::jsonb, ${JSON.stringify(ownerA.actor)}::jsonb, ${`arr-v1-${randomUUID()}`})`,
      );
      await assert.rejects(() =>
        db.transaction((tx) => loadApprovalPolicyStrict(tx, orgId)),
      );
    } finally {
      await db
        .delete(configurationRevisions)
        .where(eq(configurationRevisions.organizationId, orgId));
    }
    } finally {
      if (prevAppKey === undefined) {
        delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
      } else {
        process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevAppKey;
      }
    }
  },
);

test(
  "Phase 0 standing, checkpoint credential, clock_timestamp, held-read Four-Eyes, and team invitation exclusion regressions (DB)",
  { skip },
  async () => {
    const prevAppKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] =
      randomBytes(32).toString("base64");
    try {
      clearApprovalPolicyCacheForTests();
      const orgId = randomUUID();
      const ownerA = await seedMember(orgId, "owner", [
        "agent:manage",
        "app:manage",
        "connection:manage",
        "configuration:publish",
        "team:manage",
        "regmod:read",
        "regmod:write",
        APPROVAL_READ,
        APPROVAL_MANAGE,
        APPROVAL_CHECKPOINT,
      ]);
      const ownerB = await seedMember(orgId, "owner", [
        "agent:manage",
        "regmod:read",
        "regmod:write",
        APPROVAL_READ,
        APPROVAL_MANAGE,
        APPROVAL_CHECKPOINT,
      ]);
      const ownerC = await seedMember(orgId, "owner", [
        "regmod:read",
        "regmod:write",
        APPROVAL_READ,
        APPROVAL_MANAGE,
      ]);
      const editorA = await seedMember(orgId, "editor", [
        "regmod:read",
        "regmod:write",
        APPROVAL_CHECKPOINT,
      ]);
      const editorB = await seedMember(orgId, "editor", [
        "regmod:read",
        "regmod:write",
        APPROVAL_CHECKPOINT,
      ]);

      const plugins = new PluginRegistry();
      const configurations = new ConfigurationRegistry();
      const actions = new ActionRegistry(plugins);
      const attributes = new AttributeRegistry(plugins);
      const bus = new PostgresOutboxEventBus(db);
      const ports = new PortRegistry(plugins);
      const runtime = new ActionRuntime(db, actions, bus, ports);

      const regressionMod: ServerPlugin = {
        manifest: {
          name: "regmod",
          version: "0.5.0",
          apiVersion: `^${PLUGIN_API_VERSION}`,
          entities: [],
          permissions: ["regmod:read", "regmod:write"],
          publishes: [],
          subscribes: [],
          actions: ["regmod.extSend", "regmod.heldRead"],
        },
        install({ actions: reg }) {
          reg.register("regmod", {
            name: "regmod.extSend",
            description: "External send for standing regression tests",
            permission: "regmod:write",
            mutation: true,
            riskTier: "external_effect",
            externalSend: true,
            agentInvocable: true,
            personalAiCallable: true,
            automationCallable: true,
            input: z.strictObject({ to: z.string().min(1) }),
            output: z.strictObject({ ok: z.literal(true) }),
            handler: async () => ({ ok: true as const }),
          });
          reg.register("regmod", {
            name: "regmod.heldRead",
            description: "Read-only action held by agent ceiling",
            permission: "regmod:read",
            mutation: false,
            riskTier: "read",
            input: z.strictObject({ query: z.string().min(1) }),
            output: z.strictObject({ rows: z.array(z.string()) }),
            handler: async (input) => ({ rows: [input.query] }),
          });
        },
      };

      for (const plugin of [workspacePlugin, teamPlugin, regressionMod]) {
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

      // 1. team.invitation.create (plus app/connection/externalApp configure) is governanceExcluded=true and automationCallable=false
      //    and never persists secret-bearing inputs into workspace_approvals even under a broad Extra Check.
      for (const secretActionName of [
        "team.invitation.create",
        "workspace.app.configure",
        "workspace.connection.create",
        "workspace.connection.update",
        "workspace.externalApp.configure",
      ]) {
        const secretAction = actions.get(secretActionName);
        assert.equal(secretAction.governanceExcluded, true, secretActionName);
        assert.equal(secretAction.automationCallable, false, secretActionName);
      }

      const excludedPolicyEval = evaluateApprovalPolicy(
        baseEvalInput({
          policy: ApprovalPolicyConfigurationV2.parse({
            ...DEFAULT_APPROVAL_POLICY_V2,
            fourEyesApproval: true,
            extraChecks: [
              makeExtraCheck({
                id: "broad-block",
                modules: ["team", "workspace"],
                effect: "block",
              }),
            ],
          }),
          action: {
            name: "team.invitation.create",
            plugin: "team",
            mutation: true,
            riskTier: "admin",
            externalSend: false,
            alwaysRequireAgentApproval: false,
            governanceExcluded: true,
            governanceCategories: [],
            allowPolicyGrant: false,
          },
        }),
      );
      assert.equal(excludedPolicyEval.outcome, "allow");
      assert.equal(excludedPolicyEval.decidingLayer, "excluded");

      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: false,
            fourEyesApproval: true,
            extraChecks: [
              makeExtraCheck({
                id: "broad-require-approval",
                name: "Broad Extra Check covering team & workspace",
                modules: ["team", "workspace"],
                effect: "require_approval",
              }),
            ],
            trustGrants: [],
          },
          expectedRevision: null,
        },
        ownerA,
        randomUUID(),
      );

      const inviteTokenHex = randomBytes(32).toString("hex");
      const createdInvite = (await runtime.execute(
        "team.invitation.create",
        {
          email: "invitee@example.test",
          role: "editor",
          token: inviteTokenHex,
        },
        ownerA,
        randomUUID(),
      )) as { id: string; email: string; status: string };
      assert.equal(createdInvite.email, "invitee@example.test");
      assert.equal(createdInvite.status, "pending");

      const secretApprovals = await db
        .select()
        .from(workspaceApprovals)
        .where(
          and(
            eq(workspaceApprovals.organizationId, orgId),
            inArray(workspaceApprovals.action, [
              "team.invitation.create",
              "workspace.app.configure",
              "workspace.connection.create",
              "workspace.connection.update",
              "workspace.externalApp.configure",
            ]),
          ),
        );
      assert.equal(secretApprovals.length, 0);

      // Reset policy to fourEyesApproval: true without broad Extra Check on workspace admin actions
      // so subsequent agent registration & reassignment run directly.
      await runtime.execute(
        "workspace.approval.policy.publish",
        {
          content: {
            schemaVersion: 2,
            humanConfirmationForAiSends: false,
            fourEyesApproval: true,
            extraChecks: [],
            trustGrants: [],
          },
          expectedRevision: 1,
        },
        ownerA,
        randomUUID(),
      );

      // 2. Checkpoint approval is blocked when originating Personal AI token is revoked
      //    or originating member is removed before checkpoint resume.
      const cpTokenId = randomUUID();
      await db.insert(personalMcpTokens).values({
        organizationId: orgId,
        id: cpTokenId,
        userId: editorA.actor.id,
        name: "Checkpoint PAI",
        authMethod: "token",
        secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
      });
      const checkpointPayload = {
        pipelineId: "standing-pipeline",
        stepIndex: 0,
        totalSteps: 2,
        stepTitle: "Run migration",
        commandPreview: "pnpm db:migrate",
        remainingSteps: [],
        resumeContext: {},
      };
      const paiCheckpoint = (await runtime.execute(
        "workspace.approval.requestCheckpoint",
        { checkpoint: checkpointPayload },
        {
          organizationId: orgId,
          actor: {
            kind: "user",
            id: editorA.actor.id,
            personalAi: {
              tokenId: cpTokenId,
              name: "Checkpoint PAI",
              authMethod: "token",
            },
          },
          permissions: editorA.permissions,
        },
        randomUUID(),
      )) as { approvalId: string };

      await db
        .update(personalMcpTokens)
        .set({ revokedAt: new Date(), secretHash: null })
        .where(
          and(
            eq(personalMcpTokens.organizationId, orgId),
            eq(personalMcpTokens.id, cpTokenId),
          ),
        );
      const cpRevokedErr = await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: paiCheckpoint.approvalId, expectedVersion: 1 },
            ownerB,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
      assert.match(cpRevokedErr.message, /revoked or expired/);

      const memberCheckpoint = (await runtime.execute(
        "workspace.approval.requestCheckpoint",
        { checkpoint: checkpointPayload },
        editorB,
        randomUUID(),
      )) as { approvalId: string };

      await db
        .delete(memberships)
        .where(
          and(
            eq(memberships.organizationId, orgId),
            eq(memberships.userId, editorB.actor.id),
          ),
        );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: memberCheckpoint.approvalId, expectedVersion: 1 },
            ownerB,
            randomUUID(),
          ),
        "FORBIDDEN",
      );

      // 3. Legacy pre-0028 personal-ai:<tokenId> rows (originKind=null, originRefId=null)
      //    revalidate personalMcpTokens and fail closed when revoked or missing.
      const legacyLiveTokenId = randomUUID();
      const legacyRevokedTokenId = randomUUID();
      await db.insert(personalMcpTokens).values([
        {
          organizationId: orgId,
          id: legacyLiveTokenId,
          userId: editorA.actor.id,
          name: "Legacy Live PAI",
          authMethod: "token",
          secretHash: personalTokenHash(`oe_user_${randomUUID()}`),
        },
        {
          organizationId: orgId,
          id: legacyRevokedTokenId,
          userId: editorA.actor.id,
          name: "Legacy Revoked PAI",
          authMethod: "token",
          secretHash: null,
          revokedAt: new Date(),
        },
      ]);

      const legacyRevokedId = randomUUID();
      const legacyMissingId = randomUUID();
      const legacyLiveId = randomUUID();
      await db.insert(workspaceApprovals).values([
        {
          organizationId: orgId,
          id: legacyRevokedId,
          agentId: `personal-ai:${legacyRevokedTokenId}`,
          action: "regmod.extSend",
          riskTier: "external_effect",
          input: { to: "legacy-revoked@example.test" },
          permissions: ["regmod:write"],
          fingerprint: `fp-${legacyRevokedId}`,
          status: "pending",
          requesterKind: "agent",
          requesterId: "",
          originKind: null,
          originRefId: null,
        },
        {
          organizationId: orgId,
          id: legacyMissingId,
          agentId: `personal-ai:${randomUUID()}`,
          action: "regmod.extSend",
          riskTier: "external_effect",
          input: { to: "legacy-missing@example.test" },
          permissions: ["regmod:write"],
          fingerprint: `fp-${legacyMissingId}`,
          status: "pending",
          requesterKind: "agent",
          requesterId: "",
          originKind: null,
          originRefId: null,
        },
        {
          organizationId: orgId,
          id: legacyLiveId,
          agentId: `personal-ai:${legacyLiveTokenId}`,
          action: "regmod.extSend",
          riskTier: "external_effect",
          input: { to: "legacy-live@example.test" },
          permissions: ["regmod:write"],
          fingerprint: `fp-${legacyLiveId}`,
          status: "pending",
          requesterKind: "agent",
          requesterId: "",
          originKind: null,
          originRefId: null,
        },
      ]);

      for (const badLegacyId of [legacyRevokedId, legacyMissingId]) {
        const err = await expectActionError(
          () =>
            runtime.execute(
              "workspace.approval.approve",
              { id: badLegacyId, expectedVersion: 1 },
              ownerB,
              randomUUID(),
            ),
          "FORBIDDEN",
        );
        assert.match(err.message, /revoked or expired/);
      }

      const legacyLiveApproved = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.approve",
          { id: legacyLiveId, expectedVersion: 1 },
          ownerB,
          randomUUID(),
        ),
      );
      assert.equal(legacyLiveApproved.status, "approved");

      // 4. Removed member or demoted viewer cannot execute a pending approval (assertRequesterStandingInTx).
      const demotedEditorPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "regmod.extSend",
          { to: "demoted@example.test" },
          editorA,
          randomUUID(),
        ),
      );
      await setMembership(db, orgId, editorA.actor.id, "viewer");
      const viewerErr = await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: demotedEditorPending.approvalId, expectedVersion: 1 },
            ownerB,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
      assert.match(viewerErr.message, /viewer/);

      await db
        .delete(memberships)
        .where(
          and(
            eq(memberships.organizationId, orgId),
            eq(memberships.userId, editorA.actor.id),
          ),
        );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: demotedEditorPending.approvalId, expectedVersion: 1 },
            ownerB,
            randomUUID(),
          ),
        "FORBIDDEN",
      );

      // 5. clock_timestamp() boundary check: an in-transaction wait across expiresAt
      //    sees real wall-clock DB time (not frozen transaction start now()) and rejects with CONFLICT.
      const clockPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "regmod.extSend",
          { to: "clock@example.test" },
          ownerA,
          randomUUID(),
        ),
      );
      await db.execute(
        sql`update "workspace_approvals" set "expires_at" = clock_timestamp() + interval '400 milliseconds' where "organization_id" = ${orgId} and "id" = ${clockPending.approvalId}`,
      );
      await db.transaction(async (tx) => {
        const preCheck = (await tx.execute(
          sql`select (now() < "expires_at") as "txStartStillValid" from "workspace_approvals" where "organization_id" = ${orgId} and "id" = ${clockPending.approvalId}`,
        )) as unknown as Array<{ txStartStillValid: boolean }>;
        assert.equal(preCheck[0]?.txStartStillValid, true);

        await tx.execute(sql`select pg_sleep(0.6)`);

        const err = await expectActionError(
          () =>
            actions.invoke(
              "workspace.approval.approve",
              { id: clockPending.approvalId, expectedVersion: 1 },
              {
                organizationId: orgId,
                actor: ownerB.actor,
                permissions: ownerB.permissions,
                tx,
              },
            ),
          "CONFLICT",
        );
        assert.match(err.message, /expired/);
      });

      // 6. Held read action preserves originalResponsibleUserIds across managedAgents.ownerUserId reassignment.
      const readAgentId = `agent:held-read-${randomUUID().slice(0, 8)}`;
      await runtime.execute(
        "workspace.agent.register",
        {
          agentId: readAgentId,
          name: "Held Read Agent",
          description: "Tests Four-Eyes across reassignment on held reads",
          responsibleUserId: ownerA.actor.id,
          autonomyPolicy: {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            read: "approve",
          },
        },
        ownerA,
        randomUUID(),
      );
      const heldReadPending = PendingApprovalOutcome.parse(
        await runtime.execute(
          "regmod.heldRead",
          { query: "sensitive-search" },
          {
            organizationId: orgId,
            actor: { kind: "agent", id: readAgentId },
            permissions: ["regmod:read"],
          },
          randomUUID(),
        ),
      );
      const heldReadView = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.get",
          { id: heldReadPending.approvalId },
          ownerB,
        ),
      );
      assert.equal(heldReadView.requestedByMemberId, ownerA.actor.id);
      assert.equal(heldReadView.originKind, "agent_run");
      assert.equal(heldReadView.originRefId, readAgentId);
      assert.ok(
        heldReadView.policyDecision?.originalResponsibleUserIds?.includes(
          ownerA.actor.id,
        ),
      );

      await runtime.execute(
        "workspace.agent.reassign",
        {
          agentId: readAgentId,
          expectedVersion: 1,
          responsibleUserId: ownerC.actor.id,
        },
        ownerA,
        randomUUID(),
      );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: heldReadPending.approvalId, expectedVersion: 1 },
            ownerA,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
      await expectActionError(
        () =>
          runtime.execute(
            "workspace.approval.approve",
            { id: heldReadPending.approvalId, expectedVersion: 1 },
            ownerC,
            randomUUID(),
          ),
        "FORBIDDEN",
      );
      const heldReadApproved = WorkspaceApproval.parse(
        await runtime.execute(
          "workspace.approval.approve",
          { id: heldReadPending.approvalId, expectedVersion: 1 },
          ownerB,
          randomUUID(),
        ),
      );
      assert.equal(heldReadApproved.status, "approved");
    } finally {
      if (prevAppKey === undefined) {
        delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
      } else {
        process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevAppKey;
      }
    }
  },
);

test("Wave 1A: computeGrantContentHash stability and Trust Grant scope/budget tightening", () => {
  const schedId = randomUUID();
  const defHash = "hash-sched-v1-0123456789";
  const audHash = "hash-audience-a-0123456789";

  const baseGrant = makeGrant({
    id: "grant-hash-test",
    name: "Weekly newsletter send",
    mode: "veto_window",
    vetoWindowMinutes: 30,
    actor: {
      kind: "agent",
      agentId: "agent:newsletter",
      scheduleId: schedId,
      scheduleDefinitionHash: defHash,
      triggerKind: "cron",
    },
    pinnedScope: {
      audienceDefinitionHash: audHash,
      senderIds: ["sender-1"],
      allowedRecipientScope: "pinned_audience",
    },
    budget: {
      maxRecipientsPerExecution: 200,
    },
  });

  // Cosmetic rename must NOT change the content hash.
  const renamedGrant = { ...baseGrant, name: "Renamed newsletter send" };
  assert.equal(
    computeGrantContentHash(baseGrant),
    computeGrantContentHash(renamedGrant),
  );

  // Semantic edits (veto window, schedule hash, budget, pinnedScope, enabled) MUST change hash.
  const editedBudget = {
    ...baseGrant,
    budget: { maxRecipientsPerExecution: 201 },
  };
  assert.notEqual(
    computeGrantContentHash(baseGrant),
    computeGrantContentHash(editedBudget),
  );

  const editedHash = {
    ...baseGrant,
    actor: { ...baseGrant.actor, scheduleDefinitionHash: "hash-sched-v2-0123456789" },
  };
  assert.notEqual(
    computeGrantContentHash(baseGrant),
    computeGrantContentHash(editedHash),
  );

  // Agent grant with scheduleId + scheduleDefinitionHash must fail closed on mismatch or missing hash.
  const policy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [baseGrant],
  });
  const matched = evaluateApprovalPolicy(
    baseEvalInput({
      policy,
      actor: {
        requesterKind: "agent",
        requesterId: "agent:newsletter",
        agentId: "agent:newsletter",
        scheduleId: schedId,
        scheduleDefinitionHash: defHash,
        triggerKind: "cron",
      },
      facts: {
        audienceDefinitionHash: audHash,
        senderId: "sender-1",
        recipientCount: 100,
      },
    }),
  );
  assert.equal(matched.outcome, "veto_window");
  assert.equal(matched.matchedGrantId, "grant-hash-test");

  const wrongSchedHash = evaluateApprovalPolicy(
    baseEvalInput({
      policy,
      actor: {
        requesterKind: "agent",
        requesterId: "agent:newsletter",
        agentId: "agent:newsletter",
        scheduleId: schedId,
        scheduleDefinitionHash: "hash-sched-tampered-0123456789",
        triggerKind: "cron",
      },
      facts: {
        audienceDefinitionHash: audHash,
        senderId: "sender-1",
        recipientCount: 100,
      },
    }),
  );
  assert.equal(wrongSchedHash.outcome, "require_approval");
  assert.equal(wrongSchedHash.matchedGrantId, null);

  // Negative recipientCount or empty audienceDefinitionHash or externalSend on workspace_members fails closed.
  const negativeRecipients = evaluateApprovalPolicy(
    baseEvalInput({
      policy,
      actor: {
        requesterKind: "agent",
        requesterId: "agent:newsletter",
        agentId: "agent:newsletter",
        scheduleId: schedId,
        scheduleDefinitionHash: defHash,
        triggerKind: "cron",
      },
      facts: {
        audienceDefinitionHash: audHash,
        senderId: "sender-1",
        recipientCount: -1,
      },
    }),
  );
  assert.equal(negativeRecipients.outcome, "require_approval");
  assert.equal(negativeRecipients.matchedGrantId, null);

  const memberScopeGrant = makeGrant({
    id: "grant-members-only",
    action: "p0mod.internalAutoOnly",
    mode: "auto",
    actor: {
      kind: "schedule",
      scheduleId: schedId,
      scheduleDefinitionHash: defHash,
    },
    pinnedScope: {
      allowedRecipientScope: "workspace_members",
    },
    budget: { maxExecutionsPerWindow: 5, windowHours: 24 },
  });
  const memberPolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [memberScopeGrant],
  });
  const externalAttempt = evaluateApprovalPolicy(
    baseEvalInput({
      policy: memberPolicy,
      action: {
        name: "p0mod.internalAutoOnly",
        plugin: "p0mod",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        alwaysRequireAgentApproval: false,
        governanceExcluded: false,
        governanceCategories: ["external_send"],
        allowPolicyGrant: true,
      },
      actor: {
        requesterKind: "automation",
        requesterId: `schedule:${schedId}`,
        scheduleId: schedId,
        scheduleDefinitionHash: defHash,
      },
      facts: {
        recipientScope: "workspace_members",
        externalSend: true,
      },
      reservationLedgerReady: true,
    }),
  );
  assert.equal(externalAttempt.outcome, "require_approval");
  assert.equal(externalAttempt.matchedGrantId, null);
});

test("validateTrustGrantRule and Wave 3A pinning/revocation/lineage trace guards", () => {
  const nowMs = Date.parse("2026-12-20T00:00:00.000Z");

  // Valid 30d grant passes.
  assert.equal(validateTrustGrantRule(makeGrant(), { nowMs }), null);

  // Empty budget or windowHours-only fails.
  assert.match(
    validateTrustGrantRule(
      makeGrant({ action: "p0mod.internalAutoOnly", budget: {}, pinnedScope: {} }),
      { nowMs },
    ) ?? "",
    /budget/i,
  );
  assert.match(
    validateTrustGrantRule(
      makeGrant({
        action: "p0mod.internalAutoOnly",
        budget: { windowHours: 24 },
        pinnedScope: {},
      }),
      { nowMs },
    ) ?? "",
    /budget/i,
  );

  // Missing or out-of-ceiling expiresAt fails.
  assert.match(
    validateTrustGrantRule(makeGrant({ expiresAt: null }), { nowMs }) ?? "",
    /expiresAt/i,
  );
  assert.match(
    validateTrustGrantRule(makeGrant({ expiresAt: "2099-01-01T00:00:00.000Z" }), { nowMs }) ?? "",
    /30d/i,
  );
  assert.equal(
    validateTrustGrantRule(
      makeGrant({ duration: "90d", expiresAt: "2027-03-19T00:00:00.000Z" }),
      { nowMs },
    ),
    null,
  );

  // broadcasts.campaign.schedule requires maxRecipientsPerExecution + pinned_audience + audienceDefinitionHash + senderIds.
  assert.match(
    validateTrustGrantRule(
      makeGrant({ budget: { maxExecutionsPerWindow: 5, windowHours: 24 } }),
      { nowMs },
    ) ?? "",
    /maxRecipientsPerExecution/i,
  );
  assert.match(
    validateTrustGrantRule(
      makeGrant({
        pinnedScope: {
          allowedRecipientScope: "workspace_members",
          audienceDefinitionHash: "hash-audience-default-0123456789",
          senderIds: ["sender-1"],
        },
      }),
      { nowMs },
    ) ?? "",
    /pinned_audience/i,
  );
  assert.match(
    validateTrustGrantRule(
      makeGrant({
        pinnedScope: {
          allowedRecipientScope: "pinned_audience",
          senderIds: ["sender-1"],
        },
      }),
      { nowMs },
    ) ?? "",
    /audienceDefinitionHash/i,
  );
  assert.match(
    validateTrustGrantRule(
      makeGrant({
        pinnedScope: {
          allowedRecipientScope: "pinned_audience",
          audienceDefinitionHash: "hash-audience-default-0123456789",
          senderIds: [],
        },
      }),
      { nowMs },
    ) ?? "",
    /senderIds/i,
  );

  // Scheduled agent grant requires scheduleDefinitionHash.
  assert.match(
    validateTrustGrantRule(
      makeGrant({
        actor: { kind: "agent", agentId: "agent:newsletter", scheduleId: "sched-1" },
      }),
      { nowMs },
    ) ?? "",
    /scheduleDefinitionHash/i,
  );

  // automation_rule grant requires definitionHash.
  assert.match(
    validateTrustGrantRule(
      makeGrant({
        actor: { kind: "automation_rule", ruleId: "rule-1" },
      }),
      { nowMs },
    ) ?? "",
    /definitionHash/i,
  );

  // Evaluator fails closed on unpinned/unbounded legacy grants.
  const legacyInvalidPolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [
      makeGrant({
        id: "legacy-unpinned-broadcast",
        budget: { maxExecutionsPerWindow: 5, windowHours: 24 },
        pinnedScope: {},
      }),
    ],
  });
  const legacyTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: legacyInvalidPolicy,
      now: new Date(nowMs),
      reservationLedgerReady: true,
    }),
  );
  assert.equal(legacyTrace.outcome, "require_approval");
  assert.equal(legacyTrace.matchedGrantId, null);

  // Evaluator rejects grants with revokedAt set in grantStates.
  const activePolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [makeGrant({ id: "grant-revoked" })],
  });
  const revokedTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: activePolicy,
      now: new Date(nowMs),
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      reservationLedgerReady: true,
      grantStates: new Map([
        [
          "grant-revoked",
          {
            pausedAt: null,
            revokedAt: new Date(nowMs - 1000),
            autoPausedByBreaker: false,
          },
        ],
      ]),
    }),
  );
  assert.equal(revokedTrace.outcome, "require_approval");
  assert.equal(revokedTrace.matchedGrantId, null);

  // automation_rule definitionHash pinning & lineage trace propagation.
  const ruleGrant = makeGrant({
    id: "grant-auto-rule",
    actor: {
      kind: "automation_rule",
      ruleId: "rule-1",
      definitionHash: "hash-auto-rule-v1-0123456789",
    },
  });
  const rulePolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [ruleGrant],
  });
  const ruleMismatch = evaluateApprovalPolicy(
    baseEvalInput({
      policy: rulePolicy,
      now: new Date(nowMs),
      actor: {
        requesterKind: "automation",
        requesterId: "rule-1",
        automationRuleId: "rule-1",
        automationDefinitionHash: "hash-auto-rule-v2-changed",
      },
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      reservationLedgerReady: true,
    }),
  );
  assert.equal(ruleMismatch.outcome, "require_approval");
  assert.equal(ruleMismatch.matchedGrantId, null);
  assert.equal(ruleMismatch.requesterAutomationDefinitionHash, "hash-auto-rule-v2-changed");

  const lineageTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: DEFAULT_APPROVAL_POLICY_V2,
      now: new Date(nowMs),
      actor: {
        requesterKind: "agent",
        requesterId: "agent:newsletter",
        agentId: "agent:newsletter",
        scheduleId: "sched-ctx-1",
        scheduleDefinitionHash: "hash-sched-ctx-0123456789",
        triggerKind: "cron",
      },
    }),
  );
  assert.equal(lineageTrace.requesterScheduleId, "sched-ctx-1");
  assert.equal(lineageTrace.requesterScheduleDefinitionHash, "hash-sched-ctx-0123456789");
  assert.equal(lineageTrace.requesterTriggerKind, "cron");

  const ruleMatch = evaluateApprovalPolicy(
    baseEvalInput({
      policy: rulePolicy,
      now: new Date(nowMs),
      actor: {
        requesterKind: "automation",
        requesterId: "rule-1",
        automationRuleId: "rule-1",
        automationDefinitionHash: "hash-auto-rule-v1-0123456789",
      },
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      reservationLedgerReady: true,
    }),
  );
  assert.equal(ruleMatch.outcome, "allow");
  assert.equal(ruleMatch.matchedGrantId, "grant-auto-rule");
  assert.equal(ruleMatch.requesterAutomationDefinitionHash, "hash-auto-rule-v1-0123456789");

  // Evaluator rejects legacy/reverted overlong 30d grant (e.g. expiresAt 2099) at runtime.
  const overlongPolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [
      makeGrant({
        id: "legacy-overlong-30d",
        duration: "30d",
        expiresAt: "2099-01-01T00:00:00.000Z",
      }),
    ],
  });
  const overlongTrace = evaluateApprovalPolicy(
    baseEvalInput({
      policy: overlongPolicy,
      now: new Date(nowMs),
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      reservationLedgerReady: true,
    }),
  );
  assert.equal(overlongTrace.outcome, "require_approval");
  assert.equal(overlongTrace.matchedGrantId, null);
});

test("Phase 3 evaluator: ongoing validation, 90d check-in degradation, 30d dormancy, grantor standing, redraft bypass, and allowExpired", () => {
  const nowMs = Date.parse("2026-12-20T00:00:00.000Z");
  const now = new Date(nowMs);

  // Expired bounded grant rejected normally, allowed when allowExpired=true (unchanged/disabled carryover).
  const expiredGrant = makeGrant({
    id: "grant-expired-bounded",
    expiresAt: "2026-12-01T00:00:00.000Z",
  });
  assert.match(
    validateTrustGrantRule(expiredGrant, { nowMs }) ?? "",
    /in the future/i,
  );
  assert.equal(
    validateTrustGrantRule(expiredGrant, { nowMs, allowExpired: true }),
    null,
  );

  // Ongoing grant requires expiresAt=null and promotedFromDuration + valid promotedAt.
  const ongoingGrant = makeGrant({
    id: "grant-ongoing-valid",
    duration: "ongoing",
    expiresAt: null,
    promotedFromDuration: "30d",
    promotedAt: new Date(nowMs - 5 * 86_400_000).toISOString(),
  });
  assert.equal(validateTrustGrantRule(ongoingGrant, { nowMs }), null);
  assert.match(
    validateTrustGrantRule(
      { ...ongoingGrant, expiresAt: "2027-01-18T00:00:00.000Z" },
      { nowMs },
    ) ?? "",
    /expiresAt = null/i,
  );

  const ongoingPolicy = ApprovalPolicyConfigurationV2.parse({
    ...DEFAULT_APPROVAL_POLICY_V2,
    trustGrants: [ongoingGrant],
  });

  // 1. Healthy ongoing grant matches "auto".
  const healthy = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ongoingPolicy,
      now,
      grantStates: new Map([
        [
          ongoingGrant.id,
          {
            lastExecutedAt: new Date(nowMs - 2 * 86_400_000),
            nextCheckInDueAt: new Date(nowMs + 85 * 86_400_000),
            grantorStandingOk: true,
          },
        ],
      ]),
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      reservationLedgerReady: true,
    }),
  );
  assert.equal(healthy.outcome, "allow");
  assert.equal(healthy.matchedGrantId, ongoingGrant.id);

  // 2. Overdue 90-day check-in degrades "auto" -> "veto_window" (60m default).
  const overdueCheckIn = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ongoingPolicy,
      now,
      grantStates: new Map([
        [
          ongoingGrant.id,
          {
            lastExecutedAt: new Date(nowMs - 2 * 86_400_000),
            nextCheckInDueAt: new Date(nowMs - 1_000),
            grantorStandingOk: true,
          },
        ],
      ]),
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      reservationLedgerReady: true,
    }),
  );
  assert.equal(overdueCheckIn.outcome, "veto_window");
  assert.equal(overdueCheckIn.matchedGrantId, ongoingGrant.id);
  assert.equal(overdueCheckIn.vetoWindowMinutes, 60);

  // 3. >30 days since lastExecutedAt triggers dormancy exclusion.
  const dormant = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ongoingPolicy,
      now,
      grantStates: new Map([
        [
          ongoingGrant.id,
          {
            lastExecutedAt: new Date(nowMs - 31 * 86_400_000),
            nextCheckInDueAt: new Date(nowMs + 50 * 86_400_000),
            grantorStandingOk: true,
          },
        ],
      ]),
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      reservationLedgerReady: true,
    }),
  );
  assert.equal(dormant.outcome, "require_approval");
  assert.equal(dormant.matchedGrantId, null);

  // 4. Grantor standing lost blocks Trust Grant match.
  const standingLost = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ongoingPolicy,
      now,
      grantStates: new Map([
        [
          ongoingGrant.id,
          {
            lastExecutedAt: new Date(nowMs - 2 * 86_400_000),
            nextCheckInDueAt: new Date(nowMs + 50 * 86_400_000),
            grantorStandingOk: false,
          },
        ],
      ]),
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      reservationLedgerReady: true,
    }),
  );
  assert.equal(standingLost.outcome, "require_approval");
  assert.equal(standingLost.matchedGrantId, null);

  // 5. Redraft resubmission (redraftAttempt > 0) always lands on manual approval floor.
  const redraftBypass = evaluateApprovalPolicy(
    baseEvalInput({
      policy: ongoingPolicy,
      now,
      actor: {
        requesterKind: "agent",
        requesterId: "agent:newsletter",
        agentId: "agent:newsletter",
        redraftAttempt: 1,
      },
      grantStates: new Map([
        [
          ongoingGrant.id,
          {
            lastExecutedAt: new Date(nowMs - 2 * 86_400_000),
            nextCheckInDueAt: new Date(nowMs + 50 * 86_400_000),
            grantorStandingOk: true,
          },
        ],
      ]),
      facts: {
        recipientCount: 10,
        audienceDefinitionHash: "hash-audience-default-0123456789",
        senderId: "sender-1",
      },
      reservationLedgerReady: true,
    }),
  );
  assert.equal(redraftBypass.outcome, "require_approval");
  assert.equal(redraftBypass.decidingLayer, "locked_floor");
  assert.equal(redraftBypass.matchedGrantId, null);
});
