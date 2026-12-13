import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { and, eq } from "drizzle-orm";
import {
  Actor,
  CaptureAttributionPage,
  CaptureFormRecord,
  CaptureSubmissionRecord,
  CompanyRecord,
  ContactRecord,
  CrmList,
  DealRecord,
  EmailOutboundPort,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  agentCallableActionsForPrincipal,
  coreSchema,
  emailDispatches,
  personalAiCallableActionsForPrincipal,
  setWorkspaceAppEnabled,
  withMigrationAdvisoryLock,
  type ServerPlugin,
} from "@owneverything/core";
import { corePlugins } from "@owneverything/host/server";
import {
  captureAttributions,
  captureSubmissions,
} from "@owneverything/mod-capture/schema";
import { createCapturePublicHandler } from "@owneverything/mod-capture/public";
import { createCaptureServerPlugin } from "@owneverything/mod-capture/server";
import { serverPlugin as crm } from "@owneverything/mod-crm/server";
import {
  call,
  composePlatform,
  createMember,
  createTestPlatform,
  drainEvents,
  SERVICE_ONLY_PERMISSIONS,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { defaultPlugins, resolveCapturePublicBaseUrl, resolveCaptureTokenSecret } from "./platform.ts";
import { rolePermissions } from "./role-permissions.ts";

const execFileAsync = promisify(execFile);

test("apps/web rolePermissions, closed Actor union, and defaultPlugins zero publicCallable parity", async () => {
  assert.ok(rolePermissions.owner.includes("capture:read"));
  assert.ok(rolePermissions.owner.includes("capture:write"));
  assert.ok(rolePermissions.editor.includes("capture:read"));
  assert.ok(rolePermissions.editor.includes("capture:write"));
  assert.ok(rolePermissions.viewer.includes("capture:read"));
  assert.equal(rolePermissions.viewer.includes("capture:write"), false);

  for (const [role, perms] of Object.entries(rolePermissions)) {
    for (const svcPerm of ["capture:ingest", "capture:confirm"]) {
      assert.equal(
        perms.includes(svcPerm),
        false,
        `Human role ${role} must not receive ${svcPerm}`,
      );
      assert.ok(
        SERVICE_ONLY_PERMISSIONS.includes(svcPerm),
        `${svcPerm} must be listed in SERVICE_ONLY_PERMISSIONS`,
      );
    }
  }

  assert.equal(Actor.safeParse({ kind: "public", id: "anon" }).success, false);

  const composed = composePlatform(defaultPlugins);
  try {
    for (const desc of composed.actions.describe()) {
      assert.equal(
        "publicCallable" in (desc as unknown as Record<string, unknown>),
        false,
        `Action ${desc.name} must not expose publicCallable`,
      );
    }
  } finally {
    await composed.close();
  }
});

test(
  "apps/web handleCapturePublicForm and handleCapturePublicConfirm bind org and OWNEVERYTHING_PUBLIC_URL from server config",
  skipWithoutDatabase(),
  async () => {
    const orgId = randomUUID();
    const expectedBaseUrl = "https://bound.grow5.example.test";
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
          import assert from "node:assert/strict";
          import { randomUUID } from "node:crypto";
          import { setWorkspaceAppEnabled, withMigrationAdvisoryLock } from "@owneverything/core";
          import { configureServerHost, getWorkspace } from "@owneverything/host/server";
          import { serverHost } from "./src/server/workspace.ts";
          import { handleCapturePublicForm, handleCapturePublicConfirm } from "./src/server/capture.ts";

          configureServerHost(serverHost);
          const ws = getWorkspace();
          assert.ok(ws, "workspace should be configured");
          await withMigrationAdvisoryLock(process.env.DATABASE_URL, () => ws.platform.migrate());
          await setWorkspaceAppEnabled(ws.platform.db, ws.config.organizationId, "capture", true);

          await ws.platform.runtime.execute(
            "capture.form.create",
            {
              slug: "route-wire",
              name: "Route Wire Test",
              doubleOptInRequired: false,
            },
            {
              organizationId: ws.config.organizationId,
              actor: { kind: "service", id: "test-setup" },
              permissions: ["capture:write"],
            },
            randomUUID(),
          );

          const getRes = await handleCapturePublicForm(
            new Request("https://spoofed-host.example/p/f/route-wire", {
              headers: {
                host: "spoofed-host.example",
                "x-forwarded-host": "spoofed-host.example",
              },
            }),
            "route-wire",
          );
          assert.equal(getRes.status, 200);
          assert.equal(getRes.headers.get("x-frame-options"), "DENY");
          assert.equal(getRes.headers.get("referrer-policy"), "no-referrer");

          const postRes = await handleCapturePublicForm(
            new Request("https://spoofed-host.example/p/f/route-wire", {
              method: "POST",
              headers: {
                "content-type": "application/json",
                host: "spoofed-host.example",
              },
              body: JSON.stringify({
                email: "route-lead@example.test",
                organizationId: randomUUID(),
              }),
            }),
            "route-wire",
          );
          assert.equal(postRes.status, 200);
          const postJson = await postRes.json();

          const badConfirmGet = await handleCapturePublicConfirm(
            new Request("https://spoofed-host.example/p/f/route-wire/confirm?token=bad"),
            "route-wire",
          );
          assert.equal(badConfirmGet.status, 400);
          assert.equal(badConfirmGet.headers.get("referrer-policy"), "no-referrer");

          console.log(JSON.stringify({ orgId: ws.config.organizationId, submissionId: postJson.submissionId }));
          await ws.platform.close();
        `,
      ],
      {
        cwd: new URL("../..", import.meta.url),
        env: {
          ...process.env,
          OWNEVERYTHING_AUTH_MODE: "local",
          OWNEVERYTHING_ORGANIZATION_ID: orgId,
          OWNEVERYTHING_AUTH_SECRET: "grow5-route-wire-auth-secret-32-chars",
          OWNEVERYTHING_PUBLIC_URL: expectedBaseUrl,
          OWNEVERYTHING_EMBEDDED_WORKER: "0",
        },
      },
    );

    const parsed = JSON.parse(stdout.trim().split("\n").pop()!) as {
      orgId: string;
      submissionId: string;
    };
    assert.equal(parsed.orgId, orgId);
    assert.ok(parsed.submissionId);
  },
);

test(
  "Section 6 durable submission + outbox -> crm.lead.ingest: disabled CRM preserves submission, retryCrmSync avoids CONFLICT, trusted fields preserved, fallback company created, first/last-touch UTMs tracked",
  skipWithoutDatabase(),
  async () => {
    const tokenSecret = resolveCaptureTokenSecret({
      OWNEVERYTHING_AUTH_SECRET: "grow5-crm-e2e-auth-secret-32-chars",
    })!;
    const publicBaseUrl = resolveCapturePublicBaseUrl({
      OWNEVERYTHING_PUBLIC_URL: "https://capture.grow5.example.test/",
    })!;

    const sentUrls: string[] = [];
    const mockOutbound: ServerPlugin = {
      manifest: {
        name: "test-email-outbound",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [EmailOutboundPort.key],
      },
      install({ ports }) {
        ports.provide("test-email-outbound", EmailOutboundPort, {
          provider: "agentmail",
          async send({ message }) {
            const m = message.text.match(/https:\/\/[^\s]+/);
            if (m?.[0]) sentUrls.push(m[0]);
            return {
              status: "sent",
              providerMessageId: `msg-${sentUrls.length}`,
              internetMessageId: null,
              providerThreadId: null,
            };
          },
        });
      },
    };

    // Start with CRM DISABLED in workspace_apps
    const { platform, organizationId, close } = await withMigrationAdvisoryLock(
      process.env["DATABASE_URL"]!,
      () =>
        createTestPlatform({
          plugins: [
            ...corePlugins,
            crm,
            createCaptureServerPlugin({
              rolePermissions,
              tokenSecret,
              publicBaseUrl,
            }),
            mockOutbound,
          ],
          enableApps: ["capture"],
        }),
    );

    try {
      const owner = await createMember(platform, organizationId, "owner", {
        rolePermissions,
      });
      const asOwner = call(platform, owner.principal);

      // Verify MCP callable surfaces exclude all internal capture service actions
      const agentActions = agentCallableActionsForPrincipal(
        platform.actions,
        {
          organizationId,
          actor: { kind: "agent", id: "agent:grow5" },
          permissions: rolePermissions.owner,
        },
        ["crm", "capture"],
      );
      const personalAiActions = personalAiCallableActionsForPrincipal(
        platform.actions,
        {
          organizationId,
          actor: {
            kind: "user",
            id: owner.userId,
            personalAi: {
              tokenId: randomUUID(),
              name: "Personal AI",
              authMethod: "token",
            },
          },
          permissions: rolePermissions.owner,
        },
        ["crm", "capture"],
      );
      for (const actionName of [
        "capture.public.form.get",
        "capture.public.submit",
        "capture.public.confirm",
        "capture.doi.claim",
        "capture.doi.finish",
        "capture.submission.getForSync",
        "capture.submission.recordSync",
      ]) {
        assert.equal(agentActions.some((a) => a.name === actionName), false);
        assert.equal(personalAiActions.some((a) => a.name === actionName), false);
      }

      const directForm = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "waitlist-direct",
          name: "Waitlist Direct",
          doubleOptInRequired: false,
          createDeal: true,
          defaultDealValueMinor: 9900,
        }),
      );

      const handler = createCapturePublicHandler(
        platform.db,
        platform.runtime,
        {
          organizationId,
          tokenSecret,
          publicBaseUrl,
          ports: platform.ports,
          trustFlyIp: true,
        },
      );

      // 1. Submit while CRM is disabled -> raw submission + attribution preserved with skipped_crm_disabled
      const sub1Res = await handler.handleForm(
        new Request("https://spoof.example/p/f/waitlist-direct", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.1",
          },
          body: JSON.stringify({
            email: "trusted.grace@example.test",
            displayName: "Spoofed Grace",
            title: "Spoofed Title",
            phone: "+1 555 9999",
            utmSource: "newsletter",
            utmMedium: "email",
            utmCampaign: "q1-launch",
            landingPath: "/waitlist",
          }),
        }),
        directForm.slug,
      );
      assert.equal(sub1Res.status, 200);
      const sub1Json = (await sub1Res.json()) as { submissionId: string };

      await drainEvents(platform);

      const skippedSub = CaptureSubmissionRecord.parse(
        await asOwner("capture.submission.get", { id: sub1Json.submissionId }),
      );
      assert.equal(skippedSub.status, "received");
      assert.equal(skippedSub.crmSyncStatus, "skipped_crm_disabled");
      assert.equal(skippedSub.rawPayload["displayName"], "Spoofed Grace");

      const [attrBeforeEnable] = await platform.db
        .select()
        .from(captureAttributions)
        .where(eq(captureAttributions.submissionId, sub1Json.submissionId));
      assert.equal(attrBeforeEnable?.utmSource, "newsletter");
      assert.equal(attrBeforeEnable?.isFirstTouch, true);
      assert.equal(attrBeforeEnable?.isLastTouch, true);
      assert.equal(attrBeforeEnable?.crmContactId, null);

      // 2. Enable CRM, pre-create a trusted existing contact with companyId === null
      await setWorkspaceAppEnabled(platform.db, organizationId, "crm", true);
      await asOwner("workspace.app.configure", {
        appId: "capture",
        config: { defaultConfirmationFrom: "confirm@grow5.example.test" },
      });
      await asOwner("workspace.email.sender.register", {
        senderKey: "capture:default",
        module: "capture",
        fromAddress: "confirm@grow5.example.test",
        mailLane: "transactional",
        providerKind: "agentmail",
        transport: "email.outbound",
      });

      const trustedContact = ContactRecord.parse(
        await asOwner("crm.contact.create", {
          displayName: "Trusted Grace",
          email: "trusted.grace@example.test",
          companyId: null,
          title: "VP Engineering",
        }),
      );

      // 3. Call retryCrmSync -> syncs cleanly, creates fallback company for deal WITHOUT mutating existing contact.companyId or displayName/title
      const retried1 = CaptureSubmissionRecord.parse(
        await asOwner("capture.submission.retryCrmSync", {
          id: sub1Json.submissionId,
        }),
      );
      assert.equal(retried1.crmSyncStatus, "synced");
      assert.equal(retried1.crmContactId, trustedContact.id);
      assert.ok(retried1.crmCompanyId, "Fallback company must be created for deal");
      assert.ok(retried1.crmDealId);

      // Calling retryCrmSync a second time must NOT hit action_receipts CONFLICT
      const retried2 = CaptureSubmissionRecord.parse(
        await asOwner("capture.submission.retryCrmSync", {
          id: sub1Json.submissionId,
        }),
      );
      assert.equal(retried2.crmSyncStatus, "synced");
      assert.equal(retried2.crmContactId, trustedContact.id);
      assert.equal(retried2.crmDealId, retried1.crmDealId);

      // Trusted CRM contact fields and null companyId remain untouched
      const reloadedTrusted = ContactRecord.parse(
        await asOwner("crm.contact.get", { id: trustedContact.id }),
      );
      assert.equal(reloadedTrusted.displayName, "Trusted Grace");
      assert.equal(reloadedTrusted.title, "VP Engineering");
      assert.equal(reloadedTrusted.companyId, null);

      const fallbackCompany = CompanyRecord.parse(
        await asOwner("crm.company.get", { id: retried1.crmCompanyId! }),
      );
      assert.match(fallbackCompany.name, /^Lead: /);

      const createdDeal = DealRecord.parse(
        await asOwner("crm.deal.get", { id: retried1.crmDealId! }),
      );
      assert.equal(createdDeal.currency, "USD");
      assert.equal(createdDeal.valueMinor, 9900);
      assert.equal(createdDeal.source, "newsletter");

      // Attribution row backfilled with crmContactId
      const [attrAfterSync] = await platform.db
        .select()
        .from(captureAttributions)
        .where(eq(captureAttributions.submissionId, sub1Json.submissionId));
      assert.equal(attrAfterSync?.crmContactId, trustedContact.id);

      // 4. Second DOI submission for the same email (different case) on a second form with targetCrmListId
      const targetList = CrmList.parse(
        await asOwner("crm.list.create", {
          name: "Confirmed Leads",
          targetKind: "contact",
        }),
      );
      const doiForm = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "demo-doi",
          name: "Demo DOI",
          doubleOptInRequired: true,
          targetCrmListId: targetList.id,
          createDeal: false,
        }),
      );

      const sub2Res = await handler.handleForm(
        new Request("https://spoof.example/p/f/demo-doi", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.2",
          },
          body: JSON.stringify({
            email: "TRUSTED.GRACE@EXAMPLE.TEST",
            utmSource: "producthunt",
            utmMedium: "referral",
            utmCampaign: "launch-day",
            landingPath: "/demo",
          }),
        }),
        doiForm.slug,
      );
      assert.equal(sub2Res.status, 202);
      const sub2Json = (await sub2Res.json()) as { submissionId: string };

      const loop = platform.workers
        .list()
        .find((w) => w.plugin === "capture" && w.id === "doi-dispatch")!;
      await loop.runOnce({
        db: platform.db,
        organizationId,
        ports: platform.ports,
        runtime: platform.runtime,
        signal: new AbortController().signal,
      });
      assert.equal(sentUrls.length, 1);
      assert.ok(
        sentUrls[0]!.startsWith(`${publicBaseUrl}/p/f/demo-doi/confirm?token=`),
      );
      const token = new URL(sentUrls[0]!).searchParams.get("token")!;

      const confirmRes = await handler.handleConfirm(
        new Request(`${publicBaseUrl}/p/f/demo-doi/confirm`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.2",
          },
          body: JSON.stringify({ token }),
        }),
        doiForm.slug,
      );
      assert.equal(confirmRes.status, 200);

      await drainEvents(platform);

      const sub2Record = CaptureSubmissionRecord.parse(
        await asOwner("capture.submission.get", { id: sub2Json.submissionId }),
      );
      assert.equal(sub2Record.status, "confirmed");
      assert.equal(sub2Record.crmSyncStatus, "synced");
      assert.equal(sub2Record.crmContactId, trustedContact.id);
      assert.ok(sub2Record.crmListEntryId);

      // Verify first-touch preserved on sub1, last-touch updated to sub2
      const attrPage = CaptureAttributionPage.parse(
        await asOwner("capture.attribution.list", {
          crmContactId: trustedContact.id,
          limit: 10,
        }),
      );
      assert.equal(attrPage.rows.length, 2);
      const attr1 = attrPage.rows.find(
        (r) => r.submissionId === sub1Json.submissionId,
      )!;
      const attr2 = attrPage.rows.find(
        (r) => r.submissionId === sub2Json.submissionId,
      )!;
      assert.equal(attr1.isFirstTouch, true);
      assert.equal(attr1.isLastTouch, false);
      assert.equal(attr1.utmSource, "newsletter");
      assert.equal(attr2.isFirstTouch, false);
      assert.equal(attr2.isLastTouch, true);
      assert.equal(attr2.utmSource, "producthunt");

      const outboxEvents = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(
          and(
            eq(coreSchema.outbox.organizationId, organizationId),
            eq(coreSchema.outbox.type, "capture.submission.crm_synced"),
          ),
        );
      assert.ok(outboxEvents.length >= 2);

      // Verify workspacePlugin EmailDispatchPort routed DOI through GROW-1 chokepoint & email_dispatches
      const dispatches = await platform.db
        .select()
        .from(emailDispatches)
        .where(
          and(
            eq(emailDispatches.organizationId, organizationId),
            eq(emailDispatches.sourceModule, "capture"),
          ),
        );
      assert.equal(dispatches.length, 1);
      assert.equal(dispatches[0]?.status, "accepted");
      assert.equal(dispatches[0]?.mailLane, "transactional");
      assert.equal(dispatches[0]?.recipientNormalized, "trusted.grace@example.test");

      // Verify contact_suppressions (marketing_all) blocks capture DOI before sending via EmailOutboundPort
      await asOwner("workspace.suppression.add", {
        matchKind: "address",
        target: "suppressed.doi@example.test",
        scope: "marketing_all",
        reason: "unsubscribe",
      });
      const suppressedSubRes = await handler.handleForm(
        new Request("https://spoof.example/p/f/demo-doi", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.3",
          },
          body: JSON.stringify({
            email: "suppressed.doi@example.test",
          }),
        }),
        doiForm.slug,
      );
      assert.equal(suppressedSubRes.status, 202);
      const suppressedJson = (await suppressedSubRes.json()) as { submissionId: string };
      const countBeforeSuppressed = sentUrls.length;
      await loop.runOnce({
        db: platform.db,
        organizationId,
        ports: platform.ports,
        runtime: platform.runtime,
        signal: new AbortController().signal,
      });
      assert.equal(sentUrls.length, countBeforeSuppressed);
      const suppressedRecord = CaptureSubmissionRecord.parse(
        await asOwner("capture.submission.get", { id: suppressedJson.submissionId }),
      );
      assert.equal(suppressedRecord.status, "suppressed");

      // Verify send_barrier returns EmailDispatchStatus "deferred", keeps capture_verification_tokens
      // in "pending" without burning finish receipt conflicts or re-charging anti-bombing caps
      // across repeated barrier deferrals (DOI_FORM_ADDR_CAP_PER_24H = 2), and sends once cleared.
      const deferredSubRes = await handler.handleForm(
        new Request("https://spoof.example/p/f/demo-doi", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.4",
          },
          body: JSON.stringify({
            email: "deferred.doi@example.test",
          }),
        }),
        doiForm.slug,
      );
      assert.equal(deferredSubRes.status, 202);
      const deferredJson = (await deferredSubRes.json()) as { submissionId: string };
      const prevBarrierEnv = process.env["OWNEVERYTHING_SEND_BARRIER"];
      const prevBarrierTokenEnv = process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
      process.env["OWNEVERYTHING_SEND_BARRIER"] = "pending_reconciliation";
      delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
      try {
        const countBeforeBarrier = sentUrls.length;
        for (let attempt = 0; attempt < 3; attempt++) {
          const ranDuringBarrier = await loop.runOnce({
            db: platform.db,
            organizationId,
            ports: platform.ports,
            runtime: platform.runtime,
            signal: new AbortController().signal,
          });
          assert.equal(ranDuringBarrier, false);
          assert.equal(sentUrls.length, countBeforeBarrier);
        }
      } finally {
        if (prevBarrierEnv === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER"];
        else process.env["OWNEVERYTHING_SEND_BARRIER"] = prevBarrierEnv;
        if (prevBarrierTokenEnv === undefined) delete process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"];
        else process.env["OWNEVERYTHING_SEND_BARRIER_TOKEN"] = prevBarrierTokenEnv;
      }

      const countBeforeClearRun = sentUrls.length;
      const ranAfterBarrier = await loop.runOnce({
        db: platform.db,
        organizationId,
        ports: platform.ports,
        runtime: platform.runtime,
        signal: new AbortController().signal,
      });
      assert.equal(ranAfterBarrier, true);
      assert.equal(sentUrls.length, countBeforeClearRun + 1);
      const sentAfterDefer = CaptureSubmissionRecord.parse(
        await asOwner("capture.submission.get", { id: deferredJson.submissionId }),
      );
      assert.equal(sentAfterDefer.status, "pending_confirmation");
    } finally {
      await close();
    }
  },
);
