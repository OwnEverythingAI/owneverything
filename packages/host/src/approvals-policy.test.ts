import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { ActionClient } from "@owneverything/core/web";
import {
  ApprovalPolicyPanel,
  PinnedExternalToolsFieldset,
  PreservedActorSelectorsNotice,
  buildExtraCheckRuleFromDraft,
  buildSimulateInput,
  collectModuleOptions,
  computeApproverWarnings,
  emptyExtraCheckDraft,
  extraCheckToDraft,
  removeExternalToolPin,
  toggleExternalToolPin,
  updateExternalToolPinToCurrentSchema,
} from "./approvals-policy.tsx";

test("ApprovalPolicyPanel SSR renders guardrails, emergency pause, locked floor, explorer links, simulator, history, and NO trust grants UI", () => {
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
  assert.match(html, /Effective Policy Explorer/);
  assert.match(html, /href="\/agents\?tab=registered"/);
  assert.match(html, /href="\/catalog"/);
  assert.match(html, /Policy Simulator/);
  assert.match(html, /Policy History &amp; Revert/);
  assert.match(
    html,
    /never clears an active Emergency Pause/,
  );
  // Critical Phase 1 invariant: no Trust Grants creation/editing UI in Phase 1.
  assert.doesNotMatch(html, /Trust Grant/i);
  assert.doesNotMatch(html, /trustGrants/i);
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
