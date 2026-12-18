import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { EmailSender } from "@owneverything/contracts";
import {
  DEFAULT_DKIM_SELECTORS,
  verifySenderDnsPreflight,
  type DnsResolver,
} from "./dns-preflight.ts";
import {
  domainsShareOrganizationalDomain,
  extractOrganizationalDomain,
  isApexOrRootDomain,
  isRootDomainAllowedForLane,
} from "./senders.ts";

test("verifySenderDnsPreflight passes on AgentMail exact DNS layout and queries mail.<domain> MX", async () => {
  const txtLookups: string[] = [];
  const mxLookups: string[] = [];
  const resolver: DnsResolver = {
    async resolveTxt(host) {
      txtLookups.push(host);
      if (host === "tryowneverything.com") {
        throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
      }
      if (host === "mail.tryowneverything.com") {
        return [["v=spf1 include:amazonses.com -all"]];
      }
      if (host === "agentmail._domainkey.tryowneverything.com") {
        return [["v=DKIM1; k=rsa; p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC"]];
      }
      if (host === "_dmarc.tryowneverything.com") {
        return [["v=DMARC1; p=none;"]];
      }
      throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    },
    async resolveMx(host) {
      mxLookups.push(host);
      if (host === "tryowneverything.com") {
        return [
          { exchange: "inbound-smtp.us-east-1.amazonaws.com", priority: 10 },
        ];
      }
      if (host === "mail.tryowneverything.com") {
        return [
          { exchange: "feedback-smtp.us-east-1.amazonses.com", priority: 10 },
        ];
      }
      return [];
    },
  };

  assert.equal(DEFAULT_DKIM_SELECTORS.includes("agentmail"), true);

  const res = await verifySenderDnsPreflight("tryowneverything.com", {
    providerKind: "agentmail",
    resolver,
  });
  assert.equal(res.ok, true);
  assert.equal(res.spf.ok, true);
  assert.deepEqual(res.spf.records, ["v=spf1 include:amazonses.com -all"]);
  assert.match(res.spf.detail ?? "", /mail\.tryowneverything\.com/);
  assert.equal(res.dkim.ok, true);
  assert.equal(res.dkim.detail, "Matched selector agentmail");
  assert.equal(res.dmarc.ok, true);
  assert.equal(res.mx.ok, true);
  assert.deepEqual(res.errors, []);

  // Verify mail.<domain> MX was actually checked alongside mail.<domain> SPF.
  assert.ok(mxLookups.includes("mail.tryowneverything.com"));
  assert.ok(mxLookups.includes("tryowneverything.com"));

  // With providerKind === "agentmail", only the agentmail selector is queried by default.
  const dkimLookups = txtLookups.filter((h) => h.includes("._domainkey."));
  assert.deepEqual(dkimLookups, ["agentmail._domainkey.tryowneverything.com"]);

  // Also passes when apex TXT returns non-SPF records (e.g. site verification).
  const resWithApexVerificationTxt = await verifySenderDnsPreflight(
    "tryowneverything.com",
    {
      providerKind: "agentmail",
      resolver: {
        ...resolver,
        async resolveTxt(host) {
          if (host === "tryowneverything.com") {
            return [["google-site-verification=abc123"]];
          }
          return resolver.resolveTxt(host);
        },
      },
    },
  );
  assert.equal(resWithApexVerificationTxt.ok, true);
  assert.equal(resWithApexVerificationTxt.spf.ok, true);
  assert.equal(resWithApexVerificationTxt.dkim.ok, true);
});

test("verifySenderDnsPreflight blocks misconfigured AgentMail MAIL FROM, unrelated DKIM selectors, and transient DNS errors", async () => {
  // 1. Strict apex SPF + permissive mail.<domain> SPF must FAIL for AgentMail.
  const strictApexPermissiveMailFrom = await verifySenderDnsPreflight(
    "trybrand.test",
    {
      providerKind: "agentmail",
      resolver: {
        async resolveTxt(host) {
          if (host === "trybrand.test") return [["v=spf1 -all"]];
          if (host === "mail.trybrand.test") {
            return [["v=spf1 include:amazonses.com +all"]];
          }
          if (host === "agentmail._domainkey.trybrand.test") {
            return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
          }
          if (host === "_dmarc.trybrand.test") {
            return [["v=DMARC1; p=quarantine"]];
          }
          return [];
        },
        async resolveMx(host) {
          if (host === "trybrand.test") {
            return [
              { exchange: "inbound-smtp.us-east-1.amazonaws.com", priority: 10 },
            ];
          }
          if (host === "mail.trybrand.test") {
            return [
              { exchange: "feedback-smtp.us-east-1.amazonses.com", priority: 10 },
            ];
          }
          return [];
        },
      },
    },
  );
  assert.equal(strictApexPermissiveMailFrom.ok, false);
  assert.equal(strictApexPermissiveMailFrom.spf.ok, false);
  assert.ok(
    strictApexPermissiveMailFrom.errors.includes("SPF record allows +all/all"),
  );

  // 2. Missing mail.<domain> MX must FAIL when custom MAIL FROM SPF is used.
  const missingMailFromMx = await verifySenderDnsPreflight("trybrand.test", {
    providerKind: "agentmail",
    resolver: {
      async resolveTxt(host) {
        if (host === "trybrand.test") {
          throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
        }
        if (host === "mail.trybrand.test") {
          return [["v=spf1 include:amazonses.com -all"]];
        }
        if (host === "agentmail._domainkey.trybrand.test") {
          return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
        }
        if (host === "_dmarc.trybrand.test") {
          return [["v=DMARC1; p=quarantine"]];
        }
        return [];
      },
      async resolveMx(host) {
        if (host === "trybrand.test") {
          return [
            { exchange: "inbound-smtp.us-east-1.amazonaws.com", priority: 10 },
          ];
        }
        return [];
      },
    },
  });
  assert.equal(missingMailFromMx.ok, false);
  assert.equal(missingMailFromMx.spf.ok, false);
  assert.ok(
    missingMailFromMx.errors.includes("Custom MAIL FROM MX record missing"),
  );

  // 3. Missing agentmail._domainkey must FAIL even if google._domainkey is present.
  const wrongDkimSelector = await verifySenderDnsPreflight("trybrand.test", {
    providerKind: "agentmail",
    resolver: {
      async resolveTxt(host) {
        if (host === "trybrand.test") return [["v=spf1 -all"]];
        if (host === "mail.trybrand.test") {
          return [["v=spf1 include:amazonses.com -all"]];
        }
        if (host === "google._domainkey.trybrand.test") {
          return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
        }
        if (host === "_dmarc.trybrand.test") {
          return [["v=DMARC1; p=quarantine"]];
        }
        throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      },
      async resolveMx(host) {
        if (host === "trybrand.test" || host === "mail.trybrand.test") {
          return [{ exchange: "mx.trybrand.test", priority: 10 }];
        }
        return [];
      },
    },
  });
  assert.equal(wrongDkimSelector.ok, false);
  assert.equal(wrongDkimSelector.dkim.ok, false);
  assert.ok(wrongDkimSelector.errors.includes("DKIM record missing"));

  // 4. Transient apex TXT errors (ETIMEDOUT / ESERVFAIL) must NEVER fall back
  //    to mail.<domain>, even for AgentMail or SES, and unspecified providerKind
  //    must NOT enable custom MAIL FROM fallback.
  for (const [providerKind, errCode] of [
    ["resend", "ETIMEDOUT"],
    ["agentmail", "ETIMEDOUT"],
    ["ses", "ESERVFAIL"],
  ] as const) {
    const transientApex = await verifySenderDnsPreflight("trybrand.test", {
      providerKind,
      resolver: {
        async resolveTxt(host) {
          if (host === "trybrand.test") {
            throw Object.assign(new Error(errCode), { code: errCode });
          }
          if (host === "mail.trybrand.test") {
            return [["v=spf1 include:amazonses.com -all"]];
          }
          if (host.includes("._domainkey.")) {
            return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
          }
          if (host === "_dmarc.trybrand.test") {
            return [["v=DMARC1; p=quarantine"]];
          }
          return [];
        },
        async resolveMx() {
          return [{ exchange: "mx.trybrand.test", priority: 10 }];
        },
      },
    });
    assert.equal(transientApex.ok, false);
    assert.equal(transientApex.spf.ok, false);
    assert.ok(transientApex.errors.includes(`SPF lookup failed (${errCode})`));
  }

  // Unspecified providerKind does NOT fall back to mail.<domain> SPF.
  const unspecifiedProviderNoFallback = await verifySenderDnsPreflight(
    "trybrand.test",
    {
      resolver: {
        async resolveTxt(host) {
          if (host === "trybrand.test") {
            throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
          }
          if (host === "mail.trybrand.test") {
            return [["v=spf1 include:amazonses.com -all"]];
          }
          if (host === "default._domainkey.trybrand.test") {
            return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
          }
          if (host === "_dmarc.trybrand.test") {
            return [["v=DMARC1; p=quarantine"]];
          }
          throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        },
        async resolveMx() {
          return [{ exchange: "mx.trybrand.test", priority: 10 }];
        },
      },
    },
  );
  assert.equal(unspecifiedProviderNoFallback.ok, false);
  assert.equal(unspecifiedProviderNoFallback.spf.ok, false);

  // Transient DMARC lookup error must NOT pass via organizational-domain fallback.
  const transientDmarc = await verifySenderDnsPreflight("sub.brand.test", {
    providerKind: "agentmail",
    resolver: {
      async resolveTxt(host) {
        if (host === "sub.brand.test") return [["v=spf1 -all"]];
        if (host === "agentmail._domainkey.sub.brand.test") {
          return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
        }
        if (host === "_dmarc.sub.brand.test") {
          throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
        }
        if (host === "_dmarc.brand.test") {
          return [["v=DMARC1; p=reject"]];
        }
        throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      },
      async resolveMx(host) {
        if (host === "sub.brand.test") {
          return [{ exchange: "mx.sub.brand.test", priority: 10 }];
        }
        return [];
      },
    },
  });
  assert.equal(transientDmarc.ok, false);
  assert.equal(transientDmarc.dmarc.ok, false);
  assert.ok(transientDmarc.errors.includes("DMARC lookup failed (ETIMEDOUT)"));

  // 5. Sender on mail.<domain> itself verifies directly on mail.<domain> (no mail.mail.<domain>).
  const mailSubdomainSender = await verifySenderDnsPreflight("mail.brand.test", {
    providerKind: "agentmail",
    resolver: {
      async resolveTxt(host) {
        assert.notEqual(host, "mail.mail.brand.test");
        if (host === "mail.brand.test") {
          return [["v=spf1 include:amazonses.com -all"]];
        }
        if (host === "agentmail._domainkey.mail.brand.test") {
          return [["v=DKIM1; k=rsa; p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
        }
        if (host === "_dmarc.brand.test") {
          return [["v=DMARC1; p=quarantine"]];
        }
        throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      },
      async resolveMx(host) {
        if (host === "mail.brand.test") {
          return [{ exchange: "feedback-smtp.us-east-1.amazonses.com", priority: 10 }];
        }
        return [];
      },
    },
  });
  assert.equal(mailSubdomainSender.ok, true);
});

test("PSL domain policy handles full public suffixes (including com.my), lane guard, and pre-migration EmailSender receipts", () => {
  assert.equal(extractOrganizationalDomain("owneverything.ai"), "owneverything.ai");
  assert.equal(extractOrganizationalDomain("app.owneverything.ai"), "owneverything.ai");
  assert.equal(
    extractOrganizationalDomain("oehq.owneverything.cloud"),
    "owneverything.cloud",
  );
  assert.equal(extractOrganizationalDomain("mail.acme.co.uk"), "acme.co.uk");
  assert.equal(extractOrganizationalDomain("brand.com.my"), "brand.com.my");
  assert.equal(extractOrganizationalDomain("sub.brand.com.my"), "brand.com.my");
  assert.equal(extractOrganizationalDomain("127.0.0.1"), null);
  assert.equal(extractOrganizationalDomain("localhost"), null);

  assert.equal(isApexOrRootDomain("tryowneverything.com"), true);
  assert.equal(isApexOrRootDomain("hello.tryowneverything.com"), false);
  assert.equal(isApexOrRootDomain("brand.com.my"), true);
  assert.equal(isApexOrRootDomain("sub.brand.com.my"), false);
  assert.equal(isApexOrRootDomain("acme.co.uk"), true);
  assert.equal(isApexOrRootDomain("out.acme.co.uk"), false);

  assert.equal(
    domainsShareOrganizationalDomain("owneverything.ai", "app.owneverything.ai"),
    true,
  );
  assert.equal(
    domainsShareOrganizationalDomain("tryowneverything.com", "owneverything.ai"),
    false,
  );
  assert.equal(
    domainsShareOrganizationalDomain("brand.com.my", "sub.brand.com.my"),
    true,
  );

  assert.equal(
    isRootDomainAllowedForLane({
      mailLane: "outbound_1to1",
      isRootDomain: true,
      dedicatedSecondaryDomain: false,
    }),
    false,
  );
  assert.equal(
    isRootDomainAllowedForLane({
      mailLane: "outbound_1to1",
      isRootDomain: true,
      dedicatedSecondaryDomain: true,
    }),
    true,
  );
  assert.equal(
    isRootDomainAllowedForLane({
      mailLane: "broadcast_bulk",
      isRootDomain: true,
      dedicatedSecondaryDomain: true,
    }),
    false,
  );
  assert.equal(
    isRootDomainAllowedForLane({
      mailLane: "transactional",
      isRootDomain: true,
      dedicatedSecondaryDomain: false,
    }),
    true,
  );

  // Historical pre-migration receipt lacking `dedicatedSecondaryDomain` parses with default false.
  const now = new Date().toISOString();
  const parsedLegacyReceipt = EmailSender.parse({
    id: randomUUID(),
    senderKey: "legacy:sender",
    module: "outbound",
    fromAddress: "alex@out.example.com",
    domain: "out.example.com",
    mailLane: "outbound_1to1",
    providerKind: "agentmail",
    transport: "email.outbound",
    isRootDomain: false,
    status: "active",
    dailyCap: 10,
    rampStage: 1,
    sentCountTotal: 0,
    bouncedCountTotal: 0,
    complainedCountTotal: 0,
    dnsCheckedAt: now,
    dnsStatus: null,
    circuitBreakerReason: null,
    version: 1,
    createdAt: now,
    updatedAt: now,
  });
  assert.equal(parsedLegacyReceipt.dedicatedSecondaryDomain, false);
});

test("verifySenderDnsPreflight passes on Resend exact send.<domain> layout and queries resend selector by default", async () => {
  const txtLookups: string[] = [];
  const mxLookups: string[] = [];
  const resolver: DnsResolver = {
    async resolveTxt(host) {
      txtLookups.push(host);
      if (host === "updates.example.com") {
        throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
      }
      if (host === "send.updates.example.com") {
        return [["v=spf1 include:_spf.forge.rmta.net ~all"]];
      }
      if (host === "resend._domainkey.updates.example.com") {
        return [["p=MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQC"]];
      }
      if (host === "_dmarc.updates.example.com") {
        throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      }
      if (host === "_dmarc.example.com") {
        return [["v=DMARC1; p=none;"]];
      }
      throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
    },
    async resolveMx(host) {
      mxLookups.push(host);
      if (host === "updates.example.com") {
        throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
      }
      if (host === "send.updates.example.com") {
        return [{ exchange: "feedback.forge.rmta.net", priority: 10 }];
      }
      return [];
    },
  };

  const res = await verifySenderDnsPreflight("updates.example.com", {
    providerKind: "resend",
    resolver,
  });
  assert.equal(res.ok, true);
  assert.equal(res.spf.ok, true);
  assert.deepEqual(res.spf.records, [
    "v=spf1 include:_spf.forge.rmta.net ~all",
  ]);
  assert.match(res.spf.detail ?? "", /send\.updates\.example\.com/);
  assert.equal(res.dkim.ok, true);
  assert.equal(res.dkim.detail, "Matched selector resend");
  assert.equal(res.dmarc.ok, true);
  assert.equal(res.mx.ok, true);
  assert.deepEqual(res.mx.records, ["feedback.forge.rmta.net"]);
  assert.match(res.mx.detail ?? "", /send\.updates\.example\.com/);
  assert.deepEqual(res.errors, []);

  assert.ok(mxLookups.includes("send.updates.example.com"));
  assert.ok(mxLookups.includes("updates.example.com"));

  // With providerKind === "resend", only the resend selector is queried by default.
  const dkimLookups = txtLookups.filter((h) => h.includes("._domainkey."));
  assert.deepEqual(dkimLookups, ["resend._domainkey.updates.example.com"]);
});

test("verifySenderDnsPreflight blocks misconfigured Resend send.<domain>, transient MX errors, and avoids send.send.<domain>", async () => {
  // 1. Permissive +all on send.<domain> fails even with strict apex SPF.
  const permissiveSendSpf = await verifySenderDnsPreflight(
    "updates.example.test",
    {
      providerKind: "resend",
      resolver: {
        async resolveTxt(host) {
          if (host === "updates.example.test") return [["v=spf1 -all"]];
          if (host === "send.updates.example.test") {
            return [["v=spf1 include:amazonses.com +all"]];
          }
          if (host === "resend._domainkey.updates.example.test") {
            return [["p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
          }
          if (host === "_dmarc.example.test") {
            return [["v=DMARC1; p=quarantine"]];
          }
          throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        },
        async resolveMx(host) {
          if (host === "send.updates.example.test") {
            return [{ exchange: "feedback.forge.rmta.net", priority: 10 }];
          }
          throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
        },
      },
    },
  );
  assert.equal(permissiveSendSpf.ok, false);
  assert.equal(permissiveSendSpf.spf.ok, false);
  assert.ok(permissiveSendSpf.errors.includes("SPF record allows +all/all"));

  // 2. Missing MX on send.<domain> fails both SPF custom MAIL FROM and MX.
  const missingSendMx = await verifySenderDnsPreflight("updates.example.test", {
    providerKind: "resend",
    resolver: {
      async resolveTxt(host) {
        if (host === "updates.example.test") {
          throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
        }
        if (host === "send.updates.example.test") {
          return [["v=spf1 include:_spf.forge.rmta.net ~all"]];
        }
        if (host === "resend._domainkey.updates.example.test") {
          return [["p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
        }
        if (host === "_dmarc.example.test") {
          return [["v=DMARC1; p=none"]];
        }
        throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
      },
      async resolveMx() {
        return [];
      },
    },
  });
  assert.equal(missingSendMx.ok, false);
  assert.equal(missingSendMx.spf.ok, false);
  assert.equal(missingSendMx.mx.ok, false);
  assert.ok(missingSendMx.errors.includes("Custom MAIL FROM MX record missing"));

  // 3. Transient apex MX error (ETIMEDOUT) must NOT fall back to send.<domain> MX.
  const transientApexMx = await verifySenderDnsPreflight(
    "updates.example.test",
    {
      providerKind: "resend",
      resolver: {
        async resolveTxt(host) {
          if (host === "updates.example.test") {
            throw Object.assign(new Error("ENODATA"), { code: "ENODATA" });
          }
          if (host === "send.updates.example.test") {
            return [["v=spf1 include:_spf.forge.rmta.net ~all"]];
          }
          if (host === "resend._domainkey.updates.example.test") {
            return [["p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
          }
          if (host === "_dmarc.example.test") {
            return [["v=DMARC1; p=none"]];
          }
          throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        },
        async resolveMx(host) {
          if (host === "updates.example.test") {
            throw Object.assign(new Error("ETIMEDOUT"), { code: "ETIMEDOUT" });
          }
          if (host === "send.updates.example.test") {
            return [{ exchange: "feedback.forge.rmta.net", priority: 10 }];
          }
          return [];
        },
      },
    },
  );
  assert.equal(transientApexMx.ok, false);
  assert.equal(transientApexMx.mx.ok, false);
  assert.ok(transientApexMx.errors.includes("MX lookup failed (ETIMEDOUT)"));

  // 4. Sender on send.<domain> itself verifies directly without checking send.send.<domain>.
  const sendSubdomainSender = await verifySenderDnsPreflight(
    "send.example.test",
    {
      providerKind: "resend",
      resolver: {
        async resolveTxt(host) {
          assert.notEqual(host, "send.send.example.test");
          if (host === "send.example.test") {
            return [["v=spf1 include:_spf.forge.rmta.net ~all"]];
          }
          if (host === "resend._domainkey.send.example.test") {
            return [["p=MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A"]];
          }
          if (host === "_dmarc.example.test") {
            return [["v=DMARC1; p=none"]];
          }
          throw Object.assign(new Error("ENOTFOUND"), { code: "ENOTFOUND" });
        },
        async resolveMx(host) {
          if (host === "send.example.test") {
            return [{ exchange: "feedback.forge.rmta.net", priority: 10 }];
          }
          return [];
        },
      },
    },
  );
  assert.equal(sendSubdomainSender.ok, true);
});
