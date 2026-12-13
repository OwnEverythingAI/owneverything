import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  CONSUMER_EMAIL_DOMAINS,
  SYSTEM_SENDER_PREFIXES,
  canMatchDomainReply,
  classifyReplySnippet,
  matchReplyEnrollments,
  normalizeDomain,
  normalizeEmailAddress,
  resolveInboundSender,
} from "./reply-matcher.ts";

describe("outbound reply-matcher", () => {
  it("normalizes email addresses and domains with trailing dots and uppercase", () => {
    assert.equal(
      normalizeEmailAddress("Ada Lovelace <Ada@Example.COM.>"),
      "ada@example.com",
    );
    assert.equal(normalizeEmailAddress(null), null);
    assert.equal(normalizeDomain("  SUB.Example.COM.. "), "sub.example.com");
    assert.equal(normalizeDomain(null), null);
  });

  it("excludes expanded CONSUMER_EMAIL_DOMAINS and SYSTEM_SENDER_PREFIXES on domain matches", () => {
    for (const domain of [
      "gmail.com",
      "yahoo.co.uk",
      "outlook.com",
      "hotmail.fr",
      "icloud.com",
      "proton.me",
      "tuta.io",
      "gmx.de",
      "web.de",
      "privaterelay.appleid.com",
      "duck.com",
      "mozmail.com",
    ]) {
      assert.equal(CONSUMER_EMAIL_DOMAINS.has(domain), true);
      assert.equal(
        canMatchDomainReply({
          fromAddress: `someone@${domain}`,
          fromDomain: domain,
          stopOnDomainReply: true,
        }),
        false,
      );
    }

    for (const prefix of SYSTEM_SENDER_PREFIXES) {
      assert.equal(
        canMatchDomainReply({
          fromAddress: `${prefix}acme.com`,
          fromDomain: "acme.com",
          stopOnDomainReply: true,
        }),
        false,
      );
    }

    assert.equal(
      canMatchDomainReply({
        fromAddress: "colleague@acme.com",
        fromDomain: "acme.com",
        stopOnDomainReply: true,
      }),
      true,
    );
  });

  it("handles fromAddress === null safely: matches thread_header but skips exact_email and domain", () => {
    const candidates = [
      {
        enrollmentId: "11111111-1111-4111-8111-111111111111",
        sequenceId: "22222222-2222-4222-8222-222222222222",
        recipientNormalized: "prospect@acme.com",
        recipientDomain: "acme.com",
        stopOnReply: true,
        stopOnDomainReply: true,
        knownInternetMessageIds: ["<msg-1@outreach.test>"],
        knownProviderThreadIds: ["thr-1"],
      },
    ];

    const sender = resolveInboundSender({
      from: "Undisclosed Sender",
      fromAddress: null,
      fromDomain: null,
    });
    assert.deepEqual(sender, { fromAddress: null, fromDomain: null });

    // Priority 1 thread_header succeeds even when fromAddress === null
    const threadRes = matchReplyEnrollments(
      {
        from: "Undisclosed",
        fromAddress: null,
        fromDomain: null,
        inReplyTo: "<msg-1@outreach.test>",
        references: [],
        providerThreadId: null,
      },
      candidates,
    );
    assert.equal(threadRes.matchKind, "thread_header");
    assert.deepEqual(threadRes.matchedEnrollmentIds, [
      "11111111-1111-4111-8111-111111111111",
    ]);

    // Without thread headers and with fromAddress === null, does not crash or false-match
    const noMatch = matchReplyEnrollments(
      {
        from: "Undisclosed",
        fromAddress: null,
        fromDomain: null,
        inReplyTo: null,
        references: [],
        providerThreadId: null,
      },
      candidates,
    );
    assert.equal(noMatch.matchKind, "none");
    assert.deepEqual(noMatch.matchedEnrollmentIds, []);
  });

  it("ignores own outbound mailbox echoes to prevent self-halt loops", () => {
    const res = matchReplyEnrollments(
      {
        fromAddress: "alex@outreach.test",
        fromDomain: "outreach.test",
        inReplyTo: "<msg-1@outreach.test>",
        references: [],
        providerThreadId: null,
        ownMailboxAddresses: ["Alex@Outreach.TEST"],
      },
      [
        {
          enrollmentId: "11111111-1111-4111-8111-111111111111",
          sequenceId: "22222222-2222-4222-8222-222222222222",
          recipientNormalized: "prospect@acme.com",
          recipientDomain: "acme.com",
          stopOnReply: true,
          stopOnDomainReply: true,
          knownInternetMessageIds: ["<msg-1@outreach.test>"],
          knownProviderThreadIds: [],
        },
      ],
    );
    assert.equal(res.matchKind, "none");
    assert.deepEqual(res.matchedEnrollmentIds, []);
  });

  it("classifies reply snippets deterministically", () => {
    assert.equal(
      classifyReplySnippet("Re: Intro", "Please unsubscribe me from your list"),
      "unsubscribe_request",
    );
    assert.equal(
      classifyReplySnippet("Automatic reply: OOO", "I am out of office until Monday"),
      "out_of_office",
    );
    assert.equal(
      classifyReplySnippet("Re: Demo", "Can we schedule a time next Tuesday?"),
      "meeting_request",
    );
    assert.equal(
      classifyReplySnippet("Re: Question", "Sounds good, tell me more"),
      "interested",
    );
  });
});
