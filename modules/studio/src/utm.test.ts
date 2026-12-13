import assert from "node:assert/strict";
import test from "node:test";
import { ActionError } from "@owneverything/core";
import {
  buildCaptureFormBaseUrl,
  buildCaptureFormUtmUrl,
  buildLandingUtmUrl,
  buildUtmUrl,
  normalizeOptionalUtmParam,
  normalizeRequiredUtmParam,
  parseAllowedLandingHosts,
  validateLandingUrl,
} from "./utm.ts";

test("buildUtmUrl strips existing utm_* params case-insensitively and preserves other query/hash", () => {
  const res = buildUtmUrl({
    baseUrl:
      "https://example.com/launch?ref=partner&UTM_SOURCE=old&Utm_Medium=stale&utm_campaign=oldcamp&UTM_TERM=oldterm&Utm_Content=oldc&utm_custom=legacy#pricing",
    utmSource: "  linkedin  ",
    utmMedium: "organic   social",
    utmCampaign: "q4\u0000 launch\u0007",
    utmTerm: "  b2b  \t workflow ",
    utmContent: "  ",
  });

  assert.equal(res.utmSource, "linkedin");
  assert.equal(res.utmMedium, "organic-social");
  assert.equal(res.utmCampaign, "q4-launch");
  assert.equal(res.utmTerm, "b2b-workflow");
  assert.equal(res.utmContent, null);

  const parsed = new URL(res.builtUrl);
  assert.equal(parsed.origin, "https://example.com");
  assert.equal(parsed.pathname, "/launch");
  assert.equal(parsed.hash, "#pricing");
  assert.equal(parsed.searchParams.get("ref"), "partner");
  assert.equal(parsed.searchParams.get("utm_source"), "linkedin");
  assert.equal(parsed.searchParams.get("utm_medium"), "organic-social");
  assert.equal(parsed.searchParams.get("utm_campaign"), "q4-launch");
  assert.equal(parsed.searchParams.get("utm_term"), "b2b-workflow");
  assert.equal(parsed.searchParams.has("utm_content"), false);
  assert.equal(parsed.searchParams.has("UTM_SOURCE"), false);
  assert.equal(parsed.searchParams.has("Utm_Medium"), false);
  assert.equal(parsed.searchParams.has("utm_custom"), false);
});

test("post-strip UTM validation enforces 1..120 chars for required params and null for empty optional params", () => {
  assert.throws(
    () => normalizeRequiredUtmParam("\u0000\u0007   \n\t", "utmSource"),
    (err: unknown) =>
      err instanceof ActionError && err.code === "INVALID_INPUT",
  );
  assert.throws(
    () => normalizeRequiredUtmParam("a".repeat(121), "utmCampaign"),
    (err: unknown) =>
      err instanceof ActionError && err.code === "INVALID_INPUT",
  );
  assert.equal(
    normalizeRequiredUtmParam("x".repeat(120), "utmMedium"),
    "x".repeat(120),
  );
  assert.equal(
    normalizeOptionalUtmParam("\u0000  \u001f ", "utmTerm"),
    null,
  );
  assert.throws(
    () => normalizeOptionalUtmParam("c".repeat(121), "utmContent"),
    (err: unknown) =>
      err instanceof ActionError && err.code === "INVALID_INPUT",
  );
});

test("validateLandingUrl enforces https and blocks credentials, loopback, private, and metadata IPs", () => {
  const blocked = [
    "http://example.com/path",
    "https://user:pass@example.com/path",
    "https://127.0.0.1/admin",
    "https://localhost/admin",
    "https://[::1]/admin",
    "https://10.0.0.1/internal",
    "https://172.16.0.5/internal",
    "https://192.168.1.10/internal",
    "https://169.254.169.254/latest/meta-data",
    "https://metadata.google.internal/computeMetadata/v1/",
    "not-a-url",
  ];

  for (const candidate of blocked) {
    assert.throws(
      () => validateLandingUrl(candidate),
      (err: unknown) =>
        err instanceof ActionError && err.code === "INVALID_INPUT",
      `Expected landing URL to be rejected: ${candidate}`,
    );
  }
});

test("allowedLandingHosts treats whitespace-only as unset and enforces exact or subdomain matches when set", () => {
  assert.equal(parseAllowedLandingHosts(undefined), null);
  assert.equal(parseAllowedLandingHosts(""), null);
  assert.equal(parseAllowedLandingHosts("   \t\n  "), null);

  assert.equal(
    validateLandingUrl("https://docs.example.org/guide", "   "),
    "https://docs.example.org/guide",
  );

  const allowlist = "example.com, app.acme.test";
  assert.equal(
    validateLandingUrl("https://example.com/pricing", allowlist),
    "https://example.com/pricing",
  );
  assert.equal(
    validateLandingUrl("https://blog.example.com/post", allowlist),
    "https://blog.example.com/post",
  );
  assert.equal(
    validateLandingUrl("https://app.acme.test/signup", allowlist),
    "https://app.acme.test/signup",
  );

  assert.throws(
    () => validateLandingUrl("https://evil-example.com/phish", allowlist),
    (err: unknown) =>
      err instanceof ActionError && err.code === "INVALID_INPUT",
  );
  assert.throws(
    () => validateLandingUrl("https://other.org/landing", allowlist),
    (err: unknown) =>
      err instanceof ActionError && err.code === "INVALID_INPUT",
  );
  // Non-whitespace invalid allowlist fails closed
  assert.throws(
    () => validateLandingUrl("https://example.com/pricing", "*, /bad"),
    (err: unknown) =>
      err instanceof ActionError && err.code === "INVALID_INPUT",
  );
});

test("buildCaptureFormBaseUrl & buildCaptureFormUtmUrl normalize publicBaseUrl and fail closed when unset", () => {
  assert.equal(
    buildCaptureFormBaseUrl("early-access", "https://app.example.com///"),
    "https://app.example.com/p/f/early-access",
  );
  assert.equal(
    buildCaptureFormBaseUrl("demo", "https://example.com/portal/?ignored=1#h"),
    "https://example.com/portal/p/f/demo",
  );

  const built = buildCaptureFormUtmUrl({
    slug: "waitlist-2026",
    publicBaseUrl: "https://growth.example.com/",
    utmSource: "newsletter",
    utmMedium: "email",
    utmCampaign: "spring launch",
    utmContent: "hero cta",
  });
  assert.equal(
    built.builtUrl,
    "https://growth.example.com/p/f/waitlist-2026?utm_source=newsletter&utm_medium=email&utm_campaign=spring-launch&utm_content=hero-cta",
  );

  assert.throws(
    () => buildCaptureFormBaseUrl("waitlist-2026", undefined),
    (err: unknown) =>
      err instanceof ActionError && err.code === "INVALID_INPUT",
  );
  assert.throws(
    () => buildCaptureFormBaseUrl("INVALID_SLUG", "https://growth.example.com"),
    (err: unknown) =>
      err instanceof ActionError && err.code === "INVALID_INPUT",
  );
});

test("buildLandingUtmUrl and URL length bounds", () => {
  const built = buildLandingUtmUrl({
    landingUrl: "https://acme.example/demo?utm_source=old&keep=1",
    allowedLandingHosts: "acme.example",
    utmSource: "x",
    utmMedium: "social",
    utmCampaign: "launch",
  });
  assert.equal(
    built.builtUrl,
    "https://acme.example/demo?keep=1&utm_source=x&utm_medium=social&utm_campaign=launch",
  );

  assert.throws(
    () =>
      buildUtmUrl({
        baseUrl: `https://example.com/path?p=${"x".repeat(2000)}`,
        utmSource: "linkedin",
        utmMedium: "social",
        utmCampaign: "big-launch",
      }),
    (err: unknown) =>
      err instanceof ActionError && err.code === "INVALID_INPUT",
  );
});
