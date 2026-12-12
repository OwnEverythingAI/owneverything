import { EmailAddress, type MailboxAliasRule } from "@owneverything/contracts";
import { ActionError } from "@owneverything/core";

export type AliasRecipientsInput =
  | string
  | readonly (string | null | undefined)[]
  | {
      to?: string | readonly (string | null | undefined)[] | null;
      deliveredTo?: string | readonly (string | null | undefined)[] | null;
      cc?: string | readonly (string | null | undefined)[] | null;
    };

export interface AliasRuleMatch {
  rule: MailboxAliasRule;
  matchedAddress: string;
}

const ADDRESS_TOKEN =
  /[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/g;

function pushHeaderAddresses(
  raw: string | null | undefined,
  seen: Set<string>,
  out: string[],
) {
  if (!raw) return;
  const matches = raw.match(ADDRESS_TOKEN);
  if (!matches) return;
  for (const candidate of matches) {
    const normalized = candidate.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    if (!EmailAddress.safeParse(normalized).success) continue;
    seen.add(normalized);
    out.push(normalized);
  }
}

function collectValues(
  value: string | readonly (string | null | undefined)[] | null | undefined,
  seen: Set<string>,
  out: string[],
) {
  if (!value) return;
  if (typeof value === "string") {
    pushHeaderAddresses(value, seen, out);
    return;
  }
  for (const item of value) {
    pushHeaderAddresses(item, seen, out);
  }
}

/** Extracts normalized, deduplicated lowercase email addresses from headers. */
export function extractEmailAddresses(
  recipients: AliasRecipientsInput,
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  if (typeof recipients === "string" || Array.isArray(recipients)) {
    collectValues(
      recipients as string | readonly (string | null | undefined)[],
      seen,
      out,
    );
    return out;
  }
  const obj = recipients as {
    to?: string | readonly (string | null | undefined)[] | null;
    deliveredTo?: string | readonly (string | null | undefined)[] | null;
    cc?: string | readonly (string | null | undefined)[] | null;
  };
  collectValues(obj.to, seen, out);
  collectValues(obj.deliveredTo, seen, out);
  collectValues(obj.cc, seen, out);
  return out;
}

function ruleMatchesAddress(patternRaw: string, address: string): boolean {
  const pattern = patternRaw.trim().toLowerCase();
  if (!pattern) return false;
  const at = address.lastIndexOf("@");
  if (at <= 0) return false;
  const local = address.slice(0, at);

  // Full address rule (e.g. `sponsors@example.com`): exact address match.
  if (pattern.includes("@") && !pattern.endsWith("@")) {
    return address === pattern;
  }

  // Local-part rule (e.g. `sponsors@` or `sponsors`): matches `sponsors@*` and `sponsors+<tag>@*`.
  const prefix = pattern.endsWith("@") ? pattern.slice(0, -1) : pattern;
  if (!prefix) return false;
  return local === prefix || local.startsWith(`${prefix}+`);
}

/**
 * Matches enabled mailbox alias rules sorted by ascending `priority` then `id`
 * against normalized recipient addresses from `to`, `deliveredTo`, and `cc`.
 */
export function matchAliasRule(
  rules: readonly MailboxAliasRule[],
  recipients: AliasRecipientsInput,
): AliasRuleMatch | null {
  const addresses = extractEmailAddresses(recipients);
  if (!addresses.length) return null;

  const ordered = [...rules]
    .filter((rule) => rule.enabled !== false)
    .sort((a, b) => {
      const pa = a.priority ?? 100;
      const pb = b.priority ?? 100;
      if (pa !== pb) return pa - pb;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  for (const rule of ordered) {
    for (const address of addresses) {
      if (ruleMatchesAddress(rule.pattern, address)) {
        return { rule, matchedAddress: address };
      }
    }
  }
  return null;
}

function addressDomain(address: string | null | undefined): string | null {
  if (!address) return null;
  const at = address.trim().toLowerCase().lastIndexOf("@");
  return at > 0 ? address.trim().toLowerCase().slice(at + 1) : null;
}

/**
 * Checks whether `candidate` belongs to this mailbox (primary email or an active
 * alias on this mailbox). Local-part-only rules only claim addresses on the
 * mailbox's own domain unless `allowedExtraAddress` (e.g. `thread.matchedAlias`)
 * explicitly matches `candidate`.
 */
export function isMailboxOwnedAddress(
  mailboxEmail: string | null | undefined,
  aliases: readonly MailboxAliasRule[],
  candidate: string | null | undefined,
  allowedExtraAddress?: string | null,
): boolean {
  const normalized = candidate?.trim().toLowerCase();
  if (!normalized || !EmailAddress.safeParse(normalized).success) return false;
  const primary = mailboxEmail?.trim().toLowerCase();
  if (primary && normalized === primary) return true;

  const candidateDomain = addressDomain(normalized);
  const mailboxDomain = addressDomain(primary);
  const extra = allowedExtraAddress?.trim().toLowerCase();

  for (const rule of aliases) {
    if (rule.enabled === false) continue;
    if (!ruleMatchesAddress(rule.pattern, normalized)) continue;
    const p = rule.pattern.trim().toLowerCase();
    const isExact = p.includes("@") && !p.endsWith("@");
    if (isExact) return true;
    if (mailboxDomain && candidateDomain === mailboxDomain) return true;
    if (extra && normalized === extra) return true;
  }
  return false;
}

/**
 * Enforces the pricing-agnostic `OWNEVERYTHING_MAX_MAILBOX_ALIASES` workspace cap
 * when configured as a positive integer.
 */
export function enforceMailboxAliasLimit(aliasCount: number): void {
  const raw = process.env["OWNEVERYTHING_MAX_MAILBOX_ALIASES"]?.trim();
  if (!raw || !/^\d+$/.test(raw)) return;
  const limit = Number(raw);
  if (Number.isInteger(limit) && limit > 0 && aliasCount > limit) {
    throw new ActionError(
      "FORBIDDEN",
      "Maximum mailbox aliases limit reached for this workspace",
    );
  }
}
