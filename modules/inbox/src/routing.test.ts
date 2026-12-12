import { test } from "node:test";
import assert from "node:assert/strict";
import { ActionError } from "@owneverything/core";
import type { MailboxAliasRule } from "@owneverything/contracts";
import {
  enforceMailboxAliasLimit,
  extractEmailAddresses,
  isMailboxOwnedAddress,
  matchAliasRule,
} from "./routing.ts";

const rule = (
  overrides: Partial<MailboxAliasRule> & { id: string; pattern: string; label: string },
): MailboxAliasRule => ({
  priority: 100,
  enabled: true,
  ...overrides,
});

test("extractEmailAddresses strips display names, deduplicates, and lowercases", () => {
  const addresses = extractEmailAddresses({
    to: ['"Sponsors, Team" <Sponsors@Example.COM>', "hosts@example.com"],
    deliveredTo: "sponsors@example.com",
    cc: ["VIP <Sponsors+VIP@example.com>"],
  });
  assert.deepEqual(addresses, [
    "sponsors@example.com",
    "hosts@example.com",
    "sponsors+vip@example.com",
  ]);
});

test("matchAliasRule respects priority, id tie-break, enabled flag, and exact vs local-part +tag", () => {
  const rules: MailboxAliasRule[] = [
    rule({
      id: "00000000-0000-4000-8000-000000000003",
      pattern: "sponsors",
      label: "sponsors-general",
      priority: 50,
    }),
    rule({
      id: "00000000-0000-4000-8000-000000000001",
      pattern: "sponsors@example.com",
      label: "sponsors-exact",
      priority: 10,
    }),
    rule({
      id: "00000000-0000-4000-8000-000000000002",
      pattern: "disabled@example.com",
      label: "disabled",
      priority: 1,
      enabled: false,
    }),
  ];

  // Disabled rule is skipped; exact rule at priority 10 wins over local-part at 50.
  const exact = matchAliasRule(rules, {
    to: ["disabled@example.com", "Sponsors <sponsors@example.com>"],
  });
  assert.equal(exact?.rule.label, "sponsors-exact");
  assert.equal(exact?.matchedAddress, "sponsors@example.com");

  // Local-part matches +tag subaddressing on any domain when mailboxDomain is omitted; does not match `sponsors2@`.
  const subaddressed = matchAliasRule(rules, {
    to: ["sponsors2@example.com"],
    deliveredTo: ["sponsors+gold@custom.example"],
  });
  assert.equal(subaddressed?.rule.label, "sponsors-general");
  assert.equal(subaddressed?.matchedAddress, "sponsors+gold@custom.example");

  // deliveredTo takes precedence over To/Cc even if a lower-priority rule matches deliveredTo.
  const envelopeWins = matchAliasRule(
    [
      rule({
        id: "00000000-0000-4000-8000-000000000001",
        pattern: "billing@",
        label: "billing",
        priority: 1,
      }),
      rule({
        id: "00000000-0000-4000-8000-000000000002",
        pattern: "sponsors@",
        label: "sponsors",
        priority: 50,
      }),
    ],
    {
      to: ["billing@acme.example"],
      deliveredTo: ["sponsors@acme.example"],
    },
    { mailboxDomain: "acme.example" },
  );
  assert.equal(envelopeWins?.rule.label, "sponsors");
  assert.equal(envelopeWins?.matchedAddress, "sponsors@acme.example");

  // Foreign-domain To/Cc and deliveredTo local-part spoofing is rejected when mailboxDomain is set.
  const spoofedTo = matchAliasRule(
    [
      rule({
        id: "00000000-0000-4000-8000-000000000001",
        pattern: "sales@",
        label: "sales",
        priority: 10,
      }),
    ],
    {
      to: ["sales@evil.example"],
      cc: ["sales+vip@evil.example"],
      deliveredTo: ["sales@evil.example"],
    },
    { mailboxDomain: "acme.example" },
  );
  assert.equal(spoofedTo, null);

  // Explicit exact address rule still matches even on a configured external domain.
  const explicitExternal = matchAliasRule(
    [
      rule({
        id: "00000000-0000-4000-8000-000000000001",
        pattern: "sales@brand.example",
        label: "sales-brand",
        priority: 10,
      }),
    ],
    { deliveredTo: ["sales@brand.example"] },
    { mailboxDomain: "acme.example" },
  );
  assert.equal(explicitExternal?.rule.label, "sales-brand");

  // Tie-break by id ascending when priorities are equal.
  const tied = matchAliasRule(
    [
      rule({
        id: "00000000-0000-4000-8000-00000000000b",
        pattern: "hosts@",
        label: "hosts-b",
        priority: 20,
      }),
      rule({
        id: "00000000-0000-4000-8000-00000000000a",
        pattern: "hosts@",
        label: "hosts-a",
        priority: 20,
      }),
    ],
    { cc: ["Hosts <hosts+event@example.com>"] },
    { mailboxDomain: "example.com" },
  );
  assert.equal(tied?.rule.label, "hosts-a");
  assert.equal(tied?.matchedAddress, "hosts+event@example.com");
});

test("isMailboxOwnedAddress avoids cross-domain false positives on local-part aliases", () => {
  const aliases = [
    rule({
      id: "00000000-0000-4000-8000-000000000001",
      pattern: "sponsors@",
      label: "sponsors",
    }),
    rule({
      id: "00000000-0000-4000-8000-000000000002",
      pattern: "press@brand.example",
      label: "press",
    }),
  ];

  assert.equal(
    isMailboxOwnedAddress("team@acme.example", aliases, "team@acme.example"),
    true,
  );
  assert.equal(
    isMailboxOwnedAddress("team@acme.example", aliases, "sponsors+vip@acme.example"),
    true,
  );
  assert.equal(
    isMailboxOwnedAddress("team@acme.example", aliases, "press@brand.example"),
    true,
  );
  // External sender with same local-part on a different domain is NOT owned by this mailbox.
  assert.equal(
    isMailboxOwnedAddress("team@acme.example", aliases, "sponsors@partner.example"),
    false,
  );
});

test("enforceMailboxAliasLimit enforces OWNEVERYTHING_MAX_MAILBOX_ALIASES", () => {
  const prev = process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"];
  try {
    delete process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"];
    enforceMailboxAliasLimit(5);

    process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"] = "1";
    enforceMailboxAliasLimit(1);
    assert.throws(
      () => enforceMailboxAliasLimit(2),
      (err: unknown) =>
        err instanceof ActionError &&
        err.code === "FORBIDDEN" &&
        /Maximum mailbox aliases limit/.test(err.message),
    );
  } finally {
    if (prev === undefined) delete process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"];
    else process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"] = prev;
  }
});
