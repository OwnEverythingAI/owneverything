import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { verifyUnsubscribeToken } from "@owneverything/core";
import {
  buildRfc8058UnsubscribeHeaders,
  extractEmailDomain,
  isRootApexDomain,
  normalizePublicBaseUrl,
  renderCampaignEmailForRecipient,
  renderSubjectLine,
  renderTemplateHtml,
  renderTemplateText,
  sanitizeSubjectLine,
  validateBroadcastSubdomain,
} from "./templates.ts";

function makeUnsubscribeSecret(): string {
  return `v1:${randomBytes(32).toString("base64url")}`;
}

test("isRootApexDomain and validateBroadcastSubdomain enforce subdomain-only policy", () => {
  assert.equal(isRootApexDomain("example.com"), true);
  assert.equal(isRootApexDomain("nearmytown.com."), true);
  assert.equal(isRootApexDomain("example.co.uk"), true);
  assert.equal(isRootApexDomain("updates.example.com"), false);
  assert.equal(isRootApexDomain("digest.nearmytown.com"), false);
  assert.equal(isRootApexDomain("mail.example.co.uk"), false);

  const apexErr = validateBroadcastSubdomain("newsletter@nearmytown.com");
  assert.equal(apexErr.ok, false);

  const ccApexErr = validateBroadcastSubdomain("news@example.co.uk");
  assert.equal(ccApexErr.ok, false);

  const invalidErr = validateBroadcastSubdomain("localhost");
  assert.equal(invalidErr.ok, false);

  const validSub = validateBroadcastSubdomain("Digest@Digest.NearMyTown.com");
  assert.deepEqual(validSub, {
    ok: true,
    domainNormalized: "digest.nearmytown.com",
  });

  assert.equal(
    extractEmailDomain("News@Updates.Example.Com"),
    "updates.example.com",
  );
});

test("template rendering escapes HTML variables and sanitizes CRLF in subjects", () => {
  const vars = {
    first_name: '<script>alert("xss")</script>',
    town: "Golden\r\nBcc: victim@example.com",
  };

  assert.equal(
    renderTemplateText("Hello {{first_name}} in {{town}} {{missing}}", vars),
    'Hello <script>alert("xss")</script> in Golden\r\nBcc: victim@example.com ',
  );

  assert.equal(
    renderTemplateHtml("<p>Hello {{ first_name }}</p>", vars),
    "<p>Hello &lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;</p>",
  );

  const safeSubject = renderSubjectLine(
    "Weekend events in {{town}}\r\nX-Injected: yes",
    { town: "Golden\nCO" },
  );
  assert.equal(safeSubject, "Weekend events in Golden CO X-Injected: yes");
  assert.equal(/[\r\n]/.test(safeSubject), false);
  assert.throws(() => sanitizeSubjectLine("\r\n\t  "));

  const rendered = renderCampaignEmailForRecipient({
    subject: "Digest for {{town}}\n",
    previewText: "Top picks\r\nthis week",
    bodyText: "Hi {{first_name}}, welcome to {{town}}.",
    bodyHtml: "<p>Hi {{first_name}}, welcome to {{town}}.</p>",
    variables: { first_name: "Ada & Sam", town: "Boulder" },
  });
  assert.equal(rendered.subject, "Digest for Boulder");
  assert.equal(rendered.previewText, "Top picks this week");
  assert.equal(rendered.text, "Hi Ada & Sam, welcome to Boulder.");
  assert.equal(rendered.html, "<p>Hi Ada &amp; Sam, welcome to Boulder.</p>");

  const markdownFallback = renderCampaignEmailForRecipient({
    subject: "Hello",
    bodyMarkdown: "Hi {{first_name}}\n\nWelcome to {{town}}",
    variables: { first_name: "<b>Ada</b>", town: "Golden" },
    unsubscribeUrl: "https://app.example.test/p/u/tok1",
  });
  assert.match(markdownFallback.text, /Hi <b>Ada<\/b>/);
  assert.match(markdownFallback.text, /Unsubscribe: https:\/\/app\.example\.test\/p\/u\/tok1/);
  assert.match(markdownFallback.html ?? "", /<p>Hi &lt;b&gt;Ada&lt;\/b&gt;<\/p>/);
  assert.match(markdownFallback.html ?? "", /href="https:\/\/app\.example\.test\/p\/u\/tok1"/);
});

test("normalizePublicBaseUrl strips trailing slashes and rejects non-HTTPS in production", () => {
  assert.equal(
    normalizePublicBaseUrl("https://app.example.com///"),
    "https://app.example.com",
  );
  assert.equal(
    normalizePublicBaseUrl("https://app.example.com/subpath/"),
    "https://app.example.com/subpath",
  );
  assert.throws(() => normalizePublicBaseUrl("http://app.example.com"));
  assert.throws(() => normalizePublicBaseUrl("https://app.example.com/?x=1"));

  const prevEnv = process.env["NODE_ENV"];
  try {
    process.env["NODE_ENV"] = "production";
    assert.throws(() =>
      normalizePublicBaseUrl("http://localhost:3000/", {
        allowHttpInDev: true,
      }),
    );

    process.env["NODE_ENV"] = "test";
    assert.equal(
      normalizePublicBaseUrl("http://localhost:3000/", {
        allowHttpInDev: true,
      }),
      "http://localhost:3000",
    );
  } finally {
    if (prevEnv === undefined) delete process.env["NODE_ENV"];
    else process.env["NODE_ENV"] = prevEnv;
  }
});

test("buildRfc8058UnsubscribeHeaders mints verifiable List-Unsubscribe and List-Unsubscribe-Post headers", () => {
  const secret = makeUnsubscribeSecret();
  const headers = buildRfc8058UnsubscribeHeaders({
    organizationId: "org_golden",
    recipientEmail: "Reader@Example.COM",
    campaignId: "camp_123",
    publicBaseUrl: "https://mail.nearmytown.com///",
    unsubscribeSecret: secret,
    issuedAtSeconds: 1_700_000_000,
  });

  assert.equal(headers["List-Unsubscribe-Post"], "List-Unsubscribe=One-Click");
  const match = /^<(https:\/\/mail\.nearmytown\.com\/p\/u\/([^>]+))>$/.exec(
    headers["List-Unsubscribe"],
  );
  assert.ok(match, `unexpected List-Unsubscribe: ${headers["List-Unsubscribe"]}`);
  assert.equal(match[1]?.includes("//p/u/"), false);

  const token = decodeURIComponent(match[2]!);
  const verified = verifyUnsubscribeToken(token, {
    expectedOrganizationId: "org_golden",
    secretEnv: secret,
  });
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.equal(verified.claims.sub, "reader@example.com");
    assert.equal(verified.claims.scope, "marketing_all");
    assert.equal(verified.claims.cid, "camp_123");
  }
});
