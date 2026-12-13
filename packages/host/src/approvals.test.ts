import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { WorkspaceApproval } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import {
  ApprovalsPage,
  MAX_BATCH_APPROVE,
  applyResolvedRows,
  batchApprovalMissingRequiredPreview,
  inputPreview,
  nextBatchApproveKey,
} from "./approvals.tsx";

function sampleApproval(
  overrides: Partial<WorkspaceApproval> = {},
): WorkspaceApproval {
  return {
    id: "11111111-1111-4111-8111-111111111111",
    agentId: "agent:test",
    runId: null,
    action: "support.ticket.create",
    riskTier: "external_effect",
    input: { subject: "Test ticket" },
    reason: null,
    status: "pending",
    version: 1,
    requestedAt: "2026-12-05T00:00:00.000Z",
    resolvedBy: null,
    resolvedAt: null,
    resolutionNote: null,
    executionReceiptKey: null,
    ...overrides,
  };
}

test("inputPreview shows every top-level key, so one long value cannot hide the rest", () => {
  // A request an automation made from a third party's event payload: the
  // first field is long and attacker-influenced.
  const preview = inputPreview(
    sampleApproval({
      action: "workspace.externalTool.invoke",
      input: {
        appSlug: "instantly",
        toolName: "add_lead_to_campaign",
        input: {
          personalization: "x".repeat(5000),
          email: "someone-else@example.test",
          campaignId: "01a2608e-5a92-7d29-85c8-b69200304636",
          customVariables: { seats: 40, note: "y".repeat(500) },
        },
        reason: "Automation rule: Enrol new signups",
      },
    }),
  );
  assert.equal(
    preview,
    [
      `personalization: "${"x".repeat(31)}…`,
      'email: "someone-else@example.test"',
      'campaignId: "01a2608e-5a92-7d29-85c8-b692003…',
      `customVariables: {"seats":40,"note":"${"y".repeat(12)}…`,
    ].join(", "),
  );
  assert.ok(preview.length < 200);

  // Any other action: the keys of its own input.
  assert.equal(
    inputPreview(sampleApproval({ input: { subject: "Test ticket", priority: 2 } })),
    'subject: "Test ticket", priority: 2',
  );
  // Input that is not an object keeps the plain cut.
  assert.equal(inputPreview(sampleApproval({ input: "z".repeat(200) })).length, 161);
});

test("MAX_BATCH_APPROVE matches contract batch limit of 50", () => {
  assert.equal(MAX_BATCH_APPROVE, 50);
});

test("nextBatchApproveKey reuses key only when sorted selection signature matches", () => {
  let seq = 0;
  const gen = () => `key-${++seq}`;
  const idA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const idB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  const first = nextBatchApproveKey(null, [idB, idA], gen);
  assert.equal(first.key, "key-1");

  // Same set in different order reuses existing key.
  const retrySameSet = nextBatchApproveKey(first, [idA, idB], gen);
  assert.equal(retrySameSet, first);
  assert.equal(retrySameSet.key, "key-1");

  // Changed selection must issue a new idempotency key.
  const changed = nextBatchApproveKey(first, [idA], gen);
  assert.notEqual(changed.key, first.key);
  assert.equal(changed.key, "key-2");
});

test("applyResolvedRows removes resolved items on pending tab and retains updated items on resolved/all tabs", () => {
  const id1 = "11111111-1111-4111-8111-111111111111";
  const id2 = "22222222-2222-4222-8222-222222222222";
  const pending1 = sampleApproval({ id: id1, status: "pending" });
  const pending2 = sampleApproval({ id: id2, status: "pending" });
  const approved1 = sampleApproval({
    id: id1,
    status: "approved",
    version: 2,
    resolvedBy: "Owner",
  });

  const onPending = applyResolvedRows([pending1, pending2], [approved1], "pending");
  assert.deepEqual(
    onPending.map((row) => row.id),
    [id2],
  );

  // Switching to Approved tab before approveOne settles must not remove the approved row.
  const onApproved = applyResolvedRows([approved1], [approved1], "approved");
  assert.equal(onApproved.length, 1);
  assert.equal(onApproved[0]?.status, "approved");

  const onAll = applyResolvedRows([pending1, pending2], [approved1], "all");
  assert.equal(onAll.length, 2);
  assert.equal(onAll[0]?.status, "approved");
  assert.equal(onAll[1]?.status, "pending");
});

test("ApprovalsPage SSR enforces permissions and disables controls while loading", () => {
  const demoHtml = renderToStaticMarkup(createElement(ApprovalsPage, {}));
  assert.match(demoHtml, /Sign in to a configured workspace to review agent approvals/);

  const editorClient: ActionClient = {
    permissions: ["project:read"],
    async execute() {
      return [];
    },
  };
  const editorHtml = renderToStaticMarkup(
    createElement(ApprovalsPage, { actions: editorClient }),
  );
  assert.match(
    editorHtml,
    /Your role in this workspace does not include reviewing and\s+resolving agent approvals/,
  );

  const ownerClient: ActionClient = {
    permissions: ["approval:read", "approval:manage"],
    async execute() {
      return { rows: [], nextAfter: null };
    },
  };
  const ownerHtml = renderToStaticMarkup(
    createElement(ApprovalsPage, { actions: ownerClient }),
  );
  assert.match(ownerHtml, /aria-label="Approvals"/);
  // Busy, not disabled, so the button keeps focus while the list loads.
  assert.match(
    ownerHtml,
    /<button[^>]*aria-disabled="true"[^>]*aria-busy="true"[^>]*>Refresh<\/button>/,
  );
  assert.doesNotMatch(ownerHtml, /<button[^>]*\sdisabled=""[^>]*>Refresh<\/button>/);
});

test("batchApprovalMissingRequiredPreview blocks externalSend items without renderedPreview or with preview fetch failure", () => {
  const withPreview = sampleApproval({
    externalSend: true,
    renderedPreview: {
      sender: "support@acme.test",
      recipient: "customer@example.test",
      subject: "Re: Help",
      body: "Hello",
      bodyFormat: "text",
      mailLane: "transactional",
    },
  });
  const missingPreview = sampleApproval({
    id: "22222222-2222-4222-8222-222222222222",
    externalSend: true,
    renderedPreview: null,
  });
  const internalOnly = sampleApproval({
    id: "33333333-3333-4333-8333-333333333333",
    externalSend: false,
    renderedPreview: null,
  });

  assert.equal(batchApprovalMissingRequiredPreview([withPreview]), false);
  assert.equal(batchApprovalMissingRequiredPreview([internalOnly]), false);
  assert.equal(
    batchApprovalMissingRequiredPreview([withPreview, missingPreview]),
    true,
  );
  assert.equal(
    batchApprovalMissingRequiredPreview(
      [withPreview],
      new Set([withPreview.id]),
    ),
    true,
  );
});
