import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { and, eq } from "drizzle-orm";
import {
  APP_CATALOG,
  CaptureFormRecord,
  DEFAULT_AGENT_AUTONOMY_POLICY,
  ExportStudioDraftResult,
  ListMemoryEntriesResult,
  ListStudioCalendarResult,
  ListStudioDraftsResult,
  MemoryEntry,
  MemoryResult,
  PendingApprovalOutcome,
  StudioCampaignRecord,
  StudioDraftRecord,
  StudioLearningPromotionRecord,
  StudioUtmLinkRecord,
  WorkspaceAppView,
  WorkspaceApproval,
} from "@owneverything/contracts";
import { coreSchema } from "@owneverything/core";
import { createPlatform as createHostPlatform, corePlugins } from "@owneverything/host/server";
import { createCaptureServerPlugin } from "@owneverything/mod-capture/server";
import { createMemoryServerPlugin } from "@owneverything/mod-memory/server";
import { studioLearningPromotions } from "@owneverything/mod-studio/schema";
import { createStudioServerPlugin } from "@owneverything/mod-studio/server";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  enableApps,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { createDefaultPlugins } from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] ??= randomBytes(32).toString(
  "base64",
);

function instrumentClientQueries(db: unknown) {
  const client = (db as { $client?: { unsafe?: unknown } }).$client as
    | {
        unsafe: (...args: unknown[]) => unknown;
      }
    | undefined;
  if (!client || typeof client.unsafe !== "function") {
    throw new Error("Expected postgres-js $client.unsafe on db");
  }
  const original = client.unsafe.bind(client);
  let count = 0;
  client.unsafe = (...args: unknown[]) => {
    count += 1;
    return original(...args);
  };
  return {
    getCount: () => count,
    reset: () => {
      count = 0;
    },
  };
}

test("studio catalog entry and role permissions enforce least privilege and safeDefault boundaries", () => {
  const entry = APP_CATALOG.find((app) => app.id === "studio");
  assert.ok(entry, "studio must be registered in APP_CATALOG");
  assert.equal(entry.category, "revenue");
  assert.equal(entry.starter, false);
  assert.equal(entry.defaultEnabled, false);
  assert.deepEqual(entry.pluginNames, ["studio"]);
  assert.deepEqual(entry.permissions, [
    "studio:read",
    "studio:write",
    "studio:promote",
    "studio:publish",
    "studio:manage",
  ]);

  const safeKeys = entry.fields
    .filter((f) => f.safeDefault === true)
    .map((f) => f.key)
    .sort();
  assert.deepEqual(safeKeys, ["defaultTimeZone", "defaultUtmSource"]);

  assert.deepEqual(
    rolePermissions.owner.filter((p) => p.startsWith("studio:")).sort(),
    [
      "studio:manage",
      "studio:promote",
      "studio:publish",
      "studio:read",
      "studio:write",
    ],
  );
  assert.deepEqual(
    rolePermissions.editor.filter((p) => p.startsWith("studio:")).sort(),
    ["studio:promote", "studio:publish", "studio:read", "studio:write"],
  );
  assert.deepEqual(
    rolePermissions.viewer.filter((p) => p.startsWith("studio:")).sort(),
    ["studio:read"],
  );
});

test(
  "GROW-8 Release Gates: app gating, memory grounding, calendar concurrency, capture UTM wiring, export, and human-gated memory promotion",
  skipWithoutDatabase(),
  async () => {
    const f = await createTestPlatform({
      plugins: createDefaultPlugins({
        ...process.env,
        OWNEVERYTHING_PUBLIC_URL: "https://studio-gate.example.test",
      }),
    });
    try {
      const owner = await createMember(f.platform, f.organizationId, "owner", {
        rolePermissions,
      });
      const editor = await createMember(
        f.platform,
        f.organizationId,
        "editor",
        { rolePermissions },
      );
      const viewer = await createMember(
        f.platform,
        f.organizationId,
        "viewer",
        { rolePermissions },
      );
      const asOwner = call(f.platform, owner.principal);
      const asEditor = call(f.platform, editor.principal);
      const asViewer = call(f.platform, viewer.principal);

      // Gate 1: Studio starts disabled in fresh workspace and actions fail closed.
      await expectActionError(
        asOwner("studio.campaign.list", {}),
        "FORBIDDEN",
        /App "studio" is disabled/,
      );

      // Enable studio, memory, and capture via workspace.app.enable.
      for (const appId of ["studio", "capture"] as const) {
        const enabled = WorkspaceAppView.parse(
          await asOwner("workspace.app.enable", { appId }),
        );
        assert.equal(enabled.enabled, true);
      }

      // Verify Studio registers exactly one idle-safe publish worker loop.
      const workerStatuses = await f.platform.workers.inspect(f.organizationId);
      const studioWorkers = workerStatuses.filter((w) => w.plugin === "studio");
      assert.equal(studioWorkers.length, 1);
      assert.equal(studioWorkers[0]?.id, "publish");

      // Gate 2: Real memory grounding (entry + approved brief) + cross-tenant / unauthorized agent checks.
      const memoryEntry = MemoryEntry.parse(
        await asOwner("memory.entry.create", {
          kind: "learning",
          title: "Enterprise buyers ask for auditability",
          body: "Prospects convert 2x faster when shown deterministic exports and explicit human approval logs.",
          tags: ["positioning", "enterprise"],
        }),
      );

      // Create & approve a brief for agent:writer-allowed (and verify agent:writer-other cannot read it).
      const allowedAgentId = `agent:writer-allowed-${randomUUID().slice(0, 8)}`;
      const blockedAgentId = `agent:writer-blocked-${randomUUID().slice(0, 8)}`;
      for (const [id, policy] of [
        [
          allowedAgentId,
          {
            ...DEFAULT_AGENT_AUTONOMY_POLICY,
            read: "auto" as const,
            internal_write: "auto" as const,
            external_effect: "auto" as const,
          },
        ],
        [blockedAgentId, DEFAULT_AGENT_AUTONOMY_POLICY],
      ] as const) {
        const registered = (await asOwner("workspace.agent.register", {
          agentId: id,
          name: id,
          description: "Studio release gate agent",
          responsibleUserId: owner.userId,
          autonomyPolicy: policy,
        })) as { version: number };
        await asOwner("workspace.agent.setGrants", {
          agentId: id,
          expectedVersion: registered.version,
          grants: { briefs: true },
        });
      }

      const teamId = "T01STUDIO";
      const slackChannelId = "C01STUDIO";
      const channel = MemoryResult.parse(
        await asOwner("memory.channel.create", {
          teamId,
          channelId: slackChannelId,
          name: "launch-feedback",
          workspaceUrl: "https://acme.slack.com",
        }),
      );
      await call(
        f.platform,
        servicePrincipal(f.organizationId, ["memory:capture"], "memory.slack"),
      )("memory.message.capture", {
        teamId,
        channelId: slackChannelId,
        ts: "1700000001.000100",
        rootTs: "1700000001.000100",
        revision: "1700000001.000100",
        authorId: "U01FOUNDER",
        text: "Customers asked how Studio links UTMs to Capture forms.",
        deleted: false,
      });
      const threads = (await asOwner("memory.thread.list", {
        channelId: channel.id,
      })) as Array<{ id: string; version: number; sourceVersion: number }>;
      const thread = threads[0]!;
      const savedBrief = MemoryResult.parse(
        await asOwner("memory.brief.save", {
          id: thread.id,
          expectedVersion: thread.version,
          brief: {
            title: "Q4 Capture + Studio Brief",
            problem: "Explain UTM attribution end to end.",
            constraints: "No auto-posting.",
            acceptanceCriteria: "Include verified capture form URL.",
            openQuestions: "",
          },
        }),
      );
      const approvedBrief = MemoryResult.parse(
        await asOwner("memory.brief.approve", {
          id: thread.id,
          expectedVersion: savedBrief.version,
          sourceVersion: thread.sourceVersion,
          agentId: allowedAgentId,
        }),
      );

      const asAllowedAgent = call(
        f.platform,
        agentPrincipal(
          f.organizationId,
          [
            "studio:read",
            "studio:write",
            "studio:promote",
            "memory:read",
            "memory:write",
          ],
          allowedAgentId,
        ),
      );
      const asBlockedAgent = call(
        f.platform,
        agentPrincipal(
          f.organizationId,
          ["studio:read", "studio:write", "memory:read"],
          blockedAgentId,
        ),
      );

      // Unnamed agent cannot ground a draft with a brief scoped to allowedAgentId.
      await expectActionError(
        asBlockedAgent("studio.draft.create", {
          channel: "linkedin",
          title: "Unauthorized brief ground",
          memoryRefs: [{ kind: "brief", id: thread.id }],
        }),
        "NOT_FOUND",
      );

      // Cross-org memory entry cannot be referenced.
      const otherOrgId = randomUUID();
      await enableApps(f.platform, otherOrgId, ["memory", "studio"]);
      const otherOwner = await createMember(f.platform, otherOrgId, "owner", {
        rolePermissions,
      });
      const foreignEntry = MemoryEntry.parse(
        await call(f.platform, otherOwner.principal)("memory.entry.create", {
          kind: "fact",
          title: "Secret foreign org fact",
          body: "Do not leak across orgs",
        }),
      );
      await expectActionError(
        asOwner("studio.draft.create", {
          channel: "linkedin",
          title: "Cross-tenant memory ref",
          memoryRefs: [{ kind: "entry", id: foreignEntry.id }],
        }),
        "NOT_FOUND",
      );

      // Allowed agent grounds draft with both entry and approved brief.
      const campaign = StudioCampaignRecord.parse(
        await asOwner("studio.campaign.create", {
          name: "Q4 Launch Wave",
          defaultUtmCampaign: "q4-launch",
          status: "active",
        }),
      );

      // Gate 3 & 4: Real Capture form wiring + UTM builder + SSRF/allowlist guards.
      const activeForm = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "q4-early-access",
          name: "Q4 Early Access",
          status: "active",
          doubleOptInRequired: true,
        }),
      );
      const pausedForm = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "q4-paused-form",
          name: "Q4 Paused",
          status: "paused",
          doubleOptInRequired: true,
        }),
      );

      await expectActionError(
        asOwner("studio.utmLink.create", {
          label: "Paused form should fail",
          destinationType: "capture_form",
          captureFormSlug: pausedForm.slug,
          utmSource: "linkedin",
          utmMedium: "social",
          utmCampaign: "q4-launch",
        }),
        "CONFLICT",
      );

      // SSRF checks on landing_url
      for (const badUrl of [
        "http://example.com/landing",
        "https://user:pass@example.com/landing",
        "https://127.0.0.1/admin",
        "https://169.254.169.254/latest/meta-data",
        "https://10.0.0.1/internal",
      ]) {
        await expectActionError(
          asOwner("studio.utmLink.create", {
            label: "Bad landing URL",
            destinationType: "landing_url",
            landingUrl: badUrl,
            utmSource: "x",
            utmMedium: "social",
            utmCampaign: "q4",
          }),
          "INVALID_INPUT",
        );
      }

      // Configure allowedLandingHosts via workspace.app.configure and verify enforcement
      await asOwner("workspace.app.configure", {
        appId: "studio",
        config: {
          defaultTimeZone: "America/New_York",
          defaultUtmSource: "linkedin",
          allowedLandingHosts: "acme.example.test",
        },
      });
      await expectActionError(
        asOwner("studio.utmLink.create", {
          label: "Disallowed landing host",
          destinationType: "landing_url",
          landingUrl: "https://evil.example.org/phish",
          utmSource: "x",
          utmMedium: "social",
          utmCampaign: "q4",
        }),
        "INVALID_INPUT",
      );

      const utmLink = StudioUtmLinkRecord.parse(
        await asOwner("studio.utmLink.create", {
          campaignId: campaign.id,
          label: "LinkedIn Capture CTA",
          destinationType: "capture_form",
          captureFormSlug: activeForm.slug,
          utmSource: "  linkedin ",
          utmMedium: "organic social",
          utmCampaign: "q4 launch",
          utmContent: "  ",
        }),
      );
      assert.equal(
        utmLink.builtUrl,
        "https://studio-gate.example.test/p/f/q4-early-access?utm_source=linkedin&utm_medium=organic-social&utm_campaign=q4-launch",
      );

      // Create grounded draft attached to UTM link, then verify calendar & export.
      const draft = StudioDraftRecord.parse(
        await asAllowedAgent("studio.draft.create", {
          campaignId: campaign.id,
          channel: "x",
          format: "thread",
          title: "How Deterministic Attribution Works",
          bodyJson: {
            hook: "Most teams guess which content converts.",
            sections: [
              "1. Ground every draft in reviewed customer briefs.",
              "2. Link directly to verified double-opt-in capture forms with clean UTM params.",
            ],
            cta: "Join early access:",
            hashtags: ["growth", "attribution"],
          },
          memoryRefs: [
            { kind: "entry", id: memoryEntry.id },
            { kind: "brief", id: thread.id },
          ],
          utmLinkId: utmLink.id,
          scheduledFor: "2026-12-20T15:00:00Z",
          timeZone: "America/New_York",
          status: "scheduled",
        }),
      );
      assert.equal(draft.memoryRefs.length, 2);
      assert.equal(draft.memoryRefs[1]?.excerpt, "");
      assert.equal(draft.utmUrl, utmLink.builtUrl);

      // Blocked agent (without access to allowedAgentId's brief) receives redacted brief across get/list/calendar/export
      const blockedGet = StudioDraftRecord.parse(
        await asBlockedAgent("studio.draft.get", { id: draft.id }),
      );
      assert.equal(
        blockedGet.memoryRefs[0]?.title,
        "Enterprise buyers ask for auditability",
      );
      assert.equal(
        blockedGet.memoryRefs[1]?.title,
        "Restricted memory reference",
      );
      assert.equal(blockedGet.memoryRefs[1]?.excerpt, "");

      const blockedList = ListStudioDraftsResult.parse(
        await asBlockedAgent("studio.draft.list", { channel: "x" }),
      );
      assert.equal(
        blockedList.rows[0]?.memoryRefs[1]?.title,
        "Restricted memory reference",
      );
      assert.equal(blockedList.rows[0]?.memoryRefs[1]?.excerpt, "");

      const blockedCalendar = ListStudioCalendarResult.parse(
        await asBlockedAgent("studio.calendar.list", {
          startAt: "2026-12-01T00:00:00Z",
          endAt: "2026-12-31T23:59:59Z",
        }),
      );
      assert.equal(
        blockedCalendar.scheduled[0]?.memoryRefs[1]?.title,
        "Restricted memory reference",
      );
      assert.equal(blockedCalendar.scheduled[0]?.memoryRefs[1]?.excerpt, "");

      for (const fmt of ["markdown", "json"] as const) {
        const blockedExport = ExportStudioDraftResult.parse(
          await asBlockedAgent("studio.draft.export", {
            id: draft.id,
            format: fmt,
          }),
        );
        assert.equal(
          blockedExport.content.includes("Q4 Capture + Studio Brief"),
          false,
        );
        assert.equal(
          blockedExport.content.includes("Explain UTM attribution end to end."),
          false,
        );
        assert.ok(
          blockedExport.content.includes("Restricted memory reference"),
        );
      }

      // Principal with studio:read but WITHOUT memory:read sees ALL memoryRefs redacted
      const asStudioOnlyViewer = call(f.platform, {
        organizationId: f.organizationId,
        actor: viewer.principal.actor,
        permissions: ["studio:read"],
      });
      const studioOnlyGet = StudioDraftRecord.parse(
        await asStudioOnlyViewer("studio.draft.get", { id: draft.id }),
      );
      assert.equal(
        studioOnlyGet.memoryRefs[0]?.title,
        "Restricted memory reference",
      );
      assert.equal(studioOnlyGet.memoryRefs[0]?.excerpt, "");
      assert.equal(
        studioOnlyGet.memoryRefs[1]?.title,
        "Restricted memory reference",
      );
      assert.equal(studioOnlyGet.memoryRefs[1]?.excerpt, "");
      for (const fmt of ["markdown", "json"] as const) {
        const studioOnlyExport = ExportStudioDraftResult.parse(
          await asStudioOnlyViewer("studio.draft.export", {
            id: draft.id,
            format: fmt,
          }),
        );
        assert.equal(
          studioOnlyExport.content.includes(
            "Enterprise buyers ask for auditability",
          ),
          false,
        );
        assert.equal(
          studioOnlyExport.content.includes("Prospects convert 2x faster"),
          false,
        );
        assert.equal(
          studioOnlyExport.content.includes("Q4 Capture + Studio Brief"),
          false,
        );
      }

      // Invalid timezone / missing scheduledFor fails INVALID_INPUT
      await expectActionError(
        asOwner("studio.draft.create", {
          channel: "linkedin",
          title: "Bad TZ",
          timeZone: "Mars/Olympus",
        }),
        "INVALID_INPUT",
      );
      await assert.rejects(
        asOwner("studio.draft.create", {
          channel: "linkedin",
          title: "Missing schedule date",
          status: "scheduled",
        }),
        /scheduledFor is required/,
      );

      // Updating UTM link syncs draft.utmUrl automatically
      const updatedUtm = StudioUtmLinkRecord.parse(
        await asOwner("studio.utmLink.update", {
          id: utmLink.id,
          expectedVersion: utmLink.version,
          utmCampaign: "q4-launch-v2",
        }),
      );
      const syncedDraft = StudioDraftRecord.parse(
        await asOwner("studio.draft.get", { id: draft.id }),
      );
      assert.equal(syncedDraft.utmUrl, updatedUtm.builtUrl);

      // Calendar range query + optimistic concurrency
      const calendar = ListStudioCalendarResult.parse(
        await asViewer("studio.calendar.list", {
          startAt: "2026-12-01T00:00:00Z",
          endAt: "2026-12-31T23:59:59Z",
        }),
      );
      assert.equal(calendar.scheduled.length, 1);
      assert.equal(calendar.scheduled[0]?.id, draft.id);

      await expectActionError(
        asEditor("studio.draft.update", {
          id: draft.id,
          expectedVersion: 99,
          title: "Stale update",
        }),
        "CONFLICT",
      );

      // Gate 5: Read-only export (viewer allowed) + explicit markExported
      const exportedBundle = ExportStudioDraftResult.parse(
        await asViewer("studio.draft.export", {
          id: draft.id,
          format: "channel_text",
        }),
      );
      assert.ok(Array.isArray(exportedBundle.threadParts));
      for (const part of exportedBundle.threadParts ?? []) {
        assert.ok(part.length <= 280);
      }
      assert.equal(
        StudioDraftRecord.parse(
          await asViewer("studio.draft.get", { id: draft.id }),
        ).status,
        "scheduled",
      );

      const markedExported = StudioDraftRecord.parse(
        await asEditor("studio.draft.markExported", {
          id: draft.id,
          expectedVersion: syncedDraft.version,
        }),
      );
      assert.equal(markedExported.status, "exported");
      assert.ok(markedExported.exportedAt);

      // Gate 6: Deliberate human promotion gate into real modules/memory
      const proposal = StudioLearningPromotionRecord.parse(
        await asAllowedAgent("studio.learning.propose", {
          draftId: draft.id,
          campaignId: campaign.id,
          kind: "learning",
          title: "UTM-instrumented capture links double qualified leads",
          body: "X threads linking to double-opt-in capture forms produced clean attribution.",
          scopeKind: "workspace",
          tags: ["utm", "x-thread"],
        }),
      );
      assert.equal(proposal.status, "proposed");
      assert.equal(proposal.memoryEntryId, null);

      // Propose MUST NOT create any memory_entries
      const memListBefore = ListMemoryEntriesResult.parse(
        await asOwner("memory.entry.list", {}),
      );
      assert.equal(memListBefore.rows.length, 1);

      // Fail-fast in authorize when caller lacks memory:write (BEFORE queuing approval)
      const agentNoMemWrite = call(
        f.platform,
        agentPrincipal(
          f.organizationId,
          ["studio:read", "studio:write", "studio:promote"],
          allowedAgentId,
        ),
      );
      await expectActionError(
        agentNoMemWrite("studio.learning.promote", {
          promotionId: proposal.id,
          expectedVersion: proposal.version,
        }),
        "FORBIDDEN",
        /memory:write/,
      );

      // Fail-fast in input/validate on workspace scopeId invariant (BEFORE queuing approval)
      await assert.rejects(
        asAllowedAgent("studio.learning.promote", {
          title: "Invalid workspace scope",
          body: "Should reject before approval queue",
          scopeKind: "workspace",
          scopeId: "cust-123",
        }),
        /scopeId must be omitted/,
      );

      // Personal AI actor is blocked from studio.learning.promote
      await expectActionError(
        call(f.platform, {
          organizationId: f.organizationId,
          actor: {
            kind: "user",
            id: owner.userId,
            personalAi: {
              tokenId: "tok-pai-studio",
              name: "Personal AI",
              authMethod: "token",
            },
          },
          permissions: rolePermissions.owner,
        })("studio.learning.promote", {
          promotionId: proposal.id,
          expectedVersion: proposal.version,
        }),
        "FORBIDDEN",
      );

      // Managed agent with external_effect: "auto" is STILL intercepted into workspace_approvals!
      const pendingPromote = PendingApprovalOutcome.parse(
        await asAllowedAgent("studio.learning.promote", {
          promotionId: proposal.id,
          expectedVersion: proposal.version,
        }),
      );
      const approvalRow = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", {
          id: pendingPromote.approvalId,
        }),
      );
      assert.equal(approvalRow.status, "pending");
      assert.deepEqual(approvalRow.summary?.record, {
        module: "studio",
        type: "learning",
        id: proposal.id,
      });

      // memory_entries still unchanged while pending!
      assert.equal(
        ListMemoryEntriesResult.parse(await asOwner("memory.entry.list", {}))
          .rows.length,
        1,
      );

      // Target-ID swap AND injection rejected by core approval guard
      await expectActionError(
        asOwner("workspace.approval.edit", {
          id: approvalRow.id,
          expectedVersion: approvalRow.version,
          input: {
            promotionId: randomUUID(),
            expectedVersion: proposal.version,
          },
        }),
        "CONFLICT",
      );
      await expectActionError(
        asOwner("workspace.approval.edit", {
          id: approvalRow.id,
          expectedVersion: approvalRow.version,
          input: {
            promotionId: proposal.id,
            expectedVersion: proposal.version,
            draftId: randomUUID(),
          },
        }),
        "CONFLICT",
      );
      await expectActionError(
        asOwner("workspace.approval.edit", {
          id: approvalRow.id,
          expectedVersion: approvalRow.version,
          input: {
            promotionId: proposal.id,
            expectedVersion: proposal.version,
            campaignId: randomUUID(),
          },
        }),
        "CONFLICT",
      );

      // Direct promote (without promotionId) also rejects injecting promotionId/draftId/campaignId
      const directPending = PendingApprovalOutcome.parse(
        await asAllowedAgent("studio.learning.promote", {
          title: "Direct agent learning",
          body: "Direct body without pre-existing proposal row.",
          scopeKind: "workspace",
        }),
      );
      const directApproval = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", {
          id: directPending.approvalId,
        }),
      );
      await expectActionError(
        asOwner("workspace.approval.edit", {
          id: directApproval.id,
          expectedVersion: directApproval.version,
          input: {
            promotionId: proposal.id,
            expectedVersion: proposal.version,
            title: "Direct agent learning",
            body: "Direct body without pre-existing proposal row.",
          },
        }),
        "CONFLICT",
      );
      await expectActionError(
        asOwner("workspace.approval.edit", {
          id: directApproval.id,
          expectedVersion: directApproval.version,
          input: {
            draftId: draft.id,
            title: "Direct agent learning",
            body: "Direct body without pre-existing proposal row.",
          },
        }),
        "CONFLICT",
      );

      // Human approval executes promotion -> writes memory_entries and updates studio_learning_promotions
      const approved = WorkspaceApproval.parse(
        await asOwner("workspace.approval.approve", {
          id: approvalRow.id,
          expectedVersion: approvalRow.version,
        }),
      );
      assert.equal(approved.status, "approved");

      const promoted = StudioLearningPromotionRecord.parse(
        await asOwner("studio.learning.get", { id: proposal.id }),
      );
      assert.equal(promoted.status, "promoted");
      assert.ok(promoted.memoryEntryId);
      assert.equal(promoted.promotedBy, owner.userId);
      assert.equal(promoted.receiptKey, `approval:${approvalRow.id}`);

      const promotedMemory = MemoryEntry.parse(
        await asOwner("memory.entry.get", { id: promoted.memoryEntryId! }),
      );
      assert.equal(promotedMemory.sourceKind, "agent");
      assert.equal(promotedMemory.sourceRef, `studio:draft:${draft.id}`);

      // Human rejection writes zero memory_entries
      const secondProposal = StudioLearningPromotionRecord.parse(
        await asAllowedAgent("studio.learning.propose", {
          title: "Unverified claim",
          body: "Should be rejected by human.",
        }),
      );
      const memCountBeforeReject = ListMemoryEntriesResult.parse(
        await asOwner("memory.entry.list", {}),
      ).rows.length;
      const rejected = StudioLearningPromotionRecord.parse(
        await asEditor("studio.learning.reject", {
          id: secondProposal.id,
          expectedVersion: secondProposal.version,
          note: "Needs stronger evidence",
        }),
      );
      assert.equal(rejected.status, "rejected");
      assert.equal(
        ListMemoryEntriesResult.parse(await asOwner("memory.entry.list", {}))
          .rows.length,
        memCountBeforeReject,
      );

      // Verify promotion row persisted with expected status in DB
      const [dbPromotion] = await f.platform.db
        .select()
        .from(studioLearningPromotions)
        .where(
          and(
            eq(studioLearningPromotions.organizationId, f.organizationId),
            eq(studioLearningPromotions.id, proposal.id),
          ),
        );
      assert.equal(dbPromotion?.status, "promoted");

      // Revoking the brief via memory.brief.revoke causes studio.draft.get to redact the revoked brief snapshot
      await asOwner("memory.brief.revoke", {
        id: thread.id,
        expectedVersion: approvedBrief.version,
      });
      const draftAfterRevoke = StudioDraftRecord.parse(
        await asOwner("studio.draft.get", { id: draft.id }),
      );
      assert.equal(
        draftAfterRevoke.memoryRefs[0]?.title,
        "Enterprise buyers ask for auditability",
      );
      assert.equal(
        draftAfterRevoke.memoryRefs[1]?.title,
        "Restricted memory reference",
      );
      assert.equal(draftAfterRevoke.memoryRefs[1]?.excerpt, "");
    } finally {
      await f.close();
    }
  },
);

test(
  "studio fails closed on capture_form UTM links when publicBaseUrl is unset and issues 0 DB queries while idle",
  skipWithoutDatabase(),
  async () => {
    const organizationId = randomUUID();
    const platform = createHostPlatform(
      process.env["DATABASE_URL"]!,
      [
        ...corePlugins,
        createMemoryServerPlugin({ rolePermissions }),
        createCaptureServerPlugin({ rolePermissions }),
        createStudioServerPlugin({ rolePermissions }),
      ],
      { pollIntervalMs: 60_000 },
    );
    const queries = instrumentClientQueries(platform.db);
    try {
      await platform.migrate();
      await enableApps(platform, organizationId, ["memory", "capture", "studio"]);
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);

      const form = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "no-public-url-form",
          name: "No Public URL Form",
          status: "active",
          doubleOptInRequired: true,
        }),
      );

      await expectActionError(
        asOwner("studio.utmLink.create", {
          label: "Unset publicBaseUrl",
          destinationType: "capture_form",
          captureFormSlug: form.slug,
          utmSource: "newsletter",
          utmMedium: "email",
          utmCampaign: "launch",
        }),
        "INVALID_INPUT",
        /OWNEVERYTHING_PUBLIC_URL/,
      );

      await platform.db.delete(coreSchema.outbox);
      platform.events.start({ mode: "event-driven" });
      platform.jobs.start(organizationId, { mode: "event-driven" });
      platform.workers.start(organizationId, { mode: "event-driven" });

      await sleep(200);
      queries.reset();
      await sleep(700);
      assert.equal(
        queries.getCount(),
        0,
        "Studio + core event-driven platform must issue 0 DB queries while idle",
      );
    } finally {
      await platform.close();
    }
  },
);
