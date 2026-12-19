import { test } from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  RouterProvider,
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
} from "@tanstack/react-router";
import type { WorkspaceApproval } from "@owneverything/contracts";
import type { ActionClient } from "@owneverything/core/web";
import {
  ApprovalPolicyBadges,
  ApprovalsPage,
  MAX_BATCH_APPROVE,
  MemoryCaptureOutcomeNotice,
  RenderedPreviewBody,
  STATUS_LABELS,
  STATUS_TONE,
  VetoWindowNotice,
  applyEditedApprovalFields,
  applyResolvedRows,
  batchApprovalMissingRequiredPreview,
  buildApprovalNavigationSearch,
  buildMemoryEntryFromApproval,
  buildRedraftRejectInput,
  buildSandboxedEmailSrcDoc,
  buildTrustGrantPrefillFromApproval,
  canCreateTrustGrantFromApproval,
  canRequestRedraft,
  computeInputDiff,
  formatExpiryCountdown,
  formatVetoCountdown,
  inputPreview,
  isKeyboardNavSuppressed,
  nextApprovalSelectionIndex,
  nextBatchApproveKey,
  resolveDeepLinkedApprovalId,
  resolveRequestedApprovalView,
  runNowWorkspaceApproval,
  saveApprovalDraftEdit,
  saveApprovalMemoryEntry,
  vetoWorkspaceApproval,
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

  assert.equal(
    inputPreview(sampleApproval({ input: { subject: "Test ticket", priority: 2 } })),
    'subject: "Test ticket", priority: 2',
  );
  assert.equal(inputPreview(sampleApproval({ input: "z".repeat(200) })).length, 161);
});

test("MAX_BATCH_APPROVE matches contract batch limit of 50", () => {
  assert.equal(MAX_BATCH_APPROVE, 50);
});

test("STATUS_LABELS and STATUS_TONE cover all ApprovalStatus values including pending_veto, vetoed, and expired", () => {
  assert.deepEqual(Object.keys(STATUS_LABELS).sort(), [
    "approved",
    "expired",
    "pending",
    "pending_veto",
    "rejected",
    "vetoed",
  ]);
  assert.deepEqual(Object.keys(STATUS_TONE).sort(), [
    "approved",
    "expired",
    "pending",
    "pending_veto",
    "rejected",
    "vetoed",
  ]);
  assert.equal(STATUS_LABELS.expired, "Expired");
  assert.equal(STATUS_LABELS.pending_veto, "Auto-runs soon");
  assert.equal(STATUS_LABELS.vetoed, "Vetoed");
});

test("nextBatchApproveKey reuses key only when sorted selection signature matches", () => {
  let seq = 0;
  const gen = () => `key-${++seq}`;
  const idA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const idB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

  const first = nextBatchApproveKey(null, [idB, idA], gen);
  assert.equal(first.key, "key-1");

  const retrySameSet = nextBatchApproveKey(first, [idA, idB], gen);
  assert.equal(retrySameSet, first);
  assert.equal(retrySameSet.key, "key-1");

  const changed = nextBatchApproveKey(first, [idA], gen);
  assert.notEqual(changed.key, first.key);
  assert.equal(changed.key, "key-2");
});

test("applyResolvedRows removes resolved items on pending/needs_me tabs and retains updated items on resolved/all tabs", () => {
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

  const onNeedsMe = applyResolvedRows([pending1, pending2], [approved1], "needs_me");
  assert.deepEqual(
    onNeedsMe.map((row) => row.id),
    [id2],
  );

  const onPendingVeto = applyResolvedRows([pending1, pending2], [approved1], "pending_veto");
  assert.deepEqual(
    onPendingVeto.map((row) => row.id),
    [id2],
  );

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
  assert.match(
    ownerHtml,
    /<button[^>]*aria-disabled="true"[^>]*aria-busy="true"[^>]*>Refresh<\/button>/,
  );
  assert.doesNotMatch(ownerHtml, /<button[^>]*\sdisabled=""[^>]*>Refresh<\/button>/);
});

test("deep-link and view state sync helpers resolve views, IDs, and merged router search", () => {
  const uuid = "33333333-3333-4333-8333-333333333333";

  assert.equal(resolveRequestedApprovalView(undefined, "?view=policy"), "policy");
  assert.equal(
    resolveRequestedApprovalView({ view: "approved" }, "?view=needs_me"),
    "needs_me",
  );
  assert.equal(resolveRequestedApprovalView({ view: "expired" }, ""), "expired");
  assert.equal(resolveRequestedApprovalView({ view: "invalid" }, "?view=bogus"), "pending");
  assert.equal(
    resolveRequestedApprovalView(undefined, "", { view: "policy" }),
    "policy",
  );

  assert.equal(resolveDeepLinkedApprovalId(`?id=${uuid}`), uuid);
  assert.equal(resolveDeepLinkedApprovalId("?id=not-a-uuid"), null);
  assert.equal(
    resolveDeepLinkedApprovalId("", { id: uuid }),
    uuid,
  );

  const syncedPolicy = buildApprovalNavigationSearch({}, "policy", uuid);
  assert.equal(syncedPolicy["view"], "policy");
  assert.equal(syncedPolicy["id"], uuid);
  assert.deepEqual(syncedPolicy["view.approvals"], { view: "policy", id: uuid });

  const clearedDefault = buildApprovalNavigationSearch(syncedPolicy, "pending", null);
  assert.equal(clearedDefault["view"], undefined);
  assert.equal(clearedDefault["id"], undefined);
  assert.equal(clearedDefault["view.approvals"], undefined);
});

test("ApprovalsPage SSR via RouterProvider honors ?view=policy, ?view=needs_me, and ?view=expired", async () => {
  const ownerClient: ActionClient = {
    permissions: ["approval:read", "approval:manage", "configuration:publish"],
    async execute() {
      return {};
    },
  };

  async function renderPath(path: string) {
    const rootRoute = createRootRoute({
      validateSearch: (search: Record<string, unknown>) => search,
    });
    const approvalsRoute = createRoute({
      getParentRoute: () => rootRoute,
      path: "/approvals",
      component: () => createElement(ApprovalsPage, { actions: ownerClient }),
    });
    const router = createRouter({
      routeTree: rootRoute.addChildren([approvalsRoute]),
      history: createMemoryHistory({ initialEntries: [path] }),
    });
    await router.load();
    return renderToStaticMarkup(createElement(RouterProvider, { router }));
  }

  const policyHtml = await renderPath("/approvals?view=policy");
  assert.match(policyHtml, /Approval policy/);
  assert.match(policyHtml, /Locked Security Floor/);
  assert.match(policyHtml, /Bounded Trust Grants/);
  assert.doesNotMatch(policyHtml, /value="ongoing"/);

  const needsMeHtml = await renderPath("/approvals?view=needs_me");
  assert.match(needsMeHtml, /Needs my approval/);

  const expiredHtml = await renderPath("/approvals?view=expired");
  assert.match(expiredHtml, /Expired approvals/);

  const vetoWindowHtml = await renderPath("/approvals?view=pending_veto");
  assert.match(vetoWindowHtml, /Veto window approvals/);

  const vetoedHtml = await renderPath("/approvals?view=vetoed");
  assert.match(vetoedHtml, /Vetoed/);
});

test("ApprovalPolicyBadges renders decidingLayer, matched checks, owner_only, four-eyes, and expiry countdown", () => {
  const nowMs = Date.parse("2026-12-18T10:00:00.000Z");
  const approval = sampleApproval({
    expiresAt: "2026-12-18T12:30:00.000Z",
    requiredApproverRole: "owner_only",
    requireFourEyes: true,
    policyDecision: {
      outcome: "require_approval",
      matchedExtraCheckIds: ["high-value-wire"],
      matchedGrantId: null,
      decidingLayer: "extra_check_approval",
      requiredApproverRole: "owner_only",
      requireFourEyes: true,
      expiresAfterHours: 4,
      factsSnapshot: { amountMinor: 250000 },
    },
  });
  const html = renderToStaticMarkup(
    createElement(ApprovalPolicyBadges, { approval, nowMs }),
  );
  assert.match(html, /Extra check \(approval\)/);
  assert.match(html, /Check: high-value-wire/);
  assert.match(html, /Owner only/);
  assert.match(html, /Four-eyes/);
  assert.match(html, /Expires in 2h 30m/);
  assert.equal(formatExpiryCountdown("2026-12-18T09:59:00.000Z", nowMs), "Expired");
});

test("buildSandboxedEmailSrcDoc prepends strict CSP in <head> and strips hostile CSP and <base> tags", () => {
  const strictMeta =
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; img-src data:; style-src \'unsafe-inline\'">';

  const simple = buildSandboxedEmailSrcDoc("<p>Hello world</p>");
  assert.equal(
    simple,
    `<!doctype html><html><head>${strictMeta}</head><body><p>Hello world</p></body></html>`,
  );

  const hostile = [
    '<BASE href="https://evil.example/">',
    '<meta http-equiv="Content-Security-Policy" content="default-src *">',
    "<META content='script-src *' HTTP-EQUIV=content-security-policy>",
    '<meta http-equiv="Content-Security-Policy-Report-Only" content="default-src *">',
    '<me<base href="https://nested.example/">ta http-equiv="content-security-policy" content="img-src *">',
    '<meta name="viewport" content="width=device-width">',
    "<p>Safe body</p>",
  ].join("");

  const sanitized = buildSandboxedEmailSrcDoc(hostile);
  assert.ok(sanitized.startsWith(`<!doctype html><html><head>${strictMeta}</head><body>`));
  assert.doesNotMatch(sanitized, /evil\.example/i);
  assert.doesNotMatch(sanitized, /nested\.example/i);
  assert.doesNotMatch(sanitized, /<base/i);
  assert.doesNotMatch(sanitized, /default-src \*/i);
  assert.doesNotMatch(sanitized, /script-src \*/i);
  assert.doesNotMatch(sanitized, /img-src \*/i);
  assert.match(sanitized, /<meta name="viewport" content="width=device-width">/);
  assert.match(sanitized, /<p>Safe body<\/p>/);
});

test("RenderedPreviewBody uses strict sandbox=\"\" iframe with CSP srcDoc and referrerPolicy=\"no-referrer\" for HTML, and exposes plain text toggle for HTML and Markdown with textBody", () => {
  const html = renderToStaticMarkup(
    createElement(RenderedPreviewBody, {
      preview: {
        sender: "team@acme.test",
        recipient: "buyer@example.test",
        subject: "Invoice #42",
        body: '<base href="https://evil.example/"><meta http-equiv="Content-Security-Policy" content="default-src *"><p>Hello <script>alert(1)</script></p>',
        bodyFormat: "html",
        textBody: "Hello plain text",
      },
    }),
  );
  assert.match(html, /<iframe/);
  assert.match(html, /sandbox=""/);
  assert.match(html, /referrerPolicy="no-referrer"/i);
  assert.match(html, /title="Email HTML preview"/);
  assert.doesNotMatch(html, /allow-scripts/);
  assert.doesNotMatch(html, /allow-same-origin/);
  assert.match(html, /Content-Security-Policy/);
  assert.match(html, /default-src &#x27;none&#x27;; img-src data:; style-src &#x27;unsafe-inline&#x27;/);
  assert.doesNotMatch(html, /evil\.example/);
  assert.doesNotMatch(html, /default-src \*/);
  assert.match(html, /View plain text/);

  const markdownWithTextBody = renderToStaticMarkup(
    createElement(RenderedPreviewBody, {
      preview: {
        sender: "team@acme.test",
        recipient: "buyer@example.test",
        subject: "Markdown Campaign",
        body: "# Hello **world**",
        bodyFormat: "text",
        textBody: "Hello world plain",
      },
    }),
  );
  assert.doesNotMatch(markdownWithTextBody, /<iframe/);
  assert.match(markdownWithTextBody, /View plain text/);
  assert.match(markdownWithTextBody, /Rendered preview/);
  assert.match(markdownWithTextBody, /# Hello \*\*world\*\*/);

  const textHtml = renderToStaticMarkup(
    createElement(RenderedPreviewBody, {
      preview: {
        sender: "team@acme.test",
        recipient: "buyer@example.test",
        subject: "Plain",
        body: "Plain message body",
        bodyFormat: "text",
      },
    }),
  );
  assert.doesNotMatch(textHtml, /<iframe/);
  assert.doesNotMatch(textHtml, /View plain text/);
  assert.match(textHtml, /Plain message body/);

  const textEmptyAlt = renderToStaticMarkup(
    createElement(RenderedPreviewBody, {
      preview: {
        sender: "team@acme.test",
        recipient: "buyer@example.test",
        subject: "Plain empty alt",
        body: "Plain message body",
        bodyFormat: "text",
        textBody: "   ",
      },
    }),
  );
  assert.doesNotMatch(textEmptyAlt, /View plain text/);
});

test("saveApprovalDraftEdit clears stale summary/renderedPreview and immediately fetches fresh approval", async () => {
  const calls: Array<{ name: string; input: unknown }> = [];
  const stalePreview = {
    sender: "a@acme.test",
    recipient: "b@example.test",
    subject: "OLD SUBJECT",
    body: "OLD BODY",
    bodyFormat: "text" as const,
  };
  const freshPreview = {
    sender: "a@acme.test",
    recipient: "b@example.test",
    subject: "NEW SUBJECT",
    body: "NEW BODY",
    bodyFormat: "text" as const,
  };

  const client: ActionClient = {
    permissions: ["approval:read", "approval:manage"],
    async execute(name, input) {
      calls.push({ name, input });
      if (name === "workspace.approval.edit") {
        // Deliberately omit summary & renderedPreview to simulate partial edit response
        return sampleApproval({
          version: 2,
          contentVersion: 2,
          input: { subject: "NEW SUBJECT", body: "NEW BODY" },
        });
      }
      if (name === "workspace.approval.get") {
        return sampleApproval({
          version: 2,
          contentVersion: 2,
          input: { subject: "NEW SUBJECT", body: "NEW BODY" },
          renderedPreview: freshPreview,
          summary: {
            record: null,
            fields: [{ label: "Subject", value: "NEW SUBJECT" }],
            excerpt: "NEW BODY",
            excerptCut: false,
            warning: null,
          },
        });
      }
      throw new Error(`Unexpected action: ${name}`);
    },
  };

  const result = await saveApprovalDraftEdit(
    client,
    sampleApproval({
      renderedPreview: stalePreview,
      summary: {
        record: null,
        fields: [{ label: "Subject", value: "OLD SUBJECT" }],
        excerpt: "OLD BODY",
        excerptCut: false,
        warning: null,
      },
    }),
    { subject: "NEW SUBJECT", body: "NEW BODY" },
    "Updated subject",
  );

  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.name, "workspace.approval.edit");
  assert.equal(calls[1]?.name, "workspace.approval.get");
  // Stale preview & summary MUST NOT be carried forward onto `saved`
  assert.equal(result.saved.renderedPreview, null);
  assert.equal(result.saved.summary, null);
  // Fresh `get` response carries the updated preview & summary
  assert.equal(result.refreshed?.renderedPreview?.subject, "NEW SUBJECT");
  assert.equal(result.refreshed?.summary?.excerpt, "NEW BODY");
});

test("computeInputDiff, applyEditedApprovalFields, and buildMemoryEntryFromApproval validate structured edits and human-only memory", () => {
  const original = {
    to: "customer@example.test",
    subject: "Hello",
    body: "Initial draft",
    expectedVersion: 3,
  };
  const updated = applyEditedApprovalFields(original, {
    subject: "Updated subject",
    expectedVersion: 999,
  });
  assert.equal(updated["subject"], "Updated subject");
  assert.equal(updated["expectedVersion"], 3);

  const diffs = computeInputDiff(original, updated);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0]?.key, "subject");
  assert.equal(diffs[0]?.beforeText, "Hello");
  assert.equal(diffs[0]?.afterText, "Updated subject");

  const emptyMemory = buildMemoryEntryFromApproval({
    approvalId: "11111111-1111-4111-8111-111111111111",
    kind: "decision",
    title: "Approval guidance",
    humanGuidance: "   ",
    scopeKind: "workspace",
    tagsText: "approval-guidance",
  });
  assert.equal(emptyMemory.success, false);

  const validMemory = buildMemoryEntryFromApproval({
    approvalId: "11111111-1111-4111-8111-111111111111",
    kind: "decision",
    title: "Never discount annual plans above 15%",
    humanGuidance: "Always route enterprise discounts above 15% to finance.",
    scopeKind: "workspace",
    tagsText: "approval-guidance, pricing",
  });
  assert.equal(validMemory.success, true);
  if (validMemory.success) {
    assert.equal(validMemory.data.sourceKind, "manual");
    assert.equal(
      validMemory.data.sourceRef,
      "approval:11111111-1111-4111-8111-111111111111",
    );
    assert.deepEqual(validMemory.data.tags, ["approval-guidance", "pricing"]);
  }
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

test("saveApprovalMemoryEntry and MemoryCaptureOutcomeNotice handle PendingApprovalOutcome with clickable approval link", async () => {
  const approvalId = "44444444-4444-4444-8444-444444444444";
  const parsed = buildMemoryEntryFromApproval({
    approvalId: "11111111-1111-4111-8111-111111111111",
    kind: "decision",
    title: "Escalate refunds above $500",
    humanGuidance: "Require owner review for refunds over $500.",
    scopeKind: "workspace",
    tagsText: "approval-guidance",
  });
  assert.equal(parsed.success, true);
  if (!parsed.success) return;

  const pendingClient: ActionClient = {
    permissions: ["memory:write"],
    async execute(name) {
      assert.equal(name, "memory.entry.create");
      return {
        status: "pending_approval",
        approvalId,
      };
    },
  };

  const pendingOutcome = await saveApprovalMemoryEntry(pendingClient, parsed.data);
  assert.equal(pendingOutcome.kind, "pending_approval");
  if (pendingOutcome.kind !== "pending_approval") return;
  assert.equal(pendingOutcome.pendingApproval.approvalId, approvalId);
  assert.equal(pendingOutcome.pendingApproval.approvalUrl, `/approvals?id=${approvalId}`);

  const pendingHtml = renderToStaticMarkup(
    createElement(MemoryCaptureOutcomeNotice, {
      successMessage: "",
      pendingApproval: pendingOutcome.pendingApproval,
    }),
  );
  assert.match(pendingHtml, /class="notice warn"/);
  assert.match(pendingHtml, /Submitted for approval/);
  assert.match(
    pendingHtml,
    new RegExp(`<a href="/approvals\\?id=${approvalId}">Review in Approvals</a>`),
  );
  assert.doesNotMatch(pendingHtml, /Saved guidance/);

  const savedClient: ActionClient = {
    permissions: ["memory:write"],
    async execute() {
      return { id: "55555555-5555-4555-8555-555555555555" };
    },
  };
  const savedOutcome = await saveApprovalMemoryEntry(savedClient, parsed.data);
  assert.deepEqual(savedOutcome, { kind: "saved" });

  const savedHtml = renderToStaticMarkup(
    createElement(MemoryCaptureOutcomeNotice, {
      successMessage: "Saved guidance to Business Memory.",
      pendingApproval: null,
    }),
  );
  assert.match(savedHtml, /class="notice success"/);
  assert.match(savedHtml, /Saved guidance to Business Memory\./);
  assert.doesNotMatch(savedHtml, /Review in Approvals/);
});

test("pending_veto countdown, VetoWindowNotice, vetoWorkspaceApproval, and runNowWorkspaceApproval work cleanly", async () => {
  const nowMs = Date.parse("2026-12-19T01:00:00.000Z");
  const vetoExpiresAt = "2026-12-19T01:15:00.000Z";
  assert.equal(formatVetoCountdown(vetoExpiresAt, nowMs), "Auto-runs in 15m");
  assert.equal(
    formatVetoCountdown("2026-12-19T00:59:00.000Z", nowMs),
    "Auto-running soon",
  );

  const vetoNoticeHtml = renderToStaticMarkup(
    createElement(VetoWindowNotice, {
      approval: { status: "pending_veto", vetoExpiresAt },
      nowMs,
    }),
  );
  assert.match(vetoNoticeHtml, /Auto-runs at/);
  assert.match(vetoNoticeHtml, /unless cancelled/);
  assert.match(vetoNoticeHtml, /Auto-runs in 15m/);

  const badgeHtml = renderToStaticMarkup(
    createElement(ApprovalPolicyBadges, {
      approval: sampleApproval({
        status: "pending_veto",
        vetoExpiresAt,
      }),
      nowMs,
    }),
  );
  assert.match(badgeHtml, /Auto-runs in 15m/);

  const calls: Array<{ name: string; input: unknown }> = [];
  const client: ActionClient = {
    permissions: ["approval:read", "approval:manage"],
    async execute(name, input) {
      calls.push({ name, input });
      return sampleApproval({
        version: 2,
        status: name === "workspace.approval.veto" ? "vetoed" : "approved",
      });
    },
  };

  const vetoed = await vetoWorkspaceApproval(
    client,
    sampleApproval({ status: "pending_veto", version: 1 }),
    "Stop send",
    "veto-key-1",
  );
  assert.equal(vetoed.status, "vetoed");
  assert.deepEqual(calls[0], {
    name: "workspace.approval.veto",
    input: {
      id: "11111111-1111-4111-8111-111111111111",
      expectedVersion: 1,
      note: "Stop send",
    },
  });

  const executed = await runNowWorkspaceApproval(
    client,
    sampleApproval({ status: "pending_veto", version: 2 }),
    "Run immediately",
    "run-now-key-1",
  );
  assert.equal(executed.status, "approved");
  assert.deepEqual(calls[1], {
    name: "workspace.approval.runNow",
    input: {
      id: "11111111-1111-4111-8111-111111111111",
      expectedVersion: 2,
      note: "Run immediately",
    },
  });
});

test("canCreateTrustGrantFromApproval and buildTrustGrantPrefillFromApproval enforce pinned lineage, budget cap, and scope", () => {
  const grantable = new Set(["broadcasts.campaign.schedule"]);
  const audienceHash = "audhash_1234567890abcdef";
  const scheduleId = "22222222-2222-4222-8222-222222222222";
  const schedDefHash = "schedhash_1234567890abcdef";
  const autoDefHash = "autohash_1234567890abcdef";

  assert.equal(
    canCreateTrustGrantFromApproval(
      sampleApproval({ status: "pending", action: "broadcasts.campaign.schedule" }),
      grantable,
    ),
    false,
  );
  assert.equal(
    canCreateTrustGrantFromApproval(
      sampleApproval({ status: "approved", action: "support.ticket.create" }),
      grantable,
    ),
    false,
  );
  // Missing audienceDefinitionHash / senderId on broadcasts.campaign.schedule refuses prefill
  assert.equal(
    canCreateTrustGrantFromApproval(
      sampleApproval({ status: "approved", action: "broadcasts.campaign.schedule" }),
      grantable,
    ),
    false,
  );
  assert.equal(
    buildTrustGrantPrefillFromApproval(
      sampleApproval({ status: "approved", action: "broadcasts.campaign.schedule" }),
    ),
    null,
  );

  // Unpinned schedule approval (missing requesterScheduleDefinitionHash) refuses prefill instead of falling back to agent grant
  const unpinnedScheduledAgent = sampleApproval({
    status: "approved",
    action: "broadcasts.campaign.schedule",
    requesterKind: "agent",
    agentId: "agent:newsletter",
    originKind: "schedule",
    originRefId: scheduleId,
    policyDecision: {
      outcome: "require_approval",
      matchedExtraCheckIds: [],
      matchedGrantId: null,
      decidingLayer: "workspace_guardrail",
      requiredApproverRole: "any_approver",
      requireFourEyes: false,
      requesterScheduleId: scheduleId,
      requesterScheduleDefinitionHash: null,
      factsSnapshot: {
        audienceDefinitionHash: audienceHash,
        senderId: "sender-newsletter",
        recipientCount: 42,
      },
    },
  });
  assert.equal(buildTrustGrantPrefillFromApproval(unpinnedScheduledAgent), null);
  assert.equal(
    canCreateTrustGrantFromApproval(unpinnedScheduledAgent, grantable),
    false,
  );

  // Unpinned automation approval (missing requesterAutomationDefinitionHash) refuses prefill
  const unpinnedAutomation = sampleApproval({
    status: "approved",
    action: "broadcasts.campaign.schedule",
    requesterKind: "automation",
    agentId: "automation:rule-weekly",
    policyDecision: {
      outcome: "require_approval",
      matchedExtraCheckIds: [],
      matchedGrantId: null,
      decidingLayer: "workspace_guardrail",
      requiredApproverRole: "any_approver",
      requireFourEyes: false,
      factsSnapshot: {
        audienceDefinitionHash: audienceHash,
        senderId: "sender-newsletter",
        recipientCount: 25,
      },
    },
  });
  assert.equal(buildTrustGrantPrefillFromApproval(unpinnedAutomation), null);
  assert.equal(
    canCreateTrustGrantFromApproval(unpinnedAutomation, grantable),
    false,
  );

  // Pinned schedule-backed agent approval extracts schedule lineage + recipient cap
  const pinnedScheduledAgent = sampleApproval({
    status: "approved",
    action: "broadcasts.campaign.schedule",
    requesterKind: "agent",
    agentId: "agent:newsletter",
    originKind: "schedule",
    originRefId: scheduleId,
    policyDecision: {
      outcome: "require_approval",
      matchedExtraCheckIds: [],
      matchedGrantId: null,
      decidingLayer: "workspace_guardrail",
      requiredApproverRole: "any_approver",
      requireFourEyes: false,
      requesterScheduleId: scheduleId,
      requesterScheduleDefinitionHash: schedDefHash,
      requesterTriggerKind: "cron",
      factsSnapshot: {
        audienceDefinitionHash: audienceHash,
        senderId: "sender-newsletter",
        recipientCount: 42,
      },
    },
  });
  assert.equal(
    canCreateTrustGrantFromApproval(pinnedScheduledAgent, grantable),
    true,
  );
  const scheduledPrefill = buildTrustGrantPrefillFromApproval(pinnedScheduledAgent);
  assert.ok(scheduledPrefill);
  assert.deepEqual(scheduledPrefill.actor, {
    kind: "agent",
    agentId: "agent:newsletter",
    scheduleId,
    scheduleDefinitionHash: schedDefHash,
    triggerKind: "cron",
  });
  assert.deepEqual(scheduledPrefill.budget, { maxRecipientsPerExecution: 42 });
  assert.deepEqual(scheduledPrefill.pinnedScope, {
    audienceDefinitionHash: audienceHash,
    senderIds: ["sender-newsletter"],
    allowedRecipientScope: "pinned_audience",
  });

  // Pinned automation approval populates definitionHash
  const pinnedAutomation = sampleApproval({
    status: "approved",
    action: "broadcasts.campaign.schedule",
    requesterKind: "automation",
    agentId: "automation:rule-weekly",
    policyDecision: {
      outcome: "require_approval",
      matchedExtraCheckIds: [],
      matchedGrantId: null,
      decidingLayer: "workspace_guardrail",
      requiredApproverRole: "any_approver",
      requireFourEyes: false,
      requesterAutomationDefinitionHash: autoDefHash,
      factsSnapshot: {
        audienceDefinitionHash: audienceHash,
        senderId: "sender-newsletter",
        recipientCount: 15,
      },
    },
  });
  const autoPrefill = buildTrustGrantPrefillFromApproval(pinnedAutomation);
  assert.ok(autoPrefill);
  assert.deepEqual(autoPrefill.actor, {
    kind: "automation_rule",
    ruleId: "rule-weekly",
    definitionHash: autoDefHash,
  });
  assert.deepEqual(autoPrefill.budget, { maxRecipientsPerExecution: 15 });

  // Personal AI approval extracts tokenId, recipientCount, and pinned audience scope
  const approvedBroadcast = sampleApproval({
    status: "approved",
    action: "broadcasts.campaign.schedule",
    requesterKind: "personal_ai",
    agentId: "personal-ai:tok_abc123",
    policyDecision: {
      outcome: "require_approval",
      matchedExtraCheckIds: [],
      matchedGrantId: null,
      decidingLayer: "workspace_guardrail",
      requiredApproverRole: "any_approver",
      requireFourEyes: false,
      factsSnapshot: {
        audienceDefinitionHash: audienceHash,
        senderId: "sender-newsletter",
        recipientCount: 100,
      },
    },
  });

  const prefill = buildTrustGrantPrefillFromApproval(approvedBroadcast);
  assert.ok(prefill);
  assert.equal(prefill.action, "broadcasts.campaign.schedule");
  assert.deepEqual(prefill.actor, {
    kind: "personal_ai",
    tokenId: "tok_abc123",
  });
  assert.deepEqual(prefill.budget, { maxRecipientsPerExecution: 100 });
  assert.deepEqual(prefill.pinnedScope, {
    audienceDefinitionHash: audienceHash,
    senderIds: ["sender-newsletter"],
    allowedRecipientScope: "pinned_audience",
  });
});

test("canRequestRedraft and buildRedraftRejectInput enforce agent-only redrafts and attempt < 2 cap", () => {
  assert.equal(
    canRequestRedraft(
      sampleApproval({ status: "pending", requesterKind: "agent", redraftAttempt: 0 }),
    ),
    true,
  );
  assert.equal(
    canRequestRedraft(
      sampleApproval({ status: "pending", requesterKind: "agent", redraftAttempt: 1 }),
    ),
    true,
  );
  assert.equal(
    canRequestRedraft(
      sampleApproval({ status: "pending", requesterKind: "agent", redraftAttempt: 2 }),
    ),
    false,
  );
  for (const kind of ["user", "personal_ai", "automation"] as const) {
    assert.equal(
      canRequestRedraft(
        sampleApproval({ status: "pending", requesterKind: kind, redraftAttempt: 0 }),
      ),
      false,
    );
  }
  assert.equal(
    canRequestRedraft(
      sampleApproval({ status: "pending_veto", requesterKind: "agent", redraftAttempt: 0 }),
    ),
    false,
  );

  const payload = buildRedraftRejectInput(
    sampleApproval({ id: "11111111-1111-4111-8111-111111111111", version: 3 }),
    "  Please remove the promotional discount  ",
    "  Needs revision ",
  );
  assert.deepEqual(payload, {
    id: "11111111-1111-4111-8111-111111111111",
    expectedVersion: 3,
    requestRedraft: true,
    redraftFeedback: "Please remove the promotional discount",
    note: "Needs revision",
  });
});

test("keyboard navigation j/k/Enter navigates rows and suppresses inside inputs, textareas, contenteditable, dialogs, and buttons", () => {
  assert.equal(nextApprovalSelectionIndex(-1, 3, "j"), 0);
  assert.equal(nextApprovalSelectionIndex(0, 3, "j"), 1);
  assert.equal(nextApprovalSelectionIndex(2, 3, "j"), 2);
  assert.equal(nextApprovalSelectionIndex(2, 3, "k"), 1);
  assert.equal(nextApprovalSelectionIndex(0, 3, "k"), 0);
  assert.equal(nextApprovalSelectionIndex(-1, 0, "j"), -1);

  assert.equal(
    isKeyboardNavSuppressed({ key: "j", target: { tagName: "DIV" } }),
    false,
  );
  assert.equal(
    isKeyboardNavSuppressed({ key: "j", metaKey: true, target: { tagName: "DIV" } }),
    true,
  );
  assert.equal(
    isKeyboardNavSuppressed({ key: "j", ctrlKey: true, target: { tagName: "DIV" } }),
    true,
  );
  assert.equal(
    isKeyboardNavSuppressed({ key: "j", defaultPrevented: true, target: { tagName: "DIV" } }),
    true,
  );
  assert.equal(
    isKeyboardNavSuppressed({ key: "j", target: { tagName: "INPUT" } }),
    true,
  );
  assert.equal(
    isKeyboardNavSuppressed({ key: "k", target: { tagName: "TEXTAREA" } }),
    true,
  );
  assert.equal(
    isKeyboardNavSuppressed({
      key: "j",
      target: { tagName: "DIV", isContentEditable: true },
    }),
    true,
  );
  assert.equal(
    isKeyboardNavSuppressed({
      key: "j",
      target: {
        tagName: "DIV",
        closest: (selector: string) =>
          selector.includes('[role="dialog"]') ? {} : null,
      },
    }),
    true,
  );
  assert.equal(
    isKeyboardNavSuppressed({ key: "Enter", target: { tagName: "BUTTON" } }),
    true,
  );
  assert.equal(
    isKeyboardNavSuppressed(
      { key: "j", target: { tagName: "BODY" } },
      { tagName: "INPUT" },
    ),
    true,
  );
});
