import { createHash } from "node:crypto";
import {
  ApprovalPolicyConfiguration,
  ApprovalPolicyConfigurationV2,
  DEFAULT_APPROVAL_POLICY_V2,
  type ActionRiskTier,
  type ApprovalPolicyDecisionTrace,
  type ApproverEligibility,
  type AutonomyDecision,
  type ExternalToolDefaultApproval,
  type ExtraCheckRule,
  type GovernanceCategory,
  type RequesterKind,
  type TrustGrantRule,
} from "@owneverything/contracts";
import { currentConfiguration } from "../configuration/store.ts";
import type { DbExecutor } from "../db/index.ts";

export const APPROVAL_POLICY_KEY = "workspace.approval.policy";

const MAX_POLICY_CACHE_ENTRIES = 1000;
const policyCache = new Map<string, ApprovalPolicyConfigurationV2>();

export function clearApprovalPolicyCacheForTests(): void {
  policyCache.clear();
}

function canonicalizeJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalizeJson(entry)).join(",")}]`;
  }
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, entry]) => entry !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries
      .map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v)}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * Deterministic content hash of a Trust Grant's semantic authorization fields.
 * Excludes cosmetic metadata such as `name` so renaming does not invalidate
 * live authorizations, while any change to scope, actor, mode, veto window,
 * expiry, budget, or enabled flag produces a distinct hash.
 */
export function computeGrantContentHash(grant: TrustGrantRule): string {
  return createHash("sha256")
    .update(
      canonicalizeJson({
        id: grant.id,
        enabled: grant.enabled,
        actor: grant.actor,
        action: grant.action,
        mode: grant.mode,
        vetoWindowMinutes: grant.vetoWindowMinutes ?? null,
        duration: grant.duration,
        expiresAt: grant.expiresAt,
        ...(grant.promotedFromDuration !== undefined
          ? { promotedFromDuration: grant.promotedFromDuration }
          : {}),
        ...(grant.promotedAt !== undefined
          ? { promotedAt: grant.promotedAt }
          : {}),
        budget: grant.budget,
        pinnedScope: grant.pinnedScope,
      }),
    )
    .digest("hex");
}

export const ONGOING_CHECKIN_INTERVAL_MS = 90 * 86_400_000;
export const ONGOING_DORMANCY_MS = 30 * 86_400_000;

export function validateTrustGrantRule(
  grant: TrustGrantRule,
  options?: { nowMs?: number; allowExpired?: boolean },
): string | null {
  const budget = grant.budget;
  const hasCap =
    budget.maxExecutionsPerWindow !== undefined ||
    budget.maxRecipientsPerExecution !== undefined ||
    budget.maxRecipientsPerWindow !== undefined ||
    budget.maxAmountMinorPerWindow !== undefined;
  if (!hasCap) {
    return `Trust grant "${grant.id}" must specify at least one execution, recipient, or amount budget cap`;
  }

  for (const [label, value] of [
    ["maxExecutionsPerWindow", budget.maxExecutionsPerWindow],
    ["windowHours", budget.windowHours],
    ["maxRecipientsPerExecution", budget.maxRecipientsPerExecution],
    ["maxRecipientsPerWindow", budget.maxRecipientsPerWindow],
    ["maxAmountMinorPerWindow", budget.maxAmountMinorPerWindow],
  ] as const) {
    if (
      value !== undefined &&
      (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0)
    ) {
      return `Trust grant "${grant.id}" has invalid budget bound "${label}"`;
    }
  }

  if (grant.duration === "ongoing") {
    if (grant.expiresAt !== null) {
      return `Ongoing trust grant "${grant.id}" must have expiresAt = null`;
    }
    if (
      (grant.promotedFromDuration !== "30d" &&
        grant.promotedFromDuration !== "90d") ||
      !grant.promotedAt ||
      !Number.isFinite(Date.parse(grant.promotedAt))
    ) {
      return `Ongoing trust grant "${grant.id}" must record promotedFromDuration and a valid promotedAt timestamp`;
    }
  } else {
    if (grant.expiresAt === null) {
      return `Trust grant "${grant.id}" must specify a bounded expiresAt timestamp`;
    }
    const expiresMs = Date.parse(grant.expiresAt);
    if (!Number.isFinite(expiresMs)) {
      return `Trust grant "${grant.id}" has invalid expiresAt timestamp`;
    }
    if (options?.nowMs !== undefined) {
      if (!options.allowExpired && expiresMs <= options.nowMs) {
        return `Trust grant "${grant.id}" expiresAt must be in the future`;
      }
      const maxDurationMs =
        (grant.duration === "30d" ? 30 : 90) * 86_400_000 + 300_000;
      if (expiresMs > options.nowMs + maxDurationMs) {
        return `Trust grant "${grant.id}" expiresAt exceeds ${grant.duration} duration ceiling`;
      }
    }
  }

  if (grant.actor.kind === "agent" && grant.actor.scheduleId) {
    if (
      typeof grant.actor.scheduleDefinitionHash !== "string" ||
      grant.actor.scheduleDefinitionHash.trim().length === 0
    ) {
      return `Trust grant "${grant.id}" for scheduled agent must pin scheduleDefinitionHash`;
    }
  }

  if (grant.actor.kind === "automation_rule") {
    if (
      typeof grant.actor.definitionHash !== "string" ||
      grant.actor.definitionHash.trim().length === 0
    ) {
      return `Trust grant "${grant.id}" for automation_rule must pin definitionHash`;
    }
  }

  if (grant.actor.kind === "schedule") {
    if (
      typeof grant.actor.scheduleDefinitionHash !== "string" ||
      grant.actor.scheduleDefinitionHash.trim().length === 0
    ) {
      return `Trust grant "${grant.id}" for schedule must pin scheduleDefinitionHash`;
    }
  }

  if (grant.action === "broadcasts.campaign.schedule") {
    if (
      budget.maxRecipientsPerExecution === undefined ||
      budget.maxRecipientsPerExecution < 1
    ) {
      return `Trust grant "${grant.id}" for broadcasts.campaign.schedule requires budget.maxRecipientsPerExecution >= 1`;
    }
    if (grant.pinnedScope.allowedRecipientScope !== "pinned_audience") {
      return `Trust grant "${grant.id}" for broadcasts.campaign.schedule requires pinnedScope.allowedRecipientScope = "pinned_audience"`;
    }
    if (
      typeof grant.pinnedScope.audienceDefinitionHash !== "string" ||
      grant.pinnedScope.audienceDefinitionHash.trim().length === 0
    ) {
      return `Trust grant "${grant.id}" for broadcasts.campaign.schedule requires pinnedScope.audienceDefinitionHash`;
    }
    if (
      !Array.isArray(grant.pinnedScope.senderIds) ||
      grant.pinnedScope.senderIds.length === 0
    ) {
      return `Trust grant "${grant.id}" for broadcasts.campaign.schedule requires non-empty pinnedScope.senderIds`;
    }
  }

  return null;
}

export function migrateApprovalPolicyV1ToV2(
  content: unknown,
  fromVersion = 1,
): ApprovalPolicyConfigurationV2 {
  if (fromVersion === 2) {
    return ApprovalPolicyConfigurationV2.parse(content);
  }
  if (fromVersion !== 1) {
    throw new Error(
      `Unsupported ${APPROVAL_POLICY_KEY} schemaVersion: ${fromVersion}`,
    );
  }
  if (
    content === null ||
    typeof content !== "object" ||
    Array.isArray(content)
  ) {
    throw new Error(
      `Invalid ${APPROVAL_POLICY_KEY} v1 content: expected an object`,
    );
  }
  const v1 = ApprovalPolicyConfiguration.parse(content);
  return ApprovalPolicyConfigurationV2.parse({
    schemaVersion: 2,
    humanConfirmationForAiSends: v1.humanConfirmationForAiSends,
    fourEyesApproval: v1.fourEyesApproval,
    extraChecks: [],
    trustGrants: [],
  });
}

/**
 * Fail-closed workspace approval policy loader (ADR 0095).
 * Returns V2 default only when zero policy revisions exist; upgrades V1 rows
 * deterministically; throws fail-closed on DB errors or invalid policy JSON;
 * caches parsed V2 policies strictly by `(organizationId, id, revision)`.
 */
export async function loadApprovalPolicyStrict(
  tx: DbExecutor,
  organizationId: string,
): Promise<{
  revision: number | null;
  content: ApprovalPolicyConfigurationV2;
}> {
  const current = await currentConfiguration(
    tx,
    organizationId,
    APPROVAL_POLICY_KEY,
  );
  if (!current) {
    return {
      revision: null,
      content: ApprovalPolicyConfigurationV2.parse(DEFAULT_APPROVAL_POLICY_V2),
    };
  }
  if (
    current.content === null ||
    typeof current.content !== "object" ||
    Array.isArray(current.content)
  ) {
    throw new Error(
      `Invalid ${APPROVAL_POLICY_KEY} revision ${current.revision}: content must be an object`,
    );
  }
  const cacheKey = `${organizationId}:${current.id}:${current.revision}`;
  const cached = policyCache.get(cacheKey);
  if (cached) {
    return { revision: current.revision, content: structuredClone(cached) };
  }
  let parsed: ApprovalPolicyConfigurationV2;
  if (current.schemaVersion === 1) {
    parsed = migrateApprovalPolicyV1ToV2(current.content, 1);
  } else if (current.schemaVersion === 2) {
    parsed = ApprovalPolicyConfigurationV2.parse(current.content);
  } else {
    throw new Error(
      `Unsupported ${APPROVAL_POLICY_KEY} schemaVersion: ${current.schemaVersion}`,
    );
  }
  if (policyCache.size >= MAX_POLICY_CACHE_ENTRIES) {
    const oldestKey = policyCache.keys().next().value;
    if (oldestKey !== undefined) {
      policyCache.delete(oldestKey);
    }
  }
  policyCache.set(cacheKey, parsed);
  return { revision: current.revision, content: structuredClone(parsed) };
}

export interface PolicyEvalInput {
  readonly policy: ApprovalPolicyConfigurationV2;
  readonly now: Date;
  readonly action: {
    readonly name: string;
    readonly plugin: string;
    readonly mutation: boolean;
    readonly riskTier: ActionRiskTier;
    readonly externalSend: boolean;
    readonly alwaysRequireAgentApproval: boolean;
    readonly governanceExcluded: boolean;
    readonly governanceCategories: readonly GovernanceCategory[];
    readonly allowPolicyGrant: boolean;
  };
  readonly actor: {
    readonly requesterKind: RequesterKind;
    readonly requesterId: string;
    readonly userId?: string | null;
    readonly agentId?: string | null;
    readonly personalTokenId?: string | null;
    readonly automationRuleId?: string | null;
    readonly automationDefinitionHash?: string | null;
    readonly scheduleId?: string | null;
    readonly scheduleDefinitionHash?: string | null;
    readonly triggerKind?: "cron" | "manual" | "resumed" | null;
    readonly identityEnabled?: boolean;
    readonly hasApprovedBy?: boolean;
    readonly isUiPlugin?: boolean;
    readonly forceApproval?: boolean;
    readonly redraftAttempt?: number;
  };
  readonly agentAutonomyDecision?: AutonomyDecision | null;
  readonly agentActionOverride?: AutonomyDecision | null;
  readonly externalTool?: {
    readonly installationId?: string | null;
    readonly toolName: string;
    readonly schemaHash?: string | null;
    readonly defaultApproval?: ExternalToolDefaultApproval | null;
    readonly requiresReconfirmation?: boolean;
  } | null;
  readonly runtimeState?: {
    readonly emergencyPausedAt?: Date | null;
    readonly emergencyPausedBy?: string | null;
  } | null;
  readonly grantStates?: ReadonlyMap<
    string,
    {
      readonly pausedAt?: Date | null;
      readonly pauseReason?: string | null;
      readonly autoPausedByBreaker?: boolean;
      readonly revokedAt?: Date | null;
      readonly revocationGeneration?: number;
      readonly lastCheckedInAt?: Date | null;
      readonly nextCheckInDueAt?: Date | null;
      readonly degradedToVetoAt?: Date | null;
      readonly degradedReason?: string | null;
      readonly dormantExpiredAt?: Date | null;
      readonly lastExecutedAt?: Date | null;
      readonly grantorStandingOk?: boolean;
    }
  >;
  readonly reservationLedgerReady?: boolean;
  readonly facts?: Readonly<Record<string, unknown>>;
}

function matchesExtraCheck(
  rule: ExtraCheckRule,
  input: PolicyEvalInput,
  effectiveCategories: readonly GovernanceCategory[],
  facts: Readonly<Record<string, unknown>>,
): boolean {
  if (!rule.enabled) return false;

  if (
    rule.governanceCategories &&
    rule.governanceCategories.length > 0 &&
    !rule.governanceCategories.some((c) => effectiveCategories.includes(c))
  ) {
    return false;
  }

  if (rule.modules && rule.modules.length > 0) {
    const customModuleId =
      typeof facts["customModuleId"] === "string"
        ? facts["customModuleId"]
        : null;
    const customModuleSlug =
      typeof facts["customModuleSlug"] === "string"
        ? facts["customModuleSlug"]
        : null;
    const matchesModule =
      rule.modules.includes(input.action.plugin) ||
      (customModuleId !== null && rule.modules.includes(customModuleId)) ||
      (customModuleSlug !== null && rule.modules.includes(customModuleSlug));
    if (!matchesModule) return false;
  }

  if (
    rule.actions &&
    rule.actions.length > 0 &&
    !rule.actions.includes(input.action.name)
  ) {
    return false;
  }

  if (rule.installedExternalTools && rule.installedExternalTools.length > 0) {
    const tool = input.externalTool;
    if (!tool || !tool.installationId || !tool.schemaHash) return false;
    const toolMatched = rule.installedExternalTools.some(
      (pin) =>
        pin.installationId === tool.installationId &&
        pin.toolName === tool.toolName &&
        pin.schemaHash === tool.schemaHash,
    );
    if (!toolMatched) return false;
  }

  if (rule.actors) {
    const sel = rule.actors;
    if (
      sel.actorKinds &&
      sel.actorKinds.length > 0 &&
      !sel.actorKinds.includes(input.actor.requesterKind)
    ) {
      return false;
    }
    if (
      sel.agentIds &&
      sel.agentIds.length > 0 &&
      (!input.actor.agentId || !sel.agentIds.includes(input.actor.agentId))
    ) {
      return false;
    }
    if (
      sel.automationRuleIds &&
      sel.automationRuleIds.length > 0 &&
      (!input.actor.automationRuleId ||
        !sel.automationRuleIds.includes(input.actor.automationRuleId))
    ) {
      return false;
    }
    if (
      sel.scheduleIds &&
      sel.scheduleIds.length > 0 &&
      (!input.actor.scheduleId ||
        !sel.scheduleIds.includes(input.actor.scheduleId))
    ) {
      return false;
    }
    if (
      sel.personalTokenIds &&
      sel.personalTokenIds.length > 0 &&
      (!input.actor.personalTokenId ||
        !sel.personalTokenIds.includes(input.actor.personalTokenId))
    ) {
      return false;
    }
  }

  if (rule.conditions) {
    const cond = rule.conditions;
    if (
      cond.externalSendOnly &&
      !input.action.externalSend &&
      !effectiveCategories.includes("external_send")
    ) {
      return false;
    }
    if (cond.minAmountMinor !== undefined) {
      const amount = facts["amountMinor"];
      if (
        typeof amount !== "number" ||
        !Number.isFinite(amount) ||
        amount < cond.minAmountMinor
      ) {
        return false;
      }
    }
    if (cond.currency !== undefined) {
      const currency = facts["currency"];
      if (
        typeof currency !== "string" ||
        currency.trim().toUpperCase() !== cond.currency.trim().toUpperCase()
      ) {
        return false;
      }
    }
    if (cond.minRecipients !== undefined) {
      const recipients = facts["recipientCount"];
      if (
        typeof recipients !== "number" ||
        !Number.isFinite(recipients) ||
        recipients < cond.minRecipients
      ) {
        return false;
      }
    }
  }

  return true;
}

export function resolveOngoingDormancyAnchorMs(
  lastExecutedAt: Date | null | undefined,
  lastCheckedInAt: Date | null | undefined,
  promotedAt: string | null | undefined,
): number {
  const execMs = lastExecutedAt?.getTime() ?? NaN;
  const checkMs = lastCheckedInAt?.getTime() ?? NaN;
  if (Number.isFinite(execMs) && Number.isFinite(checkMs)) {
    return Math.max(execMs, checkMs);
  }
  if (Number.isFinite(execMs)) return execMs;
  if (Number.isFinite(checkMs)) return checkMs;
  return promotedAt ? Date.parse(promotedAt) : NaN;
}

function matchesTrustGrantScope(
  grant: TrustGrantRule,
  input: PolicyEvalInput,
  facts: Readonly<Record<string, unknown>>,
): boolean {
  if (!grant.enabled) return false;
  if (grant.action !== input.action.name) return false;
  if (validateTrustGrantRule(grant, { nowMs: input.now.getTime() }) !== null) {
    return false;
  }

  const state = input.grantStates?.get(grant.id);
  if (
    state?.pausedAt != null ||
    state?.autoPausedByBreaker === true ||
    state?.revokedAt != null ||
    state?.dormantExpiredAt != null ||
    state?.grantorStandingOk === false
  ) {
    return false;
  }
  if (grant.duration === "ongoing") {
    const anchorMs = resolveOngoingDormancyAnchorMs(
      state?.lastExecutedAt,
      state?.lastCheckedInAt,
      grant.promotedAt,
    );
    if (
      !Number.isFinite(anchorMs) ||
      input.now.getTime() - anchorMs > ONGOING_DORMANCY_MS
    ) {
      return false;
    }
  }

  const actor = grant.actor;
  if (actor.kind === "personal_ai") {
    if (
      input.actor.requesterKind !== "personal_ai" ||
      input.actor.personalTokenId !== actor.tokenId
    ) {
      return false;
    }
  } else if (actor.kind === "automation_rule") {
    if (
      input.actor.requesterKind !== "automation" ||
      input.actor.automationRuleId !== actor.ruleId ||
      Boolean(input.actor.scheduleId) ||
      !actor.definitionHash ||
      input.actor.automationDefinitionHash !== actor.definitionHash
    ) {
      return false;
    }
  } else if (actor.kind === "schedule") {
    if (
      (input.actor.requesterKind !== "automation" &&
        input.actor.requesterKind !== "agent") ||
      !input.actor.scheduleId ||
      input.actor.scheduleId !== actor.scheduleId ||
      !input.actor.scheduleDefinitionHash ||
      input.actor.scheduleDefinitionHash !== actor.scheduleDefinitionHash
    ) {
      return false;
    }
  } else {
    if (
      input.actor.requesterKind !== "agent" ||
      input.actor.agentId !== actor.agentId
    ) {
      return false;
    }
    if (actor.scheduleId && input.actor.scheduleId !== actor.scheduleId) {
      return false;
    }
    if (
      actor.scheduleDefinitionHash &&
      input.actor.scheduleDefinitionHash !== actor.scheduleDefinitionHash
    ) {
      return false;
    }
    if (actor.triggerKind && input.actor.triggerKind !== actor.triggerKind) {
      return false;
    }
  }

  const scope = grant.pinnedScope;
  if (
    scope.audienceDefinitionHash &&
    facts["audienceDefinitionHash"] !== scope.audienceDefinitionHash
  ) {
    return false;
  }
  if (scope.senderIds !== undefined) {
    if (scope.senderIds.length === 0) {
      return false;
    }
    const senderId = facts["senderId"];
    if (typeof senderId !== "string" || !scope.senderIds.includes(senderId)) {
      return false;
    }
  }
  if (
    scope.allowedRecipientScope === "workspace_members" &&
    (facts["recipientScope"] !== "workspace_members" ||
      facts["externalSend"] === true)
  ) {
    return false;
  }
  if (
    scope.allowedRecipientScope === "pinned_audience" &&
    (typeof facts["audienceDefinitionHash"] !== "string" ||
      facts["audienceDefinitionHash"].length === 0)
  ) {
    return false;
  }

  return true;
}

function isTrustGrantWithinBudget(
  grant: TrustGrantRule,
  input: PolicyEvalInput,
  facts: Readonly<Record<string, unknown>>,
): boolean {
  const hasWindowOrTotalCap =
    grant.budget.maxExecutionsPerWindow !== undefined ||
    grant.budget.maxRecipientsPerWindow !== undefined ||
    grant.budget.maxAmountMinorPerWindow !== undefined ||
    grant.budget.windowHours !== undefined;
  if (hasWindowOrTotalCap && input.reservationLedgerReady !== true) {
    return false;
  }

  if (grant.budget.maxRecipientsPerExecution !== undefined) {
    const recipientCount = facts["recipientCount"];
    if (
      typeof recipientCount !== "number" ||
      !Number.isFinite(recipientCount) ||
      recipientCount < 0 ||
      recipientCount > grant.budget.maxRecipientsPerExecution
    ) {
      return false;
    }
  }

  if (
    grant.budget.maxRecipientsPerWindow !== undefined &&
    typeof facts["recipientCount"] === "number" &&
    Number.isFinite(facts["recipientCount"]) &&
    (facts["recipientCount"] < 0 ||
      facts["recipientCount"] > grant.budget.maxRecipientsPerWindow)
  ) {
    return false;
  }

  if (grant.budget.maxAmountMinorPerWindow !== undefined) {
    if (
      grant.budget.currency !== undefined &&
      typeof facts["currency"] === "string" &&
      facts["currency"].toUpperCase() !== grant.budget.currency.toUpperCase()
    ) {
      return false;
    }
    if (
      typeof facts["amountMinor"] === "number" &&
      Number.isFinite(facts["amountMinor"]) &&
      (facts["amountMinor"] < 0 ||
        facts["amountMinor"] > grant.budget.maxAmountMinorPerWindow)
    ) {
      return false;
    }
  }

  return true;
}

/**
 * Pure, deterministic 6-layer policy evaluator (ADR 0095).
 */
export function evaluateApprovalPolicy(
  input: PolicyEvalInput,
): ApprovalPolicyDecisionTrace {
  const trace = evaluateApprovalPolicyInner(input);
  return {
    ...trace,
    ...(input.actor.scheduleId !== undefined
      ? { requesterScheduleId: input.actor.scheduleId }
      : {}),
    ...(input.actor.scheduleDefinitionHash !== undefined
      ? { requesterScheduleDefinitionHash: input.actor.scheduleDefinitionHash }
      : {}),
    ...(input.actor.triggerKind !== undefined
      ? { requesterTriggerKind: input.actor.triggerKind }
      : {}),
    ...(input.actor.automationDefinitionHash !== undefined
      ? {
          requesterAutomationDefinitionHash:
            input.actor.automationDefinitionHash,
        }
      : {}),
  };
}

function evaluateApprovalPolicyInner(
  input: PolicyEvalInput,
): ApprovalPolicyDecisionTrace {
  const factsSnapshot: Record<string, unknown> = { ...(input.facts ?? {}) };

  if (!input.action.mutation) {
    return {
      outcome: "allow",
      matchedExtraCheckIds: [],
      matchedGrantId: null,
      decidingLayer: "read_only",
      requiredApproverRole: "any_approver",
      requireFourEyes: false,
      factsSnapshot,
    };
  }

  if (input.action.governanceExcluded) {
    return {
      outcome: "allow",
      matchedExtraCheckIds: [],
      matchedGrantId: null,
      decidingLayer: "excluded",
      requiredApproverRole: "any_approver",
      requireFourEyes: false,
      factsSnapshot,
    };
  }

  // Layer 2: Explicit denials, disabled identities, MCP schema drift, Emergency Pause.
  if (input.actor.identityEnabled === false) {
    return {
      outcome: "block",
      matchedExtraCheckIds: [],
      matchedGrantId: null,
      decidingLayer: "disabled_identity",
      requiredApproverRole: "any_approver",
      requireFourEyes: false,
      blockedReason: "Actor identity is disabled",
      factsSnapshot,
    };
  }

  if (input.agentAutonomyDecision === "deny") {
    return {
      outcome: "block",
      matchedExtraCheckIds: [],
      matchedGrantId: null,
      decidingLayer: "explicit_deny",
      requiredApproverRole: "any_approver",
      requireFourEyes: false,
      blockedReason: `Action "${input.action.name}" is denied by agent autonomy policy`,
      factsSnapshot,
    };
  }

  if (input.externalTool?.requiresReconfirmation) {
    return {
      outcome: "block",
      matchedExtraCheckIds: [],
      matchedGrantId: null,
      decidingLayer: "schema_drift",
      requiredApproverRole: "any_approver",
      requireFourEyes: false,
      blockedReason: `External tool "${input.externalTool.toolName}" definition changed upstream and requires owner reconfirmation`,
      factsSnapshot,
    };
  }

  const isEmergencyPaused = Boolean(input.runtimeState?.emergencyPausedAt);
  if (
    isEmergencyPaused &&
    (input.actor.requesterKind !== "user" || input.actor.isUiPlugin === true) &&
    !input.actor.hasApprovedBy
  ) {
    return {
      outcome: "block",
      matchedExtraCheckIds: [],
      matchedGrantId: null,
      decidingLayer: "emergency_pause",
      requiredApproverRole: "owner_only",
      requireFourEyes: true,
      blockedReason:
        "Workspace delegated and autonomous execution is paused by an owner emergency pause",
      factsSnapshot,
    };
  }

  // Layer 3: Locked Security Floor.
  const isRedraftResubmission = (input.actor.redraftAttempt ?? 0) > 0;
  const onLockedFloor =
    input.action.riskTier === "admin" ||
    (input.action.alwaysRequireAgentApproval && !input.action.allowPolicyGrant) ||
    input.actor.forceApproval === true ||
    isRedraftResubmission;

  // Layer 4: Mathematical Extra Checks composition.
  const effectiveCategories: GovernanceCategory[] =
    input.action.externalSend &&
    !input.action.governanceCategories.includes("external_send")
      ? [...input.action.governanceCategories, "external_send"]
      : [...input.action.governanceCategories];

  const matchedExtraChecks = input.policy.extraChecks.filter((rule) =>
    matchesExtraCheck(rule, input, effectiveCategories, factsSnapshot),
  );
  const matchedExtraCheckIds = matchedExtraChecks.map((r) => r.id);

  const blockingRule = matchedExtraChecks.find((r) => r.effect === "block");
  if (blockingRule) {
    return {
      outcome: "block",
      matchedExtraCheckIds,
      matchedGrantId: null,
      decidingLayer: "extra_check_block",
      requiredApproverRole: "owner_only",
      requireFourEyes: true,
      blockedReason: `Blocked by workspace approval policy rule "${blockingRule.name}"`,
      factsSnapshot,
    };
  }

  const requireFourEyes =
    input.policy.fourEyesApproval ||
    matchedExtraChecks.some((r) => r.requireFourEyes === true);

  let requiredApproverRole: ApproverEligibility = "any_approver";
  if (matchedExtraChecks.some((r) => r.approverEligibility === "owner_only")) {
    requiredApproverRole = "owner_only";
  }

  const ttls = matchedExtraChecks
    .map((r) => r.expiresAfterHours)
    .filter((v): v is number => typeof v === "number");
  const expiresAfterHours = ttls.length > 0 ? Math.min(...ttls) : null;

  if (input.actor.hasApprovedBy) {
    return {
      outcome: "allow",
      matchedExtraCheckIds,
      matchedGrantId: null,
      decidingLayer: "default_allow",
      requiredApproverRole,
      requireFourEyes,
      ...(expiresAfterHours !== null ? { expiresAfterHours } : {}),
      factsSnapshot,
    };
  }

  // Layer 5: Ceilings & Workspace Guardrails.
  const isAiRequester =
    input.actor.requesterKind === "agent" ||
    input.actor.requesterKind === "personal_ai" ||
    input.actor.requesterKind === "automation";

  const agentActionOverrideRequiresApproval =
    input.actor.requesterKind === "agent" &&
    input.agentActionOverride === "approve";
  const agentTierRequiresApproval =
    input.actor.requesterKind === "agent" &&
    input.agentAutonomyDecision === "approve";
  const agentMandatoryApproval =
    input.actor.requesterKind === "agent" &&
    input.action.alwaysRequireAgentApproval;
  const lockedExternalSendRequiresApproval =
    input.actor.requesterKind === "personal_ai" &&
    input.action.externalSend &&
    input.action.alwaysRequireAgentApproval &&
    !input.action.allowPolicyGrant;
  const adminLockedForAgentOrAutomation =
    input.action.riskTier === "admin" &&
    (input.actor.requesterKind === "agent" ||
      input.actor.requesterKind === "automation");
  const externalToolRequiresApproval =
    isAiRequester && input.externalTool?.defaultApproval === "always_approve";
  const aiExternalSendRequiresApproval =
    isAiRequester &&
    input.action.externalSend &&
    input.policy.humanConfirmationForAiSends;
  const fourEyesExternalSend =
    input.action.externalSend &&
    requireFourEyes;
  const actorForceApproval = input.actor.forceApproval === true || isRedraftResubmission;
  const extraCheckRequiresApproval = matchedExtraChecks.length > 0;

  const needsApproval =
    extraCheckRequiresApproval ||
    actorForceApproval ||
    adminLockedForAgentOrAutomation ||
    agentMandatoryApproval ||
    lockedExternalSendRequiresApproval ||
    agentTierRequiresApproval ||
    externalToolRequiresApproval ||
    aiExternalSendRequiresApproval ||
    fourEyesExternalSend;

  if (!needsApproval) {
    return {
      outcome: "allow",
      matchedExtraCheckIds,
      matchedGrantId: null,
      decidingLayer: "default_allow",
      requiredApproverRole,
      requireFourEyes,
      ...(expiresAfterHours !== null ? { expiresAfterHours } : {}),
      factsSnapshot,
    };
  }

  // Layer 6: Trust Grants (strictly excluded from Locked Floor, Extra Checks, and un-relaxable ceilings).
  const canEvaluateTrustGrants =
    !isEmergencyPaused &&
    !onLockedFloor &&
    !extraCheckRequiresApproval &&
    !externalToolRequiresApproval &&
    !agentActionOverrideRequiresApproval &&
    !agentTierRequiresApproval &&
    input.action.allowPolicyGrant;

  if (canEvaluateTrustGrants) {
    const matchingGrants = input.policy.trustGrants
      .filter((grant) => matchesTrustGrantScope(grant, input, factsSnapshot))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    const matchedGrant = matchingGrants[0] ?? null;
    if (
      matchedGrant &&
      isTrustGrantWithinBudget(matchedGrant, input, factsSnapshot)
    ) {
      const matchedState = input.grantStates?.get(matchedGrant.id);
      const isCheckInOverdue =
        matchedGrant.duration === "ongoing" &&
        (matchedState?.degradedToVetoAt != null ||
          matchedState?.nextCheckInDueAt == null ||
          matchedState.nextCheckInDueAt.getTime() <= input.now.getTime());
      const effectiveMode =
        matchedGrant.mode === "auto" && isCheckInOverdue
          ? "veto_window"
          : matchedGrant.mode;
      if (effectiveMode === "auto") {
        return {
          outcome: "allow",
          matchedExtraCheckIds,
          matchedGrantId: matchedGrant.id,
          decidingLayer: "trust_grant",
          requiredApproverRole,
          requireFourEyes: false,
          ...(expiresAfterHours !== null ? { expiresAfterHours } : {}),
          factsSnapshot,
        };
      }
      return {
        outcome: "veto_window",
        matchedExtraCheckIds,
        matchedGrantId: matchedGrant.id,
        decidingLayer: "trust_grant",
        requiredApproverRole,
        requireFourEyes,
        vetoWindowMinutes: matchedGrant.vetoWindowMinutes ?? 60,
        ...(expiresAfterHours !== null ? { expiresAfterHours } : {}),
        factsSnapshot,
      };
    }
  }

  const decidingLayer = extraCheckRequiresApproval
    ? "extra_check_approval"
    : onLockedFloor
      ? "locked_floor"
      : externalToolRequiresApproval
        ? "external_tool_ceiling"
        : agentActionOverrideRequiresApproval || agentTierRequiresApproval
          ? "agent_ceiling"
          : "workspace_guardrail";

  return {
    outcome: "require_approval",
    matchedExtraCheckIds,
    matchedGrantId: null,
    decidingLayer,
    requiredApproverRole,
    requireFourEyes,
    ...(expiresAfterHours !== null ? { expiresAfterHours } : {}),
    factsSnapshot,
  };
}
