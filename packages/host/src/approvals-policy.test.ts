import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { TrustGrantStateView } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import {
  ApprovalPolicyPanel,
  ConsequenceReplaySection,
  PinnedExternalToolsFieldset,
  PreservedActorSelectorsNotice,
  TrustDigestAndSuggestionsSection,
  TrustGrantsSection,
  VetoWindowChannelNotice,
  buildExtraCheckRuleFromDraft,
  buildSimulateInput,
  buildTrustGrantRuleFromDraft,
  canAcknowledgeGrantCheckIn,
  canPromoteTrustGrant,
  collectModuleOptions,
  computeApproverWarnings,
  computeTrustGrantStatus,
  emptyExtraCheckDraft,
  emptyTrustGrantDraft,
  extraCheckToDraft,
  formatCheckInCountdown,
  removeExternalToolPin,
  shouldLoadPersonalAiTokens,
  toggleExternalToolPin,
  trustGrantFromPrefill,
  trustGrantPrefillFromSuggestion,
  trustGrantToDraft,
  updateExternalToolPinToCurrentSchema,
} from "./approvals-policy.tsx";

test("ApprovalPolicyPanel SSR renders guardrails, emergency pause, locked floor, bounded Trust Grants (30d/90d only), explorer, simulator, and history", () => {
  const client: ActionClient = {
    permissions: [
      "approval:read",
      "approval:manage",
      "configuration:publish",
      "custom-module:read",
      "member:read",
    ],
    async execute() {
      return {};
    },
  };

  const html = renderToStaticMarkup(
    createElement(ApprovalPolicyPanel, { actions: client }),
  );
  assert.match(html, /Emergency Pause &amp; Approvers/);
  assert.match(html, /Locked Security Floor/);
  assert.match(html, /Workspace Guardrails/);
  assert.match(html, /Human confirmation for AI sends/);
  assert.match(html, /Four-Eyes approval/);
  assert.match(html, /Extra Checks/);
  assert.match(html, /Bounded Trust Grants/);
  assert.match(html, /30-day or 90-day/);
  assert.doesNotMatch(html, /value="ongoing"/);
  assert.match(html, /Effective Policy Explorer/);
  assert.match(html, /href="\/agents\?tab=registered"/);
  assert.match(html, /href="\/catalog"/);
  assert.match(html, /Policy Simulator/);
  assert.match(html, /Policy History &amp; Revert/);
  assert.match(
    html,
    /never clears an active Emergency Pause/,
  );
});

test("computeApproverWarnings detects zero total approvers and zero owners on owner_only extra checks", () => {
  const ownerOnlyRule = {
    id: "owner-wire",
    name: "Owner wire check",
    enabled: true,
    effect: "require_approval" as const,
    approverEligibility: "owner_only" as const,
  };
  const disabledOwnerOnly = {
    ...ownerOnlyRule,
    id: "disabled-owner-wire",
    enabled: false,
  };

  assert.deepEqual(
    computeApproverWarnings({ owners: 0, eligibleEditors: 0 }, []),
    {
      noApprovers: true,
      missingOwnerForOwnerOnly: false,
      ownerOnlyRuleNames: [],
    },
  );

  assert.deepEqual(
    computeApproverWarnings({ owners: 0, eligibleEditors: 2 }, [ownerOnlyRule]),
    {
      noApprovers: false,
      missingOwnerForOwnerOnly: true,
      ownerOnlyRuleNames: ["Owner wire check"],
    },
  );

  assert.deepEqual(
    computeApproverWarnings({ owners: 0, eligibleEditors: 2 }, [disabledOwnerOnly]),
    {
      noApprovers: false,
      missingOwnerForOwnerOnly: false,
      ownerOnlyRuleNames: [],
    },
  );

  assert.deepEqual(
    computeApproverWarnings({ owners: 1, eligibleEditors: 1 }, [ownerOnlyRule]),
    {
      noApprovers: false,
      missingOwnerForOwnerOnly: false,
      ownerOnlyRuleNames: ["Owner wire check"],
    },
  );
});

test("collectModuleOptions merges action plugins and Custom Modules", () => {
  const options = collectModuleOptions(
    [
      {
        name: "billing.invoice.send",
        plugin: "billing",
        description: "Send invoice",
        mutation: true,
        riskTier: "external_effect",
        externalSend: true,
        alwaysRequireAgentApproval: false,
        governanceCategories: ["external_send", "money_movement"],
        allowPolicyGrant: true,
        editableApprovalFields: ["to"],
        governanceExcluded: false,
      },
    ],
    [
      {
        id: "cm-deal-desk",
        slug: "deal-desk",
        name: "Deal Desk",
        singularName: "Deal",
        keyPrefix: "DEAL",
        description: "Deal approvals",
        icon: "briefcase",
        enabled: true,
        defaultLayout: "table",
        statusField: "stage",
      },
    ],
  );
  assert.deepEqual(options, [
    { id: "billing", label: "billing", isCustom: false },
    { id: "cm-deal-desk", label: "Deal Desk (deal-desk)", isCustom: true },
  ]);
});

test("buildExtraCheckRuleFromDraft and extraCheckToDraft round-trip categories, modules, external tools, callers, and conditions", () => {
  const draft = emptyExtraCheckDraft(() => "check-high-spend");
  draft.name = "High-value external spend";
  draft.governanceCategories = ["money_movement", "external_send"];
  draft.modules = ["billing", "cm-deal-desk"];
  draft.actions = ["billing.invoice.send"];
  draft.installedExternalTools = [
    {
      installationId: "22222222-2222-4222-8222-222222222222",
      toolName: "send_payout",
      schemaHash: "sha256:abc123",
    },
  ];
  draft.actorKinds = ["agent", "automation"];
  draft.agentIds = ["agent:finance"];
  draft.minAmountMinor = "50000";
  draft.currency = "usd";
  draft.minRecipients = "5";
  draft.externalSendOnly = true;
  draft.effect = "require_approval";
  draft.approverEligibility = "owner_only";
  draft.requireFourEyes = true;
  draft.expiresAfterHours = "12";

  const built = buildExtraCheckRuleFromDraft(draft);
  assert.equal(built.ok, true);
  if (!built.ok) return;

  assert.equal(built.rule.id, "check-high-spend");
  assert.equal(built.rule.conditions?.currency, "USD");
  assert.equal(built.rule.conditions?.minAmountMinor, 50000);
  assert.equal(built.rule.conditions?.minRecipients, 5);
  assert.equal(built.rule.conditions?.externalSendOnly, true);
  assert.equal(built.rule.approverEligibility, "owner_only");
  assert.equal(built.rule.requireFourEyes, true);
  assert.equal(built.rule.expiresAfterHours, 12);

  const roundTripped = extraCheckToDraft(built.rule);
  assert.equal(roundTripped.currency, "USD");
  assert.equal(roundTripped.minAmountMinor, "50000");
  assert.equal(roundTripped.expiresAfterHours, "12");

  const invalid = buildExtraCheckRuleFromDraft({
    ...draft,
    minAmountMinor: "-5",
  });
  assert.equal(invalid.ok, false);
});

test("buildSimulateInput constructs strict SimulateApprovalPolicy input with external tool and facts", () => {
  const tools = [
    {
      appId: "22222222-2222-4222-8222-222222222222",
      appSlug: "stripe-custom",
      appName: "Stripe Custom",
      toolName: "issue_refund",
      canonicalName: "ext.stripe-custom.issue_refund",
      description: "Issue refund",
      source: "http" as const,
      riskTier: "external_effect" as const,
      defaultApproval: "auto" as const,
      pinnedHash: "hash-1",
    },
  ];

  const built = buildSimulateInput(
    {
      action: "workspace.externalTool.invoke",
      requesterKind: "agent",
      agentId: "agent:support",
      automationRuleId: "",
      scheduleId: "",
      personalTokenId: "",
      externalToolKey: "22222222-2222-4222-8222-222222222222:issue_refund",
      amountMinor: "12000",
      currency: "usd",
      recipientCount: "1",
      customModuleId: "cm-1",
    },
    tools,
  );
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.deepEqual(built.input, {
    action: "workspace.externalTool.invoke",
    requesterKind: "agent",
    agentId: "agent:support",
    externalTool: {
      appSlug: "stripe-custom",
      toolName: "issue_refund",
    },
    facts: {
      amountMinor: 12000,
      currency: "USD",
      recipientCount: 1,
      customModuleId: "cm-1",
    },
  });
});

test("extraCheckToDraft and buildExtraCheckRuleFromDraft preserve automationRuleIds, scheduleIds, and personalTokenIds", () => {
  const scheduleId = "33333333-3333-4333-8333-333333333333";
  const existingRule = {
    id: "check-preserved-actors",
    name: "Scoped automation check",
    enabled: true,
    effect: "require_approval" as const,
    approverEligibility: "owner_only" as const,
    actors: {
      actorKinds: ["automation" as const, "personal_ai" as const],
      agentIds: ["agent:ops"],
      automationRuleIds: ["rule-nightly-sync"],
      scheduleIds: [scheduleId],
      personalTokenIds: ["tok-123"],
    },
  };

  const draft = extraCheckToDraft(existingRule);
  assert.deepEqual(draft.automationRuleIds, ["rule-nightly-sync"]);
  assert.deepEqual(draft.scheduleIds, [scheduleId]);
  assert.deepEqual(draft.personalTokenIds, ["tok-123"]);

  draft.name = "Updated scoped automation check";
  const rebuilt = buildExtraCheckRuleFromDraft(draft);
  assert.equal(rebuilt.ok, true);
  if (!rebuilt.ok) return;

  assert.deepEqual(rebuilt.rule.actors, {
    actorKinds: ["automation", "personal_ai"],
    agentIds: ["agent:ops"],
    automationRuleIds: ["rule-nightly-sync"],
    scheduleIds: [scheduleId],
    personalTokenIds: ["tok-123"],
  });

  const noticeHtml = renderToStaticMarkup(
    createElement(PreservedActorSelectorsNotice, {
      automationRuleIds: draft.automationRuleIds,
      scheduleIds: draft.scheduleIds,
      personalTokenIds: draft.personalTokenIds,
    }),
  );
  assert.match(noticeHtml, /Preserved caller scopes/);
  assert.match(noticeHtml, /rule-nightly-sync/);
  assert.match(noticeHtml, new RegExp(scheduleId));
  assert.match(noticeHtml, /tok-123/);
});

test("PinnedExternalToolsFieldset surfaces schema drift, allows updating pin to current schema, and renders missing tool pins", () => {
  const appId = "22222222-2222-4222-8222-222222222222";
  const unpinnedAppId = "44444444-4444-4444-8444-444444444444";
  const missingAppId = "55555555-5555-4555-8555-555555555555";

  const catalogTools = [
    {
      appId,
      appSlug: "stripe-custom",
      appName: "Stripe Custom",
      toolName: "issue_refund",
      canonicalName: "ext.stripe-custom.issue_refund",
      description: "Issue refund",
      source: "mcp" as const,
      riskTier: "external_effect" as const,
      defaultApproval: "always_approve" as const,
      pinnedHash: "new-hash-999999",
    },
    {
      appId: unpinnedAppId,
      appSlug: "slack-custom",
      appName: "Slack Custom",
      toolName: "post_message",
      canonicalName: "ext.slack-custom.post_message",
      description: "Post message",
      source: "http" as const,
      riskTier: "external_effect" as const,
      defaultApproval: "always_approve" as const,
      pinnedHash: null,
    },
  ];

  const initialPins = [
    {
      installationId: appId,
      toolName: "issue_refund",
      schemaHash: "old-hash-111111",
    },
    {
      installationId: unpinnedAppId,
      toolName: "post_message",
      schemaHash: "stale-unpinned-22",
    },
    {
      installationId: missingAppId,
      toolName: "deleted_tool",
      schemaHash: "gone-hash-333333",
    },
  ];

  const driftHtml = renderToStaticMarkup(
    createElement(PinnedExternalToolsFieldset, {
      installedExternalTools: initialPins,
      catalogTools,
      onChange: () => {},
    }),
  );

  assert.match(
    driftHtml,
    /Schema drift — saved pin old-hash… vs current new-hash…/,
  );
  assert.match(driftHtml, /Update pin to current schema/);
  assert.match(
    driftHtml,
    /Schema drift — saved pin stale-un… vs current unpinned/,
  );
  assert.match(driftHtml, /Missing\/uninstalled tool pin/);
  assert.match(driftHtml, /deleted_tool/);
  assert.match(driftHtml, /Remove/);

  const updatedPins = updateExternalToolPinToCurrentSchema(
    initialPins,
    catalogTools[0]!,
  );
  assert.equal(updatedPins[0]?.schemaHash, "new-hash-999999");

  const withoutMissing = removeExternalToolPin(updatedPins, initialPins[2]!);
  assert.equal(withoutMissing.length, 2);

  const afterUncheck = toggleExternalToolPin(
    withoutMissing,
    catalogTools[1]!,
    false,
  );
  assert.deepEqual(afterUncheck, [
    {
      installationId: appId,
      toolName: "issue_refund",
      schemaHash: "new-hash-999999",
    },
  ]);

  const cleanHtml = renderToStaticMarkup(
    createElement(PinnedExternalToolsFieldset, {
      installedExternalTools: afterUncheck,
      catalogTools,
      onChange: () => {},
    }),
  );
  assert.doesNotMatch(cleanHtml, /Schema drift/);
  assert.doesNotMatch(cleanHtml, /Update pin to current schema/);
  assert.doesNotMatch(cleanHtml, /Missing\/uninstalled tool pin/);

  // Missing pin stays visible even if catalogTools is completely empty
  const emptyCatalogMissingHtml = renderToStaticMarkup(
    createElement(PinnedExternalToolsFieldset, {
      installedExternalTools: [initialPins[2]!],
      catalogTools: [],
      onChange: () => {},
    }),
  );
  assert.match(emptyCatalogMissingHtml, /Missing\/uninstalled tool pin/);
  assert.match(emptyCatalogMissingHtml, /deleted_tool/);
});

test("Bounded Trust Grants draft builders enforce 30d/90d durations, round-trip actors/budgets/scopes, and support prefill", () => {
  const nowMs = Date.parse("2026-12-19T00:00:00.000Z");
  const draft = emptyTrustGrantDraft({
    createId: () => "grant-broadcast-1",
    defaultAction: "broadcasts.campaign.schedule",
    createdByUserId: "user-owner-1",
    nowMs,
  });
  draft.name = "Newsletter scheduling veto window";
  draft.actorKind = "personal_ai";
  draft.personalTokenId = "tok_desktop_1";
  draft.mode = "veto_window";
  draft.vetoWindowMinutes = "20";
  draft.duration = "90d";
  draft.expiresAt = "";
  draft.maxExecutionsPerWindow = "5";
  draft.windowHours = "24";
  draft.maxRecipientsPerExecution = "500";
  draft.maxRecipientsPerWindow = "2000";
  draft.audienceDefinitionHash = "audhash_1234567890abcdef";
  draft.senderIdsText = "sender-1, sender-2";
  draft.allowedRecipientScope = "pinned_audience";

  const built = buildTrustGrantRuleFromDraft(draft, nowMs);
  assert.equal(built.ok, true);
  if (!built.ok) return;

  assert.equal(built.rule.duration, "90d");
  assert.equal(built.rule.mode, "veto_window");
  assert.equal(built.rule.vetoWindowMinutes, 20);
  assert.equal(built.rule.expiresAt, "2027-03-19T00:00:00.000Z");
  assert.deepEqual(built.rule.actor, {
    kind: "personal_ai",
    tokenId: "tok_desktop_1",
  });
  assert.deepEqual(built.rule.budget, {
    maxExecutionsPerWindow: 5,
    windowHours: 24,
    maxRecipientsPerExecution: 500,
    maxRecipientsPerWindow: 2000,
  });
  assert.deepEqual(built.rule.pinnedScope, {
    audienceDefinitionHash: "audhash_1234567890abcdef",
    senderIds: ["sender-1", "sender-2"],
    allowedRecipientScope: "pinned_audience",
  });

  const roundTripped = trustGrantToDraft(built.rule);
  assert.equal(roundTripped.duration, "90d");
  assert.equal(roundTripped.vetoWindowMinutes, "20");
  assert.equal(roundTripped.senderIdsText, "sender-1, sender-2");

  // Phase 3 "ongoing" duration is strictly rejected in Phase 2
  const ongoingRejected = buildTrustGrantRuleFromDraft({
    ...draft,
    duration: "ongoing" as never,
  });
  assert.equal(ongoingRejected.ok, false);

  const prefilled = trustGrantFromPrefill(
    {
      name: "Trust grant for broadcasts.campaign.schedule",
      action: "broadcasts.campaign.schedule",
      actor: {
        kind: "automation_rule",
        ruleId: "rule-weekly",
        definitionHash: "autohash_1234567890abcdef",
      },
      budget: { maxRecipientsPerExecution: 250 },
      pinnedScope: {
        audienceDefinitionHash: "audhash_1234567890abcdef",
        senderIds: ["sender-1"],
        allowedRecipientScope: "pinned_audience",
      },
    },
    { createId: () => "grant-prefill-1", createdByUserId: "user-owner-1", nowMs },
  );
  assert.equal(prefilled.actorKind, "automation_rule");
  assert.equal(prefilled.automationRuleId, "rule-weekly");
  assert.equal(prefilled.automationDefinitionHash, "autohash_1234567890abcdef");
  assert.equal(prefilled.maxRecipientsPerExecution, "250");
  assert.equal(prefilled.action, "broadcasts.campaign.schedule");
  assert.equal(prefilled.audienceDefinitionHash, "audhash_1234567890abcdef");
  assert.equal(prefilled.senderIdsText, "sender-1");
});

test("buildTrustGrantRuleFromDraft enforces budget caps, schedule/automation hashes, and broadcast pins", () => {
  const nowMs = Date.parse("2026-12-19T00:00:00.000Z");
  const validBase = emptyTrustGrantDraft({
    createId: () => "grant-valid",
    defaultAction: "broadcasts.campaign.schedule",
    createdByUserId: "user-owner-1",
    nowMs,
  });
  validBase.name = "Pinned broadcast grant";
  validBase.personalTokenId = "tok_1";
  validBase.maxExecutionsPerWindow = "5";
  validBase.windowHours = "24";
  validBase.maxRecipientsPerExecution = "100";
  validBase.audienceDefinitionHash = "audhash_1234567890abcdef";
  validBase.senderIdsText = "sender-1";
  validBase.allowedRecipientScope = "pinned_audience";

  assert.equal(buildTrustGrantRuleFromDraft(validBase, nowMs).ok, true);

  // 1. Empty budget is rejected
  const emptyBudget = buildTrustGrantRuleFromDraft(
    {
      ...validBase,
      action: "support.ticket.reply",
      maxExecutionsPerWindow: "",
      maxRecipientsPerExecution: "",
      maxRecipientsPerWindow: "",
      maxAmountMinorPerWindow: "",
    },
    nowMs,
  );
  assert.equal(emptyBudget.ok, false);

  // 2. Agent with scheduleId requires scheduleDefinitionHash
  const missingAgentSchedHash = buildTrustGrantRuleFromDraft(
    {
      ...validBase,
      actorKind: "agent",
      agentId: "agent:newsletter",
      agentScheduleId: "22222222-2222-4222-8222-222222222222",
      agentScheduleDefinitionHash: "",
    },
    nowMs,
  );
  assert.equal(missingAgentSchedHash.ok, false);

  // 3. Automation rule requires definitionHash (>= 16 chars) and round-trips it
  const missingAutoHash = buildTrustGrantRuleFromDraft(
    {
      ...validBase,
      actorKind: "automation_rule",
      automationRuleId: "rule-1",
      automationDefinitionHash: "",
    },
    nowMs,
  );
  assert.equal(missingAutoHash.ok, false);

  const builtAuto = buildTrustGrantRuleFromDraft(
    {
      ...validBase,
      actorKind: "automation_rule",
      automationRuleId: "rule-1",
      automationDefinitionHash: "autohash_1234567890abcdef",
    },
    nowMs,
  );
  assert.equal(builtAuto.ok, true);
  if (builtAuto.ok) {
    assert.deepEqual(builtAuto.rule.actor, {
      kind: "automation_rule",
      ruleId: "rule-1",
      definitionHash: "autohash_1234567890abcdef",
    });
    assert.equal(
      trustGrantToDraft(builtAuto.rule).automationDefinitionHash,
      "autohash_1234567890abcdef",
    );
  }

  // 4. broadcasts.campaign.schedule requires maxRecipientsPerExecution, pinned_audience, audienceDefinitionHash, senderIds
  assert.equal(
    buildTrustGrantRuleFromDraft(
      { ...validBase, maxRecipientsPerExecution: "" },
      nowMs,
    ).ok,
    false,
  );
  assert.equal(
    buildTrustGrantRuleFromDraft(
      { ...validBase, allowedRecipientScope: "workspace_members" },
      nowMs,
    ).ok,
    false,
  );
  assert.equal(
    buildTrustGrantRuleFromDraft(
      { ...validBase, audienceDefinitionHash: "" },
      nowMs,
    ).ok,
    false,
  );
  assert.equal(
    buildTrustGrantRuleFromDraft({ ...validBase, senderIdsText: "" }, nowMs).ok,
    false,
  );
});

test("shouldLoadPersonalAiTokens restricts personalTokens.list to owners and VetoWindowChannelNotice explains escalation", () => {
  assert.equal(shouldLoadPersonalAiTokens("owner", true), true);
  assert.equal(shouldLoadPersonalAiTokens("owner", false), false);
  assert.equal(shouldLoadPersonalAiTokens("editor", true), false);
  assert.equal(shouldLoadPersonalAiTokens("viewer", true), false);
  assert.equal(shouldLoadPersonalAiTokens(null, false), false);
  assert.equal(shouldLoadPersonalAiTokens(null, true), true);

  const noticeHtml = renderToStaticMarkup(createElement(VetoWindowChannelNotice));
  assert.match(noticeHtml, /out-of-app notification channel/);
  assert.match(noticeHtml, /Slack/);
  assert.match(noticeHtml, /escalate automatically to manual review/);
});

test("TrustGrantsSection SSR renders live state badges, Pause/Resume controls, revocationGeneration, and empty grantable notice", () => {
  const nowMs = Date.parse("2026-12-19T00:00:00.000Z");
  const activeGrant = {
    id: "grant-active",
    name: "Active Newsletter Grant",
    enabled: true,
    actor: { kind: "personal_ai" as const, tokenId: "tok_1" },
    action: "broadcasts.campaign.schedule",
    mode: "veto_window" as const,
    vetoWindowMinutes: 15,
    duration: "30d" as const,
    expiresAt: "2027-01-18T00:00:00.000Z",
    budget: { maxExecutionsPerWindow: 3, windowHours: 24 },
    pinnedScope: { allowedRecipientScope: "pinned_audience" as const },
    createdByUserId: "owner-1",
  };
  const pausedGrant = {
    ...activeGrant,
    id: "grant-paused",
    name: "Breaker Paused Grant",
  };

  assert.equal(
    computeTrustGrantStatus(activeGrant, undefined, nowMs).label,
    "Active",
  );
  assert.equal(
    computeTrustGrantStatus(
      pausedGrant,
      {
        grantId: "grant-paused",
        pausedAt: "2026-12-18T12:00:00.000Z",
        pauseReason: "Circuit breaker tripped",
        autoPausedByBreaker: true,
        revocationGeneration: 3,
        lastCheckedInAt: null,
        lastExecutedAt: "2026-12-18T11:55:00.000Z",
        updatedAt: "2026-12-18T12:00:00.000Z",
      },
      nowMs,
    ).label,
    "Auto-paused by breaker",
  );

  const states = new Map([
    [
      "grant-active",
      {
        grantId: "grant-active",
        pausedAt: null,
        pauseReason: null,
        autoPausedByBreaker: false,
        revocationGeneration: 1,
        lastCheckedInAt: null,
        lastExecutedAt: "2026-12-18T10:00:00.000Z",
        updatedAt: "2026-12-18T10:00:00.000Z",
      },
    ],
    [
      "grant-paused",
      {
        grantId: "grant-paused",
        pausedAt: "2026-12-18T12:00:00.000Z",
        pauseReason: "Circuit breaker tripped",
        autoPausedByBreaker: true,
        revocationGeneration: 3,
        lastCheckedInAt: null,
        lastExecutedAt: null,
        updatedAt: "2026-12-18T12:00:00.000Z",
      },
    ],
  ]);

  const html = renderToStaticMarkup(
    createElement(TrustGrantsSection, {
      trustGrants: [activeGrant, pausedGrant],
      savedGrantIds: new Set(["grant-active", "grant-paused"]),
      grantStates: states,
      grantableActions: [],
      isOwner: true,
      canManageApproval: true,
      loading: false,
      busy: false,
      onAddGrant: () => {},
      onToggleEnabled: () => {},
      onEditGrant: () => {},
      onRemoveGrant: () => {},
      onPauseGrant: () => {},
      onResumeGrant: () => {},
    }),
  );

  assert.match(html, /No grant-eligible actions are currently enabled/);
  assert.match(html, /Active Newsletter Grant/);
  assert.match(html, /Breaker Paused Grant/);
  assert.match(html, /Auto-paused by breaker/);
  assert.match(html, /Gen v1/);
  assert.match(html, /Gen v3/);
  assert.match(html, /Pause reason: Circuit breaker tripped/);
  assert.match(html, /Pause grant/);
  assert.match(html, /Resume grant/);
});

test("Ongoing Trust Grants lifecycle: promote eligibility, 90-day check-in countdown, degraded/dormant badges, and round-trip", () => {
  const nowMs = Date.parse("2026-12-19T00:00:00.000Z");
  const actionMeta = {
    name: "broadcasts.campaign.schedule",
    plugin: "broadcasts",
    description: "Schedule campaign",
    mutation: true,
    riskTier: "external_effect" as const,
    externalSend: true,
    alwaysRequireAgentApproval: false,
    governanceCategories: ["external_send" as const],
    allowPolicyGrant: true,
    editableApprovalFields: [],
    governanceExcluded: false,
    hasCircuitBreaker: true,
  };
  const actionMetaNoBreaker = { ...actionMeta, hasCircuitBreaker: false };

  const provenBoundedGrant = {
    id: "grant-proven",
    name: "Proven Broadcast Grant",
    enabled: true,
    actor: { kind: "personal_ai" as const, tokenId: "tok_1" },
    action: "broadcasts.campaign.schedule",
    mode: "veto_window" as const,
    vetoWindowMinutes: 15,
    duration: "30d" as const,
    expiresAt: "2027-01-18T00:00:00.000Z",
    budget: { maxRecipientsPerExecution: 500, maxExecutionsPerWindow: 5, windowHours: 24 },
    pinnedScope: {
      audienceDefinitionHash: "audhash_1234567890abcdef",
      senderIds: ["sender-1"],
      allowedRecipientScope: "pinned_audience" as const,
    },
    createdByUserId: "owner-1",
  };
  const provenState = {
    grantId: "grant-proven",
    pausedAt: null,
    pauseReason: null,
    autoPausedByBreaker: false,
    revocationGeneration: 1,
    lastCheckedInAt: null,
    lastExecutedAt: "2026-12-18T12:00:00.000Z",
    updatedAt: "2026-12-18T12:00:00.000Z",
  };

  assert.equal(
    canPromoteTrustGrant(provenBoundedGrant, provenState, actionMeta, {
      isOwner: true,
      isSaved: true,
      nowMs,
    }),
    true,
  );
  assert.equal(
    canPromoteTrustGrant(provenBoundedGrant, provenState, actionMetaNoBreaker, {
      isOwner: true,
      isSaved: true,
      nowMs,
    }),
    false,
  );
  assert.equal(
    canPromoteTrustGrant(provenBoundedGrant, { ...provenState, lastExecutedAt: null }, actionMeta, {
      isOwner: true,
      isSaved: true,
      nowMs,
    }),
    false,
  );
  assert.equal(
    canPromoteTrustGrant(provenBoundedGrant, provenState, actionMeta, {
      isOwner: false,
      isSaved: true,
      nowMs,
    }),
    false,
  );

  const ongoingGrant = {
    ...provenBoundedGrant,
    id: "grant-ongoing",
    name: "Ongoing Broadcast Grant",
    mode: "auto" as const,
    vetoWindowMinutes: undefined,
    duration: "ongoing" as const,
    promotedFromDuration: "30d" as const,
    promotedAt: "2026-12-10T00:00:00.000Z",
    expiresAt: null,
  };
  const roundTripped = buildTrustGrantRuleFromDraft(
    trustGrantToDraft(ongoingGrant),
    nowMs,
  );
  assert.equal(roundTripped.ok, true);
  if (roundTripped.ok) {
    assert.equal(roundTripped.rule.duration, "ongoing");
    assert.equal(roundTripped.rule.promotedFromDuration, "30d");
    assert.equal(roundTripped.rule.expiresAt, null);
  }

  const dormantGrant = {
    ...ongoingGrant,
    id: "grant-dormant",
    name: "Dormant Grant",
  };

  assert.equal(
    formatCheckInCountdown("2026-12-29T00:00:00.000Z", nowMs),
    "90-day check-in due in 10d",
  );
  assert.equal(
    formatCheckInCountdown("2026-12-18T00:00:00.000Z", nowMs),
    "90-day check-in overdue",
  );

  const states = new Map<string, TrustGrantStateView>([
    ["grant-proven", provenState],
    [
      "grant-ongoing",
      {
        grantId: "grant-ongoing",
        pausedAt: null,
        pauseReason: null,
        autoPausedByBreaker: false,
        revocationGeneration: 2,
        lastCheckedInAt: "2026-12-10T00:00:00.000Z",
        nextCheckInDueAt: "2027-03-10T00:00:00.000Z",
        degradedToVetoAt: "2026-12-18T00:00:00.000Z",
        degradedReason: "90-day check-in overdue",
        dormantExpiredAt: null,
        lastExecutedAt: "2026-12-18T09:00:00.000Z",
        updatedAt: "2026-12-18T09:00:00.000Z",
      },
    ],
    [
      "grant-dormant",
      {
        grantId: "grant-dormant",
        pausedAt: null,
        pauseReason: "Grantor membership suspended",
        autoPausedByBreaker: false,
        revocationGeneration: 1,
        lastCheckedInAt: null,
        dormantExpiredAt: "2026-12-15T00:00:00.000Z",
        lastExecutedAt: null,
        updatedAt: "2026-12-15T00:00:00.000Z",
      },
    ],
  ]);

  assert.equal(
    canAcknowledgeGrantCheckIn(ongoingGrant, states.get("grant-ongoing"), {
      isOwner: true,
      canManageApproval: true,
      isSaved: true,
      nowMs,
    }),
    true,
  );
  assert.equal(
    canAcknowledgeGrantCheckIn(ongoingGrant, states.get("grant-ongoing"), {
      isOwner: true,
      canManageApproval: false,
      isSaved: true,
      nowMs,
    }),
    false,
  );
  assert.equal(
    canAcknowledgeGrantCheckIn(ongoingGrant, states.get("grant-ongoing"), {
      isOwner: false,
      canManageApproval: true,
      isSaved: true,
      nowMs,
    }),
    false,
  );
  assert.equal(
    canAcknowledgeGrantCheckIn(dormantGrant, states.get("grant-dormant"), {
      isOwner: true,
      canManageApproval: true,
      isSaved: true,
      nowMs,
    }),
    false,
  );

  const dormantHtml = renderToStaticMarkup(
    createElement(TrustGrantsSection, {
      trustGrants: [dormantGrant],
      savedGrantIds: new Set(["grant-dormant"]),
      grantStates: states,
      grantableActions: [actionMeta],
      actionMetaByName: new Map([[actionMeta.name, actionMeta]]),
      isOwner: true,
      canManageApproval: true,
      loading: false,
      busy: false,
      onAddGrant: () => {},
      onToggleEnabled: () => {},
      onEditGrant: () => {},
      onRemoveGrant: () => {},
      onPauseGrant: () => {},
      onResumeGrant: () => {},
      onPromoteGrant: () => {},
      onCheckInGrant: () => {},
    }),
  );
  assert.match(dormantHtml, /Dormant expired/);
  assert.match(dormantHtml, /Resume grant/);
  assert.doesNotMatch(dormantHtml, /Pause grant/);

  const disabledDormantHtml = renderToStaticMarkup(
    createElement(TrustGrantsSection, {
      trustGrants: [{ ...dormantGrant, enabled: false }],
      savedGrantIds: new Set(["grant-dormant"]),
      grantStates: states,
      grantableActions: [actionMeta],
      actionMetaByName: new Map([[actionMeta.name, actionMeta]]),
      isOwner: true,
      canManageApproval: true,
      loading: false,
      busy: false,
      onAddGrant: () => {},
      onToggleEnabled: () => {},
      onEditGrant: () => {},
      onRemoveGrant: () => {},
      onPauseGrant: () => {},
      onResumeGrant: () => {},
      onPromoteGrant: () => {},
      onCheckInGrant: () => {},
    }),
  );
  assert.match(disabledDormantHtml, /Enable grant before resuming/);
  assert.doesNotMatch(disabledDormantHtml, /Resume grant/);
  assert.doesNotMatch(disabledDormantHtml, /Pause grant/);

  const html = renderToStaticMarkup(
    createElement(TrustGrantsSection, {
      trustGrants: [provenBoundedGrant, ongoingGrant, dormantGrant],
      savedGrantIds: new Set(["grant-proven", "grant-ongoing", "grant-dormant"]),
      grantStates: states,
      grantableActions: [actionMeta],
      actionMetaByName: new Map([[actionMeta.name, actionMeta]]),
      isOwner: true,
      canManageApproval: true,
      loading: false,
      busy: false,
      onAddGrant: () => {},
      onToggleEnabled: () => {},
      onEditGrant: () => {},
      onRemoveGrant: () => {},
      onPauseGrant: () => {},
      onResumeGrant: () => {},
      onPromoteGrant: () => {},
      onCheckInGrant: () => {},
    }),
  );

  assert.match(html, /Promote to Ongoing/);
  assert.match(html, /Acknowledge 90-day Check-In/);
  assert.match(html, /Degraded to veto window/);
  assert.match(html, /Dormant expired/);
  assert.match(html, /90-day check-in due in/);
  assert.match(html, /Pause reason: Grantor membership suspended/);

  const dirtyPromoteHtml = renderToStaticMarkup(
    createElement(TrustGrantsSection, {
      trustGrants: [provenBoundedGrant],
      savedGrantIds: new Set(["grant-proven"]),
      grantStates: states,
      grantableActions: [actionMeta],
      actionMetaByName: new Map([[actionMeta.name, actionMeta]]),
      isOwner: true,
      canManageApproval: true,
      loading: false,
      busy: false,
      hasUnsavedChanges: true,
      onAddGrant: () => {},
      onToggleEnabled: () => {},
      onEditGrant: () => {},
      onRemoveGrant: () => {},
      onPauseGrant: () => {},
      onResumeGrant: () => {},
      onPromoteGrant: () => {},
      onCheckInGrant: () => {},
    }),
  );
  assert.match(dirtyPromoteHtml, /Save changes before promoting/);
  assert.match(dirtyPromoteHtml, /disabled=""[^>]*>Promote to Ongoing/);
});

test("ConsequenceReplaySection, TrustDigestAndSuggestionsSection, and suggestion prefill render cleanly", () => {
  const replayHtml = renderToStaticMarkup(
    createElement(ConsequenceReplaySection, {
      replay: {
        lookbackDays: 30,
        fromAt: "2026-11-19T00:00:00.000Z",
        toAt: "2026-12-19T00:00:00.000Z",
        totalEvaluated: 14,
        counts: {
          autoExecuted: 5,
          vetoAutoExecuted: 3,
          vetoed: 1,
          manualApproved: 2,
          rejected: 1,
          expired: 1,
          redrafted: 1,
          escalated: 0,
          pending: 0,
          pendingVeto: 0,
        },
        byAction: [
          {
            action: "broadcasts.campaign.schedule",
            total: 10,
            autoExecuted: 5,
            vetoAutoExecuted: 3,
            vetoed: 1,
            manualApproved: 1,
            rejected: 0,
            expired: 0,
            redrafted: 0,
            escalated: 0,
          },
        ],
      },
      lookbackDays: 30,
      loading: false,
      onChangeLookbackDays: () => {},
    }),
  );
  assert.match(replayHtml, /Consequence Replay/);
  assert.match(replayHtml, /Total evaluated: 14/);
  assert.match(replayHtml, /Auto-executed: 5/);
  assert.match(replayHtml, /broadcasts\.campaign\.schedule/);

  const suggestion = {
    suggestionKey: "sug-1",
    action: "broadcasts.campaign.schedule",
    requesterKind: "agent" as const,
    actor: {
      kind: "agent" as const,
      agentId: "agent:newsletter",
      scheduleId: "22222222-2222-4222-8222-222222222222",
      scheduleDefinitionHash: "schedhash_1234567890abcdef",
    },
    pinnedScope: {
      audienceDefinitionHash: "audhash_1234567890abcdef",
      senderIds: ["sender-1"],
      allowedRecipientScope: "pinned_audience" as const,
    },
    approvedCount: 4,
    lastApprovedAt: "2026-12-18T12:00:00.000Z",
    suggestedMode: "veto_window" as const,
    suggestedVetoWindowMinutes: 15,
    suggestedDuration: "30d" as const,
    suggestedBudget: {
      maxExecutionsPerWindow: 6,
      windowHours: 24,
      maxRecipientsPerExecution: 250,
    },
  };

  const prefillDraft = trustGrantFromPrefill(
    trustGrantPrefillFromSuggestion(suggestion),
    {
      createId: () => "grant-sug-1",
      createdByUserId: "owner-1",
      nowMs: Date.parse("2026-12-19T00:00:00.000Z"),
    },
  );
  assert.equal(prefillDraft.action, "broadcasts.campaign.schedule");
  assert.equal(prefillDraft.actorKind, "agent");
  assert.equal(prefillDraft.agentId, "agent:newsletter");
  assert.equal(prefillDraft.agentScheduleId, "22222222-2222-4222-8222-222222222222");
  assert.equal(prefillDraft.agentScheduleDefinitionHash, "schedhash_1234567890abcdef");
  assert.equal(prefillDraft.maxRecipientsPerExecution, "250");
  assert.equal(prefillDraft.maxExecutionsPerWindow, "6");

  const digestHtml = renderToStaticMarkup(
    createElement(TrustDigestAndSuggestionsSection, {
      digest: {
        lookbackDays: 7,
        fromAt: "2026-12-12T00:00:00.000Z",
        toAt: "2026-12-19T00:00:00.000Z",
        autoExecuted: 8,
        vetoAutoExecuted: 2,
        vetoed: 1,
        manualApproved: 3,
        rejected: 0,
        redrafted: 2,
        degradedOngoing: 1,
        dormantExpired: 0,
        pausedByBreaker: 0,
        topGrantedActions: [{ action: "broadcasts.campaign.schedule", count: 10 }],
      },
      suggestions: [suggestion],
      isOwner: true,
      busy: false,
      onCreateGrantFromSuggestion: () => {},
    }),
  );
  assert.match(digestHtml, /Weekly Trust Digest/);
  assert.match(digestHtml, /Last 7-day digest/);
  assert.match(digestHtml, /4 manual approvals/);
  assert.match(digestHtml, /Create Grant from Suggestion/);
});
