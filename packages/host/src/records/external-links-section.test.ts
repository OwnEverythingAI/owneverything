import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  ExternalAppView,
  WorkspaceExternalLink,
} from "@owneverything/contracts";
import {
  ExternalLinksCardList,
  ExternalLinksSection,
  badgeToneClassName,
  formatExternalLinkMetadata,
  sanitizeExternalDeepLinkUrl,
} from "./external-links-section.tsx";
import {
  resolveIntegrationNavLinks,
  sanitizeInternalNavPath,
} from "../shell/workspace-shell.tsx";

test("sanitizeExternalDeepLinkUrl accepts valid http and https URLs", () => {
  assert.equal(
    sanitizeExternalDeepLinkUrl("https://app.documenso.com/documents/42?tab=audit#top"),
    "https://app.documenso.com/documents/42?tab=audit#top",
  );
  assert.equal(
    sanitizeExternalDeepLinkUrl("http://localhost:3000/bookings/abc"),
    "http://localhost:3000/bookings/abc",
  );
  assert.equal(
    sanitizeExternalDeepLinkUrl("  https://cal.com/team/demo  "),
    "https://cal.com/team/demo",
  );
});

test("sanitizeExternalDeepLinkUrl rejects dangerous schemes, relative paths, and invalid values", () => {
  const rejected = [
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "java\tscript:alert(1)",
    "java\nscript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "file:///etc/passwd",
    "ftp://files.example.com/report.pdf",
    "/documents/123",
    "//evil.example/phish",
    "https://example.com/\nheader",
    "https://",
    "not a url",
    "",
    "   ",
    null,
    undefined,
  ] as const;

  for (const candidate of rejected) {
    assert.equal(
      sanitizeExternalDeepLinkUrl(candidate),
      null,
      `Expected ${JSON.stringify(candidate)} to be rejected`,
    );
  }
});

test("badgeToneClassName maps all badge tones to design-system label chips", () => {
  assert.equal(badgeToneClassName("neutral"), "label-chip label-gray");
  assert.equal(badgeToneClassName("info"), "label-chip label-blue");
  assert.equal(badgeToneClassName("success"), "label-chip label-green");
  assert.equal(badgeToneClassName("warning"), "label-chip label-yellow");
  assert.equal(badgeToneClassName("danger"), "label-chip label-red");
  assert.equal(badgeToneClassName(undefined), "label-chip label-gray");
  assert.equal(badgeToneClassName(null), "label-chip label-gray");
  assert.equal(badgeToneClassName("unknown"), "label-chip label-gray");
});

test("formatExternalLinkMetadata formats up to 4 scalar highlights and skips non-scalars", () => {
  const highlights = formatExternalLinkMetadata({
    recipientEmail: "alex@example.com",
    nestedObject: { ignored: true },
    tags: ["ignored"],
    emptyString: "   ",
    nullValue: null,
    undefinedValue: undefined,
    badNumber: Number.NaN,
    signed_count: 2,
    auto_remind: true,
    "expires-on": "2026-12-31",
    fifthEntry: "should be capped",
  });

  assert.deepEqual(highlights, [
    { key: "recipientEmail", label: "Recipient email", value: "alex@example.com" },
    { key: "signed_count", label: "Signed count", value: "2" },
    { key: "auto_remind", label: "Auto remind", value: "Yes" },
    { key: "expires-on", label: "Expires on", value: "2026-12-31" },
  ]);
});

test("formatExternalLinkMetadata handles false booleans, truncation, and empty inputs", () => {
  const longText = "a".repeat(100);
  const highlights = formatExternalLinkMetadata({
    completed: false,
    summary: longText,
  });

  assert.equal(highlights.length, 2);
  assert.deepEqual(highlights[0], {
    key: "completed",
    label: "Completed",
    value: "No",
  });
  assert.equal(highlights[1]?.label, "Summary");
  assert.equal(highlights[1]?.value.length, 80);
  assert.ok(highlights[1]?.value.endsWith("…"));

  assert.deepEqual(formatExternalLinkMetadata(null), []);
  assert.deepEqual(formatExternalLinkMetadata(undefined), []);
  assert.deepEqual(formatExternalLinkMetadata({}, 4), []);
  assert.deepEqual(formatExternalLinkMetadata({ a: "b" }, 0), []);
});

test("sanitizeInternalNavPath only accepts safe single-slash relative paths", () => {
  assert.equal(sanitizeInternalNavPath("/documents"), "/documents");
  assert.equal(sanitizeInternalNavPath("/catalog"), "/catalog");
  assert.equal(sanitizeInternalNavPath("//evil.example/x"), null);
  assert.equal(sanitizeInternalNavPath("/../secret"), null);
  assert.equal(sanitizeInternalNavPath("/documents?x=1"), null);
  assert.equal(sanitizeInternalNavPath("javascript:alert(1)"), null);
  assert.equal(sanitizeInternalNavPath("https://example.com"), null);
  assert.equal(sanitizeInternalNavPath(""), null);
});

function makeV2App(overrides: {
  id: string;
  slug: string;
  enabled?: boolean;
  baseUrl?: string | null;
  defaultBaseUrl?: string;
  navLink?: { label: string; path?: string; urlTemplate?: string };
}): ExternalAppView {
  const now = "2026-12-07T00:00:00.000Z";
  return {
    id: overrides.id,
    slug: overrides.slug,
    name: overrides.slug,
    version: "1.0.0",
    description: "",
    category: "extensions",
    agentId: `agent-${overrides.slug}`,
    manifestUrl: null,
    manifest: {
      schemaVersion: 2,
      id: overrides.slug,
      name: overrides.slug,
      version: "1.0.0",
      description: "",
      instance: {
        ...(overrides.defaultBaseUrl
          ? { defaultBaseUrl: overrides.defaultBaseUrl }
          : {}),
        baseUrlEditable: true,
      },
      connection: { kind: "none", fields: [] },
      ...(overrides.navLink ? { ui: { navLink: overrides.navLink } } : {}),
      subscribes: [],
      requestedActions: [],
      setupSchema: [],
      webhookTimeoutMs: 10_000,
      credentialTtlSeconds: 300,
    },
    state: overrides.enabled === false ? "disabled" : "enabled",
    enabled: overrides.enabled ?? true,
    configured: true,
    config: {},
    secretKeys: [],
    hasWebhookSecret: false,
    webhookSecretVersion: 0,
    autonomyPolicy: {
      read: "auto",
      internal_write: "auto",
      external_effect: "approve",
      admin: "approve",
      actionOverrides: {},
    },
    capabilities: [],
    subscribes: [],
    setupSchema: [],
    registeredBy: "user-1",
    responsibleUserId: "user-1",
    healthStatus: "healthy",
    lastHealthCheckAt: now,
    lastHealthError: null,
    rowVersion: 1,
    createdAt: now,
    updatedAt: now,
    schemaVersion: 2,
    baseUrl: overrides.baseUrl ?? null,
  };
}

test("resolveIntegrationNavLinks resolves enabled v2 external and internal nav links and drops unsafe entries", () => {
  const apps: ExternalAppView[] = [
    makeV2App({
      id: "00000000-0000-4000-8000-000000000001",
      slug: "documenso",
      baseUrl: "https://sign.example.com/",
      navLink: { label: "Documenso", urlTemplate: "{{baseUrl}}/documents" },
    }),
    makeV2App({
      id: "00000000-0000-4000-8000-000000000002",
      slug: "calcom",
      navLink: { label: "Cal.com", urlTemplate: "https://app.cal.com/bookings" },
    }),
    makeV2App({
      id: "00000000-0000-4000-8000-000000000003",
      slug: "docs-bridge",
      navLink: { label: "Docs bridge", path: "/documents" },
    }),
    makeV2App({
      id: "00000000-0000-4000-8000-000000000004",
      slug: "disabled-app",
      enabled: false,
      navLink: { label: "Disabled", urlTemplate: "https://disabled.example.com" },
    }),
    makeV2App({
      id: "00000000-0000-4000-8000-000000000005",
      slug: "xss-app",
      navLink: { label: "Unsafe", urlTemplate: "javascript:alert(1)" },
    }),
    makeV2App({
      id: "00000000-0000-4000-8000-000000000006",
      slug: "missing-base",
      navLink: { label: "No base", urlTemplate: "{{baseUrl}}/home" },
    }),
  ];

  assert.deepEqual(resolveIntegrationNavLinks(apps), [
    {
      kind: "external",
      id: "00000000-0000-4000-8000-000000000001",
      slug: "documenso",
      label: "Documenso",
      href: "https://sign.example.com/documents",
    },
    {
      kind: "external",
      id: "00000000-0000-4000-8000-000000000002",
      slug: "calcom",
      label: "Cal.com",
      href: "https://app.cal.com/bookings",
    },
    {
      kind: "internal",
      id: "00000000-0000-4000-8000-000000000003",
      slug: "docs-bridge",
      label: "Docs bridge",
      path: "/documents",
    },
  ]);
});

test("ExternalLinksSection hides silently in demo mode without actions", () => {
  const html = renderToStaticMarkup(
    createElement(ExternalLinksSection, {
      module: "crm",
      recordType: "deal",
      recordId: "deal-1",
      actions: undefined,
    }),
  );
  assert.equal(html, "");
});

test("ExternalLinksCardList renders cards with sanitized deep links and omits unsafe URLs", () => {
  const now = "2026-12-07T00:00:00.000Z";
  const links: WorkspaceExternalLink[] = [
    {
      id: "00000000-0000-4000-8000-000000000010",
      organizationId: "org-1",
      module: "crm",
      recordType: "deal",
      recordId: "deal-1",
      externalAppId: "00000000-0000-4000-8000-000000000001",
      externalAppSlug: "documenso",
      externalType: "envelope",
      externalId: "env-42",
      title: "Master Services Agreement",
      status: "Signed",
      badgeTone: "success",
      deepLinkUrl: "https://sign.example.com/envelopes/42",
      metadata: {
        signerEmail: "buyer@example.com",
        pages: 12,
      },
      createdAt: now,
      updatedAt: now,
    },
    {
      id: "00000000-0000-4000-8000-000000000011",
      organizationId: "org-1",
      module: "crm",
      recordType: "deal",
      recordId: "deal-1",
      externalAppId: "00000000-0000-4000-8000-000000000002",
      externalType: "booking",
      externalId: "bk-99",
      title: "Kickoff Call",
      status: "Cancelled",
      badgeTone: "danger",
      deepLinkUrl: "javascript:alert(1)",
      metadata: {},
      createdAt: now,
      updatedAt: now,
    },
  ];

  const html = renderToStaticMarkup(
    createElement(ExternalLinksCardList, { links }),
  );

  assert.match(html, /class="workspace-record-section"/);
  assert.match(html, /documenso/);
  assert.match(html, /Master Services Agreement/);
  assert.match(html, /label-chip label-green/);
  assert.match(html, /Signed/);
  assert.match(html, /Signer email/);
  assert.match(html, /buyer@example\.com/);
  assert.match(
    html,
    /href="https:\/\/sign\.example\.com\/envelopes\/42"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/,
  );
  // Falls back to externalType when externalAppSlug is absent
  assert.match(html, /booking/);
  assert.match(html, /label-chip label-red/);
  // Never renders javascript: URLs
  assert.doesNotMatch(html, /javascript:/);
});
