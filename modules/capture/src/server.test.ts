import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  CaptureAttributionPage,
  CaptureFormRecord,
  CaptureSubmissionRecord,
  CrmLeadIngestInput,
  CrmLeadIngestResult,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  coreSchema,
  setWorkspaceAppEnabled,
  withMigrationAdvisoryLock,
  type ServerPlugin,
} from "@owneverything/core";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  drainEvents,
  expectActionError,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { CAPTURE_PUBLIC_FORM_SERVICE } from "./index.ts";
import { captureAttributions, captureSubmissions } from "./schema.ts";
import { createCaptureServerPlugin } from "./server.ts";

const TEST_SECRET = "capture-server-test-secret-32-chars";
const TEST_BASE_URL = "https://capture.example.test";

test(
  "capture service action isolation, disabled-CRM persistence + retryCrmSync, and first/last-touch UTM attribution",
  skipWithoutDatabase(),
  async () => {
    const ingestedCalls: Array<{ externalSubmissionId: string; email: string }> =
      [];
    const fixedContactId = randomUUID();
    const fixedCompanyId = randomUUID();
    const fixedDealId = randomUUID();

    const mockCrmPlugin: ServerPlugin = {
      manifest: {
        name: "crm",
        version: "0.5.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [
          "customer:write",
          "person:write",
          "deal:write",
          "activity:write",
        ],
        publishes: [],
        subscribes: [],
        actions: ["crm.lead.ingest"],
      },
      install({ actions }) {
        actions.register("crm", {
          name: "crm.lead.ingest",
          description: "Mock CRM lead ingest",
          permission: "person:write",
          mutation: true,
          agentInvocable: false,
          personalAiCallable: false,
          input: CrmLeadIngestInput,
          output: CrmLeadIngestResult,
          handler: async (input) => {
            ingestedCalls.push({
              externalSubmissionId: input.externalSubmissionId,
              email: input.email,
            });
            return {
              contactId: fixedContactId,
              contactCreated: ingestedCalls.length === 1,
              companyId: fixedCompanyId,
              companyCreated: ingestedCalls.length === 1,
              dealId: input.createDeal ? fixedDealId : null,
              listEntryId: null,
              alreadyIngested: false,
            };
          },
        });
      },
    };

    const plugin = createCaptureServerPlugin({
      tokenSecret: TEST_SECRET,
      publicBaseUrl: TEST_BASE_URL,
    });
    const { platform, organizationId, close } = await withMigrationAdvisoryLock(
      process.env["DATABASE_URL"]!,
      () =>
        createTestPlatform({
          plugins: [plugin, mockCrmPlugin],
          enableApps: ["capture"],
        }),
    );

    try {
      const owner = await createMember(platform, organizationId, "owner");
      const asOwner = call(platform, owner.principal);

      // 1. Internal service actions reject non-service actors and are absent from MCP agent/Personal AI callable metadata
      const serviceOnlyActions = [
        "capture.public.form.get",
        "capture.public.submit",
        "capture.public.confirm",
        "capture.doi.claim",
        "capture.doi.finish",
        "capture.submission.getForSync",
        "capture.submission.recordSync",
      ];
      for (const actionName of serviceOnlyActions) {
        const desc = platform.actions
          .describe()
          .find((a) => a.name === actionName);
        assert.ok(desc, `Expected action ${actionName}`);
        assert.equal(desc.agentInvocable, false, `${actionName} agentInvocable`);
        assert.equal(
          desc.personalAiCallable,
          false,
          `${actionName} personalAiCallable`,
        );
      }

      await expectActionError(
        asOwner("capture.submission.getForSync", { submissionId: randomUUID() }),
        "FORBIDDEN",
      );
      await expectActionError(
        call(
          platform,
          agentPrincipal(organizationId, ["capture:ingest", "capture:write"]),
        )("capture.public.submit", {
          slug: "demo",
          email: "agent@example.test",
        }),
        "FORBIDDEN",
      );

      // Restricted service principal with allowedActions cannot call other actions
      await expectActionError(
        platform.runtime.execute(
          "capture.form.list",
          {},
          {
            organizationId,
            actor: { kind: "service", id: CAPTURE_PUBLIC_FORM_SERVICE },
            permissions: ["capture:read", "capture:ingest"],
            allowedActions: ["capture.public.submit"],
          },
        ),
        "FORBIDDEN",
        /Not among the actions this credential may call/,
      );

      // 2. Create form with CRM disabled -> submission persists with skipped_crm_disabled
      const form = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "enterprise",
          name: "Enterprise Lead",
          doubleOptInRequired: false,
          createDeal: true,
        }),
      );

      const submitPrincipal = {
        organizationId,
        actor: { kind: "service" as const, id: CAPTURE_PUBLIC_FORM_SERVICE },
        permissions: ["capture:ingest"],
        allowedActions: ["capture.public.submit"],
      };
      const firstSub = (await platform.runtime.execute(
        "capture.public.submit",
        {
          slug: form.slug,
          email: "lead@acme.example.test",
          displayName: "First Lead",
          utmSource: "newsletter",
          utmCampaign: "spring",
        },
        submitPrincipal,
        `submit-1-${randomUUID()}`,
      )) as { submissionId: string };

      await drainEvents(platform);

      const skippedSub = CaptureSubmissionRecord.parse(
        await asOwner("capture.submission.get", { id: firstSub.submissionId }),
      );
      assert.equal(skippedSub.crmSyncStatus, "skipped_crm_disabled");
      assert.equal(ingestedCalls.length, 0);

      // 3. Enable CRM and retry sync -> syncs cleanly without receipt CONFLICT, backfills attribution crmContactId, emits crm_synced
      await setWorkspaceAppEnabled(platform.db, organizationId, "crm", true);
      const retried = CaptureSubmissionRecord.parse(
        await asOwner("capture.submission.retryCrmSync", {
          id: firstSub.submissionId,
        }),
      );
      assert.equal(retried.crmSyncStatus, "synced");
      assert.equal(retried.crmContactId, fixedContactId);
      assert.equal(retried.crmDealId, fixedDealId);
      assert.equal(ingestedCalls.length, 1);

      const [attrAfterSync] = await platform.db
        .select()
        .from(captureAttributions)
        .where(eq(captureAttributions.submissionId, firstSub.submissionId));
      assert.equal(attrAfterSync?.crmContactId, fixedContactId);
      assert.equal(attrAfterSync?.isFirstTouch, true);
      assert.equal(attrAfterSync?.isLastTouch, true);

      const outboxEvents = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, organizationId));
      assert.ok(
        outboxEvents.some((e) => e.type === "capture.submission.crm_synced"),
      );

      // 4. Second submission from same email preserves first-touch on #1 and moves last-touch to #2
      const secondSub = (await platform.runtime.execute(
        "capture.public.submit",
        {
          slug: form.slug,
          email: "LEAD@ACME.EXAMPLE.TEST",
          utmSource: "linkedin",
          utmCampaign: "summer",
        },
        submitPrincipal,
        `submit-2-${randomUUID()}`,
      )) as { submissionId: string };

      await drainEvents(platform);

      const attrPage = CaptureAttributionPage.parse(
        await asOwner("capture.attribution.list", {
          email: "lead@acme.example.test",
          limit: 10,
        }),
      );
      assert.equal(attrPage.rows.length, 2);
      const firstAttr = attrPage.rows.find(
        (r) => r.submissionId === firstSub.submissionId,
      )!;
      const secondAttr = attrPage.rows.find(
        (r) => r.submissionId === secondSub.submissionId,
      )!;
      assert.equal(firstAttr.isFirstTouch, true);
      assert.equal(firstAttr.isLastTouch, false);
      assert.equal(secondAttr.isFirstTouch, false);
      assert.equal(secondAttr.isLastTouch, true);

      const [secondRow] = await platform.db
        .select()
        .from(captureSubmissions)
        .where(eq(captureSubmissions.id, secondSub.submissionId));
      assert.equal(secondRow?.crmSyncStatus, "synced");

      // Viewer and managed agent cannot create capture forms
      const viewer = await createMember(platform, organizationId, "viewer");
      await expectActionError(
        call(platform, viewer.principal)("capture.form.create", {
          slug: "viewer-form",
          name: "Viewer Form",
        }),
        "FORBIDDEN",
      );
      await expectActionError(
        call(platform, agentPrincipal(organizationId, ["capture:write"]))(
          "capture.form.create",
          {
            slug: "agent-form",
            name: "Agent Form",
          },
        ),
        "FORBIDDEN",
      );
    } finally {
      await close();
    }
  },
);
