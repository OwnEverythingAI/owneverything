import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import {
  Actor,
  CaptureFormRecord,
  EmailDispatchPort,
  PLUGIN_API_VERSION,
} from "@owneverything/contracts";
import {
  ActionError,
  coreSchema,
  createDb,
  resolveAppEncryptionKey,
  sealAppSecrets,
  setWorkspaceAppEnabled,
  withMigrationAdvisoryLock,
  workspaceApps,
  type ServerPlugin,
} from "@owneverything/core";
import {
  agentPrincipal,
  call,
  createMember,
  createTestPlatform,
  expectActionError,
  servicePrincipal,
  skipWithoutDatabase,
} from "@owneverything/testing";
import {
  CAPTURE_DOI_WORKER_SERVICE,
  CAPTURE_PUBLIC_CONFIRM_SERVICE,
  CAPTURE_PUBLIC_FORM_SERVICE,
} from "./index.ts";
import {
  createCapturePublicHandler,
  MAX_CAPTURE_BODY_BYTES,
  resolveTrustedClientIp,
} from "./public-handler.ts";
import { validateCaptureRedirectUrl } from "./redirect.ts";
import {
  captureRateLimits,
  captureSubmissions,
  captureVerificationTokens,
} from "./schema.ts";
import { createCaptureServerPlugin } from "./server.ts";
import { hashDoiToken, signDoiToken, truncateToWholeSecond } from "./tokens.ts";

const TEST_SECRET = "grow5-release-gate-secret-32-chars-min";
const TEST_BASE_URL = "https://public.grow5.example.test";

test("closed Actor union rejects public/anonymous kinds and all capture actions forbid publicCallable", async () => {
  assert.equal(Actor.safeParse({ kind: "user", id: "u1" }).success, true);
  assert.equal(Actor.safeParse({ kind: "service", id: "s1" }).success, true);
  assert.equal(Actor.safeParse({ kind: "agent", id: "a1" }).success, true);
  for (const invalidKind of ["public", "anonymous", "guest", "webhook"]) {
    assert.equal(
      Actor.safeParse({ kind: invalidKind, id: "x" }).success,
      false,
      `Actor must reject kind "${invalidKind}"`,
    );
  }

  const plugin = createCaptureServerPlugin({
    tokenSecret: TEST_SECRET,
    publicBaseUrl: TEST_BASE_URL,
  });
  const registeredActions: Array<Record<string, unknown>> = [];
  await plugin.install({
    actions: {
      register(_pluginName: string, def: Record<string, unknown>) {
        registeredActions.push(def);
      },
    } as never,
    bus: { subscribe() {}, publish: async () => {} } as never,
    execute: (async () => ({})) as never,
    ports: { get: () => undefined, provide() {} } as never,
    workers: { register() {} } as never,
  } as never);

  assert.ok(registeredActions.length >= 10);
  for (const def of registeredActions) {
    assert.equal(
      "publicCallable" in def,
      false,
      `Action ${String(def["name"])} must not declare publicCallable`,
    );
  }
});

test("redirect validation and trusted proxy IP resolution resist spoofing", () => {
  const invalidRedirects = [
    "http://booking.example.test/ok",
    "https://user:pass@booking.example.test/ok",
    "https://127.0.0.1/admin",
    "https://169.254.169.254/latest/meta-data",
    "https://10.0.0.1/internal",
    "https://evil.example.net/phish",
    "javascript:alert(1)",
  ];
  for (const candidate of invalidRedirects) {
    assert.equal(
      validateCaptureRedirectUrl(candidate, "booking.example.test"),
      null,
      `Redirect must reject ${candidate}`,
    );
  }
  assert.equal(
    validateCaptureRedirectUrl(
      "https://cal.booking.example.test/intro?slot=1",
      "booking.example.test",
    ),
    "https://cal.booking.example.test/intro?slot=1",
  );

  // Untrusted proxy headers collapse to fixed "untrusted-direct" key
  const spoofReq = new Request("https://app.example.test/p/f/demo", {
    headers: {
      "fly-client-ip": "198.51.100.1",
      "x-real-ip": "198.51.100.2",
      "x-forwarded-for": "203.0.113.5, 10.0.0.1",
    },
  });
  assert.equal(
    resolveTrustedClientIp(spoofReq, {
      trustFlyIp: false,
      trustRealIp: false,
      trustForwardedFor: false,
    }),
    "untrusted-direct",
  );
  assert.equal(
    resolveTrustedClientIp(spoofReq, { trustFlyIp: true }),
    "198.51.100.1",
  );
  assert.equal(
    resolveTrustedClientIp(spoofReq, { trustRealIp: true }),
    "198.51.100.2",
  );
  assert.equal(
    resolveTrustedClientIp(spoofReq, { trustForwardedFor: true }),
    "10.0.0.1",
  );
});

test(
  "Section 6 public route security: service allowedActions, server-bound host/org, 32 KiB cap, standalone rate-limits, Turnstile, honeypot, and /confirm gates",
  skipWithoutDatabase(),
  async () => {
    const prevAppKey = process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"];
    process.env["OWNEVERYTHING_APP_ENCRYPTION_KEY"] =
      randomBytes(32).toString("base64");

    const sentLinks: string[] = [];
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
          async checkSuppression() {
            return { suppressed: false };
          },
          async dispatchTransactional(_db, input) {
            const m = input.text.match(/https:\/\/[^\s]+/);
            if (m?.[0]) sentLinks.push(m[0]);
            return { status: "sent", providerMessageId: `msg-${sentLinks.length}` };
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

      // 1. Verify zero publicCallable on live registry & strict service-only actor isolation
      for (const desc of platform.actions.describe()) {
        assert.equal(
          "publicCallable" in (desc as unknown as Record<string, unknown>),
          false,
        );
      }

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
        assert.ok(desc, `Missing ${actionName}`);
        assert.equal(desc.agentInvocable, false);
        assert.equal(desc.personalAiCallable, false);
      }

      // Wrong service ID rejected on public actions; restricted allowedActions enforced
      await expectActionError(
        platform.runtime.execute(
          "capture.public.submit",
          { slug: "valid-slug", email: "a@example.test" },
          {
            organizationId,
            actor: { kind: "service", id: CAPTURE_PUBLIC_CONFIRM_SERVICE },
            permissions: ["capture:ingest"],
            allowedActions: ["capture.public.submit"],
          },
          randomUUID(),
        ),
        "FORBIDDEN",
      );
      await expectActionError(
        platform.runtime.execute(
          "capture.public.confirm",
          { slug: "valid-slug", token: `v1.${randomUUID()}.1.${"a".repeat(64)}` },
          {
            organizationId,
            actor: { kind: "service", id: CAPTURE_PUBLIC_FORM_SERVICE },
            permissions: ["capture:confirm"],
            allowedActions: ["capture.public.confirm"],
          },
          randomUUID(),
        ),
        "FORBIDDEN",
      );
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
      await expectActionError(
        call(
          platform,
          agentPrincipal(organizationId, ["capture:ingest", "capture:confirm"]),
        )("capture.public.form.get", { slug: "valid-slug" }),
        "FORBIDDEN",
      );

      // Configure Capture app with Turnstile secret & redirect allowlist
      const sealedTurnstile = sealAppSecrets(
        { turnstileSecretKey: "ts-secret-key" },
        resolveAppEncryptionKey(),
        organizationId,
        "capture",
        1,
      );
      await platform.db
        .update(workspaceApps)
        .set({
          configJson: {
            defaultConfirmationFrom: "noreply@grow5.example.test",
            allowedRedirectHosts: "booking.grow5.example.test",
            turnstileSiteKey: "ts-site-key",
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

      // Reject non-allowlisted redirect at form create/update time
      await expectActionError(
        asOwner("capture.form.create", {
          slug: "bad-redir",
          name: "Bad Redirect",
          redirectUrl: "https://evil.example.net/steal",
        }),
        "INVALID_INPUT",
      );

      const directForm = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "direct-html",
          name: "Direct Form",
          doubleOptInRequired: false,
          redirectUrl: "https://app.booking.grow5.example.test/done",
          successMessage: "Booked!",
        }),
      );
      const doiForm = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "doi-gate",
          name: "DOI Gate Form",
          doubleOptInRequired: true,
          redirectUrl: "https://app.booking.grow5.example.test/confirmed",
        }),
      );
      const tsForm = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "ts-gate",
          name: "Turnstile Gate",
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
            const ok = String(init?.body ?? "").includes("response=pass-token");
            return Response.json({ success: ok });
          },
        },
      );

      // 2. Exact 32 KiB boundary on BOTH /p/f/:slug and /p/f/:slug/confirm
      const baseJson = JSON.stringify({
        email: "exact@example.test",
        displayName: "Exact Boundary",
      });
      const padSpaces = MAX_CAPTURE_BODY_BYTES - Buffer.byteLength(baseJson);
      const exact32kBody = `${baseJson}${" ".repeat(padSpaces)}`;
      assert.equal(Buffer.byteLength(exact32kBody), MAX_CAPTURE_BODY_BYTES);

      const exactOk = await handler.handleForm(
        new Request("https://app.example.test/p/f/direct-html", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: exact32kBody,
        }),
        directForm.slug,
      );
      assert.equal(exactOk.status, 200);

      const over32kBody = `${baseJson}${" ".repeat(padSpaces + 1)}`;
      assert.equal(Buffer.byteLength(over32kBody), MAX_CAPTURE_BODY_BYTES + 1);

      // Streaming request without Content-Length header must still enforce 32 KiB cap
      const streamOver = new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(new TextEncoder().encode(over32kBody));
          ctrl.close();
        },
      });
      const overSubmitRes = await handler.handleForm(
        new Request("https://app.example.test/p/f/direct-html", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: streamOver,
          duplex: "half",
        } as RequestInit),
        directForm.slug,
      );
      assert.equal(overSubmitRes.status, 413);

      const overConfirmRes = await handler.handleConfirm(
        new Request("https://app.example.test/p/f/doi-gate/confirm", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            token: "x".repeat(MAX_CAPTURE_BODY_BYTES + 10),
          }),
        }),
        doiForm.slug,
      );
      assert.equal(overConfirmRes.status, 413);

      // 3. Form-encoded POST redirects with 303 + Referrer-Policy: no-referrer on allowlisted HTTPS redirect
      const formEncodedRedirect = await handler.handleForm(
        new Request("https://spoofed.example/p/f/direct-html", {
          method: "POST",
          headers: {
            "content-type": "application/x-www-form-urlencoded",
            host: "spoofed.example",
            "x-forwarded-host": "spoofed.example",
            origin: "https://spoofed.example",
          },
          body: new URLSearchParams({
            email: "html-redirect@example.test",
            redirectUrl: "https://evil.example.net/override",
          }).toString(),
        }),
        directForm.slug,
      );
      assert.equal(formEncodedRedirect.status, 303);
      assert.equal(
        formEncodedRedirect.headers.get("location"),
        "https://app.booking.grow5.example.test/done",
      );
      assert.equal(
        formEncodedRedirect.headers.get("referrer-policy"),
        "no-referrer",
      );

      // 4. Honeypot silent HTML drop matching form opt-in mode (200 for non-DOI) without DB write
      const hpHtml = await handler.handleForm(
        new Request("https://app.example.test/p/f/direct-html", {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            email: "hp-bot@example.test",
            _hp_website: "http://spam.example",
          }).toString(),
        }),
        directForm.slug,
      );
      assert.equal(hpHtml.status, 200);
      const hpRows = await platform.db
        .select()
        .from(captureSubmissions)
        .where(
          and(
            eq(captureSubmissions.organizationId, organizationId),
            eq(captureSubmissions.emailNormalized, "hp-bot@example.test"),
          ),
        );
      assert.equal(hpRows.length, 0);

      // 5. Turnstile GET CSP includes challenges.cloudflare.com ONLY when Turnstile is enabled
      const noTsGet = await handler.handleForm(
        new Request("https://app.example.test/p/f/direct-html"),
        directForm.slug,
      );
      assert.match(
        noTsGet.headers.get("content-security-policy") ?? "",
        /script-src 'none'/,
      );
      const tsGet = await handler.handleForm(
        new Request("https://app.example.test/p/f/ts-gate"),
        tsForm.slug,
      );
      assert.match(
        tsGet.headers.get("content-security-policy") ?? "",
        /script-src https:\/\/challenges\.cloudflare\.com/,
      );

      // Turnstile pass & fail; failed validation/Turnstile still increments standalone capture_rate_limits!
      const tsTrustedHandler = createCapturePublicHandler(
        platform.db,
        platform.runtime,
        {
          organizationId,
          tokenSecret: TEST_SECRET,
          publicBaseUrl: TEST_BASE_URL,
          ports: platform.ports,
          trustFlyIp: true,
          turnstileFetcher: async (_url, init) => {
            const ok = String(init?.body ?? "").includes("response=pass-token");
            return Response.json({ success: ok });
          },
        },
      );
      const tsPass = await tsTrustedHandler.handleForm(
        new Request("https://app.example.test/p/f/ts-gate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.88",
          },
          body: JSON.stringify({
            email: "ts-pass@example.test",
            turnstileToken: "pass-token",
          }),
        }),
        tsForm.slug,
      );
      assert.equal(tsPass.status, 200);

      // Missing Turnstile secret fails closed with 503
      await platform.db
        .update(workspaceApps)
        .set({ encryptedSecrets: null, secretKeys: [] })
        .where(
          and(
            eq(workspaceApps.organizationId, organizationId),
            eq(workspaceApps.appId, "capture"),
          ),
        );
      const tsMissingSecret = await tsTrustedHandler.handleForm(
        new Request("https://app.example.test/p/f/ts-gate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.89",
          },
          body: JSON.stringify({
            email: "ts-503@example.test",
            turnstileToken: "pass-token",
          }),
        }),
        tsForm.slug,
      );
      assert.equal(tsMissingSecret.status, 503);

      // Untrusted proxy mode does NOT collapse visitors into a shared per-IP bucket;
      // trusted proxy mode enforces standalone-tx per-IP (5/15m) even on 400 invalid payloads.
      for (let i = 0; i < 4; i++) {
        const untrustedReq = await handler.handleForm(
          new Request("https://app.example.test/p/f/direct-html", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-forwarded-for": `203.0.113.${i + 50}`,
              "fly-client-ip": `198.51.100.${i + 50}`,
            },
            body: JSON.stringify({ email: "not-an-email" }),
          }),
          directForm.slug,
        );
        assert.equal(untrustedReq.status, 400);
      }
      const untrustedNotBlocked = await handler.handleForm(
        new Request("https://app.example.test/p/f/direct-html", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ email: "still-allowed@example.test" }),
        }),
        directForm.slug,
      );
      assert.equal(untrustedNotBlocked.status, 200);

      for (let i = 0; i < 5; i++) {
        const badTrustedReq = await tsTrustedHandler.handleForm(
          new Request("https://app.example.test/p/f/direct-html", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "fly-client-ip": "198.51.100.210",
            },
            body: JSON.stringify({ email: "not-an-email" }),
          }),
          directForm.slug,
        );
        assert.equal(badTrustedReq.status, 400);
      }
      const rateLimited = await tsTrustedHandler.handleForm(
        new Request("https://app.example.test/p/f/direct-html", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.210",
          },
          body: JSON.stringify({ email: "blocked@example.test" }),
        }),
        directForm.slug,
      );
      assert.equal(rateLimited.status, 429);
      assert.equal(rateLimited.headers.get("cache-control"), "no-store");
      assert.ok(Number(rateLimited.headers.get("retry-after")) >= 1);

      const rlRows = await platform.db
        .select()
        .from(captureRateLimits)
        .where(eq(captureRateLimits.organizationId, organizationId));
      assert.ok(rlRows.length > 0);

      // 6. DOI publicBaseUrl ignores spoofed Host / X-Forwarded-Host, whole-second expiresUnix,
      //    non-mutating GET /confirm headers, and idempotent POST replay past expiresAt
      const doiSubmit = await tsTrustedHandler.handleForm(
        new Request("https://evil-host.example/p/f/doi-gate", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            host: "evil-host.example",
            "x-forwarded-host": "evil-host.example",
            "fly-client-ip": "198.51.100.91",
          },
          body: JSON.stringify({ email: "confirm-gate@example.test" }),
        }),
        doiForm.slug,
      );
      assert.equal(doiSubmit.status, 202);
      const doiJson = (await doiSubmit.json()) as { submissionId: string };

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
      assert.equal(sentLinks.length, 1);
      assert.ok(
        sentLinks[0]!.startsWith(`${TEST_BASE_URL}/p/f/doi-gate/confirm?token=`),
      );
      const token = new URL(sentLinks[0]!).searchParams.get("token")!;

      const [tokenRow] = await platform.db
        .select()
        .from(captureVerificationTokens)
        .where(eq(captureVerificationTokens.submissionId, doiJson.submissionId));
      assert.ok(tokenRow);
      assert.equal(tokenRow.expiresAt.getTime() % 1000, 0);
      assert.equal(
        hashDoiToken(
          signDoiToken({
            tokenSecret: TEST_SECRET,
            organizationId,
            formSlug: doiForm.slug,
            tokenId: tokenRow.id,
            expiresUnix: Math.floor(tokenRow.expiresAt.getTime() / 1000),
          }),
        ),
        tokenRow.tokenHash,
      );

      // Non-mutating GET /confirm security headers
      const confirmGet = await tsTrustedHandler.handleConfirm(
        new Request(sentLinks[0]!, {
          method: "GET",
          headers: { "fly-client-ip": "198.51.100.91" },
        }),
        doiForm.slug,
      );
      assert.equal(confirmGet.status, 200);
      assert.equal(confirmGet.headers.get("cache-control"), "no-store");
      assert.equal(confirmGet.headers.get("x-frame-options"), "DENY");
      assert.equal(confirmGet.headers.get("x-content-type-options"), "nosniff");
      assert.equal(confirmGet.headers.get("referrer-policy"), "no-referrer");
      assert.match(
        confirmGet.headers.get("content-security-policy") ?? "",
        /default-src 'none'.*form-action 'self'.*script-src 'none'/,
      );

      // Token remains pending after GET
      const [afterGet] = await platform.db
        .select()
        .from(captureVerificationTokens)
        .where(eq(captureVerificationTokens.id, tokenRow.id));
      assert.equal(afterGet?.status, "pending");

      // POST consumes token, then replay past expiresAt still succeeds idempotently
      const confirmPost = await tsTrustedHandler.handleConfirm(
        new Request(`${TEST_BASE_URL}/p/f/doi-gate/confirm`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.91",
          },
          body: JSON.stringify({ token }),
        }),
        doiForm.slug,
      );
      assert.equal(confirmPost.status, 200);
      const confirmPostJson = (await confirmPost.json()) as {
        alreadyConfirmed: boolean;
        redirectUrl: string | null;
      };
      assert.equal(confirmPostJson.alreadyConfirmed, false);
      assert.equal(
        confirmPostJson.redirectUrl,
        "https://app.booking.grow5.example.test/confirmed",
      );

      await platform.db
        .update(captureVerificationTokens)
        .set({ expiresAt: new Date(Date.now() - 3600_000) })
        .where(eq(captureVerificationTokens.id, tokenRow.id));

      const replayPost = await tsTrustedHandler.handleConfirm(
        new Request(`${TEST_BASE_URL}/p/f/doi-gate/confirm`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.91",
          },
          body: JSON.stringify({ token }),
        }),
        doiForm.slug,
      );
      assert.equal(replayPost.status, 200);
      const replayJson = (await replayPost.json()) as {
        alreadyConfirmed: boolean;
      };
      assert.equal(replayJson.alreadyConfirmed, true);

      // Confirm rate limit (30/15m) returns 429 on 31st request for same IP
      for (let i = 0; i < 27; i++) {
        const res = await tsTrustedHandler.handleConfirm(
          new Request(sentLinks[0]!, {
            method: "GET",
            headers: { "fly-client-ip": "198.51.100.91" },
          }),
          doiForm.slug,
        );
        assert.equal(res.status, 200);
      }
      const confirm429 = await tsTrustedHandler.handleConfirm(
        new Request(sentLinks[0]!, {
          method: "GET",
          headers: { "fly-client-ip": "198.51.100.91" },
        }),
        doiForm.slug,
      );
      assert.equal(confirm429.status, 429);
      assert.ok(confirm429.headers.get("retry-after"));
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

test(
  "Section 6 anti-bombing DOI: ADR 0036 out-of-tx dispatch, timeout->uncertain zero retry, 503 prerequisites, and cap isolation (formAddrCap & formCap do not exhaust addrCap)",
  skipWithoutDatabase(),
  async (t) => {
    const dbUrl = process.env["DATABASE_URL"]!;
    const observerConn = createDb(dbUrl);
    let dispatchMode: "send" | "throw_timeout" | "uncertain" = "send";
    let observedSendingBeforeReturn = false;
    const dispatchedTo: string[] = [];
    const suppressed = new Set<string>(["suppressed-gate@example.test"]);

    const mockDispatch: ServerPlugin = {
      manifest: {
        name: "test-email-dispatch-adr36",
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
        ports.provide("test-email-dispatch-adr36", EmailDispatchPort, {
          async checkSuppression(_db, input) {
            if (suppressed.has(input.email.toLowerCase())) {
              return {
                suppressed: true,
                scope: "marketing_all",
                reason: "bounce_suppression",
              };
            }
            return { suppressed: false };
          },
          async dispatchTransactional(_db, input) {
            // Prove Tx 1 already committed dispatchStatus = "sending" BEFORE provider I/O (ADR 0036)
            const tokenId = input.idempotencyKey.replace("capture:doi:", "");
            const [row] = await observerConn.db
              .select({
                dispatchStatus: captureVerificationTokens.dispatchStatus,
              })
              .from(captureVerificationTokens)
              .where(eq(captureVerificationTokens.id, tokenId));
            if (row?.dispatchStatus === "sending") {
              observedSendingBeforeReturn = true;
            }

            dispatchedTo.push(input.to);
            if (dispatchMode === "throw_timeout") {
              throw new Error("ETIMEDOUT provider socket hang up");
            }
            if (dispatchMode === "uncertain") {
              return { status: "uncertain", code: "provider_timeout" };
            }
            return {
              status: "sent",
              providerMessageId: `msg-${dispatchedTo.length}`,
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
      dbUrl,
      () =>
        createTestPlatform({
          plugins: [plugin, mockDispatch],
          enableApps: ["capture"],
        }),
    );

    try {
      const owner = await createMember(platform, organizationId, "owner");
      const asOwner = call(platform, owner.principal);

      // Without defaultConfirmationFrom or per-form confirmationFrom, DOI fails closed with 503
      const formNoSender = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "no-sender",
          name: "No Sender Form",
          doubleOptInRequired: true,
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
          trustFlyIp: true,
        },
      );
      const missingSender503 = await handler.handleForm(
        new Request("https://app.example.test/p/f/no-sender", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "fly-client-ip": "198.51.100.1",
          },
          body: JSON.stringify({ email: "fail503@example.test" }),
        }),
        formNoSender.slug,
      );
      assert.equal(missingSender503.status, 503);

      // Configure default sender and create 4 DOI forms to test cap isolation
      await platform.db
        .update(workspaceApps)
        .set({
          configJson: { defaultConfirmationFrom: "doi@grow5.example.test" },
          configuredAt: new Date(),
        })
        .where(
          and(
            eq(workspaceApps.organizationId, organizationId),
            eq(workspaceApps.appId, "capture"),
          ),
        );

      const formA = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "form-a",
          name: "Form A",
          doubleOptInRequired: true,
        }),
      );
      const formB = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "form-b",
          name: "Form B",
          doubleOptInRequired: true,
        }),
      );
      const formC = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "form-c",
          name: "Form C",
          doubleOptInRequired: true,
        }),
      );
      const formD = CaptureFormRecord.parse(
        await asOwner("capture.form.create", {
          slug: "form-d",
          name: "Form D",
          doubleOptInRequired: true,
        }),
      );

      const loop = platform.workers
        .list()
        .find((w) => w.plugin === "capture" && w.id === "doi-dispatch")!;
      const runWorker = () =>
        loop.runOnce({
          db: platform.db,
          organizationId,
          ports: platform.ports,
          runtime: platform.runtime,
          signal: new AbortController().signal,
        });

      const submitDoi = async (slug: string, email: string, ip: string) => {
        const res = await handler.handleForm(
          new Request(`https://app.example.test/p/f/${slug}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "fly-client-ip": ip,
            },
            body: JSON.stringify({ email }),
          }),
          slug,
        );
        assert.equal(res.status, 202);
        return (await res.json()) as { submissionId: string };
      };

      // A. Suppressed address returns generic 202 and sends 0 emails
      const supRes = await submitDoi(
        formA.slug,
        "suppressed-gate@example.test",
        "198.51.100.10",
      );
      const [supRow] = await platform.db
        .select()
        .from(captureSubmissions)
        .where(eq(captureSubmissions.id, supRes.submissionId));
      assert.equal(supRow?.status, "suppressed");

      // B. ADR 0036: Timeout in EmailDispatchPort transitions to "uncertain" with zero blind retry
      dispatchMode = "throw_timeout";
      const timeoutSub = await submitDoi(
        formA.slug,
        "timeout-lead@example.test",
        "198.51.100.11",
      );
      assert.equal(await runWorker(), true);
      assert.equal(observedSendingBeforeReturn, true);
      const [timeoutTok] = await platform.db
        .select()
        .from(captureVerificationTokens)
        .where(
          eq(captureVerificationTokens.submissionId, timeoutSub.submissionId),
        );
      assert.equal(timeoutTok?.dispatchStatus, "uncertain");
      assert.equal(timeoutTok?.leaseExpiresAt, null);
      assert.equal(
        await loop.nextWakeAt!({
          db: platform.db,
          organizationId,
          ports: platform.ports,
        }),
        null,
      );
      const countBeforeSecondRun = dispatchedTo.length;
      assert.equal(await runWorker(), false);
      assert.equal(dispatchedTo.length, countBeforeSecondRun);

      // Keep the hourly and daily caps in the same UTC windows throughout C and D.
      t.mock.timers.enable({ apis: ["Date"], now: Date.now() });

      // C. formAddrCap (2/24h) rejection MUST NOT exhaust global addrCap (3/24h):
      //    Send 2 on formA, hit formAddrCap on 3rd attempt on formA, then 1st attempt on formB MUST still succeed!
      dispatchMode = "send";
      const targetEmail = "cap-isolated@example.test";
      for (let i = 0; i < 3; i++) {
        await submitDoi(formA.slug, targetEmail, `198.51.100.${20 + i}`);
        await runWorker();
      }
      assert.equal(
        dispatchedTo.filter((e) => e === targetEmail).length,
        2,
        "formA should cap at 2/24h for targetEmail",
      );

      // Because the 3rd attempt on formA was rejected at formAddrCap BEFORE consuming addrCap,
      // targetEmail still has 1 remaining slot in global addrCap (3/24h) on formB!
      await submitDoi(formB.slug, targetEmail, "198.51.100.25");
      await runWorker();
      assert.equal(
        dispatchedTo.filter((e) => e === targetEmail).length,
        3,
        "formAddrCap rejection on formA must not exhaust global addrCap for formB",
      );
      // 2nd attempt on formB hits global addrCap (3/24h)
      await submitDoi(formB.slug, targetEmail, "198.51.100.26");
      await runWorker();
      assert.equal(
        dispatchedTo.filter((e) => e === targetEmail).length,
        3,
      );

      // D. formCap (50/1h) rejection MUST NOT exhaust global addrCap (3/24h):
      //    Exhaust formC's 50/1h cap with 50 distinct emails, then submit fresh@example.test on formC (rejected by formCap),
      //    then submit fresh@example.test 3 times across formD & formA -> all 3 succeed!
      const serviceSubmit = {
        organizationId,
        actor: { kind: "service" as const, id: CAPTURE_PUBLIC_FORM_SERVICE },
        permissions: ["capture:ingest"],
        allowedActions: ["capture.public.submit"],
      };
      for (let i = 0; i < 50; i++) {
        await platform.runtime.execute(
          "capture.public.submit",
          {
            slug: formC.slug,
            email: `burst-${i}@example.test`,
          },
          serviceSubmit,
          `burst-${i}-${randomUUID()}`,
        );
      }
      for (let i = 0; i < 50; i++) {
        assert.equal(await runWorker(), true);
      }

      const freshEmail = "fresh-after-formcap@example.test";
      await submitDoi(formC.slug, freshEmail, "198.51.100.30");
      await runWorker();
      assert.equal(
        dispatchedTo.filter((e) => e === freshEmail).length,
        0,
        "51st send on formC must be blocked by formCap (50/1h)",
      );

      // freshEmail should still have all 3 global addrCap sends available across formD (2) + formA (1)
      await submitDoi(formD.slug, freshEmail, "198.51.100.31");
      await runWorker();
      await submitDoi(formD.slug, freshEmail, "198.51.100.32");
      await runWorker();
      await submitDoi(formA.slug, freshEmail, "198.51.100.33");
      await runWorker();
      assert.equal(
        dispatchedTo.filter((e) => e === freshEmail).length,
        3,
        "formCap rejection on formC must not consume freshEmail global addrCap",
      );

      t.mock.timers.reset();

      // E. Stale "sending" lease reclaimed into "uncertain" (never blind-retried)
      const staleSubId = randomUUID();
      const staleTokId = randomUUID();
      const staleDate = new Date(Date.now() - 120_000);
      const { expiresAt } = truncateToWholeSecond(Date.now() + 3600_000);
      await platform.db.insert(captureSubmissions).values({
        organizationId,
        id: staleSubId,
        formId: formA.id,
        formSlug: formA.slug,
        emailNormalized: "stale-lease@example.test",
        rawPayload: {},
        ingestSnapshot: {
          formSlug: formA.slug,
          email: "stale-lease@example.test",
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
        receivedAt: staleDate,
        version: 1,
      });
      await platform.db.insert(captureVerificationTokens).values({
        organizationId,
        id: staleTokId,
        submissionId: staleSubId,
        formId: formA.id,
        emailNormalized: "stale-lease@example.test",
        tokenHash: hashDoiToken(`v1.${staleTokId}.1.${"b".repeat(64)}`),
        status: "pending",
        dispatchStatus: "sending",
        claimedAt: staleDate,
        leaseExpiresAt: staleDate,
        expiresAt,
        createdAt: staleDate,
        updatedAt: staleDate,
      });

      const asWorker = call(
        platform,
        servicePrincipal(
          organizationId,
          ["capture:ingest"],
          CAPTURE_DOI_WORKER_SERVICE,
        ),
      );
      const reclaimed = (await asWorker("capture.doi.claim", {})) as {
        reclaimedCount: number;
        claimed: unknown;
      };
      assert.equal(reclaimed.reclaimedCount, 1);
      assert.equal(reclaimed.claimed, null);

      const [staleTok] = await platform.db
        .select()
        .from(captureVerificationTokens)
        .where(eq(captureVerificationTokens.id, staleTokId));
      assert.equal(staleTok?.dispatchStatus, "uncertain");
      assert.equal(staleTok?.leaseExpiresAt, null);

      const outbox = await platform.db
        .select()
        .from(coreSchema.outbox)
        .where(eq(coreSchema.outbox.organizationId, organizationId));
      assert.ok(outbox.length > 0);
    } finally {
      await observerConn.close();
      await close();
    }
  },
);
