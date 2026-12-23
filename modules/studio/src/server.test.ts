import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { and, eq } from "drizzle-orm";
import {
  CaptureFormRecord,
  CreateMemoryEntry,
  ExportStudioDraftResult,
  GetCaptureForm,
  GetMemoryEntry,
  ListStudioCalendarResult,
  ListStudioCampaignsResult,
  ListStudioDraftsResult,
  ListStudioLearningsResult,
  ListStudioUtmLinksResult,
  MemoryEntry,
  MemoryThread,
  PLUGIN_API_VERSION,
  StudioCampaignRecord,
  StudioDraftRecord,
  StudioLearningPromotionRecord,
  StudioUtmLinkRecord,
  WorkspaceApproval,
} from "@owneverything/contracts";
import {
  ActionError,
  coreSchema,
  setWorkspaceAppEnabled,
  withMigrationAdvisoryLock,
  workspaceApps,
  type ServerPlugin,
} from "@owneverything/core";
import { workspacePlugin } from "@owneverything/core/workspace";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { z } from "zod";
import { studioDrafts, studioLearningPromotions } from "./schema.ts";
import { createStudioServerPlugin, serverPlugin } from "./server.ts";

const STUDIO_ROLE_PERMISSIONS = {
  owner: [
    ...workspacePlugin.manifest.permissions,
    "studio:read",
    "studio:write",
    "studio:promote",
    "memory:read",
    "memory:write",
    "capture:read",
    "capture:write",
  ],
  editor: [
    "studio:read",
    "studio:write",
    "studio:promote",
    "memory:read",
    "memory:write",
    "capture:read",
    "capture:write",
  ],
  viewer: ["studio:read", "memory:read", "capture:read"],
} as const;

interface StoredMemoryEntry extends MemoryEntry {
  organizationId: string;
}

interface StoredMemoryBrief extends z.infer<typeof MemoryThread> {
  organizationId: string;
  approved: boolean;
}

interface StoredCaptureForm extends CaptureFormRecord {
  organizationId: string;
}

function createMemoryTestHarness() {
  const entries = new Map<string, StoredMemoryEntry>();
  const briefs = new Map<string, StoredMemoryBrief>();

  const plugin: ServerPlugin = {
    manifest: {
      name: "memory",
      version: "0.5.1",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["memory:read", "memory:write"],
      publishes: [],
      subscribes: [],
      actions: ["memory.entry.get", "memory.brief.get", "memory.entry.create"],
    },
    install({ actions }) {
      actions.register("memory", {
        name: "memory.entry.get",
        description: "Test memory entry get",
        permission: "memory:read",
        mutation: false,
        riskTier: "read",
        input: GetMemoryEntry,
        output: MemoryEntry,
        handler: async (input, ctx) => {
          const found = entries.get(input.id);
          if (!found || found.organizationId !== ctx.organizationId) {
            throw new ActionError("NOT_FOUND", "Knowledge entry not found");
          }
          const { organizationId: _orgId, ...record } = found;
          return MemoryEntry.parse(record);
        },
      });

      actions.register("memory", {
        name: "memory.brief.get",
        description: "Test memory brief get",
        permission: "memory:read",
        mutation: false,
        riskTier: "read",
        input: z.strictObject({ id: z.uuid() }),
        output: MemoryThread,
        handler: async (input, ctx) => {
          const found = briefs.get(input.id);
          if (
            !found ||
            found.organizationId !== ctx.organizationId ||
            !found.approved
          ) {
            throw new ActionError(
              "NOT_FOUND",
              "Conversation is unavailable or you no longer have access",
            );
          }
          if (
            ctx.actor.kind === "agent" &&
            found.agentId !== ctx.actor.id
          ) {
            throw new ActionError(
              "NOT_FOUND",
              "Conversation is unavailable or you no longer have access",
            );
          }
          const { organizationId: _orgId, approved: _approved, ...thread } =
            found;
          return MemoryThread.parse(thread);
        },
      });

      actions.register("memory", {
        name: "memory.entry.create",
        description: "Test memory entry create",
        permission: "memory:write",
        mutation: true,
        riskTier: "internal_write",
        agentInvocable: true,
        input: CreateMemoryEntry,
        output: MemoryEntry,
        touches: (_input, entry) => [
          { module: "memory", type: "entry", id: entry.id },
        ],
        handler: async (input, ctx) => {
          if (input.scopeKind === "workspace" && input.scopeId) {
            throw new ActionError(
              "INVALID_INPUT",
              "Workspace-scoped memory entries cannot specify a scopeId",
            );
          }
          const now = new Date().toISOString();
          const id = randomUUID();
          const sourceKind =
            input.sourceKind ??
            (ctx.actor.kind === "agent"
              ? "agent"
              : ctx.actor.kind === "service"
                ? "external"
                : "manual");
          const stored: StoredMemoryEntry = {
            organizationId: ctx.organizationId,
            id,
            kind: input.kind,
            title: input.title,
            body: input.body,
            scopeKind: input.scopeKind,
            scopeId: input.scopeId ?? null,
            scopeLabel: input.scopeLabel ?? null,
            tags: input.tags.map((t) => t.trim().toLowerCase()),
            status: "active",
            version: 1,
            sourceKind,
            sourceRef: input.sourceRef?.trim() || null,
            threadId: null,
            createdByKind: ctx.actor.kind,
            createdById: ctx.actor.id,
            createdByName: ctx.actor.id,
            createdRunId:
              ctx.actor.kind === "agent" ? (ctx.actor.runId ?? null) : null,
            updatedByKind: ctx.actor.kind,
            updatedById: ctx.actor.id,
            updatedByName: ctx.actor.id,
            updatedRunId:
              ctx.actor.kind === "agent" ? (ctx.actor.runId ?? null) : null,
            archivedByKind: null,
            archivedById: null,
            archivedAt: null,
            createdAt: now,
            updatedAt: now,
          };
          entries.set(id, stored);
          const { organizationId: _orgId, ...record } = stored;
          return MemoryEntry.parse(record);
        },
      });
    },
  };

  return {
    plugin,
    seedEntry(organizationId: string, partial: Partial<StoredMemoryEntry> = {}) {
      const id = partial.id ?? randomUUID();
      const now = new Date().toISOString();
      const entry: StoredMemoryEntry = {
        organizationId,
        id,
        kind: "learning",
        title: "Customer discovery insight",
        body: "Founders convert faster when onboarding timelines are explicit in the first paragraph.",
        scopeKind: "workspace",
        scopeId: null,
        scopeLabel: null,
        tags: ["messaging", "q4"],
        status: "active",
        version: 1,
        sourceKind: "manual",
        sourceRef: null,
        threadId: null,
        createdByKind: "user",
        createdById: "seed-user",
        createdByName: "Seed User",
        createdRunId: null,
        updatedByKind: "user",
        updatedById: "seed-user",
        updatedByName: "Seed User",
        updatedRunId: null,
        archivedByKind: null,
        archivedById: null,
        archivedAt: null,
        createdAt: now,
        updatedAt: now,
        ...partial,
      };
      entries.set(id, entry);
      return entry;
    },
    seedBrief(
      organizationId: string,
      opts: {
        id?: string;
        approved?: boolean;
        agentId?: string | null;
        title?: string;
        problem?: string;
      } = {},
    ) {
      const id = opts.id ?? randomUUID();
      const now = new Date().toISOString();
      const brief: StoredMemoryBrief = {
        organizationId,
        id,
        channelId: randomUUID(),
        rootTs: "1734000000.000100",
        version: 2,
        sourceVersion: 2,
        updatedAt: now,
        brief: {
          title: opts.title ?? "Q4 Launch Brief",
          problem:
            opts.problem ??
            "Buyers want deterministic attribution from content drops.",
          constraints: "No automated social posting in Phase 4A.",
          acceptanceCriteria: "Normalized UTM tracking links.",
          openQuestions: "",
        },
        approvedSourceVersion: opts.approved === false ? null : 2,
        approvedBy: opts.approved === false ? null : "owner-1",
        approvedAt: opts.approved === false ? null : now,
        agentId: opts.agentId ?? null,
        ticketId: null,
        sourceUrl: "https://acme.slack.com/archives/C123/p1734000000000100",
        approved: opts.approved ?? true,
      };
      briefs.set(id, brief);
      return brief;
    },
    revokeBrief(id: string) {
      const brief = briefs.get(id);
      if (brief) {
        brief.approved = false;
        brief.approvedSourceVersion = null;
        brief.approvedBy = null;
        brief.approvedAt = null;
        brief.agentId = null;
        brief.version += 1;
      }
    },
    entriesForOrg(organizationId: string) {
      return [...entries.values()].filter(
        (e) => e.organizationId === organizationId,
      );
    },
  };
}

function createCaptureTestHarness() {
  const forms = new Map<string, StoredCaptureForm>();

  const plugin: ServerPlugin = {
    manifest: {
      name: "capture",
      version: "0.5.1",
      apiVersion: `^${PLUGIN_API_VERSION}`,
      entities: [],
      permissions: ["capture:read", "capture:write"],
      publishes: [],
      subscribes: [],
      actions: ["capture.form.get"],
    },
    install({ actions }) {
      actions.register("capture", {
        name: "capture.form.get",
        description: "Test capture form get",
        permission: "capture:read",
        mutation: false,
        riskTier: "read",
        input: GetCaptureForm,
        output: CaptureFormRecord,
        handler: async (input, ctx) => {
          const found = [...forms.values()].find(
            (f) =>
              f.organizationId === ctx.organizationId &&
              (input.id ? f.id === input.id : f.slug === input.slug),
          );
          if (!found) {
            throw new ActionError("NOT_FOUND", "Capture form is unavailable");
          }
          const { organizationId: _orgId, ...record } = found;
          return CaptureFormRecord.parse(record);
        },
      });
    },
  };

  return {
    plugin,
    seedForm(
      organizationId: string,
      slug: string,
      status: "active" | "paused" | "archived" = "active",
    ) {
      const id = randomUUID();
      const now = new Date().toISOString();
      const form: StoredCaptureForm = {
        organizationId,
        id,
        slug,
        name: `Form ${slug}`,
        description: null,
        status,
        fields: [{ key: "email", label: "Email", type: "email", required: true }],
        doubleOptInRequired: false,
        confirmationFrom: null,
        confirmationSubject: null,
        confirmationBodyText: null,
        targetCrmListId: null,
        createDeal: false,
        defaultDealStageKey: null,
        defaultDealValueMinor: null,
        defaultDealCurrency: null,
        createProjectTask: false,
        targetProjectId: null,
        redirectUrl: null,
        successMessage: null,
        turnstileEnabled: false,
        version: 1,
        createdBy: "seed-user",
        createdAt: now,
        updatedAt: now,
      };
      forms.set(id, form);
      return form;
    },
    setFormStatus(
      id: string,
      status: "active" | "paused" | "archived",
    ) {
      const form = forms.get(id);
      if (form) {
        form.status = status;
        form.version += 1;
      }
    },
  };
}

test("studio serverPlugin registers all manifest actions with strict safety invariants and zero background workers", () => {
  const registeredActions: Array<Record<string, unknown>> = [];
  let workerCount = 0;
  let scheduleCount = 0;

  serverPlugin.install({
    actions: {
      register(_pluginName: string, def: Record<string, unknown>) {
        registeredActions.push(def);
      },
    } as never,
    configurations: {} as never,
    attributes: {} as never,
    bus: { subscribe() {}, publish: async () => {} } as never,
    execute: (async () => ({})) as never,
    ports: { get: () => undefined, provide() {} } as never,
    workers: {
      register() {
        workerCount++;
      },
    } as never,
    schedules: {
      register() {
        scheduleCount++;
      },
    } as never,
  });

  assert.equal(workerCount, 1);
  assert.equal(scheduleCount, 0);

  const byName = new Map(
    registeredActions.map((a) => [String(a["name"]), a]),
  );
  assert.deepEqual(
    [...byName.keys()].sort(),
    [...serverPlugin.manifest.actions].sort(),
  );

  for (const def of registeredActions) {
    assert.equal("publicCallable" in def, false);
  }

  const exportDef = byName.get("studio.draft.export")!;
  assert.equal(exportDef["mutation"], false);
  assert.equal(exportDef["permission"], "studio:read");

  const proposeDef = byName.get("studio.learning.propose")!;
  assert.equal(proposeDef["mutation"], true);
  assert.equal(proposeDef["agentInvocable"], true);
  assert.equal(proposeDef["personalAiCallable"], true);
  assert.equal(proposeDef["riskTier"], "internal_write");

  const rejectDef = byName.get("studio.learning.reject")!;
  assert.equal(rejectDef["mutation"], true);
  assert.equal(rejectDef["agentInvocable"], false);
  assert.equal(rejectDef["personalAiCallable"], false);

  const promoteDef = byName.get("studio.learning.promote")!;
  assert.equal(promoteDef["mutation"], true);
  assert.equal(promoteDef["agentInvocable"], true);
  assert.equal(promoteDef["personalAiCallable"], false);
  assert.equal(promoteDef["alwaysRequireAgentApproval"], true);
  assert.equal(promoteDef["riskTier"], "external_effect");
  assert.equal(typeof promoteDef["approvalSummary"], "function");
});

test(
  "campaigns, UTM link builder (active capture form enforcement + draft sync + landing allowlist), and cross-org isolation",
  skipWithoutDatabase(),
  async () => {
    const memory = createMemoryTestHarness();
    const capture = createCaptureTestHarness();
    const studioNoBaseUrl = createStudioServerPlugin({
      publicBaseUrl: undefined,
    });
    const studio = createStudioServerPlugin({
      rolePermissions: STUDIO_ROLE_PERMISSIONS,
      publicBaseUrl: "https://growth.example.test",
    });

    // Sub-test A: fail closed when publicBaseUrl is unset
    {
      const { platform, organizationId, close } =
        await withMigrationAdvisoryLock(process.env["DATABASE_URL"]!, () =>
          createTestPlatform({
            plugins: [workspacePlugin, memory.plugin, capture.plugin, studioNoBaseUrl],
            enableApps: ["memory", "capture", "studio"],
          }),
        );
      try {
        const owner = await createMember(platform, organizationId, "owner", {
          rolePermissions: STUDIO_ROLE_PERMISSIONS,
        });
        capture.seedForm(organizationId, "waitlist", "active");
        await expectActionError(
          call(platform, owner.principal)("studio.utmLink.create", {
            label: "No base URL",
            destinationType: "capture_form",
            captureFormSlug: "waitlist",
            utmSource: "x",
            utmMedium: "social",
            utmCampaign: "launch",
          }),
          "INVALID_INPUT",
          /OWNEVERYTHING_PUBLIC_URL/,
        );
      } finally {
        await close();
      }
    }

    // Sub-test B: full campaign & UTM lifecycle
    const { platform, organizationId, close } = await withMigrationAdvisoryLock(
      process.env["DATABASE_URL"]!,
      () =>
        createTestPlatform({
          plugins: [workspacePlugin, memory.plugin, capture.plugin, studio],
          enableApps: ["memory", "capture", "studio"],
        }),
    );

    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions: STUDIO_ROLE_PERMISSIONS,
      });
      const viewer = await createMember(platform, organizationId, "viewer", {
        rolePermissions: STUDIO_ROLE_PERMISSIONS,
      });
      const asOwner = call(platform, owner.principal);
      const asViewer = call(platform, viewer.principal);

      // Viewer cannot create campaign
      await expectActionError(
        asViewer("studio.campaign.create", { name: "Blocked" }),
        "FORBIDDEN",
      );

      // Invalid date range rejected
      await expectActionError(
        asOwner("studio.campaign.create", {
          name: "Bad Dates",
          startDate: "2026-12-20T00:00:00Z",
          endDate: "2026-12-10T00:00:00Z",
        }),
        "INVALID_INPUT",
      );

      const campaign = StudioCampaignRecord.parse(
        await asOwner("studio.campaign.create", {
          name: "Q4 Product Drop",
          goal: "Drive waitlist signups",
          defaultUtmCampaign: "q4-drop",
          status: "active",
        }),
      );
      assert.equal(campaign.version, 1);

      // Stale expectedVersion fails with CONFLICT
      await expectActionError(
        asOwner("studio.campaign.update", {
          id: campaign.id,
          expectedVersion: 99,
          name: "Stale",
        }),
        "CONFLICT",
      );

      const updatedCamp = StudioCampaignRecord.parse(
        await asOwner("studio.campaign.update", {
          id: campaign.id,
          expectedVersion: 1,
          description: "Updated drop",
        }),
      );
      assert.equal(updatedCamp.version, 2);

      const campPage = ListStudioCampaignsResult.parse(
        await asViewer("studio.campaign.list", { status: "active", limit: 10 }),
      );
      assert.equal(campPage.rows.length, 1);

      // Seed active, paused, and archived capture forms
      const activeForm = capture.seedForm(organizationId, "early-access", "active");
      capture.seedForm(organizationId, "paused-form", "paused");
      capture.seedForm(organizationId, "archived-form", "archived");

      // Rejects paused & archived on create
      await expectActionError(
        asOwner("studio.utmLink.create", {
          label: "Paused target",
          destinationType: "capture_form",
          captureFormSlug: "paused-form",
          utmSource: "newsletter",
          utmMedium: "email",
          utmCampaign: "q4-drop",
        }),
        "CONFLICT",
      );
      await expectActionError(
        asOwner("studio.utmLink.create", {
          label: "Archived target",
          destinationType: "capture_form",
          captureFormSlug: "archived-form",
          utmSource: "newsletter",
          utmMedium: "email",
          utmCampaign: "q4-drop",
        }),
        "CONFLICT",
      );

      // Caller missing capture:read cannot create capture_form UTM link
      await expectActionError(
        call(platform, {
          organizationId,
          actor: owner.principal.actor,
          permissions: ["studio:read", "studio:write"],
        })("studio.utmLink.create", {
          label: "No capture perm",
          destinationType: "capture_form",
          captureFormSlug: "early-access",
          utmSource: "newsletter",
          utmMedium: "email",
          utmCampaign: "q4-drop",
        }),
        "FORBIDDEN",
      );

      // Create valid capture_form UTM link
      const utmLink = StudioUtmLinkRecord.parse(
        await asOwner("studio.utmLink.create", {
          campaignId: campaign.id,
          label: "Newsletter Early Access",
          destinationType: "capture_form",
          captureFormSlug: "early-access",
          utmSource: " newsletter ",
          utmMedium: "email  blast",
          utmCampaign: "q4 drop",
          utmTerm: "   ",
          utmContent: "hero cta",
        }),
      );
      assert.equal(utmLink.captureFormId, activeForm.id);
      assert.equal(utmLink.utmTerm, null);
      assert.equal(
        utmLink.builtUrl,
        "https://growth.example.test/p/f/early-access?utm_source=newsletter&utm_medium=email-blast&utm_campaign=q4-drop&utm_content=hero-cta",
      );

      // Attach UTM link to draft -> utmUrl synced
      const draft = StudioDraftRecord.parse(
        await asOwner("studio.draft.create", {
          campaignId: campaign.id,
          channel: "community",
          format: "post",
          title: "Community Drop",
          bodyText: "Join the waitlist.",
          utmLinkId: utmLink.id,
        }),
      );
      assert.equal(draft.channel, "community");
      assert.equal(draft.utmLinkId, utmLink.id);
      assert.equal(draft.utmUrl, utmLink.builtUrl);

      // Updating UTM link syncs denormalized studio_drafts.utmUrl atomically
      const updatedUtm = StudioUtmLinkRecord.parse(
        await asOwner("studio.utmLink.update", {
          id: utmLink.id,
          expectedVersion: 1,
          utmCampaign: "q4-launch-v2",
        }),
      );
      assert.equal(updatedUtm.version, 2);

      const draftAfterUtmUpdate = StudioDraftRecord.parse(
        await asOwner("studio.draft.get", { id: draft.id }),
      );
      assert.equal(draftAfterUtmUpdate.utmUrl, updatedUtm.builtUrl);

      // Pausing the underlying form rejects update on BOTH targeting paused-form AND updating existing link!
      capture.setFormStatus(activeForm.id, "paused");
      await expectActionError(
        asOwner("studio.utmLink.update", {
          id: utmLink.id,
          expectedVersion: 2,
          label: "Should fail because form paused",
        }),
        "CONFLICT",
      );
      capture.setFormStatus(activeForm.id, "archived");
      await expectActionError(
        asOwner("studio.utmLink.update", {
          id: utmLink.id,
          expectedVersion: 2,
          label: "Should fail because form archived",
        }),
        "CONFLICT",
      );

      // Deleting UTM link atomically clears studio_drafts.utmLinkId and utmUrl
      const deletedRes = (await asOwner("studio.utmLink.delete", {
        id: utmLink.id,
        expectedVersion: 2,
      })) as { id: string; deleted: boolean };
      assert.equal(deletedRes.deleted, true);

      const [draftRowAfterDelete] = await platform.db
        .select()
        .from(studioDrafts)
        .where(
          and(
            eq(studioDrafts.organizationId, organizationId),
            eq(studioDrafts.id, draft.id),
          ),
        );
      assert.equal(draftRowAfterDelete?.utmLinkId, null);
      assert.equal(draftRowAfterDelete?.utmUrl, null);

      // Landing URL SSRF & allowedLandingHosts enforcement via workspaceApps configJson
      await expectActionError(
        asOwner("studio.utmLink.create", {
          label: "HTTP blocked",
          destinationType: "landing_url",
          landingUrl: "http://example.com/landing",
          utmSource: "x",
          utmMedium: "social",
          utmCampaign: "test",
        }),
        "INVALID_INPUT",
      );
      await expectActionError(
        asOwner("studio.utmLink.create", {
          label: "Metadata IP blocked",
          destinationType: "landing_url",
          landingUrl: "https://169.254.169.254/latest",
          utmSource: "x",
          utmMedium: "social",
          utmCampaign: "test",
        }),
        "INVALID_INPUT",
      );

      await platform.db
        .insert(workspaceApps)
        .values({
          organizationId,
          appId: "studio",
          enabled: true,
          configJson: { allowedLandingHosts: "acme.example" },
        })
        .onConflictDoUpdate({
          target: [workspaceApps.organizationId, workspaceApps.appId],
          set: {
            enabled: true,
            configJson: { allowedLandingHosts: "acme.example" },
          },
        });

      await expectActionError(
        asOwner("studio.utmLink.create", {
          label: "Non-allowlisted host blocked",
          destinationType: "landing_url",
          landingUrl: "https://other.example/page",
          utmSource: "x",
          utmMedium: "social",
          utmCampaign: "test",
        }),
        "INVALID_INPUT",
      );

      const allowedLanding = StudioUtmLinkRecord.parse(
        await asOwner("studio.utmLink.create", {
          label: "Allowlisted subdomain",
          destinationType: "landing_url",
          landingUrl: "https://docs.acme.example/guide?UTM_SOURCE=stale&ref=1",
          utmSource: "reddit",
          utmMedium: "community",
          utmCampaign: "docs",
        }),
      );
      assert.equal(
        allowedLanding.builtUrl,
        "https://docs.acme.example/guide?ref=1&utm_source=reddit&utm_medium=community&utm_campaign=docs",
      );

      const utmList = ListStudioUtmLinksResult.parse(
        await asViewer("studio.utmLink.list", {
          destinationType: "landing_url",
        }),
      );
      assert.equal(utmList.rows.length, 1);

      // Cross-org isolation: another workspace cannot see campaign or UTM link
      const otherOrgId = randomUUID();
      await setWorkspaceAppEnabled(platform.db, otherOrgId, "capture", true);
      await setWorkspaceAppEnabled(platform.db, otherOrgId, "studio", true);
      const otherOwner = await createMember(platform, otherOrgId, "owner", {
        rolePermissions: STUDIO_ROLE_PERMISSIONS,
      });
      await expectActionError(
        call(platform, otherOwner.principal)("studio.campaign.get", {
          id: campaign.id,
        }),
        "NOT_FOUND",
      );
      await expectActionError(
        call(platform, otherOwner.principal)("studio.utmLink.get", {
          id: allowedLanding.id,
        }),
        "NOT_FOUND",
      );

      const outboxEvents = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, organizationId));
      assert.ok(outboxEvents.some((e) => e.type === "studio.campaign.changed"));
      assert.ok(outboxEvents.some((e) => e.type === "studio.utm_link.changed"));
    } finally {
      await close();
    }
  },
);

test(
  "memory grounding, editorial calendar filtering/TZ/concurrency, read-only export, and markExported",
  skipWithoutDatabase(),
  async () => {
    const memory = createMemoryTestHarness();
    const capture = createCaptureTestHarness();
    const studio = createStudioServerPlugin({
      rolePermissions: STUDIO_ROLE_PERMISSIONS,
    });

    const { platform, organizationId, close } = await withMigrationAdvisoryLock(
      process.env["DATABASE_URL"]!,
      () =>
        createTestPlatform({
          plugins: [workspacePlugin, memory.plugin, capture.plugin, studio],
          enableApps: ["memory", "capture", "studio"],
        }),
    );

    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions: STUDIO_ROLE_PERMISSIONS,
      });
      const viewer = await createMember(platform, organizationId, "viewer", {
        rolePermissions: STUDIO_ROLE_PERMISSIONS,
      });
      const asOwner = call(platform, owner.principal);
      const asViewer = call(platform, viewer.principal);

      const entry = memory.seedEntry(organizationId, {
        title: "Win-Loss Insight",
        body: "Buyers asked for clear setup timelines.",
        version: 3,
      });
      const briefForAgentA = memory.seedBrief(organizationId, {
        approved: true,
        agentId: "agent-a",
        title: "Agent A Brief",
      });
      const unapprovedBrief = memory.seedBrief(organizationId, {
        approved: false,
        agentId: "agent-a",
      });
      const otherOrgEntry = memory.seedEntry(randomUUID(), {
        title: "Secret Other Org Entry",
      });

      // Cross-org entry, unapproved brief, and unnamed agent brief fail cleanly
      await expectActionError(
        asOwner("studio.draft.create", {
          channel: "linkedin",
          title: "Bad entry ref",
          memoryRefs: [{ kind: "entry", id: otherOrgEntry.id }],
        }),
        "NOT_FOUND",
      );
      await expectActionError(
        asOwner("studio.draft.create", {
          channel: "linkedin",
          title: "Unapproved brief ref",
          memoryRefs: [{ kind: "brief", id: unapprovedBrief.id }],
        }),
        "NOT_FOUND",
      );
      await expectActionError(
        call(
          platform,
          agentPrincipal(
            organizationId,
            ["studio:read", "studio:write", "memory:read"],
            "agent-b",
          ),
        )("studio.draft.create", {
          channel: "linkedin",
          title: "Agent B cannot read Agent A brief",
          memoryRefs: [{ kind: "brief", id: briefForAgentA.id }],
        }),
        "NOT_FOUND",
      );

      // Missing memory:read fails with FORBIDDEN
      await expectActionError(
        call(platform, {
          organizationId,
          actor: owner.principal.actor,
          permissions: ["studio:read", "studio:write"],
        })("studio.draft.create", {
          channel: "linkedin",
          title: "No memory:read",
          memoryRefs: [{ kind: "entry", id: entry.id }],
        }),
        "FORBIDDEN",
      );

      // Invalid timezone and scheduled without timestamp fail
      await expectActionError(
        asOwner("studio.draft.create", {
          channel: "x",
          title: "Bad TZ",
          timeZone: "Mars/Olympus",
        }),
        "INVALID_INPUT",
      );
      await assert.rejects(
        () =>
          asOwner("studio.draft.create", {
            channel: "x",
            title: "No date",
            status: "scheduled",
          }),
        (err: unknown) =>
          err instanceof z.ZodError &&
          err.issues.some((i) =>
            i.message.includes("scheduledFor is required"),
          ),
      );

      // Grounding with deduplicated memoryRefs succeeds
      const scheduledA = StudioDraftRecord.parse(
        await asOwner("studio.draft.create", {
          channel: "x",
          format: "thread",
          title: "X Thread Launch",
          bodyJson: {
            hook: "What we learned in Q4:",
            sections: ["Point 1: Ground posts in memory.", "Point 2: Track links."],
            cta: "Read more:",
            hashtags: ["growth"],
          },
          memoryRefs: [
            { kind: "entry", id: entry.id },
            { kind: "entry", id: entry.id },
            { kind: "brief", id: briefForAgentA.id },
          ],
          scheduledFor: "2026-12-20T14:00:00Z",
          timeZone: "America/New_York",
          status: "scheduled",
        }),
      );
      assert.equal(scheduledA.memoryRefs.length, 2);
      assert.equal(scheduledA.memoryRefs[0]?.title, "Win-Loss Insight");
      assert.equal(scheduledA.memoryRefs[0]?.version, 3);
      assert.equal(scheduledA.memoryRefs[1]?.title, "Agent A Brief");
      assert.equal(scheduledA.memoryRefs[1]?.excerpt, "");

      // Unauthorized agent (agent-b) sees entry unredacted but Agent A's brief redacted across get/list/calendar/export
      const asAgentB = call(
        platform,
        agentPrincipal(
          organizationId,
          ["studio:read", "studio:write", "memory:read"],
          "agent-b",
        ),
      );
      const agentBGet = StudioDraftRecord.parse(
        await asAgentB("studio.draft.get", { id: scheduledA.id }),
      );
      assert.equal(agentBGet.memoryRefs[0]?.title, "Win-Loss Insight");
      assert.equal(agentBGet.memoryRefs[1]?.title, "Restricted memory reference");
      assert.equal(agentBGet.memoryRefs[1]?.excerpt, "");

      const agentBList = ListStudioDraftsResult.parse(
        await asAgentB("studio.draft.list", { channel: "x" }),
      );
      assert.equal(
        agentBList.rows[0]?.memoryRefs[1]?.title,
        "Restricted memory reference",
      );
      assert.equal(agentBList.rows[0]?.memoryRefs[1]?.excerpt, "");

      const agentBCalendar = ListStudioCalendarResult.parse(
        await asAgentB("studio.calendar.list", {
          startAt: "2026-12-01T00:00:00Z",
          endAt: "2026-12-31T23:59:59Z",
        }),
      );
      const calDraftB = agentBCalendar.scheduled.find(
        (d) => d.id === scheduledA.id,
      )!;
      assert.equal(
        calDraftB.memoryRefs[1]?.title,
        "Restricted memory reference",
      );
      assert.equal(calDraftB.memoryRefs[1]?.excerpt, "");

      for (const fmt of ["markdown", "json"] as const) {
        const expB = ExportStudioDraftResult.parse(
          await asAgentB("studio.draft.export", {
            id: scheduledA.id,
            format: fmt,
          }),
        );
        assert.equal(expB.content.includes("Agent A Brief"), false);
        assert.equal(
          expB.content.includes("Buyers want deterministic attribution"),
          false,
        );
        assert.ok(expB.content.includes("Restricted memory reference"));
      }

      // Principal with studio:read but WITHOUT memory:read sees ALL memoryRefs redacted
      const asStudioOnly = call(platform, {
        organizationId,
        actor: viewer.principal.actor,
        permissions: ["studio:read"],
      });
      const studioOnlyGet = StudioDraftRecord.parse(
        await asStudioOnly("studio.draft.get", { id: scheduledA.id }),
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
        const expOnly = ExportStudioDraftResult.parse(
          await asStudioOnly("studio.draft.export", {
            id: scheduledA.id,
            format: fmt,
          }),
        );
        assert.equal(expOnly.content.includes("Win-Loss Insight"), false);
        assert.equal(
          expOnly.content.includes("clear setup timelines"),
          false,
        );
        assert.equal(expOnly.content.includes("Agent A Brief"), false);
      }

      const scheduledEarlier = StudioDraftRecord.parse(
        await asOwner("studio.draft.create", {
          channel: "linkedin",
          format: "post",
          title: "Earlier LinkedIn Post",
          bodyText: "Post body",
          scheduledFor: "2026-12-18T10:00:00Z",
          timeZone: "UTC",
          status: "scheduled",
        }),
      );
      const unscheduledDraft = StudioDraftRecord.parse(
        await asOwner("studio.draft.create", {
          channel: "newsletter",
          format: "newsletter_excerpt",
          title: "Backlog Idea",
          status: "idea",
        }),
      );
      await expectActionError(
        asOwner("studio.draft.update", {
          id: unscheduledDraft.id,
          expectedVersion: unscheduledDraft.version,
          status: "scheduled",
        }),
        "INVALID_INPUT",
      );
      const archivedScheduled = StudioDraftRecord.parse(
        await asOwner("studio.draft.create", {
          channel: "blog",
          format: "article",
          title: "Archived Post",
          scheduledFor: "2026-12-19T10:00:00Z",
          status: "archived",
        }),
      );

      // Calendar range > 93 days rejected
      await expectActionError(
        asViewer("studio.calendar.list", {
          startAt: "2026-01-01T00:00:00Z",
          endAt: "2026-06-01T00:00:00Z",
        }),
        "INVALID_INPUT",
      );

      // Calendar returns sorted scheduled drafts (excluding archived) + unscheduled backlog
      const calendar = ListStudioCalendarResult.parse(
        await asViewer("studio.calendar.list", {
          startAt: "2026-12-01T00:00:00Z",
          endAt: "2026-12-31T23:59:59Z",
          includeUnscheduled: true,
        }),
      );
      assert.deepEqual(
        calendar.scheduled.map((d) => d.id),
        [scheduledEarlier.id, scheduledA.id],
      );
      assert.ok(calendar.unscheduled.some((d) => d.id === unscheduledDraft.id));
      assert.equal(
        calendar.scheduled.some((d) => d.id === archivedScheduled.id),
        false,
      );

      // Channel filter on draft list
      const xOnly = ListStudioDraftsResult.parse(
        await asViewer("studio.draft.list", { channel: "x" }),
      );
      assert.deepEqual(
        xOnly.rows.map((d) => d.id),
        [scheduledA.id],
      );

      // Optimistic concurrency conflict on draft update
      await expectActionError(
        asOwner("studio.draft.update", {
          id: scheduledA.id,
          expectedVersion: 99,
          title: "Stale edit",
        }),
        "CONFLICT",
      );

      // Read-only export works as viewer without idempotencyKey and does NOT mutate DB
      const outboxBeforeExport = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, organizationId));

      const exported = ExportStudioDraftResult.parse(
        await platform.runtime.execute(
          "studio.draft.export",
          { id: scheduledA.id, format: "channel_text" },
          viewer.principal,
        ),
      );
      assert.equal(exported.filename, "x-thread-launch.x.txt");
      assert.ok(Array.isArray(exported.threadParts));
      assert.ok(exported.threadParts!.every((p) => p.length <= 280));
      assert.equal(exported.status, "scheduled");
      assert.equal(exported.version, 1);

      const outboxAfterExport = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, organizationId));
      assert.equal(outboxAfterExport.length, outboxBeforeExport.length);

      // Viewer cannot markExported
      await expectActionError(
        asViewer("studio.draft.markExported", {
          id: scheduledA.id,
          expectedVersion: 1,
        }),
        "FORBIDDEN",
      );

      // Archived draft cannot be markExported
      await expectActionError(
        asOwner("studio.draft.markExported", {
          id: archivedScheduled.id,
          expectedVersion: 1,
        }),
        "CONFLICT",
      );

      // markExported transitions status -> exported and increments version
      const marked = StudioDraftRecord.parse(
        await asOwner("studio.draft.markExported", {
          id: scheduledA.id,
          expectedVersion: 1,
        }),
      );
      assert.equal(marked.status, "exported");
      assert.equal(marked.version, 2);
      assert.ok(marked.exportedAt);

      const outboxAfterMark = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, organizationId));
      assert.ok(
        outboxAfterMark.some((e) => e.type === "studio.draft.exported"),
      );

      // Revoking the brief causes studio.draft.get to redact the revoked brief snapshot even for owner
      memory.revokeBrief(briefForAgentA.id);
      const afterRevoke = StudioDraftRecord.parse(
        await asOwner("studio.draft.get", { id: scheduledA.id }),
      );
      assert.equal(afterRevoke.memoryRefs[0]?.title, "Win-Loss Insight");
      assert.equal(
        afterRevoke.memoryRefs[1]?.title,
        "Restricted memory reference",
      );
      assert.equal(afterRevoke.memoryRefs[1]?.excerpt, "");
    } finally {
      await close();
    }
  },
);

test(
  "deliberate human promotion gate: agent propose stays proposed, promote requires memory:write pre-approval, intercepts into workspace_approvals, and promotes on human approval",
  skipWithoutDatabase(),
  async () => {
    const memory = createMemoryTestHarness();
    const capture = createCaptureTestHarness();
    const studio = createStudioServerPlugin({
      rolePermissions: STUDIO_ROLE_PERMISSIONS,
    });

    const { platform, organizationId, close } = await withMigrationAdvisoryLock(
      process.env["DATABASE_URL"]!,
      () =>
        createTestPlatform({
          plugins: [workspacePlugin, memory.plugin, capture.plugin, studio],
          enableApps: ["memory", "capture", "studio"],
        }),
    );

    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions: STUDIO_ROLE_PERMISSIONS,
      });
      const viewer = await createMember(platform, organizationId, "viewer", {
        rolePermissions: STUDIO_ROLE_PERMISSIONS,
      });
      const asOwner = call(platform, owner.principal);

      const draft = StudioDraftRecord.parse(
        await asOwner("studio.draft.create", {
          channel: "linkedin",
          title: "Pricing Clarity Draft",
          bodyText: "Customers want transparent pricing.",
        }),
      );

      // Agent with studio:write proposes a learning -> creates proposed row ONLY (0 memory entries)
      const writerAgent = agentPrincipal(
        organizationId,
        ["studio:read", "studio:write"],
        "agent-writer",
      );
      const proposal = StudioLearningPromotionRecord.parse(
        await call(platform, writerAgent)("studio.learning.propose", {
          draftId: draft.id,
          kind: "learning",
          title: "Transparent pricing increases replies",
          body: "Including concrete pricing bands lifted reply rate by 22%.",
          scopeKind: "workspace",
          tags: ["Pricing", "Messaging", "pricing"],
          changeNote: "Observed across Q4 outreach",
        }),
      );
      assert.equal(proposal.status, "proposed");
      assert.equal(proposal.proposedByKind, "agent");
      assert.equal(proposal.proposedById, "agent-writer");
      assert.deepEqual(proposal.tags, ["pricing", "messaging"]);
      assert.equal(proposal.memoryEntryId, null);
      assert.equal(memory.entriesForOrg(organizationId).length, 0);

      // Agent missing memory:write fails fast in authorize BEFORE creating workspace_approvals
      const agentNoMemWrite = agentPrincipal(
        organizationId,
        ["studio:read", "studio:write", "studio:promote"],
        "agent-no-mem-write",
        undefined,
        {
          autonomyPolicy: {
            read: "auto",
            internal_write: "auto",
            external_effect: "auto",
            admin: "deny",
            actionOverrides: {},
          },
        },
      );
      await expectActionError(
        call(platform, agentNoMemWrite)("studio.learning.promote", {
          promotionId: proposal.id,
          expectedVersion: 1,
        }),
        "FORBIDDEN",
        /memory:write/,
      );
      const approvalsAfterMissingMemWrite = await platform.db
        .select()
        .from(coreSchema.workspaceApprovals)
        .where(eq(coreSchema.workspaceApprovals.organizationId, organizationId));
      assert.equal(approvalsAfterMissingMemWrite.length, 0);

      // Invalid workspace scopeId fails fast BEFORE creating workspace_approvals
      const agentFullAuto = agentPrincipal(
        organizationId,
        ["studio:read", "studio:write", "studio:promote", "memory:write"],
        "agent-promoter",
        undefined,
        {
          autonomyPolicy: {
            read: "auto",
            internal_write: "auto",
            external_effect: "auto",
            admin: "deny",
            actionOverrides: { "studio.learning.promote": "auto" },
          },
        },
      );
      await assert.rejects(() =>
        call(platform, agentFullAuto)("studio.learning.promote", {
          promotionId: proposal.id,
          expectedVersion: 1,
          scopeKind: "workspace",
          scopeId: "illegal-id",
        }),
      );
      const approvalsAfterInvalidInput = await platform.db
        .select()
        .from(coreSchema.workspaceApprovals)
        .where(eq(coreSchema.workspaceApprovals.organizationId, organizationId));
      assert.equal(approvalsAfterInvalidInput.length, 0);

      // Personal AI and service actors cannot call studio.learning.promote
      await expectActionError(
        call(platform, {
          organizationId,
          actor: {
            kind: "user",
            id: owner.userId,
            personalAi: {
              tokenId: "tok-1",
              name: "Personal AI",
              authMethod: "token" as const,
            },
          },
          permissions: STUDIO_ROLE_PERMISSIONS.owner,
        })("studio.learning.promote", {
          promotionId: proposal.id,
          expectedVersion: 1,
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        call(
          platform,
          servicePrincipal(organizationId, [
            "studio:promote",
            "memory:write",
          ]),
        )("studio.learning.promote", {
          promotionId: proposal.id,
          expectedVersion: 1,
        }),
        "FORBIDDEN",
      );

      // Direct actions.invoke bypass by an agent without approvedBy fails in handler
      await expectActionError(
        platform.db.transaction((tx) =>
          platform.actions.invoke(
            "studio.learning.promote",
            { promotionId: proposal.id, expectedVersion: 1 },
            {
              organizationId,
              actor: agentFullAuto.actor,
              permissions: agentFullAuto.permissions,
              tx,
            },
          ),
        ),
        "FORBIDDEN",
      );

      // Agent with even external_effect:"auto" and actionOverride:"auto" is STILL intercepted into workspace_approvals
      const intercepted = (await call(platform, agentFullAuto)(
        "studio.learning.promote",
        {
          promotionId: proposal.id,
          expectedVersion: 1,
        },
      )) as { status: string; approvalId: string };
      assert.equal(intercepted.status, "pending_approval");
      assert.equal(memory.entriesForOrg(organizationId).length, 0);

      // Human reviewer reads workspace.approval.get -> sees dynamic approvalSummary
      const approval = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", { id: intercepted.approvalId }),
      );
      assert.equal(approval.reviewIndividually, true);
      assert.equal(approval.summary?.record?.module, "studio");
      assert.equal(approval.summary?.record?.type, "learning");
      assert.equal(approval.summary?.record?.id, proposal.id);
      assert.equal(approval.summary?.warning, null);
      assert.ok(
        approval.summary?.excerpt?.includes("lifted reply rate by 22%"),
      );

      // Human approves -> promotes into memory_entries with sourceKind: "agent" & records receiptKey
      const approved = WorkspaceApproval.parse(
        await asOwner("workspace.approval.approve", {
          id: intercepted.approvalId,
          expectedVersion: 1,
          note: "Verified in Q4 metrics",
        }),
      );
      assert.equal(approved.status, "approved");

      const memEntries = memory.entriesForOrg(organizationId);
      assert.equal(memEntries.length, 1);
      assert.equal(memEntries[0]?.sourceKind, "agent");
      assert.equal(memEntries[0]?.sourceRef, `studio:draft:${draft.id}`);
      assert.equal(memEntries[0]?.title, proposal.title);

      const promotedRecord = StudioLearningPromotionRecord.parse(
        await asOwner("studio.learning.get", { id: proposal.id }),
      );
      assert.equal(promotedRecord.status, "promoted");
      assert.equal(promotedRecord.memoryEntryId, memEntries[0]?.id);
      assert.equal(promotedRecord.promotedBy, owner.userId);
      assert.equal(
        promotedRecord.receiptKey,
        `approval:${intercepted.approvalId}`,
      );
      assert.equal(promotedRecord.version, 2);

      // Reject workflow: agent cannot reject; viewer cannot reject; human owner rejects cleanly without memory write
      const secondProposal = StudioLearningPromotionRecord.parse(
        await call(platform, writerAgent)("studio.learning.propose", {
          title: "Unverified claim",
          body: "Needs more evidence.",
        }),
      );
      await expectActionError(
        call(platform, agentFullAuto)("studio.learning.reject", {
          id: secondProposal.id,
          expectedVersion: 1,
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        call(platform, viewer.principal)("studio.learning.reject", {
          id: secondProposal.id,
          expectedVersion: 1,
        }),
        "FORBIDDEN",
      );

      const rejected = StudioLearningPromotionRecord.parse(
        await asOwner("studio.learning.reject", {
          id: secondProposal.id,
          expectedVersion: 1,
          note: "Insufficient sample size",
        }),
      );
      assert.equal(rejected.status, "rejected");
      assert.equal(rejected.rejectedBy, owner.userId);
      assert.equal(rejected.rejectionNote, "Insufficient sample size");
      assert.equal(memory.entriesForOrg(organizationId).length, 1);

      // Promoting a rejected proposal fails with CONFLICT
      await expectActionError(
        asOwner("studio.learning.promote", {
          promotionId: secondProposal.id,
          expectedVersion: 2,
        }),
        "CONFLICT",
      );

      // Approval summary warns if a proposal changed/was rejected after agent queued it
      const thirdProposal = StudioLearningPromotionRecord.parse(
        await call(platform, writerAgent)("studio.learning.propose", {
          title: "Stale approval test",
          body: "Original proposal body.",
        }),
      );
      const staleQueued = (await call(platform, agentFullAuto)(
        "studio.learning.promote",
        { promotionId: thirdProposal.id, expectedVersion: 1 },
      )) as { status: string; approvalId: string };
      await asOwner("studio.learning.reject", {
        id: thirdProposal.id,
        expectedVersion: 1,
        note: "Rejected while pending",
      });
      const staleApproval = WorkspaceApproval.parse(
        await asOwner("workspace.approval.get", { id: staleQueued.approvalId }),
      );
      assert.match(staleApproval.summary?.warning ?? "", /already rejected/);
      await expectActionError(
        asOwner("workspace.approval.approve", {
          id: staleQueued.approvalId,
          expectedVersion: 1,
        }),
        "CONFLICT",
      );

      // Direct human promotion (no prior proposal) writes promoted row + memory entry
      const directPromoted = StudioLearningPromotionRecord.parse(
        await asOwner("studio.learning.promote", {
          kind: "playbook",
          title: "Direct Playbook Entry",
          body: "Always attach normalized UTM links to launch threads.",
          scopeKind: "workspace",
          tags: ["playbook"],
        }),
      );
      assert.equal(directPromoted.status, "promoted");
      assert.ok(directPromoted.memoryEntryId);
      const directMem = memory
        .entriesForOrg(organizationId)
        .find((e) => e.id === directPromoted.memoryEntryId);
      assert.equal(directMem?.sourceKind, "manual");
      assert.equal(
        directMem?.sourceRef,
        `studio:promotion:${directPromoted.id}`,
      );

      // List learnings filter
      const promotedList = ListStudioLearningsResult.parse(
        await asOwner("studio.learning.list", { status: "promoted" }),
      );
      assert.equal(promotedList.rows.length, 2);

      // Verify DB persistence in studio_learning_promotions
      const dbRows = await platform.db
        .select()
        .from(studioLearningPromotions)
        .where(eq(studioLearningPromotions.organizationId, organizationId));
      assert.equal(dbRows.length, 4);

      const outboxEvents = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, organizationId));
      assert.ok(
        outboxEvents.some((e) => e.type === "studio.learning.proposed"),
      );
      assert.ok(
        outboxEvents.some((e) => e.type === "studio.learning.promoted"),
      );
      assert.ok(
        outboxEvents.some((e) => e.type === "studio.learning.rejected"),
      );
    } finally {
      await close();
    }
  },
);
