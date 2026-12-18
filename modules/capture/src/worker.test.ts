import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  CaptureFormRecord,
  EmailDispatchPort,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  coreSchema,
  withMigrationAdvisoryLock,
  workspaceApps,
  type ServerPlugin,
} from "@owneverything/core";
import {
  call,
  createMember,
  createTestPlatform,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import { CAPTURE_DOI_WORKER_SERVICE } from "./index.ts";
import { createCapturePublicHandler } from "./public-handler.ts";
import { captureSubmissions, captureVerificationTokens } from "./schema.ts";
import { createCaptureServerPlugin } from "./server.ts";
import { hashDoiToken, signDoiToken, truncateToWholeSecond } from "./tokens.ts";

const TEST_SECRET = "capture-worker-test-secret-32-chars";
const TEST_BASE_URL = "https://public.example.test";

test(
  "DOI worker routes via EmailDispatchPort, enforces suppression & anti-bombing caps, reclaims stale leases into uncertain, and confirms scanner-safely",
  skipWithoutDatabase(),
  async () => {
    const sentEmails: Array<{
      to: string;
      senderAddress: string;
      fromName: string | null;
      subject: string;
      text: string;
      html?: string | undefined;
      idempotencyKey: string;
      confirmUrl: string;
    }> = [];
    const suppressedSet = new Set<string>(["suppressed@example.test"]);

    const mockDispatch: ServerPlugin = {
      manifest: {
        name: "test-email-dispatch",
        version: "1.0.0",
        apiVersion: `^${PLUGIN_API_VERSION}`,
        entities: [],
        permissions: [],
        publishes: [],
        subscribes: [],
        actions: [],
        provides: [EmailDispatchPort.key],
      },
      install({ ports }) {
        ports.provide("test-email-dispatch", EmailDispatchPort, {
          async checkSuppression(_db, input) {
            if (suppressedSet.has(input.email.toLowerCase())) {
              return {
                suppressed: true,
                scope: "marketing_all",
                reason: "opted_out",
              };
            }
            return { suppressed: false };
          },
          async dispatchTransactional(_db, input) {
            const match = input.text.match(/https:\/\/[^\s]+/);
            sentEmails.push({
              to: input.to,
              senderAddress: input.senderAddress,
              fromName: input.fromName ?? null,
              subject: input.subject,
              text: input.text,
              html: input.html,
              idempotencyKey: input.idempotencyKey,
              confirmUrl: match?.[0] ?? "",
            });
            return {
              status: "sent",
              providerMessageId: `msg-${sentEmails.length}`,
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
          plugins: [plugin, mockDispatch],
          enableApps: ["capture"],
        }),
    );

    try {
      const owner = await createMember(platform, organizationId, "owner");
      const asOwner = call(platform, owner.principal);

      await platform.db
        .update(workspaceApps)
        .set({
          configJson: {
            defaultConfirmationFrom: "confirm@example.test",
            defaultConfirmationFromName: "Acme Capture",
          },
          configuredAt: new Date(),
        })
        .where(
          and(
            eq(workspaceApps.organizationId, organizationId),
            eq(workspaceApps.appId, "capture"),
          ),
        );

      const form1 = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "newsletter",
          name: "Newsletter",
          doubleOptInRequired: true,
        }),
      );
      const form2 = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "waitlist",
          name: "Waitlist",
          doubleOptInRequired: true,
        }),
      );

      const loop = platform.workers
        .list()
        .find((w) => w.plugin === "capture" && w.id === "doi-dispatch")!;
      assert.ok(loop);
      assert.equal(
        await loop.nextWakeAt!({
          db: platform.db,
          organizationId,
          ports: platform.ports,
        }),
        null,
      );

      const handler = createCapturePublicHandler(
        platform.db,
        platform.runtime,
        {
          organizationId,
          tokenSecret: TEST_SECRET,
          publicBaseUrl: TEST_BASE_URL,
          ports: platform.ports,
          trustFlyIp: true,
        },
      );

      // 1. Suppressed email gets generic 202, records "suppressed" internally, sends 0 emails
      const supRes = await handler.handleForm(
        new Request("https://evil.example/p/f/newsletter", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.1",
          },
          body: JSON.stringify({ email: "suppressed@example.test" }),
        }),
        form1.slug,
      );
      assert.equal(supRes.status, 202);
      const supJson = (await supRes.json()) as {
        submissionId: string;
        status: string;
      };
      assert.equal(supJson.status, "pending_confirmation");
      const [supSub] = await platform.db
        .select()
        .from(captureSubmissions)
        .where(eq(captureSubmissions.id, supJson.submissionId));
      assert.equal(supSub?.status, "suppressed");
      assert.equal(sentEmails.length, 0);

      // 2. Normal DOI submission wakes worker, verifies whole-second truncation & confirmUrl prefix
      const leadRes = await handler.handleForm(
        new Request("https://spoofed.example/p/f/newsletter", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "spoofed.example",
            "x-forwarded-host": "spoofed.example",
            "fly-client-ip": "198.51.100.2",
          },
          body: JSON.stringify({
            email: "bob@example.test",
            displayName: "Bob",
            utmSource: "google",
          }),
        }),
        form1.slug,
      );
      assert.equal(leadRes.status, 202);
      const leadJson = (await leadRes.json()) as { submissionId: string };

      const pendingWake = await loop.nextWakeAt!({
        db: platform.db,
        organizationId,
        ports: platform.ports,
      });
      assert.ok(pendingWake instanceof Date);

      const worked = await loop.runOnce({
        db: platform.db,
        organizationId,
        ports: platform.ports,
        runtime: platform.runtime,
        signal: new AbortController().signal,
      });
      assert.equal(worked, true);
      assert.equal(sentEmails.length, 1);
      assert.equal(sentEmails[0]!.fromName, "Acme Capture");
      assert.ok(sentEmails[0]!.confirmUrl.startsWith(`${TEST_BASE_URL}/p/f/newsletter/confirm?token=`));
      assert.equal(
        await loop.nextWakeAt!({
          db: platform.db,
          organizationId,
          ports: platform.ports,
        }),
        null,
      );

      // Verify whole-second truncation matches tokenHash
      const parsedConfirmUrl = new URL(sentEmails[0]!.confirmUrl);
      const token = parsedConfirmUrl.searchParams.get("token")!;
      const [tokenRow] = await platform.db
        .select()
        .from(captureVerificationTokens)
        .where(eq(captureVerificationTokens.submissionId, leadJson.submissionId));
      assert.ok(tokenRow);
      const reconstructed = signDoiToken({
        tokenSecret: TEST_SECRET,
        organizationId,
        formSlug: form1.slug,
        tokenId: tokenRow.id,
        expiresUnix: Math.floor(tokenRow.expiresAt.getTime() / 1000),
      });
      assert.equal(reconstructed, token);
      assert.equal(hashDoiToken(reconstructed), tokenRow.tokenHash);
      assert.equal(tokenRow.expiresAt.getTime() % 1000, 0);

      // 3. Scanner prefetch GET /confirm is strictly non-mutating
      const prefetch = await handler.handleConfirm(
        new Request(sentEmails[0]!.confirmUrl, { method: "GET" }),
        form1.slug,
      );
      assert.equal(prefetch.status, 200);
      assert.match(await prefetch.text(), /<form method="POST"/);
      const [afterPrefetch] = await platform.db
        .select()
        .from(captureVerificationTokens)
        .where(eq(captureVerificationTokens.id, tokenRow.id));
      assert.equal(afterPrefetch?.status, "pending");

      // 4. POST /confirm consumes single-use token and emits capture.submission.confirmed
      const confirmed = await handler.handleConfirm(
        new Request(`${TEST_BASE_URL}/p/f/newsletter/confirm`, {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            "fly-client-ip": "198.51.100.2",
          },
          body: new URLSearchParams({ token }).toString(),
        }),
        form1.slug,
      );
      assert.equal(confirmed.status, 200);
      const [afterConfirm] = await platform.db
        .select()
        .from(captureSubmissions)
        .where(eq(captureSubmissions.id, leadJson.submissionId));
      assert.equal(afterConfirm?.status, "confirmed");

      const events = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, organizationId));
      assert.ok(events.some((e) => e.type === "capture.submission.confirmed"));

      // 5. Already-consumed token replays idempotently EVEN AFTER expiresAt <= now
      await platform.db
        .update(captureVerificationTokens)
        .set({ expiresAt: new Date(Date.now() - 60_000) })
        .where(eq(captureVerificationTokens.id, tokenRow.id));
      const replay = await handler.handleConfirm(
        new Request(`${TEST_BASE_URL}/p/f/newsletter/confirm`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.2",
          },
          body: JSON.stringify({ token }),
        }),
        form1.slug,
      );
      assert.equal(replay.status, 200);
      const replayJson = (await replay.json()) as { alreadyConfirmed: boolean };
      assert.equal(replayJson.alreadyConfirmed, true);

      // 6. Anti-bombing caps: form+addr max 2/24h, global addr max 3/24h
      // bob@example.test already used 1 on form1. Submit 2 more on form1 -> 2nd sends, 3rd rejected as rate_limited
      for (let i = 0; i < 2; i++) {
        await handler.handleForm(
          new Request("https://app.example.test/p/f/newsletter", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "fly-client-ip": `198.51.100.${10 + i}`,
            },
            body: JSON.stringify({ email: "bob@example.test" }),
          }),
          form1.slug,
        );
        await loop.runOnce({
          db: platform.db,
          organizationId,
          ports: platform.ports,
          runtime: platform.runtime,
          signal: new AbortController().signal,
        });
      }
      // Total sent to bob on form1 should be 2 (1 initial + 1 second; 3rd hit form+addr cap of 2)
      assert.equal(sentEmails.filter((e) => e.to === "bob@example.test").length, 2);

      // Submit on form2 twice: 1st succeeds (global addr count reaches 3), 2nd hits global addr cap of 3/24h
      for (let i = 0; i < 2; i++) {
        await handler.handleForm(
          new Request("https://app.example.test/p/f/waitlist", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "fly-client-ip": `198.51.100.${20 + i}`,
            },
            body: JSON.stringify({ email: "bob@example.test" }),
          }),
          form2.slug,
        );
        await loop.runOnce({
          db: platform.db,
          organizationId,
          ports: platform.ports,
          runtime: platform.runtime,
          signal: new AbortController().signal,
        });
      }
      assert.equal(sentEmails.filter((e) => e.to === "bob@example.test").length, 3);

      // 7. Expired "sending" lease is reclaimed into "uncertain" (never blind-retried)
      const staleSubId = randomUUID();
      const staleTokenId = randomUUID();
      const staleTime = new Date(Date.now() - 120_000);
      const { expiresAt: staleExp } = truncateToWholeSecond(Date.now() + 3600_000);
      await platform.db.insert(captureSubmissions).values({
        organizationId,
        id: staleSubId,
        formId: form1.id,
        formSlug: form1.slug,
        emailNormalized: "stale@example.test",
        rawPayload: {},
        ingestSnapshot: {
          formSlug: form1.slug,
          email: "stale@example.test",
          displayName: null,
          companyName: null,
          companyDomain: null,
          phone: null,
          title: null,
          noteText: null,
          targetListId: null,
          createDeal: false,
          dealStageKey: null,
          dealValueMinor: null,
          dealCurrency: null,
          createProjectTask: false,
          targetProjectId: null,
          firstTouch: null,
          lastTouch: null,
        },
        untrustedText: true,
        status: "pending_confirmation",
        crmSyncStatus: "not_ready",
        receivedAt: staleTime,
        version: 1,
      });
      await platform.db.insert(captureVerificationTokens).values({
        organizationId,
        id: staleTokenId,
        submissionId: staleSubId,
        formId: form1.id,
        emailNormalized: "stale@example.test",
        tokenHash: hashDoiToken(`v1.${staleTokenId}.1.${"a".repeat(64)}`),
        status: "pending",
        dispatchStatus: "sending",
        claimedAt: staleTime,
        leaseExpiresAt: staleTime,
        expiresAt: staleExp,
        createdAt: staleTime,
        updatedAt: staleTime,
      });

      const asWorker = call(
        platform,
        servicePrincipal(organizationId, ["capture:ingest"], CAPTURE_DOI_WORKER_SERVICE),
      );
      const claimRes = (await asWorker("capture.doi.claim", {})) as {
        claimed: unknown;
        reclaimedCount: number;
      };
      assert.equal(claimRes.reclaimedCount, 1);
      assert.equal(claimRes.claimed, null);

      const [reclaimed] = await platform.db
        .select()
        .from(captureVerificationTokens)
        .where(
          and(
            eq(captureVerificationTokens.organizationId, organizationId),
            eq(captureVerificationTokens.id, staleTokenId),
          ),
        );
      assert.equal(reclaimed?.dispatchStatus, "uncertain");
      assert.equal(reclaimed?.leaseExpiresAt, null);
    } finally {
      await close();
    }
  },
);

test(
  "capture:doi-dispatch nextWakeAt returns null when only expired pending tokens exist",
  skipWithoutDatabase(),
  async () => {
    const plugin = createCaptureServerPlugin({
      tokenSecret: TEST_SECRET,
      publicBaseUrl: TEST_BASE_URL,
    });
    const { platform, organizationId, close } = await withMigrationAdvisoryLock(
      process.env["DATABASE_URL"]!,
      () =>
        createTestPlatform({
          plugins: [plugin],
          enableApps: ["capture"],
        }),
    );

    try {
      const owner = await createMember(platform, organizationId, "owner");
      const asOwner = call(platform, owner.principal);
      const form = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "expired-wake-form",
          name: "Expired Wake Form",
          doubleOptInRequired: true,
        }),
      );

      const expiredSubId = randomUUID();
      const expiredTokenId = randomUUID();
      const past = new Date(Date.now() - 86_400_000 - 10_000);
      await platform.db.insert(captureSubmissions).values({
        organizationId,
        id: expiredSubId,
        formId: form.id,
        formSlug: form.slug,
        emailNormalized: "expired-pending@example.test",
        rawPayload: {},
        ingestSnapshot: {
          formSlug: form.slug,
          email: "expired-pending@example.test",
          displayName: null,
          companyName: null,
          companyDomain: null,
          phone: null,
          title: null,
          noteText: null,
          targetListId: null,
          createDeal: false,
          dealStageKey: null,
          dealValueMinor: null,
          dealCurrency: null,
          createProjectTask: false,
          targetProjectId: null,
          firstTouch: null,
          lastTouch: null,
        },
        untrustedText: true,
        status: "pending_confirmation",
        crmSyncStatus: "not_ready",
        receivedAt: past,
        version: 1,
      });
      await platform.db.insert(captureVerificationTokens).values({
        organizationId,
        id: expiredTokenId,
        submissionId: expiredSubId,
        formId: form.id,
        emailNormalized: "expired-pending@example.test",
        tokenHash: hashDoiToken(`v1.${expiredTokenId}.1.${"b".repeat(64)}`),
        status: "pending",
        dispatchStatus: "pending",
        expiresAt: past,
        createdAt: past,
        updatedAt: past,
      });

      const loop = platform.workers
        .list()
        .find((w) => w.plugin === "capture" && w.id === "doi-dispatch")!;
      assert.ok(loop);
      assert.equal(
        await loop.nextWakeAt!({
          db: platform.db,
          organizationId,
          ports: platform.ports,
        }),
        null,
        "expired pending tokens must not trigger idle wake loops",
      );

      // Paused/inactive form tokens must be rejected on claim and never dispatched
      const pausedForm = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "paused-claim-form",
          name: "Paused Claim Form",
          doubleOptInRequired: true,
        }),
      );
      const pausedSubId = randomUUID();
      const pausedTokenId = randomUUID();
      const futureExp = truncateToWholeSecond(Date.now() + 3600_000).expiresAt;
      const nowTime = new Date();
      await platform.db.insert(captureSubmissions).values({
        organizationId,
        id: pausedSubId,
        formId: pausedForm.id,
        formSlug: pausedForm.slug,
        emailNormalized: "paused-form@example.test",
        rawPayload: {},
        ingestSnapshot: {
          formSlug: pausedForm.slug,
          email: "paused-form@example.test",
          displayName: null,
          companyName: null,
          companyDomain: null,
          phone: null,
          title: null,
          noteText: null,
          targetListId: null,
          createDeal: false,
          dealStageKey: null,
          dealValueMinor: null,
          dealCurrency: null,
          createProjectTask: false,
          targetProjectId: null,
          firstTouch: null,
          lastTouch: null,
        },
        untrustedText: true,
        status: "pending_confirmation",
        crmSyncStatus: "not_ready",
        receivedAt: nowTime,
        version: 1,
      });
      await platform.db.insert(captureVerificationTokens).values({
        organizationId,
        id: pausedTokenId,
        submissionId: pausedSubId,
        formId: pausedForm.id,
        emailNormalized: "paused-form@example.test",
        tokenHash: hashDoiToken(`v1.${pausedTokenId}.1.${"c".repeat(64)}`),
        status: "pending",
        dispatchStatus: "pending",
        expiresAt: futureExp,
        createdAt: nowTime,
        updatedAt: nowTime,
      });
      await asOwner("capture.form.update", {
        id: pausedForm.id,
        expectedVersion: pausedForm.version,
        status: "paused",
      });
      const asWorker = call(
        platform,
        servicePrincipal(organizationId, ["capture:ingest"], CAPTURE_DOI_WORKER_SERVICE),
      );
      const claimInactive = (await asWorker("capture.doi.claim", {})) as {
        claimed: unknown;
      };
      assert.equal(claimInactive.claimed, null);
      const [rejectedInactive] = await platform.db
        .select()
        .from(captureVerificationTokens)
        .where(
          and(
            eq(captureVerificationTokens.organizationId, organizationId),
            eq(captureVerificationTokens.id, pausedTokenId),
          ),
        );
      assert.equal(rejectedInactive?.status, "revoked");
      assert.equal(rejectedInactive?.dispatchStatus, "rejected");
      assert.equal(rejectedInactive?.dispatchError, "form_inactive");
    } finally {
      await close();
    }
  },
);
