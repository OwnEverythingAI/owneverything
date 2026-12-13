import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  CaptureFormRecord,
  EmailDispatchPort,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  resolveAppEncryptionKey,
  sealAppSecrets,
  setWorkspaceAppEnabled,
  withMigrationAdvisoryLock,
  workspaceApps,
  type ServerPlugin,
} from "@owneverything/core";
import {
  call,
  createMember,
  createTestPlatform,
  skipWithoutDatabase,
} from "@owneverything/testing";
import {
  createCapturePublicHandler,
  resolveTrustedClientIp,
} from "./public-handler.ts";
import { captureSubmissions, captureVerificationTokens } from "./schema.ts";
import { createCaptureServerPlugin } from "./server.ts";

const TEST_SECRET = "capture-test-token-secret-32-chars-min";
const TEST_BASE_URL = "https://app.example.test";

function mockDispatchPlugin(
  suppressedEmails: Set<string> = new Set(),
): ServerPlugin {
  return {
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
          if (suppressedEmails.has(input.email.toLowerCase())) {
            return {
              suppressed: true,
              scope: "marketing_all",
              reason: "unsubscribed",
            };
          }
          return { suppressed: false };
        },
        async dispatchTransactional(_db, input) {
          return {
            status: "sent",
            providerMessageId: `msg-${input.idempotencyKey}`,
          };
        },
      });
    },
  };
}

test(
  "public-handler enforces cross-workspace isolation, body caps, untrusted headers, honeypot, DOI fail-closed, Turnstile, redirects, and security headers",
  skipWithoutDatabase(),
  async () => {
    const prevAppKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] =
      randomBytes(32).toString("base64");

    const plugin = createCaptureServerPlugin({
      tokenSecret: TEST_SECRET,
      publicBaseUrl: TEST_BASE_URL,
    });
    const { platform, organizationId, close } = await withMigrationAdvisoryLock(
      process.env["DATABASE_URL"]!,
      () =>
        createTestPlatform({
          plugins: [plugin, mockDispatchPlugin()],
          enableApps: ["capture"],
        }),
    );

    try {
      const owner = await createMember(platform, organizationId, "owner");
      const asOwner = call(platform, owner.principal);

      const sealedTurnstile = sealAppSecrets(
        { turnstileSecretKey: "test-key-0" },
        resolveAppEncryptionKey(),
        organizationId,
        "capture",
        1,
      );
      await platform.db
        .update(workspaceApps)
        .set({
          configJson: {
            defaultConfirmationFrom: "noreply@example.test",
            allowedRedirectHosts: "booking.example.test",
            turnstileSiteKey: "site-key-123",
          },
          encryptedSecrets: sealedTurnstile,
          secretKeys: ["turnstileSecretKey"],
          configuredAt: new Date(),
        })
        .where(
          and(
            eq(workspaceApps.organizationId, organizationId),
            eq(workspaceApps.appId, "capture"),
          ),
        );

      const directForm = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "direct-lead",
          name: "Direct <Lead> Form",
          description: "Desc <script>alert(1)</script>",
          doubleOptInRequired: false,
          redirectUrl: "https://sub.booking.example.test/thanks",
          successMessage: "Thanks <img src=x onerror=alert(1)>",
          turnstileEnabled: false,
        }),
      );

      const doiForm = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "doi-lead",
          name: "DOI Form",
          doubleOptInRequired: true,
        }),
      );

      const turnstileForm = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "ts-lead",
          name: "Turnstile Form",
          doubleOptInRequired: false,
          turnstileEnabled: true,
        }),
      );

      const handler = createCapturePublicHandler(
        platform.db,
        platform.runtime,
        {
          organizationId,
          tokenSecret: TEST_SECRET,
          publicBaseUrl: TEST_BASE_URL,
          ports: platform.ports,
          turnstileFetcher: async (_url, init) => {
            const body = String(init?.body ?? "");
            const ok = body.includes("response=valid-ts-token");
            return Response.json({ success: ok });
          },
        },
      );

      // 1. GET form renders escaped HTML + strict CSP / X-Frame-Options / Referrer-Policy
      const getRes = await handler.handleForm(
        new Request("https://evil.example/p/f/direct-lead", {
          headers: { host: "evil.example", "x-forwarded-host": "evil.example" },
        }),
        directForm.slug,
      );
      assert.equal(getRes.status, 200);
      assert.equal(getRes.headers.get("cache-control"), "no-store");
      assert.equal(getRes.headers.get("x-frame-options"), "DENY");
      assert.equal(getRes.headers.get("referrer-policy"), "no-referrer");
      assert.match(
        getRes.headers.get("content-security-policy") ?? "",
        /script-src 'none'/,
      );
      assert.match(
        getRes.headers.get("content-security-policy") ?? "",
        /form-action 'self' https:\/\/sub\.booking\.example\.test/,
      );
      const html = await getRes.text();
      assert.ok(html.includes("&lt;Lead&gt;"));
      assert.ok(!html.includes("<script>alert(1)</script>"));

      // 2. Cross-workspace isolation returns 404
      const otherOrg = randomUUID();
      await setWorkspaceAppEnabled(platform.db, otherOrg, "capture", true);
      const otherHandler = createCapturePublicHandler(
        platform.db,
        platform.runtime,
        {
          organizationId: otherOrg,
          tokenSecret: TEST_SECRET,
          publicBaseUrl: TEST_BASE_URL,
          ports: platform.ports,
        },
      );
      const crossRes = await otherHandler.handleForm(
        new Request("https://app.example.test/p/f/direct-lead"),
        "direct-lead",
      );
      assert.equal(crossRes.status, 404);

      // 3. Body > 32 KiB rejected with 413; unsupported content-type rejected with 415
      const largeBody = JSON.stringify({
        email: "big@example.test",
        displayName: "x".repeat(33 * 1024),
      });
      const res413 = await handler.handleForm(
        new Request("https://app.example.test/p/f/direct-lead", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: largeBody,
        }),
        "direct-lead",
      );
      assert.equal(res413.status, 413);

      const res415 = await handler.handleForm(
        new Request("https://app.example.test/p/f/direct-lead", {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: "hello",
        }),
        "direct-lead",
      );
      assert.equal(res415.status, 415);

      // 4. GET /confirm with body rejected with 400
      const badConfirmGet = await handler.handleConfirm(
        new Request("https://app.example.test/p/f/doi-lead/confirm", {
          method: "GET",
          headers: { "content-length": "4" },
        }),
        "doi-lead",
      );
      assert.equal(badConfirmGet.status, 400);

      // 5. Honeypot returns status matching form doubleOptInRequired (200 direct, 202 DOI) with zero DB rows
      const hpRes = await handler.handleForm(
        new Request("https://app.example.test/p/f/direct-lead", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: "bot@example.test",
            _hp_website: "https://spam.example",
          }),
        }),
        "direct-lead",
      );
      assert.equal(hpRes.status, 200);
      const hpJson = (await hpRes.json()) as { status: string };
      assert.equal(hpJson.status, "received");

      const hpDoiRes = await handler.handleForm(
        new Request("https://app.example.test/p/f/doi-lead", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: "bot@example.test",
            _hp_website: "https://spam.example",
          }),
        }),
        "doi-lead",
      );
      assert.equal(hpDoiRes.status, 202);
      const hpDoiJson = (await hpDoiRes.json()) as { status: string };
      assert.equal(hpDoiJson.status, "pending_confirmation");
      const botRows = await platform.db
        .select()
        .from(captureSubmissions)
        .where(
          and(
            eq(captureSubmissions.organizationId, organizationId),
            eq(captureSubmissions.emailNormalized, "bot@example.test"),
          ),
        );
      assert.equal(botRows.length, 0);

      // 6. Fail-closed DOI prerequisites return 503 when missing
      const noDoiHandler = createCapturePublicHandler(
        platform.db,
        platform.runtime,
        {
          organizationId,
          tokenSecret: undefined,
          publicBaseUrl: undefined,
          ports: undefined,
        },
      );
      const res503 = await noDoiHandler.handleForm(
        new Request("https://app.example.test/p/f/doi-lead", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "doi-fail@example.test" }),
        }),
        doiForm.slug,
      );
      assert.equal(res503.status, 503);

      // 7. Spoofed organizationId / targetCrmListId / redirectUrl are ignored; valid allowlisted redirect kept
      const okSubmit = await handler.handleForm(
        new Request("https://evil.example/p/f/direct-lead", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "evil.example",
          },
          body: JSON.stringify({
            email: "alice@example.test",
            organizationId: otherOrg,
            targetCrmListId: randomUUID(),
            redirectUrl: "https://evil.example/phish",
          }),
        }),
        "direct-lead",
      );
      assert.equal(okSubmit.status, 200);
      const okJson = (await okSubmit.json()) as {
        submissionId: string;
        redirectUrl: string | null;
      };
      assert.equal(
        okJson.redirectUrl,
        "https://sub.booking.example.test/thanks",
      );

      // 8. Updating allowlist to disallow host strips redirectUrl fail-closed at response time
      await platform.db
        .update(workspaceApps)
        .set({
          configJson: {
            defaultConfirmationFrom: "noreply@example.test",
            allowedRedirectHosts: "other.example.test",
            turnstileSiteKey: "site-key-123",
          },
        })
        .where(
          and(
            eq(workspaceApps.organizationId, organizationId),
            eq(workspaceApps.appId, "capture"),
          ),
        );
      const strippedRes = await handler.handleForm(
        new Request("https://app.example.test/p/f/direct-lead", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "alice2@example.test" }),
        }),
        "direct-lead",
      );
      assert.equal(strippedRes.status, 200);
      const strippedJson = (await strippedRes.json()) as {
        redirectUrl: string | null;
      };
      assert.equal(strippedJson.redirectUrl, null);

      // 9. Untrusted proxy mode skips shared per-IP buckets (only 200/h per-form applies)
      //    so 6+ untrusted visitors cannot DoS the form via a shared "untrusted-direct" bucket.
      for (let i = 0; i < 6; i++) {
        const failTs = await handler.handleForm(
          new Request("https://app.example.test/p/f/ts-lead", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": `203.0.113.${i + 10}`,
              "fly-client-ip": `198.51.100.${i + 10}`,
            },
            body: JSON.stringify({
              email: `ts-${i}@example.test`,
              turnstileToken: "bad-token",
            }),
          }),
          turnstileForm.slug,
        );
        assert.equal(failTs.status, 403);
      }
      const untrustedValidTs = await handler.handleForm(
        new Request("https://app.example.test/p/f/ts-lead", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-forwarded-for": "203.0.113.99",
          },
          body: JSON.stringify({
            email: "ts-valid@example.test",
            turnstileToken: "valid-ts-token",
          }),
        }),
        turnstileForm.slug,
      );
      assert.equal(untrustedValidTs.status, 200);

      // With trusted proxy header enabled (Fly-Client-IP or rightmost X-Forwarded-For),
      // per-IP rate limits ARE enforced and failed Turnstile consumes quota.
      assert.equal(
        resolveTrustedClientIp(
          new Request("https://app.example.test/p/f/ts-lead", {
            headers: { "x-forwarded-for": "198.51.100.1, 203.0.113.42" },
          }),
          { trustForwardedFor: true },
        ),
        "203.0.113.42",
      );

      const trustedIpHandler = createCapturePublicHandler(
        platform.db,
        platform.runtime,
        {
          organizationId,
          tokenSecret: TEST_SECRET,
          publicBaseUrl: TEST_BASE_URL,
          ports: platform.ports,
          trustFlyIp: true,
          turnstileFetcher: async (_url, init) => {
            const body = String(init?.body ?? "");
            return Response.json({
              success: body.includes("response=valid-ts-token"),
            });
          },
        },
      );
      for (let i = 0; i < 5; i++) {
        const failTrusted = await trustedIpHandler.handleForm(
          new Request("https://app.example.test/p/f/ts-lead", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "fly-client-ip": "198.51.100.76",
            },
            body: JSON.stringify({
              email: `ts-trusted-${i}@example.test`,
              turnstileToken: "bad-token",
            }),
          }),
          turnstileForm.slug,
        );
        assert.equal(failTrusted.status, 403);
      }
      const limitedRes = await trustedIpHandler.handleForm(
        new Request("https://app.example.test/p/f/ts-lead", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.76",
          },
          body: JSON.stringify({
            email: "ts-trusted-blocked@example.test",
            turnstileToken: "valid-ts-token",
          }),
        }),
        turnstileForm.slug,
      );
      assert.equal(limitedRes.status, 429);
      assert.ok(limitedRes.headers.get("retry-after"));

      const tsSuccess = await trustedIpHandler.handleForm(
        new Request("https://app.example.test/p/f/ts-lead", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.77",
          },
          body: JSON.stringify({
            email: "ts-ok@example.test",
            turnstileToken: "valid-ts-token",
          }),
        }),
        turnstileForm.slug,
      );
      assert.equal(tsSuccess.status, 200);

      // Raw verification tokens are never stored in Postgres
      await handler.handleForm(
        new Request("https://app.example.test/p/f/doi-lead", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.78",
          },
          body: JSON.stringify({ email: "doi-check@example.test" }),
        }),
        doiForm.slug,
      );
      const tokenRows = await platform.db
        .select()
        .from(captureVerificationTokens)
        .where(
          and(
            eq(captureVerificationTokens.organizationId, organizationId),
            eq(
              captureVerificationTokens.emailNormalized,
              "doi-check@example.test",
            ),
          ),
        );
      assert.equal(tokenRows.length, 1);
      assert.match(tokenRows[0]!.tokenHash, /^[a-f0-9]{64}$/);
      assert.ok(!tokenRows[0]!.tokenHash.startsWith("v1."));
    } finally {
      if (prevAppKey === undefined) {
        delete process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
      } else {
        process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] = prevAppKey;
      }
      await close();
    }
  },
);
