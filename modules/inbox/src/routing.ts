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
  collectValues(obj.deliveredTo, seen, out);
  collectValues(obj.to, seen, out);
  collectValues(obj.cc, seen, out);
  return out;
}

export function addressDomain(address: string | null | undefined): string | null {
  if (!address) return null;
  const at = address.trim().toLowerCase().lastIndexOf("@");
  return at > 0 ? address.trim().toLowerCase().slice(at + 1) : null;
}

export function senderAddress(from: string): string | null {
  const bracketed = /<([^<>\s]+)>\s*$/.exec(from.trim());
  const address = EmailAddress.safeParse((bracketed?.[1] ?? from).trim());
  return address.success ? address.data.toLowerCase() : null;
}

export function cleanMessageId(
  value: string | undefined | null,
): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 998 || /[\r\n]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export function parseReferences(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value
      .filter((entry): entry is string => typeof entry === "string")
      .map(cleanMessageId)
      .filter((id): id is string => id !== null)
      .slice(-100);
  }
  if (typeof value === "string") {
    return value
      .split(/\s+/)
      .map((part) => cleanMessageId(part))
      .filter((id): id is string => id !== null)
      .slice(-100);
  }
  return [];
}

function ruleMatchesAddress(
  patternRaw: string,
  address: string,
  mailboxDomain?: string | null,
): boolean {
  const pattern = patternRaw.trim().toLowerCase();
  if (!pattern) return false;
  const at = address.lastIndexOf("@");
  if (at <= 0) return false;
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);

  // Full address rule (e.g. `sponsors@example.com`): exact address match.
  if (pattern.includes("@") && !pattern.endsWith("@")) {
    return address === pattern;
  }

  // Local-part rule (e.g. `sponsors@` or `sponsors`): when `mailboxDomain` is
  // set, require the recipient domain to match `mailboxDomain` to prevent
  // sender-controlled `To`/`Cc` spoofing from foreign domains.
  if (mailboxDomain && domain !== mailboxDomain.trim().toLowerCase()) {
    return false;
  }
  const prefix = pattern.endsWith("@") ? pattern.slice(0, -1) : pattern;
  if (!prefix) return false;
  return local === prefix || local.startsWith(`${prefix}+`);
}

export interface MatchAliasOptions {
  mailboxDomain?: string | null;
  mailboxEmail?: string | null;
}

/**
 * Matches enabled mailbox alias rules sorted by ascending `priority` then `id`.
 * Evaluates envelope `deliveredTo` recipients before falling back to `to`/`cc`.
 */
export function matchAliasRule(
  rules: readonly MailboxAliasRule[],
  recipients: AliasRecipientsInput,
  options: MatchAliasOptions = {},
): AliasRuleMatch | null {
  const mailboxDomain =
    options.mailboxDomain?.trim().toLowerCase() ??
    addressDomain(options.mailboxEmail) ??
    null;

  let deliveredToAddresses: string[] = [];
  let headerAddresses: string[] = [];

  if (typeof recipients === "string" || Array.isArray(recipients)) {
    headerAddresses = extractEmailAddresses(recipients);
  } else {
    const obj = recipients as {
      to?: string | readonly (string | null | undefined)[] | null;
      deliveredTo?: string | readonly (string | null | undefined)[] | null;
      cc?: string | readonly (string | null | undefined)[] | null;
    };
    deliveredToAddresses = obj.deliveredTo
      ? extractEmailAddresses(obj.deliveredTo)
      : [];
    headerAddresses = extractEmailAddresses({ to: obj.to ?? null, cc: obj.cc ?? null });
  }

  if (!deliveredToAddresses.length && !headerAddresses.length) return null;

  const ordered = [...rules]
    .filter((rule) => rule.enabled !== false)
    .sort((a, b) => {
      const pa = a.priority ?? 100;
      const pb = b.priority ?? 100;
      if (pa !== pb) return pa - pb;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  for (const bucket of [deliveredToAddresses, headerAddresses]) {
    if (!bucket.length) continue;
    for (const rule of ordered) {
      for (const address of bucket) {
        if (ruleMatchesAddress(rule.pattern, address, mailboxDomain)) {
          return { rule, matchedAddress: address };
        }
      }
    }
  }
  return null;
}

/**
 * Checks whether `candidate` belongs to this mailbox (primary email or an active
 * alias on this mailbox's domain or exact rule address).
 */
export function isMailboxOwnedAddress(
  mailboxEmail: string | null | undefined,
  aliases: readonly MailboxAliasRule[],
  candidate: string | null | undefined,
): boolean {
  const normalized = candidate?.trim().toLowerCase();
  if (!normalized || !EmailAddress.safeParse(normalized).success) return false;
  const primary = mailboxEmail?.trim().toLowerCase();
  if (primary && normalized === primary) return true;

  const mailboxDomain = addressDomain(primary);

  for (const rule of aliases) {
    if (rule.enabled === false) continue;
    const p = rule.pattern.trim().toLowerCase();
    const isExact = p.includes("@") && !p.endsWith("@");
    if (!isExact && !mailboxDomain) continue;
    if (ruleMatchesAddress(rule.pattern, normalized, isExact ? null : mailboxDomain)) {
      return true;
    }
  }
  return false;
}

/** Rejects duplicate alias rule IDs within a mailbox configuration. */
export function assertUniqueAliasRuleIds(
  aliases: readonly MailboxAliasRule[],
): void {
  const seen = new Set<string>();
  for (const rule of aliases) {
    if (seen.has(rule.id)) {
      throw new ActionError("INVALID_INPUT", "Duplicate alias rule id");
    }
    seen.add(rule.id);
  }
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
